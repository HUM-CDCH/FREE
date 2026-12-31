import { REFERENCE_ARTICLE, activeSettings } from 'extraction/extraction-method'
import { expect,test,type Page } from '@playwright/test'
import { createHash,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { pool,withPoolClientTransaction } from 'db'
import { packCanonicalPackage } from '../../../packages/db/src/artifact-store.js'
import { initializeDurableExtraction } from 'extraction/durable'
import type { DurableValue } from 'extraction/durable-contract'
import { decodeParsedDocument } from 'extraction/parsed-document'
import { fixturePackageStore,prepareInteractiveDocument,INTERACTIVE_SCHEMA_NODES } from './interactiveStack.js'
import { E2E_ORIGIN,loginResearcher } from './auth.js'
import { savedCorrectionHref } from '../src/durableReviewLinks.js'
import { savedBatchSource,savedExtraction } from './durableFixtures.js'
import { openRailView } from './rail.js'

test.beforeEach(({page})=> {
  page.on('pageerror',error=>console.error('durable browser error:',error.message))
  page.on('requestfailed',request=>console.error('durable browser request failed:',request.url(),request.failure()?.errorText))
})

for(const strategy of ['ARTICLE','CATALOG'] as const)test(`early ${strategy} previews mark the source without saving Evidence`,async({page},testInfo)=>{
  const source=decodeParsedDocument(JSON.parse(await readFile(new URL('../src/assets/parsed_document.v2.json',import.meta.url),'utf8')))
  // The synthetic PDF's Unit 7 text, measured from its printed text layer.
  const bbox={x0:72,y0:64.102,x1:100.732,y1:74.277}
  source.content_stream[0]!.bbox=bbox
  source.evidence_index.anchors[0]!.producer_observations[0]!.bbox=bbox
  const fixture=await prepareInteractiveDocument(page,{hasKey:false,sourceDocument:source})
  try {
    if(strategy==='ARTICLE') {
      const {id}=await savedExtraction(fixture,['title','next'].map(name=>({id:name,name,type:'string'})),[],'RUNNING',{empty:true})
      await page.route(`**/api/extractions/${id}/durable`,async route=>{
        const response=await route.fetch()
        await route.fulfill({response,json:{...await response.json(),fieldPreview:[{capture:'fields',record:0,values:{title:'Unit 7',next:'Unit 7'},open:[['next']]}]}})
      })
      await page.goto(`${fixture.url}?extractionId=${id}`)
      await openRailView(page,'Results')
      const mark=page.getByRole('button',{name:'title (preview, not verified): Unit 7',exact:true})
      await expect(mark).toBeVisible()
      await page.locator('.pdf-viewer').evaluate(view=>view.scrollTo({top:view.scrollHeight,behavior:'instant'}))
      await expect(mark).not.toBeInViewport()
      await page.getByRole('button',{name:'Preview source for title'}).click()
      await expect(mark).toBeInViewport()
      await expect(page.getByRole('button',{name:'Preview source for next'})).toHaveCount(0)
      expect((await (await page.request.get(`/api/extractions/${id}/durable/values`)).json()).values).toEqual([])
    }
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Unit 7'],'RUNNING',
      {provisional:true,...(strategy==='CATALOG'?{records:[['Unit 7']]}:{})})
    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page,'Results')
    await expect(page.getByText('Preview highlights show matching text. Citations are still being checked.')).toBeVisible()
    const preview=page.getByRole('button',{name:'title (preview, not verified): Unit 7',exact:true})
    await expect(preview).toBeVisible()
    await expect(preview).toHaveClass(/preview/)
    await page.screenshot({path:testInfo.outputPath('pdf-preview.png')})
    await page.getByRole('group',{name:'Document view'}).getByRole('button',{name:'Markdown',exact:true}).click()
    await expect(page.getByLabel('Parsed Markdown').getByRole('button',{name:'title (preview, not verified): Unit 7'})).toBeVisible()
    await page.screenshot({path:testInfo.outputPath('markdown-preview.png')})
    await page.reload();await openRailView(page,'Results')
    await expect(preview).toBeVisible()
    const saved=await (await page.request.get(`/api/extractions/${id}/durable/values`)).json()
    expect(saved.values[0].evidence).toEqual([])
    expect(saved.values[0].links).toEqual([])
    expect(saved.values[0].grounding).toBe('provisional')
    expect(saved.values[0].correction).toBeNull()
    await pool.query(`UPDATE extraction_runtime.head SET acknowledgement='FAILED' WHERE id=$1`,[id])
    await expect(preview).toHaveCount(0)
  } finally {await fixture.close()}
})

test('results identify an older template and a new Article admission survives reload',async({page},testInfo)=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const catalog=[{id:'reference',name:'reference_number',type:'string' as const}]
    const article=[{id:'title',name:'title',type:'string' as const}]
    const old=await savedExtraction(fixture,catalog,['Old reference 17'],'COMPLETED',{records:[['Old reference 17']]})
    const revision=randomUUID()
    await pool.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      VALUES ($1,$2,3,'RESEARCHER_EDIT',$3,'document')`,[revision,fixture.extractionSchemaId,{recordDescription:'One article.',schemaNodes:article}])
    await page.goto(`${fixture.url}?extractionId=${old.id}`)
    await openRailView(page,'Results')
    await expect(page.getByText('These results use template revision 2 (many records).')).toBeVisible()
    await expect(page.getByText('The current template is revision 3 (one record).')).toBeVisible()
    await expect(page.getByText('Old reference 17',{exact:true})).toBeVisible()
    await page.screenshot({path:testInfo.outputPath('schema-mismatch-desktop.png')})
    await page.setViewportSize({width:390,height:844})
    // The open rail overlays the document inside the viewport, wide enough to read (it was 0 wide in the chat column).
    const railBox=(await page.getByRole('complementary',{name:'Chat, template and results'}).boundingBox())!
    expect(railBox.x).toBeGreaterThanOrEqual(0)
    expect(railBox.x+railBox.width).toBeLessThanOrEqual(391)
    expect(railBox.width).toBeGreaterThan(390/2)
    const schemaNotice=page.getByLabel('Results template')
    await expect(schemaNotice).toBeVisible()
    const bounds=await schemaNotice.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(391)
    await page.screenshot({path:testInfo.outputPath('schema-mismatch-narrow.png')})
    // The project navigation opened over it dims the rail too: a click there closes the navigation, not a rail control.
    await page.getByRole('button',{name:'Open project navigation'}).click()
    const outside={x:railBox.x+railBox.width-8,y:railBox.y+railBox.height/2}
    expect(await page.evaluate(({x,y})=>!!document.elementFromPoint(x,y)?.closest('[aria-label="Chat, template and results"]'),outside)).toBe(false)
    await page.mouse.click(outside.x,outside.y)
    await expect(page.getByRole('button',{name:'Open project navigation'})).toBeVisible()
    await page.setViewportSize({width:1440,height:900})
    await page.getByRole('button',{name:'Open Template',exact:true}).click()
    await expect(page.getByRole('heading',{level:2,name:'Template',exact:true})).toBeVisible()
    // Admission is stood in; saved state, values, schema labels and routed reopening use the real owned API.
    let admitted=''
    await page.route('**/api/extractions',async route=>{
      if(route.request().method()!=='POST')return route.continue()
      const body=route.request().postDataJSON()
      expect(body.strategy).toBe('ARTICLE')
      expect(body.schemaRevisionId).toBe(revision)
      expect(body.id).not.toBe(old.id)
      const fresh=await savedExtraction(fixture,article,['New article metadata'],'COMPLETED',{schemaRevisionId:revision,extractionId:body.id})
      admitted=fresh.id
      await route.fulfill({status:201,json:{extractionId:fresh.id,sourceDocumentId:fixture.sourceDocumentId,
        sourceRepresentationRevisionId:fixture.sourceRepresentationRevisionId,schemaRevisionId:revision,strategy:'ARTICLE', 
        requestedModels:null,requestedSettings:{ article: REFERENCE_ARTICLE },executionStatus:'COMPLETED',finalizedReview:null,batchExtractionId:null,createdAt:new Date().toISOString()}})
    })
    await page.getByRole('button',{name:'Re-run extraction',exact:true}).click()
    await expect(page.getByText('New article metadata',{exact:true})).toBeVisible()
    await expect(page.getByText('Old reference 17',{exact:true})).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`extractionId=${admitted}`))
    await page.getByRole('button',{name:'More result actions',exact:true}).click()
    await expect(page.getByRole('menuitem',{name:'Template revision 3',exact:true})).toBeVisible()
    await page.keyboard.press('Escape')
    await page.reload()
    await openRailView(page,'Results')
    await expect(page.getByText('New article metadata',{exact:true})).toBeVisible()
    await expect(page.getByText('Old reference 17',{exact:true})).toHaveCount(0)
    await page.getByRole('button',{name:'More result actions',exact:true}).click()
    await expect(page.getByRole('menuitem',{name:'Template revision 3',exact:true})).toBeVisible()
    await page.keyboard.press('Escape')
    await page.screenshot({path:testInfo.outputPath('new-article-after-reload.png')})
  } finally {await fixture.close()}
})

test('atomic restart reconciles a lost response without a second submission and preserves earlier results',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const old=await savedExtraction(fixture,[{id:'reference',name:'reference_number',type:'string'}],
      ['Old reference 17'],'PAUSED',{records:[['Old reference 17']]})
    const revision=randomUUID()
    await pool.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      VALUES ($1,$2,3,'RESEARCHER_EDIT',$3,'document')`,[revision,fixture.extractionSchemaId,
      {recordDescription:'One article.',schemaNodes:[{id:'title',name:'title',type:'string'}]}])
    const root=`/api/extractions/${old.id}/durable`
    const original=async()=>await (await page.request.get(root)).json()
    const before=await original()
    expect(before.status).toBe('PAUSED')
    const posts:string[]=[]
    page.on('request',request=>{
      const path=new URL(request.url()).pathname
      if(request.method()==='POST'&&(path==='/api/extractions'||path.endsWith('/durable/control')))posts.push(path)
    })
    // Let the owned API commit, then drop only its reply. The UI must find the new identity by reading it.
    const writes:{status:number;body:{id:string;restart?:unknown}}[]=[]
    await page.route('**/api/extractions',async route=>{
      if(route.request().method()!=='POST')return route.continue()
      const response=await route.fetch()
      writes.push({status:response.status(),body:route.request().postDataJSON()})
      await route.abort('failed')
    })
    await page.goto(`${fixture.url}?extractionId=${old.id}`)
    await openRailView(page,'Results')
    await expect(page.getByText('Old reference 17',{exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Back to chat',exact:true}).click()
    await page.getByRole('button',{name:/Run again with the current template/}).click()
    await expect.poll(()=>writes.length,{timeout:15_000}).toBe(1)
    const {status,body}=writes[0]!
    expect(status).toBe(201)
    expect(body).toMatchObject({schemaRevisionId:revision,strategy:'ARTICLE',
      restart:{extractionId:old.id,expectedVersion:before.controlVersion}})
    expect(body.id).not.toBe(old.id)
    await expect(page).toHaveURL(new RegExp(`extractionId=${body.id}`))
    expect(await original()).toMatchObject({status:'STOPPED',controlVersion:before.controlVersion+1})
    const saved=await (await page.request.get(`${root}/values`)).json()
    expect(saved.values[0].modelValue).toBe('Old reference 17')
    expect(posts).toEqual(['/api/extractions'])
    const send=(data:unknown)=>page.request.post('/api/extractions',{headers:{Origin:E2E_ORIGIN},data})
    const repeat=await send(body)
    expect(repeat.status()).toBe(200)
    expect(await repeat.json()).toMatchObject({extractionId:body.id,schemaRevisionId:revision})
    expect((await send({...body,restart:undefined})).status()).toBe(409)
    const rows=await pool.query('SELECT id FROM public.extraction WHERE "sourceDocumentId"=$1',[fixture.sourceDocumentId])
    expect(rows.rows.map(row=>row.id).sort()).toEqual([old.id,body.id].sort())
  } finally {await fixture.close()}
})

test('the browser receives the project workbook size error even when the server rejects the declared length', async ({ page }) => {
  await loginResearcher(page, randomUUID())
  const refusal = await page.evaluate(async () => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(5 * 1024 * 1024 + 64 * 1024)]), 'large.xlsx')
    const response = await fetch('/api/project-spreadsheets', { method: 'POST', body: form, signal: AbortSignal.timeout(10_000) })
    return { status: response.status, text: await response.text() }
  })
  expect(refusal.status).toBe(413)
  expect(refusal.text).toContain('5 MiB')
})

test('every durable API rejects unauthenticated and foreign owners, wrong origins and oversized writes',async({page,browser})=>{
  const parsed=decodeParsedDocument(JSON.parse(await readFile(new URL('../src/assets/parsed_document.v2.json',import.meta.url),'utf8')))
  const anchor=parsed.evidence_index.anchors[0]!
  if(anchor.kind!=='text')throw new Error('The browser fixture requires text Evidence.')
  const heading={...parsed.content_stream[0]!,block_id:'bundled-heading',text:'Article fixture',markdown_span:{start:2,end:17},
    bbox:{x0:36,y0:12,x1:140,y1:30}}
  parsed.content_stream.unshift(heading)
  parsed.pages[0]!.ordered_content.unshift(heading.block_id)
  parsed.pages[0]!.markdown_span={start:2,end:27}
  parsed.evidence_index.anchors.unshift({...anchor,anchor_id:'heading-anchor',block_id:heading.block_id,markdown_span:heading.markdown_span,
    producer_observations:[{...anchor.producer_observations[0]!,occurrence_id:'heading-occurrence',producer_ref:'#/texts/0',bbox:heading.bbox}]})
  const fixture=await prepareInteractiveDocument(page,{hasKey:false,sourceDocument:decodeParsedDocument(parsed)})
  const otherContext=await browser.newContext(),anonymous=await browser.newContext()
  try {
    const {id,schemaRevisionId}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Private value'])
    const state=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
    const root=`/api/extractions/${id}/durable`,feedback=`/api/project-contexts/${fixture.projectContextId}/feedback`
    const reads=[root,`${root}/source`,`${root}/history`,`${root}/values`,`${root}/values/title`,feedback,`${feedback}?target=${id}`]
    const writes:[string,object][]=[
      [`${root}/control`,{id:randomUUID(),expectedVersion:state.controlVersion,action:'pause'}],
      [`${root}/selection`,{expectedVersion:state.controlVersion,schemaRevisionId,method:{models:null,settings:{article: REFERENCE_ARTICLE}}}],
      [`${root}/adopt`,{expectedVersion:state.controlVersion,selectionId:state.selection.id,reprocessValueIds:[]}],
      [`${root}/values/title`,{expectedRevision:0,snapshotVersion:1,action:'EDITED',value:'Refused write',included:true,evidence:[]}],
      [`${root}/finalize`,{snapshotVersion:1,feedbackVersion:0}],
      [feedback,{id:randomUUID(),expectedRevision:1,included:false}],
    ]
    const other=await otherContext.newPage()
    await loginResearcher(other,randomUUID())
    // Refused POSTs need not consume their bodies. Use a fresh connection for
    // each rejection rather than reusing a socket closed by the server.
    const origin={Origin:E2E_ORIGIN,Connection:'close'}
    for(const path of reads) {
      expect((await anonymous.request.get(new URL(path,E2E_ORIGIN).href)).status(),path).toBe(401)
      expect((await other.request.get(path)).status(),path).toBe(404)
    }
    for(const [path,data] of writes) {
      expect((await anonymous.request.post(new URL(path,E2E_ORIGIN).href,{headers:origin,data})).status(),path).toBe(401)
      expect((await other.request.post(path,{headers:origin,data})).status(),path).toBe(404)
      expect((await page.request.post(path,{headers:{...origin,Origin:'https://foreign.invalid'},data})).status(),path).toBe(403)
      expect((await page.request.post(path,{headers:{...origin,'Content-Type':'application/json'},data:JSON.stringify({payload:'x'.repeat(1024*1024)})})).status(),path).toBe(413)
    }
    expect((await page.request.post(`${root}/values/title`,{headers:origin,data:{expectedRevision:0,snapshotVersion:1,action:'EDITED',value:'Refused Evidence',included:true,evidence:[{anchorId:'foreign-anchor',occurrenceIds:['foreign-occurrence']}]}})).status()).toBe(422)
    const source = (await (await page.request.get(`${root}/source`)).json()).document
    const anchors = source.evidence_index.anchors.filter((anchor: { producer_observations: unknown[] }) => anchor.producer_observations.length > 0)
    expect(anchors.length).toBeGreaterThan(1)
    const wrongOccurrence = await page.request.post(`${root}/values/title`, { headers: origin, data: {
      expectedRevision: 0, snapshotVersion: 1, action: 'EDITED', value: 'Refused occurrence', included: true,
      evidence: [{ anchorId: anchors[0].anchor_id, occurrenceIds: [anchors[1].producer_observations[0].occurrence_id] }],
    } })
    expect(wrongOccurrence.status()).toBe(422)
    const unrelated=await page.request.post('/api/project-contexts',{headers:origin,data:{name:'Unrelated guidance target'}})
    expect(unrelated.status()).toBe(201)
    const otherProject=(await unrelated.json()).projectContext.projectContextId
    expect((await page.request.get(`/api/project-contexts/${otherProject}/feedback?target=${id}`)).status()).toBe(404)
    expect((await (await page.request.get(root)).json()).controlVersion).toBe(state.controlVersion)
    expect((await (await page.request.get(`${root}/values/title`)).json()).values[0].correction).toBeNull()
  } finally {await otherContext.close();await anonymous.close();await fixture.close()}
})

// This fixture publishes retained work directly into its
// runner's guarded disposable database; every browser read/write is authenticated.
test('saved live review survives reload, rejects another owner and exports its fixed snapshot',async({page,browser})=> {
  page.on('pageerror',error=>console.error('durable browser error:',error.message))
  page.on('console',message=>{if(message.type()==='error')console.error('durable browser console:',message.text())})
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const revision=(await fixture.schemaRevisions())[0].schemaRevisionId,id=randomUUID()
    await withPoolClientTransaction(async(_tx,client)=> {
      await client.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,[id,fixture.sourceDocumentId,fixture.sourceRepresentationRevisionId,revision,{article: REFERENCE_ARTICLE}])
      await initializeDurableExtraction(client,id,{projectContextId:fixture.projectContextId,sourceRepresentationRevisionId:fixture.sourceRepresentationRevisionId,schemaRevisionId:revision,schemaTree:{recordDescription:'One interactive record.',schemaNodes:INTERACTIVE_SCHEMA_NODES},strategy:'ARTICLE', preprocessId:`kei-exp:e2e-${fixture.sourceRepresentationRevisionId}:g1`,requestedModels:null,requestedSettings:{article: REFERENCE_ARTICLE}})
      const head=(await client.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
      const values=INTERACTIVE_SCHEMA_NODES.map(node=>({id:node.id,recordId:'document',fieldId:node.id,path:['records',0,node.name],selectionId:head.selectionId,schemaRevisionId:revision,node,modelValue:node.id==='title'?'Original title':2026,evidence:[],grounding:'ungrounded',processing:'saved',lineage:[]}))
      await client.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,1,$3,$4,$5,'{"incomplete":true}')`,[randomUUID(),id,head.selectionId,'a'.repeat(64),JSON.stringify(values)])
      await client.query(`UPDATE extraction_runtime.head SET intent='PAUSE',acknowledgement='PAUSED',"snapshotVersion"=1 WHERE id=$1`,[id])
      await client.query(`UPDATE extraction_runtime.attempt SET outcome='PAUSED' WHERE id=$1`,[head.attemptId])
      await client.query('UPDATE extraction_runtime.dispatch SET received=true WHERE id=$1',[head.attemptId])
    })
    await fixture.open()
    await openRailView(page,'Results')
    await expect(page.getByText('Original title',{exact:false})).toBeVisible()
    await page.getByRole('button',{name:/To check title Original title/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('Corrected without Evidence')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await page.getByRole('button',{name:'All',exact:true}).click()
    await expect(page.getByRole('button',{name:/Edited title Corrected without Evidence/})).toBeVisible()
    await page.reload()
    await openRailView(page,'Results')
    await page.getByRole('button',{name:'All',exact:true}).click()
    await expect(page.getByRole('button',{name:/Edited title Corrected without Evidence/})).toBeVisible()
    await page.getByRole('button',{name:/Edited title Corrected without Evidence/}).click()
    await expect(page.getByText('Edited · saved',{exact:true})).toHaveCount(0)
    await expect(page.getByRole('button',{name:'Undo',exact:true})).toBeVisible()
    await page.getByRole('button',{name:/Edited title Corrected without Evidence/}).click()
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Export…'}).click()
    const download=page.waitForEvent('download')
    await page.getByRole('button',{name:'CSV file',exact:true}).click()
    const saved=await download;expect(saved.suggestedFilename()).toContain('-extraction-result-s1.csv')
    // The ordinary research table: the schema's fields as columns, the researcher's edit applied.
    expect((await readFile((await saved.path())!,'utf8')).split('\r\n')).toEqual(['title,year','Corrected without Evidence,2026'])
    const composer = page.getByPlaceholder('Describe a change to the results or the template…')
    const expectHintFits = async () => {
      await expect(composer).toBeVisible()
      // Measure the text as a value. A textarea's own scrollHeight can ignore placeholder overflow.
      await expect.poll(() => composer.evaluate((field: HTMLTextAreaElement) => {
        const probe = field.cloneNode(false) as HTMLTextAreaElement
        probe.removeAttribute('id')
        probe.value = field.placeholder
        probe.style.cssText = `position:fixed;visibility:hidden;overflow:hidden;width:${field.getBoundingClientRect().width}px;height:0;min-height:0;max-height:none`
        field.parentElement!.append(probe)
        try { return probe.scrollHeight - field.clientHeight } finally { probe.remove() }
      })).toBeLessThanOrEqual(1)
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport()
    }
    await expectHintFits()
    await page.screenshot({path:'test-results/durable-review-desktop.png',fullPage:true})
    await page.setViewportSize({width:375,height:812})
    const rail=await page.getByRole('complementary',{name:'Chat, template and results'}).boundingBox()
    const workspace=await page.getByRole('region',{name:'Source Document',exact:true}).boundingBox()
    expect(rail!.x).toBeGreaterThanOrEqual(workspace!.x)
    expect(rail!.width).toBeLessThanOrEqual(workspace!.width)
    await expectHintFits()
    await page.screenshot({path:'test-results/durable-review-mobile.png',fullPage:true})
    await page.setViewportSize({ width: 320, height: 590 })
    await composer.fill('Draft')
    await composer.clear()
    await expectHintFits()
    await expect(page.getByRole('combobox', { name: 'Show', exact: true })).toHaveValue('all')
    await page.setViewportSize({ width: 375, height: 812 })
    await expect(page.getByRole('button', { name: 'All', exact: true })).toBeVisible()
    const otherContext=await browser.newContext(),other=await otherContext.newPage()
    try {
      await loginResearcher(other,randomUUID())
      expect((await other.request.get(`/api/extractions/${id}/durable`)).status()).toBe(404)
      expect((await other.request.get(`/api/extractions/${id}/durable/source`)).status()).toBe(404)
      const denied=await other.request.post(`/api/extractions/${id}/durable/values/title`,{data:{snapshotVersion:1,expectedRevision:1,action:'EDITED',value:'Another owner' ,included:true,evidence:[]},headers:{Origin:new URL(fixture.url,other.url()).origin}})
      expect(denied.status()).toBe(404)
    } finally {await otherContext.close()}
    const ownState=await page.request.get(`/api/extractions/${id}/durable`)
    expect((await ownState.json()).extractionId).toBe(id)
    expect((await pool.query('SELECT count(*)::int AS n FROM extraction_runtime.correction WHERE "extractionId"=$1',[id])).rows[0].n).toBe(1)
    // The review is saved by the researcher once nothing is left to check.
    await expect(page.getByRole('button',{name:'Mark as reviewed',exact:true})).toHaveCount(0)
    await page.getByRole('button',{name:/To check year 2026/}).click()
    await page.getByRole('button',{name:'Approve',exact:true}).click()
    await page.getByRole('dialog',{name:'All values checked'}).getByRole('button',{name:'Not yet',exact:true}).click()
    await expect(page.getByRole('button',{name:/Approved year 2026/})).toBeVisible()
    await page.getByRole('button',{name:'Mark as reviewed',exact:true}).click()
    await expect(page.getByText('Marked as reviewed.',{exact:true})).toBeVisible()
    await expect(page.getByText(/checked · reviewed/)).toBeVisible()
    await expect(page.getByRole('button',{name:'Mark as reviewed',exact:true})).toHaveCount(0)
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Export…'}).click()
    const liveJson=page.waitForEvent('download')
    await page.getByRole('button',{name:'JSON file',exact:true}).click()
    const liveJsonPath=await (await liveJson).path()
    expect(JSON.parse(await readFile(liveJsonPath!,'utf8')).reviewed).toBe(true)
    await page.reload()
    await openRailView(page,'Results')
    await expect(page.getByRole('img',{name:/^1 approved, 1 edited, 0 rejected/})).toBeVisible()
    await expect(page.getByText(/checked · reviewed/)).toBeVisible()
    // The paused Extraction's controls are the chat's step (ADR 0026).
    const extractionStep=page.getByRole('region',{name:'Extraction',exact:true})
    await expect(extractionStep.getByRole('button',{name:'Resume extraction',exact:true})).toBeVisible()
    await extractionStep.getByRole('button',{name:'Stop',exact:true}).click()
    // Stopped, the step and its controls go and the chat leads the project again: with this document's review saved,
    // the approval asks whether the template is good for batch extraction (ADR 0041).
    await expect(page.getByRole('region',{name:'Approve template',exact:true}).getByRole('button',{name:'Yes',exact:true})).toBeVisible()
    await expect(extractionStep).toHaveCount(0)
    await expect(page.getByRole('button',{name:'Resume extraction',exact:true})).toHaveCount(0)
    const stopped=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
    expect(stopped.status).toBe('STOPPED')
    expect((await page.request.post(`/api/extractions/${id}/durable/control`,{data:{id:randomUUID(),expectedVersion:stopped.controlVersion,action:'resume'},headers:{Origin:new URL(page.url()).origin}})).status()).toBe(409)
    await openRailView(page,'Results')
    await page.getByRole('button',{name:'All',exact:true}).click()
    await expect(page.getByRole('button',{name:/Edited title Corrected without Evidence/})).toBeVisible()
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Export…'}).click()
    const workbook=page.waitForEvent('download')
    await page.getByRole('button',{name:'Excel workbook',exact:true}).click()
    expect((await workbook).suggestedFilename()).toContain('-extraction-result-s1.xlsx')
  } finally {await fixture.close()}
})

test('a completed assessment reaches the live Catalog review and survives reopening the same snapshot', async ({ page }) => {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const source=decodeParsedDocument(await (await page.request.get('/api/project-contexts/'+fixture.projectContextId
      +'/source-representations/'+fixture.sourceRepresentationRevisionId+'/source')).json())
    const anchor=source.evidence_index.anchors[0]!, occurrence=anchor.producer_observations[0]!
    const {x0,y0,x1,y1}=occurrence.bbox
    const path=['records',0,'title'], valueId='record-0:title'
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],[],'COMPLETED',{
      records:[['Unit 7']],finishedPublication:true,modelEvidence:{[valueId]:[{anchorId:anchor.anchor_id,
        occurrenceIds:[occurrence.occurrence_id],producer:{path,segment:'p1_s0',page:1,bbox_pt:[x0,y0,x1,y1],
          verbatim:true,linked_by:'lexical',precision:'segment'}}]}})
    const url=fixture.url+'?extractionId='+id, api='/api/extractions/'+id+'/durable/values'
    await page.goto(url)
    await openRailView(page,'Results')
    await expect(page.getByRole('button',{name:/^To check title Unit 7/})).toBeVisible()
    await expect(page.getByRole('region',{name:'Check first'})).toHaveCount(0)
    const before=await (await page.request.get(api)).json()
    const state=async()=>(await (await page.request.get('/api/extractions/'+id+'/durable')).json())
    const lease=randomUUID()
    // A worker polls for availability. A database clock correction between
    // enqueue and claim can temporarily put the pending job in the future.
    await expect.poll(async () => (await pool.query('SELECT extraction_runtime.claim_review_assessment($1) AS job', [lease])).rows[0].job,
      { timeout: 10_000 })
      .toEqual({extractionId:id,snapshotVersion:1})
    expect(await state()).toMatchObject({status:'COMPLETED',assessmentVersion:0,assessmentAwaited:true})
    const judgments=[
      {valueId,path,technique:'token',version:'test-token-v1',status:'ok',score:2,label:0,inputDigest:'a'.repeat(64)},
      {valueId,path,technique:'embedding',version:'test-embedding-v1',status:'unavailable',label:null,reason:'population'},
    ]
    expect((await pool.query('SELECT extraction_runtime.finish_review_assessment($1,1,$2,$3) AS done',[id,lease,JSON.stringify(judgments)])).rows[0].done).toBe(true)
    expect(await state()).toMatchObject({assessmentVersion:1,assessmentAwaited:false})
    // No focus or reload: the completed run's 1.5 s reads deliver the assessment well before a settled 30 s read.
    const first=page.getByRole('region',{name:'Check first'})
    await expect(first.getByRole('button',{name:/^To check title Unit 7.*Uncertain model reading/})).toBeVisible({timeout:10_000})
    const after=await (await page.request.get(api+'/'+encodeURIComponent(valueId)+'?snapshotVersion=1&assessmentVersion=1')).json()
    expect([after.snapshotVersion,after.feedbackVersion,after.reviewCounts]).toEqual([1,before.feedbackVersion,before.reviewCounts])
    expect(after.values[0].check.protocol).toBe(2)
    expect(after.values[0].correction).toBeNull()
    await page.reload()
    await openRailView(page,'Results')
    await first.getByRole('button',{name:/^To check title Unit 7/}).click()
    await page.getByRole('button',{name:'Review one by one',exact:true}).click()
    await expect(page.getByText('Uncertain model reading.',{exact:true})).toBeVisible()
  } finally {await fixture.close()}
})

for (const strategy of ['ARTICLE', 'CATALOG'] as const) {
  test(`nested ${strategy} signals lead to their scalar Evidence and a whole-value decision`, async ({ page }) => {
    const fixture = await prepareInteractiveDocument(page, { hasKey: false })
    try {
      const source = decodeParsedDocument(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)).json())
      const anchor = source.evidence_index.anchors[0]!, occurrence = anchor.producer_observations[0]!
      const { x0, y0, x1, y1 } = occurrence.bbox
      const valueId = strategy === 'ARTICLE' ? 'details' : 'record-0:details'
      const path = (index: number) => ['records', 0, 'details', 'readings', index]
      // Equal readings at three paths have different judgments; the fourth has no Evidence.
      const saved = { readings: ['Unit 7', 'Unit 7', 'Unit 7', 'Unknown'] }
      const { id } = await savedExtraction(fixture, [{ id: 'details', name: 'details', type: 'object', children: [
        { id: 'readings', name: 'readings', type: 'array', itemType: 'string' },
      ] }], [saved], 'COMPLETED', {
        ...(strategy === 'CATALOG' ? { records: [[saved]] } : {}),
        finishedPublication: true,
        modelEvidence: { [valueId]: [0, 1, 2].map(index => ({
          anchorId: anchor.anchor_id, occurrenceIds: [occurrence.occurrence_id],
          producer: { path: path(index), segment: 'p1_s0', page: 1, bbox_pt: [x0, y0, x1, y1], verbatim: true, linked_by: 'lexical', precision: 'segment' },
        })) },
      })
      const lease = randomUUID()
      await expect.poll(async () => (await pool.query('SELECT extraction_runtime.claim_review_assessment($1) AS job', [lease])).rows[0].job,
        { timeout: 10_000 })
        .toEqual({ extractionId: id, snapshotVersion: 1 })
      const judgments = [1, 0, null, 0].flatMap((label, index) => ['token', 'embedding'].map(technique => ({
        valueId, path: path(index), technique, version: 'fixture-v1',
        ...(label === null ? { status: 'unavailable', label, reason: 'unavailable' }
          : { status: 'ok', label, score: label === 0 ? 0.9 : 0.1, inputDigest: 'a'.repeat(64) }),
      })))
      expect((await pool.query('SELECT extraction_runtime.finish_review_assessment($1,1,$2,$3) AS done',
        [id, lease, JSON.stringify(judgments)])).rows[0].done).toBe(true)

      await page.goto(`${fixture.url}?extractionId=${id}`)
      await openRailView(page, 'Results')
      const first = page.getByRole('region', { name: 'Check first' })
      const rows = first.getByRole('button', { name: /^To check details › readings › #/ })
      await expect(rows).toHaveCount(3)
      await expect(rows.nth(0)).toHaveAccessibleName(/#4.*Source not found/)
      await expect(rows.nth(1)).toHaveAccessibleName(/#3.*No automatic signal available/)
      await expect(rows.nth(2)).toHaveAccessibleName(/#2.*Uncertain model reading/)
      const review = page.getByRole('region', { name: 'Review details' })
      await rows.nth(2).click()
      await expect(review.getByRole('button', { name: 'details › readings › #2: Unit 7', pressed: true })).toBeVisible()
      await expect(review.getByText('Uncertain model reading.', { exact: true })).toBeVisible()
      await expect(review.getByText('Unusual value for this field.', { exact: true })).toBeVisible()
      await expect(page.locator(`.evidence-mark.selected[data-occurrence-id="${occurrence.occurrence_id}"]`).first()).toBeVisible()
      await expect(review.getByRole('button', { name: 'Approve value', exact: true })).toBeVisible()
      await expect(review.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)

      await page.getByRole('button', { name: 'Review one by one', exact: true }).click()
      await expect(review.getByText('Uncertain model reading.', { exact: true })).toBeVisible()
      await expect(review.getByText('Unusual value for this field.', { exact: true })).toBeVisible()
      await review.getByRole('button', { name: 'details › readings › #3: Unit 7' }).click()
      await expect(review.getByText('No automatic signal available.', { exact: true })).toBeVisible()
      await expect(review.getByText('Uncertain model reading.', { exact: true })).toHaveCount(0)
      const api = `/api/extractions/${id}/durable/values/${encodeURIComponent(valueId)}`
      const result = async () => (await (await page.request.get(api)).json()).values[0]
      expect((await result()).correction).toBeNull()
      await review.getByRole('button', { name: /^Approve value and next/ }).click()
      await expect.poll(async () => (await result()).correction?.decision.action).toBe('APPROVED')
      await page.reload()
      const retained = await result()
      expect(retained.modelValue).toEqual(saved)
      expect(retained.approvedCells ?? []).toEqual([])
    } finally { await fixture.close() }
  })
}

test('one-by-one review preserves drafts, source status and priority order across late reads and reload', async ({ page }) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  try {
    const source = decodeParsedDocument(await (await page.request.get('/api/project-contexts/' + fixture.projectContextId
      + '/source-representations/' + fixture.sourceRepresentationRevisionId + '/source')).json())
    const anchor = source.evidence_index.anchors[0]!, occurrence = anchor.producer_observations[0]!
    const { x0, y0, x1, y1 } = occurrence.bbox
    const fields = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'missing', 'reading']
    const nodes = fields.map(name => ({ id: name, name, type: 'string' as const }))
    const modelEvidence: Record<string, DurableValue['evidence']> = {}
    for (const name of fields.slice(0, 8)) {
      modelEvidence[name] = [{ anchorId: anchor.anchor_id, occurrenceIds: [occurrence.occurrence_id],
        producer: { path: ['records', 0, name], segment: 'p1_s0', page: 1, bbox_pt: [x0, y0, x1, y1],
          verbatim: name >= 'e', linked_by: 'lexical', precision: 'segment' } }]
    }
    const alternatives = ['First reading', 'Second reading'].map(value => ({ value, segments: ['p3_s0'] }))
    const { id } = await savedExtraction(fixture, nodes, fields.map(name => name === 'reading' ? null : 'Value ' + name),
      'COMPLETED', { modelEvidence, disagreement: { reading: [{ path: [], alternatives }] } })
    const root = '/api/extractions/' + id + '/durable'
    const oneByOne = page.getByRole('button', { name: 'Review one by one', exact: true })
    const approve = page.getByRole('button', { name: /^Approve and next/ })
    const heading = (name: string) => page.getByRole('heading', { name, exact: true })
    await page.goto(fixture.url + '?extractionId=' + id)
    await openRailView(page, 'Results')
    await page.getByRole('button', { name: 'Show in their place' }).click()
    await page.getByRole('button', { name: /^To check a Value a/ }).click()
    await oneByOne.click()
    await page.getByRole('button', { name: /^Edit\b/ }).click()
    const draft = page.getByRole('textbox', { name: 'Reviewed value' })
    await draft.fill('Unsaved reading')
    await expect(page.getByRole('button', { name: /Value b · b/i })).toBeDisabled()
    await expect(draft).toHaveValue('Unsaved reading')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('button', { name: /^Start with the/ }).click()
    await expect(heading('Value missing')).toBeVisible()
    await approve.click()
    await expect(heading('Value a')).toBeVisible()
    await expect(page.getByRole('img', { name: /^1 approved,/ })).toBeVisible()
    await page.getByRole('button', { name: 'Previous', exact: true }).click()
    await expect(heading('Value missing')).toBeVisible()
    await expect(page.getByText('Source not found', { exact: true })).toBeVisible()

    await page.reload()
    await openRailView(page, 'Results')
    await oneByOne.click()
    const valuesRead = '**' + root + '/values?*'
    // Every write reaches Studio. Keep the values read at its previous version for the next three saves.
    const priorPage = await (await page.request.get(root + '/values?snapshotVersion=1')).json()
    await page.route(valuesRead, route => route.fulfill({ json: priorPage }))
    for (const name of ['a', 'b', 'c']) {
      await expect(heading('Value ' + name)).toBeVisible()
      await approve.click()
    }
    await expect(heading('First reading or Second reading')).toBeVisible()
    await page.unroute(valuesRead)
    for (const [field, action] of [['d', 'APPROVED'], ['reading', 'REJECTED']]) {
      const response = await page.request.post(root + '/values/' + field, {
        headers: { Origin: E2E_ORIGIN }, data: { snapshotVersion: 1, expectedRevision: 0, action },
      })
      expect(response.ok(), await response.text()).toBe(true)
    }
    await page.reload()
    await openRailView(page, 'Results')
    await expect(page.getByRole('region', { name: 'Check first' })).toHaveCount(0)
    await oneByOne.click()
    await expect(heading('Value e')).toBeVisible()
  } finally { await fixture.close() }
})

test('one ranked table cell approval survives reload and an independent owner session', async ({ page, browser }, testInfo) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  const secondContext = await browser.newContext()
  try {
    const source = decodeParsedDocument(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)).json())
    const anchor = source.evidence_index.anchors[0]!
    const occurrence = anchor.producer_observations[0]!
    const columns = ['baseline', 'week12', 'week24'].map(name => ({ id: name, name, type: 'integer' as const }))
    const rows = [
      { baseline: 22, week12: 12, week24: 13 },
      { baseline: 21, week12: 22, week24: 23 },
      { baseline: 31, week12: 32, week24: 33 },
    ]
    const path = ['records', 0, 'measurements', 1, 'week12']
    const { x0, y0, x1, y1 } = occurrence.bbox
    const { id } = await savedExtraction(fixture, [
      { id: 'measurements', name: 'measurements', type: 'array', children: columns },
    ], [rows], 'COMPLETED', {
      modelEvidence: { measurements: [{
        anchorId: anchor.anchor_id,
        occurrenceIds: [occurrence.occurrence_id],
        producer: {
          path, segment: 'p1_s0', page: 1, bbox_pt: [x0, y0, x1, y1],
          verbatim: false, linked_by: 'lexical', precision: 'segment',
        },
      }] },
    })
    const root = `/api/extractions/${id}/durable`
    const valueUrl = `${root}/values/measurements`
    const read = async (view: Page, query = '') => {
      const response = await view.request.get(valueUrl + query)
      expect(response.ok(), await response.text()).toBe(true)
      return response.json()
    }
    const name = 'measurements › #2 › week12'
    const checkFirst = (view: Page) => view.getByRole('region', { name: 'Check first' })
    const rankedCell = (view: Page) => checkFirst(view).getByRole('button', { name: /measurements › #2 › week12.*22/i })
    const table = (view: Page) => view.getByRole('table', { name: 'measurements', exact: true })
    const cell = (view: Page) => table(view).getByRole('button', { name: `${name}: 22`, exact: false })
    const decision = (view: Page) => view.getByRole('group', { name: `Decision for ${name}`, exact: true })
    const checkOnlyTargetApproved = async (view: Page) => {
      await expect(table(view).locator('[data-result-part-key]')).toHaveCount(9)
      await expect(table(view).getByRole('button', { name: /, approved$/i })).toHaveCount(1)
      await expect(cell(view)).toHaveAccessibleName(`${name}: 22, approved`)
      await expect(view.getByText(/accepted, not read/i)).toHaveCount(0)
      await expect(view.getByRole('button', { name: /accepted, not read|accept.*not read/i })).toHaveCount(0)
      await expect(view.getByRole('group', { name: 'Decision for measurements', exact: true })
        .getByRole('button', { name: /^(approve|accept)/i })).toHaveCount(0)
      await expect(view.getByRole('button', { name: 'Mark as reviewed', exact: true })).toHaveCount(0)
    }
    const openTable = async (view: Page) => {
      await openRailView(view, 'Results')
      await expect(checkFirst(view).getByRole('button', { name: /measurements › #1 › baseline.*22/i })).toBeVisible()
      await expect(rankedCell(view)).toHaveCount(0)
      await view.getByRole('button', { name: 'Show in their place', exact: true }).click()
      await view.getByRole('button', { name: /^To check measurements/ }).click()
    }

    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page, 'Results')
    await rankedCell(page).click()
    await expect(cell(page)).toHaveAttribute('aria-pressed', 'true')
    await expect(table(page).getByRole('button', { pressed: true })).toHaveCount(1)
    await expect(page.locator(`.evidence-mark.selected[data-occurrence-id="${occurrence.occurrence_id}"]`)).toBeVisible()
    expect((await read(page)).values[0].approvedCells ?? []).toEqual([])
    await decision(page).getByRole('button', { name: 'Approve', exact: true }).click()
    await checkOnlyTargetApproved(page)
    const approved = await read(page)
    expect(approved).toMatchObject({
      snapshotVersion: 1, feedbackVersion: 1, reviewCounts: { approved: 0, toCheck: 1 },
      values: [{ approvedCells: [path], modelValue: rows }],
    })

    await page.reload()
    await openTable(page)
    await checkOnlyTargetApproved(page)
    const second = await secondContext.newPage()
    await loginResearcher(second, fixture.objectId)
    await second.goto(`${fixture.url}?extractionId=${id}`)
    await openTable(second)
    await checkOnlyTargetApproved(second)
    expect((await read(second)).values[0].approvedCells).toEqual([path])
    const unreviewed = await second.request.post(`${root}/finalize`, {
      headers: { Origin: E2E_ORIGIN },
      data: { snapshotVersion: 1, feedbackVersion: approved.feedbackVersion },
    })
    expect(unreviewed.status()).toBe(422)
    expect(await unreviewed.json()).toMatchObject({ error: { message: 'Review each saved value in this snapshot before finalizing.' } })

    await cell(second).click()
    await decision(second).getByRole('button', { name: 'Undo approval', exact: true }).click()
    await expect(table(second).getByRole('button', { name: /, approved$/i })).toHaveCount(0)
    expect(await read(second)).toMatchObject({
      snapshotVersion: 1, feedbackVersion: 2, reviewCounts: { approved: 0, toCheck: 1 },
      values: [{ approvedCells: [], modelValue: rows }],
    })
    // The first reviewer has a draft open when the second session saves this cell.
    await page.bringToFront()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(cell(page)).not.toHaveAccessibleName(/, approved$/)
    await cell(page).click()
    await decision(page).getByRole('button', { name: 'Edit', exact: true }).click()
    const draft = decision(page).getByRole('spinbutton', { name: 'Reviewed value' })
    await draft.fill('29')
    // The same cell edited instead: its own decision, the other cells still to check; its undo restores the reading.
    await decision(second).getByRole('button', { name: 'Edit', exact: true }).click()
    await decision(second).getByRole('spinbutton', { name: 'Reviewed value' }).fill('24')
    await decision(second).getByRole('button', { name: 'Save', exact: true }).click()
    await expect(table(second).getByRole('button', { name: `${name}: 24, edited`, exact: true })).toBeVisible()
    await expect(table(second).getByRole('button', { name: /, (approved|edited)$/i })).toHaveCount(1)
    expect(await read(second)).toMatchObject({
      snapshotVersion: 1, feedbackVersion: 3, reviewCounts: { approved: 0, toCheck: 1 },
      values: [{ approvedCells: [], editedCells: [{ path, value: 24 }], modelValue: rows }],
    })
    await page.bringToFront()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(decision(page).getByText('Saved value: 24')).toBeVisible()
    await expect(draft).toHaveValue('29')
    await decision(page).screenshot({ path: testInfo.outputPath('cell-remote-save-local-draft.png') })
    await decision(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(table(page).getByRole('button', { name: `${name}: 24, edited` })).toBeVisible()
    await expect(decision(second)).toContainText('Original: 22')
    await decision(second).getByRole('button', { name: 'Undo edit', exact: true }).click()
    await expect(cell(second)).toBeVisible()
    expect((await read(second)).values[0].editedCells).toBeUndefined()
    expect((await read(second, `?snapshotVersion=1&feedbackVersion=${approved.feedbackVersion}`)).values[0].approvedCells).toEqual([path])
    expect((await (await second.request.get(`${root}/history`)).json()).finalizations).toEqual([])
  } finally {
    await secondContext.close()
    await fixture.close()
  }
})

test('leaving a saved table review closes its historical detail', async ({ page }) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  try {
    const columns = ['baseline', 'week12'].map(name => ({ id: name, name, type: 'integer' as const }))
    const rows = [{ baseline: 22, week12: 12 }, { baseline: 21, week12: 22 }]
    const { id } = await savedExtraction(fixture, [
      { id: 'measurements', name: 'measurements', type: 'array', children: columns },
    ], [rows])
    const valueUrl = '/api/extractions/' + id + '/durable/values/measurements'
    const paths = rows.flatMap((_, row) => columns.map(column => ['records', 0, 'measurements', row, column.id]))
    const link = fixture.url + '?extractionId=' + id
    const table = page.getByRole('table', { name: 'measurements', exact: true })
    const first = table.getByRole('button', { name: /^measurements › #1 › baseline: 22,/ })
    const approved = table.getByRole('button', { name: /, approved$/ })
    const undo = page.getByRole('button', { name: 'Undo approval', exact: true })
    const openTable = async () => {
      await openRailView(page, 'Results')
      await page.locator('button[aria-controls="expansion-measurements"]').click()
      await expect(table).toBeVisible()
    }

    for (const [expectedRevision, path] of paths.entries()) {
      const saved = await page.request.post(valueUrl + '/cells', {
        headers: { Origin: E2E_ORIGIN },
        data: { path, expectedRevision, snapshotVersion: 1, approved: true },
      })
      expect(saved.ok(), await saved.text()).toBe(true)
    }
    await page.goto(link)
    await openRailView(page, 'Results')
    await page.getByRole('button', { name: 'Mark as reviewed', exact: true }).click()
    await expect(page.getByText('Marked as reviewed.', { exact: true })).toBeVisible()

    await page.goto(link)
    await openTable()
    await first.click()
    await undo.click()
    await expect.poll(async () => (await (await page.request.get(valueUrl)).json()).feedbackVersion).toBe(5)

    await page.goto(link + '&snapshotVersion=1&feedbackVersion=4')
    await openTable()
    await first.click()
    await expect(approved).toHaveCount(4)
    await expect(undo).toHaveCount(0)

    const writes: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' && path.startsWith('/api/extractions/' + id + '/durable/')) writes.push(path)
    })
    // The workspace reopens the producing source before leaving the saved
    // cut. Hold the response so a fast local server cannot hide lost focus.
    const release = Promise.withResolvers<void>()
    let reopening = false
    await page.route(url => url.pathname.endsWith('/reopen') && url.searchParams.get('extractionId') === id
      && !url.searchParams.has('snapshotVersion'), async route => {
      reopening = true
      await release.promise
      await route.fallback()
    })
    const actions = page.getByRole('button', { name: 'More result actions', exact: true })
    const spinner = page.getByRole('status', { name: 'Opening Source Document' })
    try {
      await page.getByRole('button', { name: 'Show the latest results', exact: true }).press('Enter')
      await expect.poll(() => reopening).toBe(true)
      await expect(spinner).toBeVisible()
      await expect(table).toHaveCount(0)
      await expect(actions).toBeFocused()
    } finally {
      release.resolve()
    }
    await expect(spinner).toBeHidden()
    await expect(actions).toBeFocused()
    await page.getByRole('region', { name: 'Check first' })
      .getByRole('button', { name: /^To check measurements › #1 › baseline 22/ }).click()
    await expect(approved).toHaveCount(3)
    await expect(first).toHaveAccessibleName('measurements › #1 › baseline: 22, to check')
    expect(writes).toEqual([])
  } finally {
    await fixture.close()
  }
})

test('a long-text Article sections table reads as row cards, approves a cell in place and the rest in one write', async ({ page }) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  try {
    const columns = ['heading', 'content'].map(name => ({ id: name, name, type: 'string' as const }))
    const rows = Array.from({ length: 6 }, (_, index) => ({ heading: `Section ${index + 1}`,
      content: `Paragraph ${index + 1}. ` + 'Long running text that does not fit a narrow column. '.repeat(12) }))
    const { id } = await savedExtraction(fixture, [{ id: 'sections', name: 'sections', type: 'array', children: columns }], [rows])
    const writes: unknown[] = []
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/cells')) writes.push(request.postDataJSON()) })
    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page, 'Results')
    await page.locator('button[aria-controls="expansion-sections"]').click()
    const cards = page.getByRole('list', { name: 'sections', exact: true })
    await expect(cards.getByRole('listitem')).toHaveCount(6)
    await expect(page.getByRole('table', { name: 'sections', exact: true })).toHaveCount(0)
    // The last row's cell: its decision opens under it, in view, not below the whole value.
    const last = cards.getByRole('listitem', { name: 'sections #6', exact: true })
    await last.getByRole('button', { name: /^sections › #6 › heading: Section 6/ }).click()
    const decision = last.getByRole('group', { name: 'Decision for sections › #6 › heading', exact: true })
    await expect(decision).toBeInViewport()
    await decision.getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(last.getByRole('button', { name: 'sections › #6 › heading: Section 6, approved', exact: true })).toBeVisible()
    // A list this long shows only the picked cell's row until all rows are asked for.
    await expect(cards.getByRole('listitem', { name: /^sections #/ })).toHaveCount(1)
    await page.getByRole('button', { name: 'Show all 6 rows', exact: true }).click()
    await expect(cards.getByRole('listitem', { name: /^sections #/ })).toHaveCount(6)
    await page.getByRole('button', { name: 'Approve remaining 11 cells', exact: true }).click()
    await expect(cards.getByRole('button', { name: /, approved$/ })).toHaveCount(12)
    expect(writes).toEqual([expect.objectContaining({ path: ['records', 0, 'sections', 5, 'heading'] }),
      expect.objectContaining({ paths: expect.arrayContaining([['records', 0, 'sections', 0, 'content']]) })])
    expect((writes[1] as { paths: unknown[] }).paths).toHaveLength(11)
    const saved = await (await page.request.get(`/api/extractions/${id}/durable/values/sections`)).json()
    expect(saved).toMatchObject({ reviewCounts: { approved: 1, toCheck: 0 } })
    expect(saved.values[0].approvedCells).toHaveLength(12)
  } finally {
    await fixture.close()
  }
})

test('whole typed edits preserve siblings and pending input adoption preserves producing history',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const nodes=[{id:'title',name:'title',type:'string' as const},{id:'flag',name:'flag',type:'boolean' as const},
    {id:'work',name:'work',type:'object' as const,children:[{id:'name',name:'name',type:'string' as const},{id:'included',name:'included',type:'boolean' as const}]},
    {id:'names',name:'names',type:'array' as const,itemType:'string' as const}]
  const original={name:'Book',included:false}
  try {
    const {id}=await savedExtraction(fixture,nodes,['Title',false,original,['Ada','Bob']])
    const savedValue=async(valueId:string)=>(await (await page.request.get(`/api/extractions/${id}/durable/values/${valueId}`)).json()).values[0].correction?.decision.value
    await fixture.open();await openRailView(page,'Results')
    await page.getByRole('button',{name:/To check title Title/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('  ')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect(page.getByRole('alert')).toContainText('Enter a value.')
    expect((await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction).toBeNull()
    await page.getByRole('button',{name:'Cancel',exact:true}).click()
    await page.getByRole('button',{name:/To check title Title/}).click()
    await page.getByRole('button',{name:/^To check work (?!›)/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('{"name":"Corrected book","included":false}')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(()=>savedValue('work')).toEqual({name:'Corrected book',included:false})
    await page.getByRole('button',{name:/To check flag false/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('combobox',{name:'Reviewed value'}).selectOption('true')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(()=>savedValue('flag')).toBe(true)
    await page.getByRole('button',{name:/^To check names (?!›)/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('[1]')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect(page.getByRole('alert')).toContainText('does not fit its producing field')
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('["Ada","Bea"]')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(()=>savedValue('names')).toEqual(['Ada','Bea'])
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Change inputs'}).click()
    await page.getByRole('button',{name:'Save pending inputs',exact:true}).click()
    // The saved edits are read against the pending inputs as guidance for their later calls.
    await expect.poll(async()=>(await (await page.request.get(`/api/extractions/${id}/durable`)).json()).pendingSelection?.id).toBeTruthy()
    const pendingId=(await (await page.request.get(`/api/extractions/${id}/durable`)).json()).pendingSelection.id
    const forPending=(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/feedback?target=${id}&selection=${pendingId}`)).json())
      .filter((row:{extractionId:string;active:boolean})=>row.extractionId===id&&row.active)
    expect(forPending.map((row:{valueId:string})=>row.valueId).sort()).toEqual(['flag','names','work'])
    for(const row of forPending)expect(row).toMatchObject({included:true,targetCompatibility:'compatible',decision:{action:'EDITED'}})
    await openRailView(page,'History')
    await page.getByText(/^Intermediate results \(\d+\)$/).click()
    await expect(page.getByRole('button',{name:'Open results 1',exact:true})).toBeVisible()
    await expect(page.getByRole('region',{name:'Inputs',exact:true})).toContainText('Changed inputs (version 2)')
    await expect(page.getByRole('region',{name:'Inputs',exact:true})).toContainText('First inputs')
    await openRailView(page,'Results')
    await expect(page.getByText('Changes pending — apply or discard, then resume.',{exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Apply changes',exact:true}).click()
    await expect(page.getByText('Changes pending — apply or discard, then resume.',{exact:true})).toHaveCount(0)
    const head=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
    const retained=await (await page.request.get(`/api/extractions/${id}/durable/values`)).json()
    const work=retained.values.find((v:{id:string})=>v.id==='work')
    expect(head.extractionId).toBe(id)
    expect(work.selectionId).not.toBe(head.selection.id)
    expect(work.modelValue).toEqual(original)
    expect(work.correction.decision.value).toEqual({name:'Corrected book',included:false})
    expect(retained.values.find((v:{id:string})=>v.id==='flag').correction.decision.value).toBe(true)
    expect(retained.values.find((v:{id:string})=>v.id==='names').correction.decision.value).toEqual(['Ada','Bea'])
    await page.getByRole('button',{name:'All',exact:true}).click()
    await page.getByRole('button',{name:/Edited work/}).click()
    await expect(page.getByText('Original:',{exact:false})).toBeVisible()
    await page.screenshot({path:'test-results/durable-composite-review.png',fullPage:true})
  } finally {await fixture.close()}
})

test('One by one waits for its pinned source before navigating retained Model Evidence',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const release=Promise.withResolvers<void>()
  let received=false
  try {
    const source=decodeParsedDocument(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)).json())
    const anchor=source.evidence_index.anchors[0]!,occurrence=anchor.producer_observations[0]!
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Unit 7'],'PAUSED',
      {modelEvidence:{title:[{anchorId:anchor.anchor_id,occurrenceIds:[occurrence.occurrence_id],producer:{path:['records',0,'title'],
        segment:'p1_s0',page:1,bbox_pt:[36,36,100,54],verbatim:true,linked_by:'lexical',precision:'segment'}}]}})
    // Direct reopen already chooses the producing source. Hold its real parsed
    // document request while the retained values and PDF become available.
    await page.route(`**/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source?*`,async route=>{
      const response=await route.fetch()
      received=true;await release.promise
      await route.fulfill({response})
    })
    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page,'Results')
    await expect.poll(()=>received).toBe(true)
    await expect(page.getByText('/ 6',{exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Review one by one',exact:true}).click()
    await expect(page.getByRole('heading',{name:'Unit 7',exact:true})).toBeFocused()
    await expect(page.locator('.parsed-evidence-focus')).toHaveCount(0)
    release.resolve()
    await expect(page.locator(`.evidence-mark.selected[data-occurrence-id="${occurrence.occurrence_id}"]`)).toBeVisible()
    await expect(page.locator('.parsed-evidence-focus')).toHaveCount(0)
  } finally {release.resolve();await fixture.close()}
})

test('the selected value shows its value mark inside its block mark',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const source=decodeParsedDocument(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)).json())
    const anchor=source.evidence_index.anchors[0]!,occurrence=anchor.producer_observations[0]!,{x0,y0,x1,y1}=occurrence.bbox
    // The Parsing Service's value box (ADR 0031): the second quarter of the block's width, the middle half of its height.
    const box:[number,number,number,number]=[x0+(x1-x0)/4,y0+(y1-y0)/4,x0+(x1-x0)/2,y1-(y1-y0)/4]
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Unit 7'],'PAUSED',
      {modelEvidence:{title:[{anchorId:anchor.anchor_id,occurrenceIds:[occurrence.occurrence_id],producer:{path:['records',0,'title'],
        segment:'p1_s0',page:1,bbox_pt:[x0,y0,x1,y1],verbatim:true,linked_by:'lexical',precision:'segment',value_boxes_pt:[box]}}]}})
    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page,'Results')
    const block=page.locator(`.parsed-evidence-highlight[data-occurrence-id="${occurrence.occurrence_id}"]`),value=page.locator('.evidence-value-mark')
    await expect(block).toHaveCount(1)
    // No value is selected yet: its printing is marked already, quietly; selecting it makes the mark the strong one.
    await expect(value).toHaveCount(1)
    await expect(value).not.toHaveClass(/selected/)
    // Every value of the block has its own mark, so the block leaves the pointer to it: one pointer target per value.
    await expect(block).toHaveCSS('pointer-events','none')
    // Under the pointer the mark names its field in a tag of its own, never in a browser tooltip.
    await value.hover()
    await expect(page.locator('.evidence-mark-name')).toHaveText(/^title$/i)
    await expect(value).not.toHaveAttribute('title')
    await expect(block).not.toHaveAttribute('title')
    await value.click()
    await expect(page.locator('.evidence-mark-name')).toHaveCount(0)
    await expect(value).toHaveClass(/selected/)
    const outer=(await block.boundingBox())!,inner=(await value.boundingBox())!
    expect(Math.abs((inner.x-outer.x)/outer.width-0.25)).toBeLessThan(0.03)
    expect(Math.abs(inner.width/outer.width-0.25)).toBeLessThan(0.03)
    expect(Math.abs((inner.y-outer.y)/outer.height-0.25)).toBeLessThan(0.05)
    expect(Math.abs(inner.height/outer.height-0.5)).toBeLessThan(0.05)
    // The block mark stays the button; the value mark is not announced, and the pointer picks its value with it.
    await expect(value).toHaveAttribute('aria-hidden','true')
    await expect(value).toHaveCSS('pointer-events','auto')
    await value.click()
    await expect(value).toHaveClass(/selected/)
    // Choosing the value in Results brings its mark back into view from the far end of the document. Its open row
    // closes on a click, so it is closed first.
    const row=page.getByRole('button',{name:/^To check title Unit 7/})
    await row.click()
    await expect(value).not.toHaveClass(/selected/)
    await page.locator('.pdf-viewer').evaluate(element=>element.scrollTo({top:element.scrollHeight,behavior:'instant'}))
    await expect(value).not.toBeInViewport()
    await row.click()
    await expect(value).toHaveClass(/selected/)
    await expect(value).toBeInViewport({ratio:1})
    await page.screenshot({path:'test-results/value-mark.png'})
  } finally {await fixture.close()}
})

test('record attribution context never steals a precise value click, including after reload',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const base=`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}`
    const source=decodeParsedDocument(await (await page.request.get(`${base}/source`)).json())
    const original=source.evidence_index.anchors.find(anchor=>anchor.kind==='text')!
    const texts=['Name: Book','Year: 1901'],markdown=texts.join('\n\n')
    source.content_stream=texts.map((text,index)=>({kind:'paragraph',block_id:`b_p1_s${index}`,page_number:1,parser:'fixture',
      bbox:{x0:40,y0:60+30*index,x1:400,y1:80+30*index},text,markdown_span:{start:index*12,end:index*12+text.length}}))
    source.tables=[]
    source.pages=source.pages.map(page=>({...page,ordered_content:page.page_number===1?source.content_stream.map(block=>block.block_id):[]}))
    source.evidence_index.anchors=texts.map((_,index)=>({...original,kind:'text',anchor_id:`a_p1_s${index}`,block_id:`b_p1_s${index}`,
      markdown_span:{start:index*12,end:index*12+10},producer_observations:[{occurrence_id:`record-context-${index}`,page_number:1,
        producer_ref:null,bbox:{x0:40,y0:60+30*index,x1:400,y1:80+30*index}}]}))
    const descriptor=await fixturePackageStore().save(packCanonicalPackage({pdf:await (await page.request.get(`${base}/pdf`)).body(),
      document:decodeParsedDocument(source),markdown}))
    await pool.query('UPDATE public."sourceRepresentationRevision" SET "artifactReference"=$2,"artifactSha256"=$3 WHERE id=$1',
      [fixture.sourceRepresentationRevisionId,descriptor.artifactReference,descriptor.artifactSha256])
    const nodes=[{id:'name',name:'name',type:'string' as const},{id:'year',name:'year',type:'integer' as const}]
    const context=texts.map((text,index)=>({segment:`p1_s${index}`,start:0,end:text.length}))
    const modelEvidence=Object.fromEntries(nodes.map((node,index)=>[node.id,[{anchorId:`a_p1_s${index}`,occurrenceIds:[`record-context-${index}`],
      producer:{path:['records',0,node.name],segment:`p1_s${index}`,page:1,bbox_pt:null,verbatim:true,linked_by:'model' as const,precision:'segment' as const,context,
        location:{spans:[{segment:`p1_s${index}`,start:6,end:10}],raw:index?'1901':'Book'}}}]]))
    const {id}=await savedExtraction(fixture,nodes,['Book',1901],'PAUSED',{modelEvidence})
    await page.goto(`${fixture.url}?extractionId=${id}`)
    for(const reload of [false,true]) {
      if(reload)await page.reload()
      await openRailView(page,'Results')
      await page.getByRole('group',{name:'Document view'}).getByRole('button',{name:'Markdown',exact:true}).click()
      const view=page.getByLabel('Parsed Markdown'),year=view.getByRole('button',{name:'year: 1901',exact:true})
      // Selecting a value isolates its marks; turning "Highlight everything" back on shows the other value's again.
      const everything=page.getByRole('button',{name:'Highlight everything',exact:true})
      const highlightEverything=async()=>{
        await expect(everything).toHaveAttribute('aria-pressed','false')
        await everything.click()
        await expect(everything).toHaveAttribute('aria-pressed','true')
      }
      await expect(year).toHaveText('1901')
      await year.click()
      await expect(page.getByRole('region',{name:'Review year',exact:true})).toBeVisible()
      await highlightEverything()
      await view.getByRole('button',{name:'name: Book',exact:true}).click()
      await expect(page.getByRole('region',{name:'Review name',exact:true})).toBeVisible()
      await expect(view.getByTitle('Attribution context')).toHaveText(['Name: ', 'Year: '])
      // Name's attribution context stays over year's line while year's precise mark shows again.
      await highlightEverything()
      await expect(view.getByTitle('Attribution context')).toHaveText(['Name: ', 'Year: '])
      await year.click()
      await expect(page.getByRole('region',{name:'Review year',exact:true})).toBeVisible()
      await highlightEverything()
      await expect(view.getByRole('button')).toHaveCount(2)
    }
  } finally {await fixture.close()}
})

test('a collapsed rail keeps one-by-one and moves nothing on the page; each toggle passes the focus on',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const source=decodeParsedDocument(await (await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)).json())
    const anchor=source.evidence_index.anchors[0]!,occurrence=anchor.producer_observations[0]!
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Unit 7'],'PAUSED',
      {modelEvidence:{title:[{anchorId:anchor.anchor_id,occurrenceIds:[occurrence.occurrence_id],producer:{path:['records',0,'title'],
        segment:'p1_s0',page:1,bbox_pt:[36,36,100,54],verbatim:true,linked_by:'lexical',precision:'segment'}}]}})
    await page.goto(`${fixture.url}?extractionId=${id}`)
    await openRailView(page,'Results')
    await expect(page.getByText('/ 6',{exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Review one by one',exact:true}).click()
    const heading=page.getByRole('heading',{name:'Unit 7',exact:true}),current=page.getByLabel('Current page')
    await expect(heading).toBeFocused()
    await expect(page.locator(`.evidence-mark.selected[data-occurrence-id="${occurrence.occurrence_id}"]`)).toBeVisible()
    await expect(current).toHaveValue(String(occurrence.page_number))
    // Away from the value's page, which a collapse must not bring back.
    await current.fill('6');await current.press('Enter')
    await expect(page.getByRole('button',{name:'Next page'})).toBeDisabled()
    // The zoom is a fixed scale, so the wider page pane keeps the scroll position unless something navigates.
    const viewer=page.locator('.pdf-viewer'),top=await viewer.evaluate(element=>element.scrollTop)
    await page.getByTitle('Collapse panel').click()
    await expect(page.getByTitle('Expand panel')).toBeFocused()
    await expect(heading).toBeHidden()
    // A navigation would land within a few frames of the collapse.
    await page.waitForTimeout(500)
    await expect(current).toHaveValue('6')
    expect(await viewer.evaluate(element=>element.scrollTop)).toBe(top)
    await page.getByTitle('Expand panel').click()
    await expect(page.getByTitle('Collapse panel')).toBeFocused()
    await expect(heading).toBeVisible()
    // Expanding in one-by-one scrolls back to its value.
    await expect(current).toHaveValue(String(occurrence.page_number))
    await expect(page.locator(`.evidence-mark.selected[data-occurrence-id="${occurrence.occurrence_id}"]`)).toBeVisible()
  } finally {await fixture.close()}
})

test('an off-page ungrounded value keeps its source, optional Evidence and target-specific guidance',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const nodes=[{id:'title',name:'title',type:'string' as const}]
  const valueId='record-505:title'
  try {
    const {id}=await savedExtraction(fixture,nodes,[],'FAILED',{records:Array.from({length:506},(_,index)=>[`Saved title ${index}`])})
    const latestSource=randomUUID()
    await pool.query(`INSERT INTO public."sourceRepresentationRevision" (id,"sourceDocumentId","revisionNumber","artifactReference","artifactSha256","contractVersion","preprocessId","parserName","parserVersion")
      SELECT $1,"sourceDocumentId",2,"artifactReference","artifactSha256","contractVersion",$2,'fixture','2' FROM public."sourceRepresentationRevision" WHERE id=$3`,
      [latestSource,`kei-exp:e2e-${latestSource}:g2`,fixture.sourceRepresentationRevisionId])
    await page.goto(`${fixture.url}?extractionId=${id}&value=${encodeURIComponent(valueId)}`)
    await openRailView(page,'Results')
    const review=page.getByRole('region',{name:'Review title',exact:true})
    await expect(review).toContainText('Saved title 505')
    expect((await (await page.request.get(`/api/extractions/${id}/durable`)).json()).sourceRevisionId).toBe(fixture.sourceRepresentationRevisionId)
    const source=(await (await page.request.get(`/api/extractions/${id}/durable/source`)).json()).document
    const anchor=source.evidence_index.anchors.find((each:{producer_observations:unknown[]})=>each.producer_observations.length)
    const occurrence=anchor.producer_observations[0].occurrence_id
    await review.getByRole('button',{name:'Edit',exact:true}).click()
    await review.getByText('Link Evidence (optional)').click()
    await review.getByRole('combobox',{name:'Link correction Evidence from this source'}).selectOption(JSON.stringify([anchor.anchor_id,occurrence]))
    await review.getByRole('textbox',{name:'Reviewed value'}).fill('Corrected title 505')
    await review.getByRole('button',{name:'Save edit',exact:true}).click()
    const valueUrl=`/api/extractions/${id}/durable/values/${encodeURIComponent(valueId)}`
    await expect.poll(async()=> (await (await page.request.get(valueUrl)).json()).values[0].correction?.decision.value).toBe('Corrected title 505')
    const retained=(await (await page.request.get(valueUrl)).json()).values[0]
    expect(retained.grounding).toBe('ungrounded')
    expect(retained.correction.decision.evidence).toEqual([{anchorId:anchor.anchor_id,occurrenceIds:[occurrence]}])
    // The value's link opens it and shows its correction Evidence on the source.
    await page.reload();await openRailView(page,'Results')
    await expect(page.locator('.parsed-evidence-highlight')).toHaveCount(1)
    // The Project's guidance: the edit is in use, has Evidence and fits this target; leaving it out and back in saves
    // new revisions of the same correction.
    const feedbackUrl=`/api/project-contexts/${fixture.projectContextId}/feedback`,origin={Origin:new URL(page.url()).origin}
    const guidance=async(query='')=>(await (await page.request.get(`${feedbackUrl}?target=${id}${query}`)).json())
      .find((row:{valueId:string;active:boolean})=>row.valueId===valueId&&row.active)
    expect(await guidance()).toMatchObject({revision:1,included:true,candidate:{grounded:true},targetCompatibility:'compatible'})
    for(const [included,revision] of [[false,2],[true,3]] as const) {
      const toggled=await page.request.post(feedbackUrl,{headers:origin,data:{id:(await guidance()).id,expectedRevision:revision-1,included}})
      expect(toggled.status(),await toggled.text()).toBe(200)
      expect(await guidance()).toMatchObject({revision,included,candidate:{grounded:true}})
    }
    const stale=await page.request.post(feedbackUrl,{headers:origin,data:{id:(await guidance()).id,expectedRevision:1,included:false}})
    expect(stale.status()).toBe(409)
    expect((await (await page.request.get(valueUrl)).json()).values[0].correction.decision).toMatchObject({value:'Corrected title 505',evidence:[{anchorId:anchor.anchor_id,occurrenceIds:[occurrence]}]})
    const revision=randomUUID()
    await pool.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
      SELECT $1,$2,max("revisionNumber")+1,'RESEARCHER_EDIT',$3,'records' FROM public."schemaRevision" WHERE "extractionSchemaId"=$2`,
      [revision,fixture.extractionSchemaId,{recordDescription:'One record.',schemaNodes:[{id:'title',name:'title',type:'number'}]}])
    const head=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
    const pending=await page.request.post(`/api/extractions/${id}/durable/selection`,{headers:{Origin:new URL(page.url()).origin},data:{expectedVersion:head.controlVersion,schemaRevisionId:revision,method:{models:null,settings:activeSettings({},'CATALOG')}}})
    expect(pending.status()).toBe(200)
    // A settled view reads inputs changed elsewhere when the researcher comes back to it.
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await openRailView(page,'Results')
    await expect(page.getByText('Changes pending — apply or discard, then resume.',{exact:true})).toBeVisible()
    // A string edit doesn't fit the pending number field: it stays saved and in use, but is not this target's guidance.
    const pendingId=(await (await page.request.get(`/api/extractions/${id}/durable`)).json()).pendingSelection.id
    expect(await guidance(`&selection=${pendingId}`)).toMatchObject({included:true,targetCompatibility:'incompatible'})
    const apply=page.getByRole('button',{name:'Apply changes',exact:true})
    // The failed step, destination labels and template notice coexist with the controls.
    // Focusing a pending edit must scroll the rail, never the document behind it.
    const viewport=page.viewportSize()!
    await apply.click({trial:true})
    await page.setViewportSize({width:viewport.width,height:600})
    await apply.focus()
    await expect(apply).toBeInViewport()
    await expect.poll(()=>apply.evaluate(button=>{
      const rect=button.getBoundingClientRect()
      return window.scrollY===0 && button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))
    })).toBe(true)
    await apply.click()
    await page.setViewportSize(viewport)
    await expect(page.getByText('Changes pending — apply or discard, then resume.',{exact:true})).toHaveCount(0)
    expect(await guidance()).toMatchObject({revision:3,included:true,targetCompatibility:'incompatible'})
    await openRailView(page,'History')
    await expect(page.getByRole('region',{name:'Inputs',exact:true})).toContainText(/Changed inputs \(version 2\).*template changed/)
    await openRailView(page,'Results')
    const stillSaved=(await (await page.request.get(valueUrl)).json()).values[0]
    expect(stillSaved.modelValue).toBe('Saved title 505')
    expect(stillSaved.correction.decision.value).toBe('Corrected title 505')
    await page.getByRole('button',{name:'More result actions'}).click()
    await page.getByRole('menuitem',{name:'Export…'}).click()
    const downloading=page.waitForEvent('download')
    await page.getByRole('button',{name:'CSV file',exact:true}).click()
    // One row per record through the values' own producing field (a string title), not the adopted number schema.
    const rows=(await readFile((await (await downloading).path())!,'utf8')).split('\r\n')
    expect(rows[0]).toBe('title')
    expect(rows).toHaveLength(507)
    expect(rows[506]).toBe('Corrected title 505')
    expect(rows.filter(row=>row.startsWith('Saved title '))).toHaveLength(505)
    // Both input selections stay inspectable in History; the export never reads it.
    expect((await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()).selections).toHaveLength(2)
    await page.screenshot({path:'test-results/durable-pinned-source-guidance.png',fullPage:true})
  } finally {await fixture.close()}
})

for(const status of ['PAUSED','FAILED','STOPPED'] as const) {
  test(`a fully ${status.toLowerCase()} batch opens and exports retained members`,async({page})=> {
    const fixture=await prepareInteractiveDocument(page,{hasKey:false})
    try {
      const nodes=[{id:'title',name:'title',type:'string' as const}]
      const first=await savedExtraction(fixture,nodes,['First saved title'],status)
      const batchId=randomUUID()
      const parsed=decodeParsedDocument((await (await page.request.get(`/api/extractions/${first.id}/durable/source`)).json()).document)
      const secondSource=await savedBatchSource(fixture,parsed,'second.pdf')
      const second=await savedExtraction(secondSource,nodes,['Second saved title'],status,{schemaRevisionId:first.schemaRevisionId})
      await pool.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,'ARTICLE',$4)`,[batchId,fixture.projectContextId,first.schemaRevisionId,{article: REFERENCE_ARTICLE}])
      await pool.query(`UPDATE public.extraction SET "batchExtractionId"=$1 WHERE id=ANY($2::uuid[])`,[batchId,[first.id,second.id]])
      await page.goto(`/projects/${fixture.projectContextId}/extractions/${batchId}`)
      await expect(page.getByText(`2 ${status.toLowerCase()}`,{exact:true})).toBeVisible()
      await expect(page.getByRole('button',{name:'Review in grid',exact:true})).toBeEnabled()
      const members=page.getByRole('list',{name:'Batch Extraction members'})
      await expect(members.getByRole('button')).toHaveCount(2)
      await expect(members.getByRole('button').first()).toBeEnabled()
      await page.getByRole('button',{name:'Export',exact:true}).click()
      const downloading=page.waitForEvent('download')
      await page.getByRole('button',{name:'CSV file',exact:true}).click()
      const rows=(await readFile((await (await downloading).path())!,'utf8')).split('\r\n').map(row=>row.split(','))
      expect(rows[0]).toEqual(['Source Document','Source Document ID','Batch Extraction ID','title'])
      expect(rows).toHaveLength(3)
      expect(rows.slice(1).map(row=>row[3]).sort()).toEqual(['First saved title','Second saved title'])
      expect(rows.slice(1).every(row=>row[2]===batchId)).toBe(true)
      expect(rows.find(row=>row[3]==='Second saved title')!.slice(0,2)).toEqual(['second.pdf',secondSource.sourceDocumentId])
      await members.getByRole('button',{name:/second.pdf/}).click()
      await expect(page).toHaveURL(new RegExp(`documents/${secondSource.sourceDocumentId}.*extractionId=${second.id}`))
      await openRailView(page,'Results')
      await expect(page.getByText('Second saved title',{exact:false})).toBeVisible()
    } finally {await fixture.close()}
  })
}

test('a mixed retained batch counts an empty failed member and exports its fixed cut',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const nodes=[{id:'title',name:'title',type:'string' as const}],batchId=randomUUID()
    const first=await savedExtraction(fixture,nodes,['Paused retained title'])
    const source=decodeParsedDocument((await (await page.request.get(`/api/extractions/${first.id}/durable/source`)).json()).document)
    const emptySource=await savedBatchSource(fixture,source,'empty.pdf'),stoppedSource=await savedBatchSource(fixture,source,'stopped.pdf')
    const empty=await savedExtraction(emptySource,nodes,[],'FAILED',{schemaRevisionId:first.schemaRevisionId,empty:true})
    const stopped=await savedExtraction(stoppedSource,nodes,['Stopped retained title'],'STOPPED',{schemaRevisionId:first.schemaRevisionId})
    await pool.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings") VALUES ($1,$2,$3,'ARTICLE',$4)`,[batchId,fixture.projectContextId,first.schemaRevisionId,{article: REFERENCE_ARTICLE}])
    await pool.query(`UPDATE public.extraction SET "batchExtractionId"=$1 WHERE id=ANY($2::uuid[])`,[batchId,[first.id,empty.id,stopped.id]])
    await page.goto(`/projects/${fixture.projectContextId}/extractions/${batchId}`)
    const summary=page.getByText(/1 paused/)
    await expect(summary).toContainText('1 failed');await expect(summary).toContainText('1 stopped')
    const members=page.getByRole('list',{name:'Batch Extraction members'})
    await expect(members.getByRole('button')).toHaveCount(3)
    await expect(page.getByRole('button',{name:'Review in grid',exact:true})).toBeEnabled()
    await page.getByRole('button',{name:'Export',exact:true}).click()
    const downloading=page.waitForEvent('download')
    await page.getByRole('button',{name:'CSV file',exact:true}).click()
    const rows=(await readFile((await (await downloading).path())!,'utf8')).split('\r\n').map(row=>row.split(','))
    // The empty failed member has no record row; each row names the Source Document its values came from.
    expect(rows[0]).toEqual(['Source Document','Source Document ID','Batch Extraction ID','title'])
    expect(rows.slice(1).map(row=>row[3]).sort()).toEqual(['Paused retained title','Stopped retained title'])
    expect(rows.find(row=>row[3]==='Stopped retained title')!.slice(0,2)).toEqual(['stopped.pdf',stoppedSource.sourceDocumentId])
    expect(rows.slice(1).some(row=>row[0]==='empty.pdf')).toBe(false)
    // The workbook lists every member with its state, the empty failed one included.
    await page.getByRole('button',{name:'Export',exact:true}).click()
    const workbook=page.waitForEvent('download')
    await page.getByRole('button',{name:'Excel workbook',exact:true}).click()
    const files=unzipSync(new Uint8Array(await readFile((await (await workbook).path())!)))
    expect(strFromU8(files['xl/workbook.xml']!)).toMatch(/name="Members"/)
    const strings=strFromU8(files['xl/sharedStrings.xml']!)
    for(const text of ['empty.pdf','Failed','Paused','Stopped'])expect(strings).toContain(`<t>${text}</t>`)
    await members.getByRole('button',{name:/empty.pdf/}).click()
    await expect(page).toHaveURL(new RegExp(`documents/${emptySource.sourceDocumentId}.*extractionId=${empty.id}`))
    await openRailView(page,'Results')
    const rail=page.getByRole('complementary',{name:'Chat, template and results'})
    await expect(rail.getByRole('group',{name:'Results status'}).getByText('Failed',{exact:true})).toBeVisible()
    await expect(rail.getByRole('button',{name:'Review one by one',exact:true})).toBeDisabled()
    expect((await (await page.request.get(`/api/extractions/${empty.id}/durable/values`)).json()).values).toEqual([])
    expect((await (await page.request.get(`/api/extractions/${empty.id}/durable`)).json()).controlVersion).toBe(0)
  } finally {await fixture.close()}
})

test('every native lifecycle shows retained review and running keyboard edits keep processing independent',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const nodes=[{id:'title',name:'title',type:'string' as const}]
    const cases=[['QUEUED','RUN'],['RUNNING','RUN'],['RUNNING','PAUSE'],['PAUSED','PAUSE'],['RUNNING','STOP'],['STOPPED','STOP'],['COMPLETED','RUN'],['FAILED','PAUSE']] as const
    let opened=false
    for(const [acknowledgement,intent] of cases) {
      const status=intent==='STOP'&&acknowledgement==='RUNNING'?'STOPPING':intent==='PAUSE'&&acknowledgement==='RUNNING'?'PAUSING':acknowledgement
      const {id}=await savedExtraction(fixture,nodes,[`Retained ${status}`],acknowledgement,{intent})
      const route=`${fixture.url}?extractionId=${id}`
      if(!opened){await page.goto(route);opened=true}
      else await page.evaluate(route=>{window.history.pushState(null,'',route);window.dispatchEvent(new PopStateEvent('popstate'))},route)
      await openRailView(page,'Results')
      const rail=page.getByRole('complementary',{name:'Chat, template and results'})
      // A running Article reads the document; every other lifecycle is named as it is. Scoped to Results: the chat's step card repeats the status.
      await expect(rail.getByRole('group',{name:'Results status'}).getByText(status==='RUNNING'?'Reading the document':status.charAt(0)+status.slice(1).toLowerCase(),{exact:true})).toBeVisible()
      await expect(rail.getByText(`Retained ${status}`,{exact:false})).toBeVisible()
      await rail.getByRole('button',{name:`To check title Retained ${status}`}).click()
      await expect(rail.getByRole('button',{name:'Edit',exact:true})).toBeEnabled()
      expect((await (await page.request.get(`/api/extractions/${id}/durable`)).json()).controlVersion).toBe(0)
      if(status!=='RUNNING'||intent!=='RUN') {
        await rail.getByRole('button',{name:'Edit',exact:true}).click()
        await rail.getByRole('textbox',{name:'Reviewed value'}).fill(`Corrected ${status}`)
        await rail.getByRole('button',{name:'Save edit',exact:true}).click()
        await expect.poll(async()=>(await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction?.decision.value).toBe(`Corrected ${status}`)
        await page.reload();await openRailView(page,'Results')
        await rail.getByRole('button',{name:'All',exact:true}).click()
        await expect(rail.getByRole('button',{name:new RegExp(`Edited title Corrected ${status}`)})).toBeVisible()
        expect((await (await page.request.get(`/api/extractions/${id}/durable`)).json()).controlVersion).toBe(0)
        continue
      }
      await rail.getByRole('button',{name:'Review one by one',exact:true}).click()
      for(const name of ['More result actions','Run details']) {
        const overlay=rail.getByRole('button',{name});await overlay.click()
        const target=name==='More result actions'?rail.getByRole('menuitem',{name:'Export…'}):overlay
        await target.focus()
        for(const key of ['a','r','e','j','k','z'])await page.keyboard.press(key)
        expect((await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction).toBeNull()
        await expect(rail.getByRole('textbox',{name:'Reviewed value'})).toHaveCount(0)
        await page.keyboard.press('Escape')
        await expect(overlay).toHaveAttribute('aria-expanded','false')
        await expect(rail.getByRole('heading',{name:'Retained RUNNING',exact:true})).toBeFocused()
      }
      await page.keyboard.press('z')
      expect((await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction).toBeNull()
      await page.keyboard.press('e')
      await rail.getByRole('textbox',{name:'Reviewed value'}).press('Escape')
      await expect(rail.getByRole('heading',{name:'Retained RUNNING',exact:true})).toBeFocused()
      await page.keyboard.press('e')
      await rail.getByRole('button',{name:/^Save.*next$/i}).focus()
      await page.keyboard.press('Escape')
      await expect(rail.getByRole('heading',{name:'Retained RUNNING',exact:true})).toBeFocused()
      await page.keyboard.press('e')
      await rail.getByRole('textbox',{name:'Reviewed value'}).fill('Running corrected title')
      await rail.getByRole('button',{name:/^Save.*next$/i}).click()
      await expect.poll(async()=> (await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction?.decision.value).toBe('Running corrected title')
      await openRailView(page,'Template')
      await page.keyboard.press('a');await page.keyboard.press('r')
      const head=await (await page.request.get(`/api/extractions/${id}/durable`)).json()
      expect(head.status).toBe('RUNNING');expect(head.controlVersion).toBe(0)
      const decision=(await (await page.request.get(`/api/extractions/${id}/durable/values/title`)).json()).values[0].correction
      expect(decision.revision).toBe(1);expect(decision.decision.action).toBe('EDITED')
    }
  } finally {await fixture.close()}
})

test('a delayed correction acknowledgement keeps menu Escape usable without duplicate decisions or finalization',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const release=Promise.withResolvers<void>()
  let writes=0
  try {
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Saved title'])
    await fixture.open();await openRailView(page,'Results')
    const url=`/api/extractions/${id}/durable/values/title`
    await page.route(`**${url}`,async route=>{
      if(route.request().method()!=='POST'){await route.continue();return}
      writes++
      const response=await route.fetch()
      await release.promise
      await route.fulfill({response})
    })
    await page.getByRole('button',{name:'Review one by one',exact:true}).click()
    await page.keyboard.press('a')
    await expect(page.getByText('Saving your decision…')).toBeVisible()
    await page.keyboard.press('r')
    const menu=page.getByRole('button',{name:'More result actions'});await menu.click()
    await page.getByRole('menuitem',{name:'Export…'}).focus()
    await page.keyboard.press('a');await page.keyboard.press('Escape')
    await expect(menu).toHaveAttribute('aria-expanded','false')
    await expect(page.getByRole('heading',{name:'Saved title',exact:true})).toBeFocused()
    expect(writes).toBe(1)
    release.resolve()
    await expect(page.getByText('Saving your decision…')).toHaveCount(0)
    const decision=(await (await page.request.get(url)).json()).values[0].correction
    expect(decision.revision).toBe(1);expect(decision.decision.action).toBe('APPROVED')
    expect((await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()).finalizations).toEqual([])
    expect((await (await page.request.get(`/api/extractions/${id}/durable`)).json()).controlVersion).toBe(0)
  } finally {release.resolve();await fixture.close()}
})

test('shared correction Evidence reveals linked Results fields from Markdown UTF-8 spans and stable value links',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const source=await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/source`)
    expect(source.status()).toBe(200)
    const parsed=decodeParsedDocument(await source.json()),prefix='# Unit 7\n\nCafé wall: ',passage='NE–SW',markdown=`${prefix}${passage} aligned.\n`
    const anchor=parsed.evidence_index.anchors.find(anchor=>anchor.kind==='text'&&anchor.producer_observations.length)
    if(!anchor||anchor.kind!=='text')throw new Error('The Markdown fixture requires text Evidence.')
    anchor.markdown_span={start:Buffer.byteLength(prefix),end:Buffer.byteLength(prefix+passage)}
    const block=parsed.content_stream.find(block=>block.block_id===anchor.block_id)!
    block.markdown_span=anchor.markdown_span
    if('text' in block)block.text=passage
    decodeParsedDocument(parsed)
    const pdf=await page.request.get(`/api/project-contexts/${fixture.projectContextId}/source-representations/${fixture.sourceRepresentationRevisionId}/pdf`)
    const descriptor=await fixturePackageStore().save(packCanonicalPackage({pdf:await pdf.body(),document:parsed,markdown}))
    await pool.query('UPDATE public."sourceRepresentationRevision" SET "artifactReference"=$2,"artifactSha256"=$3 WHERE id=$1',
      [fixture.sourceRepresentationRevisionId,descriptor.artifactReference,descriptor.artifactSha256])
    const nodes=[{id:'title',name:'title',type:'string' as const},{id:'site',name:'site',type:'string' as const}]
    const {id}=await savedExtraction(fixture,nodes,['Extracted title','Extracted place'])
    await fixture.open();await openRailView(page,'Results')
    for(const name of ['title','site']) {
      await page.getByRole('button',{name:new RegExp(`To check ${name} `)}).click()
      await page.getByRole('button',{name:'Edit',exact:true}).click()
      await page.getByText('Link Evidence (optional)').click()
      await page.getByRole('combobox',{name:'Link correction Evidence from this source'}).selectOption(JSON.stringify([anchor.anchor_id,anchor.producer_observations[0].occurrence_id]))
      await page.getByRole('textbox',{name:'Reviewed value'}).fill(`Corrected ${name}`)
      await page.getByRole('button',{name:'Save edit',exact:true}).click()
      await expect.poll(async()=>(await (await page.request.get(`/api/extractions/${id}/durable/values/${name}`)).json()).values[0].correction?.decision.value).toBe(`Corrected ${name}`)
    }
    await page.getByRole('dialog',{name:'All values checked'}).getByRole('button',{name:'Not yet',exact:true}).click()
    await page.getByRole('group',{name:'Document view'}).getByRole('button',{name:'Markdown',exact:true}).click()
    const view=page.getByLabel('Parsed Markdown'),mark=view.getByRole('button')
    await expect(mark).toHaveCount(1)
    await expect(mark).toHaveText(passage)
    await expect(mark).toHaveAccessibleName(/title: Corrected title.*site: Corrected site/)
    await mark.click()
    await expect(page.getByRole('dialog',{name:'Values in this passage'})).toHaveCount(0)
    await expect(page.locator('[data-evidence-linked="true"]')).toHaveCount(2)
    await expect(page.getByRole('region',{name:'Review title',exact:true})).toContainText('Corrected title')
    await page.getByRole('button',{name:/^Edited site Corrected site/}).click()
    await expect(page.getByRole('region',{name:'Review site',exact:true})).toContainText('Corrected site')
    await expect(mark).toHaveAttribute('aria-current','true')
    await page.goto(`${fixture.url}?extractionId=${id}&value=site`)
    await openRailView(page,'Results')
    await expect(page.getByRole('region',{name:'Review site',exact:true})).toContainText('Corrected site')
    await page.getByRole('group',{name:'Document view'}).getByRole('button',{name:'Markdown',exact:true}).click()
    await expect(page.getByLabel('Parsed Markdown').getByRole('button')).toHaveText(passage)
  } finally {await fixture.close()}
})

test('retained Catalog review fits actual 344px and 264px rails and a narrow viewport',async({page},testInfo)=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    await savedExtraction(fixture,[{id:'title',name:'title',type:'string'},{id:'flag',name:'flag',type:'boolean'}],[],
      'FAILED',{records:[['A retained record with a deliberately long source title',false],['Another retained record',true]]})
    await page.setViewportSize({width:1280,height:720})
    await fixture.open();await openRailView(page,'Results')
    const rail=page.getByRole('complementary',{name:'Chat, template and results'})
    const panel=page.getByRole('region',{name:'Results',exact:true})
    const assertGeometry=async()=>{
      expect(await panel.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true)
      const bounds=(await rail.boundingBox())!
      for(const name of ['Run details','More result actions']) {
        const button=rail.getByRole('button',{name,exact:true});await expect(button).toBeVisible()
        const box=(await button.boundingBox())!
        expect(box.x).toBeGreaterThanOrEqual(bounds.x)
        expect(box.x+box.width).toBeLessThanOrEqual(bounds.x+bounds.width+1)
      }
    }
    for(const width of [344,264]) {
      const current=(await rail.boundingBox())!.width
      const handle=(await page.locator('[title="Drag to resize"]:not([role="separator"])').boundingBox())!
      const x=handle.x+handle.width/2,y=handle.y+handle.height/2
      await page.mouse.move(x,y);await page.mouse.down()
      await page.mouse.move(x+current-width,y,{steps:4});await page.mouse.up()
      await expect.poll(async()=>(await rail.boundingBox())!.width).toBe(width)
      if(width===344) {
        await expect(panel.getByRole('group',{name:'Show values'})).toBeVisible()
        await expect(panel.getByRole('combobox',{name:'Show'})).toBeHidden()
      } else {
        await expect(panel.getByRole('group',{name:'Show values'})).toBeHidden()
        await expect(panel.getByRole('combobox',{name:'Show'})).toBeVisible()
      }
      await assertGeometry()
      await page.screenshot({path:testInfo.outputPath(`durable-rail-${width}.png`)})
    }
    await rail.getByRole('button',{name:/To check title A retained record/}).click()
    await rail.getByRole('button',{name:'Review one by one',exact:true}).click()
    await page.keyboard.press('e')
    await expect(rail.getByRole('textbox',{name:'Reviewed value'})).toBeVisible()
    await assertGeometry()
    await page.screenshot({path:testInfo.outputPath('durable-rail-edit-264.png')})
    await page.setViewportSize({width:375,height:812})
    // Read once the layout has settled after the viewport change: an immediate read is flaky on a loaded CI host.
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true)
    await assertGeometry()
    await page.screenshot({path:testInfo.outputPath('durable-rail-mobile.png')})
  } finally {await fixture.close()}
})

test('concurrent whole-value drafts show a conflict and Undo restores the previous saved correction',async({page})=>{
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const nodes=[{id:'title',name:'title',type:'string' as const},{id:'work',name:'work',type:'object' as const,children:[{id:'a',name:'a',type:'integer' as const},{id:'b',name:'b',type:'integer' as const}]}]
  let second:Page|undefined
  try {
    const {id}=await savedExtraction(fixture,nodes,['Fixture title',{a:1,b:2}])
    await fixture.open();await openRailView(page,'Results')
    second=await page.context().newPage();await second.goto(page.url());await openRailView(second,'Results')
    for(const view of [page,second]) {
      await view.getByRole('button',{name:/^To check work (?!›)/}).click()
      await view.getByRole('button',{name:'Edit',exact:true}).click()
    }
    const read=async()=>(await (await page.request.get(`/api/extractions/${id}/durable/values/work`)).json()).values[0].correction
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('{"a":10,"b":2}')
    await page.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(async()=>(await read())?.revision).toBe(1)
    await second.getByRole('textbox',{name:'Reviewed value'}).fill('{"a":1,"b":20}')
    await second.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect(second.getByRole('alert')).toContainText('newer correction')
    await expect(second.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('{"a":1,"b":20}')
    await second.getByRole('button',{name:'Reload saved decision · keep my draft'}).click()
    await expect(second.getByRole('region',{name:'Compare saved value and draft'})).toContainText('{"a":10,"b":2}')
    await expect(second.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('{"a":1,"b":20}')
    await second.getByRole('textbox',{name:'Reviewed value'}).fill('{"a":10,"b":20}')
    await second.getByRole('button',{name:'Save edit',exact:true}).click()
    await expect.poll(async()=>(await read())?.decision.value).toEqual({a:10,b:20})
    await second.getByRole('button',{name:'All',exact:true}).click()
    await second.getByRole('button',{name:/Edited work/}).click()
    await second.getByRole('button',{name:'Undo',exact:true}).click()
    await expect.poll(async()=>(await read())?.decision.value).toEqual({a:10,b:2})
    expect((await read()).revision).toBe(3)
    const history=await (await page.request.get(`/api/extractions/${id}/durable/history`)).json()
    expect(history.corrections.map((correction:{revision:number})=>correction.revision)).toEqual([1,2,3])
    await openRailView(second,'History')
    await second.getByText(/^Intermediate results \(\d+\)$/).click()
    await expect(second.getByRole('button',{name:'Open results 1',exact:true})).toBeVisible()
    // The newest correction's own saved cut, opened through the link Studio gives a saved correction.
    const undone=history.corrections.at(-1)
    expect(undone).toMatchObject({extractionId:id,valueId:'work',snapshotVersion:1,feedbackVersion:3})
    await page.goto(savedCorrectionHref(fixture.projectContextId,fixture.sourceDocumentId,undone));await openRailView(page,'Results')
    const restored=page.getByRole('region',{name:'Review work',exact:true})
    await expect(restored.getByRole('term').filter({visible:true})).toHaveText(['a','b'])
    await expect(restored.getByRole('button',{name:'work › a: 10',exact:true})).toHaveText('10')
    await expect(restored.getByRole('button',{name:'work › b: 2',exact:true})).toHaveText('2')
    await expect(page.getByText(/Your open review stays/)).toHaveCount(0)
    await expect(page).toHaveURL(/snapshotVersion=1&feedbackVersion=3/)
  } finally {await second?.close();await fixture.close()}
})

/** Another producer publication in this runner's owned disposable database. */
async function appendSavedTitle(extractionId:string,title:string) {
  await withPoolClientTransaction(async(_tx,client)=> {
    const head=(await client.query<{snapshotVersion:number;selectionId:string}>('SELECT * FROM extraction_runtime.head WHERE id=$1 FOR UPDATE',[extractionId])).rows[0]
    const previous=(await client.query<{values:DurableValue[];coverage:unknown}>('SELECT values,coverage FROM extraction_runtime.snapshot WHERE "extractionId"=$1 AND version=$2',[extractionId,head.snapshotVersion])).rows[0]
    const values=previous.values.map(value=>({...value,modelValue:title})),serialized=JSON.stringify(values)
    await client.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(),extractionId,head.snapshotVersion+1,head.selectionId,createHash('sha256').update(serialized).digest('hex'),serialized,previous.coverage])
    await client.query('UPDATE extraction_runtime.head SET "snapshotVersion"="snapshotVersion"+1 WHERE id=$1',[extractionId])
  })
}

test('history beyond page one keeps earlier runs editable and Open latest stays on their template', async ({ page }) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  try {
    const nodes = [{ id: 'title', name: 'title', type: 'string' as const }]
    const first = await savedExtraction(fixture, nodes, ['First reading'], 'COMPLETED')
    const second = await savedExtraction(fixture, nodes, ['Second reading'], 'COMPLETED', { schemaRevisionId: first.schemaRevisionId })
    const otherSchema = randomUUID()
    await pool.query('INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES ($1,$2,$3)',
      [otherSchema, fixture.projectContextId, 'Other template'])
    const other = await savedExtraction({ ...fixture, extractionSchemaId: otherSchema }, nodes, ['Other reading'], 'COMPLETED')
    for (const [index, run] of [first, second, other].entries()) {
      await pool.query('UPDATE public.extraction SET "createdAt"=$2 WHERE id=$1', [run.id, new Date(Date.UTC(2026, 0, index + 1))])
    }

    // The first A is on the second History page. The newest run belongs to B.
    for (let i = 0; i < 98; i++) {
      await savedExtraction({ ...fixture, extractionSchemaId: otherSchema }, nodes, ['Later B'], 'COMPLETED', { schemaRevisionId: other.schemaRevisionId })
    }
    await fixture.open()
    await openRailView(page, 'History')
    const rows = page.getByRole('list', { name: 'Extractions of this document' }).getByRole('listitem')
    await expect(rows).toHaveCount(100)
    await expect(rows.first()).toContainText('Other template rev 1')
    await page.getByRole('button', { name: 'Older extractions' }).click()
    await expect(rows).toHaveCount(1)
    await rows.getByRole('button', { name: /^Open Extraction of / }).click()
    await expect(page).toHaveURL(new RegExp(`extractionId=${first.id}`))
    await page.getByRole('button', { name: /To check title First reading/ }).click()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await page.getByRole('textbox', { name: 'Reviewed value' }).fill('Corrected first reading')
    await page.getByRole('button', { name: 'Save edit', exact: true }).click()
    const value = async (id: string) => {
      const response = await page.request.get(`/api/extractions/${id}/durable/values`)
      expect(response.ok()).toBe(true)
      return (await response.json()).values[0]
    }
    await expect.poll(async () => (await value(first.id)).correction?.decision.value).toBe('Corrected first reading')
    expect(await value(second.id)).toMatchObject({ modelValue: 'Second reading', correction: null })
    expect(await value(other.id)).toMatchObject({ modelValue: 'Other reading', correction: null })

    await page.reload()
    await openRailView(page, 'Results')
    await page.getByRole('button', { name: 'All', exact: true }).click()
    await expect(page.getByRole('button', { name: /Edited title Corrected first reading/ })).toBeVisible()
    await page.getByRole('button', { name: 'Open latest', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`extractionId=${second.id}`))
    await openRailView(page, 'Results')
    await expect(page.getByText('Second reading', { exact: true })).toBeVisible()
  } finally {
    await fixture.close()
  }
})

for(const source of ['same source','new source revision'] as const) {
  test(`a finalized review opens on its pair after later work on the ${source}, and Open latest returns`,async({page})=> {
    const fixture=await prepareInteractiveDocument(page,{hasKey:false})
    try {
      const nodes=[{id:'title',name:'title',type:'string' as const}]
      const reviewed=await savedExtraction(fixture,nodes,['Finalized title'])
      const root=`/api/extractions/${reviewed.id}/durable`,headers={Origin:E2E_ORIGIN}
      const correction=await page.request.post(`${root}/values/title`,{headers,data:{expectedRevision:0,snapshotVersion:1,action:'APPROVED'}})
      expect(correction.ok(),await correction.text()).toBe(true)
      const finalized=await page.request.post(`${root}/finalize`,{headers,data:{snapshotVersion:1,feedbackVersion:1}})
      expect(finalized.ok(),await finalized.text()).toBe(true)
      await appendSavedTitle(reviewed.id,'Later unfinalized title')
      let currentFixture=fixture
      if(source==='new source revision') {
        const nextRevision=randomUUID()
        await pool.query(`INSERT INTO public."sourceRepresentationRevision" (id,"sourceDocumentId","revisionNumber","artifactReference","artifactSha256","contractVersion","preprocessId","parserName","parserVersion")
          SELECT $1,"sourceDocumentId",2,"artifactReference","artifactSha256","contractVersion",$2,'fixture','2'
          FROM public."sourceRepresentationRevision" WHERE id=$3`,[nextRevision,`kei-exp:e2e-${nextRevision}:g1`,fixture.sourceRepresentationRevisionId])
        currentFixture={...fixture,sourceRepresentationRevisionId:nextRevision}
      }
      const current=await savedExtraction(currentFixture,nodes,['Current attempt title'],'PAUSED',{schemaRevisionId:reviewed.schemaRevisionId})
      await fixture.open();await openRailView(page,'Results')
      await expect(page.getByText('Current attempt title',{exact:true})).toBeVisible()
      if(source==='same source') {
        // The document History lists both, the latest first, and opens the review by its address.
        await openRailView(page,'History')
        const listed=page.getByRole('list',{name:'Extractions of this document'}).getByRole('listitem')
        await expect(listed).toHaveCount(2)
        await expect(listed.first()).toContainText('Latest')
        await expect(listed.first()).toHaveAttribute('aria-current','true')
        await listed.nth(1).getByRole('button',{name:/^Open the review finalized /}).click()
        await expect(page).toHaveURL(new RegExp(`extractionId=${reviewed.id}&snapshotVersion=1&feedbackVersion=1`))
        await openRailView(page,'Results')
      } else {
        await page.getByRole('button',{name:'More result actions',exact:true}).click()
        await page.getByRole('menuitem',{name:'Open latest reviewed',exact:true}).click()
        await expect(page).toHaveURL(new RegExp(`extractionId=${reviewed.id}&snapshotVersion=1&feedbackVersion=1`))
        await openRailView(page,'Results')
      }
      await expect(page.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
      await expect(page.getByRole('button',{name:'Show the latest results',exact:true})).toBeVisible()
      await page.getByRole('button',{name:'All',exact:true}).click()
      await expect(page.getByText('Finalized title',{exact:true})).toBeVisible()
      await expect(page.getByText('Later unfinalized title',{exact:true})).toHaveCount(0)
      expect((await (await page.request.get(`${root}/values`)).json()).snapshotVersion).toBe(2)
      expect((await (await page.request.get(`/api/extractions/${current.id}/durable/values`)).json()).values[0].modelValue).toBe('Current attempt title')
      await expect(page.getByText(/· not the latest$/).filter({visible:true})).toBeVisible()
      await page.reload();await openRailView(page,'Results')
      await expect(page.getByText(/Showing saved results 1 · reviewed/)).toBeVisible()
      await page.getByRole('button',{name:'Open latest',exact:true}).click()
      await expect(page).toHaveURL(new RegExp(`extractionId=${current.id}`))
      await openRailView(page,'Results')
      await expect(page.getByText('Current attempt title',{exact:true})).toBeVisible()
      await expect(page.getByText(/not the latest/)).toHaveCount(0)
    } finally {await fixture.close()}
  })
}

test('an open value\'s History lists its latest reading in each Extraction, opens one, and returns to the whole document',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const nodes=[{id:'title',name:'title',type:'string' as const}]
    const earlier=await savedExtraction(fixture,nodes,['Earlier titel'])
    const correction=await page.request.post(`/api/extractions/${earlier.id}/durable/values/title`,{headers:{Origin:E2E_ORIGIN},
      data:{expectedRevision:0,snapshotVersion:1,action:'EDITED',value:'Earlier title'}})
    expect(correction.ok(),await correction.text()).toBe(true)
    await savedExtraction(fixture,nodes,['Current title'],'PAUSED',{schemaRevisionId:earlier.schemaRevisionId})
    await fixture.open();await openRailView(page,'Results')
    await page.getByRole('button',{name:/To check title Current title/}).click()
    await page.getByRole('button',{name:'More result actions',exact:true}).click()
    await page.getByRole('menuitem',{name:'History of this value',exact:true}).click()
    const readings=page.getByRole('list',{name:'Readings of title'}).getByRole('listitem')
    await expect(readings).toHaveCount(2)
    await expect(readings.first()).toContainText('Current title')
    await expect(readings.first()).toHaveAttribute('aria-current','true')
    await expect(readings.nth(1)).toContainText(/Earlier title.*Extracted: Earlier titel.*Edited/)
    await readings.nth(1).getByRole('button',{name:/^Open Extraction of /}).click()
    await expect(page).toHaveURL(new RegExp(`extractionId=${earlier.id}`))
    // Opening a reading switches to Results. History still follows this value when reopened.
    await expect(page.getByRole('button',{name:/^Edited title Earlier title/})).toBeVisible()
    await openRailView(page,'History')
    await expect(readings.nth(1)).toHaveAttribute('aria-current','true')
    await page.getByRole('button',{name:'Whole document',exact:true}).click()
    await expect(page.getByRole('list',{name:'Extractions of this document'}).getByRole('listitem')).toHaveCount(2)
  } finally {await fixture.close()}
})

test('a late post-save page response keeps the newer field and its unsaved browser draft',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  const held=Promise.withResolvers<void>(),requested=Promise.withResolvers<void>()
  try {
    const nodes=[{id:'title',name:'title',type:'string' as const},{id:'second',name:'second',type:'string' as const},{id:'third',name:'third',type:'string' as const}]
    const {id}=await savedExtraction(fixture,nodes,['Original title','Second value','Third value'])
    await fixture.open();await openRailView(page,'Results')
    await page.getByRole('button',{name:/To check title Original title/}).click()
    await page.getByRole('button',{name:'Edit',exact:true}).click()
    await page.getByRole('textbox',{name:'Reviewed value'}).fill('Saved title')
    await page.route(`**/api/extractions/${id}/durable/values?*`,async route=> {
      const response=await route.fetch();requested.resolve();await held.promise;await route.fulfill({response})
    })
    await page.getByRole('button',{name:'Save edit',exact:true}).click();await requested.promise
    await page.getByRole('button',{name:/To check third Third value/}).click()
    const review=page.getByRole('region',{name:'Review third',exact:true})
    await review.getByRole('button',{name:'Edit',exact:true}).click()
    await review.getByRole('textbox',{name:'Reviewed value'}).fill('Keep this unsaved draft')
    held.resolve()
    await expect(page.getByRole('img',{name:/^0 approved, 1 edited, 0 rejected/})).toBeVisible()
    await expect(review.getByRole('textbox',{name:'Reviewed value'})).toHaveValue('Keep this unsaved draft')
    const saved=(await (await page.request.get(`/api/extractions/${id}/durable/values`)).json()).values
    expect(saved.find((value:{id:string})=>value.id==='title').correction.decision.value).toBe('Saved title')
    expect(saved.find((value:{id:string})=>value.id==='third').correction).toBeNull()
  } finally {held.resolve();await fixture.close()}
})

test('feedback-only lag names the older pair before browser finalization',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],['Original title'])
    const root=`/api/extractions/${id}/durable`,headers={Origin:E2E_ORIGIN}
    expect((await page.request.post(`${root}/values/title`,{headers,data:{expectedRevision:0,snapshotVersion:1,action:'APPROVED'}})).ok()).toBe(true)
    await page.goto(`${fixture.url}?extractionId=${id}&snapshotVersion=1&feedbackVersion=1`)
    await openRailView(page,'Results')
    await expect(page.getByRole('button',{name:/Approved title Original title/})).toBeVisible()
    expect((await page.request.post(`${root}/values/title`,{headers,data:{expectedRevision:1,snapshotVersion:1,action:'EDITED',value:'Newer decision'}})).ok()).toBe(true)
    // The linked cut stays put while newer decisions are saved elsewhere, which the view reads once the researcher comes
    // back to it; saving the review names the cut shown.
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await expect(page.getByText(/Showing saved results 1/)).toBeVisible()
    await page.getByRole('button',{name:'Mark as reviewed',exact:true}).click()
    await expect(page.getByText('Marked as reviewed.',{exact:true})).toBeVisible()
    const older=(await (await page.request.get(`${root}/values?snapshotVersion=1&feedbackVersion=1`)).json())
    expect(older.finalization).toMatchObject({snapshotVersion:1,feedbackVersion:1})
    const live=(await (await page.request.get(`${root}/values`)).json())
    expect(live.feedbackVersion).toBe(2)
    expect(live.values[0].correction.decision.value).toBe('Newer decision')
  } finally {await fixture.close()}
})

test('Value Disagreements require explicit choices, survive reload, and export their undecided alternatives',async({page})=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const alternatives=['Article title','Cited title'].map(value=>({value,segments:['p3_s0']}))
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'}],[null],'COMPLETED',{disagreement:{title:[{path:[],alternatives}]}})
    await fixture.open();await openRailView(page,'Results')
    await page.getByRole('button',{name:/To check title Article title or Cited title/}).click()
    await expect(page.getByText('Different readings',{exact:true})).toBeVisible()
    await expect(page.getByText('read in p. 3 · not checked')).toHaveCount(2)
    await expect(page.getByRole('button',{name:'Approve',exact:true})).toHaveCount(0)
    const headers={Origin:new URL(page.url()).origin},root=`/api/extractions/${id}/durable`
    expect((await page.request.post(`${root}/finalize`,{headers,data:{snapshotVersion:1,feedbackVersion:0}})).status()).toBe(422)
    expect((await page.request.post(`${root}/values/title`,{headers,data:{snapshotVersion:1,expectedRevision:0,action:'APPROVED'}})).status()).toBe(422)
    await page.getByRole('button',{name:'More result actions'}).click();await page.getByRole('menuitem',{name:'Export…'}).click()
    const download=page.waitForEvent('download');await page.getByRole('button',{name:'CSV file',exact:true}).click()
    const csv=await readFile((await (await download).path())!,'utf8')
    expect(csv).toContain('title,title (review),title (alternatives)\r\n,Readings differ,')
    expect(csv).toContain('Article title');expect(csv).toContain('Cited title')
    await page.getByRole('button',{name:'Review one by one'}).click()
    await page.getByRole('heading',{name:'Article title or Cited title'}).press('a')
    expect((await (await page.request.get(`${root}/values`)).json()).reviewCounts.toCheck).toBe(1)
    const allChecked=page.getByRole('dialog',{name:'All values checked'})
    await page.getByRole('button',{name:'Use Article title'}).click()
    await expect.poll(async()=> (await (await page.request.get(`${root}/values`)).json()).reviewCounts.toCheck).toBe(0)
    await allChecked.getByRole('button',{name:'Not yet',exact:true}).click()
    await page.reload();await openRailView(page,'Results');await page.getByRole('button',{name:'All',exact:true}).click()
    await page.getByRole('button',{name:/Approved title Article title/}).click()
    // A decided value changes through Undo, which returns it to To check with every decision offered again.
    await expect(page.getByRole('button',{name:'Use Cited title'})).toHaveCount(0)
    const decision=async()=>(await (await page.request.get(`${root}/values`)).json()).values[0].correction?.decision
    await page.getByRole('button',{name:'Undo',exact:true}).click()
    await expect.poll(async()=>(await decision())?.action).toBe('PENDING')
    await page.getByRole('button',{name:/To check title Article title or Cited title/}).click()
    await page.getByRole('button',{name:'Use Cited title'}).click()
    await expect.poll(async()=>(await decision())?.value).toBe('Cited title')
    await allChecked.getByRole('button',{name:'Not yet',exact:true}).click()
    await page.getByRole('button',{name:/Approved title Cited title/}).click()
    await page.getByRole('button',{name:'Undo',exact:true}).click()
    await expect.poll(async()=>(await decision())?.action).toBe('PENDING')
    await page.getByRole('button',{name:/To check title Article title or Cited title/}).click()
    await expect(page.getByRole('button',{name:'Edit',exact:true})).toBeVisible()
    await page.getByRole('button',{name:'Reject',exact:true}).click()
    await expect.poll(async()=>(await decision())?.action).toBe('REJECTED')
    await allChecked.getByRole('button',{name:'Yes',exact:true}).click()
    await expect(page.getByText('Marked as reviewed.',{exact:true})).toBeVisible()
  } finally {await fixture.close()}
})

test('run diagnostics of the saved completion snapshot are served and survive reload',async({page},testInfo)=> {
  const fixture=await prepareInteractiveDocument(page,{hasKey:false})
  try {
    const issue=(code:string,field:string,detail:object)=>({code,detail:JSON.stringify({path:[field],...detail}),record:0,path:['records',0,field]})
    const coverage={sourceGeneration:'g1',finalizedAttempt:{attemptId:randomUUID(),generation:1,selectionId:randomUUID(),complete:true},diagnostics:{issues:[
      issue('uncertain_items','fees',{items:[{index:1,of:'',label:'UNSURE'}]}),
      issue('dropped_items','fees',{dropped:[10],of:['Smith 2001']}),
      issue('resolved_value','title',{chosen:'Own title',alternatives:['Own title','Cited title']}),
      issue('resolution_not_applied','charges',{reason:'invalid_list_reply'})]}}
    const {id}=await savedExtraction(fixture,[{id:'title',name:'title',type:'string'},{id:'fees',name:'fees',type:'array',itemType:'number'},
      {id:'charges',name:'charges',type:'array',itemType:'number'}],['Own title',[10,10],[20,20]],'QUEUED')
    // Publish the completion through the real routine; the review API serves this new head, carrying its values.
    const head=(await pool.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
    const claim=(await pool.query('SELECT extraction_runtime.claim($1,$2,$3) AS v',[id,head.attemptId,randomUUID()])).rows[0].v
    coverage.finalizedAttempt={attemptId:head.attemptId,generation:head.generation,selectionId:head.selectionId,complete:true}
    const identity=randomUUID()
    const publish=()=>pool.query('SELECT extraction_runtime.publish_snapshot($1,$2,$3,$4,$5,$6,$7) AS v',
      [id,head.attemptId,claim.epoch,identity,head.selectionId,'[]',coverage]).then(result=>result.rows[0].v)
    const completion=await publish()
    expect(await publish()).toEqual(completion)
    await pool.query('SELECT extraction_runtime.acknowledge($1,$2,$3,true,NULL)',[id,head.attemptId,claim.epoch])
    const served=(await (await page.request.get(`/api/extractions/${id}/durable/values`)).json())
    expect(served.coverage.diagnostics).toEqual(coverage.diagnostics)
    expect(served.snapshotVersion).toBe(completion.version)
    expect(served.values.find((value:{fieldId:string})=>value.fieldId==='charges').modelValue).toEqual([20,20])
    await fixture.open();await openRailView(page,'Results')
    await expect(page.getByRole('button',{name:/^To check fees (?!›)/})).toBeVisible()
    await page.screenshot({path:testInfo.outputPath('before-reload.png')})
    await page.reload();await openRailView(page,'Results')
    await expect(page.getByRole('button',{name:/^To check fees (?!›)/})).toBeVisible()
    const reloaded=(await (await page.request.get(`/api/extractions/${id}/durable/values`)).json())
    expect(reloaded).toEqual(served)
    await page.screenshot({path:testInfo.outputPath('after-reload.png')})
  } finally {await fixture.close()}
})

test('ordinary cell saves have bounded browser traffic at 100 and 5000 rows', async ({ page }, testInfo) => {
  const fixture = await prepareInteractiveDocument(page, { hasKey: false })
  const results: { rows: number; requestBytes: number; responseBytes: number; fullReads: string[] }[] = []
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    for (const size of [100, 5000]) {
      const rows = Array.from({ length: size }, (_, index) => ({ reading: index + 10 }))
      const { id } = await savedExtraction(fixture, [{
        id: 'samples', name: 'samples', type: 'array', children: [{ id: 'reading', name: 'reading', type: 'integer' }],
      }], [rows], 'COMPLETED')
      const values = '/api/extractions/' + id + '/durable/values'
      const cellUrl = values + '/samples/cells'
      // Leave only the first cell to review, so a response containing prior decisions grows with the fixture.
      const seeded = await page.request.post(cellUrl, {
        headers: { Origin: E2E_ORIGIN },
        data: { snapshotVersion: 1, expectedRevision: 0, approved: true,
          paths: rows.slice(1).map((_, index) => ['records', 0, 'samples', index + 1, 'reading']) },
      })
      expect(seeded.ok(), await seeded.text()).toBe(true)
      await page.goto(fixture.url + '?extractionId=' + id)
      await openRailView(page, 'Results')
      await page.getByRole('region', { name: 'Check first' }).getByRole('button', { name: /samples › #1 › reading/ }).click()
      const decision = page.getByRole('group', { name: 'Decision for samples › #1 › reading', exact: true })
      await decision.getByRole('button', { name: 'Edit', exact: true }).click()
      await decision.getByRole('spinbutton', { name: 'Reviewed value' }).fill('99')

      const fullReads: string[] = []
      const record = (request: import('@playwright/test').Request) => {
        if (request.method() === 'GET' && new URL(request.url()).pathname.startsWith(values)) fullReads.push(request.url())
      }
      page.on('request', record)
      const [saved] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === cellUrl && response.request().method() === 'POST'),
        decision.getByRole('button', { name: 'Save', exact: true }).click(),
      ])
      expect(saved.ok()).toBe(true)
      await expect(page.getByRole('button', { name: 'Mark as reviewed', exact: true })).toBeEnabled()
      await page.waitForLoadState('networkidle')
      page.off('request', record)
      results.push({ rows: size, requestBytes: saved.request().postDataBuffer()!.length,
        responseBytes: (await saved.body()).length, fullReads })
    }
    console.info('Single-cell browser traffic:', JSON.stringify(results))
    await testInfo.attach('single-cell-traffic', { body: JSON.stringify(results), contentType: 'application/json' })
    expect(results.map(result => result.fullReads)).toEqual([[], []])
    expect(results[0]!.requestBytes).toBe(results[1]!.requestBytes)
    expect(Math.abs(results[0]!.responseBytes - results[1]!.responseBytes)).toBeLessThan(32)
    expect(errors).toEqual([])
  } finally { await fixture.close() }
})

for (const concurrent of ['same cell', 'adjacent cell', 'other value'] as const) {
  test(`concurrent browser decisions preserve both saves (${concurrent})`, async ({ page }) => {
    const fixture = await prepareInteractiveDocument(page, { hasKey: false })
    const other = await page.context().newPage()
    try {
      const rows = [{ reading: 10 }, { reading: 20 }]
      const { id } = await savedExtraction(fixture, [
        { id: 'samples', name: 'samples', type: 'array', children: [{ id: 'reading', name: 'reading', type: 'integer' }] },
        { id: 'note', name: 'note', type: 'string' },
      ], [rows, 'A note'], 'COMPLETED')
      const url = fixture.url + '?extractionId=' + id
      const root = '/api/extractions/' + id + '/durable/values'
      const firstPath = ['records', 0, 'samples', 0, 'reading']
      const secondPath = ['records', 0, 'samples', 1, 'reading']
      const decision = page.getByRole('group', { name: 'Decision for samples › #1 › reading', exact: true })
      await Promise.all([page.goto(url), other.goto(url)])
      await Promise.all([openRailView(page, 'Results'), openRailView(other, 'Results')])
      await page.getByRole('region', { name: 'Check first' }).getByRole('button', { name: /samples › #1 › reading/ }).click()
      await decision.getByRole('button', { name: 'Edit', exact: true }).click()
      const editor = decision.getByRole('spinbutton', { name: 'Reviewed value' })
      await editor.fill('99')

      // Hold this tab's request after the user saves, so the other tab commits first.
      const sent = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      await page.route('**' + root + '/samples/cells', async route => {
        sent.resolve()
        await release.promise
        await route.continue()
      }, { times: 1 })
      const saved = page.waitForResponse(response => response.url().endsWith(root + '/samples/cells'))
      await decision.getByRole('button', { name: 'Save', exact: true }).click()
      await sent.promise
      try {
        const checkFirst = other.getByRole('region', { name: 'Check first' })
        if (concurrent === 'other value') {
          await checkFirst.getByRole('button', { name: /^To check note /i }).click()
          await other.getByRole('group', { name: 'Decision for note', exact: true }).getByRole('button', { name: 'Approve', exact: true }).click()
        } else {
          const number = concurrent === 'same cell' ? '1' : '2'
          await checkFirst.getByRole('button', { name: new RegExp('samples › #' + number + ' › reading') }).click()
          const target = other.getByRole('group', { name: 'Decision for samples › #' + number + ' › reading', exact: true })
          await target.getByRole('button', { name: 'Edit', exact: true }).click()
          await target.getByRole('spinbutton', { name: 'Reviewed value' }).fill('88')
          await target.getByRole('button', { name: 'Save', exact: true }).click()
        }
        await expect.poll(async () => (await (await other.request.get(root)).json()).feedbackVersion).toBe(1)
      } finally { release.resolve() }
      if (concurrent === 'other value') {
        expect((await saved).status()).toBe(200)
        await expect(page.getByRole('img', { name: /^1 approved,/ })).toBeVisible()
      } else {
        expect((await saved).status()).toBe(409)
        await page.getByRole('button', { name: 'Reload saved cells', exact: true }).click()
        await expect(editor).toHaveValue('99')
        await decision.getByRole('button', { name: 'Save', exact: true }).click()
      }
      await expect.poll(async () => (await (await page.request.get(root)).json()).feedbackVersion).toBe(2)
      const cut = await (await page.request.get(root)).json()
      expect(cut.values.find((value: DurableValue) => value.id === 'samples').editedCells).toEqual(
        expect.arrayContaining([{ path: firstPath, value: 99 }, ...(concurrent === 'adjacent cell' ? [{ path: secondPath, value: 88 }] : [])]),
      )
      if (concurrent === 'other value') expect(cut.reviewCounts.approved).toBe(1)
      if (concurrent === 'same cell') {
        const before = await (await page.request.get(root + '/samples?snapshotVersion=1&feedbackVersion=1')).json()
        expect(before.values[0].editedCells).toEqual([{ path: firstPath, value: 88 }])
      }
    } finally { await other.close(); await fixture.close() }
  })
}
