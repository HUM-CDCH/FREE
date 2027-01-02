import { canonicalPackageStore, pool, type ResearcherProjectStore } from 'db'
import { correctionSourceContext, createDurableRepository, DurableConflict, DurableInvalid, DurableNotFound, setFeedbackIncluded, sourceRange, type SourceRange } from 'extraction/durable'
import { ExtractionError } from 'extraction'
import { decodeParsedDocument } from 'extraction/parsed-document'
import { z } from 'zod'
import { canonicalUuidSchema } from '../shared/projectContext.contract.js'
import { documentHistoryResponseSchema, valueHistoryResponseSchema } from '../shared/documentHistory.contract.js'
import { ApiError, json, noStore, noStoreError, parseJsonRequest, persistenceUnavailable } from './_http.js'
import { requestDurableReconciliation } from '../server/durable-extraction-workflow.js'
import { studioDbos } from '../server/dbos.js'

async function fieldPreviews(id:string, attempt:string, keepRoot:boolean) {
  try {
    const calls=await pool.query<{id:string;stage:string;inFlight:boolean;succeeded:boolean|null}>(`SELECT c.id,
      c.descriptor->>'stage' AS stage, c."inFlight",
      CASE WHEN $3 AND NOT c."inFlight" THEN k.output #>> '{calls,-1,ok}' = 'true' ELSE false END AS succeeded
      FROM extraction_runtime.capture c LEFT JOIN extraction_runtime.checkpoint k ON k.id=c.id
      WHERE c."extractionId"=$1 AND c."reservationAttemptId"=$2 AND c.descriptor->>'stage' IN ('record','document','entry')
      AND (c."inFlight" OR ($3 AND c.descriptor->>'stage'='record')) ORDER BY c.id`,[id,attempt,keepRoot])
    // A replacement or split root invalidates the first preview, even if its replacement fails.
    const singleRoot=keepRoot && calls.rows.filter(call=>call.stage==='record').length===1
    const visible=calls.rows.filter(call=>call.inFlight || (singleRoot && call.succeeded))
    const events=studioDbos().kei
    const previews=await Promise.all(visible.map(async ({id:capture})=>{
      const event=await events.getEvent<unknown>(`kei-call:${attempt}:${capture}`,'fields',0).catch(()=>null)
      const result=fieldPreviewEvent.safeParse(event)
      return result.success?[{capture,...result.data}]:[]
    }))
    return previews.flat()
  } catch {
    return []
  }
}

const fieldPreviewEvent=z.object({
  values:z.record(z.string(),z.unknown()),
  open:z.array(z.array(z.union([z.string(),z.number().int().nonnegative()]))),
  record:z.number().int().nullable().optional(),
})

type DiscoveryRun={found:{segment:string;label:string|null;ranges?:unknown}[];windows:{capture:string;lines:{segment:string}[]}[]}
/** Consecutive lines as the text they cover, one range for each run in a segment; none unless every line says where
 *  its text lies (an earlier worker's line names its segment alone). */
function linesBlock(lines:readonly unknown[]) {
  if(!lines.length||!lines.every(sourceRange))return undefined
  const ranges:SourceRange[]=[]
  for(const {segment,start,end} of lines) {
    const last=ranges.at(-1)
    if(last?.segment===segment&&start>=last.end)last.end=end
    else ranges.push({segment,start,end})
  }
  return ranges
}
/** The records discovery has found while the run still looks for them, each with the text it seems to own so far: the
 *  worker's progress events (the windows read, then the places each window being read has generated so far, by its own
 *  lines). A record's block runs to the line before the next place of its window; the place being generated has its
 *  start line alone. These are previews, whose limits can still change. Display only, so a missing run reads as none;
 *  an unreadable window or malformed place leaves the other records visible. */
export async function discoveryProgress(attempt:{id:string;workflowId:string}|null,
  client?:Pick<ReturnType<typeof studioDbos>['kei'],'getEvent'>) {
  if(!attempt)return null
  try {
    const events=client??studioDbos().kei
    const run=await events.getEvent<DiscoveryRun>(attempt.workflowId,'discovery',0)
    if(!run)return null
    const streamed=await Promise.all(run.windows.map(async window=> {
      try {return await events.getEvent<unknown>(`kei-call:${attempt.id}:${window.capture}`,'places',0)}
      catch {return null}
    }))
    const found=run.found.map(({segment,label,ranges})=> {
      const block=linesBlock(Array.isArray(ranges)?ranges:[])
      return {segment,label,...(block?{ranges:block}:{})}
    })
    const starts=run.windows.flatMap((window,index)=> {
      const places=streamed[index]
      const read=(Array.isArray(places)?places:[]).flatMap(place=> {
        if(!Array.isArray(place) || (place.length!==3&&place.length!==4) || typeof place[0]!=='string'
          || !/^L[1-9]\d*$/.test(place[0]) || (place[2]!==null&&typeof place[2]!=='string')
          || (place.length===4&&typeof place[3]!=='string'))return []
        return [{line:Number(place[0].slice(1)),record:place[1]==='record',label:typeof place[2]==='string'?place[2]:null}]
      })
      return read.flatMap((place,at)=> {
        const line=window.lines[place.line-1]
        if(!line||!place.record)return []
        const next=read[at+1]?.line
        const block=linesBlock(window.lines.slice(place.line-1,next!==undefined&&next>place.line?next-1:place.line))
        return [{segment:line.segment,label:place.label,...(block?{ranges:block}:{})}]
      })
    })
    return {found:[...found,...starts]}
  } catch {return null}
}

/** Session/origin gates in server/app run before this researcher-scoped factory. */
export function createResearcherApiHandlers(store: ResearcherProjectStore) {
  const repository=createDurableRepository(store.researcherAccountId)
  const sourceRevision=async(sourceRevisionId:string)=> {
    const revision=(await pool.query('SELECT "artifactReference","artifactSha256" FROM public."sourceRepresentationRevision" WHERE id=$1',[sourceRevisionId])).rows[0]
    if(!revision)throw new DurableInvalid('The pinned source is unavailable.')
    return revision
  }
  const pinnedSource=async(sourceRevisionId:string)=> {
    const revision=await sourceRevision(sourceRevisionId)
    return decodeParsedDocument(JSON.parse(new TextDecoder().decode((await canonicalPackageStore.read(revision,'source')).bytes)))
  }
  const handle=async(request:Request):Promise<Response>=> {
    try {
      const url=new URL(request.url)
      const feedback=/^\/api\/project-contexts\/([0-9a-f-]+)\/feedback$/.exec(url.pathname)
      if(feedback && request.method==='POST') return json(await setFeedbackIncluded(store.researcherAccountId,z.uuid().parse(feedback[1]),z.object({id:z.uuid(),expectedRevision:z.number().int().positive(),included:z.boolean()}).strict().parse(await parseJsonRequest(request))),{headers:noStore})
      if(feedback && request.method==='GET') return json(await repository.feedback(z.uuid().parse(feedback[1]),url.searchParams.has('target')?z.uuid().parse(url.searchParams.get('target')):undefined,url.searchParams.has('selection')?z.uuid().parse(url.searchParams.get('selection')):undefined),{headers:noStore})
      const documentHistory=/^\/api\/project-contexts\/([^/]+)\/source-documents\/([^/]+)\/history(\/value)?$/.exec(url.pathname)
      if(documentHistory && request.method==='GET') {
        const [projectId,sourceDocumentId]=[documentHistory[1],documentHistory[2]].map(id=>canonicalUuidSchema.parse(id))
        const before=url.searchParams.has('before') ? canonicalUuidSchema.parse(url.searchParams.get('before')) : undefined
        if(!documentHistory[3]) return json(documentHistoryResponseSchema.parse(await repository.documentHistory(projectId!,sourceDocumentId!,before)),{headers:noStore})
        const extractionId=canonicalUuidSchema.parse(url.searchParams.get('extractionId')), valueId=z.string().min(1).max(512).parse(url.searchParams.get('valueId'))
        return json(valueHistoryResponseSchema.parse(await repository.valueHistory(projectId!,sourceDocumentId!,extractionId,valueId,before)),{headers:noStore})
      }
      const match=/^\/api\/extractions\/([0-9a-f-]+)\/durable(?:\/(control|selection|adopt|values|history|finalize|source))?(?:\/([^/]+)(\/cells)?)?$/.exec(url.pathname)
      if(!match || match[4] && (match[2]!=='values' || request.method!=='POST')) throw new ApiError(404,'not_found','API route not found.')
      const id=z.uuid().parse(match[1]), action=match[2]
      if(request.method==='GET') {
        if(!action) {
          const state=await repository.read(id)
          // Only the historical readers publish field and discovery previews. PDF page calls publish
          // their saved values through the normal snapshots, with direct Evidence.
          if(state.status!=='RUNNING' || state.selection?.resolved?.options?.reader) return json(state,{headers:noStore})
          const keepRoot=state.strategy==='ARTICLE' && state.snapshotVersion===0 &&
            Boolean(state.selection?.resolved?.options?.article?.reading)
          const [fields,discovery]=await Promise.all([
            state.attempt && (state.counts?.inFlight || keepRoot) ? fieldPreviews(id,state.attempt.id,keepRoot) : [],
            state.strategy==='CATALOG'&&!state.recordsFinal ? discoveryProgress(state.attempt) : undefined,
          ])
          return json({...state,...(fields.length?{fieldPreview:fields}:{}),discovery},{headers:noStore})
        }
        if(action==='source') {
          const head=await repository.read(id)
          const revision=await sourceRevision(head.sourceRevisionId)
          const [source,markdown]=await Promise.all([canonicalPackageStore.read(revision,'source'),canonicalPackageStore.read(revision,'markdown')])
          return json({document:decodeParsedDocument(JSON.parse(new TextDecoder().decode(source.bytes))),markdown:new TextDecoder().decode(markdown.bytes)},{headers:noStore})
        }
        if(action==='history') return json(await (url.searchParams.has('summary')?repository.historySummary(id):repository.history(id)),{headers:noStore})
        if(action==='values') {
          const input=z.object({snapshotVersion:z.coerce.number().int().nonnegative().optional(),assessmentVersion:z.coerce.number().int().nonnegative().optional(),feedbackVersion:z.coerce.number().int().nonnegative().optional(),offset:z.coerce.number().int().nonnegative().optional(),limit:z.coerce.number().int().min(1).max(500).optional()}).strict().parse(Object.fromEntries(url.searchParams))
          return json(await repository.page(id,{...input,...(match[3]?{valueId:decodeURIComponent(match[3])}:{})}),{headers:noStore})
        }
      }
      if(request.method==='POST') {
        const body=await parseJsonRequest(request)
        if(action==='control') {
          const result=await repository.command(id,body)
          await requestDurableReconciliation(`${id}:${result.controlVersion}`)
          return json(result,{headers:noStore})
        }
        if(action==='selection') return json(await repository.saveSelection(id,body),{headers:noStore})
        if(action==='adopt') return json(await repository.adoptSelection(id,body),{headers:noStore})
        if(action==='finalize') return json(await repository.finalize(id,z.object({snapshotVersion:z.number().int().positive(),feedbackVersion:z.number().int().nonnegative()}).strict().parse(body)),{headers:noStore})
        if(action==='values' && match[3] && match[4]) return json(await repository.saveCellApproval(id,decodeURIComponent(match[3]),body),{headers:noStore})
        if(action==='values' && match[3]) return json(await repository.saveCorrection(id,decodeURIComponent(match[3]),body,async(value,evidence,sourceRevisionId)=> {
          const document=await pinnedSource(sourceRevisionId)
          for(const selected of evidence) {
            const anchor=document.evidence_index.anchors.find(a=>a.anchor_id===selected.anchorId)
            if(anchor) {
              if(selected.occurrenceIds.some(o=>!anchor.producer_observations.some(observation=>observation.occurrence_id===o)))
                throw new DurableInvalid('Link Evidence from this Extraction’s pinned source.')
              continue
            }
            const boxEntry=value.evidence.find(entry=>entry.anchorId===selected.anchorId && 'kind' in entry.producer && entry.producer.kind==='box')
            if(!boxEntry || selected.occurrenceIds.some(o=>!boxEntry.occurrenceIds.includes(o)))
              throw new DurableInvalid('Link Evidence from this Extraction’s pinned source.')
          }
          const revision=await sourceRevision(sourceRevisionId)
          const markdown=new TextDecoder().decode((await canonicalPackageStore.read(revision,'markdown')).bytes)
          return correctionSourceContext(document,markdown,value,evidence)
        }),{headers:noStore})
      }
      throw new ApiError(404,'not_found','API route not found.')
    } catch(error) {
      if(error instanceof ExtractionError) return noStoreError(new ApiError(422,error.code,error.message))
      if(error instanceof DurableNotFound) return noStoreError(new ApiError(404,'not_found',error.message))
      if(error instanceof DurableConflict) return noStoreError(new ApiError(409,'review_conflict',error.message))
      if(error instanceof DurableInvalid || error instanceof z.ZodError) return noStoreError(new ApiError(422,'invalid_request',error instanceof DurableInvalid?error.message:'The saved request is invalid.'))
      return noStoreError(error instanceof ApiError?error:persistenceUnavailable(error))
    }
  }
  return {GET:handle,POST:handle}
}
