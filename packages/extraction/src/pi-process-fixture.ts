// App-side controls and Review Decisions for the Python Pi process-recovery test.
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { validateDisposableTestDatabaseTarget } from '../../db/src/database-url.js'
import { seedResearchPins } from '../../db/src/postgres-fixture.js'
import { durableJsonResults } from '../../extraction-result-export/src/json.js'
import { createDurableRepository } from './durable-repository.js'
import { REFERENCE_ARTICLE } from './extraction-method.js'

let body = ''
for await (const chunk of process.stdin) body += chunk
const input = JSON.parse(body)
validateDisposableTestDatabaseTarget(input.databaseUrl)

async function exerciseApp() {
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
        (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings")
        VALUES ($1,$2,$3,$4,'ARTICLE',$5)`,
        [extraction,document.sourceDocumentId,document.sourceRepresentationRevisionId,revision,{article:REFERENCE_ARTICLE}])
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
      return { ...page, exported: durableJsonResults(page.values) }
    }
    const head = await repository.read(input.extraction)
    await repository.command(input.extraction,{ id:randomUUID(),expectedVersion:head.controlVersion,action:input.action })
    const after = await repository.read(input.extraction)
    return {status:after.status,attempt:after.attempt}
  } finally { await pool.end() }
}
process.stdout.write(JSON.stringify(await exerciseApp()))
