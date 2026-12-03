// Experimental Article source packaging, Review and export through the application code.
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { createDisposableRuntime } from 'db/postgres-test-helpers'
import { validateDisposableTestDatabaseTarget } from '../../../db/src/database-url.js'
import { seedResearchPins } from '../../../db/src/postgres-fixture.js'
import { durableJsonResults } from '../../../extraction-result-export/src/json.js'
import { createDurableRepository } from '../../src/durable-repository.js'
import { historicalSettings } from '../../src/extraction-method.js'
import { attemptSnapshot, deriveAttempts, readAttemptRows } from '../../src/postgres-attempts.js'

let body = ''
for await (const chunk of process.stdin) body += chunk
const input = JSON.parse(body)
validateDisposableTestDatabaseTarget(input.databaseUrl)

async function exerciseApp() {
  if (input.action === 'package') {
    const { readFile } = await import('node:fs/promises')
    const { basename, join } = await import('node:path')
    const { createCanonicalPackageStore } = await import('../../../db/src/artifact-store.js')
    const { packageConversion } = await import('../../../../apps/studio/api/_kei_conversion.js')
    const runId = basename(input.runDirectory)
    const prefix = `/api/runs/${runId}/`
    const fetcher: typeof fetch = async (target) => {
      const path = new URL(String(target)).pathname
      if (!path.startsWith(prefix)) throw new Error('Unexpected pilot conversion request')
      const part = path.slice(prefix.length)
      const match = /^pages\/([1-9]\d*)$/.exec(part)
      const file = part === 'result' ? 'result.json' : match ? `pages/${match[1]}.json` : null
      if (!file) throw new Error('Unexpected pilot conversion artifact')
      return new Response(new Uint8Array(await readFile(join(input.runDirectory, 'result', file))))
    }
    return await packageConversion({ readBase: 'http://localhost', runId, generation: input.generation,
      pdf: await readFile(join(input.runDirectory, 'input.pdf')), originalName: 'input.pdf', fetcher,
      packageStore: createCanonicalPackageStore(input.packageDirectory) })
  }
  if (input.action === 'prepare') {
    const client = new Client({ connectionString: input.databaseUrl })
    await client.connect()
    try {
      const fixture = await seedResearchPins(client)
      const document = fixture.documents.d1
      const revision = randomUUID()
      const extraction = randomUUID()
      await client.query(`INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
        SELECT $1,"extractionSchemaId",2,'RESEARCHER_EDIT',$2,'document' FROM public."schemaRevision" WHERE id=$3`,
        [revision,input.tree,fixture.revisions.article])
      await client.query(`INSERT INTO public.extraction
        (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings","requestedModels")
        VALUES ($1,$2,$3,$4,'ARTICLE',$5,$6)`,
        [extraction,document.sourceDocumentId,document.sourceRepresentationRevisionId,revision,historicalSettings({pi:input.pin},'ARTICLE'),input.models])
      await client.query('UPDATE public."sourceRepresentationRevision" SET "preprocessId"=$1 WHERE id=$2',
        [input.preprocessId,document.sourceRepresentationRevisionId])
      return { owner:fixture.accountId, ids:{ extraction,project:fixture.projectContextId,source:document.sourceRepresentationRevisionId,
        revision,attempt:randomUUID(),selection:randomUUID() } }
    } finally { await client.end() }
  }
  const pool = new Pool({ connectionString:input.databaseUrl })
  try {
    const repository = createDurableRepository(input.owner,pool)
    if (input.action === 'edit') {
      return await repository.saveCorrection(input.extraction,input.valueId,input.decision,async () => {})
    }
    if (input.action === 'page') {
      const page = await repository.page(input.extraction)
      const history = await repository.history(input.extraction)
      const { orm } = createDisposableRuntime(pool)
      const rows = await readAttemptRows(orm, [input.extraction])
      const attempt = (await deriveAttempts(orm, rows)).get(input.extraction)
      if (!attempt) throw new Error('Public Extraction history lost the attempt')
      const snapshot = await attemptSnapshot(orm, attempt)
      return { ...page, exported: durableJsonResults(page.values), selections: history.selections.map(s => s.method),
        models: snapshot.requestedModels, settings: snapshot.requestedSettings }
    }
    const head = await repository.read(input.extraction)
    await repository.command(input.extraction,{ id:randomUUID(),expectedVersion:head.controlVersion,action:input.action })
    const after = await repository.read(input.extraction)
    return {status:after.status,attempt:after.attempt}
  } finally { await pool.end() }
}
process.stdout.write(JSON.stringify(await exerciseApp()))
