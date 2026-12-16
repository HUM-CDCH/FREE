import { refuseUnsupportedCalculations } from './calculation-compatibility.js'
import { randomUUID, createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { z } from 'zod'
import { pool as sharedPool, stableJson, withPoolClientTransaction } from 'db'
import { extractionMethod, keiMethodOptions, canonicalIntent, modelChoice } from './extraction-method.js'
import { parseExtractionSchema, type RecordScope, type SchemaNode } from './schema.js'
import { keiRunOf } from './kei-handoff.js'
import { durableAdoptSchema, durableCommandSchema, durableCorrectionSchema, durableHeadSchema,
  durableSelectionSchema, durableStatus, durableValueSchema, durableCellApprovalSchema, plannedRecords,
  valueCheckSchema, type DurableHead, type DurableStatus, type DurableValue, type ResultPath } from './durable-contract.js'
import { cellNode, tableCellReview, type CellEdit } from './table-cell-review.js'
import { correctionValueFits, fieldMeaning, adaptedCorrection, modelDigest, resolvedValue } from './durable-feedback.js'
import { refuseIncompatibleGliformer } from './gliformer-compatibility.js'
import { plainEvidenceLink, unifiedEvidenceLink } from './kei-evidence.js'
import type { ExtractionModelChoice } from './types.js'

export class DurableConflict extends Error {
  constructor(message = 'The Extraction changed. Reload to review the saved state.') { super(message) }
}
export class DurableNotFound extends Error {}
export class DurableInvalid extends Error {}
const hash = (body: unknown) => createHash('sha256').update(stableJson(body)).digest('hex')
export type ResultSchemaRevision = {
  schemaRevisionId: string; extractionSchemaId: string; name: string; revisionNumber: number; recordScope: RecordScope | null
}
/** All producing selections stay available, including those behind historical and mixed-schema saved values. */
async function resultSchemaRevisions(client: PoolClient, head: DurableHead): Promise<ResultSchemaRevision[]> {
  return (await client.query<ResultSchemaRevision>(`SELECT DISTINCT r.id AS "schemaRevisionId",r."extractionSchemaId",
    s.name,r."revisionNumber",r."recordScope" FROM extraction_runtime.selection i
    JOIN public."schemaRevision" r ON r.id=i."schemaRevisionId"
    JOIN public."extractionSchema" s ON s.id=r."extractionSchemaId"
    WHERE i."extractionId"=$1 AND s."projectContextId"=$2 ORDER BY r."revisionNumber",r.id`, [head.id,head.projectId])).rows
}
type CorrectionDecision = z.output<typeof durableCorrectionSchema> & { approvedCells?: ResultPath[]; editedCells?: CellEdit[] }
type Correction = {
  id: string; projectId: string; extractionId: string; valueId: string; revision: number; feedbackVersion: number;
  snapshotVersion: number; selectionId: string; included: boolean; createdAt: Date;
  decision: CorrectionDecision;
  candidate: {id:string;fieldId:string;meaning:string;node:SchemaNode;modelDigest:string;value:unknown;sourceContext:string;grounded:boolean};
}
function reviewFits(correction: Correction, value: DurableValue): boolean {
  if(correction.candidate.meaning!==fieldMeaning(value.node)) return false
  if(correction.decision.action==='EDITED') return adaptedCorrection(correction.candidate.node,value.node,correction.decision.value)!==undefined
  return correction.candidate.modelDigest===modelDigest(value)
}
function executionDefinition(raw:unknown) {
  if(raw && typeof raw==='object' && !Array.isArray(raw)) {
    const {recordScope: _scope,...definition}=raw as Record<string,unknown>
    return parseExtractionSchema(definition)
  }
  return parseExtractionSchema(raw)
}
export const DURABLE_RECONCILE = 'reconcileDurableExtractions'
/** The document History list shows the newest this many Extractions and says when there are more. */
export const DOCUMENT_HISTORY_LIMIT = 100

/** A value's latest decision as review shows it: a fitting one, an edit adapted to the value's own node, applies; one
 *  that no longer fits stays historical. */
function reviewProjection<C extends Parameters<typeof reviewFits>[0]>(historicalCorrection: C | null, value: DurableValue) {
  const compatible=historicalCorrection===null || reviewFits(historicalCorrection,value)
  return {correction:compatible && historicalCorrection ? {...historicalCorrection,decision:{...historicalCorrection.decision,...(historicalCorrection.decision.action==='EDITED'?{value:adaptedCorrection(historicalCorrection.candidate.node,value.node,historicalCorrection.decision.value)}:{})}} : null,
    historicalCorrection:compatible ? null : historicalCorrection,correctionCompatibility:compatible ? 'compatible' as const : 'incompatible' as const}
}

/** Cell approvals and cell edits belong to the named snapshot. A whole-value edit, rejection or reset clears them. */
async function cutCorrections(client: PoolClient, id: string, snapshotVersion: number, feedbackVersion: number,
  valueId?: string) {
  return (await client.query(`WITH revisions AS (
    SELECT "valueId", max(revision) AS "reviewRevision",
      max(revision) FILTER (WHERE NOT (decision ? 'approvedCells') OR "snapshotVersion"=$3) AS "projectedRevision",
      max(revision) FILTER (WHERE (decision ? 'approvedCells' AND "snapshotVersion"=$3)
        OR (NOT (decision ? 'approvedCells') AND decision->>'action'<>'APPROVED')) AS "cellRevision"
    FROM extraction_runtime.correction WHERE "extractionId"=$1 AND "feedbackVersion"<=$2
      AND ($4::text IS NULL OR "valueId"=$4) GROUP BY "valueId"
  )
  SELECT review.*, revisions."valueId", revisions."reviewRevision", cells.decision->'approvedCells' AS "cutApprovedCells",
    cells.decision->'editedCells' AS "cutEditedCells"
  FROM revisions
  LEFT JOIN extraction_runtime.correction review ON review."extractionId"=$1
    AND review."valueId"=revisions."valueId" AND review.revision=revisions."projectedRevision"
  LEFT JOIN extraction_runtime.correction cells ON cells."extractionId"=$1
    AND cells."valueId"=revisions."valueId" AND cells.revision=revisions."cellRevision"
  ORDER BY revisions."valueId"`,
  [id,feedbackVersion,snapshotVersion,valueId??null])).rows
}

/** The decisions a Finalized Review of this cut names, as `finalize` digests them. */
async function cutDecisions(client: PoolClient, id: string, snapshotVersion: number, feedbackVersion: number) {
  return (await cutCorrections(client,id,snapshotVersion,feedbackVersion))
    .filter(correction=>correction.id)
    // A cut without cell edits digests as it did before they existed.
    .map(({reviewRevision: _reviewRevision,cutApprovedCells,cutEditedCells,...correction})=>
      cutApprovedCells===null ? correction : {...correction,decision:{...correction.decision,approvedCells:cutApprovedCells,
        ...(cutEditedCells?{editedCells:cutEditedCells}:{})}})
}

function isRetiredNativePlaceholder(value: { lineage?: unknown }): boolean {
  return Array.isArray(value.lineage) && value.lineage.includes('native-empty-reconciled')
}

async function valueInSnapshot(client: PoolClient, id: string, version: number, valueId: string) {
  const {rows} = await client.query('SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=$2', [id,version])
  return rows[0] ? durableValueSchema.array().parse(rows[0].values).find(value => value.id === valueId && !isRetiredNativePlaceholder(value)) : undefined
}

/** A value the model found nothing for (`absent`) is filled in by an edit, or set back by an undo (`PENDING`); it has
 *  nothing to approve or reject, and no cells. */
const fillsMissing = (action: string | undefined) => action === 'EDITED' || action === 'PENDING'

async function lockedReviewTarget(client: PoolClient, owner: string, id: string, valueId: string,
  input: {snapshotVersion: number; expectedRevision: number; action?: string}) {
  const initial = await ownedHead(client,owner,id)
  const feedback = (await client.query('SELECT version FROM extraction_runtime."feedbackHead" WHERE id=$1 FOR UPDATE', [initial.projectId])).rows[0]
  const head = await ownedHead(client,owner,id,true)
  const value = await valueInSnapshot(client,id,input.snapshotVersion,valueId)
  if (value?.processing === 'absent' && !fillsMissing(input.action))
    throw new DurableInvalid('There is no value here to approve or reject. Use Fill in to add one.')
  if (!value || (value.processing !== 'saved' && value.processing !== 'absent')) throw new DurableInvalid('Choose a structurally valid saved value.')
  const revision = (await client.query('SELECT coalesce(max(revision),0) AS n FROM extraction_runtime.correction WHERE "extractionId"=$1 AND "valueId"=$2', [id,valueId])).rows[0].n
  if (revision !== input.expectedRevision) throw new DurableConflict('Another view saved a newer correction.')
  return {head,value,revision:revision+1,feedbackVersion:feedback.version+1}
}

async function publishCorrection(client: PoolClient, target: Awaited<ReturnType<typeof lockedReviewTarget>>,
  decision: CorrectionDecision, context: Record<string,unknown> | void) {
  const {head,value,revision,feedbackVersion}=target
  const id = randomUUID()
  const candidate = {id,fieldId:value.fieldId,meaning:fieldMeaning(value.node),node:value.node,modelDigest:modelDigest(value),value:decision.value ?? null,
    sourceContext:stableJson({...context,sourceRevisionId:head.sourceRevisionId,recordId:value.recordId,modelValue:value.modelValue}),grounded:decision.evidence.length>0}
  const included = decision.included && decision.action === 'EDITED'
  await client.query(`INSERT INTO extraction_runtime.correction
    (id,"projectId","extractionId","valueId",revision,"feedbackVersion","snapshotVersion","selectionId",decision,candidate,included)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id,head.projectId,head.id,value.id,revision,feedbackVersion,decision.snapshotVersion,value.selectionId,decision,candidate,included])
  await client.query('UPDATE extraction_runtime."feedbackHead" SET version=$2 WHERE id=$1', [head.projectId,feedbackVersion])
  return {id,revision,feedbackVersion,included}
}

/** The document History window: its live Extractions newest first, one more than it shows to tell it is truncated. Only
 *  the Project's researcher reads it. */
async function documentWindow(client: PoolClient, owner: string, projectId: string, sourceDocumentId: string) {
  const owns=await client.query(`SELECT 1 FROM public."sourceDocument" d JOIN public."projectContext" p ON p.id=d."projectContextId"
    WHERE d.id=$1 AND p.id=$2 AND p."researcherAccountId"=$3`,[sourceDocumentId,projectId,owner])
  if(!owns.rowCount) throw new DurableNotFound('That Source Document was not found in this Project.')
  const rows=(await client.query<{id:string;createdAt:Date;strategy:'ARTICLE'|'CATALOG';batchExtractionId:string|null;sourceRepresentationRevisionId:string;
    sourceRevisionNumber:number;currentSource:boolean}>(
    `SELECT e.id,e."createdAt",e.strategy,e."batchExtractionId",e."sourceRepresentationRevisionId",r."revisionNumber" AS "sourceRevisionNumber",
      r.id=(SELECT c.id FROM public."sourceRepresentationRevision" c WHERE c."sourceDocumentId"=$1
        ORDER BY c."revisionNumber" DESC,c.id DESC LIMIT 1) AS "currentSource"
    FROM public.extraction e JOIN extraction_runtime.head h ON h.id=e.id AND NOT h.deleted
    JOIN public."sourceRepresentationRevision" r ON r.id=e."sourceRepresentationRevisionId"
    WHERE e."sourceDocumentId"=$1 ORDER BY e."createdAt" DESC,e.id DESC LIMIT $2`,[sourceDocumentId,DOCUMENT_HISTORY_LIMIT+1])).rows
  const shown=rows.slice(0,DOCUMENT_HISTORY_LIMIT)
  const heads=new Map((await client.query('SELECT * FROM extraction_runtime.head WHERE id=ANY($1)',[shown.map(row=>row.id)])).rows
    .map(row=>{const head=durableHeadSchema.parse(row);return [head.id,head] as const}))
  return {truncated:rows.length>DOCUMENT_HISTORY_LIMIT,shown,heads}
}
/** No connection outlives this short transaction. READ COMMITTED plus the
 * locked feedback head gives admission its latest committed publication. */
export async function runtimeTransaction<T>(source: Pool, work: (client: PoolClient) => Promise<T>, isolation:'READ COMMITTED'|'REPEATABLE READ'='READ COMMITTED'): Promise<T> {
  return withPoolClientTransaction(async (_transaction, client) => {
    await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`)
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query("SET LOCAL statement_timeout = '10s'")
    return work(client)
  }, source)
}
export async function ownedHead(client: PoolClient, owner: string, id: string, lock = false): Promise<DurableHead> {
  const result = await client.query(`SELECT h.* FROM extraction_runtime.head h
    JOIN public.extraction e ON e.id = h.id JOIN public."sourceDocument" d ON d.id = e."sourceDocumentId"
    JOIN public."projectContext" p ON p.id = d."projectContextId"
    WHERE h.id = $1 AND p."researcherAccountId" = $2 AND NOT h.deleted ${lock ? 'FOR UPDATE OF h' : ''}`, [id, owner])
  if (!result.rows.length) throw new DurableNotFound('That Extraction was not found.')
  return durableHeadSchema.parse(result.rows[0])
}
const version = (h: DurableHead, expected: number) => {
  if (h.controlVersion !== expected) throw new DurableConflict()
}
async function createAttempt(client: PoolClient, head: DurableHead): Promise<void> {
  const id = randomUUID(), workflow = `kei-durable:${head.id}:${id}`, fence = head.fence + 1
  await client.query(`INSERT INTO extraction_runtime.attempt
    (id, "extractionId", "selectionId", fence, "workflowId") VALUES ($1,$2,$3,$4,$5)`, [id, head.id, head.selectionId, fence, workflow])
  await client.query('INSERT INTO extraction_runtime.dispatch (id,"workflowId",received) VALUES ($1,$2,false)', [id, workflow])
  await client.query(`UPDATE extraction_runtime.head SET "attemptId"=$2, fence=$3, intent='RUN',
    acknowledgement='QUEUED', "pendingResume"=false, "leaseOwner"=NULL, "leaseUntil"=NULL WHERE id=$1`, [head.id, id, fence])
}
async function readHead(client: PoolClient, id: string) {
  return durableHeadSchema.parse((await client.query('SELECT * FROM extraction_runtime.head WHERE id=$1', [id])).rows[0])
}

/** Called inside the existing authenticated admission transaction. All pins
 * originate in public rows Studio already validated and locked. */
export async function initializeDurableExtraction(client: PoolClient, id: string, pins: {
  projectContextId: string; sourceRepresentationRevisionId: string; schemaRevisionId: string; schemaTree: unknown;
  strategy: 'ARTICLE' | 'CATALOG'; preprocessId: string;
  requestedModels: unknown; requestedSettings: unknown; startPage?: number | null
}): Promise<void> {
  const source = keiRunOf(pins.preprocessId)
  if (!source) throw new DurableInvalid('The pinned source is unavailable.')
  const representation = (await client.query(`SELECT "artifactReference", "artifactSha256" FROM public."sourceRepresentationRevision" WHERE id=$1`,
    [pins.sourceRepresentationRevisionId])).rows[0]
  const tree = {...parseExtractionSchema(pins.schemaTree),recordScope:pins.strategy==='ARTICLE'?'document':'records'}, selection = randomUUID()
  await client.query('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES ($1,0) ON CONFLICT DO NOTHING', [pins.projectContextId])
  await client.query(`INSERT INTO extraction_runtime.head (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",
    intent,"controlVersion","pendingResume",acknowledgement,fence,"leaseEpoch",generation,"snapshotVersion",deleted)
    VALUES ($1,$2,$3,$4,$5,$6,'RUN',0,false,'QUEUED',0,0,1,0,false)`,
    [id,pins.projectContextId,pins.sourceRepresentationRevisionId,{...source,...representation,sourceRevisionId:pins.sourceRepresentationRevisionId},pins.strategy,selection])
  await client.query(`INSERT INTO extraction_runtime."artifactReference" (id,"extractionId",reference,digest,generation,kind)
    VALUES ($1,$2,$3,$4,$5,'source')`,[randomUUID(),id,representation.artifactReference,representation.artifactSha256,source.generation])
  const method = canonicalIntent({models:pins.requestedModels,settings:pins.requestedSettings}, pins.strategy)
  if (!method) throw new DurableInvalid('The Extraction method is invalid.')
  const resolved = { protocol: 1, plannerVersion: 1, promptVersion: 1, fieldPreviewVersion: 1, options: {...keiMethodOptions(extractionMethod(pins.strategy,pins.requestedModels,pins.requestedSettings)), ...(pins.startPage ? {start_page:pins.startPage} : {})}, startPage: pins.startPage ?? null }
  await client.query(`INSERT INTO extraction_runtime.selection
    (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
    VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`, [selection,id,pins.schemaRevisionId,hash(tree),tree,method,resolved,hash([tree,method,resolved,source])])
  const manifest = {plannerVersion:1,selectionId:selection,sourceGeneration:source.generation,units:[],coverage:{snapshotId:null,reprocessValueIds:[]}}
  await client.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest) VALUES ($1,$2,1,'historical-coverage',$3,$4)`, [randomUUID(),id,hash(manifest),manifest])
  await createAttempt(client, await readHead(client,id))
}

/** Read publication and job state together so a concurrent commit cannot show a finished job with an old version. */
async function currentAssessment(client: PoolClient, extractionId: string, snapshotVersion: number) {
  const { rows: [assessment] } = await client.query<{ version: number | null; pending: boolean | null }>(`SELECT
    (SELECT max(a.version) FROM extraction_runtime."reviewAssessment" a WHERE a."snapshotId"=s.id) AS version,
    j.state IN ('pending','running') AS pending
    FROM extraction_runtime.snapshot s LEFT JOIN extraction_runtime."reviewJob" j ON j."snapshotId"=s.id
    WHERE s."extractionId"=$1 AND s.version=$2`, [extractionId, snapshotVersion])
  return {
    assessmentVersion: assessment?.version ?? 0,
    assessmentAwaited: assessment?.pending === true,
  }
}

/** A page reads one immutable assessment. Keep model scores and capture identities inside the worker boundary. */
async function assessPage<T extends DurableValue>(client: PoolClient,snapshotId: string,version: number,values:T[]): Promise<T[]> {
  if (!version || !values.length) return values
  const {rows} = await client.query<{valueId:string; judgments:unknown; support:unknown; model:unknown}>(`SELECT j."valueId",
    jsonb_agg(jsonb_build_object('technique',judgment->'technique','path',judgment->'path','status',judgment->'status','label',judgment->'label')
      || CASE WHEN jsonb_typeof(judgment->'reason')='string' THEN jsonb_build_object('reason',judgment->'reason') ELSE '{}'::jsonb END
      ORDER BY j.ordinal) FILTER (WHERE judgment->>'technique' <> 'support') AS judgments,
    jsonb_agg(judgment - ARRAY['technique','model'] ORDER BY j.ordinal)
      FILTER (WHERE judgment->>'technique' = 'support') AS support,
    (jsonb_agg(judgment->'model' ORDER BY j.ordinal) FILTER (WHERE judgment->>'technique' = 'support'))->0 AS model
    FROM extraction_runtime."reviewJudgment" j
    JOIN extraction_runtime."reviewAssessment" a ON a.id=j."assessmentId"
    WHERE a."snapshotId"=$1 AND a.version=$2 AND j."valueId"=ANY($3::text[]) GROUP BY j."valueId"`,
    [snapshotId,version,values.map(v=>v.id)])
  const byValue=new Map(rows.map(row=>[row.valueId,row]))
  return values.map(value=>{
    const assessed=byValue.get(value.id)
    if (!assessed) return value
    const support=value.check?.protocol===1?value.check
      : assessed.support?{protocol:1,model:assessed.model,judgments:assessed.support}:undefined
    const check=valueCheckSchema.parse({protocol:2,judgments:assessed.judgments,...(support?{support}:{})})
    return {...value,check}
  })
}

export function createDurableRepository(owner: string, source: Pool = sharedPool) {
  const owned = <T>(
    id: string,
    work: (client: PoolClient, head: DurableHead) => Promise<T>,
    lock = false,
    isolation: 'READ COMMITTED' | 'REPEATABLE READ' = 'READ COMMITTED',
  ) => runtimeTransaction(source, async client => work(client, await ownedHead(client,owner,id,lock)), isolation)
  return {
    read(id: string) { return owned(id, async (client,head) => {
      const selection = (await client.query('SELECT * FROM extraction_runtime.selection WHERE id=$1', [head.selectionId])).rows[0]
      const pendingSelection = head.pendingSelectionId ? (await client.query('SELECT * FROM extraction_runtime.selection WHERE id=$1', [head.pendingSelectionId])).rows[0] : null
      const attempt=head.attemptId?(await client.query('SELECT id,failure,"workflowId",outcome,"selectionId" FROM extraction_runtime.attempt WHERE id=$1',[head.attemptId])).rows[0] as {id:string;failure:{code:string}|null;workflowId:string;outcome:string|null;selectionId:string}|undefined:undefined
      const failure=attempt?.failure??null
      const counts = (await client.query(`SELECT count(*) FILTER (WHERE "inFlight")::int AS "inFlight",
        count(*) FILTER (WHERE o.id IS NOT NULL)::int AS saved,
        count(*) FILTER (WHERE o.id IS NULL)::int AS pending FROM extraction_runtime.capture c
        LEFT JOIN extraction_runtime.checkpoint o ON o.id=c.id WHERE c."extractionId"=$1`, [id])).rows[0]
      // The Catalog records the current selection reads, once discovery has found them, and those with a model call
      // still unanswered: the rail lists each as queued, reading or read while the run goes on. Pipelined, the unified
      // Catalog lists the settled discovery entries of the windows its attempt has read so far before discovery ends
      // (`recordsFinal` says whether the list is whole; native GLiFormer entries may emit zero or multiple output
      // rows whose sibling rows share primary `ranges`). Each displayed unit is joined by canonical `recordId` and
      // reconciled with visible snapshot ordinals — including completed historical-only adoptions without a current
      // plan and completed historical native plans whose zero-row discovery units emitted no rows — while keeping
      // reopened split children visible (1-row-per-entry splits hold stable ordinals across live and final cuts;
      // variable-cardinality native entries keep non-colliding provisional live ordinals before compacting into
      // contiguous sibling groups on finalization) and keeping active discovery positions separate from output ordinals.
      type Listed = {units:{ordinal:number;scope:unknown;entryOrdinal?:number}[]}
      type PlannedUnit = {ordinal:number;scope:unknown;recordId:string;entryOrdinal?:number}
      type CompletedScopeEntry = {scope?:unknown;scopes?:unknown[];primary?:unknown}
      type SnapRecord = {recordId:string;selectionId?:string;path?:unknown;lineage?:unknown;node?:{valueSource?:unknown}}
      const status = durableStatus(head)
      const completed = status === 'COMPLETED' || (attempt?.outcome === 'COMPLETED' && attempt.selectionId === head.selectionId)
      const plan = (await client.query(`SELECT manifest FROM extraction_runtime.plan WHERE "extractionId"=$1
        AND stage='unified-records' AND manifest->>'selectionId'=$2
        ORDER BY generation DESC LIMIT 1`, [id, head.selectionId])).rows[0]?.manifest as Listed | undefined
      const partial = plan || !head.attemptId ? undefined : (await client.query(`SELECT manifest FROM extraction_runtime.plan
        WHERE "extractionId"=$1 AND stage LIKE $2 AND manifest->>'selectionId'=$3
        ORDER BY jsonb_array_length(manifest->'units') DESC LIMIT 1`, [id, `unified-prefix:${head.attemptId}:%`, head.selectionId])).rows[0]?.manifest as Listed | undefined
      const reading = (await client.query(`SELECT DISTINCT (i.request->'body'->>'record')::int AS record FROM extraction_runtime.capture c
        JOIN extraction_runtime.input i ON i.id=c.id LEFT JOIN extraction_runtime.checkpoint o ON o.id=c.id
        WHERE c."extractionId"=$1 AND c."selectionId"=$2 AND o.id IS NULL AND jsonb_typeof(i.request->'body'->'record')='number'`,
        [id, head.selectionId])).rows.map(row => row.record as number)
      const listed = plan ?? partial
      let records: ReturnType<typeof plannedRecords> | null = null
      if (listed || (head.strategy === 'CATALOG' && head.snapshotVersion > 0)) {
        const recordIdOf = (scope: unknown) => hash(['record', head.sourceRevisionId, scope])
        const snap = head.snapshotVersion > 0
          ? (await client.query<{values:SnapRecord[];coverage:{completedScopes?:Record<string,CompletedScopeEntry>}|null}>(
              `SELECT values, coverage FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=$2`,
              [id, head.snapshotVersion],
            )).rows[0]
          : undefined
        const snapshotOrdinalByRecordId = new Map<string, number>()
        const currentSelectionRecordIds = new Set<string>()
        for (const row of snap?.values ?? []) {
          if (!row.node?.valueSource) {
            if (Array.isArray(row.lineage) && row.lineage.includes('native-empty-reconciled')) continue
            if (row.selectionId === head.selectionId) currentSelectionRecordIds.add(row.recordId)
            if (Array.isArray(row.path) && typeof row.path[1] === 'number' && !snapshotOrdinalByRecordId.has(row.recordId))
              snapshotOrdinalByRecordId.set(row.recordId, row.path[1])
          }
        }
        const scopeByRecordId = new Map<string, unknown>()
        const completedEntries = Object.values(snap?.coverage?.completedScopes ?? {})
        for (const entry of completedEntries) {
          const members = Array.isArray(entry.scopes) ? entry.scopes : entry.scope !== undefined ? [entry.scope] : []
          for (const memberScope of members) {
            const rid = recordIdOf(memberScope)
            if (!scopeByRecordId.has(rid)) scopeByRecordId.set(rid, memberScope)
          }
        }
        for (const unit of plan?.units ?? []) {
          const rid = recordIdOf(unit.scope)
          if (!scopeByRecordId.has(rid)) scopeByRecordId.set(rid, unit.scope)
        }
        if ([...snapshotOrdinalByRecordId.keys()].some(rid => !scopeByRecordId.has(rid))) {
          const earlier = (await client.query<{manifest:Listed}>(
            `SELECT manifest FROM extraction_runtime.plan WHERE "extractionId"=$1 AND stage='unified-records' ORDER BY generation DESC`,
            [id],
          )).rows
          for (const row of earlier) {
            for (const unit of row.manifest?.units ?? []) {
              const rid = recordIdOf(unit.scope)
              if (!scopeByRecordId.has(rid)) scopeByRecordId.set(rid, unit.scope)
            }
          }
        }
        const byRecordId = new Map<string, PlannedUnit>()
        const usedOrdinals = new Set<number>()
        for (const [rid, histOrdinal] of snapshotOrdinalByRecordId) {
          const histScope = scopeByRecordId.get(rid)
          if (histScope !== undefined) {
            byRecordId.set(rid, { ordinal: histOrdinal, scope: histScope, recordId: rid })
            usedOrdinals.add(histOrdinal)
          }
        }
        const allocateOrdinal = (preferred: number) => {
          if (!usedOrdinals.has(preferred)) { usedOrdinals.add(preferred); return preferred }
          let next = 0
          while (usedOrdinals.has(next)) next += 1
          usedOrdinals.add(next)
          return next
        }
        if (plan) {
          let historicalNativeCompleted = false
          if (completed) {
            const effectiveConfig = (await client.query<{ configuration?: {
              models?: { fields?: { adapter?: string } }
              options?: { unified?: { entry_version?: number } }
            } }>('SELECT configuration FROM extraction_runtime.effective WHERE id=$1', [head.selectionId])).rows[0]?.configuration
            const selMethod = selection?.method as { models?: { fields?: string } } | undefined
            const selResolved = selection?.resolved as { options?: { models?: { fields?: string }; unified?: { entry_version?: number } } } | undefined
            const isNative = effectiveConfig?.models?.fields?.adapter === 'gliformer'
              || (!effectiveConfig && (selMethod?.models?.fields === 'gliformer' || selResolved?.options?.models?.fields === 'gliformer'))
            const entryVersion = effectiveConfig?.options?.unified?.entry_version ?? selResolved?.options?.unified?.entry_version ?? 9
            historicalNativeCompleted = isNative && entryVersion < 13
          }
          // A completed historical native plan lists discovery units immutably for replay; entries that returned
          // zero rows are absent from the completed snapshot and must not appear as phantom queued records.
          if (!historicalNativeCompleted) {
            for (const unit of plan.units) {
              const rid = recordIdOf(unit.scope)
              const existing = byRecordId.get(rid)
              const visibleOrdinal = existing?.ordinal ?? snapshotOrdinalByRecordId.get(rid) ?? allocateOrdinal(unit.ordinal)
              usedOrdinals.add(visibleOrdinal)
              // Preserve the active discovery entry ordinal for ordinary live adoption (both explicit v13
              // `unit.entryOrdinal` and historical immutable plans whose `unit.ordinal` differs from `visibleOrdinal`).
              const rawEntryOrd = typeof unit.entryOrdinal === 'number'
                ? unit.entryOrdinal
                : (visibleOrdinal !== unit.ordinal ? unit.ordinal : undefined)
              byRecordId.set(rid, {
                ordinal: visibleOrdinal, scope: unit.scope, recordId: rid,
                ...(rawEntryOrd !== undefined && rawEntryOrd !== visibleOrdinal ? { entryOrdinal: rawEntryOrd } : {}),
              })
            }
          }
        } else if (partial) {
          const readingSet = new Set(reading)
          type RangeLike = { segment: string; start: number; end: number }
          const asRanges = (scope: unknown): RangeLike[] => {
            const list = Array.isArray(scope) ? scope
              : typeof scope === 'object' && scope !== null && Array.isArray((scope as { ranges?: unknown }).ranges)
                ? (scope as { ranges: unknown[] }).ranges : []
            return list.filter((item): item is RangeLike =>
              typeof item === 'object' && item !== null && typeof (item as RangeLike).segment === 'string'
              && typeof (item as RangeLike).start === 'number' && typeof (item as RangeLike).end === 'number')
          }
          // Only entries whose OWN primary was completed in the CURRENT selection can suppress a partial discovery
          // unit, and only when the union of current-generation completed primaries fully covers every proposed range.
          const completedPrimaryRanges = completedEntries.flatMap(entry => {
            const primary = asRanges(entry.primary)
            if (!primary.length) return []
            const primaryKey = stableJson(primary)
            const members = Array.isArray(entry.scopes) ? entry.scopes : entry.scope !== undefined ? [entry.scope] : []
            const ownedByCurrent = members.some(m =>
              currentSelectionRecordIds.has(recordIdOf(m)) && stableJson(asRanges(m)) === primaryKey,
            )
            return ownedByCurrent ? primary : []
          })
          const coveredByCurrentCompleted = (scope: unknown) => {
            const ranges = asRanges(scope)
            if (!ranges.length) return false
            return ranges.every(r => {
              const covering = completedPrimaryRanges
                .filter(c => c.segment === r.segment && c.end > r.start && c.start < r.end)
                .sort((a, b) => a.start - b.start)
              let cursor = r.start
              for (const c of covering) {
                if (c.start > cursor) return false
                cursor = Math.max(cursor, c.end)
                if (cursor >= r.end) return true
              }
              return cursor >= r.end
            })
          }
          // Allocate stable ordinals across all partial units before filtering so an active later entry never
          // steals an earlier queued or completed sibling's ordinal.
          const partialOrdinals = new Map<number, number>()
          for (const unit of partial.units) {
            const rid = recordIdOf(unit.scope)
            const existing = byRecordId.get(rid)
            const visibleOrdinal = existing?.ordinal ?? snapshotOrdinalByRecordId.get(rid) ?? allocateOrdinal(unit.ordinal)
            usedOrdinals.add(visibleOrdinal)
            partialOrdinals.set(unit.ordinal, visibleOrdinal)
          }
          for (const unit of partial.units) {
            const entryOrd = unit.ordinal
            const rid = recordIdOf(unit.scope)
            const existing = byRecordId.get(rid)
            if (existing) {
              if (existing.ordinal !== entryOrd)
                byRecordId.set(rid, { ...existing, entryOrdinal: entryOrd })
              continue
            }
            if (!readingSet.has(entryOrd) && coveredByCurrentCompleted(unit.scope)) continue
            const visibleOrdinal = partialOrdinals.get(entryOrd)!
            byRecordId.set(rid, {
              ordinal: visibleOrdinal, scope: unit.scope, recordId: rid,
              ...(visibleOrdinal !== entryOrd ? { entryOrdinal: entryOrd } : {}),
            })
          }
        }
        const reconciledUnits = [...byRecordId.values()].sort((a, b) => a.ordinal - b.ordinal)
        if (listed || reconciledUnits.length > 0) records = plannedRecords(reconciledUnits)
      }
      const feedbackVersion = (await client.query('SELECT version FROM extraction_runtime."feedbackHead" WHERE id=$1', [head.projectId])).rows[0]?.version as number ?? 0
      const latestFinalizationRow = (await client.query(
        `SELECT id, "feedbackVersion" FROM extraction_runtime.finalization
         WHERE "extractionId"=$1 AND "snapshotVersion"=$2 AND "feedbackVersion"<=$3
         ORDER BY "feedbackVersion" DESC LIMIT 1`,
        [id, head.snapshotVersion, feedbackVersion],
      )).rows[0] as { id: string; feedbackVersion: number } | undefined
      const latestFinalization = latestFinalizationRow
        ? { id: latestFinalizationRow.id, feedbackVersion: latestFinalizationRow.feedbackVersion }
        : null
      return { protocol:1 as const, projectId:head.projectId, extractionId:id, strategy:head.strategy, status, controlVersion:head.controlVersion,
        pendingResume:head.pendingResume, selection,pendingSelection, schemaRevisions:await resultSchemaRevisions(client,head),source:head.sourcePin,
        sourceRevisionId:head.sourceRevisionId,snapshotVersion:head.snapshotVersion,...await currentAssessment(client,id,head.snapshotVersion),feedbackVersion,latestFinalization,counts,failure,records,recordsFinal:plan!==undefined||(!listed&&records!==null&&completed),reading,
        attempt:attempt?{id:attempt.id,workflowId:attempt.workflowId}:null }
    }, false, 'REPEATABLE READ') },
    command(id: string, raw: unknown) {
      const command = durableCommandSchema.parse(raw)
      return owned(id, async (client,head) => {
        const prior = (await client.query('SELECT * FROM extraction_runtime.command WHERE id=$1', [command.id])).rows[0]
        if (prior) {
          if (prior.extractionId !== id || stableJson(prior.payload) !== stableJson(command)) throw new DurableConflict('Command ID reused for another request.')
          return prior.response
        }
        version(head,command.expectedVersion)
        if (head.intent === 'STOP') throw new DurableConflict('Stopped Extractions cannot resume or retry.')
        if (head.acknowledgement === 'COMPLETED' && (command.action === 'pause' || command.action === 'stop')) throw new DurableConflict('The Extraction is complete.')
        const idle = ['PAUSED','FAILED','COMPLETED'].includes(head.acknowledgement)
        if (command.action === 'resume' || command.action === 'retry') {
          if (head.pendingSelectionId) throw new DurableConflict('Changes pending — apply or discard, then resume.')
          if (head.acknowledgement === 'COMPLETED') throw new DurableConflict('The Extraction is complete.')
          if (idle) await createAttempt(client,head)
          else if (head.intent === 'PAUSE') await client.query('UPDATE extraction_runtime.head SET "pendingResume"=true WHERE id=$1', [id])
          else throw new DurableConflict('The Extraction is already running.')
        } else if (command.action === 'pause' || command.action === 'editing') {
          await client.query(`UPDATE extraction_runtime.head SET intent='PAUSE', "pendingResume"=false,
            "pendingSelectionId"=CASE WHEN $2 THEN coalesce("pendingSelectionId","selectionId") ELSE "pendingSelectionId" END,
            acknowledgement=CASE WHEN acknowledgement IN ('FAILED','COMPLETED') THEN acknowledgement ELSE acknowledgement END WHERE id=$1`, [id,command.action === 'editing'])
        } else if (command.action === 'stop') {
          await client.query(`UPDATE extraction_runtime.head SET intent='STOP', "pendingResume"=false,
            acknowledgement=CASE WHEN $2 THEN 'STOPPED' ELSE acknowledgement END WHERE id=$1`, [id,idle])
        } else {
          await client.query('UPDATE extraction_runtime.head SET "pendingSelectionId"=NULL,"pendingResume"=false WHERE id=$1', [id])
        }
        await client.query('UPDATE extraction_runtime.head SET "controlVersion"="controlVersion"+1 WHERE id=$1', [id])
        const next = await readHead(client,id)
        const response = { controlVersion:next.controlVersion,status:durableStatus(next),pendingResume:next.pendingResume }
        await client.query('INSERT INTO extraction_runtime.command (id,"extractionId",payload,response) VALUES ($1,$2,$3,$4)', [command.id,id,command,response])
        return response
      },true)
    },
    saveSelection(id: string, raw: unknown) {
      const input = durableSelectionSchema.parse(raw)
      return owned(id, async (client,head) => {
        version(head,input.expectedVersion)
        if (head.intent === 'STOP') throw new DurableConflict('Stopped Extractions cannot change their inputs.')
        const row = (await client.query(`SELECT r.* FROM public."schemaRevision" r
          JOIN public."extractionSchema" s ON s.id=r."extractionSchemaId"
          WHERE r.id=$1 AND s."projectContextId"=$2`, [input.schemaRevisionId,head.projectId])).rows[0]
        if (!row || row.recordScope !== (head.strategy === 'ARTICLE' ? 'document' : 'records')) throw new DurableInvalid('Choose a Schema Revision with the same strategy in this Project.')
        const tree = {...parseExtractionSchema(row.schemaTree),recordScope:row.recordScope}
        const prior = (await client.query('SELECT method,resolved FROM extraction_runtime.selection WHERE id=$1', [head.selectionId])).rows[0]
        const method = canonicalIntent(input.method,head.strategy)
        if (!method) throw new DurableInvalid('The Extraction settings are invalid.')
        const definition = executionDefinition(tree)
        refuseIncompatibleGliformer(method,definition)
        refuseUnsupportedCalculations(method,definition)
        const ordinal = (await client.query('SELECT coalesce(max(ordinal),0)+1 AS n FROM extraction_runtime.selection WHERE "extractionId"=$1', [id])).rows[0].n
        const selectionId = randomUUID()
        const resolved = {...prior.resolved,fieldPreviewVersion:1,options:{...keiMethodOptions(extractionMethod(head.strategy,method.models,method.settings)),
          ...(prior.resolved.startPage ? {start_page:prior.resolved.startPage} : {})}}
        await client.query(`INSERT INTO extraction_runtime.selection
          (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [selectionId,id,ordinal,input.schemaRevisionId,hash(tree),tree,method,resolved,hash([tree,method,resolved,head.sourcePin])])
        await client.query(`UPDATE extraction_runtime.head SET "pendingSelectionId"=$2,intent='PAUSE',
          "pendingResume"=false,"controlVersion"="controlVersion"+1 WHERE id=$1`, [id,selectionId])
        return { selectionId,controlVersion:head.controlVersion+1 }
      },true)
    },
    adoptSelection(id: string, raw: unknown) {
      const input = durableAdoptSchema.parse(raw)
      return owned(id, async (client,head) => {
        version(head,input.expectedVersion)
        if (!['PAUSED','FAILED','COMPLETED'].includes(head.acknowledgement) || head.intent === 'STOP' || head.pendingSelectionId !== input.selectionId || input.selectionId === head.selectionId)
          throw new DurableConflict('Apply changes at the saved idle boundary.')
        const historical = (await client.query('SELECT * FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=$2', [id,head.snapshotVersion])).rows[0]
        const values = historical ? durableValueSchema.array().parse(historical.values).filter(value => !isRetiredNativePlaceholder(value)) : []
        if (input.reprocessValueIds.some(v => !values.some(saved => saved.id === v))) throw new DurableInvalid('The reprocessing selection contains an unknown saved value.')
        await client.query(`UPDATE extraction_runtime.head SET "selectionId"=$2,"pendingSelectionId"=NULL,generation=generation+1,
          "pendingResume"=false,acknowledgement='PAUSED',intent='PAUSE',"controlVersion"="controlVersion"+1 WHERE id=$1`, [id,input.selectionId])
        // The fixed historical snapshot is a planner input. It cannot grow on replay.
        const manifest = {plannerVersion:1,selectionId:input.selectionId,sourceGeneration:head.sourcePin.generation,
          units:[],coverage:{snapshotId:historical?.id ?? null,reprocessValueIds:input.reprocessValueIds}}
        await client.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest) VALUES ($1,$2,$3,'historical-coverage',$4,$5)`,
          [randomUUID(),id,head.generation+1,hash(manifest),manifest])
        return { selectionId:input.selectionId,controlVersion:head.controlVersion+1 }
      },true)
    },
    page(id: string, input: { snapshotVersion?: number; assessmentVersion?: number; feedbackVersion?: number; offset?: number; limit?: number; valueId?: string } = {}) {
      return owned(id,async (client,head) => {
        const snapshotVersion = input.snapshotVersion ?? head.snapshotVersion
        const snapshot = (await client.query(`SELECT s.*,i."schemaRevisionId" FROM extraction_runtime.snapshot s
          JOIN extraction_runtime.selection i ON i.id=s."selectionId" AND i."extractionId"=s."extractionId"
          WHERE s."extractionId"=$1 AND s.version=$2`, [id,snapshotVersion])).rows[0]
        if (!snapshot && snapshotVersion !== 0) throw new DurableNotFound('That saved result snapshot is unavailable.')
        const latestFeedback = (await client.query('SELECT version FROM extraction_runtime."feedbackHead" WHERE id=$1', [head.projectId])).rows[0].version
        const feedbackVersion = input.feedbackVersion ?? latestFeedback
        if (!Number.isInteger(snapshotVersion) || snapshotVersion < 0 || snapshotVersion > head.snapshotVersion ||
          !Number.isInteger(feedbackVersion) || feedbackVersion < 0 || feedbackVersion > latestFeedback)
          throw new DurableInvalid('Choose a committed result and review snapshot.')
        const latest = (await currentAssessment(client,id,snapshotVersion)).assessmentVersion
        const assessmentVersion = input.assessmentVersion ?? latest
        if (!Number.isInteger(assessmentVersion) || assessmentVersion<0 || assessmentVersion>latest)
          throw new DurableInvalid('Choose a published assessment of this result snapshot.')
        const corrections = await cutCorrections(client,id,snapshotVersion,feedbackVersion)
        const correctionsByValue = new Map(corrections.map(correction=>[correction.valueId,correction]))
        const allValues = snapshot ? durableValueSchema.array().parse(snapshot.values).filter(value => !isRetiredNativePlaceholder(value)) : []
        const offset = input.offset ?? 0, limit = Math.min(input.limit ?? 100,500)
        if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) throw new DurableInvalid('Invalid result page.')
        const finalization = (await client.query(`SELECT id,"snapshotVersion","feedbackVersion","createdAt" FROM extraction_runtime.finalization
          WHERE "extractionId"=$1 AND "snapshotVersion"=$2 AND "feedbackVersion"=$3`, [id,snapshotVersion,feedbackVersion])).rows[0] ?? null
        // The latest review of this snapshot named at or before this cut: the Decision Version is the Project's, so a later
        // cut names no review of its own when only other documents' values changed. It still stands here while this
        // Extraction's decisions are the ones it named (its digest); `changed` once one of them changed.
        const named = finalization ? {...finalization,decisionDigest:null} : (await client.query(`SELECT id,"snapshotVersion","feedbackVersion","createdAt","decisionDigest"
          FROM extraction_runtime.finalization WHERE "extractionId"=$1 AND "snapshotVersion"=$2 AND "feedbackVersion"<=$3
          ORDER BY "feedbackVersion" DESC LIMIT 1`, [id,snapshotVersion,feedbackVersion])).rows[0] ?? null
        const review = named && {id:named.id as string,snapshotVersion:named.snapshotVersion as number,feedbackVersion:named.feedbackVersion as number,
          createdAt:named.createdAt as Date,
          changed:named.decisionDigest!==null && hash(await cutDecisions(client,id,snapshotVersion,feedbackVersion))!==named.decisionDigest}
        const projected = allValues.map(value => {
            const links=value.evidence.map(({anchorId,producer}) => {
              if ('support' in producer) return unifiedEvidenceLink(producer,anchorId)
              return plainEvidenceLink(producer,anchorId)
            })
            const saved = correctionsByValue.get(value.id)
            const projection = reviewProjection(saved?.id ? saved : null,value)
            const approvedCells: ResultPath[] | undefined = saved?.cutApprovedCells ?? undefined
            const editedCells: CellEdit[] | undefined = saved?.cutEditedCells ?? undefined
            const revision:number|undefined=saved?.reviewRevision
            return {...value,links,...projection,...(revision===undefined?{}:{reviewRevision:revision}),
              ...(approvedCells===undefined?{}:{approvedCells}),...(editedCells===undefined?{}:{editedCells})}
          })
        const saved=projected.filter(value=>value.processing==='saved')
        const count=(action:string)=>saved.filter(value=>value.correction?.decision.action===action).length
        const reviewCounts={required:saved.length,approved:count('APPROVED'),edited:count('EDITED'),rejected:count('REJECTED'),
          toCheck:saved.filter(value=>!value.correction||value.correction.decision.action==='PENDING').length}
        const selected=input.valueId?projected.filter(value=>value.id===input.valueId):projected
        const schemaRevisionId: string = snapshot?.schemaRevisionId ?? (await client.query(
          'SELECT "schemaRevisionId" FROM extraction_runtime.selection WHERE id=$1 AND "extractionId"=$2', [head.selectionId,id])).rows[0].schemaRevisionId
        return { extractionId:id,snapshotVersion,assessmentVersion,feedbackVersion,finalization,review,reviewCounts,status:durableStatus(head),coverage:snapshot?.coverage??null,
          schemaRevisionId,schemaRevisions:await resultSchemaRevisions(client,head),
          total:selected.length,values:await assessPage(client,snapshot?.id,assessmentVersion,selected.slice(offset,offset+limit)),
          next:offset+limit < selected.length ? {snapshotVersion,assessmentVersion,feedbackVersion,offset:offset+limit,limit} : null }
      })
    },
    async saveCorrection(id: string, valueId: string, raw: unknown, validateEvidence: (value: DurableValue, evidence: {anchorId:string;occurrenceIds:string[]}[], sourceRevisionId: string) => Promise<Record<string,unknown> | void>) {
      const input = durableCorrectionSchema.parse(raw)
      const validated = await owned(id,async(client,head)=> {
        const value = await valueInSnapshot(client,id,input.snapshotVersion,valueId)
        if(!value) throw new DurableInvalid('Choose a saved value.')
        return {value,sourceRevisionId:head.sourceRevisionId}
      })
      // Artifact reads happen before the short publication transaction. The
      // source and snapshot pins used here are immutable and rechecked below.
      const context=await validateEvidence(validated.value,input.evidence,validated.sourceRevisionId)
      return runtimeTransaction(source,async client => {
        const target = await lockedReviewTarget(client,owner,id,valueId,input)
        const {value}=target
        if (input.action === 'EDITED' && !correctionValueFits(value.node,input.value)) throw new DurableInvalid('The correction does not fit its producing field.')
        if (value.processing === 'absent' && input.action === 'EDITED' && input.value === null) throw new DurableInvalid('Enter a value.')
        // Approving a Value Disagreement saves the reading chosen at each place and the value they make.
        const choosing = input.action === 'APPROVED' && (input.choices !== undefined || value.disagreement !== undefined)
        const decision = choosing ? {...input,value:resolvedValue(value,input.choices ?? [])} : input
        if (choosing && decision.value === undefined) throw new DurableInvalid('Choose one reading for each part of this value whose readings disagree.')
        return publishCorrection(client,target,decision,context)
      })
    },
    saveCellApproval(id: string, valueId: string, raw: unknown) {
      const input = durableCellApprovalSchema.parse(raw)
      return runtimeTransaction(source,async client => {
        const target = await lockedReviewTarget(client,owner,id,valueId,input)
        const {value}=target
        const cells = tableCellReview(value)
        const eligible = new Set(cells.paths.map(path=>JSON.stringify(path)))
        const changedPaths = new Map((input.paths ?? [input.path!]).map(path=>[JSON.stringify(path),path]))
        const requested = [...changedPaths.keys()]
        if (requested.some(key=>!eligible.has(key)))
          throw new DurableInvalid('Choose a populated original table cell.')
        const whole = (await client.query<Correction>(`SELECT * FROM extraction_runtime.correction
          WHERE "extractionId"=$1 AND "valueId"=$2 AND NOT (decision ? 'approvedCells')
          ORDER BY revision DESC LIMIT 1`, [id,valueId])).rows[0]
        const wholeDecision = whole && reviewFits(whole,value) ? whole.decision : undefined
        if (wholeDecision?.action === 'EDITED' || wholeDecision?.action === 'REJECTED')
          throw new DurableInvalid('Undo the whole-value decision before reviewing its original cells.')
        const [prior] = await cutCorrections(client,id,input.snapshotVersion,target.feedbackVersion-1,valueId)
        const paths: ResultPath[] = prior?.cutApprovedCells ?? [], priorEdits: CellEdit[] = prior?.cutEditedCells ?? []
        const approvals = new Set(paths.map(path=>JSON.stringify(path)))
        const edits = new Map(priorEdits.map(edit=>[JSON.stringify(edit.path),edit.value]))
        if (input.value !== undefined) {
          // A cell is approved as read or edited, never both: its edit replaces an earlier edit only.
          const key = JSON.stringify(input.path), relative = input.path!.slice(value.path.length), node = cellNode(value.node,relative)
          if (approvals.has(key)) throw new DurableInvalid('Undo this cell\'s approval before editing it.')
          if (!node || !correctionValueFits(node,input.value)) throw new DurableInvalid('The correction does not fit its producing field.')
          const read = relative.reduce<unknown>((at,step)=>at !== null && typeof at === 'object' ? (at as Record<string|number,unknown>)[step] : undefined,value.modelValue)
          if (input.value === read) throw new DurableInvalid('Enter a value that differs from the extracted one, or approve the cell.')
          edits.set(key,input.value)
        } else {
          if (input.approved && requested.some(key=>edits.has(key))) throw new DurableInvalid('Undo this cell\'s edit before approving it.')
          if (requested.some(key=>(approvals.has(key) || edits.has(key)) === input.approved))
            throw new DurableInvalid(input.approved ? 'This cell is already approved.' : 'This cell has no approval to undo.')
          for (const key of requested) if (input.approved) approvals.add(key); else { approvals.delete(key); edits.delete(key) }
        }
        // shortcut: decisions store the approved paths so far, switch to per-path events if large tables make history expensive.
        const approvedCells = cells.paths.filter(path=>approvals.has(JSON.stringify(path)))
        const editedCells: CellEdit[] = cells.paths.flatMap(path=>{const key=JSON.stringify(path);return edits.has(key)?[{path,value:edits.get(key)!}]:[]})
        const complete = cells.wholeValue && approvedCells.length + editedCells.length === cells.paths.length
        const action = wholeDecision?.action === 'APPROVED' || complete ? 'APPROVED' as const : 'PENDING' as const
        const receipt = await publishCorrection(client,target,{
          ...(wholeDecision?.action === 'APPROVED' ? wholeDecision : {action, evidence: [], included: false}),
          approvedCells, ...(editedCells.length ? {editedCells} : {}),
          expectedRevision: input.expectedRevision, snapshotVersion: input.snapshotVersion,
        },undefined)
        // Every newly published correction changes this snapshot's decision digest, including a re-edit.
        const {rows:[review]} = await client.query<{id:string;snapshotVersion:number;feedbackVersion:number;createdAt:Date}>(`SELECT id,"snapshotVersion","feedbackVersion","createdAt" FROM extraction_runtime.finalization
          WHERE "extractionId"=$1 AND "snapshotVersion"=$2 AND "feedbackVersion"<$3 ORDER BY "feedbackVersion" DESC LIMIT 1`,
          [id,input.snapshotVersion,receipt.feedbackVersion])
        const changes = [...changedPaths.values()].map(path=>input.value !== undefined
          ? {path,state:'edited' as const,value:input.value}
          : {path,state:input.approved ? 'approved' as const : 'pending' as const})
        return {...receipt,extractionId:id,valueId,snapshotVersion:input.snapshotVersion,
          baseRevision:input.expectedRevision,baseFeedbackVersion:target.feedbackVersion-1,
          cells:changes,action,tableCounts:{eligible:cells.paths.length,approved:approvedCells.length,edited:editedCells.length},
          review:review ? {...review,changed:true} : null}
      })
    },
    history(id: string) { return runtimeTransaction(source,async (client)=> {
      const head=await ownedHead(client,owner,id)
      return {
      schemaRevisions:await resultSchemaRevisions(client,head),
      capturedAt:(await client.query('SELECT transaction_timestamp() AS at')).rows[0].at.toISOString(),
      selections:(await client.query('SELECT * FROM extraction_runtime.selection WHERE "extractionId"=$1 ORDER BY ordinal',[id])).rows,
      snapshots:(await client.query('SELECT * FROM extraction_runtime.snapshot WHERE "extractionId"=$1 ORDER BY version',[id])).rows,
      corrections:(await client.query('SELECT * FROM extraction_runtime.correction WHERE "extractionId"=$1 ORDER BY "feedbackVersion"',[id])).rows,
      finalizations:(await client.query('SELECT * FROM extraction_runtime.finalization WHERE "extractionId"=$1 ORDER BY "createdAt"',[id])).rows,
      effective:(await client.query('SELECT e.* FROM extraction_runtime.effective e JOIN extraction_runtime.selection s ON s.id=e.id WHERE s."extractionId"=$1',[id])).rows,
      plans:(await client.query('SELECT * FROM extraction_runtime.plan WHERE "extractionId"=$1 ORDER BY generation,stage',[id])).rows,
      captures:(await client.query(`SELECT c.*,i.digest AS "inputDigest",i.request,o."outputDigest",o.output FROM extraction_runtime.capture c
        LEFT JOIN extraction_runtime.input i ON i.id=c.id LEFT JOIN extraction_runtime.checkpoint o ON o.id=c.id WHERE c."extractionId"=$1 ORDER BY c.generation,c."unitKey"`,[id])).rows,
      failedCalls:(await client.query('SELECT f.* FROM extraction_runtime."callFailure" f JOIN extraction_runtime.capture c ON c.id=f."captureId" WHERE c."extractionId"=$1',[id])).rows,
      attempts:(await client.query('SELECT * FROM extraction_runtime.attempt WHERE "extractionId"=$1 ORDER BY fence',[id])).rows,
    }},'REPEATABLE READ') },
    /** The History tab's list, small however long the run: each snapshot's value count, never its values or the
     *  calls' requests; those are `history`'s, read for audit. */
    historySummary(id: string) { return runtimeTransaction(source,async (client)=> {
      const head=await ownedHead(client,owner,id)
      return {
      schemaRevisions:await resultSchemaRevisions(client,head),
      selections:(await client.query('SELECT * FROM extraction_runtime.selection WHERE "extractionId"=$1 ORDER BY ordinal',[id])).rows,
      snapshots:(await client.query('SELECT id,version,jsonb_array_length(values) AS "valueCount" FROM extraction_runtime.snapshot WHERE "extractionId"=$1 ORDER BY version',[id])).rows,
      finalizations:(await client.query('SELECT * FROM extraction_runtime.finalization WHERE "extractionId"=$1 ORDER BY "createdAt"',[id])).rows,
      effective:(await client.query('SELECT e.* FROM extraction_runtime.effective e JOIN extraction_runtime.selection s ON s.id=e.id WHERE s."extractionId"=$1',[id])).rows,
    }},'REPEATABLE READ') },
    /** The document History list: its live Extractions newest first, at most DOCUMENT_HISTORY_LIMIT, each with its
     *  lifecycle, pins, the schema revisions its results and inputs used, and its finalized reviews; never values. */
    documentHistory(projectId: string, sourceDocumentId: string) { return runtimeTransaction(source,async client=> {
      const {truncated,shown,heads}=await documentWindow(client,owner,projectId,sourceDocumentId), ids=shown.map(row=>row.id)
      const selections=new Map((await client.query<{id:string;schemaRevisionId:string;revisionNumber:number}>(`SELECT i.id,r.id AS "schemaRevisionId",r."revisionNumber"
        FROM extraction_runtime.selection i JOIN public."schemaRevision" r ON r.id=i."schemaRevisionId" WHERE i."extractionId"=ANY($1)`,[ids])).rows
        .map(row=>[row.id,{schemaRevisionId:row.schemaRevisionId,revisionNumber:row.revisionNumber}] as const))
      // Saved results name their inputs through their snapshot's selection; reading it never reads the values.
      const published=(await client.query<{extractionId:string;selectionId:string}>(`SELECT DISTINCT "extractionId","selectionId"
        FROM extraction_runtime.snapshot WHERE "extractionId"=ANY($1)`,[ids])).rows
      const finalizations=(await client.query<{extractionId:string;snapshotVersion:number;feedbackVersion:number;createdAt:Date}>(
        `SELECT "extractionId","snapshotVersion","feedbackVersion","createdAt" FROM extraction_runtime.finalization
        WHERE "extractionId"=ANY($1) ORDER BY "createdAt" DESC`,[ids])).rows
      return {truncated,extractions:shown.map(row=> {
        const head=heads.get(row.id)!
        const used=new Set([...published.filter(each=>each.extractionId===row.id).map(each=>each.selectionId),head.selectionId])
        const revisions=[...new Map([...used].flatMap(id=>selections.get(id)??[]).map(each=>[each.schemaRevisionId,each])).values()]
          .sort((left,right)=>left.revisionNumber-right.revisionNumber||left.schemaRevisionId.localeCompare(right.schemaRevisionId))
        const pending=head.pendingSelectionId&&head.pendingSelectionId!==head.selectionId?selections.get(head.pendingSelectionId)??null:null
        return {extractionId:row.id,createdAt:row.createdAt.toISOString(),status:durableStatus(head),strategy:row.strategy,
          batchExtractionId:row.batchExtractionId,sourceRevisionNumber:row.sourceRevisionNumber,currentSource:row.currentSource,
          schemaRevisions:revisions,pendingSchemaRevision:pending,
          finalizations:finalizations.filter(each=>each.extractionId===row.id)
            .map(({snapshotVersion,feedbackVersion,createdAt})=>({snapshotVersion,feedbackVersion,createdAt:createdAt.toISOString()}))}
      })}
    },'REPEATABLE READ') },
    /** One value's latest reading in each Extraction of the document History window, newest first. A value is the same
     *  only by its identity, which names its Source Representation, record and field: Extractions on another one are
     *  counted, never searched, and the others without it counted too. Never transfers values or Evidence it does not show. */
    valueHistory(projectId: string, sourceDocumentId: string, anchorExtractionId: string, valueId: string) { return runtimeTransaction(source,async client=> {
      const {truncated,shown,heads}=await documentWindow(client,owner,projectId,sourceDocumentId)
      const anchor=(await client.query<{sourceRepresentationRevisionId:string}>(`SELECT e."sourceRepresentationRevisionId" FROM public.extraction e
        JOIN extraction_runtime.head h ON h.id=e.id AND NOT h.deleted WHERE e.id=$1 AND e."sourceDocumentId"=$2`,[anchorExtractionId,sourceDocumentId])).rows[0]
      if(!anchor) throw new DurableNotFound('That Extraction was not found for this Source Document.')
      const same=shown.filter(row=>row.sourceRepresentationRevisionId===anchor.sourceRepresentationRevisionId), ids=same.map(row=>row.id)
      // Each head snapshot is filtered inside PostgreSQL: only the matching value leaves it.
      const readings=new Map((await client.query<{extractionId:string;snapshotVersion:number;revisionNumber:number;value:unknown}>(
        `SELECT h.id AS "extractionId",s.version AS "snapshotVersion",r."revisionNumber",m.value
        FROM extraction_runtime.head h JOIN extraction_runtime.snapshot s ON s."extractionId"=h.id AND s.version=h."snapshotVersion"
        CROSS JOIN LATERAL jsonb_path_query_first(s.values,'$[*] ? (@.id == $id)',jsonb_build_object('id',$2::text)) m(value)
        JOIN public."schemaRevision" r ON r.id=(m.value->>'schemaRevisionId')::uuid
        WHERE h.id=ANY($1)`,[ids,valueId])).rows.map(row=>[row.extractionId,row] as const))
      const feedback=(await client.query('SELECT version FROM extraction_runtime."feedbackHead" WHERE id=$1',[projectId])).rows[0]?.version ?? 0
      // Whole-value decisions only (ADR 0049): a table its cells completed, one of them edited, is not this reading approved.
      const corrections=new Map((await client.query(`SELECT DISTINCT ON (c."extractionId") c.* FROM extraction_runtime.correction c
        JOIN extraction_runtime.head h ON h.id=c."extractionId"
        WHERE c."extractionId"=ANY($1) AND c."valueId"=$2 AND c."feedbackVersion"<=$3
        AND NOT (c.decision ? 'approvedCells')
        ORDER BY c."extractionId",c.revision DESC`,[ids,valueId,feedback])).rows
        .map(row=>[row.extractionId as string,row] as const))
      return {truncated,
        untraceableRevisions:new Set(shown.filter(row=>row.sourceRepresentationRevisionId!==anchor.sourceRepresentationRevisionId)
          .map(row=>row.sourceRepresentationRevisionId)).size,
        unmatched:same.filter(row=>!readings.has(row.id)).length,
        readings:same.flatMap(row=> {
          const reading=readings.get(row.id)
          if(!reading) return []
          const value=durableValueSchema.parse(reading.value)
          const {correction,correctionCompatibility}=reviewProjection(corrections.get(row.id) ?? null,value)
          const decision=correction?.decision as {action:'APPROVED'|'EDITED'|'REJECTED'|'PENDING';value?:unknown;choices?:unknown} | undefined
          return [{extractionId:row.id,createdAt:row.createdAt.toISOString(),status:durableStatus(heads.get(row.id)!),snapshotVersion:reading.snapshotVersion,
            schemaRevision:{schemaRevisionId:value.schemaRevisionId,revisionNumber:reading.revisionNumber},node:value.node,processing:value.processing,
            // An edit, or the readings chosen at a Value Disagreement, gives the value review shows (`reviewedValue`).
            modelValue:value.modelValue,disagreement:value.disagreement ?? null,
            decision:decision ? {action:decision.action,...(decision.action==='EDITED' || decision.choices ? {value:decision.value} : {})} : null,
            decisionIncompatible:correctionCompatibility==='incompatible'}]
        })}
    },'REPEATABLE READ') },
    finalize(id: string, input: {snapshotVersion:number;feedbackVersion:number}) { return owned(id,async(client,head)=> {
      const snapshot=(await client.query('SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=$2',[id,input.snapshotVersion])).rows[0]
      const feedback=(await client.query('SELECT version FROM extraction_runtime."feedbackHead" WHERE id=$1',[head.projectId])).rows[0]
      if(!snapshot || !Number.isInteger(input.feedbackVersion) || input.feedbackVersion<0 || input.feedbackVersion>feedback.version) throw new DurableInvalid('Choose a committed review snapshot.')
      const decisions=await cutDecisions(client,id,input.snapshotVersion,input.feedbackVersion)
      const reviewable=durableValueSchema.array().parse(snapshot.values).filter(v=>v.processing==='saved' && !isRetiredNativePlaceholder(v))
      if(reviewable.some(v=>!decisions.some(c=>c.valueId===v.id && c.decision.action!=='PENDING' && reviewFits(c,v))))
        throw new DurableInvalid('Review each saved value in this snapshot before finalizing.')
      const decisionDigest=hash(decisions)
      await client.query(`INSERT INTO extraction_runtime.finalization (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest")
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("extractionId","snapshotVersion","feedbackVersion") DO NOTHING`,[randomUUID(),id,input.snapshotVersion,input.feedbackVersion,decisionDigest])
      return {...input,decisionDigest}
    }) },
    feedback(projectId: string, targetId?: string, selectionId?:string) { return runtimeTransaction(source,async client=> {
      const owns = await client.query('SELECT id FROM public."projectContext" WHERE id=$1 AND "researcherAccountId"=$2', [projectId,owner])
      if (!owns.rowCount) throw new DurableNotFound('That Project was not found.')
      const rows=(await client.query(`SELECT c.*,e."sourceDocumentId" FROM extraction_runtime.correction c
        JOIN public.extraction e ON e.id=c."extractionId" WHERE c."projectId"=$1 ORDER BY c."feedbackVersion" DESC`,[projectId])).rows
      const target=targetId?await ownedHead(client,owner,targetId):null
      if(target && target.projectId!==projectId) throw new DurableNotFound('That target was not found in this Project.')
      if(selectionId&&!target)throw new DurableInvalid('Choose an Extraction for this input selection.')
      const selection=target?(await client.query('SELECT "schemaTree" FROM extraction_runtime.selection WHERE id=$1 AND "extractionId"=$2',[selectionId??target.selectionId,target.id])).rows[0]:null
      if(target&&!selection)throw new DurableNotFound('That input selection was not found for this Extraction.')
      const nodes=new Map<string,ReturnType<typeof parseExtractionSchema>['schemaNodes'][number]>()
      const visit=(items:ReturnType<typeof parseExtractionSchema>['schemaNodes'])=> {for(const node of items){nodes.set(node.id,node);if(node.children)visit(node.children)}}
      if(selection)visit(executionDefinition(selection.schemaTree).schemaNodes)
      // A value's newest revision is its active decision, as capture_unit reads it, and the revision a write must name.
      // A cell approval can be that revision: it is not listed as a correction, yet it supersedes the ones before it.
      const newest=new Map<string,number>()
      return rows.flatMap(row=> {
        const key=row.extractionId+':'+row.valueId
        if(!newest.has(key))newest.set(key,row.revision)
        if('approvedCells' in row.decision)return []
        const reviewRevision=newest.get(key)!,node=nodes.get(row.candidate.fieldId)
        return {...row,active:row.revision===reviewRevision,reviewRevision,targetCompatibility:!target?'not_evaluated':node&&fieldMeaning(node)===row.candidate.meaning&&adaptedCorrection(row.candidate.node,node,row.candidate.value)!==undefined?'compatible':'incompatible'}
      })
    }) },
    /** Bulk read of latest durable value cuts for Batch Compare without N+1 head/values round-trips. */
    async comparePages(extractionIds: readonly string[]) {
      const uniqueIds = [...new Set(extractionIds)]
      if (uniqueIds.length === 0) return new Map()
      return runtimeTransaction(source, async (client) => {
        // Pin both mutable heads in a single READ COMMITTED statement. Everything below reads by those versions.
        const headRows = (await client.query(`SELECT h.*, sel."schemaRevisionId" AS "selectionSchemaRevisionId",
            COALESCE(f.version, 0) AS "cutFeedbackVersion"
          FROM extraction_runtime.head h
          JOIN public.extraction e ON e.id = h.id
          JOIN public."sourceDocument" d ON d.id = e."sourceDocumentId"
          JOIN public."projectContext" p ON p.id = d."projectContextId"
          JOIN extraction_runtime.selection sel ON sel.id = h."selectionId" AND sel."extractionId" = h.id
          LEFT JOIN extraction_runtime."feedbackHead" f ON f.id = h."projectId"
          WHERE h.id = ANY($1::uuid[]) AND p."researcherAccountId" = $2 AND NOT h.deleted`, [uniqueIds, owner])).rows
        if (headRows.length === 0) return new Map()

        const heads: DurableHead[] = []
        const selectionRevisions = new Map<string, string>()
        const feedbackByExtraction = new Map<string, number>()
        for (const raw of headRows) {
          const { selectionSchemaRevisionId, cutFeedbackVersion, ...headFields } = raw as Record<string, unknown> & {
            selectionSchemaRevisionId: string
            cutFeedbackVersion: number
          }
          const head = durableHeadSchema.parse(headFields)
          heads.push(head)
          selectionRevisions.set(head.id, selectionSchemaRevisionId)
          feedbackByExtraction.set(head.id, cutFeedbackVersion)
        }

        const headsWithSnapshot = heads.filter((h) => h.snapshotVersion > 0)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const snapshotsByExtraction = new Map<string, { values: unknown; coverage: any; schemaRevisionId: string }>()
        if (headsWithSnapshot.length > 0) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const snapshotRows = (await client.query<{ extractionId: string; version: number; values: unknown; coverage: any; schemaRevisionId: string }>(
            `SELECT s."extractionId", s.version, s.values, s.coverage, i."schemaRevisionId"
             FROM extraction_runtime.snapshot s
             JOIN extraction_runtime.selection i ON i.id = s."selectionId" AND i."extractionId" = s."extractionId"
             JOIN unnest($1::uuid[], $2::int[]) AS target("extractionId", version)
               ON s."extractionId" = target."extractionId" AND s.version = target.version`,
            [headsWithSnapshot.map((h) => h.id), headsWithSnapshot.map((h) => h.snapshotVersion)],
          )).rows
          for (const row of snapshotRows) {
            snapshotsByExtraction.set(row.extractionId, row)
          }
        }

        const targetFeedbacks = heads.map((h) => feedbackByExtraction.get(h.id) ?? 0)
        type BulkCorrectionRow = Correction & {
          targetExtractionId: string
          targetValueId: string
          reviewRevision: number
          cutApprovedCells: ResultPath[] | null
          cutEditedCells: CellEdit[] | null
        }
        const correctionRows = (await client.query<BulkCorrectionRow>(
          `WITH target("extractionId", "snapshotVersion", "feedbackVersion") AS (
             SELECT * FROM unnest($1::uuid[], $2::int[], $3::int[])
           ),
           revisions AS (
             SELECT c."extractionId", c."valueId",
               max(c.revision) AS "reviewRevision",
               max(c.revision) FILTER (WHERE NOT (c.decision ? 'approvedCells') OR c."snapshotVersion" = t."snapshotVersion") AS "projectedRevision",
               max(c.revision) FILTER (WHERE (c.decision ? 'approvedCells' AND c."snapshotVersion" = t."snapshotVersion")
                 OR (NOT (c.decision ? 'approvedCells') AND c.decision->>'action' <> 'APPROVED')) AS "cellRevision"
             FROM extraction_runtime.correction c
             JOIN target t ON t."extractionId" = c."extractionId" AND c."feedbackVersion" <= t."feedbackVersion"
             GROUP BY c."extractionId", c."valueId"
           )
           SELECT review.*, revisions."extractionId" AS "targetExtractionId", revisions."valueId" AS "targetValueId",
             revisions."reviewRevision",
             cells.decision->'approvedCells' AS "cutApprovedCells",
             cells.decision->'editedCells' AS "cutEditedCells"
           FROM revisions
           LEFT JOIN extraction_runtime.correction review
             ON review."extractionId" = revisions."extractionId"
             AND review."valueId" = revisions."valueId"
             AND review.revision = revisions."projectedRevision"
           LEFT JOIN extraction_runtime.correction cells
             ON cells."extractionId" = revisions."extractionId"
             AND cells."valueId" = revisions."valueId"
             AND cells.revision = revisions."cellRevision"
           ORDER BY revisions."extractionId", revisions."valueId"`,
          [heads.map((h) => h.id), heads.map((h) => h.snapshotVersion), targetFeedbacks],
        )).rows

        const correctionsByExtraction = new Map<string, Map<string, BulkCorrectionRow>>()
        for (const row of correctionRows) {
          let byValue = correctionsByExtraction.get(row.targetExtractionId)
          if (!byValue) {
            byValue = new Map()
            correctionsByExtraction.set(row.targetExtractionId, byValue)
          }
          byValue.set(row.targetValueId, row)
        }

        const entries = heads.map((head) => {
          const snapshot = snapshotsByExtraction.get(head.id)
          const allValues = snapshot ? durableValueSchema.array().parse(snapshot.values).filter(value => !isRetiredNativePlaceholder(value)) : []
          const correctionsByValue = correctionsByExtraction.get(head.id)
          const projected = allValues.map((value) => {
            const links = value.evidence.map(({ anchorId, producer }) =>
              'support' in producer ? unifiedEvidenceLink(producer, anchorId) : plainEvidenceLink(producer, anchorId),
            )
            const saved = correctionsByValue?.get(value.id)
            const projection = reviewProjection(saved?.id ? saved : null, value)
            const approvedCells: ResultPath[] | undefined = saved?.cutApprovedCells ?? undefined
            const editedCells: CellEdit[] | undefined = saved?.cutEditedCells ?? undefined
            const revision: number | undefined = saved?.reviewRevision
            return {
              ...value,
              links,
              ...projection,
              ...(revision === undefined ? {} : { reviewRevision: revision }),
              ...(approvedCells === undefined ? {} : { approvedCells }),
              ...(editedCells === undefined ? {} : { editedCells }),
            }
          })
          const saved = projected.filter((value) => value.processing === 'saved')
          const count = (action: string) => saved.filter((value) => value.correction?.decision.action === action).length
          const reviewCounts = {
            required: saved.length,
            approved: count('APPROVED'),
            edited: count('EDITED'),
            rejected: count('REJECTED'),
            toCheck: saved.filter((value) => !value.correction || value.correction.decision.action === 'PENDING').length,
          }
          const schemaRevisionId = snapshot?.schemaRevisionId ?? selectionRevisions.get(head.id)!
          const feedbackVersion = feedbackByExtraction.get(head.id) ?? 0
          return [
            head.id,
            {
              extractionId: head.id,
              snapshotVersion: head.snapshotVersion,
              assessmentVersion: 0,
              feedbackVersion,
              finalization: null,
              review: null,
              reviewCounts,
              status: durableStatus(head),
              coverage: snapshot?.coverage ?? null,
              schemaRevisionId,
              schemaRevisions: [] as ResultSchemaRevision[],
              total: projected.length,
              values: projected,
              next: null,
            },
          ] as const
        })
        return new Map(entries)
      })
    },
  }
}

/** Reconciliation reads committed handoffs, enqueues deterministic identities,
 * and records the receipt. A crash between these operations re-enqueues safely. */
export async function reconcileDurableAttempts(enqueue: (attempt: {id:string;extractionId:string;workflowId:string;owner:string;sourcePin:unknown;batch:boolean;projectContextId:string;sourceDocumentId:string}) => Promise<void>, source: Pool = sharedPool, statuses?: (ids:readonly string[])=>Promise<ReadonlyMap<string,string>>) {
  if(statuses) {
    const stalled=(await source.query(`SELECT h.id,h."attemptId",h.fence,a."workflowId" FROM extraction_runtime.head h
      JOIN extraction_runtime.attempt a ON a.id=h."attemptId" WHERE a.outcome IS NULL
      AND (h."leaseUntil" IS NULL OR h."leaseUntil"<clock_timestamp()) AND h.acknowledgement IN ('RUNNING','QUEUED')`)).rows
    for(const row of stalled) {
      const captures=(await source.query('SELECT id FROM extraction_runtime.capture WHERE "extractionId"=$1',[row.id])).rows
      const ids=[row.workflowId,...captures.map(c=>`kei-call:${row.attemptId}:${c.id}`)]
      const states=await statuses(ids)
      const live=new Set(['PENDING','ENQUEUED','DELAYED'])
      if(!states.has(row.workflowId)||live.has(states.get(row.workflowId)!))continue
      if(ids.slice(1).some(id=>live.has(states.get(id)??'')||['CANCELLED','MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(states.get(id)??'')))continue
      await runtimeTransaction(source,async client=> {
        const current=(await client.query(`SELECT * FROM extraction_runtime.head WHERE id=$1 AND "attemptId"=$2 AND fence=$3
          AND ("leaseUntil" IS NULL OR "leaseUntil"<clock_timestamp()) FOR UPDATE`,[row.id,row.attemptId,row.fence])).rows[0]
        if(!current||!['RUNNING','QUEUED'].includes(current.acknowledgement))return
        // All native workflow calls have terminated and the database lease has
        // expired. Unsaved outputs stay unfinished; no completion is fabricated.
        const snapshot = (await client.query(`SELECT coverage FROM extraction_runtime.snapshot
          WHERE "extractionId"=$1 AND version=$2`, [row.id, current.snapshotVersion])).rows[0]
        const completion = snapshot?.coverage?.finalizedAttempt
        const complete = completion?.complete === true && completion.attemptId === current.attemptId &&
          completion.generation === current.generation && completion.selectionId === current.selectionId
        const outcome = current.intent === 'STOP' ? 'STOPPED' : complete ? 'COMPLETED' : 'FAILED'
        await client.query('UPDATE extraction_runtime.capture SET "inFlight"=false WHERE "extractionId"=$1',[row.id])
        await client.query('UPDATE extraction_runtime.attempt SET outcome=$2,failure=$3 WHERE id=$1 AND outcome IS NULL',[row.attemptId,outcome,outcome==='FAILED'?{code:'execution_interrupted'}:null])
        await client.query(`UPDATE extraction_runtime.head SET acknowledgement=$2,"leaseOwner"=NULL,"leaseUntil"=NULL,
          intent=CASE WHEN intent='STOP' THEN 'STOP' ELSE 'PAUSE' END WHERE id=$1`,[row.id,outcome])
      })
    }
  }
  await runtimeTransaction(source,async client => {
    const heads = (await client.query(`SELECT * FROM extraction_runtime.head WHERE "pendingResume"
      AND acknowledgement IN ('PAUSED','FAILED') AND intent='PAUSE' AND NOT deleted AND "pendingSelectionId" IS NULL FOR UPDATE`)).rows
    for (const raw of heads) await createAttempt(client,durableHeadSchema.parse(raw))
  })
  const rows = await source.query(`SELECT a.id,a."extractionId",a."workflowId",p."researcherAccountId" AS owner,h."sourcePin",(e."batchExtractionId" IS NOT NULL) AS batch,
    p.id AS "projectContextId",s.id AS "sourceDocumentId"
    FROM extraction_runtime.dispatch d JOIN extraction_runtime.attempt a ON a.id=d.id
    JOIN extraction_runtime.head h ON h.id=a."extractionId" JOIN public.extraction e ON e.id=h.id
    JOIN public."sourceDocument" s ON s.id=e."sourceDocumentId" JOIN public."projectContext" p ON p.id=s."projectContextId"
    WHERE NOT d.received AND NOT h.deleted AND h."attemptId"=a.id AND a.outcome IS NULL
      AND h.acknowledgement NOT IN ('STOPPED','COMPLETED','FAILED','PAUSED') LIMIT 100`)
  for (const row of rows.rows) {
    await enqueue(row)
    await source.query('UPDATE extraction_runtime.dispatch SET received=true WHERE id=$1', [row.id])
  }
}

export type DurableRead = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['read']>>
export type DurablePage = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['page']>>
export type DurableHistory = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['history']>>
export type DurableHistorySummary = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['historySummary']>>

export async function setFeedbackIncluded(owner:string,projectId:string,input:{id:string;expectedRevision:number;included:boolean},source:Pool=sharedPool) {
  const repository=createDurableRepository(owner,source)
  const corrections=await repository.feedback(projectId)
  const selected=corrections.find(c=>c.id===input.id)
  if(!selected) throw new DurableNotFound('That correction was not found.')
  // Inclusion edits keep the same immutable source example; they do not
  // reinterpret it against today's artifacts or drop its Evidence metadata.
  return repository.saveCorrection(selected.extractionId,selected.valueId,{...selected.decision,expectedRevision:input.expectedRevision,included:input.included},
    async()=>JSON.parse(selected.candidate.sourceContext) as Record<string,unknown>)
}

/** Tombstones retain their graph until no native writer or recoverable workflow
 * can reference it. Called by the existing DBOS reconciler, never a new worker. */
export async function collectDeletedDurableGraphs(statuses:(ids:readonly string[])=>Promise<ReadonlyMap<string,string>>,source:Pool=sharedPool,
  history?:{remove:(extractionId:string,fence:number)=>Promise<boolean>;cancelQueued:(id:string)=>Promise<void>}) {
  const reviewIdle = `NOT EXISTS (SELECT FROM extraction_runtime."reviewJob" j JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId"
    WHERE s."extractionId"=h.id AND j.state='running' AND j.available>clock_timestamp())`
  const rows=(await source.query(`SELECT h.id,h."projectId",h.fence FROM extraction_runtime.head h WHERE h.deleted AND ${reviewIdle}
    AND (h."leaseUntil" IS NULL OR h."leaseUntil"<clock_timestamp())`)).rows
  let removed=0
  for(const row of rows) {
    const attempts=(await source.query('SELECT id,"workflowId" FROM extraction_runtime.attempt WHERE "extractionId"=$1',[row.id])).rows
    const captures=(await source.query('SELECT id,"reservationAttemptId","inFlight" FROM extraction_runtime.capture WHERE "extractionId"=$1',[row.id])).rows
    // An older attempt can still have native calls after its linked replacement.
    const reviews=(await source.query(`SELECT l.id FROM extraction_runtime."reviewLease" l
      JOIN extraction_runtime.snapshot s ON s.id=l."snapshotId" WHERE s."extractionId"=$1`,[row.id])).rows
    const ids=[...reviews.map(l=>`kei-review:${l.id}`),...attempts.map(a=>a.workflowId),...attempts.flatMap(a=>captures.map(c=>`kei-call:${a.id}:${c.id}`))]
    const states=await statuses(ids),live=new Set(['PENDING','ENQUEUED','DELAYED'])
    if(history) for(const id of ids) if(states.get(id)==='ENQUEUED') await history.cancelQueued(id)
    if(ids.some(id=>live.has(states.get(id)??'')))continue
    if(!history && (ids.some(id=>['CANCELLED','MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(states.get(id)??'')) ||
      captures.some(c=>c.inFlight&&!['SUCCESS','ERROR'].includes(states.get(`kei-call:${c.reservationAttemptId}:${c.id}`)??''))))continue
    // Delete DBOS inputs, steps and outputs while the tombstoned graph still
    // retains every identity. A crash can retry this idempotent cleanup.
    if(history&&!await history.remove(row.id,row.fence))continue
    removed+=await runtimeTransaction(source,async client=> {
      const current=(await client.query(`SELECT id FROM extraction_runtime.head h WHERE id=$1 AND deleted AND fence=$2 AND ${reviewIdle}
        AND ("leaseUntil" IS NULL OR "leaseUntil"<clock_timestamp()) FOR UPDATE`,[row.id,row.fence])).rows[0]
      if(!current)return 0
      await client.query('DELETE FROM extraction_runtime.correction WHERE "extractionId"=$1',[row.id])
      await client.query('DELETE FROM extraction_runtime.head WHERE id=$1',[row.id])
      await client.query(`DELETE FROM extraction_runtime."feedbackHead" WHERE id=$1 AND NOT EXISTS (SELECT FROM public."projectContext" WHERE id=$1)
        AND NOT EXISTS (SELECT FROM extraction_runtime.head WHERE "projectId"=$1)`,[row.projectId])
      return 1
    })
  }
  return removed
}

/** The successful write acknowledgement; its id names the correction, not the value. */
export type DurableCellReceipt = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['saveCellApproval']>>
export type DurableCorrectionReceipt = Awaited<ReturnType<ReturnType<typeof createDurableRepository>['saveCorrection']>>

export type ExtractionWorkflowMetadata = Readonly<{
  workflowId: string
  extractionId: string
  batchExtractionId: string | null
  projectContextId: string
  schemaRevisionId: string
  strategy: 'ARTICLE' | 'CATALOG'
  schemaBytes?: number | null
  requestedModels: ExtractionModelChoice | null
  modelProfile: string
  modelProfileResolved: boolean
  artifactReference: string
  artifactSha256: string
  durableStatus: DurableStatus
  attemptOutcome: 'COMPLETED' | 'PAUSED' | 'FAILED' | 'STOPPED' | null
  attemptCount: number
  recordsFinal: boolean
  totalRecords: number | null
  completedCaptures: number
  totalCaptures: number
}>

export function modelProfileKey(models: unknown): string {
  const chosen = modelChoice(models)
  if (!chosen) return 'default'
  return `fields=${chosen.fields ?? ''};reasoning=${chosen.reasoning ?? ''}`
}

export function resolvedModelProfileKey(
  resolvedModels: unknown,
  requestedModels?: unknown,
): { modelProfile: string; modelProfileResolved: boolean } {
  if (resolvedModels && typeof resolvedModels === 'object' && !Array.isArray(resolvedModels)) {
    const models = resolvedModels as { fields?: { model?: unknown }; reasoning?: { model?: unknown } }
    const fieldsModel = typeof models.fields?.model === 'string' && models.fields.model ? models.fields.model : null
    const reasoningModel = typeof models.reasoning?.model === 'string' && models.reasoning.model ? models.reasoning.model : null
    if (fieldsModel && reasoningModel) {
      return {
        modelProfile: `fields=${fieldsModel};reasoning=${reasoningModel}`,
        modelProfileResolved: true,
      }
    }
  }
  return {
    modelProfile: modelProfileKey(requestedModels),
    modelProfileResolved: false,
  }
}

function toWorkflowMetadata(row: {
  workflowId: string
  extractionId: string
  batchExtractionId: string | null
  projectContextId: string
  schemaRevisionId: string
  strategy: string
  schemaBytes?: number | null
  method: unknown
  resolvedModels: unknown
  artifactReference: string
  artifactSha256: string
  intent: string
  acknowledgement: string
  attemptOutcome: string | null
  attemptCount: number
  totalRecords: number | null
  completedCaptures: number
  totalCaptures: number
}): ExtractionWorkflowMetadata {
  const method = row.method as { models?: unknown } | null | undefined
  const requestedModels = modelChoice(method?.models)
  const { modelProfile, modelProfileResolved } = resolvedModelProfileKey(row.resolvedModels, requestedModels)
  const attemptOutcome =
    row.attemptOutcome === 'COMPLETED' ||
    row.attemptOutcome === 'PAUSED' ||
    row.attemptOutcome === 'FAILED' ||
    row.attemptOutcome === 'STOPPED'
      ? row.attemptOutcome
      : null
  return {
    workflowId: row.workflowId,
    extractionId: row.extractionId,
    batchExtractionId: row.batchExtractionId,
    projectContextId: row.projectContextId,
    schemaRevisionId: row.schemaRevisionId,
    strategy: row.strategy === 'CATALOG' ? 'CATALOG' : 'ARTICLE',
    schemaBytes: row.schemaBytes ?? null,
    requestedModels,
    modelProfile,
    modelProfileResolved,
    artifactReference: row.artifactReference,
    artifactSha256: row.artifactSha256,
    durableStatus: durableStatus({
      intent: row.intent,
      acknowledgement: row.acknowledgement,
    } as DurableHead),
    attemptOutcome,
    attemptCount: row.attemptCount,
    recordsFinal: row.totalRecords !== null,
    totalRecords: row.totalRecords,
    completedCaptures: row.completedCaptures,
    totalCaptures: row.totalCaptures,
  }
}

const METADATA_SELECT = `
  SELECT a."workflowId", a."extractionId", e."batchExtractionId",
    h."projectId" AS "projectContextId", sel."schemaRevisionId", h.strategy,
    octet_length(sel."schemaTree"::text)::int AS "schemaBytes",
    sel.method, eff.configuration->'models' AS "resolvedModels",
    sr."artifactReference", sr."artifactSha256",
    h.intent, h.acknowledgement, a.outcome AS "attemptOutcome",
    (SELECT count(*)::int
       FROM extraction_runtime.attempt other
       WHERE other."extractionId" = a."extractionId" AND other."selectionId" = a."selectionId") AS "attemptCount",
    (SELECT jsonb_array_length(p.manifest->'units')::int
       FROM extraction_runtime.plan p
       WHERE p."extractionId" = h.id AND p.stage = 'unified-records'
         AND p.manifest->>'selectionId' = h."selectionId"::text
       ORDER BY p.generation DESC LIMIT 1) AS "totalRecords",
    COALESCE((SELECT count(*) FILTER (WHERE o.id IS NOT NULL)::int
       FROM extraction_runtime.capture c
       LEFT JOIN extraction_runtime.checkpoint o ON o.id = c.id
       WHERE c."extractionId" = h.id AND c."selectionId" = h."selectionId"), 0) AS "completedCaptures",
    COALESCE((SELECT count(*)::int
       FROM extraction_runtime.capture c
       WHERE c."extractionId" = h.id AND c."selectionId" = h."selectionId"), 0) AS "totalCaptures"
  FROM extraction_runtime.attempt a
  JOIN extraction_runtime.head h ON h.id = a."extractionId" AND NOT h.deleted
  JOIN public.extraction e ON e.id = h.id
  JOIN extraction_runtime.selection sel ON sel.id = a."selectionId"
  LEFT JOIN extraction_runtime.effective eff ON eff.id = a."selectionId"
  JOIN public."sourceRepresentationRevision" sr ON sr.id = h."sourceRevisionId"`

/** Reads free_studio metadata for kei-extract workflow IDs so Studio can join DBOS queue timings in Node memory. */
export async function readExtractionWorkflowMetadata(
  workflowIds: readonly string[],
  source: Pool = sharedPool,
): Promise<ReadonlyMap<string, ExtractionWorkflowMetadata>> {
  const unique = [...new Set(workflowIds)]
  if (unique.length === 0) return new Map()
  const { rows } = await source.query<Parameters<typeof toWorkflowMetadata>[0]>(
    `${METADATA_SELECT} WHERE a."workflowId" = ANY($1::text[])`,
    [unique],
  )
  return new Map(rows.map((row) => [row.workflowId, toWorkflowMetadata(row)]))
}

/** Reads active attempt metadata for every non-deleted member Extraction in the named Batch Extractions. */
export async function readBatchAttemptMetadata(
  batchExtractionIds: readonly string[],
  source: Pool = sharedPool,
): Promise<ReadonlyMap<string, ExtractionWorkflowMetadata>> {
  const unique = [...new Set(batchExtractionIds)]
  if (unique.length === 0) return new Map()
  const { rows } = await source.query<Parameters<typeof toWorkflowMetadata>[0]>(
    `${METADATA_SELECT} WHERE e."batchExtractionId" = ANY($1::uuid[]) AND h."attemptId" = a.id`,
    [unique],
  )
  return new Map(rows.map((row) => [row.extractionId, toWorkflowMetadata(row)]))
}
