import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { canonicalPackageStore } from './artifact-store.js'
import { createGarbageReferences } from './garbage-references.js'
import {
  createInternalProjectWorkerStore,
  createResearcherProjectStore,
  type IngestSourceDocumentInput,
} from './project-store.js'

type Row = Record<string, unknown>
type Order = { field: string; direction: 'asc' | 'desc' }
type FieldReference = { table: string; field: string }
type JoinedRows = Record<string, Row>
type Predicate = (rows: JoinedRows) => boolean
type SqlFunctions = {
  eq(left: unknown, right: unknown): Predicate
  and(...predicates: Predicate[]): Predicate
}

const RESEARCHER_A = '52000000-0000-4000-8000-000000000001'
const RESEARCHER_B = '52000000-0000-4000-8000-000000000002'
const PROJECT = '51000000-0000-4000-8000-000000000001'
const OTHER_PROJECT = '51000000-0000-4000-8000-000000000002'
const EMPTY_PROJECT = '51000000-0000-4000-8000-000000000003'
const SCHEMA = '51000000-0000-4000-8003-000000000001'
const REVISION_1 = '51000000-0000-4000-8004-000000000001'
const FOREIGN_REVISION = '51000000-0000-4000-8004-000000000002'

const DOCUMENT = '51000000-0000-4000-8001-000000000001'
const OTHER_DOCUMENT = '51000000-0000-4000-8001-000000000002'
const SHARED_PACKAGE = 'a'.repeat(64)
const OWN_PACKAGE = 'b'.repeat(64)
const SOURCE_CONTENT_KEY = 'sourceDocument_projectContextId_contentSha256_key'

const nodes = (name: string) => [{ id: `node-${name}`, name, type: 'string' }]

const ingestion = (
  overrides: Partial<IngestSourceDocumentInput> = {},
): IngestSourceDocumentInput => ({
  contentSha256: 'c'.repeat(64),
  mediaType: 'application/pdf',
  originalName: 'Elmbrooke.pdf',
  artifactReference: 'd'.repeat(64),
  artifactSha256: 'd'.repeat(64),
  contractVersion: 'parsed_document.v2',
  preprocessId: `sha256:${'e'.repeat(64)}`,
  parserName: 'docling_pdf',
  parserVersion: '2.0.0',
  ensureRetained: async () => {},
  ...overrides,
})
function fakeDatabase(
  options: {
    raceOnCreate?: boolean
    raceOnContent?: boolean
    /** A unique violation on the Source Document insert that is not the content constraint. */
    otherUniqueViolation?: boolean
    failRepresentationCreate?: boolean
  } = {},
) {
  const tables: Record<string, Row[]> = {
    Head: [],
    Finalization: [],
    ArtifactReference: [],
    ResearcherAccount: [
      { id: RESEARCHER_A, email: 'researcher-a@example.org' },
      { id: RESEARCHER_B, email: 'researcher-b@example.org' },
    ],
    ProjectContext: [
      {
        id: PROJECT,
        researcherAccountId: RESEARCHER_A,
        name: 'Elmbrooke, TAK 9355',
        createdAt: new Date('2026-08-01T11:00:00Z'),
      },
      {
        id: OTHER_PROJECT,
        researcherAccountId: RESEARCHER_B,
        name: 'Other',
        createdAt: new Date('2026-08-01T11:01:00Z'),
      },
      {
        id: EMPTY_PROJECT,
        researcherAccountId: RESEARCHER_A,
        name: 'Empty',
        createdAt: new Date('2026-08-01T11:02:00Z'),
      },
    ],
    SourceDocument: [
      { id: DOCUMENT, projectContextId: PROJECT },
      { id: OTHER_DOCUMENT, projectContextId: OTHER_PROJECT },
    ],
    SourceRepresentationRevision: [
      {
        id: '51000000-0000-4000-8002-000000000001',
        sourceDocumentId: DOCUMENT,
        artifactReference: OWN_PACKAGE,
        artifactSha256: OWN_PACKAGE,
      },
      {
        id: '51000000-0000-4000-8002-000000000002',
        sourceDocumentId: DOCUMENT,
        artifactReference: SHARED_PACKAGE,
        artifactSha256: SHARED_PACKAGE,
      },
      // Another Project Context still references the content-addressed package.
      {
        id: '51000000-0000-4000-8002-000000000003',
        sourceDocumentId: OTHER_DOCUMENT,
        artifactReference: SHARED_PACKAGE,
        artifactSha256: SHARED_PACKAGE,
      },
    ],
    ExtractionSchema: [
      {
        id: SCHEMA,
        projectContextId: PROJECT,
        name: 'Places',
        createdAt: new Date('2026-08-01T11:10:00Z'),
      },
      {
        id: '51000000-0000-4000-8003-000000000002',
        projectContextId: OTHER_PROJECT,
        name: 'Other schema',
        createdAt: new Date('2026-08-01T11:11:00Z'),
      },
    ],
    SchemaRevision: [
      {
        id: REVISION_1,
        extractionSchemaId: SCHEMA,
        revisionNumber: 1,
        origin: 'SUGGESTION',
        schemaTree: nodes('site'),
        modelAttribution: null,
        createdAt: new Date('2026-08-01T12:00:00Z'),
      },
    ],
  }
  let raced = false
  let ingestionRaced = false
  const orderProbe = () =>
    new Proxy(
      {},
      {
        get: (_target, field: string) => ({
          asc: (): Order => ({ field, direction: 'asc' }),
          desc: (): Order => ({ field, direction: 'desc' }),
        }),
      },
    )
  const collection = (table: string) => {
    const rows = (tables[table] ??= [])
    let selected = rows
    let orders: Order[] = []
    let limit: number | undefined
    let offset = 0
    let groupField: string | undefined
    const query = {
      select: () => query,
      where(filter: Row | ((fields: Row) => (row: Row) => boolean)) {
        if (typeof filter === 'function') {
          const fields = new Proxy(
            {},
            {
              get: (_target, field: string) => ({
                in: (values: readonly unknown[]) => (row: Row) =>
                  values.includes(row[field]),
                gt: (value: number) => (row: Row) => Number(row[field]) > value,
              }),
            },
          ) as Row
          selected = selected.filter(filter(fields))
          return query
        }
        selected = selected.filter((row) =>
          // As SQL: a null filter matches IS NULL, which a row without the column is.
          Object.entries(filter).every(([key, value]) => (value === null ? row[key] == null : row[key] === value)),
        )
        return query
      },
      groupBy(field: string) {
        groupField = field
        return query
      },
      async aggregate(
        select: (aggregate: { count: () => number }) => Record<string, number>,
      ) {
        const groupedBy = groupField
        if (!groupedBy) throw new Error('aggregate requires groupBy')
        const [countName] = Object.keys(select({ count: () => 0 }))
        const counts: Record<string, number> = {}
        for (const row of selected) {
          const key = String(row[groupedBy])
          counts[key] = (counts[key] ?? 0) + 1
        }
        return Object.entries(counts).map(([key, count]) => ({
          [groupedBy]: key,
          [countName]: count,
        }))
      },
      orderBy(value: ((row: Row) => Order) | Array<(row: Row) => Order>) {
        orders = (Array.isArray(value) ? value : [value]).map((pick) =>
          pick(orderProbe() as Row),
        )
        return query
      },
      skip(value: number) {
        offset = value
        return query
      },
      take(value: number) {
        limit = value
        return query
      },
      async all() {
        return [...selected]
          .sort((left, right) => {
            for (const { field, direction } of orders) {
              const a =
                left[field] instanceof Date
                  ? (left[field] as Date).getTime()
                  : left[field]
              const b =
                right[field] instanceof Date
                  ? (right[field] as Date).getTime()
                  : right[field]
              if (a === b) continue
              const result =
                (a as number | string) < (b as number | string) ? -1 : 1
              return direction === 'asc' ? result : -result
            }
            return 0
          })
          .slice(offset, limit === undefined ? undefined : offset + limit)
      },
      async first(filter?: Row) {
        if (filter) query.where(filter)
        return (await query.all())[0] ?? null
      },
      async create(input: Row) {
        if (
          table === 'ProjectContext' &&
          !tables.ResearcherAccount.some(
            (account) => account.id === input.researcherAccountId,
          )
        )
          throw Object.assign(new Error('foreign key constraint'), {
            sqlState: '23503',
          })
        if (input.id !== undefined && rows.some((row) => row.id === input.id))
          throw Object.assign(new Error('unique constraint'), {
            sqlState: '23505',
          })
        if (
          table === 'SourceDocument' &&
          rows.some(
            (row) =>
              row.projectContextId === input.projectContextId &&
              row.contentSha256 === input.contentSha256,
          )
        )
          throw Object.assign(new Error('unique constraint'), {
            sqlState: '23505',
            constraint: SOURCE_CONTENT_KEY,
          })
        if (table === 'SourceDocument' && options.otherUniqueViolation)
          throw Object.assign(new Error('unique constraint'), {
            sqlState: '23505',
            constraint: 'sourceDocument_pkey',
          })
        if (
          table === 'SourceDocument' &&
          options.raceOnContent &&
          !ingestionRaced
        ) {
          ingestionRaced = true
          throw Object.assign(new Error('unique constraint'), {
            sqlState: '23505',
            constraint: SOURCE_CONTENT_KEY,
            ingestionInput: input,
          })
        }
        if (
          table === 'SourceRepresentationRevision' &&
          options.failRepresentationCreate
        )
          throw new Error('representation write failed')
        if (table === 'SchemaRevision' && options.raceOnCreate && !raced) {
          raced = true
          rows.push({
            ...input,
            id: '51000000-0000-4000-8004-000000000099',
            schemaTree: nodes('rival'),
            createdAt: new Date('2026-08-01T12:01:00Z'),
          })
          throw Object.assign(new Error('unique constraint'), {
            sqlState: '23505',
          })
        }
        const row = {
          ...input,
          id:
            input.id ??
            `51000000-0000-4000-${table === 'ExtractionSchema' ? '8003' : '8004'}-${String(rows.length + 1).padStart(12, '0')}`,
          createdAt:
            input.createdAt ?? new Date(`2026-08-01T12:0${rows.length}:00Z`),
        }
        rows.push(row)
        return row
      },
      async update(input: Row) {
        const row = (await query.all())[0]
        if (!row) return null
        Object.assign(row, input)
        return row
      },
      async updateAll(input: Row) {
        const matching = await query.all()
        for (const row of matching) Object.assign(row, input)
        return matching
      },
      async delete() {
        // Mirror Prisma Next 0.16 `.delete()` single-row semantics so bulk deletes must use `.deleteCount()`.
        const doomed = (await query.all()).slice(0, 1)
        if (table === 'ProjectContext') {
          const projectIds = new Set(doomed.map((row) => row.id))
          const documentIds = new Set(
            tables.SourceDocument.filter((document) =>
              projectIds.has(document.projectContextId),
            ).map((document) => document.id),
          )
          tables.SourceRepresentationRevision =
            tables.SourceRepresentationRevision.filter(
              (representation) =>
                !documentIds.has(representation.sourceDocumentId),
            )
          tables.SourceDocument = tables.SourceDocument.filter(
            (document) => !projectIds.has(document.projectContextId),
          )
        }
        if (table === 'SourceDocument') {
          const documentIds = new Set(doomed.map((row) => row.id))
          tables.SourceRepresentationRevision =
            tables.SourceRepresentationRevision.filter(
              (representation) =>
                !documentIds.has(representation.sourceDocumentId),
            )
        }
        for (const row of doomed) rows.splice(rows.indexOf(row), 1)
        return doomed[0] ?? null
      },
      async deleteCount() {
        const doomed = await query.all()
        for (const row of doomed) rows.splice(rows.indexOf(row), 1)
        return doomed.length
      },
    }
    return query
  }
  const orm = {
    public: new Proxy(
      {},
      { get: (_target, table: string) => collection(table) },
    ),
    extraction_runtime: new Proxy(
      {},
      { get: (_target, table: string) => collection(table) },
    ),
  }
  const fieldValue = (value: unknown, rows: JoinedRows) => {
    if (
      value &&
      typeof value === 'object' &&
      'table' in value &&
      'field' in value
    ) {
      const reference = value as FieldReference
      return rows[reference.table]?.[reference.field]
    }
    return value
  }
  const fields = new Proxy(
    {},
    {
      get: (_target, table: string) =>
        new Proxy(
          {},
          {
            get: (_fields, field: string): FieldReference => ({
              table,
              field,
            }),
          },
        ),
    },
  ) as Record<string, Row>
  const functions: SqlFunctions = {
    eq: (left: unknown, right: unknown): Predicate => (rows) =>
      fieldValue(left, rows) === fieldValue(right, rows),
    and: (...predicates: Predicate[]): Predicate => (rows) =>
      predicates.every((predicate) => predicate(rows)),
  }
  const sqlQuery = (baseTable: string) => {
    const tableRows = (table: string) =>
      tables[`${table[0]?.toUpperCase()}${table.slice(1)}`] ?? []
    const joins: Array<{ table: string; predicate: Predicate }> = []
    let predicate: Predicate = () => true
    let projection: (rows: JoinedRows) => Record<string, unknown> = () => ({})
    const query = {
      innerJoin(
        joined: { table: string },
        condition: (
          fields: Record<string, Row>,
          functions: SqlFunctions,
        ) => Predicate,
      ) {
        joins.push({ table: joined.table, predicate: condition(fields, functions) })
        return query
      },
      select(
        select: (fields: Record<string, Row>) => Record<string, unknown>,
      ) {
        const selected = select(fields)
        projection = (rows) =>
          Object.fromEntries(
            Object.entries(selected).map(([key, value]) => [
              key,
              fieldValue(value, rows),
            ]),
          )
        return query
      },
      where(
        condition: (
          fields: Record<string, Row>,
          functions: SqlFunctions,
        ) => Predicate,
      ) {
        predicate = condition(fields, functions)
        return query
      },
      build() {
        let joinedRows = tableRows(baseTable).map((row) => ({
          [baseTable]: row,
        }))
        for (const join of joins)
          joinedRows = joinedRows.flatMap((rows) =>
            tableRows(join.table)
              .map((row) => ({ ...rows, [join.table]: row }))
              .filter(join.predicate),
          )
        return joinedRows.filter(predicate).map(projection)
      },
    }
    return query
  }
  const sql = {
    public: new Proxy(
      {},
      {
        get: (_target, table: string) => ({
          table,
          innerJoin: sqlQuery(table).innerJoin,
        }),
      },
    ),
  }
  const execute = (rows: Record<string, unknown>[]) => ({
    async first() {
      return rows[0] ?? null
    },
  })
  return {
    tables,
    orm,
    transaction: async <T>(
      run: (tx: {
        orm: typeof orm
        sql: typeof sql
        execute: typeof execute
      }) => Promise<T>,
    ) => {
      const snapshot = Object.fromEntries(
        Object.entries(tables).map(([name, rows]) => [
          name,
          rows.map((row) => ({ ...row })),
        ]),
      )
      try {
        return await run({ orm, sql, execute })
      } catch (error) {
        const concurrentSchemaWinner =
          options.raceOnCreate &&
          typeof error === 'object' &&
          error !== null &&
          'sqlState' in error &&
          error.sqlState === '23505'
        if (!concurrentSchemaWinner)
          for (const [name, rows] of Object.entries(snapshot))
            tables[name].splice(0, tables[name].length, ...rows)
        const racedInput =
          typeof error === 'object' &&
          error !== null &&
          'ingestionInput' in error
            ? (error.ingestionInput as Row)
            : null
        if (racedInput) {
          const sourceDocumentId = '51000000-0000-4000-8001-000000000099'
          tables.SourceDocument.push({
            ...racedInput,
            id: sourceDocumentId,
            createdAt: new Date('2026-08-01T12:05:00Z'),
          })
          tables.SourceRepresentationRevision.push({
            id: '51000000-0000-4000-8002-000000000099',
            sourceDocumentId,
            revisionNumber: 1,
            artifactReference: 'd'.repeat(64),
            artifactSha256: 'd'.repeat(64),
          })
        }
        throw error
      }
    },
  }
}

describe('ResearcherProjectStore developer evaluation rounds', () => {
  const pipelineRunId = '51000000-0000-4000-8011-000000000001'

  it('appends pending rounds, completes them, and lists newest first for the owner', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const pilot = await store.appendEvaluationRound(PROJECT, {
      pipelineRunId,
      label: 'PILOT_1',
      documents: [{ sourceDocumentId: DOCUMENT, filename: 'Elmbrooke.pdf' }],
      pins: { schemaDigest: 'sha256:demo' },
    })
    assert.equal(pilot?.status, 'PENDING')
    assert.equal(pilot?.label, 'PILOT_1')
    assert.equal(pilot?.projectSpreadsheetVersionId, null)
    assert.equal(pilot?.metrics, null)

    const completed = await store.completeEvaluationRound(
      PROJECT,
      pilot!.evaluationRoundId,
      { status: 'SUCCEEDED', metrics: { micro: { f1: 1 } } },
    )
    assert.equal(completed?.status, 'SUCCEEDED')
    assert.deepEqual(completed?.metrics, { micro: { f1: 1 } })
    assert.ok(completed?.completedAt instanceof Date)

    await store.appendEvaluationRound(PROJECT, {
      pipelineRunId,
      label: 'BATCH',
      documents: [],
    })
    const listed = await store.listEvaluationRounds(PROJECT, 10)
    assert.deepEqual(listed?.map((round) => round.label), ['BATCH', 'PILOT_1'])

    const read = await store.getEvaluationRound(PROJECT, pilot!.evaluationRoundId)
    assert.equal(read?.evaluationRoundId, pilot!.evaluationRoundId)
    assert.equal(await store.getEvaluationRound(OTHER_PROJECT, pilot!.evaluationRoundId), null)
  })

  it('answers null for a Project Context the account does not own', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_B, database as never)

    assert.equal(
      await store.appendEvaluationRound(PROJECT, {
        pipelineRunId,
        label: 'PILOT_1',
        documents: [],
      }),
      null,
    )
    assert.equal(await store.listEvaluationRounds(PROJECT, 10), null)
  })

  it('appends a second run rather than overwriting the first', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const secondRunId = '51000000-0000-4000-8011-000000000002'

    for (const label of ['PILOT_1', 'PILOT_2', 'BATCH'] as const) {
      await store.appendEvaluationRound(PROJECT, { pipelineRunId, label, documents: [] })
    }
    await store.appendEvaluationRound(PROJECT, {
      pipelineRunId: secondRunId,
      label: 'PILOT_1',
      documents: [],
    })

    const rounds = await store.listEvaluationRounds(PROJECT, 10)
    assert.equal(rounds?.length, 4)
    assert.equal(new Set(rounds?.map((round) => round.pipelineRunId)).size, 2)
  })
})

describe('ResearcherProjectStore Project Context lifecycle', () => {
  it('creates a Project Context and answers its durable identity', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const created = await store.createProjectContext('  Elmbrooke, TAK 9356  ')

    assert.equal(created.name, 'Elmbrooke, TAK 9356')
    assert.equal(database.tables.ProjectContext.length, 4)
    assert.equal(
      database.tables.ProjectContext.at(-1)?.id,
      created.projectContextId,
    )
    assert.equal(
      database.tables.ProjectContext.at(-1)?.researcherAccountId,
      RESEARCHER_A,
    )
    assert.ok(created.createdAt instanceof Date)
  })

  it('keeps request and worker capabilities separate at runtime', () => {
    const database = fakeDatabase()
    const researcher = createResearcherProjectStore(
      RESEARCHER_A,
      database as never,
    )
    const worker = createInternalProjectWorkerStore(database as never)

    assert.equal(researcher.researcherAccountId, RESEARCHER_A)
    assert.equal('isPackageReferenced' in researcher, false)
    assert.equal('publishBatchSchemaSuggestion' in researcher, false)
    assert.equal('readRevisionMarkdown' in researcher, false)
    assert.equal('readRevisionSchemaSource' in researcher, false)
    assert.equal('createProjectContext' in worker, false)
    assert.equal('getSourceRepresentation' in worker, false)
  })

  it('the worker store reads a revision\'s Markdown with its page spans from the one pinned revision, or null', async () => {
    const database = fakeDatabase()
    const reads: string[] = []
    const packages = {
      async read(descriptor: { artifactReference: string }, artifact: string) {
        reads.push(`${descriptor.artifactReference}:${artifact}`)
        const document = { pages: [
          { page_number: 1, markdown_span: { start: 0, end: 4 } },
          { page_number: 2, markdown_span: null },
          { page_number: 5, markdown_span: { start: 6, end: 9 } },
        ] }
        return { bytes: new TextEncoder().encode(artifact === 'markdown' ? 'æøå\n\nx' : JSON.stringify(document)), mediaType: '' }
      },
    }
    const worker = createInternalProjectWorkerStore(database as never, { packages: packages as never })

    assert.deepEqual(await worker.readRevisionSchemaSource('51000000-0000-4000-8002-000000000001'), {
      markdown: 'æøå\n\nx',
      pageSpans: [{ pageNumber: 1, start: 0, end: 4 }, { pageNumber: 5, start: 6, end: 9 }],
    })
    assert.deepEqual(reads.sort(), [`${OWN_PACKAGE}:markdown`, `${OWN_PACKAGE}:source`])
    assert.equal(await worker.readRevisionSchemaSource('51000000-0000-4000-8002-000000000099'), null)

    const bare = createInternalProjectWorkerStore(database as never, {
      packages: { read: async (_descriptor: unknown, artifact: string) => ({ bytes: new TextEncoder().encode(artifact === 'markdown' ? 'text' : '{}'), mediaType: '' }) } as never,
    })
    assert.deepEqual(await bare.readRevisionSchemaSource('51000000-0000-4000-8002-000000000001'), { markdown: 'text', pageSpans: [] })
  })

  it("the worker store reads a schema revision's tree by schema and revision, or null", async () => {
    const database = fakeDatabase()
    const worker = createInternalProjectWorkerStore(database as never)
    database.tables.SchemaRevision.push({
      id: '51000000-0000-4000-8004-000000000077',
      extractionSchemaId: SCHEMA,
      revisionNumber: 7,
      origin: 'RESEARCHER_EDIT',
      schemaTree: nodes('tree-seven'),
      createdAt: new Date('2026-08-01T12:00:00Z'),
    })

    assert.deepEqual(await worker.readSchemaRevisionTree(SCHEMA, '51000000-0000-4000-8004-000000000077'), nodes('tree-seven'))
    assert.equal(await worker.readSchemaRevisionTree('51000000-0000-4000-8003-000000000099', '51000000-0000-4000-8004-000000000077'), null)
    assert.equal(await worker.readSchemaRevisionTree(SCHEMA, '51000000-0000-4000-8004-000000000078'), null)
  })

  it('rejects Project Context creation for a nonexistent account owner', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(
      '52000000-0000-4000-8000-000000000099',
      database as never,
    )

    await assert.rejects(
      store.createProjectContext('Unowned research'),
      /foreign key constraint/,
    )
    assert.equal(database.tables.ProjectContext.length, 3)
  })

  it('persists no blank, untrimmed, or oversized name from any caller', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const invalid = ['', '   ', '\n\t', 'x'.repeat(513)]

    for (const name of invalid) {
      await assert.rejects(store.createProjectContext(name), /1 to 512/)
      await assert.rejects(
        store.renameProjectContext(PROJECT, name),
        /1 to 512/,
      )
    }
    assert.equal(database.tables.ProjectContext.length, 3)
    assert.equal(database.tables.ProjectContext[0].name, 'Elmbrooke, TAK 9355')
    // The boundary itself is accepted, trimmed.
    assert.equal(
      (await store.createProjectContext(` ${'x'.repeat(512)} `)).name.length,
      512,
    )
  })

  it('creates named templates and revision 1 together, preserving the omitted-name default and ownership', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const definition = { recordDescription: 'One place.', schemaNodes: nodes('place') }
    for (const name of [undefined, '  Workbook  ']) {
      const revision = await store.createExtractionSchema(PROJECT, definition, name)
      assert.ok(revision)
      assert.equal(revision.revisionNumber, 1)
      assert.deepEqual(revision.schemaTree, definition)
      assert.equal(database.tables.ExtractionSchema.find(row => row.id === revision.extractionSchemaId)?.name,
        name === undefined ? 'Extraction Template' : 'Workbook')
    }
    const count = database.tables.ExtractionSchema.length
    for (const name of ['', ' ', 'x'.repeat(513)])
      await assert.rejects(store.createExtractionSchema(PROJECT, definition, name))
    assert.equal(await store.createExtractionSchema(OTHER_PROJECT, definition, 'Not owned'), null)
    assert.equal(database.tables.ExtractionSchema.length, count)
  })

  it('renames only the named Project Context and refuses an unknown one', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const renamed = await store.renameProjectContext(PROJECT, ' Elmbrooke II ')

    assert.deepEqual(renamed, {
      projectContextId: PROJECT,
      name: 'Elmbrooke II',
      createdAt: new Date('2026-08-01T11:00:00Z'),
    })
    assert.equal(database.tables.ProjectContext[1].name, 'Other')
    assert.equal(
      await store.renameProjectContext(OTHER_PROJECT, 'Foreign rename'),
      null,
    )
    assert.equal(
      await store.renameProjectContext(
        '51000000-0000-4000-8000-000000000099',
        'Absent',
      ),
      null,
    )
  })

  it('summarizes an empty Project Context as upload with creation as activity', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const empty = (await store.listProjectContexts(20)).find(
      (item) => item.projectContextId === EMPTY_PROJECT,
    )

    assert.deepEqual(empty?.summary, {
      phase: 'upload',
      extractionCount: 0,
      extractedSourceDocumentCount: 0,
      reviewedSourceDocumentCount: 0,
      staleSourceDocumentCount: 0,
      pendingExtractionSourceDocumentCount: 0,
      currentSchemaRevisionId: null,
      schemaStabilised: false,
      currentSchemaRevisionReviewed: false,
      lastActivityAt: new Date('2026-08-01T11:02:00Z'),
      runningBatch: null,
    })
  })

  it('stays on schema until a Schema Revision exists; a suggestion is activity', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    // No Schema Revision yet: the researcher is still creating the schema.
    database.tables.SchemaRevision = []

    const chatting = await store.listProjectContexts(20)
    const chattingSummary = chatting.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(chattingSummary?.phase, 'schema')
    assert.equal(chattingSummary?.currentSchemaRevisionId, null)

    database.tables.BatchSchemaSuggestion = [
      {
        id: '51000000-0000-4000-8005-000000000001',
        projectContextId: PROJECT,
        phase: 'READY',
        confirmedSchemaRevisionId: null,
        createdAt: new Date('2026-08-02T09:00:00Z'),
      },
    ]
    const ready = await store.listProjectContexts(20)
    const readySummary = ready.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(readySummary?.phase, 'schema')
    assert.deepEqual(readySummary?.lastActivityAt, new Date('2026-08-02T09:00:00Z'))
  })

  it('keeps template counts, approval and producing revisions distinct on one document', async () => {
    const database = fakeDatabase()
    const { tables } = database
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const templateB = '51000000-0000-4000-8003-000000000033'
    const revisionB = '51000000-0000-4000-8004-000000000033'
    const representation = tables.SourceRepresentationRevision[0].id as string
    const run = '51000000-0000-4000-8006-000000000033'
    // The draft was created after a clock correction. The older approved schema still has the later timestamp.
    tables.ExtractionSchema[0].creationOrder = 1n
    tables.ExtractionSchema.push({ id: templateB, projectContextId: PROJECT, name: 'New draft',
      creationOrder: 2n, createdAt: new Date('2026-07-30') })
    tables.SchemaRevision[0].stabilisedAt = new Date('2026-08-05')
    tables.SchemaRevision.push({ ...tables.SchemaRevision[0], id: revisionB, extractionSchemaId: templateB,
      createdAt: new Date('2026-08-03'), stabilisedAt: null })
    tables.Extraction = [{ id: run, sourceDocumentId: DOCUMENT, schemaRevisionId: REVISION_1,
      sourceRepresentationRevisionId: representation, createdAt: new Date('2026-08-04') }]
    tables.Head = [{ id: run, selectionId: 'original', snapshotVersion: 1, acknowledgement: 'COMPLETED', deleted: false }]
    tables.Finalization = [{ extractionId: run, snapshotVersion: 1, feedbackVersion: 1, createdAt: new Date('2026-08-05') }]
    const listing = async () => (await store.listProjectContexts()).find(item => item.projectContextId === PROJECT)!
    const project = await listing()
    assert.equal(project.summary.currentSchemaRevisionId, revisionB)
    assert.equal(project.summary.phase, 'pilot')
    assert.equal(project.summary.extractedSourceDocumentCount, 0)
    assert.equal(project.summary.reviewedSourceDocumentCount, 0)
    const selected = project.templateSummaries!.find(s => s.extractionSchemaId === SCHEMA)!
    assert.equal(selected.summary.phase, 'review')
    assert.equal(selected.summary.reviewedSourceDocumentCount, 1)
    assert.equal(selected.summary.pendingExtractionSourceDocumentCount, 0)
    const reopened = await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT, undefined, SCHEMA)
    assert.equal(reopened!.extractionSchema!.schemaRevisionId, REVISION_1)
    assert.equal((await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT, undefined, 'foreign'))!.extractionSchema!.schemaRevisionId, revisionB)
    // The same run adopts another revision. Both cuts must stay in the export index.
    tables.Selection = [{ id: 'original', extractionId: run, schemaRevisionId: REVISION_1 },
      { id: 'adopted', extractionId: run, schemaRevisionId: revisionB }]
    tables.Snapshot = [{ extractionId: run, version: 1, selectionId: 'original' },
      { extractionId: run, version: 2, selectionId: 'adopted' }]
    tables.Head[0].selectionId = 'adopted'
    tables.Head[0].snapshotVersion = 2
    tables.Finalization.push({ extractionId: run, snapshotVersion: 2, feedbackVersion: 2, createdAt: new Date('2026-08-06') })
    const cuts = (await store.listLatestExtractions(PROJECT))!.reviewedExtractions
    assert.deepEqual(cuts.map(c => [c.schemaRevisionId, c.review?.snapshotVersion]).sort(), [[REVISION_1, 1], [revisionB, 2]].sort())
    const adopted = await listing()
    assert.equal(adopted.summary.reviewedSourceDocumentCount, 1)
    assert.equal(adopted.summary.exportableSourceDocumentCount, 1)
    const previous = adopted.templateSummaries!.find(s => s.extractionSchemaId === SCHEMA)!
    assert.equal(previous.summary.reviewedSourceDocumentCount, 0)
    assert.equal(previous.summary.exportableSourceDocumentCount, 1)
  })

  it('summarizes extraction, review, and staleness from the latest Extraction', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const representations = database.tables.SourceRepresentationRevision
    // The fixture document's two representations become revisions 1 and 2.
    representations[0].revisionNumber = 1
    representations[1].revisionNumber = 2
    const currentRepresentation = representations[1].id as string

    // A Schema Revision with no Extraction yet: the pilot is next.
    const before = await store.listProjectContexts(20)
    assert.equal(
      before.find((item) => item.projectContextId === PROJECT)?.summary.phase,
      'pilot',
    )

    database.tables.Extraction = [
      {
        id: '51000000-0000-4000-8006-000000000001',
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: currentRepresentation,
        batchExtractionId: null,
        schemaRevisionId: REVISION_1,
        createdAt: new Date('2026-08-03T10:00:00Z'),
      },
      // A durable Extraction that is still processing has not completed an extraction yet.
      {
        id: '51000000-0000-4000-8006-000000000002',
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: representations[0].id,
        batchExtractionId: null,
        schemaRevisionId: REVISION_1,
        createdAt: new Date('2026-08-03T11:00:00Z'),
      },
      // A public row without a live durable head is no Extraction a summary counts.
      {
        id: '51000000-0000-4000-8006-000000000099',
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: currentRepresentation,
        batchExtractionId: null,
        createdAt: new Date('2026-08-03T12:00:00Z'),
      },
    ]
    database.tables.Head = [
      { id: '51000000-0000-4000-8006-000000000001', acknowledgement: 'COMPLETED', snapshotVersion: 1, deleted: false },
      { id: '51000000-0000-4000-8006-000000000002', acknowledgement: 'RUNNING', deleted: false },
    ]
    database.tables.Finalization = []
    const extracted = await store.listProjectContexts(20)
    const extractedSummary = extracted.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(extractedSummary?.phase, 'pilot')
    assert.equal(extractedSummary?.extractionCount, 1)
    assert.equal(extractedSummary?.extractedSourceDocumentCount, 1)
    assert.equal(extractedSummary?.reviewedSourceDocumentCount, 0)
    assert.equal(extractedSummary?.staleSourceDocumentCount, 0)
    assert.deepEqual(
      extractedSummary?.lastActivityAt,
      new Date('2026-08-03T10:00:00Z'),
    )

    // A finalized review of one of its cuts completes the pilot and moves review activity forward.
    database.tables.Finalization.push({ extractionId: '51000000-0000-4000-8006-000000000001', snapshotVersion: 1, feedbackVersion: 2,
      createdAt: new Date('2026-08-04T10:00:00Z') })
    const pilot = { extractionId: '51000000-0000-4000-8006-000000000001', version: 1 }
    const saved = { processing: 'saved', schemaRevisionId: REVISION_1 }
    for (const values of [[], [{ ...saved, processing: 'absent' }], [{ ...saved, lineage: ['native-empty-reconciled'] }],
      [saved, { ...saved, schemaRevisionId: 'another' }]]) {
      database.tables.Snapshot = [{ ...pilot, values }]
      const summary = (await store.listProjectContexts(20)).find(row => row.projectContextId === PROJECT)!.summary
      assert.equal(summary.phase, 'pilot')
      assert.equal(summary.currentSchemaRevisionReviewed, false)
    }
    database.tables.Snapshot = [{ ...pilot, values: [saved] }]
    const reviewed = await store.listProjectContexts(20)
    const reviewedSummary = reviewed.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(reviewedSummary?.phase, 'approve')
    assert.equal(reviewedSummary?.reviewedSourceDocumentCount, 1)
    assert.equal(reviewedSummary?.currentSchemaRevisionReviewed, true)
    assert.deepEqual(
      reviewedSummary?.lastActivityAt,
      new Date('2026-08-04T10:00:00Z'),
    )
    // Each document's latest Extraction is the one the summary counts, with its finalized cut, and only the owner reads
    // it. The document shows its newest, the one still processing.
    const latest = async () => {
      const read = (await store.listLatestExtractions(PROJECT))!
      return [read.extractions.map(({ sourceDocumentId, extractionId, completed, review }) => [sourceDocumentId, extractionId, completed, review]),
        read.newestExtractionIds, read.reviewedExtractions.map(({ extractionId, review }) => [extractionId, review])]
    }
    const newestReview = [['51000000-0000-4000-8006-000000000001', { snapshotVersion: 1, feedbackVersion: 2 }]]
    assert.deepEqual(await latest(), [[[DOCUMENT, '51000000-0000-4000-8006-000000000001', true, { snapshotVersion: 1, feedbackVersion: 2 }]],
      ['51000000-0000-4000-8006-000000000002'], newestReview])
    assert.equal(await createResearcherProjectStore(RESEARCHER_B, database as never).listLatestExtractions(PROJECT), null)

    const id = database.tables.Extraction[0]!.id
    database.tables.Correction = [{ id: 'change', extractionId: id, snapshotVersion: 1, feedbackVersion: 3 }]
    const changed = (await store.listProjectContexts(20)).find(row => row.projectContextId === PROJECT)!.summary
    assert.equal(changed.reviewedSourceDocumentCount, 0)
    assert.equal(changed.exportableSourceDocumentCount, 1)
    assert.equal(changed.currentSchemaRevisionReviewed, false)
    assert.equal(changed.phase, 'pilot')
    assert.equal((await store.listLatestExtractions(PROJECT))!.extractions[0]!.review, null)
    assert.deepEqual((await latest())[2], newestReview)
    database.tables.Correction = []

    // A newer unpublished-for-review Extraction supersedes the reviewed one:
    // the Source Document no longer reads as reviewed, but the pilot stays done.
    database.tables.Extraction.push({
      id: '51000000-0000-4000-8006-000000000003',
      sourceDocumentId: DOCUMENT,
      sourceRepresentationRevisionId: currentRepresentation,
      schemaRevisionId: REVISION_1,
      createdAt: new Date('2026-08-05T10:00:00Z'),
    })
    database.tables.Head.push({
      id: '51000000-0000-4000-8006-000000000003',
      acknowledgement: 'COMPLETED',
      deleted: false,
    })
    const rerun = await store.listProjectContexts(20)
    const rerunSummary = rerun.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(rerunSummary?.phase, 'approve')
    assert.equal(rerunSummary?.reviewedSourceDocumentCount, 0)
    assert.equal(rerunSummary?.exportableSourceDocumentCount, 1)
    // A newer run completed without review is the document's latest, but its newest review stays the one to export.
    assert.deepEqual(await latest(), [[[DOCUMENT, '51000000-0000-4000-8006-000000000003', true, null]], ['51000000-0000-4000-8006-000000000003'], newestReview])
    const anotherTemplate = '51000000-0000-4000-8004-000000000044'
    const second = database.tables.Extraction.at(-1)!
    second.schemaRevisionId = anotherTemplate
    database.tables.Finalization.push({ extractionId: second.id, snapshotVersion: 1, feedbackVersion: 4, createdAt: new Date('2026-08-06T10:00:00Z') })
    const { reviewedExtractions: reviewedTemplates, extractions: liveTemplates, newestExtractionIds } = (await store.listLatestExtractions(PROJECT))!
    assert.equal(newestExtractionIds.length, 2, 'the latest attempt of each template stays reachable')
    assert.ok(newestExtractionIds.includes(second.id as string))
    assert.deepEqual(liveTemplates.map(row => row.schemaRevisionId).sort(), [REVISION_1, anotherTemplate].sort())
    assert.deepEqual(reviewedTemplates.map(row => row.schemaRevisionId).sort(), [REVISION_1, anotherTemplate].sort())
    database.tables.Finalization.pop()
    second.schemaRevisionId = REVISION_1

    // A newer current representation than the latest Extraction's pin is
    // exactly what makes the Source Document stale.
    representations.push({
      id: '51000000-0000-4000-8002-000000000009',
      sourceDocumentId: DOCUMENT,
      revisionNumber: 3,
      artifactReference: 'f'.repeat(64),
      artifactSha256: 'f'.repeat(64),
    })
    const stale = await store.listProjectContexts(20)
    const staleSummary = stale.find((item) => item.projectContextId === PROJECT)?.summary
    assert.equal(staleSummary?.staleSourceDocumentCount, 1)
    assert.equal(staleSummary?.pendingExtractionSourceDocumentCount, 1)
  })

  it('requires a pilot of a new unapproved revision and counts its remaining work', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const currentRepresentation =
      database.tables.SourceRepresentationRevision[0].id as string
    const extractionId = '51000000-0000-4000-8006-000000000011'
    database.tables.Extraction = [
      {
        id: extractionId,
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: currentRepresentation,
        schemaRevisionId: REVISION_1,
        createdAt: new Date('2026-08-03T10:00:00Z'),
      },
    ]
    // The pilot's review is a finalized native cut of a completed extraction.
    database.tables.Head.push({
      id: extractionId,
      projectId: PROJECT,
      sourceRevisionId: currentRepresentation,
      snapshotVersion: 1,
      acknowledgement: 'COMPLETED',
      deleted: false,
    })
    database.tables.Snapshot = [{ extractionId, version: 1, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] }]
    database.tables.Finalization.push({
      id: 'finalization-11',
      extractionId,
      snapshotVersion: 1,
      createdAt: new Date('2026-08-04T10:00:00Z'),
    })
    const reviewedSummary = (await store.listProjectContexts(20)).find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(reviewedSummary?.phase, 'approve')
    assert.equal(reviewedSummary?.currentSchemaRevisionId, REVISION_1)
    assert.equal(reviewedSummary?.pendingExtractionSourceDocumentCount, 0)
    // Editing the schema appends a new, unstabilised Revision. The reviewed
    // pilot belongs to the old Revision. The document now
    // waits for an Extraction on the new one.
    database.tables.SchemaRevision.push({
      id: '51000000-0000-4000-8004-000000000011',
      extractionSchemaId: SCHEMA,
      revisionNumber: 2,
      origin: 'RESEARCHER_EDIT',
      schemaTree: nodes('site'),
      stabilisedAt: null,
      createdAt: new Date('2026-08-05T10:00:00Z'),
    })
    const revised = await store.listProjectContexts(20)
    const revisedSummary = revised.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(revisedSummary?.phase, 'pilot')
    assert.equal(revisedSummary?.currentSchemaRevisionId, '51000000-0000-4000-8004-000000000011')
    assert.equal(revisedSummary?.schemaStabilised, false)
    assert.equal(revisedSummary?.currentSchemaRevisionReviewed, false)
    assert.equal(revisedSummary?.pendingExtractionSourceDocumentCount, 1)
    assert.equal(revisedSummary?.exportableSourceDocumentCount, 0)
    assert.equal(revisedSummary?.hasStabilisedSibling, false)
    database.tables.Finalization = []
    const afterEdit = async () => (await store.listProjectContexts()).find(row => row.projectContextId === PROJECT)!.summary
    assert.equal((await afterEdit()).extractedSourceDocumentCount, 0, 'an old unreviewed single is not a new trial')
    database.tables.SchemaRevision[0].stabilisedAt = new Date('2026-08-04T11:00:00Z')
    const afterApproval = await afterEdit()
    assert.equal(afterApproval.hasStabilisedSibling, true)
    assert.equal(afterApproval.phase, 'approve')
  })

  it('moves from approve to batch to review on an approved revision and the Batch Extraction it unlocks', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const summary = async () =>
      (await store.listProjectContexts(20)).find((item) => item.projectContextId === PROJECT)?.summary
    const representation = database.tables.SourceRepresentationRevision[0].id as string
    const secondDocument = '51000000-0000-4000-8001-000000000031'
    const secondRepresentation = '51000000-0000-4000-8002-000000000031'
    database.tables.SourceDocument.push({ id: secondDocument, projectContextId: PROJECT })
    database.tables.SourceRepresentationRevision.push({
      id: secondRepresentation,
      sourceDocumentId: secondDocument,
      artifactReference: 'c'.repeat(64),
      artifactSha256: 'c'.repeat(64),
    })
    // The pilot: one reviewed Extraction of the first document on REVISION_1.
    const pilot = '51000000-0000-4000-8006-000000000031'
    database.tables.Extraction = [
      { id: pilot, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: representation,
        schemaRevisionId: REVISION_1, batchExtractionId: null, createdAt: new Date('2026-08-03T10:00:00Z') },
    ]
    database.tables.Head = [{ id: pilot, acknowledgement: 'COMPLETED', snapshotVersion: 1, deleted: false }]
    database.tables.Snapshot = [{ extractionId: pilot, version: 1, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] }]
    database.tables.Finalization = [{ extractionId: pilot, snapshotVersion: 1, feedbackVersion: 1, createdAt: new Date('2026-08-04T10:00:00Z') }]
    assert.equal((await summary())?.phase, 'approve')

    // Approved: the second document still waits for an Extraction on the approved revision.
    database.tables.SchemaRevision[0].stabilisedAt = new Date('2026-08-05T10:00:00Z')
    const approved = await summary()
    assert.equal(approved?.phase, 'batch')
    assert.equal(approved?.schemaStabilised, true)
    assert.equal(approved?.pendingExtractionSourceDocumentCount, 1)

    // A finished batch opened before the approval was the pilot, not the run the approval unlocked.
    const batch = (id: string, createdAt: string) => ({ id, projectContextId: PROJECT, schemaRevisionId: REVISION_1, createdAt: new Date(createdAt) })
    const member = (id: string, batchExtractionId: string, createdAt: string) => ({
      id, sourceDocumentId: secondDocument, sourceRepresentationRevisionId: secondRepresentation,
      schemaRevisionId: REVISION_1, batchExtractionId, createdAt: new Date(createdAt),
    })
    const pilotBatch = '51000000-0000-4000-8007-000000000031'
    database.tables.BatchExtraction = [batch(pilotBatch, '2026-08-02T09:00:00Z')]
    database.tables.Extraction.push(member('51000000-0000-4000-8006-000000000032', pilotBatch, '2026-08-02T09:00:00Z'))
    database.tables.Head.push({ id: '51000000-0000-4000-8006-000000000032', acknowledgement: 'FAILED', deleted: false })
    assert.equal((await summary())?.phase, 'batch')

    // The approved run is still going, then finishes: the collection waits for review.
    const approvedBatch = '51000000-0000-4000-8007-000000000032'
    const approvedMember = '51000000-0000-4000-8006-000000000033'
    database.tables.BatchExtraction.push(batch(approvedBatch, '2026-08-06T09:00:00Z'))
    database.tables.Extraction.push(member(approvedMember, approvedBatch, '2026-08-06T09:00:00Z'))
    database.tables.Head.push({ id: approvedMember, acknowledgement: 'RUNNING', deleted: false })
    assert.equal((await summary())?.phase, 'batch')
    database.tables.Head.at(-1)!.acknowledgement = 'COMPLETED'
    const finished = await summary()
    assert.equal(finished?.phase, 'review')
    assert.equal(finished?.pendingExtractionSourceDocumentCount, 0)
    assert.equal(finished?.extractedSourceDocumentCount, 2)
    assert.equal(finished?.reviewedSourceDocumentCount, 1)

    // A document added afterwards reopens the batch step.
    database.tables.SourceDocument.push({ id: '51000000-0000-4000-8001-000000000032', projectContextId: PROJECT })
    const added = await summary()
    assert.equal(added?.phase, 'batch')
    assert.equal(added?.pendingExtractionSourceDocumentCount, 1)

    // The piloted document deleted (its Extraction goes with it): the approval stands for the pilot, so the project
    // never asks for another one.
    database.tables.SourceDocument = database.tables.SourceDocument.filter((document) => document.id !== DOCUMENT)
    database.tables.Extraction = database.tables.Extraction.filter((extraction) => extraction.id !== pilot)
    const deleted = await summary()
    assert.equal(deleted?.reviewedSourceDocumentCount, 0)
    assert.equal(deleted?.phase, 'batch')
  })

  it('returns to pilot when the reviewed documents go before any approval', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const summary = async () =>
      (await store.listProjectContexts(20)).find((item) => item.projectContextId === PROJECT)?.summary
    const representation = database.tables.SourceRepresentationRevision[0].id as string
    const pilot = '51000000-0000-4000-8006-000000000041'
    database.tables.Extraction = [
      { id: pilot, sourceDocumentId: DOCUMENT, sourceRepresentationRevisionId: representation,
        schemaRevisionId: REVISION_1, batchExtractionId: null, createdAt: new Date('2026-08-03T10:00:00Z') },
    ]
    database.tables.Head = [{ id: pilot, acknowledgement: 'COMPLETED', snapshotVersion: 1, deleted: false }]
    database.tables.Snapshot = [{ extractionId: pilot, version: 1, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] }]
    database.tables.Finalization = [{ extractionId: pilot, snapshotVersion: 1, feedbackVersion: 1, createdAt: new Date('2026-08-04T10:00:00Z') }]
    assert.equal((await summary())?.phase, 'approve')
    database.tables.Extraction = []
    assert.equal((await summary())?.phase, 'pilot')
  })

  it('counts a finalized native review as the latest reviewed Extraction', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const representation =
      database.tables.SourceRepresentationRevision[0].id as string
    const extractionId = '51000000-0000-4000-8006-000000000021'
    database.tables.Extraction = [
      {
        id: extractionId,
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: representation,
        schemaRevisionId: REVISION_1,
        createdAt: new Date('2026-08-03T10:00:00Z'),
      },
    ]
    database.tables.Head.push({
      id: extractionId,
      projectId: PROJECT,
      sourceRevisionId: representation,
      snapshotVersion: 1,
      deleted: false,
    })
    database.tables.Snapshot = [{ extractionId, version: 1, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] }]
    database.tables.Finalization.push({
      id: 'finalization-1',
      extractionId,
      snapshotVersion: 1,
      createdAt: new Date('2026-08-04T10:00:00Z'),
    })
    const summary = (await store.listProjectContexts(20)).find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(summary?.phase, 'approve')
    assert.equal(summary?.extractedSourceDocumentCount, 1)
    assert.equal(summary?.reviewedSourceDocumentCount, 1)
  })

  it('reports the open Batch Extraction with member progress from its durable heads, without reading DBOS', async () => {
    const database = fakeDatabase()
    const asked: (readonly string[])[] = []
    const store = createResearcherProjectStore(RESEARCHER_A, database as never, {
      workflowStatuses: async (ids) => {
        asked.push(ids)
        return new Map()
      },
    })
    const batchId = '51000000-0000-4000-8007-000000000001'
    const member = (index: number) => ({
      id: `51000000-0000-4000-8006-00000000010${index}`,
      batchExtractionId: batchId,
      schemaRevisionId: REVISION_1,
      // Every member belongs to this project.
      sourceDocumentId: index === 1 ? DOCUMENT : `51000000-0000-4000-8001-00000000010${index}`,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000001',
      createdAt: new Date('2026-08-05T08:30:00Z'),
    })
    for (let i = 2; i <= 5; i++)
      database.tables.SourceDocument.push({ id: member(i).sourceDocumentId, projectContextId: PROJECT })
    const head = (index: number, acknowledgement: string) => ({ id: member(index).id, acknowledgement, deleted: false,
      intent: acknowledgement === 'PAUSED' ? 'PAUSE' : acknowledgement === 'STOPPED' ? 'STOP' : 'RUN' })
    database.tables.BatchExtraction = [
      {
        id: batchId,
        schemaRevisionId: REVISION_1,
        projectContextId: PROJECT,
        createdAt: new Date('2026-08-05T09:00:00Z'),
      },
    ]
    database.tables.Extraction = [member(1), member(2), member(3), member(4), member(5)]
    // Completed, failed and stopped members are finished; paused and queued ones are not.
    database.tables.Head = [head(1, 'COMPLETED'), head(2, 'FAILED'), head(3, 'STOPPED'), head(4, 'PAUSED'), head(5, 'QUEUED')]
    database.tables.Finalization = []

    const running = await store.listProjectContexts(20)
    assert.deepEqual(
      running.find((item) => item.projectContextId === PROJECT)?.summary
        .runningBatch,
      { batchExtractionId: '51000000-0000-4000-8007-000000000001', completedMemberCount: 3, memberCount: 5 },
    )
    assert.deepEqual(asked, [])
    // Only the completed member is an extracted Source Document.
    assert.equal(
      running.find((item) => item.projectContextId === PROJECT)?.summary
        .extractionCount,
      1,
    )

    // Both batches are still running. The last one admitted is shown even when the clock is behind.
    const another = '51000000-0000-4000-8007-000000000002'
    database.tables.BatchExtraction[0].admissionOrder = 1n
    database.tables.BatchExtraction.push({ ...database.tables.BatchExtraction[0], id: another,
      admissionOrder: 2n, createdAt: new Date('2026-08-05T08:00:00Z') })
    database.tables.Extraction.push({ ...member(6), sourceDocumentId: DOCUMENT, batchExtractionId: another })
    database.tables.Head.push(head(6, 'QUEUED'))
    const overlap = (await store.listProjectContexts(20)).find(item => item.projectContextId === PROJECT)
    assert.equal(overlap?.summary.runningBatch?.batchExtractionId, another)
    const lead = async () => (await store.listProjectContexts(20)).find(item => item.projectContextId === PROJECT)?.summary.runningBatch
    database.tables.Head[5] = { ...head(6, 'RUNNING'), intent: 'PAUSE' }
    assert.equal((await lead())?.batchExtractionId, batchId)
    database.tables.Head[5] = head(6, 'PAUSED')
    database.tables.Head[4] = head(5, 'PAUSED')
    assert.deepEqual(await lead(), { batchExtractionId: another, completedMemberCount: 0, memberCount: 1, paused: true })
    database.tables.Head[5] = { ...head(6, 'RUNNING'), intent: 'STOP' }
    assert.deepEqual(await lead(), { batchExtractionId: batchId, completedMemberCount: 3, memberCount: 5, paused: true })
    database.tables.Head[5] = head(6, 'STOPPED')
    // A finished batch stops reporting progress but remains activity.
    database.tables.Head = database.tables.Head.map((row) => ({ ...row, acknowledgement: row.acknowledgement === 'PAUSED' || row.acknowledgement === 'QUEUED' ? 'COMPLETED' : row.acknowledgement }))
    const finished = await store.listProjectContexts(20)
    const finishedSummary = finished.find(
      (item) => item.projectContextId === PROJECT,
    )?.summary
    assert.equal(finishedSummary?.runningBatch, null)
    assert.deepEqual(
      finishedSummary?.lastActivityAt,
      new Date('2026-08-05T09:00:00Z'),
    )
  })

  it('requires workflow status only while a Batch Schema Suggestion is unsettled', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const suggestionId = '51000000-0000-4000-8005-000000000001'
    database.tables.BatchSchemaSuggestion = [{
      id: suggestionId, projectContextId: PROJECT, selectionKey: 'selection', attempt: 1,
      outcome: null, failure: null, phase: 'READY', proposal: null, coverage: null,
      draft: null, draftVersion: 1, confirmedSchemaRevisionId: null, batchExtractionId: null,
      createdAt: new Date('2026-08-02T09:00:00Z'),
    }]
    await assert.rejects(store.getBatchSchemaSuggestion(PROJECT, suggestionId), /given no workflowStatuses/)
    database.tables.BatchSchemaSuggestion[0]!.outcome = 'FAILED'
    const settled = await store.getBatchSchemaSuggestion(PROJECT, suggestionId)
    assert.equal(settled?.executionStatus, 'FAILED')
  })

  it('counts a finalized stopped or failed Extraction as extracted and reviewed', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    database.tables.SourceRepresentationRevision[0].revisionNumber = 1
    database.tables.SourceRepresentationRevision[1].revisionNumber = 2
    database.tables.Extraction = [
      {
        id: '51000000-0000-4000-8006-000000000001',
        sourceDocumentId: DOCUMENT,
        sourceRepresentationRevisionId: database.tables.SourceRepresentationRevision[1].id,
        schemaRevisionId: REVISION_1,
        batchExtractionId: null,
        createdAt: new Date('2026-08-03T10:00:00Z'),
      },
    ]
    const extractionId = database.tables.Extraction[0]!.id
    database.tables.Head = [{ id: extractionId, acknowledgement: 'STOPPED', snapshotVersion: 1, deleted: false }]
    database.tables.Snapshot = [{ extractionId, version: 1, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] }]
    database.tables.Finalization = [{ extractionId, snapshotVersion: 1, feedbackVersion: 1, createdAt: new Date('2026-08-04T10:00:00Z') }]

    const summary = (await store.listProjectContexts(20)).find((item) => item.projectContextId === PROJECT)?.summary
    assert.equal(summary?.phase, 'approve')
    assert.equal(summary?.reviewedSourceDocumentCount, 1)
    // Reviewed stays a subset of extracted ("N of M reviewed").
    assert.equal(summary?.extractionCount, 1)
    assert.equal(summary?.extractedSourceDocumentCount, 1)
    assert.deepEqual(summary?.lastActivityAt, new Date('2026-08-04T10:00:00Z'))
    const kinds = (await store.listRecentActivity(10)).map((event) => event.kind)
    assert.ok(kinds.includes('review_decisions_stored'))
    assert.ok(kinds.includes('extraction_appended'))

    // Without a finalization a stopped Extraction is neither extracted nor reviewed.
    database.tables.Finalization = []
    const unreviewed = (await store.listProjectContexts(20)).find((item) => item.projectContextId === PROJECT)?.summary
    assert.equal(unreviewed?.extractedSourceDocumentCount, 0)
    assert.equal(unreviewed?.reviewedSourceDocumentCount, 0)
    database.tables.Finalization = [{ extractionId: '51000000-0000-4000-8006-000000000001', createdAt: new Date('2026-08-04T10:00:00Z') }]

    // A tombstoned head is no Extraction, whatever its finalizations.
    database.tables.Head[0].deleted = true
    const deleted = (await store.listProjectContexts(20)).find((item) => item.projectContextId === PROJECT)?.summary
    assert.equal(deleted?.reviewedSourceDocumentCount, 0)
  })

  it('keeps completed work in extracted totals after Stop or adopting new inputs', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const id = '51000000-0000-4000-8006-000000000001'
    database.tables.Extraction = [{ id, sourceDocumentId: DOCUMENT, schemaRevisionId: REVISION_1,
      sourceRepresentationRevisionId: database.tables.SourceRepresentationRevision[1].id,
      batchExtractionId: null, createdAt: new Date('2026-08-03T10:00:00Z') }]
    database.tables.Attempt = [{ extractionId: id, outcome: 'COMPLETED' }]
    database.tables.Finalization = []
    for (const acknowledgement of ['COMPLETED', 'STOPPED', 'PAUSED', 'RUNNING', 'FAILED']) {
      database.tables.Head = [{ id, acknowledgement, deleted: false }]
      const summary = (await store.listProjectContexts(20)).find(item => item.projectContextId === PROJECT)?.summary
      assert.equal(summary?.extractionCount, 1, acknowledgement)
      assert.equal(summary?.extractedSourceDocumentCount, 1, acknowledgement)
      assert.equal(summary?.reviewedSourceDocumentCount, 0, acknowledgement)
      assert.ok((await store.listRecentActivity(10)).some(event => event.kind === 'extraction_appended'), acknowledgement)
    }
    database.tables.Head[0].deleted = true
    const deleted = (await store.listProjectContexts(20)).find(item => item.projectContextId === PROJECT)?.summary
    assert.equal(deleted?.extractedSourceDocumentCount, 0)
  })

  it('counts an earlier completion until its exact result is reviewed, without approving the replacement template', async () => {
    const database = fakeDatabase()
    const { tables } = database
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const run = '51000000-0000-4000-8006-000000000033'
    const templateB = '51000000-0000-4000-8003-000000000033'
    const revisionB = '51000000-0000-4000-8004-000000000033'
    tables.ExtractionSchema.push({ id: templateB, projectContextId: PROJECT, name: 'Other', createdAt: new Date('2026-08-03') })
    tables.SchemaRevision.push({ ...tables.SchemaRevision[0], id: revisionB, extractionSchemaId: templateB })
    tables.SchemaRevision[0].stabilisedAt = new Date('2026-08-04')
    tables.Extraction = [{ id: run, sourceDocumentId: DOCUMENT, schemaRevisionId: REVISION_1,
      sourceRepresentationRevisionId: tables.SourceRepresentationRevision[0].id, createdAt: new Date('2026-08-05') }]
    tables.Selection = [{ id: 'a', extractionId: run, schemaRevisionId: REVISION_1 },
      { id: 'b', extractionId: run, schemaRevisionId: revisionB }]
    tables.Head = [{ id: run, selectionId: 'b', snapshotVersion: 3, acknowledgement: 'PAUSED', deleted: false }]
    tables.Attempt = [{ extractionId: run, selectionId: 'a', outcome: 'COMPLETED' }]
    tables.Snapshot = [{ id: 'early', extractionId: run, selectionId: 'a', version: 1, values: [] },
      { id: 'last', extractionId: run, selectionId: 'a', version: 2, values: [{ processing: 'saved', schemaRevisionId: REVISION_1 }] },
      { id: 'next', extractionId: run, selectionId: 'b', version: 3, values: [] }]
    const status = async (id: string) => (await store.listProjectContexts()).find(p => p.projectContextId === PROJECT)!
      .templateSummaries!.find(s => s.extractionSchemaId === id)!.summary
    const coverage = async () => (await store.listLatestExtractions(PROJECT))!.coveredSourceRevisions!
    const before = await status(SCHEMA)
    assert.equal(before.pendingExtractionSourceDocumentCount, 0)
    assert.equal(before.extractedSourceDocumentCount, 1)
    assert.equal(before.reviewedSourceDocumentCount, 0)
    assert.deepEqual((await coverage())[0]?.earlierResult, { extractionId: run, snapshotVersion: 2, reviewed: false })
    tables.Finalization = [{ extractionId: run, snapshotVersion: 1, feedbackVersion: 1, createdAt: new Date('2026-08-06') }]
    assert.equal((await status(SCHEMA)).reviewedSourceDocumentCount, 0)
    tables.Finalization.push({ extractionId: run, snapshotVersion: 2, feedbackVersion: 2, createdAt: new Date('2026-08-07') })
    assert.equal((await status(SCHEMA)).reviewedSourceDocumentCount, 1)
    assert.equal((await status(templateB)).currentSchemaRevisionReviewed, false)
    assert.equal((await status(templateB)).pendingExtractionSourceDocumentCount, 1)
    assert.equal((await coverage())[0]?.earlierResult?.reviewed, true)
    assert.deepEqual((await store.listLatestExtractions(PROJECT))!.extractions, [])
    tables.Correction = [{ id: 'cell-b', extractionId: run, snapshotVersion: 3, feedbackVersion: 3,
      decision: { action: 'APPROVED', approvedCells: [['title']] } }]
    assert.equal((await status(SCHEMA)).reviewedSourceDocumentCount, 1)
    tables.Correction.push({ id: 'edit-a', extractionId: run, snapshotVersion: 2, feedbackVersion: 4,
      decision: { action: 'EDITED', value: 'Revised' } })
    const changed = await status(SCHEMA)
    assert.equal(changed.reviewedSourceDocumentCount, 0)
    assert.equal(changed.exportableSourceDocumentCount, 1)
    assert.equal(changed.pendingExtractionSourceDocumentCount, 0)
    assert.equal((await coverage())[0]?.earlierResult?.reviewed, false)
    assert.deepEqual((await store.listLatestExtractions(PROJECT))!.reviewedExtractions[0]?.review,
      { snapshotVersion: 2, feedbackVersion: 2 })
    tables.Finalization[0].finalizationOrder = 1n
    tables.Finalization[1].finalizationOrder = 2n
    tables.Finalization.push({ extractionId: run, snapshotVersion: 2, feedbackVersion: 4,
      finalizationOrder: 3n, createdAt: new Date('2026-08-05') })
    assert.deepEqual((await store.listLatestExtractions(PROJECT))!.reviewedExtractions[0]?.review,
      { snapshotVersion: 2, feedbackVersion: 4 })
    assert.equal((await status(SCHEMA)).reviewedSourceDocumentCount, 1)
    assert.equal((await coverage())[0]?.earlierResult?.reviewed, true)
    const previousB = '51000000-0000-4000-8006-000000000034'
    tables.Extraction.push({ ...tables.Extraction[0], id: previousB, schemaRevisionId: revisionB, createdAt: new Date('2026-08-03') })
    tables.Head.push({ id: previousB, selectionId: 'original-b', snapshotVersion: 1, acknowledgement: 'COMPLETED', deleted: false })
    assert.equal((await status(templateB)).extractedSourceDocumentCount, 1)
    assert.equal((await store.listLatestExtractions(PROJECT))!.extractions[0]?.extractionId, previousB)
    tables.Extraction.pop()
    tables.Head.pop()
    tables.Finalization = []
    tables.Snapshot[1].values = []
    assert.equal((await status(SCHEMA)).pendingExtractionSourceDocumentCount, 1)
    assert.deepEqual(await coverage(), [])
    tables.Head[0].snapshotVersion = 0
    tables.Head[0].acknowledgement = 'COMPLETED'
    assert.deepEqual(await coverage(), [])
  })

  it('lists persisted activity newest first, bounded, across owned projects only', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    database.tables.Extraction = [
      {
        id: '51000000-0000-4000-8006-000000000001',
        sourceDocumentId: DOCUMENT,
        batchExtractionId: null,
        createdAt: new Date('2026-08-03T10:00:00Z'),
      },
      // A foreign researcher's Extraction never surfaces.
      {
        id: '51000000-0000-4000-8006-000000000002',
        sourceDocumentId: OTHER_DOCUMENT,
        batchExtractionId: null,
        createdAt: new Date('2026-08-06T10:00:00Z'),
      },
      // Nor does a durable Extraction that has not completed yet.
      {
        id: '51000000-0000-4000-8006-000000000003',
        sourceDocumentId: DOCUMENT,
        batchExtractionId: null,
        createdAt: new Date('2026-08-07T10:00:00Z'),
      },
    ]
    database.tables.Head = [
      { id: '51000000-0000-4000-8006-000000000001', acknowledgement: 'COMPLETED', deleted: false },
      { id: '51000000-0000-4000-8006-000000000002', acknowledgement: 'COMPLETED', deleted: false },
      { id: '51000000-0000-4000-8006-000000000003', acknowledgement: 'PAUSED', deleted: false },
    ]
    database.tables.Finalization = [{ extractionId: '51000000-0000-4000-8006-000000000001', createdAt: new Date('2026-08-05T10:00:00Z') }]
    database.tables.BatchExtraction = [
      {
        id: '51000000-0000-4000-8007-000000000001',
        projectContextId: PROJECT,
        executionStatus: 'COMPLETED',
        createdAt: new Date('2026-08-04T10:00:00Z'),
      },
    ]

    const events = await store.listRecentActivity(3)

    // SchemaRevision fixture (2026-08-01T12:00) is oldest and bounded away.
    assert.deepEqual(
      events.map(({ kind, occurredAt }) => ({ kind, occurredAt })),
      [
        {
          kind: 'review_decisions_stored',
          occurredAt: new Date('2026-08-05T10:00:00Z'),
        },
        {
          kind: 'batch_extraction_opened',
          occurredAt: new Date('2026-08-04T10:00:00Z'),
        },
        {
          kind: 'extraction_appended',
          occurredAt: new Date('2026-08-03T10:00:00Z'),
        },
      ],
    )
    assert.ok(
      events.every(
        (event) =>
          event.projectContextId === PROJECT &&
          event.projectContextName === 'Elmbrooke, TAK 9355',
      ),
    )
    // The Schema Revision event surfaces once the bound allows it.
    assert.equal(
      (await store.listRecentActivity(10)).at(-1)?.kind,
      'schema_revision_appended',
    )
  })

  it('lists all owned projects without a limit, including projects beyond the twentieth', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    for (let index = 0; index < 49; index++) await store.createProjectContext(`Project ${index}`)
    const projects = await store.listProjectContexts()
    assert.equal(projects.length, 51)
    assert.ok(projects.some(project => project.projectContextId === PROJECT))
    assert.ok(projects.every(project => project.projectContextId !== OTHER_PROJECT))
    assert.equal((await store.listProjectContexts(20)).length, 20)
  })

  it('scopes project, document, and representation reads to one account', async () => {
    const database = fakeDatabase()
    const storeA = createResearcherProjectStore(RESEARCHER_A, database as never)
    const storeB = createResearcherProjectStore(RESEARCHER_B, database as never)
    const ownRepresentation = '51000000-0000-4000-8002-000000000001'
    const foreignRepresentation = '51000000-0000-4000-8002-000000000003'

    assert.deepEqual(
      (await storeA.listProjectContexts(20)).map(
        ({ projectContextId, sourceDocumentCount }) => ({
          projectContextId,
          sourceDocumentCount,
        }),
      ),
      [
        { projectContextId: EMPTY_PROJECT, sourceDocumentCount: 0 },
        { projectContextId: PROJECT, sourceDocumentCount: 1 },
      ],
    )
    assert.equal(
      await storeA.getProjectContextWithDocuments(OTHER_PROJECT),
      null,
    )
    assert.equal(
      await storeA.getDocumentReopenSnapshot(OTHER_PROJECT, OTHER_DOCUMENT),
      null,
    )
    database.tables.SchemaRevision.push({
      id: FOREIGN_REVISION,
      extractionSchemaId: '51000000-0000-4000-8003-000000000002',
      revisionNumber: 1,
      origin: 'RESEARCHER_EDIT',
      schemaTree: nodes('foreign-secret'),
      createdAt: new Date('2026-08-01T12:00:00Z'),
    })
    const foreignPinnedSchema = await storeA.getDocumentReopenSnapshot(
      PROJECT,
      DOCUMENT,
      {
        sourceRepresentationRevisionId: ownRepresentation,
        schemaRevisionId: FOREIGN_REVISION,
      },
    )
    assert.equal(
      foreignPinnedSchema?.extractionSchema?.extractionSchemaId,
      SCHEMA,
    )
    assert.notDeepEqual(
      foreignPinnedSchema?.extractionSchema?.schemaTree,
      nodes('foreign-secret'),
    )
    assert.deepEqual(
      await storeA.getSourceRepresentation(PROJECT, ownRepresentation),
      { artifactReference: OWN_PACKAGE, artifactSha256: OWN_PACKAGE, sourceDocumentId: DOCUMENT },
    )
    assert.equal(
      await storeA.getSourceRepresentation(PROJECT, foreignRepresentation),
      null,
    )
    assert.deepEqual(
      await storeB.getSourceRepresentation(
        OTHER_PROJECT,
        foreignRepresentation,
      ),
      { artifactReference: SHARED_PACKAGE, artifactSha256: SHARED_PACKAGE, sourceDocumentId: OTHER_DOCUMENT },
    )
  })

  it('deletes only owned research and removes packages only after their final reference', async () => {
    const database = fakeDatabase()
    const storeA = createResearcherProjectStore(RESEARCHER_A, database as never)
    const storeB = createResearcherProjectStore(RESEARCHER_B, database as never)
    const removed: string[] = []
    const originalRemove = canonicalPackageStore.remove
    canonicalPackageStore.remove = async (descriptor, isReferenced) => {
      if (await isReferenced()) return false
      removed.push(descriptor.artifactReference)
      return true
    }

    try {
      assert.equal(await storeA.deleteProjectContext(OTHER_PROJECT), false)
      assert.equal(await storeA.deleteProjectContext(PROJECT), true)
      assert.deepEqual(removed, [OWN_PACKAGE])
      assert.deepEqual(
        database.tables.ProjectContext.map((row) => row.id),
        [OTHER_PROJECT, EMPTY_PROJECT],
      )

      assert.equal(await storeB.deleteProjectContext(OTHER_PROJECT), true)
      assert.deepEqual(removed, [OWN_PACKAGE, SHARED_PACKAGE])
    } finally {
      canonicalPackageStore.remove = originalRemove
    }
  })

  it('reports whether any surviving revision pins a content-addressed package', async () => {
    const database = fakeDatabase()
    const references = createGarbageReferences(database as never)

    assert.equal(await references.packageIsReferenced(SHARED_PACKAGE), true)
    assert.equal(await references.packageIsReferenced('f'.repeat(64)), false)

    database.tables.SourceRepresentationRevision =
      database.tables.SourceRepresentationRevision.filter(
        (row) => row.artifactReference !== OWN_PACKAGE,
      )

    assert.equal(await references.packageIsReferenced(OWN_PACKAGE), false)
  })

  it('refuses to delete an unknown Project Context', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.equal(
      await store.deleteProjectContext('51000000-0000-4000-8000-000000000099'),
      false,
    )
    assert.equal(database.tables.ProjectContext.length, 3)
  })
})

describe('ResearcherProjectStore Source Document ingestion', () => {
  it('creates one Source Document and revision 1 together', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const result = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())

    assert.equal(result?.name, 'Elmbrooke.pdf')
    assert.equal(result?.revisionNumber, 1)
    assert.equal(result?.disposition, 'created')
    assert.equal(database.tables.SourceDocument.length, 3)
    assert.equal(database.tables.SourceRepresentationRevision.length, 4)
    assert.deepEqual(database.tables.SourceDocument.at(-1), {
      projectContextId: EMPTY_PROJECT,
      contentSha256: 'c'.repeat(64),
      mediaType: 'application/pdf',
      originalName: 'Elmbrooke.pdf',
      id: result?.sourceDocumentId,
      createdAt: result?.createdAt,
    })
    assert.deepEqual(database.tables.SourceRepresentationRevision.at(-1), {
      sourceDocumentId: result?.sourceDocumentId,
      revisionNumber: 1,
      artifactReference: 'd'.repeat(64),
      artifactSha256: 'd'.repeat(64),
      contractVersion: 'parsed_document.v2',
      preprocessId: `sha256:${'e'.repeat(64)}`,
      parserName: 'docling_pdf',
      parserVersion: '2.0.0',
      id: result?.sourceRepresentationId,
      createdAt: database.tables.SourceRepresentationRevision.at(-1)?.createdAt,
    })
  })

  it('does not make a package visible through a missing or foreign Project Context', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.equal(
      await store.ingestSourceDocument(
        OTHER_PROJECT,
        ingestion(),
      ),
      null,
    )
    assert.equal(database.tables.SourceDocument.length, 2)
    assert.equal(database.tables.SourceRepresentationRevision.length, 3)

    await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    assert.equal(
      await store.ingestSourceDocument(
        '51000000-0000-4000-8000-000000000099',
        ingestion(),
      ),
      null,
    )
  })

  it('rolls back the Source Document when its first representation fails', async () => {
    const database = fakeDatabase({ failRepresentationCreate: true })
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    await assert.rejects(
      store.ingestSourceDocument(EMPTY_PROJECT, ingestion()),
      /representation write failed/,
    )
    assert.equal(database.tables.SourceDocument.length, 2)
    assert.equal(database.tables.SourceRepresentationRevision.length, 3)
  })

  it('removes only its new Source Document when post-commit retention fails', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    await assert.rejects(
      store.ingestSourceDocument(
        EMPTY_PROJECT,
        ingestion({
          ensureRetained: async () => {
            throw new Error('package unavailable')
          },
        }),
      ),
      /package unavailable/,
    )
    assert.equal(database.tables.SourceDocument.length, 2)
    assert.equal(database.tables.SourceRepresentationRevision.length, 3)
  })

  it('returns the durable result when equal content is replayed with a different package', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const first = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    let retained: unknown
    const replay = await store.ingestSourceDocument(
      EMPTY_PROJECT,
      ingestion({
        artifactReference: 'f'.repeat(64),
        artifactSha256: 'f'.repeat(64),
        ensureRetained: async (descriptor: unknown) => {
          retained = descriptor
        },
      }),
    )

    assert.deepEqual(replay, { ...first, disposition: 'replayed' })
    assert.deepEqual(retained, {
      artifactReference: 'd'.repeat(64),
      artifactSha256: 'd'.repeat(64),
    })
    assert.equal(database.tables.SourceDocument.length, 3)
    assert.equal(database.tables.SourceRepresentationRevision.length, 4)
  })

  it('returns and reasserts a concurrent same-content winner as replayed', async () => {
    const racedDatabase = fakeDatabase({ raceOnContent: true })
    const race = createResearcherProjectStore(RESEARCHER_A, racedDatabase as never)
    let retained: unknown
    const winner = await race.ingestSourceDocument(
      EMPTY_PROJECT,
      ingestion({
        artifactReference: 'f'.repeat(64),
        artifactSha256: 'f'.repeat(64),
        ensureRetained: async (descriptor: unknown) => {
          retained = descriptor
        },
      }),
    )
    assert.equal(
      winner?.sourceDocumentId,
      '51000000-0000-4000-8001-000000000099',
    )
    assert.equal(
      winner?.sourceRepresentationId,
      '51000000-0000-4000-8002-000000000099',
    )
    assert.equal(winner?.disposition, 'replayed')
    assert.deepEqual(retained, {
      artifactReference: 'd'.repeat(64),
      artifactSha256: 'd'.repeat(64),
    })
    assert.equal(racedDatabase.tables.SourceDocument.length, 3)
    assert.equal(racedDatabase.tables.SourceRepresentationRevision.length, 4)
  })

  it('does not treat a unique violation on another constraint as a replay', async () => {
    const database = fakeDatabase({ otherUniqueViolation: true })
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    await assert.rejects(
      store.ingestSourceDocument(EMPTY_PROJECT, ingestion()),
      (error: { constraint?: string }) => error.constraint === 'sourceDocument_pkey',
    )
    assert.equal(database.tables.SourceDocument.length, 2)
  })

  it('returns the first durable identity and name for equal bytes under distinct names', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const first = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    const second = await store.ingestSourceDocument(
      EMPTY_PROJECT,
      ingestion({ originalName: 'renamed.pdf' }),
    )

    assert.deepEqual(second, { ...first, disposition: 'replayed' })
    assert.equal(second?.name, 'Elmbrooke.pdf')
    assert.equal(database.tables.SourceDocument.length, 3)
    assert.equal(database.tables.SourceRepresentationRevision.length, 4)
  })

  it('creates distinct documents for the same filename with different bytes', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const first = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    const second = await store.ingestSourceDocument(
      EMPTY_PROJECT,
      ingestion({ contentSha256: 'f'.repeat(64) }),
    )

    assert.notEqual(second?.sourceDocumentId, first?.sourceDocumentId)
    assert.equal(second?.name, first?.name)
    assert.equal(database.tables.SourceDocument.length, 4)
  })

  it('scopes identical content to each account-owned Project Context', async () => {
    const database = fakeDatabase()
    const storeA = createResearcherProjectStore(RESEARCHER_A, database as never)
    const storeB = createResearcherProjectStore(RESEARCHER_B, database as never)
    const first = await storeA.ingestSourceDocument(PROJECT, ingestion())
    const second = await storeB.ingestSourceDocument(
      OTHER_PROJECT,
      ingestion({
        artifactReference: 'e'.repeat(64),
        artifactSha256: 'e'.repeat(64),
      }),
    )

    assert.notEqual(first?.sourceDocumentId, second?.sourceDocumentId)
    assert.deepEqual(
      database.tables.SourceDocument.filter(
        (row) => row.contentSha256 === 'c'.repeat(64),
      ).map((row) => row.projectContextId),
      [PROJECT, OTHER_PROJECT],
    )
    assert.equal(
      await storeA.getSourceRepresentation(
        PROJECT,
        second?.sourceRepresentationId ?? '',
      ),
      null,
    )
    assert.deepEqual(
      await storeB.getSourceRepresentation(
        OTHER_PROJECT,
        second?.sourceRepresentationId ?? '',
      ),
      {
        artifactReference: 'e'.repeat(64),
        artifactSha256: 'e'.repeat(64),
        sourceDocumentId: second?.sourceDocumentId,
      },
    )
  })

  it('finds published content only in an owned Project Context', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    assert.equal(await store.findSourceDocumentByContent(EMPTY_PROJECT, 'c'.repeat(64)), null)
    const published = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    assert.ok(published)
    const { disposition: _disposition, ...document } = published

    assert.deepEqual(await store.findSourceDocumentByContent(EMPTY_PROJECT, 'c'.repeat(64)), document)
    assert.equal(await store.findSourceDocumentByContent(EMPTY_PROJECT, 'f'.repeat(64)), null)
    assert.equal(await store.findSourceDocumentByContent(PROJECT, 'c'.repeat(64)), null)
    assert.equal(
      await createResearcherProjectStore(RESEARCHER_B, database as never)
        .findSourceDocumentByContent(EMPTY_PROJECT, 'c'.repeat(64)),
      null,
    )
  })
})
describe('ResearcherProjectStore Schema Revisions', () => {
  it('lists project-owned Extraction Schemas with their Current Schema Revision', async () => {
    const store = createResearcherProjectStore(
      RESEARCHER_A,
      fakeDatabase() as never,
    )

    assert.deepEqual(await store.listExtractionSchemas(PROJECT, 20, 1), [])
    assert.deepEqual(await store.listExtractionSchemas(PROJECT, 20), [
      {
        extractionSchemaId: SCHEMA,
        name: 'Places',
        createdAt: new Date('2026-08-01T11:10:00Z'),
        currentRevision: {
          schemaRevisionId: REVISION_1,
          revisionNumber: 1,
          origin: 'suggestion',
          createdAt: new Date('2026-08-01T12:00:00Z'),
        },
      },
    ])
    assert.equal(
      await store.listExtractionSchemas(OTHER_PROJECT, 20),
      null,
    )
  })

  it('renames only a project-owned Extraction Schema with a durable bounded name', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.deepEqual(
      await store.renameExtractionSchema(PROJECT, SCHEMA, '  Historic places  '),
      {
        extractionSchemaId: SCHEMA,
        name: 'Historic places',
        createdAt: new Date('2026-08-01T11:10:00Z'),
      },
    )
    assert.equal(database.tables.ExtractionSchema[1].name, 'Other schema')
    assert.equal(
      await store.renameExtractionSchema(OTHER_PROJECT, SCHEMA, 'Not owned'),
      null,
    )
    await assert.rejects(
      store.renameExtractionSchema(PROJECT, SCHEMA, '   '),
      /1 to 512/,
    )
    assert.equal(database.tables.ExtractionSchema[0].name, 'Historic places')
  })

  // The automatic first name is fenced behind the name the schema was created with: once anything else renamed it, the
  // fenced rename changes nothing and answers the name as it stands. An unfenced (a researcher's) rename always applies.
  it('applies a fenced rename only while the schema still carries the expected name', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const places = {
      extractionSchemaId: SCHEMA,
      createdAt: new Date('2026-08-01T11:10:00Z'),
    }

    assert.deepEqual(
      await store.renameExtractionSchema(PROJECT, SCHEMA, 'Beretning', 'Extraction Template'),
      { ...places, name: 'Places' },
    )
    assert.equal(database.tables.ExtractionSchema[0].name, 'Places')
    assert.deepEqual(
      await store.renameExtractionSchema(PROJECT, SCHEMA, 'Beretning', '  Places  '),
      { ...places, name: 'Beretning' },
    )
    assert.equal(database.tables.ExtractionSchema[0].name, 'Beretning')
    assert.deepEqual(
      await store.renameExtractionSchema(PROJECT, SCHEMA, 'Custom'),
      { ...places, name: 'Custom' },
    )
    assert.equal(database.tables.ExtractionSchema[0].name, 'Custom')
    assert.equal(
      await store.renameExtractionSchema(PROJECT, '51000000-0000-4000-8003-000000000099', 'Unknown', 'Custom'),
      null,
    )
    assert.equal(
      await store.renameExtractionSchema(PROJECT, '51000000-0000-4000-8003-000000000002', 'Not here', 'Other schema'),
      null,
    )
    assert.equal(
      await store.renameExtractionSchema(OTHER_PROJECT, SCHEMA, 'Not owned', 'Custom'),
      null,
    )
    assert.equal(database.tables.ExtractionSchema[0].name, 'Custom')
    assert.equal(database.tables.ExtractionSchema[1].name, 'Other schema')
  })

  it('deletes only an owned Source Document without exposing package metadata', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.deepEqual(await store.deleteSourceDocument(PROJECT, DOCUMENT), { interruptedAttempts: [] })
    assert.deepEqual(
      database.tables.SourceDocument.map((row) => row.id),
      [OTHER_DOCUMENT],
    )
    assert.equal(
      await store.deleteSourceDocument(PROJECT, OTHER_DOCUMENT),
      null,
    )
  })

  it('creates the shared Extraction Schema and its initial suggestion revision atomically', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const result = await store.initializeSchemaRevision(
      EMPTY_PROJECT,
      nodes('site'),
    )

    assert.equal(result?.status, 'created')
    assert.deepEqual(result?.revision, {
      schemaRevisionId: '51000000-0000-4000-8004-000000000002',
      extractionSchemaId: result?.revision.extractionSchemaId,
      revisionNumber: 1,
      origin: 'suggestion',
      schemaTree: nodes('site'),
      recordScope: null,
      stabilisedAt: null,
      createdAt: new Date('2026-08-01T12:01:00Z'),
    })
    assert.equal(
      database.tables.ExtractionSchema.at(-1)?.id,
      result?.revision.extractionSchemaId,
    )
    assert.equal(database.tables.ExtractionSchema.length, 3)
    assert.equal(database.tables.SchemaRevision.length, 2)
  })

  it('appends one immutable researcher revision and returns its durable identity', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const result = await store.appendSchemaRevision(
      PROJECT,
      SCHEMA,
      1,
      nodes('year'),
    )

    assert.equal(result?.status, 'created')
    assert.deepEqual(result?.revision, {
      schemaRevisionId: '51000000-0000-4000-8004-000000000002',
      extractionSchemaId: SCHEMA,
      revisionNumber: 2,
      origin: 'researcher-edit',
      schemaTree: nodes('year'),
      recordScope: null,
      stabilisedAt: null,
      createdAt: new Date('2026-08-01T12:01:00Z'),
    })
    assert.equal(database.tables.SchemaRevision.length, 2)
  })

  it('rejects a stale expected revision without writing', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const result = await store.appendSchemaRevision(
      PROJECT,
      SCHEMA,
      0,
      nodes('stale'),
    )

    assert.deepEqual(result, {
      status: 'conflict',
      currentRevision: {
        schemaRevisionId: REVISION_1,
        extractionSchemaId: SCHEMA,
        revisionNumber: 1,
        origin: 'suggestion',
        schemaTree: nodes('site'),
        recordScope: null,
        stabilisedAt: null,
        createdAt: new Date('2026-08-01T12:00:00Z'),
      },
    })
    assert.equal(database.tables.SchemaRevision.length, 1)
  })

  it('maps a concurrent unique race to the winning head with no partial write', async () => {
    const database = fakeDatabase({ raceOnCreate: true })
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const result = await store.appendSchemaRevision(
      PROJECT,
      SCHEMA,
      1,
      nodes('mine'),
    )

    assert.equal(result?.status, 'conflict')
    assert.equal(result?.currentRevision.revisionNumber, 2)
    assert.deepEqual(result?.currentRevision.schemaTree, nodes('rival'))
    assert.equal(database.tables.SchemaRevision.length, 2)
  })

  it('keeps a suggestion’s source declaration with its revision: an edit inherits it, a replacement names its own or none', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const excerpted = { complete: false, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }

    const first = await store.initializeSchemaRevision(EMPTY_PROJECT, nodes('site'), excerpted)
    const schema = first?.status === 'created' ? first.revision.extractionSchemaId : ''
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 1, nodes('year'))
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 2, nodes('place'), { complete: true })
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 3, nodes('site'), null)
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 4, nodes('kept'))

    assert.deepEqual(
      database.tables.SchemaRevision.filter((row) => row.extractionSchemaId === schema)
        .map((row) => [row.revisionNumber, row.modelAttribution]),
      [
        [1, { sourceCoverage: excerpted }],
        [2, { sourceCoverage: excerpted }],
        [3, { sourceCoverage: { complete: true } }],
        [4, null],
        [5, null],
      ],
    )
  })

  it('stores a given record scope on the first revision, and none when it is omitted', async () => {
    const declared = fakeDatabase()
    const created = await createResearcherProjectStore(RESEARCHER_A, declared as never)
      .initializeSchemaRevision(EMPTY_PROJECT, nodes('site'), null, 'records')
    assert.equal(created?.status === 'created' && created.revision.recordScope, 'records')
    assert.equal(declared.tables.SchemaRevision.at(-1)?.recordScope, 'records')

    const undeclared = fakeDatabase()
    const legacy = await createResearcherProjectStore(RESEARCHER_A, undeclared as never)
      .initializeSchemaRevision(EMPTY_PROJECT, nodes('site'))
    assert.equal(legacy?.status === 'created' && legacy.revision.recordScope, null)
    assert.equal(undeclared.tables.SchemaRevision.at(-1)?.recordScope, null)
  })

  it('keeps a revision’s record scope through edits: an omitted scope is inherited, a given one is stored', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const first = await store.initializeSchemaRevision(EMPTY_PROJECT, nodes('site'), null, 'document')
    const schema = first?.status === 'created' ? first.revision.extractionSchemaId : ''
    const edit = await store.appendSchemaRevision(EMPTY_PROJECT, schema, 1, nodes('year'))
    assert.equal(edit?.status === 'created' && edit.revision.recordScope, 'document')
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 2, nodes('place'), { complete: true })
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 3, nodes('place'), undefined, 'records')
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 4, nodes('kept'), null)
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 5, nodes('kept'), undefined, null)
    await store.appendSchemaRevision(EMPTY_PROJECT, schema, 6, nodes('kept'))

    assert.deepEqual(
      database.tables.SchemaRevision.filter((row) => row.extractionSchemaId === schema)
        .map((row) => [row.revisionNumber, row.recordScope]),
      [[1, 'document'], [2, 'document'], [3, 'document'], [4, 'records'], [5, 'records'], [6, null], [7, null]],
    )
    // A legacy head (no column value) is inherited as undeclared.
    const legacy = await store.appendSchemaRevision(PROJECT, SCHEMA, 1, nodes('year'))
    assert.equal(legacy?.status === 'created' && legacy.revision.recordScope, null)
  })

  it('refuses a record scope other than document or records without writing', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    await assert.rejects(store.appendSchemaRevision(PROJECT, SCHEMA, 1, nodes('year'), undefined, 'article' as never),
      /record scope must be document or records/)
    await assert.rejects(store.initializeSchemaRevision(EMPTY_PROJECT, nodes('site'), null, 'catalog' as never),
      /record scope must be document or records/)
    assert.equal(database.tables.SchemaRevision.length, 1)
  })

  it('reopens a document with the current revision’s record scope', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.equal((await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT))?.extractionSchema?.recordScope, null)
    await store.appendSchemaRevision(PROJECT, SCHEMA, 1, nodes('year'), undefined, 'records')
    assert.equal((await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT))?.extractionSchema?.recordScope, 'records')
  })

  it('reopens a document with the current revision’s source declaration, and none for a revision without one', async () => {
    const database = fakeDatabase()
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const excerpted = { complete: false, sourceCharacters: 900, omitted: [{ page: null, start: 400, end: 500 }] }

    assert.equal((await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT))?.extractionSchema?.sourceCoverage, null)
    await store.appendSchemaRevision(PROJECT, SCHEMA, 1, nodes('year'), excerpted)

    const reopened = await store.getDocumentReopenSnapshot(PROJECT, DOCUMENT)
    assert.equal(reopened?.extractionSchema?.revisionNumber, 2)
    assert.deepEqual(reopened?.extractionSchema?.sourceCoverage, excerpted)
  })

  it('gets exact revisions and lists a deterministic bounded owner-scoped window', async () => {
    const database = fakeDatabase()
    database.tables.SchemaRevision.push(
      {
        id: '51000000-0000-4000-8004-000000000002',
        extractionSchemaId: SCHEMA,
        revisionNumber: 2,
        origin: 'RESEARCHER_EDIT',
        schemaTree: nodes('year'),
        createdAt: new Date('2026-08-01T12:01:00Z'),
      },
      {
        id: '51000000-0000-4000-8004-000000000003',
        extractionSchemaId: SCHEMA,
        revisionNumber: 3,
        origin: 'MODEL_EDIT',
        schemaTree: nodes('place'),
        createdAt: new Date('2026-08-01T12:02:00Z'),
      },
    )
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    assert.deepEqual(
      (await store.listSchemaRevisions(PROJECT, SCHEMA, 2))?.map(
        (revision) => revision.revisionNumber,
      ),
      [3, 2],
    )
    assert.equal(
      (await store.getSchemaRevision(PROJECT, SCHEMA, REVISION_1))
        ?.revisionNumber,
      1,
    )
    assert.equal(
      await store.listSchemaRevisions(OTHER_PROJECT, SCHEMA, 2),
      null,
    )
    assert.equal(
      await store.getSchemaRevision(OTHER_PROJECT, SCHEMA, REVISION_1),
      null,
    )
    const rev2Id = '51000000-0000-4000-8004-000000000002'
    const bulk = await store.getSchemaRevisionsByIds(PROJECT, [REVISION_1, rev2Id])
    assert.deepEqual(
      bulk.map((r) => r.schemaRevisionId).sort(),
      [REVISION_1, rev2Id].sort(),
    )
    assert.deepEqual(
      await store.getSchemaRevisionsByIds(OTHER_PROJECT, [REVISION_1]),
      [],
    )
  })
})

describe('source reprocessing', () => {
  it('appends a revision, replays its key, and rejects stale heads and changed requests', async () => {
    const database = fakeDatabase()
    const { tables } = database
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)
    const first = await store.ingestSourceDocument(EMPTY_PROJECT, ingestion())
    assert.ok(first)
    const input = {
      ...ingestion(),
      requestKey: '51000000-0000-4000-9000-000000000002',
      expectedRepresentationId: first.sourceRepresentationId,
      requestFingerprint: 'f'.repeat(64),
    }
    const next = await store.reprocessSourceDocument(
      EMPTY_PROJECT,
      first.sourceDocumentId,
      input,
    )
    assert.equal(next?.revisionNumber, 2)
    assert.notEqual(next?.sourceRepresentationId, first.sourceRepresentationId)
    assert.deepEqual(
      await store.reprocessSourceDocument(
        EMPTY_PROJECT,
        first.sourceDocumentId,
        input,
      ),
      next,
    )
    await assert.rejects(
      store.reprocessSourceDocument(EMPTY_PROJECT, first.sourceDocumentId, {
        ...input,
        requestFingerprint: 'a'.repeat(64),
      }),
      /changed/,
    )
    await assert.rejects(
      store.reprocessSourceDocument(EMPTY_PROJECT, first.sourceDocumentId, {
        ...input,
        requestKey: '51000000-0000-4000-9000-000000000003',
      }),
      /changed/,
    )
    assert.equal(
      tables.SourceRepresentationRevision.filter(
        (row) => row.sourceDocumentId === first.sourceDocumentId,
      ).length,
      2,
    )
    assert.equal(
      await createResearcherProjectStore(
        RESEARCHER_B,
        database as never,
      ).findReprocessedSourceDocument(
        EMPTY_PROJECT,
        first.sourceDocumentId,
        input.requestKey,
        input.requestFingerprint,
      ),
      null,
    )
  })
})

describe('deleteExtractionSchema referential integrity', () => {
  it('refuses non-force deletion when a schema revision is referenced by extraction_runtime.Selection or BatchExtraction', async () => {
    const database = fakeDatabase()
    const { tables } = database
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const schemaId = '51000000-0000-4000-8003-000000000101'
    const revId = '51000000-0000-4000-8004-000000000101'
    const extId = '51000000-0000-4000-8005-000000000101'
    tables.ExtractionSchema.push({
      id: schemaId,
      projectContextId: PROJECT,
      name: 'Adopted Template',
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    tables.SchemaRevision.push({
      id: revId,
      extractionSchemaId: schemaId,
      revisionNumber: 1,
      origin: 'RESEARCHER_EDIT',
      schemaTree: { recordDescription: 'Record', schemaNodes: [] },
      recordScope: 'document',
      stabilisedAt: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    // No public.Extraction row points to revId (admitted under another template revOther), only an adopted runtime Selection does.
    const revOther = '51000000-0000-4000-8004-000000000999'
    tables.Extraction ??= []
    tables.Extraction.push({
      id: extId,
      sourceDocumentId: '51000000-0000-4000-8001-000000000101',
      schemaRevisionId: revOther,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000101',
      strategy: 'ARTICLE',
      requestedModels: null,
      requestedSettings: {},
      startPage: null,
      batchExtractionId: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    const selId = '51000000-0000-4000-8006-000000000101'
    tables.Selection = [
      {
        id: selId,
        extractionId: extId,
        schemaRevisionId: revId,
      },
    ]
    tables.Head = [{ id: extId, deleted: false, selectionId: selId, pendingSelectionId: null }]

    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaId, false),
      { status: 'referenced_by_other_extractions', adoptedCount: 1 },
    )
    // R1-6 + R2-18: Even force=true refuses with distinct status when a surviving cross-schema Extraction pins a revision!
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaId, true),
      { status: 'referenced_by_other_extractions', adoptedCount: 1 },
    )
    assert.equal(tables.ExtractionSchema.some((s) => s.id === schemaId), true)

    // A same-schema Extraction (cascaded by deleting schemaId) returns has_extractions under force=false (overridable by force).
    tables.Extraction[tables.Extraction.length - 1]!.schemaRevisionId = revId
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaId, false),
      { status: 'has_extractions' },
    )
    // Restore cross-schema extraction and verify soft-deleted head unlocks deletion once batch pin is cleared.
    tables.Extraction[tables.Extraction.length - 1]!.schemaRevisionId = revOther
    tables.Head = [{ id: extId, deleted: true, selectionId: selId, pendingSelectionId: null }]
    // A BatchExtraction admission pin still protects the schema.
    tables.BatchExtraction ??= []
    tables.BatchExtraction.push({
      id: '51000000-0000-4000-8007-000000000101',
      projectContextId: PROJECT,
      schemaRevisionId: revId,
      strategy: 'ARTICLE',
      requestedModels: null,
      requestedSettings: {},
      createdAt: new Date('2026-12-02T10:00:00Z'),
    })
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaId, false),
      { status: 'has_extractions' },
    )

    // Removing the batch pin leaves no active references: non-force delete succeeds.
    tables.BatchExtraction.pop()
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaId, false),
      { status: 'deleted' },
    )
    assert.equal(tables.ExtractionSchema.some((s) => s.id === schemaId), false)
  })

  it('allows deleting a template referenced only by discarded input drafts while protecting pending and historically adopted selections (R13-6)', async () => {
    const database = fakeDatabase()
    const { tables } = database
    const store = createResearcherProjectStore(RESEARCHER_A, database as never)

    const schemaBId = '51000000-0000-4000-8003-000000000202'
    const revBId = '51000000-0000-4000-8004-000000000202'
    const revAId = '51000000-0000-4000-8004-000000000201'
    const extId = '51000000-0000-4000-8005-000000000201'
    const selAId = '51000000-0000-4000-8006-000000000201'
    const selDraftBId = '51000000-0000-4000-8006-000000000202'
    tables.ExtractionSchema.push({
      id: schemaBId,
      projectContextId: PROJECT,
      name: 'Template B',
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    tables.SchemaRevision.push({
      id: revBId,
      extractionSchemaId: schemaBId,
      revisionNumber: 1,
      origin: 'RESEARCHER_EDIT',
      schemaTree: { recordDescription: 'Record', schemaNodes: [] },
      recordScope: 'document',
      stabilisedAt: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    tables.Extraction ??= []
    tables.Extraction.push({
      id: extId,
      sourceDocumentId: '51000000-0000-4000-8001-000000000201',
      schemaRevisionId: revAId,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000201',
      strategy: 'ARTICLE',
      requestedModels: null,
      requestedSettings: {},
      startPage: null,
      batchExtractionId: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
    })
    tables.Selection = [
      { id: selAId, extractionId: extId, schemaRevisionId: revAId },
      { id: selDraftBId, extractionId: extId, schemaRevisionId: revBId },
    ]
    tables.Plan = []
    tables.Attempt = []
    tables.Capture = []
    tables.Snapshot = []
    tables.Correction = []

    // R17-4: While pending on a non-stopped head (never adopted/executed), Template B returns
    // `referenced_by_pending_extractions` so Studio directs researchers to Discard changes instead of deleting the Extraction.
    tables.Head = [{ id: extId, deleted: false, selectionId: selAId, pendingSelectionId: selDraftBId, intent: 'PAUSE', acknowledgement: 'PAUSED' }]
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaBId, true),
      { status: 'referenced_by_pending_extractions', pendingCount: 1 },
    )

    // If historically adopted (recorded in Plan), Template B returns `referenced_by_other_extractions` even on a stopped extraction.
    tables.Head = [{ id: extId, deleted: false, selectionId: selAId, pendingSelectionId: selDraftBId, intent: 'STOP', acknowledgement: 'STOPPED' }]
    tables.Plan.push({ id: '51000000-0000-4000-8008-000000000201', extractionId: extId, manifest: { selectionId: selDraftBId } })
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaBId, true),
      { status: 'referenced_by_other_extractions', adoptedCount: 1 },
    )

    // R18-3: When one Extraction adopted Template B and a second Extraction only has pending changes pointing to B,
    // return `referenced_by_adopted_and_pending_extractions` with counts so Studio gives separate guidance.
    const ext2Id = '51000000-0000-4000-8008-000000000199'
    const sel2PendingBId = '51000000-0000-4000-8008-000000000198'
    tables.Extraction.push({ id: ext2Id, schemaRevisionId: revAId })
    tables.Head.push({ id: ext2Id, deleted: false, selectionId: selAId, pendingSelectionId: sel2PendingBId, intent: 'PAUSE', acknowledgement: 'PAUSED' })
    tables.Selection.push({ id: sel2PendingBId, extractionId: ext2Id, schemaRevisionId: revBId })
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaBId, true),
      { status: 'referenced_by_adopted_and_pending_extractions', adoptedCount: 1, pendingCount: 1 },
    )
    tables.Extraction.pop()
    tables.Head.pop()
    tables.Selection.pop()

    // R14-7 + R20-3: A stopped extraction holding an unused pendingSelectionId PLUS a second discarded
    // draft selection row pointing to Template B must clear pendingSelectionId and remove BOTH abandoned draft rows.
    const selDraftB2Id = '51000000-0000-4000-8008-000000000197'
    tables.Selection.push({ id: selDraftB2Id, extractionId: extId, schemaRevisionId: revBId })
    tables.Plan.pop()
    assert.deepEqual(
      await store.deleteExtractionSchema(PROJECT, schemaBId, false),
      { status: 'deleted' },
    )
    assert.equal(tables.ExtractionSchema.some((s) => s.id === schemaBId), false)
    assert.equal(tables.Selection.some((s) => s.id === selDraftBId), false)
    assert.equal(tables.Selection.some((s) => s.id === selDraftB2Id), false)
    assert.equal(tables.Head[0]!.pendingSelectionId, null)
  })
})
