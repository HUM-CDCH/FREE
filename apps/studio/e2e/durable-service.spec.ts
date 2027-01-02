import { activeMethod, REFERENCE_ARTICLE } from 'extraction/extraction-method'
import ExcelJS from 'exceljs'
import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
import {expect,test,type Page} from '@playwright/test'
import {stableJson,withPoolClientTransaction} from 'db'
import {initializeDurableExtraction} from 'extraction/durable'
import type {DurableValue} from 'extraction/durable-contract'
import { decodeParsedDocument } from 'extraction/parsed-document'
import type {SchemaNode} from 'extraction/schema'
import { getModelConfigResponseSchema } from '../shared/modelConfig.contract.js'
import { documentReopenResponseSchema } from '../shared/projectContext.contract.js'
import {E2E_ORIGIN,loginResearcher} from './auth.js'
import {cataloguePdf,startRealService,textPdf} from './realService.js'
import {admit,settle} from './sourceIngestion.js'
import { openRailView } from './rail.js'

const siteNodes:SchemaNode[]=[{id:'site',name:'site',type:'verbatim-string'},{id:'finds',name:'finds',type:'verbatim-string'},{id:'year',name:'year',type:'integer'}]
const methods=['article','unified'] as const
type Method=typeof methods[number]
/** A readable CSV header names a field's column after it, or flattens the field into path columns under it (`sites.0.site`). */
const hasColumn=(header:string,name:string)=>header.split(',').some(column=>column===name||column.startsWith(`${name}.`))

// Historical text projections, table structure and Surya assertions need explicit conversion settings.
async function loginWithNativeConversion(page: Page) {
  await loginResearcher(page, randomUUID())
  const current = await page.request.get('/api/model_config')
  expect(current.ok(), await current.text()).toBe(true)
  const { config } = getModelConfigResponseSchema.parse(await current.json())
  const saved = await page.request.put('/api/model_config', {
    headers: { Origin: E2E_ORIGIN },
    data: { config: { ...config, ingestionModels: { ocr: 'surya' } } },
  })
  expect(saved.ok(), await saved.text()).toBe(true)
}

async function seedNative(page:Page,project:string,sourceId:string,method:Method,
  options:{nodes?:SchemaNode[];schemaRevisionId?:string;articleContext?:'full'|'bounded';models?:{fields:'gliformer'|'instruct';reasoning:'instruct'};defaults?:12;entry_version?:10|11|12|13}={}) {
  const reopen=await (await page.request.get(`/api/project-contexts/${project}/source-documents/${sourceId}/reopen`)).json()
  const sourceRevisionId=reopen.sourceRepresentation.sourceRepresentationId as string
  const nodes=options.nodes??(method==='article'?[{id:'sites',name:'sites',type:'array' as const,children:siteNodes}]
:siteNodes)
  const tree={recordDescription:method==='article'?'All numbered sites in this document.':'One numbered catalogue entry.',schemaNodes:nodes}
  let schemaRevisionId=options.schemaRevisionId
  if(!schemaRevisionId) {
    const revision=await page.request.post('/api/schema-revisions',{headers:{Origin:E2E_ORIGIN},data:{projectContextId:project,...tree,recordScope:method==='article'?'document':'records'}})
    expect(revision.status(),await revision.text()).toBe(201)
    schemaRevisionId=(await revision.json()).revision.schemaRevisionId as string
  }
  const id=randomUUID()
  const strategy=method==='article'?'ARTICLE':'CATALOG'
  const settings={[method]:method==='unified'?{defaults:options.defaults??12,...(options.entry_version && {entry_version:options.entry_version})}:method==='article'
    ?(options.articleContext==='bounded'
      ?{context:'bounded',context_tokens:8192,overlap_passages:0,grounding:'semantic',grounding_overflow:'windows',document_overflow:'batches'}
      :{...REFERENCE_ARTICLE,...(options.articleContext?{context:options.articleContext,context_tokens:8192}:{})}):null},models=options.models??null
  // All callers start the service helper, which refuses every database except
  // its owned guarded stack. Use the normal initializer to seed saved producer data.
  await withPoolClientTransaction(async(_tx,client)=>{
    const representation=(await client.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[sourceRevisionId])).rows[0]
    await client.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedModels","requestedSettings") VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id,sourceId,sourceRevisionId,schemaRevisionId,strategy,models,settings])
    await initializeDurableExtraction(client,id,{projectContextId:project,sourceRepresentationRevisionId:sourceRevisionId,schemaRevisionId,schemaTree:tree,
      strategy,preprocessId:representation.preprocessId,requestedModels:models,requestedSettings:settings})
  })
  return id
}

const continuedArticles = [
  {
    name: 'harbor-notice',
    pages: [['Harbor tide notice', 'Inspection results follow.', 'Both gates opened before dawn.', 'The east gate will close at noon.']],
    lines: ['Inspection results follow.', 'Both gates opened before dawn.', 'The east gate will close at noon.'],
    expectedPages: [1],
    openings: 1,
  },
  {
    name: 'orchard-notebook',
    pages: [
      ['Orchard field notes', 'Observations begin here.', 'The southern plot flowered first.', 'Observations begin here.'],
      ['Pruning created three healthy shoots.', 'Bees visited before noon.', 'Irrigation restarted after lunch.'],
    ],
    lines: ['Observations begin here.', 'Pruning created three healthy shoots.', 'Bees visited before noon.'],
    expectedPages: [1, 2],
    openings: 2,
  },
]

for (const article of continuedArticles) {
  test(`multi-block Article evidence in ${article.name}`, async ({ page }, testInfo) => {
    test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL), 'This case scripts which source block the verifier selects.')
    const section = article.lines.join(' ')
    const service = await startRealService(testInfo.outputPath('continued-evidence-worker.log'), {
      articleReading: () => ({ section }),
      articleGrounding: prompt => {
        const openings = [...prompt.matchAll(/^(E\d+): (.*)$/gm)]
          .filter(([, , text]) => text?.includes(article.lines[0]!))
        if (openings.length !== article.openings)
          throw new Error(`Expected ${article.openings} independently labelled openings, got ${openings.length}.`)
        return { C1: openings.at(-1)![1]! }
      },
    })
    try {
      await loginWithNativeConversion(page)
      const created = await page.request.post('/api/project-contexts', {
        headers: { Origin: E2E_ORIGIN }, data: { name: 'Continued Article evidence' },
      })
      expect(created.status()).toBe(201)
      const project = (await created.json()).projectContext.projectContextId as string
      const ingestion = await settle(page, project,
        await admit(page, project, textPdf(article.pages), `${article.name}.pdf`), 180_000)
      expect(ingestion.status, JSON.stringify(ingestion)).toBe('succeeded')
      if (ingestion.status !== 'succeeded') throw new Error('The native PDF was not published.')
      const sourceId = ingestion.sourceDocumentId
      const id = await seedNative(page, project, sourceId, 'article', {
        nodes: [{ id: 'section', name: 'section', type: 'string' }],
      })
      await service.reconcileDurable()
      const root = `/api/extractions/${id}/durable`
      await expect.poll(async () => {
        const state = await (await page.request.get(root)).json()
        if (state.status === 'FAILED') throw new Error(JSON.stringify(state.failure))
        return state.status
      }, { timeout: 120_000 }).toBe('COMPLETED')

      const saved = await (await page.request.get(`${root}/values`)).json()
      expect(saved.values[0].modelValue).toBe(section)
      const link = saved.values[0].links[0]
      expect(link.verbatim).toBe(true)
      const spans = link.location.textSpans as { segment: string }[]
      expect(spans.length).toBeGreaterThan(1)
      expect([...new Set(spans.map(({ segment }) => Number(segment.slice(1).split('_')[0])))]).toEqual(article.expectedPages)

      await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}`)
      await openRailView(page, 'Results')
      // Cold-start PDF.js independently of the interaction timeout. A slow
      // document load must not mask whether selecting the field shows all spans.
      await expect(page.getByRole('button', { name: 'Page thumbnails' })).toBeEnabled({ timeout: 30_000 })
      await page.getByRole('button', { name: /^To check section / }).click()
      for (const { segment } of spans)
        await expect(page.locator(`.parsed-evidence-highlight.selected[data-evidence-anchor-id="a_${segment}"]`).first()).toBeAttached()
      await page.screenshot({ path: testInfo.outputPath('pdf-evidence.png') })

      await page.getByRole('group', { name: 'Document view' }).getByRole('button', { name: 'Markdown', exact: true }).click()
      const marks = page.getByLabel('Parsed Markdown').locator('button[data-evidence-anchor-id][aria-current="true"]')
      await expect(marks).toHaveCount(spans.length)
      expect((await marks.allTextContents()).join(' ').replace(/\s+/g, ' ')).toBe(section)
      await page.screenshot({ path: testInfo.outputPath('markdown-evidence.png') })
    } finally { await service.close() }
  })
}

for(const method of methods) {
  test(`native ${method} controls drain a real worker and retained review survives reload and export`,async({page},testInfo)=>{
    // The counted hold belongs to the deterministic provider. Real-model
    // interoperability is a separate run without exact answer/count assertions.
    test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL),'The drain assertion needs the counted provider hold.')
    const service=await startRealService(testInfo.outputPath('durable-worker.log'))
    try {
      await loginWithNativeConversion(page)
      const headers={Origin:E2E_ORIGIN}
      const created=await page.request.post('/api/project-contexts',{headers,data:{name:`Native durable ${method}`}})
      expect(created.status()).toBe(201)
      const project=(await created.json()).projectContext.projectContextId as string
      const ingestion=await settle(page,project,await admit(page,project,cataloguePdf(),'native.pdf'),180_000)
      expect(ingestion.status,JSON.stringify(ingestion)).toBe('succeeded')
      if(ingestion.status!=='succeeded')throw new Error('The disposable native source was not published.')
      const sourceId=ingestion.sourceDocumentId
      service.holdNextExtraction()
      const id=await seedNative(page,project,sourceId,method,method==='unified'?{defaults:12,entry_version:11}:{})
      await service.reconcileDurable()
      await expect.poll(()=>service.extractionHeld(),{timeout:60_000}).toBe(true)
      const state=async()=>await (await page.request.get(`/api/extractions/${id}/durable`)).json()
      expect((await state()).counts.inFlight).toBeGreaterThan(0)
      await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}`)
      await openRailView(page,'Results')
      const rail=page.getByRole('complementary',{name:'Chat, template and results'})
      await page.getByRole('button',{name:'Pause extraction',exact:true}).click()
      await expect(rail.getByText('Pausing',{exact:true})).toBeVisible()
      expect((await state()).counts.inFlight).toBeGreaterThan(0)
      const before=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
      const captured=before.captures.filter((capture:{request:unknown})=>capture.request!==null)
      expect(captured.length).toBeGreaterThan(0)
      service.releaseExtraction()
      await expect.poll(async()=>{
        const head=await state()
        if(head.status==='FAILED') {
          await writeFile(testInfo.outputPath('failed-native-history.json'),JSON.stringify(await (await page.request.get(`/api/extractions/${id}/durable/history`)).json(),null,2))
          throw new Error(JSON.stringify(head.failure))
        }
        return head.status
      },{timeout:60_000}).toBe('PAUSED')
      expect((await state()).counts.inFlight).toBe(0)
      await page.getByRole('button',{name:'Resume extraction',exact:true}).click()
      await expect.poll(async()=>{
        const head=await state()
        if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
        return head.status
      },{timeout:180_000}).toBe('COMPLETED')
      expect((await state()).extractionId).toBe(id)
      const after=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
      for(const original of captured)expect(after.captures.find((capture:{id:string})=>capture.id===original.id).request).toEqual(original.request)
      const saved=await (await page.request.get(`/api/extractions/${id}/durable/values`)).json()
      const value=saved.values.find((each:{processing:string;node:{type:string}})=>each.processing==='saved'&&['string','verbatim-string'].includes(each.node.type))??saved.values.find((each:{processing:string})=>each.processing==='saved')
      expect(value).toBeDefined()
      const proofs=value.evidence.map((link:DurableValue['evidence'][number])=>link.producer)
      const expectedRaw=method==='article'?'Hill':value.modelValue
      if(method==='article')expect(value.modelValue).toContainEqual({site:'Hill',finds:'pottery',year:1801})
      else expect(['Hill','Valley','pottery','flint']).toContain(value.modelValue)
      expect(proofs.some((proof:DurableValue['evidence'][number]['producer'])=>
        ('raw' in proof ? proof.raw : 'text' in proof ? proof.text : proof.location?.raw)===expectedRaw)).toBe(true)
      expect(saved.values.some((row:DurableValue)=>row.evidence.some(link=>'context' in link.producer && link.producer.context?.length))).toBe(true)
      await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}&value=${encodeURIComponent(value.id)}`)
      await openRailView(page,'Results')
      const review=page.getByRole('region',{name:`Review ${value.node.name}`,exact:true})
      await review.getByRole('button',{name:'Edit',exact:true}).click()
      const corrected=['string','verbatim-string'].includes(value.node.type)?'Manually retained native correction':value.modelValue
      await review.getByRole('textbox',{name:'Reviewed value'}).fill(typeof corrected==='string'?corrected:JSON.stringify(corrected))
      await review.getByRole('button',{name:'Save edit',exact:true}).click()
      const valueUrl=`/api/extractions/${id}/durable/values/${encodeURIComponent(value.id)}`
      await expect.poll(async()=>(await (await page.request.get(valueUrl)).json()).values[0].correction?.decision.value).toEqual(corrected)
      await page.reload();await openRailView(page,'Results')
      if(method==='article'||method==='unified')expect((await (await page.request.get(valueUrl)).json()).values[0].evidence).toEqual(value.evidence)
      await expect(page.getByRole('button',{name:'Undo',exact:true})).toBeVisible()
      await page.getByRole('button',{name:'More result actions'}).click()
      await page.getByRole('menuitem',{name:'Export…'}).click()
      const downloading=page.waitForEvent('download')
      await page.getByRole('button',{name:'CSV file',exact:true}).click()
      const csv=await readFile((await (await downloading).path())!,'utf8')
      expect(hasColumn(csv.split('\r\n')[0]!,value.node.name),csv).toBe(true)
      if(typeof corrected==='string')expect(csv).toContain(corrected)
      // Saved model output stays in History, read through its own API, never through the export.
      expect(after.captures.some((capture:{outputDigest:unknown})=>capture.outputDigest)).toBe(true)
      await page.screenshot({path:testInfo.outputPath(`native-${method}-retained.png`),fullPage:true})
    } finally {service.releaseExtraction();await service.close()}
  })
}

test('native unified: a Pause while discovery still reads keeps and shows every entry already read',async({page},info)=>{
  test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL),'The pause needs the counted provider hold.')
  const service=await startRealService(info.outputPath('durable-worker.log'),{discoveryTokensPerRecord:4000})
  try {
    await loginWithNativeConversion(page)
    const project=(await (await page.request.post('/api/project-contexts',{headers:{Origin:E2E_ORIGIN},data:{name:'Pipelined pause'}})).json()).projectContext.projectContextId as string
    const pages=[1,3,5].map(n=>[`${n}. Hill: pottery dated ${1800+n}.`,`${n+1}. Valley: flint dated ${1801+n}.`])
    const ingestion=await settle(page,project,await admit(page,project,textPdf(pages),'pipelined.pdf'),180_000)
    if(ingestion.status!=='succeeded')throw new Error(`The disposable source was not published: ${JSON.stringify(ingestion)}`)
    const sourceId=ingestion.sourceDocumentId
    // The last page's discovery call is held (its window labels entry 5): the entries before it are read meanwhile.
    service.holdExtractionMatching(/^\[L\d+[^\]]*\] 5\. /m)
    const id=await seedNative(page,project,sourceId,'unified',{defaults: 12, entry_version: 13})
    await service.reconcileDurable()
    const state=async()=>(await page.request.get(`/api/extractions/${id}/durable`)).json()
    const shown=async()=>new Set(((await (await page.request.get(`/api/extractions/${id}/durable/values?limit=500`)).json()).values as {path:unknown[];modelValue:unknown}[])
      .filter(value=>value.modelValue!==null).map(value=>value.path[1]))
    await expect.poll(async()=>service.extractionHeld()&&(await shown()).size>0,{timeout:120_000}).toBe(true)
    expect((await state()).recordsFinal).toBe(false)
    await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}`)
    await openRailView(page,'Results')
    const rail=page.getByRole('complementary',{name:'Chat, template and results'})
    await page.getByRole('button',{name:'Pause extraction',exact:true}).click()
    await expect(rail.getByText('Pausing',{exact:true})).toBeVisible()
    service.releaseExtraction()
    await expect.poll(async()=>{
      const head=await state()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      return head.status
    },{timeout:60_000}).toBe('PAUSED')
    // Every entry whose read was saved is shown, though discovery had not finished when the Pause won.
    const history=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
    const read=new Set((history.captures as {descriptor:{stage:string};request:{body:{record:number}}|null;output:unknown}[])
      .filter(capture=>capture.descriptor.stage==='entry'&&capture.output!==null).map(capture=>capture.request!.body.record))
    const paused=await shown()
    expect(read.size).toBeGreaterThan(0)
    expect([...paused].sort()).toEqual([...read].sort())
    // The last window had not finished at Pause. Its entries will be admitted after this edit.
    await rail.getByRole('button',{name:/^To check finds /}).first().click()
    await rail.getByRole('button',{name:'Edit',exact:true}).click()
    await rail.getByRole('textbox',{name:'Reviewed value'}).fill('Correction from the paused window')
    await rail.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(async()=> (await (await page.request.get(`/api/extractions/${id}/durable/values?limit=500`)).json()).values
      .some((v:{correction:{decision:{value?:unknown}}|null})=>v.correction?.decision.value==='Correction from the paused window')).toBe(true)
    // The chat's step notice says the same: the count is the Results view's.
    await expect(rail.getByRole('group',{name:'Results status'}).getByText(new RegExp(`${read.size} records? read`))).toBeVisible()
    await page.getByRole('button',{name:'Resume extraction',exact:true}).click()
    await expect.poll(async()=>{
      const head=await state()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      return head.status
    },{timeout:120_000}).toBe('COMPLETED')
    expect((await state()).recordsFinal).toBe(true)
    expect((await shown()).size).toBe(6)
    const finished=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
    expect(finished.captures.some((c:{feedbackVersion:number;descriptor:{stage:string};request:{examples:{value:unknown}[]}|null})=>
      c.descriptor.stage==='entry' && c.feedbackVersion>0 && c.request?.examples.some(e=>e.value==='Correction from the paused window'))).toBe(true)
    await page.screenshot({path:info.outputPath('pipelined-paused-resumed.png'),fullPage:true})
  } finally {service.releaseExtraction();await service.close()}
})

for(const context of ['full','bounded'] as const) {
test(`native ${context} Article: an ungrounded UI correction guides a later worker with immutable captured attribution`,async({page},info)=>{
  test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL),'Guidance attribution uses the counted provider hold.')
  const service=await startRealService(info.outputPath('durable-guidance-worker.log'))
  try {
    await loginWithNativeConversion(page)
    const headers={Origin:E2E_ORIGIN}
    const created=await page.request.post('/api/project-contexts',{headers,data:{name:'Native correction guidance'}})
    expect(created.status()).toBe(201)
    const project=(await created.json()).projectContext.projectContextId as string
    const sourceA=await settle(page,project,await admit(page,project,cataloguePdf(),'guidance-a.pdf'),180_000)
    expect(sourceA.status).toBe('succeeded')
    if(sourceA.status!=='succeeded')throw new Error('Guidance source A was not published.')
    const extractionA=await seedNative(page,project,sourceA.sourceDocumentId,'article')
    const complete=async(id:string)=>expect.poll(async()=>{
      const head=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      return head.status
    },{timeout:180_000}).toBe('COMPLETED')
    await service.reconcileDurable();await complete(extractionA)
    const headA=await (await page.request.get(`/api/extractions/${extractionA}/durable`)).json()
    const savedA=await (await page.request.get(`/api/extractions/${extractionA}/durable/values`)).json()
    const value=savedA.values.find((each:{fieldId:string})=>each.fieldId==='sites')
    expect(value).toBeDefined()
    const corrected=[{site:'Researcher guidance sentinel',finds:'pottery',year:1901}]
    await page.goto(`/projects/${project}/documents/${sourceA.sourceDocumentId}?extractionId=${extractionA}&value=${encodeURIComponent(value.id)}`)
    await openRailView(page,'Results')
    const review=page.getByRole('region',{name:'Review sites',exact:true})
    await review.getByRole('button',{name:'Edit',exact:true}).click()
    await review.getByRole('textbox',{name:'Reviewed value'}).fill(JSON.stringify(corrected))
    await review.getByRole('button',{name:'Save edit',exact:true}).click()
    const valueUrl=`/api/extractions/${extractionA}/durable/values/${encodeURIComponent(value.id)}`
    await expect.poll(async()=>(await (await page.request.get(valueUrl)).json()).values[0].correction?.decision.value).toEqual(corrected)
    const correction=(await (await page.request.get(valueUrl)).json()).values[0].correction
    expect(correction.decision.evidence).toEqual([])
    expect(correction.candidate.grounded).toBe(false)
    expect(correction.included).toBe(true)
    const exampleContext=JSON.parse(correction.candidate.sourceContext)
    // Drawing metadata stays on saved Evidence, outside model guidance (ADRs 0029 and 0031).
    const modelEvidence=value.evidence.map(({producer,...link}:DurableValue['evidence'][number])=>({
      ...link,producer:Object.fromEntries(Object.entries(producer).filter(([key])=>key!=='location'&&key!=='value_boxes_pt')),
    }))
    expect(exampleContext).toMatchObject({sourceRevisionId:headA.sourceRevisionId,recordId:value.recordId,modelValue:value.modelValue,
      correctionEvidence:[],modelGrounding:value.grounding})
    expect(exampleContext.modelEvidence).toEqual(modelEvidence)
    const pinnedA=await (await page.request.get(`/api/extractions/${extractionA}/durable/source`)).json()
    if(exampleContext.source.scope==='document')expect(exampleContext.source.text).toBe(pinnedA.markdown)
    else expect(exampleContext.source.excerpts.length).toBeGreaterThan(0)

    // Distinct source bytes publish a new source pin while preserving field meaning.
    const sourceB=await settle(page,project,await admit(page,project,Buffer.concat([cataloguePdf(),Buffer.from('\n% guidance source B\n')]),'guidance-b.pdf'),180_000)
    expect(sourceB.status).toBe('succeeded')
    if(sourceB.status!=='succeeded')throw new Error('Guidance source B was not published.')
    expect(sourceB.sourceDocumentId).not.toBe(sourceA.sourceDocumentId)
    service.holdNextExtraction()
    const requestsBefore=service.modelRequests().length
    const extractionB=await seedNative(page,project,sourceB.sourceDocumentId,'article',{schemaRevisionId:value.schemaRevisionId,articleContext:context})
    await service.reconcileDurable()
    const historyUrl=`/api/extractions/${extractionB}/durable/history`
    await expect.poll(async()=>{
      const head=await (await page.request.get(`/api/extractions/${extractionB}/durable`)).json()
      if(head.status==='FAILED') {
        await writeFile(info.outputPath('failed-guidance-history.json'),JSON.stringify({head,history:await (await page.request.get(historyUrl)).json()},null,2))
        throw new Error(JSON.stringify(head.failure))
      }
      return service.extractionHeld()
    },{timeout:60_000}).toBe(true)
    const started=await (await page.request.get(historyUrl)).json()
    const capture=started.captures.find((each:{request:unknown})=>each.request)
    const providerRequest=service.modelRequests()[requestsBefore]
    await writeFile(info.outputPath('guidance-started-request.json'),JSON.stringify({correction,capture,providerRequest},null,2))
    expect(capture.feedbackVersion).toBe(correction.feedbackVersion)
    expect(capture.request.examples).toContainEqual(correction.candidate)
    expect(capture.request.budget.context).toBe(context==='bounded'?8192:16384)
    expect(capture.request.budget.reserve).toBeGreaterThanOrEqual(4096)
    expect(capture.request.body.system).toContain('Researcher guidance sentinel')
    expect(capture.request.body.system).toContain(JSON.stringify(correction.candidate.sourceContext).slice(1,-1))
    expect(capture.request.body.user).not.toContain('Researcher guidance sentinel')
    // A shown extraction streams its reply: the transport adds these two flags at send, outside the captured request.
    expect(providerRequest).toEqual({...capture.request.body.httpRequest,stream:true,stream_options:{include_usage:true}})

    // A later project-guidance edit affects future captures, never this started call. History's "Corrections the model
    // learns from" (ProjectFeedback) is hidden for now, so this sends the request its Stop using sends; restore the
    // In use / Stop using / Use steps with it.
    const feedbackUrl=`/api/project-contexts/${project}/feedback?target=${extractionB}`
    const inUse=(await (await page.request.get(feedbackUrl)).json()).find((each:{id:string})=>each.id===correction.id)
    expect(inUse).toMatchObject({active:true,included:true})
    const stopped=await page.request.post(feedbackUrl,{headers,data:{id:inUse.id,expectedRevision:inUse.revision,included:false}})
    expect(stopped.status(),await stopped.text()).toBe(200)
    await page.goto(`/projects/${project}/documents/${sourceB.sourceDocumentId}?extractionId=${extractionB}`)
    const guidance=await (await page.request.get(feedbackUrl)).json()
    expect(guidance.find((each:{active:boolean})=>each.active)).toMatchObject({revision:2,included:false,candidate:{value:corrected,grounded:false,sourceContext:correction.candidate.sourceContext}})
    expect(guidance.find((each:{id:string})=>each.id===correction.id).active).toBe(false)
    service.releaseExtraction();await complete(extractionB)
    const finished=await (await page.request.get(historyUrl)).json()
    expect(finished.captures.find((each:{id:string})=>each.id===capture.id)).toMatchObject({feedbackVersion:capture.feedbackVersion,request:capture.request})
    expect(finished.captures.find((each:{id:string})=>each.id===capture.id).outputDigest).toBeTruthy()
    for(const later of finished.captures.filter((each:{id:string})=>each.id!==capture.id)) {
      expect(later.request.examples).not.toContainEqual(correction.candidate)
      expect(later.request.body.system).not.toContain('Researcher guidance sentinel')
    }
    const retainedA=(await (await page.request.get(valueUrl)).json()).values[0]
    expect(retainedA.evidence).toEqual(value.evidence)
    expect(retainedA.correction.decision.value).toEqual(corrected)
    expect(retainedA.correction.included).toBe(false)
    await openRailView(page,'Results')
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Export…'}).click()
    const download=page.waitForEvent('download')
    await page.getByRole('button',{name:'CSV file',exact:true}).click()
    const rows=(await readFile((await (await download).path())!,'utf8')).split('\r\n')
    expect(hasColumn(rows[0]!,value.node.name),rows[0]).toBe(true)
    // The producing request stays in History, read through its own API; the research table never carries it.
    await writeFile(info.outputPath('guidance-history.json'),JSON.stringify(finished,null,2))
    // Its Use, while ProjectFeedback is hidden (above).
    const notUsed=guidance.find((each:{active:boolean})=>each.active)
    const used=await page.request.post(feedbackUrl,{headers,data:{id:notUsed.id,expectedRevision:notUsed.revision,included:true}})
    expect(used.status(),await used.text()).toBe(200)
    const reincluded=await (await page.request.get(feedbackUrl)).json()
    expect(reincluded.find((each:{active:boolean})=>each.active)).toMatchObject({revision:3,included:true,
      candidate:{value:corrected,grounded:false,sourceContext:correction.candidate.sourceContext}})
    if(context==='full') {
      const batchId=randomUUID()
      await withPoolClientTransaction(async(_tx,client)=>{
        await client.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,'ARTICLE',$4)`,
          [batchId,project,value.schemaRevisionId,{article: REFERENCE_ARTICLE}])
        await client.query('UPDATE public.extraction SET "batchExtractionId"=$1 WHERE id=ANY($2::uuid[])',[batchId,[extractionA,extractionB]])
      })
      await page.goto(`/projects/${project}/documents/${sourceA.sourceDocumentId}?extractionId=${extractionA}&fromBatchExtractionId=${batchId}&value=${encodeURIComponent(value.id)}`)
      await openRailView(page,'Results')
      await expect(page.getByRole('region',{name:'Review the trial results'})).toContainText('0 of 2 documents reviewed')
      await page.getByRole('button',{name:'Mark as reviewed',exact:true}).click()
      await expect(page.getByRole('region',{name:'Review the trial results'})).toContainText('1 of 2 documents reviewed')
      const batch=await (await page.request.get(`/api/batch-extractions/${batchId}?projectContextId=${project}`)).json()
      await writeFile(info.outputPath('native-pilot-review.json'),JSON.stringify(batch,null,2))
      await page.getByRole('button',{name:'Next document · guidance-b.pdf',exact:true}).click()
      await expect(page).toHaveURL(new RegExp(sourceB.sourceDocumentId))
      const stabilised=await page.request.post('/api/stabilise_schema_revision',{headers,data:{projectContextId:project,schemaRevisionId:value.schemaRevisionId}})
      expect(stabilised.status(),await stabilised.text()).toBe(200)
    }
    await page.screenshot({path:info.outputPath('native-guidance-attribution.png'),fullPage:true})
  } finally {service.releaseExtraction();await service.close()}
})
}

test('deleting a project fences its held native worker and retains another project source',async({page},info)=>{
  test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL),'Deletion uses the counted provider hold.')
  const service=await startRealService(info.outputPath('durable-deletion-worker.log'))
  try {
    await loginWithNativeConversion(page)
    const projects:string[]=[],sources:string[]=[]
    for(const name of ['Delete native work','Keep shared source']) {
      const created=await page.request.post('/api/project-contexts',{headers:{Origin:E2E_ORIGIN},data:{name}})
      expect(created.status()).toBe(201)
      const project=(await created.json()).projectContext.projectContextId as string
      projects.push(project)
      const ingested=await settle(page,project,await admit(page,project,cataloguePdf(),'shared-native.pdf'),180_000)
      expect(ingested.status).toBe('succeeded')
      if(ingested.status!=='succeeded')throw new Error('Shared source fixture was not published.')
      sources.push(ingested.sourceDocumentId)
    }
    service.holdNextExtraction()
    const id=await seedNative(page,projects[0]!,sources[0]!,'article')
    await service.reconcileDurable()
    await expect.poll(()=>service.extractionHeld(),{timeout:60_000}).toBe(true)
    expect(await service.keiWorkflows(`kei-durable:${id}:`)).toHaveLength(1)
    await page.goto(`/projects/${projects[0]}/documents/${sources[0]}?extractionId=${id}`)
    await openRailView(page,'Results')
    expect((await page.request.delete(`/api/project-contexts/${projects[0]}`,{headers:{Origin:E2E_ORIGIN}})).status()).toBe(204)
    expect((await page.request.get(`/api/extractions/${id}/durable`)).status()).toBe(404)
    const tombstone=async()=>withPoolClientTransaction(async(_tx,client)=>(await client.query('SELECT deleted,intent FROM extraction_runtime.head WHERE id=$1',[id])).rows[0])
    expect(await tombstone()).toEqual({deleted:true,intent:'STOP'})
    service.releaseExtraction()
    await expect.poll(async()=> (await service.keiWorkflows(`kei-durable:${id}:`)).every(attempt=>['SUCCESS','ERROR'].includes(attempt.status)),{timeout:60_000}).toBe(true)
    expect((await page.request.get(`/api/extractions/${id}`)).status()).toBe(404)
    expect(await tombstone()).toEqual({deleted:true,intent:'STOP'})
    const published=await withPoolClientTransaction(async(_tx,client)=>(await client.query('SELECT count(*)::int AS n FROM extraction_runtime.snapshot WHERE "extractionId"=$1',[id])).rows[0].n)
    expect(published).toBe(0)
    await service.collectGarbage()
    const retained=await page.request.get(`/api/project-contexts/${projects[1]}/source-documents/${sources[1]}/reopen`)
    expect(retained.status(),await retained.text()).toBe(200)
    const canonical=(await retained.json()).sourceRepresentation.resources.parsedDocumentUrl
    expect((await page.request.get(canonical)).status()).toBe(200)
    await page.goto(`/projects/${projects[1]}/documents/${sources[1]}`)
    await expect(page.getByRole('region',{name:'Source Document',exact:true})).toBeVisible()
    await page.screenshot({path:info.outputPath('shared-source-retained.png'),fullPage:true})
  } finally {service.releaseExtraction();await service.close()}
})

for(const {method,label,entry_version} of [
  {method:'article' as const,label:'article',entry_version:undefined},
  {method:'unified' as const,label:'unified (historical v9)',entry_version:undefined},
  {method:'unified' as const,label:'unified (v13)',entry_version:13 as const},
]) {
  test(`native ${label} retains real provider requests and saved output`,async({page},info)=>{
    test.skip(!process.env.FREE_REAL_EXTRACT_URL,'Requires an explicitly selected real reasoning server.')
    test.skip(method==='unified'&&!process.env.FREE_REAL_GLIFORMER_URL,'Requires the real native fields server.')
    const service=await startRealService(info.outputPath('durable-live-worker.log'))
    try {
      await loginWithNativeConversion(page)
      const created=await page.request.post('/api/project-contexts',{headers:{Origin:E2E_ORIGIN},data:{name:`Native live ${label}`}})
      expect(created.status()).toBe(201)
      const project=(await created.json()).projectContext.projectContextId as string
      const ingestion=await settle(page,project,await admit(page,project,cataloguePdf(),'live-native.pdf'),180_000)
      expect(ingestion.status).toBe('succeeded')
      if(ingestion.status!=='succeeded')throw new Error('Live source was not published.')
      const id=await seedNative(page,project,ingestion.sourceDocumentId,method,method==='unified'
        ?{models:{fields:'gliformer',reasoning:'instruct'},nodes:siteNodes.filter(node=>node.type==='verbatim-string'),...(entry_version?{entry_version}:{})}: {})
      await service.reconcileDurable()
      const state=async()=>await (await page.request.get(`/api/extractions/${id}/durable`)).json()
      await expect.poll(async()=>{
        const head=await state()
        if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
        return head.status
      },{timeout:300_000}).toBe('COMPLETED')
      const history=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
      const captures=history.captures.filter((capture:{request:unknown})=>capture.request)
      expect(captures.length).toBeGreaterThan(0)
      expect(captures.every((capture:{outputDigest:unknown})=>capture.outputDigest)).toBe(true)
      expect(captures.some((capture:{request:{provider:{model:string}}})=>capture.request.provider.model===process.env.FREE_REAL_EXTRACT_MODEL)).toBe(true)
      if(method==='unified') {
        const native=captures.filter((capture:{request:{provider:{adapter:string}}})=>capture.request.provider.adapter==='gliformer')
        expect(native.length).toBeGreaterThan(0)
        expect(native.every((capture:{request:{provider:{nativeInfo:{protocol:number}}}})=>capture.request.provider.nativeInfo.protocol===1)).toBe(true)
        const execPlan=history.plans.find((plan:{stage:string})=>plan.stage.startsWith('unified-execution:')) as
          | {manifest:{execution?:{entry_version?:number;effective?:{entry_version?:number}}}}
          | undefined
        expect(execPlan?.manifest.execution?.entry_version).toBe(entry_version ?? 9)
        expect(execPlan?.manifest.execution?.effective?.entry_version).toBe(entry_version)
        const head=await state()
        expect(head.recordsFinal).toBe(true)
        const recordsPlan=history.plans.find((plan:{stage:string})=>plan.stage==='unified-records') as
          | {manifest:{units:{ordinal:number;scope:unknown}[]}}
          | undefined
        expect(recordsPlan?.manifest.units.length).toBeGreaterThan(0)
        if(entry_version===13) {
          const isValidRange=(item:unknown)=>typeof item==='object'&&item!==null
            &&typeof (item as {segment?:unknown}).segment==='string'&&(item as {segment:string}).segment.length>0
            &&Number.isInteger((item as {start?:unknown}).start)&&Number.isInteger((item as {end?:unknown}).end)
            &&(item as {start:number}).start>=0&&(item as {end:number}).end>(item as {start:number}).start
          const units=recordsPlan!.manifest.units
          expect(units.map(unit=>unit.ordinal)).toEqual(units.map((_,idx)=>idx))
          const expectedPairs: [number, string][] = []
          const seenRecordIds = new Set<string>()
          const closedPrimaries = new Set<string>()
          let currentPrimary: string | null = null
          let expectedNextRow = 0
          for (const unit of units) {
            const scope=unit.scope
            let primaryRanges: unknown[]
            let rowIndex: number
            if (Array.isArray(scope)) {
              primaryRanges = scope
              rowIndex = 0
            } else if (typeof scope==='object'&&scope!==null
              &&Array.isArray((scope as {ranges?:unknown}).ranges)
              &&Number.isInteger((scope as {row?:unknown}).row)&&(scope as {row:number}).row>=1) {
              primaryRanges = (scope as {ranges:unknown[]}).ranges
              rowIndex = (scope as {row:number}).row
            } else {
              throw new Error(`Invalid v13 native scope shape: ${JSON.stringify(scope)}`)
            }
            expect(primaryRanges.length).toBeGreaterThan(0)
            expect(primaryRanges.every(isValidRange)).toBe(true)
            const primaryKey = stableJson(primaryRanges)
            // Assert emitted group contiguity (no interleaved `[A0, B0, A1]`) and exact in-order sibling
            // sequence `0, 1, ..., k-1` (no orphan row >= 1 and no reversed `[row1, row0]`).
            if (primaryKey !== currentPrimary) {
              expect(closedPrimaries.has(primaryKey)).toBe(false)
              if (currentPrimary !== null) closedPrimaries.add(currentPrimary)
              currentPrimary = primaryKey
              expectedNextRow = 0
            }
            expect(rowIndex).toBe(expectedNextRow)
            expectedNextRow += 1
            const rid=createHash('sha256').update(stableJson(['record',head.sourceRevisionId,scope])).digest('hex')
            expect(seenRecordIds.has(rid)).toBe(false)
            seenRecordIds.add(rid)
            expectedPairs.push([unit.ordinal, rid])
          }
          const headRecords = (head.records ?? []) as {ordinal:number;recordId?:string}[]
          expect(headRecords.map(r=>[r.ordinal, r.recordId])).toEqual(expectedPairs)
        }
      }
      type SavedValueRow = {recordId:string;path:(string|number)[];processing:string;node:{name:string;valueSource?:string}}
      type SavedValuesPage = {values:SavedValueRow[];next:{snapshotVersion:number;assessmentVersion:number;feedbackVersion:number;offset:number;limit:number}|null}
      const allSavedValues: SavedValueRow[] = []
      let nextPage: SavedValuesPage['next'] = null
      for (;;) {
        const query = nextPage
          ? `?snapshotVersion=${nextPage.snapshotVersion}&assessmentVersion=${nextPage.assessmentVersion}&feedbackVersion=${nextPage.feedbackVersion}&offset=${nextPage.offset}&limit=${nextPage.limit}`
          : ''
        const pageBody = await (await page.request.get(`/api/extractions/${id}/durable/values${query}`)).json() as SavedValuesPage
        allSavedValues.push(...pageBody.values)
        if (!pageBody.next) break
        nextPage = pageBody.next
      }
      const saved = { values: allSavedValues }
      expect(saved.values.some(value=>value.processing==='saved')).toBe(true)
      if(method==='unified'&&entry_version===13) {
        const head=await state()
        const expectedPairs = ((head.records ?? []) as {ordinal:number;recordId?:string}[]).map(r=>[r.ordinal, r.recordId] as const)
        const savedByOrd = new Map<number, string>()
        for(const val of saved.values) {
          if(val.node.valueSource) continue
          expect(typeof val.path[1]).toBe('number')
          const ord = val.path[1] as number
          if (savedByOrd.has(ord)) expect(savedByOrd.get(ord)).toBe(val.recordId)
          else savedByOrd.set(ord, val.recordId)
        }
        const distinctSavedPairs = [...savedByOrd.entries()].sort((a, b) => a[0] - b[0])
        expect(distinctSavedPairs).toEqual(expectedPairs)
      }
      await page.goto(`/projects/${project}/documents/${ingestion.sourceDocumentId}?extractionId=${id}`)
      await openRailView(page,'Results')
      await expect(page.getByText('Completed',{exact:true}).first()).toBeVisible()
      await page.getByRole('button',{name:'More result actions'}).click()
      await page.getByRole('menuitem',{name:'Export…'}).click()
      const download=page.waitForEvent('download')
      await page.getByRole('button',{name:'CSV file',exact:true}).click()
      const rows=(await readFile((await (await download).path())!,'utf8')).split('\r\n')
      expect(rows.length).toBeGreaterThan(1)
      expect(saved.values.filter((value:{processing:string;node:{name:string}})=>value.processing==='saved'&&!hasColumn(rows[0]!,value.node.name)).map((value:{node:{name:string}})=>value.node.name),rows[0]).toEqual([])
      await page.screenshot({path:info.outputPath(`live-${method}-retained.png`),fullPage:true})
    } finally {await service.close()}
  })
}

const liveSites=['Hill','Valley','Coast','Ridge','Marsh','Ford','Moor','Heath','Grove','Brook','Cliff','Dune','Glen','Bay','Fen','Holm']
const liveFinds=['pottery','flint','copper','bone','amber','glass','iron','bronze']
/** Sixteen numbered entries, four a page, after a heading that is no record. */
function liveCataloguePages(): string[][] {
  const lines=liveSites.map((site,index)=>`${index+1}. ${site}: ${liveFinds[index%liveFinds.length]} dated ${1801+index}.`)
  return [['Site catalogue',...lines.slice(0,3)],...Array.from({length:Math.ceil((lines.length-3)/4)},(_,page)=>lines.slice(3+page*4,7+page*4))]
}

// ADR 0017's live results on a real worker and reasoning server; live-results-evidence.json keeps what the researcher
// saw and what the model received.
// The saved unified method pipelines entries after discovery.
for(const defaults of [12] as const) test(`native unified live results (defaults ${defaults}): discovery progress, then each record and its Evidence while the run reads; a mid-run edit guides later admissions; pause and resume`,async({page},info)=>{
  test.setTimeout(30*60_000)
  test.skip(!process.env.FREE_REAL_EXTRACT_URL,'Requires an explicitly selected real reasoning server.')
  const service=await startRealService(info.outputPath('live-results-worker.log'))
  const shot=(name:string)=>page.screenshot({path:info.outputPath(`${name}.png`)})
  const timeline:unknown[]=[]
  try {
    await loginWithNativeConversion(page)
    const project=(await (await page.request.post('/api/project-contexts',{headers:{Origin:E2E_ORIGIN},data:{name:'Live results catalogue'}})).json()).projectContext.projectContextId as string
    const ingestion=await settle(page,project,await admit(page,project,textPdf(liveCataloguePages()),'live-catalogue.pdf'),300_000)
    if(ingestion.status!=='succeeded')throw new Error(`Live source was not published: ${JSON.stringify(ingestion)}`)
    const sourceId=ingestion.sourceDocumentId
    // The reasoning server also reads the fields: its values carry verification links, so Evidence is highlighted.
    const id=await seedNative(page,project,sourceId,'unified',{models:{fields:'instruct',reasoning:'instruct'},defaults,entry_version:13})
    await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}`)
    await openRailView(page,'Results')
    const rail=page.getByRole('complementary',{name:'Chat, template and results'})
    const state=async()=>(await page.request.get(`/api/extractions/${id}/durable`)).json()
    const values=async()=>(await page.request.get(`/api/extractions/${id}/durable/values?limit=500`)).json()
    await service.reconcileDurable()

    // 1. Discovery: the record starts it has found so far, on the rail and on the source.
    let found=0
    await expect.poll(async()=>{
      const head=await state()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      timeline.push({at:Date.now(),status:head.status,records:head.records?.length??null,found:head.discovery?.found?.length??null})
      if(head.records===null&&head.discovery?.found?.length>found)found=head.discovery.found.length
      return found>0||head.records!==null
    },{timeout:600_000,intervals:[300]}).toBe(true)
    if(found>0) {
      await expect(rail.getByText('Finding records',{exact:true})).toBeVisible({timeout:5_000}).catch(()=>{})
      await shot('01-discovery')
    }

    // 2. The planned records, queued and read in turn.
    await expect.poll(async()=>(await state()).records!==null,{timeout:600_000,intervals:[500]}).toBe(true)
    await expect(rail.getByRole('region',{name:/^Record \d+, (Queued|Reading…)$/}).first()).toBeVisible()
    await shot('02-records-planned')

    // 3. Values and their Evidence while the run still reads.
    await expect.poll(async()=>{
      const [head,saved]=await Promise.all([state(),values()])
      return head.status==='RUNNING'&&saved.values.some((value:{links:unknown[]})=>value.links.length>0)
    },{timeout:600_000,intervals:[500]}).toBe(true)
    await expect.poll(async()=>page.locator('.parsed-evidence-highlight').count(),{timeout:30_000}).toBeGreaterThan(0)
    const midRun={status:(await state()).status,highlights:await page.locator('.parsed-evidence-highlight').count(),
      read:await rail.getByRole('region',{name:/^Record \d+, \d+ to check$/}).count(),waiting:await rail.getByRole('region',{name:/^Record \d+, (Queued|Reading…)$/}).count()}
    expect(midRun.status).toBe('RUNNING')
    await shot('03-highlights-while-reading')

    // 4. A fix on the go: an edit saved now is an example in a later call's request.
    await rail.getByRole('button',{name:/^To check finds /}).first().click()
    await rail.getByRole('button',{name:'Edit',exact:true}).click()
    await rail.getByRole('textbox',{name:'Reviewed value'}).fill('Corrected finds sentinel')
    type Capture={id:string;feedbackVersion:number;descriptor:{stage:string};request:{examples:{value:unknown}[];body:{httpRequest:Record<string,unknown>}}|null;output:{parsed:unknown}|null}
    const capturesOf=async(run:string):Promise<Capture[]>=> (await (await page.request.get(`/api/extractions/${run}/durable/history`)).json()).captures
    const pinned=(await capturesOf(id)).filter(capture=>capture.request!==null)
    expect(pinned.length).toBeGreaterThan(0)
    await rail.getByRole('button',{name:'Save edit',exact:true}).click()
    let correctionVersion=0
    await expect.poll(async()=>{
      const saved=(await values()).values.find((value:{correction:{decision:{value:unknown}}|null})=>value.correction?.decision.value==='Corrected finds sentinel')
      correctionVersion=saved?.correction?.feedbackVersion??0
      return correctionVersion
    },{timeout:30_000}).toBeGreaterThan(0)
    await shot('04-edited-mid-run')

    // 5. Pause and resume from the run button.
    await page.getByRole('button',{name:'Pause extraction',exact:true}).click()
    await expect(page.getByRole('button',{name:'Resume extraction',exact:true})).toBeVisible({timeout:600_000})
    await shot('05-paused')
    const paused=await values()
    await page.getByRole('button',{name:'Resume extraction',exact:true}).click()
    // Running again: the chat's step offers Pause, or says it is pausing.
    await expect(page.getByRole('region',{name:'Extraction',exact:true}).getByText(/Pause extraction|Pausing…/).first()).toBeVisible({timeout:60_000})

    // 6. Completion.
    await expect.poll(async()=>{
      const head=await state()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      return head.status
    },{timeout:1_200_000,intervals:[1000]}).toBe('COMPLETED')
    // Pause and Resume leave Results open. The guide only offers to open a closed view.
    await expect(rail.getByRole('region',{name:'Results ready',exact:true})).toBeVisible({timeout:30_000})
    await expect(rail.getByRole('region',{name:'Results',exact:true})).toBeVisible()
    await expect(rail.getByText('Completed',{exact:true})).toBeVisible({timeout:30_000})
    await shot('06-completed')

    const captures=await capturesOf(id)
    for(const before of pinned) {
      const after=captures.find(capture=>capture.id===before.id)
      expect(after?.request).toEqual(before.request)
      expect(after?.feedbackVersion).toBe(before.feedbackVersion)
    }
    // All known entries can already be captured when the first value becomes editable. A fresh source with
    // the same schema guarantees later admissions on the real model regardless of provider speed.
    const nextSource=await settle(page,project,await admit(page,project,textPdf([['1. Lake: copper dated 1821.']]),'later.pdf'),180_000)
    if(nextSource.status!=='succeeded')throw new Error('The follow-up source was not published.')
    const final=await values()
    const next=await seedNative(page,project,nextSource.sourceDocumentId,'unified',{
      schemaRevisionId:final.values[0].schemaRevisionId,models:{fields:'instruct',reasoning:'instruct'},defaults,entry_version:13})
    await service.reconcileDurable()
    await expect.poll(async()=>{
      const head=await (await page.request.get(`/api/extractions/${next}/durable`)).json()
      if(head.status==='FAILED')throw new Error(JSON.stringify(head.failure))
      return head.status
    },{timeout:600_000}).toBe('COMPLETED')
    const later=(await capturesOf(next)).filter(c=>c.descriptor.stage==='entry' && c.request!==null)
    expect(later.length).toBeGreaterThan(0)
    const guided=[...captures.filter(c=>c.descriptor.stage==='entry' && c.feedbackVersion>=correctionVersion),...later]
    for(const capture of guided) {
      expect(capture.feedbackVersion).toBeGreaterThanOrEqual(correctionVersion)
      expect(capture.request?.examples).toContainEqual(expect.objectContaining({value:'Corrected finds sentinel'}))
      expect(JSON.stringify(capture.request?.body.httpRequest)).toContain('Corrected finds sentinel')
    }
    const discovery=captures.filter(capture=>capture.descriptor.stage==='discovery')
    expect(discovery.length).toBeGreaterThan(0)
    // The captured request is the exact unstreamed one; only the transport asked for the stream.
    expect(discovery.every(capture=>!('stream' in (capture.request?.body.httpRequest??{})))).toBe(true)
    const events=await withPoolClientTransaction(async(_tx,client)=>{
      const attempts=(await client.query('SELECT id,"workflowId" FROM extraction_runtime.attempt WHERE "extractionId"=$1',[id])).rows
      const workflows=[...attempts.map(attempt=>attempt.workflowId),...attempts.flatMap(attempt=>discovery.map(capture=>`kei-call:${attempt.id}:${capture.id}`))]
      return (await client.query('SELECT workflow_uuid,key FROM kei_dbos.workflow_events WHERE workflow_uuid=ANY($1)',[workflows])).rows as {workflow_uuid:string;key:string}[]
    })
    await writeFile(info.outputPath('live-results-evidence.json'),JSON.stringify({id,next,found,midRun,timeline,correctionVersion,events,
      pausedValues:paused.values.length,finalValues:final.values.length,linked:final.values.filter((value:{links:unknown[]})=>value.links.length>0).length,
      guided:guided.map(capture=>({id:capture.id,stage:capture.descriptor.stage,feedbackVersion:capture.feedbackVersion})),
      discovery:discovery.map(capture=>({id:capture.id,output:capture.output?.parsed})),
      calls:captures.map(capture=>({stage:capture.descriptor.stage,record:(capture.request?.body as {record?:number}|undefined)?.record,
        feedbackVersion:capture.feedbackVersion,examples:capture.request?.examples.length??0,output:capture.output?.parsed})),
      values:final.values.map((value:{path:unknown;modelValue:unknown;links:unknown[];grounding:string;processing:string})=>({path:value.path,value:value.modelValue,
        linked:value.links.length>0,grounding:value.grounding,processing:value.processing}))},null,2))
    expect(events.some(event=>event.key==='discovery')).toBe(true)
    expect(events.some(event=>event.key==='places')).toBe(true)
    expect(found,'discovery progress reached Studio while discovery ran').toBeGreaterThan(0)
    expect(final.values.filter((value:{links:unknown[]})=>value.links.length>0).length).toBeGreaterThan(0)
  } finally {await service.close()}
})

test('a real bounded Article retains two title readings through worker publication, choice, reload and exports',async({page},testInfo)=> {
  test.skip(Boolean(process.env.FREE_REAL_EXTRACT_URL),'This case scripts distinct bounded readings at the model boundary.')
  page.setDefaultTimeout(30_000)
  const service=await startRealService(testInfo.outputPath('value-disagreement-worker.log'),{articleReading:prompt=>({
    title:prompt.includes('ARTICLE TITLE:')?'Ecology of Rivers':prompt.includes('CITED TITLE:')?'A History of Clocks':null,
  })})
  try {
    await loginWithNativeConversion(page)
    const headers={Origin:E2E_ORIGIN}
    const created=await page.request.post('/api/project-contexts',{headers,data:{name:'Bounded title readings'}})
    expect(created.status()).toBe(201)
    const project=(await created.json()).projectContext.projectContextId as string
    // Native, redistributable text that really exceeds one 8192-token value context (including reply reserve).
    // Distinct numbered lines also keep the native parser from treating repeated filler as page furniture.
    const source=Array.from({length:16},(_,p)=>Array.from({length:32},(_,line)=>
      p===0&&line===0?'ARTICLE TITLE: Ecology of Rivers':p===15&&line===31?'CITED TITLE: A History of Clocks'
        :`Section ${p+1} line ${line+1} records water stone soil samples over many seasons.`))
    const ingestion=await settle(page,project,await admit(page,project,textPdf(source,{fontSize:10,lineHeight:18}),'bounded-readings.pdf'),240_000)
    expect(ingestion.status,JSON.stringify(ingestion)).toBe('succeeded')
    if(ingestion.status!=='succeeded')throw new Error('The native source was not published.')
    const id=await seedNative(page,project,ingestion.sourceDocumentId,'article',{articleContext:'bounded',nodes:[{id:'title',name:'title',type:'string'}]})
    await service.reconcileDurable()
    const root=`/api/extractions/${id}/durable`
    await expect.poll(async()=> {
      const state=await (await page.request.get(root)).json()
      if(state.status==='FAILED')throw new Error(JSON.stringify(state.failure))
      return state.status
    },{timeout:180_000}).toBe('COMPLETED')
    const history=await (await page.request.get(`${root}/history`)).json()
    const valueCalls=history.captures.filter((capture:{descriptor:{stage:string};output:unknown})=>capture.descriptor.stage==='record'&&capture.output!==null)
    expect(valueCalls.length).toBeGreaterThanOrEqual(2)
    const saved=await (await page.request.get(`${root}/values`)).json()
    expect(saved.values[0].disagreement[0].alternatives.map((a:{value:string})=>a.value).sort()).toEqual(['A History of Clocks','Ecology of Rivers'])
    await page.goto(`/projects/${project}/documents/${ingestion.sourceDocumentId}?extractionId=${id}`)
    await openRailView(page,'Results')
    await page.getByRole('button',{name:/To check title/}).click()
    await expect(page.getByText('Different readings',{exact:true})).toBeVisible()
    await expect(page.getByRole('button',{name:'Use Ecology of Rivers'})).toBeVisible()
    await expect(page.getByRole('button',{name:'Use A History of Clocks'})).toBeVisible()
    await expect(page.getByText(/read in .*not checked/)).toHaveCount(2)
    await expect(page.getByRole('button',{name:'Approve',exact:true})).toHaveCount(0)
    expect((await page.request.post(`${root}/finalize`,{headers,data:{snapshotVersion:saved.snapshotVersion,feedbackVersion:saved.feedbackVersion}})).status()).toBe(422)
    const download=async(format:'CSV'|'XLSX')=> {
      await page.getByRole('button',{name:'More result actions'}).click()
      await page.getByRole('menuitem',{name:'Export…'}).click()
      const pending=page.waitForEvent('download')
      await page.getByRole('button',{name:format==='XLSX'?'Excel workbook':'CSV file',exact:true}).click()
      return readFile((await (await pending).path())!)
    }
    const csv=(await download('CSV')).toString('utf8')
    expect(csv).toContain('title,title (review),title (alternatives)\r\n,Readings differ,')
    expect(csv).toContain('Ecology of Rivers');expect(csv).toContain('A History of Clocks')
    const workbook=new ExcelJS.Workbook()
    await workbook.xlsx.load(new Uint8Array(await download('XLSX')).buffer)
    const results=workbook.getWorksheet('Results')!,alternatives=workbook.getWorksheet('Disagreements')!
    expect(results.getCell('A2').value).toBeNull()
    expect(results.getCell('B2').value).toBe('Readings differ')
    expect(alternatives.rowCount).toBe(3)
    expect([alternatives.getCell('D2').value,alternatives.getCell('D3').value].sort()).toEqual(['A History of Clocks','Ecology of Rivers'])
    expect(alternatives.getCell('F2').value).toBe('Not checked')
    expect(alternatives.getCell('F3').value).toBe('Not checked')
    await page.getByRole('button',{name:'Use Ecology of Rivers'}).click()
    await expect.poll(async()=> (await (await page.request.get(`${root}/values`)).json()).reviewCounts.toCheck).toBe(0)
    await page.reload();await openRailView(page,'Results');await page.getByRole('button',{name:'All',exact:true}).click()
    await expect(page.getByRole('button',{name:/Approved title Ecology of Rivers/})).toBeVisible()
    await page.getByRole('button',{name:'Mark as reviewed',exact:true}).click()
    await expect(page.getByText('Marked as reviewed.',{exact:true})).toBeVisible()
    expect((await download('CSV')).toString('utf8')).toContain('\r\nEcology of Rivers,Chosen,')
    const chosen=new ExcelJS.Workbook();await chosen.xlsx.load(new Uint8Array(await download('XLSX')).buffer)
    expect(chosen.getWorksheet('Results')!.getCell('A2').value).toBe('Ecology of Rivers')
    expect(chosen.getWorksheet('Results')!.getCell('B2').value).toBe('Chosen')
  } finally {await service.close()}
})

function nativeTablePdf(rowsPerPage: number, pagesCount: number): Buffer {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const kids: string[] = []
  let rowIndex = 0
  for (let p = 0; p < pagesCount; p++) {
    const pageNum = 4 + p * 2
    kids.push(`${pageNum} 0 R`)
    const lines: string[] = []
    let topY = 740
    if (p === 0) {
      lines.push('BT /F1 14 Tf 50 755 Td (Northern Basin Archaeological Survey 2026) Tj ET')
      lines.push('BT /F1 10 Tf 50 738 Td (Survey Report Reference: ARCH-2026-042. Total trenches catalogued below.) Tj ET')
      topY = 715
    }
    const rowHeight = 26
    const colsX = [50, 120, 270, 440, 560]
    const totalRows = 1 + rowsPerPage
    const bottomY = topY - totalRows * rowHeight
    lines.push('0.5 w 0 0 0 RG')
    for (let r = 0; r <= totalRows; r++) {
      const y = topY - r * rowHeight
      lines.push(`${colsX[0]} ${y} m ${colsX[colsX.length - 1]} ${y} l S`)
    }
    for (const x of colsX) lines.push(`${x} ${topY} m ${x} ${bottomY} l S`)
    const headers = ['Code', 'Site', 'Material', 'Year']
    for (const [c, header] of headers.entries()) {
      lines.push(`BT /F1 10 Tf ${colsX[c]! + 6} ${topY - 17} Td (${header}) Tj ET`)
    }
    for (let r = 0; r < rowsPerPage; r++) {
      rowIndex += 1
      const y = topY - (r + 1) * rowHeight - 17
      const values = [
        `TR-${String(rowIndex).padStart(3, '0')}`,
        `Basin Plot ${rowIndex}`,
        rowIndex % 2 === 1 ? 'Pottery' : 'Flint',
        String(1850 + rowIndex),
      ]
      for (const [c, val] of values.entries()) {
        lines.push(`BT /F1 10 Tf ${colsX[c]! + 6} ${y} Td (${val}) Tj ET`)
      }
    }
    const stream = `${lines.join('\n')}\n`
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageNum + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`,
    )
  }
  objects[1] = `<< /Type /Pages /Count ${pagesCount} /Kids [${kids.join(' ')}] >>`
  let body = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, obj] of objects.entries()) {
    offsets.push(Buffer.byteLength(body, 'latin1'))
    body += `${index + 1} 0 obj\n${obj}\nendobj\n`
  }
  const start = Buffer.byteLength(body, 'latin1')
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  body += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

function jpegDimensions(jpeg: Buffer): { width: number; height: number } {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error('Expected a valid JPEG image buffer.')
  }
  let offset = 2
  while (offset + 3 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < jpeg.length && jpeg[offset] === 0xff) offset += 1
    if (offset >= jpeg.length) break
    const marker = jpeg[offset]!
    offset += 1
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    if (offset + 2 > jpeg.length) break
    const length = jpeg.readUInt16BE(offset)
    if (length < 2 || offset + length > jpeg.length) break
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      const height = jpeg.readUInt16BE(offset + 3)
      const width = jpeg.readUInt16BE(offset + 5)
      if (width > 0 && height > 0) return { width, height }
    }
    offset += length
  }
  throw new Error('Could not parse JPEG SOF dimensions.')
}

async function rasterPdf(page: Page, htmlPages: string[]): Promise<Buffer> {
  const renderPage = await page.context().newPage()
  const rendered: { jpeg: Buffer; width: number; height: number; pageWidthPt: number; pageHeightPt: number }[] = []
  try {
    await renderPage.setViewportSize({ width: 1240, height: 1600 })
    for (const html of htmlPages) {
      await renderPage.setContent(html, { waitUntil: 'load' })
      const jpeg = await renderPage.screenshot({ type: 'jpeg', quality: 92, fullPage: true })
      const { width, height } = jpegDimensions(jpeg)
      const pageWidthPt = 612
      const pageHeightPt = Math.max(100, Math.round((height / width) * pageWidthPt))
      rendered.push({ jpeg, width, height, pageWidthPt, pageHeightPt })
    }
  } finally {
    await renderPage.close()
  }
  const kids: string[] = []
  const pageBuffers: { num: number; buf: Buffer }[] = []
  for (const [index, img] of rendered.entries()) {
    const pageNum = 3 + index * 3
    const contentNum = pageNum + 1
    const imageNum = pageNum + 2
    kids.push(`${pageNum} 0 R`)
    const stream = `q ${img.pageWidthPt} 0 0 ${img.pageHeightPt} 0 0 cm /Im0 Do Q\n`
    pageBuffers.push(
      {
        num: pageNum,
        buf: Buffer.from(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${img.pageWidthPt} ${img.pageHeightPt}] /Resources << /XObject << /Im0 ${imageNum} 0 R >> >> /Contents ${contentNum} 0 R >>`,
          'latin1',
        ),
      },
      {
        num: contentNum,
        buf: Buffer.from(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`, 'latin1'),
      },
      {
        num: imageNum,
        buf: Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.jpeg.byteLength} >>\nstream\n`,
            'latin1',
          ),
          img.jpeg,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      },
    )
  }
  const allObjects: { num: number; buf: Buffer }[] = [
    { num: 1, buf: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
    { num: 2, buf: Buffer.from(`<< /Type /Pages /Count ${rendered.length} /Kids [${kids.join(' ')}] >>`, 'latin1') },
    ...pageBuffers,
  ]
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xff\xff\xff\xff\n', 'binary')]
  let position = chunks[0]!.byteLength
  const offsets: number[] = [0]
  for (const { num, buf } of allObjects) {
    offsets.push(position)
    const head = Buffer.from(`${num} 0 obj\n`, 'latin1')
    const tail = Buffer.from('\nendobj\n', 'latin1')
    chunks.push(head, buf, tail)
    position += head.byteLength + buf.byteLength + tail.byteLength
  }
  const xrefStart = position
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  xref += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  xref += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}

async function fetchAllDurableValues(page: Page, extractionId: string) {
  type SavedValueRow = DurableValue & {
    links: { resultPath: unknown[]; evidenceAnchorId: string }[]
    processing: string
  }
  type SavedValuesPage = {
    values: SavedValueRow[]
    next: { snapshotVersion: number; assessmentVersion: number; feedbackVersion: number; offset: number; limit: number } | null
  }
  const values: SavedValueRow[] = []
  let next: SavedValuesPage['next'] = null
  for (;;) {
    const query = next
      ? `?snapshotVersion=${next.snapshotVersion}&assessmentVersion=${next.assessmentVersion}&feedbackVersion=${next.feedbackVersion}&offset=${next.offset}&limit=${next.limit}`
      : '?limit=500'
    const response = await page.request.get(`/api/extractions/${extractionId}/durable/values${query}`)
    expect(response.ok(), await response.text()).toBeTruthy()
    const body = (await response.json()) as SavedValuesPage
    values.push(...body.values)
    if (!body.next) break
    next = body.next
  }
  return values
}

async function startPdfCatalog(page: Page, pdf: Buffer) {
  await loginResearcher(page, randomUUID())
  const headers = { Origin: E2E_ORIGIN }
  const created = await page.request.post('/api/project-contexts', { headers, data: { name: 'PDF catalogue' } })
  expect(created.status(), await created.text()).toBe(201)
  const project = (await created.json()).projectContext.projectContextId as string
  const ingestion = await settle(page, project, await admit(page, project, pdf, 'catalogue.pdf'), 120_000)
  if (ingestion.status !== 'succeeded') throw new Error('The catalogue PDF was not published.')
  const sourceId = ingestion.sourceDocumentId
  const reopen = await page.request.get(`/api/project-contexts/${project}/source-documents/${sourceId}/reopen`)
  const { sourceRepresentation } = documentReopenResponseSchema.parse(await reopen.json())
  const schema = await page.request.post('/api/schema-revisions', {
    headers, data: { projectContextId: project, recordScope: 'records', recordDescription: 'One numbered site. Copy only the site name, the material found and the year. Ignore headings.', schemaNodes: siteNodes },
  })
  expect(schema.status(), await schema.text()).toBe(201)
  const id = randomUUID()
  const admitted = await page.request.post('/api/extractions', {
    headers, data: { id, sourceRepresentationRevisionId: sourceRepresentation.sourceRepresentationId,
      schemaRevisionId: (await schema.json()).revision.schemaRevisionId, strategy: 'CATALOG', method: activeMethod(null, {}, 'CATALOG') },
  })
  expect(admitted.status(), await admitted.text()).toBe(201)
  const root = `/api/extractions/${id}/durable`
  const head = async () => (await page.request.get(root)).json()
  const status = async () => {
    const current = await head()
    if (current.status === 'FAILED') throw new Error('The PDF catalogue extraction failed.')
    return current.status
  }
  return { id, root, project, sourceId, head, status }
}

const firstSites = [
  { site: 'Hill', finds: 'pottery', year: 1801 },
  { site: 'Valley', finds: 'flint', year: 1802 },
]

async function reviewPdfCatalog(page: Page, run: Awaited<ReturnType<typeof startPdfCatalog>>,
  expected: typeof firstSites, pages: number[]) {
  const { id, project, sourceId, head } = run
  const state = await head()
  expect(state.selection.resolved.options).toMatchObject({ reader: 'vision-v1', strategy: 'catalog' })
  expect(state.recordsFinal).toBe(true)
  const values = await fetchAllDurableValues(page, id)
  // Pagination orders values by ID. The path carries the order of the records on the page.
  const groups = Map.groupBy(values, value => value.recordId)
  const records = [...groups.values()].sort((a, b) => Number(a[0]!.path[1]) - Number(b[0]!.path[1]))
  expect(records.map((record, index) => {
    expect(record).toHaveLength(3)
    const expectedPage = pages[index]
    for (const value of record) {
      expect(value.path[1]).toBe(index)
      expect(value.links.some(link => link.evidenceAnchorId.startsWith('b_p' + expectedPage + '_'))).toBe(true)
    }
    return Object.fromEntries(record.map(value => [value.fieldId, value.modelValue]))
  })).toEqual(expected)
  const site = values.find(value => value.modelValue === 'Hill')!
  const anchor = site.links.find(link => link.evidenceAnchorId.startsWith('b_p1_'))
  expect(anchor).toBeDefined()
  await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}&value=${encodeURIComponent(site.id)}`)
  await openRailView(page, 'Results')
  await expect(page.getByRole('region', { name: 'Review site', exact: true })).toBeVisible()
  await expect(page.locator(`.parsed-evidence-highlight[data-evidence-anchor-id="${anchor!.evidenceAnchorId}"]`).first()).toBeVisible({ timeout: 30_000 })
  return values
}

test('a default Catalog run keeps physical order and review links across nine pages', async ({ page }, info) => {
  const scripted = !process.env.FREE_REAL_EXTRACT_URL
  test.setTimeout(scripted ? 300_000 : 20 * 60_000)
  const service = await startRealService(info.outputPath('pdf-catalog-worker.log'))
  try {
    // Three windows. The middle one is already admitted at Pause, the last must wait until Resume.
    const divider = ['Catalogue notes']
    const pdf = textPdf([
      ['Site catalogue', '1. Hill: pottery dated 1801.', '2. Valley: flint dated 1802.'],
      divider, divider, divider, ['3. Ridge: flint dated 1803.'],
      divider, divider, divider, ['4. Lake: pottery dated 1804.'],
    ])
    if (scripted) service.holdExtractionMatching(/Ridge: flint/)
    const run = await startPdfCatalog(page, pdf)
    const { id, project, sourceId, head, status } = run
    const savedBeforeResume: Awaited<ReturnType<typeof fetchAllDurableValues>> = []
    if (scripted) {
      await expect.poll(async () => {
        await status()
        return service.extractionHeld()
      }, { timeout: 120_000 }).toBe(true)
      const prefix = await fetchAllDurableValues(page, id)
      expect(prefix).toHaveLength(6)
      expect((await head()).recordsFinal).toBe(false)
      await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${id}`)
      await openRailView(page, 'Results')
      await page.getByRole('button', { name: 'Pause extraction', exact: true }).click()
      await expect(page.getByText('Pausing', { exact: true }).first()).toBeVisible()
      service.releaseExtraction()
      await expect.poll(status, { timeout: 60_000 }).toBe('PAUSED')
      const paused = await fetchAllDurableValues(page, id)
      expect(paused).toHaveLength(9)
      expect(paused.find(value => value.modelValue === 'Ridge')?.links.some(
        link => link.evidenceAnchorId.startsWith('b_p5_'))).toBe(true)
      savedBeforeResume.push(...prefix, ...paused)
      expect(service.modelCalls()).toBe(2)
      expect((await head()).counts.inFlight).toBe(0)
      await page.getByRole('button', { name: 'Resume extraction', exact: true }).click()
    }
    await expect.poll(status, { timeout: scripted ? 120_000 : 900_000 }).toBe('COMPLETED')
    if (scripted) expect(service.modelCalls()).toBe(3)
    const values = await reviewPdfCatalog(page, run, [
      ...firstSites,
      { site: 'Ridge', finds: 'flint', year: 1803 },
      { site: 'Lake', finds: 'pottery', year: 1804 },
    ], [1, 1, 5, 9])
    for (const saved of savedBeforeResume) {
      expect(values.find(v => v.id === saved.id)).toMatchObject({
        path: saved.path, modelValue: saved.modelValue, links: saved.links,
      })
    }
  } finally {
    await service.close()
  }
})

test('local RapidOCR positions reach Catalog review on a raster-only source', async ({ page }, info) => {
  test.setTimeout(process.env.FREE_REAL_EXTRACT_URL ? 20 * 60_000 : 300_000)
  const service = await startRealService(info.outputPath('pdf-scan-worker.log'))
  try {
    const pdf = await rasterPdf(page, [
      '<!doctype html><html><body style="font:40px/2 Arial,sans-serif;margin:80px;color:#111;background:white">' +
      '<h1 style="font-size:48px">Site catalogue</h1><p>1. Hill: pottery dated 1801.</p>' +
      '<p>2. Valley: flint dated 1802.</p></body></html>',
    ])
    expect(pdf.includes(Buffer.from('/Font'))).toBe(false)
    expect(pdf.includes(Buffer.from('/Subtype /Image'))).toBe(true)
    const run = await startPdfCatalog(page, pdf)
    await expect.poll(run.status, { timeout: process.env.FREE_REAL_EXTRACT_URL ? 900_000 : 120_000 }).toBe('COMPLETED')
    const values = await reviewPdfCatalog(page, run, firstSites, [1, 1])
    const marks = new Set<string>()
    for (const value of values) {
      expect(value.processing).toBe('saved')
      const box = value.evidence.find(({ producer }) => 'kind' in producer && producer.kind === 'box')
      expect(box?.producer).toMatchObject({
        kind: 'box', source: 'ocr', page: 1, boxes_pt: [expect.any(Array)], text: expect.stringMatching(/\S/),
      })
      expect(value.links.some(link => link.evidenceAnchorId === box!.anchorId)).toBe(true)
      marks.add(box!.anchorId)
    }
    expect(marks.size).toBe(6)

    const history = await (await page.request.get(`${run.root}/history`)).json()
    const captures = history.captures.filter((item: { request: unknown }) => item.request)
    expect(captures).toHaveLength(1)
    expect(captures[0].request.composer).toBe(2)
    expect(captures[0].request.body.imageRefs).toHaveLength(1)
    expect(captures[0].outputDigest).toBeTruthy()
    expect(JSON.stringify(captures).includes('data:image/')).toBe(false)
  } finally {
    await service.close()
  }
})

test('full Studio API -> DBOS -> Parsing Service: Article reads the original table PDF with image references', async ({ page }, info) => {
  test.setTimeout(20 * 60_000)
  test.skip(!process.env.FREE_REAL_EXTRACT_URL, 'Requires an explicitly selected real reasoning server.')
  const service = await startRealService(info.outputPath('real-article-pdf-worker.log'))
  try {
    await loginResearcher(page, randomUUID())
    const headers = { Origin: E2E_ORIGIN }
    const created = await page.request.post('/api/project-contexts', {
      headers,
      data: { name: 'Real Article PDF E2E' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const project = (await created.json()).projectContext.projectContextId as string

    const pdf = nativeTablePdf(22, 2)
    const ingestion = await settle(page, project, await admit(page, project, pdf, 'multi-page-table.pdf'), 300_000)
    expect(ingestion.status, JSON.stringify(ingestion)).toBe('succeeded')
    if (ingestion.status !== 'succeeded') throw new Error('The multi-page native table PDF was not published.')
    const sourceId = ingestion.sourceDocumentId

    const reopenRes = await page.request.get(`/api/project-contexts/${project}/source-documents/${sourceId}/reopen`)
    expect(reopenRes.ok(), await reopenRes.text()).toBeTruthy()
    const reopen = documentReopenResponseSchema.parse(await reopenRes.json())
    const sourceRepresentationRevisionId = reopen.sourceRepresentation.sourceRepresentationId

    const entryNodes: SchemaNode[] = [
      { id: 'code', name: 'code', type: 'verbatim-string', description: 'Trench code (e.g. TR-001).' },
      { id: 'site', name: 'site', type: 'string', description: 'Site plot name.' },
      { id: 'material', name: 'material', type: 'string', description: 'Primary material found.' },
      { id: 'year', name: 'year', type: 'integer', description: 'Catalogue year.' },
    ]
    const schemaRes = await page.request.post('/api/schema-revisions', {
      headers,
      data: {
        projectContextId: project,
        recordScope: 'document',
        recordDescription: 'An archaeological survey report with survey year, reference identifier, and trench table rows.',
        schemaNodes: [
          { id: 'survey_year', name: 'survey_year', type: 'integer', description: 'Four-digit survey year from the report heading.' },
          { id: 'report_reference', name: 'report_reference', type: 'verbatim-string', description: 'Report reference code (e.g. ARCH-2026-042).' },
          { id: 'entries', name: 'entries', type: 'array', description: 'All catalogued trench rows from the survey table.', children: entryNodes },
        ] satisfies SchemaNode[],
      },
    })
    expect(schemaRes.status(), await schemaRes.text()).toBe(201)
    const schemaRevisionId = (await schemaRes.json()).revision.schemaRevisionId as string

    const configRes = await page.request.get('/api/model_config')
    expect(configRes.ok(), await configRes.text()).toBeTruthy()
    const modelConfig = getModelConfigResponseSchema.parse(await configRes.json())
    const method = activeMethod(modelConfig.config.extractionModels, modelConfig.config.extractionSettings, 'ARTICLE')
    expect(method.settings).toEqual({ reader: 'vision-v1' })

    const extractionId = randomUUID()
    const admitRes = await page.request.post('/api/extractions', {
      headers,
      data: {
        id: extractionId,
        sourceRepresentationRevisionId,
        schemaRevisionId,
        strategy: 'ARTICLE',
        method,
      },
    })
    expect(admitRes.status(), await admitRes.text()).toBe(201)

    const root = `/api/extractions/${extractionId}/durable`
    await expect.poll(async () => {
      const state = await (await page.request.get(root)).json()
      if (state.status === 'FAILED') throw new Error(JSON.stringify(state.failure))
      return state.status
    }, { timeout: 900_000, intervals: [1000] }).toBe('COMPLETED')

    const durable = await (await page.request.get(root)).json()
    expect(durable.selection?.resolved?.options).toMatchObject({ reader: 'vision-v1', strategy: 'article' })
    expect(durable.attempt?.id).toBeTruthy()

    const historyRes = await page.request.get(`${root}/history`)
    expect(historyRes.ok(), await historyRes.text()).toBeTruthy()
    const history = await historyRes.json() as {
      effective: { configuration?: { options?: { reader?: string } } }[]
      captures: { id: string; request: { composer: number; body: { imageRefs?: unknown[] }; provider?: { model?: string } } | null; outputDigest: string | null }[]
    }
    expect(history.effective.length).toBeGreaterThan(0)
    expect(history.effective[0]?.configuration?.options?.reader).toBe('vision-v1')

    const captures = history.captures.filter((capture) => capture.request !== null)
    expect(captures.length).toBeGreaterThan(0)
    expect(captures.every(({ request }) => request?.composer === 2 && Boolean(request.body.imageRefs?.length))).toBe(true)
    expect(JSON.stringify(captures)).not.toContain('data:image/')
    expect(captures.every((capture) => Boolean(capture.outputDigest))).toBe(true)
    expect(captures.some((capture) => capture.request?.provider?.model === process.env.FREE_REAL_EXTRACT_MODEL)).toBe(true)

    const callWorkflows = await service.keiWorkflows(`kei-call:${durable.attempt.id as string}:`)
    expect(callWorkflows.length).toBeGreaterThanOrEqual(1)
    expect(callWorkflows.every((wf) => wf.status === 'SUCCESS')).toBe(true)

    const savedValues = await fetchAllDurableValues(page, extractionId)
    const entriesValue = savedValues.find((value) => value.fieldId === 'entries')
    expect(entriesValue).toBeDefined()
    expect(entriesValue!.processing).toBe('saved')
    expect(Array.isArray(entriesValue!.modelValue)).toBe(true)
    expect((entriesValue!.modelValue as unknown[]).length).toBeGreaterThanOrEqual(30)
    expect(entriesValue!.evidence.length).toBeGreaterThan(0)
    expect(entriesValue!.evidence.some((link) => {
      const producer = link.producer
      return 'kind' in producer && producer.kind === 'box' && producer.page >= 1 && Boolean(producer.boxes_pt?.length)
    })).toBe(true)

    await page.goto(`/projects/${project}/documents/${sourceId}?extractionId=${extractionId}`)
    await openRailView(page, 'Results')
    await expect(page.getByText('Completed', { exact: true }).first()).toBeVisible({ timeout: 30_000 })

    const download = async (format: 'CSV' | 'XLSX') => {
      await page.getByRole('button', { name: 'More result actions' }).click()
      await page.getByRole('menuitem', { name: 'Export…' }).click()
      const pending = page.waitForEvent('download')
      await page.getByRole('button', { name: format === 'XLSX' ? 'Excel workbook' : 'CSV file', exact: true }).click()
      return readFile((await (await pending).path())!)
    }

    const csv = (await download('CSV')).toString('utf8')
    expect(csv.split('\r\n').filter(Boolean).length).toBeGreaterThanOrEqual(2)
    expect(csv).toContain('TR-001')
    expect(csv).toContain('TR-044')

    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(new Uint8Array(await download('XLSX')).buffer)
    const resultsSheet = workbook.getWorksheet('Results')
    expect(resultsSheet).toBeDefined()
    expect(resultsSheet!.rowCount).toBeGreaterThanOrEqual(2)
    const sheetTexts: string[] = []
    resultsSheet!.eachRow((row) => {
      sheetTexts.push(row.values ? JSON.stringify(row.values) : '')
    })
    const joinedSheet = sheetTexts.join('\n')
    expect(joinedSheet).toContain('TR-001')
    expect(joinedSheet).toContain('TR-044')
  } finally {
    await service.close()
  }
})

test('Real OCR (surya-ocr-2 + KEI_OCR_PREFETCH=1): Studio/API -> DBOS -> Parsing Service', async ({ page }, info) => {
  test.setTimeout(20 * 60_000)
  test.skip(
    !process.env.FREE_REAL_EXTRACT_URL || !process.env.FREE_REAL_OCR_URL,
    'Requires both FREE_REAL_EXTRACT_URL and FREE_REAL_OCR_URL.',
  )
  const previousPrefetch = process.env.KEI_OCR_PREFETCH
  if (process.env.KEI_OCR_PREFETCH === undefined) process.env.KEI_OCR_PREFETCH = '1'
  const service = await startRealService(info.outputPath('real-ocr-prefetch-worker.log'))
  try {
    await loginWithNativeConversion(page)
    const headers = { Origin: E2E_ORIGIN }
    const created = await page.request.post('/api/project-contexts', {
      headers,
      data: { name: 'Real OCR Surya Prefetch E2E' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const project = (await created.json()).projectContext.projectContextId as string

    const pdf = await rasterPdf(page, [
      `<!doctype html><html><body style="font-family: Arial, sans-serif; margin: 56px; color: #111; background: #fff;">
        <h1 style="font-size: 28px; margin-bottom: 16px;">Excavation Register OCR-2026-07</h1>
        <p style="font-size: 18px; line-height: 1.5;">
          Field campaign conducted at Meridian Quarry Sector B during Autumn 2026.
          All recovered stone artifacts were catalogued under reference OCR-2026-07.
        </p>
      </body></html>`,
      `<!doctype html><html><body style="font-family: Arial, sans-serif; margin: 56px; color: #111; background: #fff;">
        <h2 style="font-size: 24px; margin-bottom: 12px;">Catalogued Items</h2>
        <table style="border-collapse: collapse; width: 100%; font-size: 18px;">
          <thead><tr>
            <th style="border: 2px solid #111; padding: 10px; text-align: left;">Artifact</th>
            <th style="border: 2px solid #111; padding: 10px; text-align: left;">Material</th>
            <th style="border: 2px solid #111; padding: 10px; text-align: right;">Quantity</th>
          </tr></thead>
          <tbody>
            <tr><td style="border: 2px solid #111; padding: 10px;">Hammerstone</td><td style="border: 2px solid #111; padding: 10px;">Basalt</td><td style="border: 2px solid #111; padding: 10px; text-align: right;">14</td></tr>
            <tr><td style="border: 2px solid #111; padding: 10px;">Scraper</td><td style="border: 2px solid #111; padding: 10px;">Flint</td><td style="border: 2px solid #111; padding: 10px; text-align: right;">27</td></tr>
          </tbody>
        </table>
      </body></html>`,
    ])
    // Guarantee zero embedded PDF font resources in the generated raster PDF.
    expect(pdf.includes(Buffer.from('/Font', 'latin1'))).toBe(false)

    const ingestion = await settle(page, project, await admit(page, project, pdf, 'raster-scan.pdf'), 600_000)
    expect(ingestion.status, JSON.stringify(ingestion)).toBe('succeeded')
    if (ingestion.status !== 'succeeded') throw new Error('The raster-only PDF was not published.')
    const sourceId = ingestion.sourceDocumentId

    const reopenRes = await page.request.get(`/api/project-contexts/${project}/source-documents/${sourceId}/reopen`)
    expect(reopenRes.ok(), await reopenRes.text()).toBeTruthy()
    const reopen = documentReopenResponseSchema.parse(await reopenRes.json())
    const sourceRepresentationRevisionId = reopen.sourceRepresentation.sourceRepresentationId

    const parsedRes = await page.request.get(reopen.sourceRepresentation.resources.parsedDocumentUrl)
    expect(parsedRes.ok(), await parsedRes.text()).toBeTruthy()
    const parsedDoc = decodeParsedDocument(await parsedRes.json())
    expect(parsedDoc.schema_version).toBe('parsed_document.v2')
    expect(parsedDoc.document.input_profile.has_text_layer).toBe(false)
    expect(parsedDoc.parser_runs.some((run) => run.status === 'success' && /surya|ocr/i.test(`${run.parser} ${run.version ?? ''}`))).toBe(true)
    expect(parsedDoc.content_stream.length).toBeGreaterThan(0)
    expect(parsedDoc.content_stream.every((block) => block.parser === 'kei-exp')).toBe(true)
    expect(parsedDoc.evidence_index.anchors.some((anchor) =>
      anchor.producer_observations.some((obs) => /surya|ocr/i.test(obs.producer_ref ?? '')))).toBe(true)

    const schemaRes = await page.request.post('/api/schema-revisions', {
      headers,
      data: {
        projectContextId: project,
        recordScope: 'document',
        recordDescription: 'Scanned excavation register with reference code, site name, and catalogued artifact rows.',
        schemaNodes: [
          { id: 'reference_code', name: 'reference_code', type: 'verbatim-string', description: 'Register reference code (e.g. OCR-2026-07).' },
          { id: 'site_name', name: 'site_name', type: 'string', description: 'Name of the excavation site or quarry.' },
          {
            id: 'items',
            name: 'items',
            type: 'array',
            description: 'Catalogued artifact items from the register table.',
            children: [
              { id: 'artifact', name: 'artifact', type: 'string', description: 'Artifact name.' },
              { id: 'material', name: 'material', type: 'string', description: 'Artifact material.' },
              { id: 'quantity', name: 'quantity', type: 'integer', description: 'Item quantity.' },
            ],
          },
        ] satisfies SchemaNode[],
      },
    })
    expect(schemaRes.status(), await schemaRes.text()).toBe(201)
    const schemaRevisionId = (await schemaRes.json()).revision.schemaRevisionId as string

    const configRes = await page.request.get('/api/model_config')
    expect(configRes.ok(), await configRes.text()).toBeTruthy()
    const modelConfig = getModelConfigResponseSchema.parse(await configRes.json())
    const method = activeMethod(modelConfig.config.extractionModels, modelConfig.config.extractionSettings, 'ARTICLE')
    expect(method.settings).toEqual({ reader: 'vision-v1' })

    const extractionId = randomUUID()
    const admitRes = await page.request.post('/api/extractions', {
      headers,
      data: {
        id: extractionId,
        sourceRepresentationRevisionId,
        schemaRevisionId,
        strategy: 'ARTICLE',
        method,
      },
    })
    expect(admitRes.status(), await admitRes.text()).toBe(201)

    const root = `/api/extractions/${extractionId}/durable`
    await expect.poll(async () => {
      const state = await (await page.request.get(root)).json()
      if (state.status === 'FAILED') throw new Error(JSON.stringify(state.failure))
      return state.status
    }, { timeout: 900_000, intervals: [1000] }).toBe('COMPLETED')

    const savedValues = await fetchAllDurableValues(page, extractionId)
    expect(savedValues.some((value) => value.processing === 'saved')).toBe(true)
    expect(savedValues.some((value) => value.processing === 'saved' && value.evidence.some((link) => {
      const producer = link.producer
      return 'kind' in producer && producer.kind === 'box' && producer.page >= 1 && Boolean(producer.boxes_pt?.length)
    }))).toBe(true)
  } finally {
    if (previousPrefetch === undefined) delete process.env.KEI_OCR_PREFETCH
    else process.env.KEI_OCR_PREFETCH = previousPrefetch
    await service.close()
  }
})
