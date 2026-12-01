import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { Client } from 'pg'
import { migrationDirectories } from './migration-snapshots.js'
import { CATALOG_TREE, migrate, provisionDatabase, seedExtraction, seedResearchPins } from './postgres-fixture.js'

const releases = [
  { defaults: 11, next: '20261121T1855_unified_defaults_12' },
  { defaults: 12, next: '20261201T1200_unified_defaults_13' },
]
for (const { defaults, next } of releases)
test(`stored Catalog pins advance from defaults ${defaults} to 13 with immutable execution history`, async t => {
  const base = process.env.PROJECT_STORE_POSTGRES_URL
  if (!base) throw new Error('Set PROJECT_STORE_POSTGRES_URL to a guarded disposable database.')
  const target = await provisionDatabase(base, `free_test_defaults_${randomBytes(5).toString('hex')}`)
  const client = new Client({ connectionString: target.url })
  t.after(async () => { await client.end(); await target.drop() })
  // The release before this migration: the same contract, without the migration and its data invariant.
  const previous = mkdtempSync(resolve(tmpdir(), 'free-previous-release-'))
  const packageRoot = resolve(import.meta.dirname, '..')
  t.after(() => rmSync(previous, { recursive: true }))
  for (const name of ['prisma-next.config.ts', 'src/prisma', 'migrations'])
    cpSync(resolve(packageRoot, name), resolve(previous, name), { recursive: true })
  symlinkSync(resolve(packageRoot, 'node_modules'), resolve(previous, 'node_modules'), 'junction')
  const migrations = resolve(packageRoot, 'migrations/app')
  for (const name of migrationDirectories(migrations).filter(name => name >= next))
    rmSync(resolve(previous, 'migrations/app', name), { recursive: true })
  const invariants = migrationDirectories(migrations).filter(name => name < next)
    .flatMap(name => JSON.parse(readFileSync(resolve(migrations, name, 'migration.json'), 'utf8')).providedInvariants ?? [])
  writeFileSync(resolve(previous, 'migrations/app/refs/db.json'),
    JSON.stringify({ hash: JSON.parse(readFileSync(resolve(packageRoot, 'migrations/app', next, 'migration.json'), 'utf8')).from, invariants }))
  await migrate(target.url, 'db', previous)
  await client.connect()
  const pins = await seedResearchPins(client)

  // An Extraction as the previous release left it: its requested settings, its selections, the worker's resolved configuration,
  // a plan that records how the run read, and one researcher correction.
  const provider = { key: 'instruct', model: 'fake/extractor', adapter: 'instruct', adapterVersion: 1, url: 'http://model.test/v1', timeout: 60, maxTokens: 4096 }
  const seed = async (settings: Record<string, unknown>) => {
    const id = await seedExtraction(client, pins), catalog = 'unified' in settings, selections: string[] = []
    if (catalog) await client.query(`UPDATE public.extraction SET strategy='CATALOG',"schemaRevisionId"=$2 WHERE id=$1`, [id, pins.revisions.catalog])
    await client.query('UPDATE public.extraction SET "requestedSettings"=$2 WHERE id=$1', [id, settings])
    const options = catalog ? { strategy: 'catalog', ...settings } : { strategy: 'article', ...settings }
    for (const ordinal of [1, 2]) {
      const selection = randomUUID()
      selections.push(selection)
      if (ordinal === 1) await client.query(`INSERT INTO extraction_runtime.head
        (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"controlVersion","pendingResume",acknowledgement,fence,"leaseEpoch",generation,"snapshotVersion",deleted)
        VALUES ($1,$2,$3,$4,$6,$5,'RUN',0,false,'COMPLETED',0,0,1,0,false)`,
      [id, pins.projectContextId, pins.documents.d1.sourceRepresentationRevisionId, {}, selection, catalog ? 'CATALOG' : 'ARTICLE'])
      await client.query(`INSERT INTO extraction_runtime.selection
        (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$5)`,
      [selection, id, ordinal, catalog ? pins.revisions.catalog : pins.revisions.article, 'a'.repeat(64), CATALOG_TREE,
        { models: null, settings }, { protocol: 1, plannerVersion: 1, promptVersion: 1, options, startPage: null }])
    }
    const [selection] = selections as [string, string]
    await client.query(`INSERT INTO extraction_runtime.effective (id,configuration,digest)
      VALUES ($1,$2,extraction_runtime.content_hash($2))`,
    [selection, { models: { fields: provider, reasoning: provider }, options, planner: 1, protocols: { calls: 1, source: catalog ? 'records' : 'document' } }])
    await client.query(`INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest) VALUES ($1,$2,1,$3,$4,$5)`,
      [randomUUID(), id, 'unified-execution:0123456789abcdef', 'b'.repeat(64),
        { plannerVersion: 1, selectionId: selection, units: [], coverage: {}, execution: { method: settings.unified ?? null, prompt_version: defaults } }])
    await client.query('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES ($1,0) ON CONFLICT DO NOTHING', [pins.projectContextId])
    await client.query(`INSERT INTO extraction_runtime.correction
      (id,candidate,decision,"extractionId","feedbackVersion",included,"projectId",revision,"selectionId","snapshotVersion","valueId")
      VALUES ($1,'{}','{}',$2,1,true,$3,1,$4,1,'v1')`, [randomUUID(), id, pins.projectContextId, selection])
    const capture = randomUUID(), attempt = randomUUID()
    await client.query(`INSERT INTO extraction_runtime.capture
      (id,"extractionId",generation,"selectionId","unitKey",descriptor,candidates,"feedbackVersion","inFlight",invoked,
       "originalAttemptId","reservationAttemptId","reservationEpoch")
      VALUES ($1,$2,1,$3,'test-unit','{}','[]',0,false,true,$4,$4,1)`, [capture,id,selection,attempt])
    await client.query(`INSERT INTO extraction_runtime.input (id,digest,request) VALUES ($1,$2,'{}')`, [capture,'a'.repeat(64)])
    await client.query(`INSERT INTO extraction_runtime.checkpoint (id,"inputDigest","outputDigest",output)
      VALUES ($1,$2,$2,'{}')`, [capture,'a'.repeat(64)])
    await client.query(`INSERT INTO extraction_runtime.snapshot (id,"extractionId","selectionId",version,"values",coverage,digest)
      VALUES ($1,$2,$3,1,'[]',$4,$5)`, [randomUUID(),id,selection,{ execution: { method: settings } },'b'.repeat(64)])
    await client.query(`INSERT INTO extraction_runtime.finalization
      (id,"extractionId","snapshotVersion","feedbackVersion","decisionDigest") VALUES ($1,$2,1,1,$3)`,
      [randomUUID(),id,'b'.repeat(64)])
    return id
  }
  const catalog = await seed({ unified: { defaults, overlap: 0 } })
  const article = await seed({ article: { context: 'full' } })
  const batch = randomUUID()
  await client.query(`INSERT INTO public."batchExtraction" (id,"projectContextId","schemaRevisionId",strategy,"requestedSettings")
    VALUES ($1,$2,$3,'CATALOG',$4)`, [batch, pins.projectContextId, pins.revisions.catalogBatch, { unified: { defaults } }])

  const stored = async (id: string) => ({
    requested: (await client.query('SELECT "requestedSettings" AS s FROM public.extraction WHERE id=$1', [id])).rows[0].s,
    selections: (await client.query('SELECT method,resolved,digest FROM extraction_runtime.selection WHERE "extractionId"=$1 ORDER BY ordinal', [id])).rows,
    effective: (await client.query(`SELECT e.configuration,e.digest,e.digest=extraction_runtime.content_hash(e.configuration) AS hashed
      FROM extraction_runtime.effective e JOIN extraction_runtime.selection s ON s.id=e.id WHERE s."extractionId"=$1`, [id])).rows,
    plans: (await client.query('SELECT stage,digest,manifest FROM extraction_runtime.plan WHERE "extractionId"=$1', [id])).rows,
    history: (await client.query(`SELECT to_jsonb(c) AS capture,to_jsonb(i) AS input,to_jsonb(k) AS checkpoint,
      to_jsonb(s) AS snapshot,to_jsonb(f) AS finalization,to_jsonb(r) AS correction FROM extraction_runtime.capture c
      JOIN extraction_runtime.input i USING(id) JOIN extraction_runtime.checkpoint k USING(id)
      JOIN extraction_runtime.snapshot s ON s."extractionId"=c."extractionId"
      JOIN extraction_runtime.finalization f ON f."extractionId"=c."extractionId"
      JOIN extraction_runtime.correction r ON r."extractionId"=c."extractionId" WHERE c."extractionId"=$1`, [id])).rows,
  })
  const before = { catalog: await stored(catalog), article: await stored(article) }

  // Queued or running work is refused before anything changes.
  for (const state of ['QUEUED','RUNNING']) {
    await client.query('UPDATE extraction_runtime.head SET acknowledgement=$2 WHERE id=$1', [article,state])
    await assert.rejects(migrate(target.url), (error: unknown) => {
      const detail = String((error as { stdout?: string }).stdout) + String((error as { stderr?: string }).stderr)
      assert.ok(detail.includes(`unified-catalog.defaults-${defaults + 1}`))
      assert.match(detail, /queued or running/)
      return true
    })
    assert.deepEqual({ catalog: await stored(catalog), article: await stored(article) }, before)
  }
  await client.query(`UPDATE extraction_runtime.head SET acknowledgement='COMPLETED' WHERE id=$1`, [article])

  assert.deepEqual((await migrate(target.url)).applied, migrationDirectories(migrations).filter(name => name >= next))

  const after = await stored(catalog), unified = { defaults: 13, overlap: 0 }
  assert.deepEqual(after.requested, { unified })
  assert.deepEqual(after.selections.map(row => row.method), [{ models: null, settings: { unified } }, { models: null, settings: { unified } }])
  assert.deepEqual(after.selections.map(row => row.resolved.options), [{ strategy: 'catalog', unified }, { strategy: 'catalog', unified }])
  assert.deepEqual(after.effective.map(row => [row.configuration.options, row.hashed]), [[{ strategy: 'catalog', unified }, true]])
  assert.notEqual(after.effective[0].digest, before.catalog.effective[0].digest)
  assert.deepEqual({ ...after.effective[0].configuration, options: null }, { ...before.catalog.effective[0].configuration, options: null })
  assert.deepEqual((await client.query('SELECT "requestedSettings" AS s FROM public."batchExtraction" WHERE id=$1', [batch])).rows[0].s,
    { unified: { defaults: 13 } })
  // What the run recorded about itself stays: the selections' digests, the plan with its execution record, the
  // correction. Another method's Extraction is untouched.
  assert.deepEqual(after.selections.map(row => row.digest), before.catalog.selections.map(row => row.digest))
  assert.deepEqual(after.plans, before.catalog.plans)
  assert.equal(after.plans[0].manifest.execution.method.defaults, defaults)
  assert.equal(after.history.length, 1)
  assert.deepEqual(after.history, before.catalog.history)
  assert.deepEqual(await stored(article), before.article)

  // The immutability guards are back for the runtime's own writes.
  for (const table of ['selection', 'effective'])
    await assert.rejects(client.query(`UPDATE extraction_runtime.${table} SET digest=digest`), /immutable Extraction history/)

  assert.deepEqual((await migrate(target.url)).applied, [])
})
