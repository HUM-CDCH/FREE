import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { mkdtemp,readFile,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { migrate,provisionDatabase,seedResearchPins,CATALOG_TREE } from '../../db/src/postgres-fixture.js'
import { ensureKeiRole } from '../../db/src/kei-role.js'
import { initializeDurableExtraction } from './durable-repository.js'
import { durableTestNetwork } from './durable-test-network.js'
import { PDF_READER } from './extraction-method.js'

for(const reader of ['unified',PDF_READER]) test(`${reader} workers recover captures, exact inputs and the app-commit/DBOS-ack gap`,
  {skip:process.env.FREE_SKIP_PYTHON==='1'?'Python worker checks run on the full verification host.':false},async t=>{
  const network=durableTestNetwork()
  const base=process.env.EXTRACTION_TEST_DATABASE_URL
  if(!base) throw new Error('Set EXTRACTION_TEST_DATABASE_URL to an explicit disposable free_test_* target.')
  const suffix=randomBytes(5).toString('hex')
  const target=await provisionDatabase(base,`free_test_durable_recovery_${suffix}`)
  const owner=new Client({connectionString:target.url}),role=`free_test_durable_recovery_${suffix}`
  const directory=await mkdtemp(resolve(tmpdir(),'free-durable-recovery-'))
  t.after(async()=>{
    await owner.end();await target.drop();await rm(directory,{recursive:true,force:true})
    const maintenanceUrl=new URL(base);maintenanceUrl.pathname='/postgres'
    const maintenance=new Client({connectionString:maintenanceUrl.toString()});await maintenance.connect()
    try{await maintenance.query(`DROP ROLE IF EXISTS ${role}`)}finally{await maintenance.end()}
  })
  await migrate(target.url);await owner.connect()
  const history=await seedResearchPins(owner)
  const password=randomBytes(24).toString('hex')
  await ensureKeiRole(owner,{role,password,schema:'kei_dbos'})
  const workerUrl=new URL(target.url);workerUrl.username=role;workerUrl.password=password
  const source=history.documents.d2
  const root=resolve(import.meta.dirname,'../../..')
  const settings=reader===PDF_READER ? {reader} : {unified:{defaults:12}}
  if(reader===PDF_READER) {
    const pdf=await readFile(resolve(root,'apps/parsing_service/tests/fixtures/durable-replay/catalog-cross-page/source.pdf'))
    await owner.query('UPDATE public."sourceDocument" SET "contentSha256"=$2 WHERE id=$1',
      [source.sourceDocumentId,createHash('sha256').update(pdf).digest('hex')])
  }
  const representation=(await owner.query('SELECT "preprocessId" FROM public."sourceRepresentationRevision" WHERE id=$1',[source.sourceRepresentationRevisionId])).rows[0]
  const cases=[]
  for(const fault of ['capture_unit','finalize_input','commit_output','saved_result','acknowledge']){
    const id=randomUUID()
    await owner.query(`INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
      VALUES ($1,$2,$3,$4,'CATALOG',$5)`,[id,source.sourceDocumentId,source.sourceRepresentationRevisionId,history.revisions.catalog,settings])
    await owner.query('BEGIN')
    try{await initializeDurableExtraction(owner as never,id,{projectContextId:history.projectContextId,
      sourceRepresentationRevisionId:source.sourceRepresentationRevisionId,schemaRevisionId:history.revisions.catalog,
      schemaTree:CATALOG_TREE,strategy:'CATALOG',preprocessId:representation.preprocessId,
      requestedModels:null,requestedSettings:settings});await owner.query('COMMIT')}
    catch(error){await owner.query('ROLLBACK');throw error}
    const head=(await owner.query('SELECT * FROM extraction_runtime.head WHERE id=$1',[id])).rows[0]
    const attempt=(await owner.query('SELECT "workflowId" FROM extraction_runtime.attempt WHERE id=$1',[head.attemptId])).rows[0]
    cases.push({fault,id,attempt:head.attemptId,workflow:attempt.workflowId,source:head.sourcePin})
  }
  await writeFile(resolve(directory,'fixture.json'),JSON.stringify({admin:target.url,worker:workerUrl.toString(),reader,cases}),{mode:0o600})
  const {stdout}=await promisify(execFile)('docker',['run','--rm','--network',network,'--entrypoint','sh',
    '-e','PYTHONDONTWRITEBYTECODE=1','-e','DURABLE_RECOVERY_FIXTURE=/fixture/fixture.json',
    '-v',`${root}/apps/parsing_service:/test:ro`,'-v',`${directory}:/fixture:ro`,'-w','/test',
    process.env.DURABLE_TEST_WORKER_IMAGE??'free-parsing_worker','-c',
    'uv pip install --python /app/.venv/bin/python pytest==9.1.1 && /app/.venv/bin/python -m pytest -q --tb=short -o cache_dir=/tmp/pytest_cache tests/test_durable_workflow_recovery.py'],
    {timeout:240000,maxBuffer:1024*1024}).catch((error:{stdout?:string})=>{
      console.info(error.stdout?.split('\n').filter(line=>/^E\s|Error|FAILED|passed|failed/.test(line)).join('\n'))
      throw new Error('Guarded durable process-recovery matrix failed.')
    })
  assert.match(stdout,/5 passed/)
  console.info(`All five guarded ${reader} process-recovery faults passed.`)
})
