import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { Queue, verifyCheckpoints } from '../src/queue.ts'
import { Connections, connectionKeyringAccount, connectionKeyringAccountV2, ddl as connectionsDdl } from '../src/connections.ts'
import { DefinitionStore } from '../src/definition.ts'
import { directory } from '../src/directory.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { PROJECT_CHAT_TEXT_LIMIT, ProjectChatStore } from '../src/project-chat.ts'
import { Reviews, tables as reviewsDdl } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { render } from '../src/export.ts'
import { definition, fixture, hash, legacyFixture } from './archive.mts'
import { reading } from './reading.mts'
import { CURRENT_VERSION, legacyConnectionsV6, legacyReviewsV4, migrate, backup, restore } from '../src/archive.ts'
import { access } from '../src/vault.ts'

const ver = (db) => db.prepare('PRAGMA user_version').get().user_version
const adviceObjects = (db) =>
  db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('advice','project_advice')").get().n
const v4Objects = (db) =>
  db
    .prepare(
      "SELECT count(*) n FROM sqlite_schema WHERE name IN ('extraction_schema','project_extraction_schema','schema_revision_chain','project_chat','project_chat_order','preference')",
    )
    .get().n
const hasPref = (db) =>
  db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='preference'").get().n
const schemaSnapshot = (db) =>
  db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type<>'table' OR name NOT IN ('sqlite_stat1','sqlite_stat4') ORDER BY type,name",
    )
    .all()

for (const old of [0, 1, 2, 3] as const) {
  test('archive v' + old + ' pause, verify before opening, upgrade to v4, chat, schemas, restore and rollback', async (t) => {
    let live
    t.after(() => live?.close())
    const legacy = legacyFixture(t, old)
    const { db, q, file, root, parse } = legacy
    const parent = dirname(root)
    const p = legacy.createProject('Keep')
    const s = await legacy.importPDF(p.id, file)
    const rev1 = legacy.saveLegacySchema(p.id, definition, 0)
    const rev2 = legacy.saveLegacySchema(p.id, { ...definition, recordDescription: 'Approved Article' }, 1)
    const target = legacy.addLegacyConnection({ provider: 'codex-cli', model: 'test' })
    legacy.reviews()
    legacy.assignLegacyRole('chat', target.id)
    const job = q.admit(randomUUID(), {
      projectId: p.id,
      sourceRevisionId: s.id,
      schemaRevisionId: rev2.id,
      selectionId: randomUUID(),
      generation: s.generation,
      strategy: 'ARTICLE',
      model: 'test',
    })
    const active = q.claim()
    q.publish(active, 1, {
      answers: {},
      snapshot: { records: [{ a: 1 }], values: [], coverage: { processingComplete: false } },
    })
    if (old >= 2) {
      legacy.insertLegacyAdvice(p.id, {
        role: 'chat',
        scope: 'records',
        question: 'First question',
        answer: 'A'.repeat(PROJECT_CHAT_TEXT_LIMIT + 500),
        target,
      })
    }
    if (old === 3) {
      legacy.setLegacyPreference('ocrModel', 'surya')
    }
    db.close()

    // Reference fresh v4 schema (with connections + reviews) for verbatim sqlite_schema comparison.
    const refDb = new DatabaseSync(':memory:')
    migrate(refDb)
    refDb.exec(connectionsDdl + reviewsDdl)
    const expectedSchema = schemaSnapshot(refDb)
    refDb.close()

    let current, chatStore, defStore, retrieved, migratedPref
    const boot = () => {
      const app = access(root, (db, profile) => {
        assert.equal(ver(db), CURRENT_VERSION)
        assert.equal(adviceObjects(db), 0)
        assert.equal(v4Objects(db), 6)
        assert.deepEqual(schemaSnapshot(db), expectedSchema)
        assert.equal(db.isTransaction, false)
        current = new Queue(db)
        current.recover()
        const assets = new Library(current, profile, parse)
        assets.reconcile()
        const connections = new Connections(current, profile)
        retrieved = connections.current('chat')
        chatStore = new ProjectChatStore(current)
        defStore = new DefinitionStore(current)
        migratedPref = db.prepare("SELECT value FROM preference WHERE key='ocrModel'").get()?.value
        assert.equal(assets.source(s.id).digest, s.digest)
        return async (method) => (method === 'prepareExit' ? false : null)
      })
      live = app
      return app
    }

    const copies = () => readdirSync(parent).filter((n) => n.startsWith('FREE-'))
    let app = boot()
    assert.equal((await app.call('archive', {})).recovery, false)
    assert.deepEqual(retrieved, target)
    assert.equal(current.get(job.id).state, 'interrupted')
    assert.equal(current.get(job.id).version, 1)
    assert.equal(current.claim(), undefined)
    assert.equal(copies().length, 1)

    // Pre-upgrade backup retains exact legacy version and tables.
    const safe = join(parent, copies()[0])
    assert(existsSync(join(safe, 'archive.sha256')))
    const original = new DatabaseSync(join(safe, 'archive.sqlite'), { readOnly: true })
    try {
      assert.equal(ver(original), old)
      assert.equal(adviceObjects(original), old >= 2 ? 2 : 0)
      assert.equal(hasPref(original), old === 3 ? 1 : 0)
    } finally {
      original.close()
    }

    // Verify migrated extraction_schema + schema_revision preserved UUIDs, ordering, and approval state.
    const templates = defStore.listExtractionSchemas(p.id)
    assert.equal(templates.length, 1)
    assert.equal(templates[0].name, 'Extraction Template')
    assert.equal(templates[0].latestRevisionId, rev2.id)
    assert.equal(templates[0].latestRevisionNumber, 2)
    assert.equal(templates[0].hasStabilisedRevision, true)
    assert.equal(templates[0].extractionCount, 1)

    const migratedRevs = defStore.listSchemaRevisions(templates[0].id)
    assert.deepEqual(migratedRevs.map((r) => [r.id, r.revisionNumber, r.approved, r.origin, r.summary]), [
      [rev2.id, 2, true, 'researcher-edit', 'Migrated template revision'],
      [rev1.id, 1, false, 'researcher-edit', 'Migrated template revision'],
    ])
    assert.equal(migratedRevs[0].stabilisedAt, migratedRevs[0].createdAt)
    assert.equal(migratedRevs[1].stabilisedAt, null)
    assert.deepEqual(defStore.getSchemaRevision(rev2.id).definition, {
      ...definition,
      recordDescription: 'Approved Article',
    })

    // Verify migrated legacy advice rows became project_chat rows with provenance step and 20k clamp.
    const migratedChat = chatStore.list(p.id)
    if (old >= 2) {
      assert.equal(migratedChat.length, 3)
      assert.deepEqual(migratedChat[0].entry, {
        kind: 'step',
        title: 'Legacy conversation',
        choice: 'Codex CLI · test · Many records per document',
      })
      assert.deepEqual(migratedChat[1].entry, { kind: 'message', role: 'user', text: 'First question' })
      assert.deepEqual(migratedChat[2].entry, {
        kind: 'message',
        role: 'assistant',
        text: 'A'.repeat(PROJECT_CHAT_TEXT_LIMIT),
      })
    } else {
      assert.deepEqual(migratedChat, [])
    }

    if (old === 3) {
      assert.equal(JSON.parse(String(migratedPref)), 'surya')
    }

    const added = chatStore.append(p.id, { kind: 'message', role: 'user', text: 'After upgrade' })
    app.close()
    app = boot()
    assert.equal(chatStore.list(p.id).at(-1).id, added.id)
    assert.equal(copies().length, 1)

    // Backup v4, restore pre-upgrade legacy backup (auto-upgrades without second FREE-* copy), rollback, restore v4.
    const v4Backup = join(parent, 'v4')
    await app.call('backup', { destination: v4Backup })
    await app.call('restore', { source: safe })
    app.close()
    app = boot()
    assert.equal(copies().length, 1)
    assert.equal(chatStore.list(p.id).length, old >= 2 ? 3 : 0)
    assert.equal(retrieved, undefined)

    await app.call('rollback', {})
    app.close()
    app = boot()
    assert.equal(chatStore.list(p.id).at(-1).id, added.id)

    await app.call('restore', { source: v4Backup })
    app.close()
    app = boot()
    assert.equal(chatStore.list(p.id).at(-1).id, added.id)
    assert.equal(copies().length, 1)
    assert.equal(retrieved, undefined)
    app.close()
  })
}

for (const old of [0, 1, 2, 3] as const) {
  test('disk full at v' + old + ' rolls back DDL, migrated rows, and header', (t) => {
    const legacy = legacyFixture(t, old)
    const { db } = legacy
    const p = legacy.createProject('Keep')
    const rev = legacy.saveLegacySchema(p.id, definition, 1)
    if (old >= 2) legacy.insertLegacyAdvice(p.id, { question: 'Q', answer: 'A' })
    const pages = db.prepare('PRAGMA page_count').get().page_count
    db.exec('PRAGMA max_page_count=' + pages)
    assert.throws(() => migrate(db))
    assert.equal(ver(db), old)
    assert.equal(adviceObjects(db), old >= 2 ? 2 : 0)
    assert.equal(hasPref(db), old === 3 ? 1 : 0)
    assert.equal(db.isTransaction, false)
    assert.equal(db.prepare('SELECT name FROM project').get().name, 'Keep')
    assert.equal(db.prepare('SELECT id FROM schema_revision').get().id, rev.id)

    db.exec('PRAGMA max_page_count=100000')
    migrate(db)
    assert.equal(ver(db), CURRENT_VERSION)
    assert.equal(adviceObjects(db), 0)
    assert.equal(v4Objects(db), 6)
    assert.equal(db.prepare('SELECT id FROM schema_revision').get().id, rev.id)
  })
}

for (const old of [0, 1, 2, 3] as const) {
  test('tampered source at v' + old + ' cannot bypass verification', async (t) => {
    const legacy = legacyFixture(t, old)
    const { db, root, file } = legacy
    const s = await legacy.importPDF(legacy.createProject('Keep').id, file)
    writeFileSync(s.pdf, 'tampered')
    assert.throws(() => migrate(db))
    assert.equal(ver(db), old)
    assert.equal(adviceObjects(db), old >= 2 ? 2 : 0)
    assert.equal(hasPref(db), old === 3 ? 1 : 0)
    db.close()
    let opened = false
    const app = access(root, () => {
      opened = true
      return async () => null
    })
    assert.equal((await app.call('archive', {})).recovery, true)
    assert(!opened)
    app.close()
  })
}

for (const n of [1, 2, 3, 4]) {
  test('missing DDL in v' + n + ' is incompatible', () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA user_version=' + n)
      assert.throws(() => migrate(db))
      assert.equal(ver(db), n)
      assert.equal(adviceObjects(db), 0)
      assert.equal(v4Objects(db), 0)
    } finally {
      db.close()
    }
  })
}

test('unclaimed files prevent startup on fresh database', (t) => {
  const { root } = fixture(t)
  const path = join(dirname(root), 'old')
  mkdirSync(path)
  const data = join(path, 'notes')
  writeFileSync(data, 'retain')
  const db = new DatabaseSync(join(path, 'archive.sqlite'))
  try {
    assert.throws(() => migrate(db))
    assert.equal(ver(db), 0)
    assert.equal(readFileSync(data, 'utf8'), 'retain')
  } finally {
    db.close()
  }
})

test('new profile is coherent after process loss immediately after migrate()', (t) => {
  const { root } = fixture(t)
  const path = join(dirname(root), 'fresh')
  mkdirSync(path)
  const file = join(path, 'archive.sqlite')
  const db = new DatabaseSync(file)
  try {
    migrate(db)
    assert.equal(ver(db), CURRENT_VERSION)
    assert.equal(adviceObjects(db), 0)
    assert.equal(v4Objects(db), 6)
  } finally {
    db.close()
  }
  const db2 = new DatabaseSync(file)
  try {
    migrate(db2)
    new Library(new Queue(db2), path, async () => {
      throw Error('unused')
    }).create('ok')
    db2.exec('DROP TABLE project_chat')
    assert.throws(() => migrate(db2))
    assert.throws(() => backup(db2, path, join(dirname(root), 'copy')))
  } finally {
    db2.close()
  }
})

test('migrating a live source checks unexpected page files before publication', async (t) => {
  const legacy = legacyFixture(t, 3)
  const { db, root, file } = legacy
  const s = await legacy.importPDF(legacy.createProject('Keep').id, file)
  writeFileSync(join(s.runDir, 'result', 'pages', '13.json'), 'unexpected')
  assert.throws(() => backup(db, root, join(dirname(root), 'copy')))
  db.close()
  let opened = false
  const app = access(root, () => {
    opened = true
    return async () => null
  })
  try {
    assert.equal((await app.call('archive', {})).recovery, true)
    assert(!opened)
  } finally {
    app.close()
  }
})

test('interruption before publishing version 4 leaves all old v3 tables intact', async (t) => {
  const legacy = legacyFixture(t, 3)
  const { db } = legacy
  const p = legacy.createProject('Keep')
  legacy.insertLegacyAdvice(p.id, { question: 'Q', answer: 'A' })
  const { constants } = await import('node:sqlite')
  db.setAuthorizer((op, name, value) =>
    op === constants.SQLITE_PRAGMA && name === 'user_version' && value === String(CURRENT_VERSION)
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  )
  assert.throws(() => migrate(db))
  db.setAuthorizer(null)
  assert.equal(ver(db), 3)
  assert.equal(adviceObjects(db), 2)
  assert.equal(hasPref(db), 1)
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('SELECT name FROM project').get().name, 'Keep')
  migrate(db)
  assert.equal(ver(db), CURRENT_VERSION)
  assert.equal(adviceObjects(db), 0)
  assert.equal(v4Objects(db), 6)
})

for (const action of ['begin', 'commit', 'ddl', 'version']) {
  test('skipped schema operation ' + action + ' cannot publish an inconsistent upgrade', async (t) => {
    const legacy = legacyFixture(t, 3)
    const { db } = legacy
    legacy.createProject('Keep')
    const { constants: c } = await import('node:sqlite')
    db.setAuthorizer((op, name, value) => {
      const ignore =
        action === 'ddl'
          ? op === c.SQLITE_CREATE_TABLE && name === 'project_chat'
          : action === 'version'
            ? op === c.SQLITE_PRAGMA && name === 'user_version' && value === String(CURRENT_VERSION)
            : op === c.SQLITE_TRANSACTION && name.toLowerCase() === action
      return ignore ? c.SQLITE_IGNORE : c.SQLITE_OK
    })
    try {
      migrate(db)
    } catch {
    } finally {
      db.setAuthorizer(null)
    }
    assert.equal(db.isTransaction, false)
    assert.deepEqual([ver(db), adviceObjects(db), hasPref(db)], [3, 2, 1])
    assert.equal(db.prepare('SELECT name FROM project').get().name, 'Keep')
  })
}

for (const old of [2, 3] as const) {
  test(`v${old}→v4 migration preserves legacy advice body.definition as draft extraction_schema and keeps Q&A in project_chat`, async (t) => {
    const legacy = legacyFixture(t, old)
    const { db } = legacy
    const p = legacy.createProject('Legacy Suggestions')
    const savedApproved = legacy.saveLegacySchema(p.id, definition, 1)

    const suggestedRecordsDef = {
      recordScope: 'records' as const,
      recordDescription: 'One burial record from the register.',
      schemaNodes: [
        { id: 'f-name', name: 'name', type: 'string' as const, description: 'Full name as printed.' },
        { id: 'f-year', name: 'year', type: 'integer' as const },
      ],
    }
    const suggestedDocDef = {
      recordScope: 'document' as const,
      recordDescription: 'One letter summary.',
      schemaNodes: [{ id: 'f-sender', name: 'sender', type: 'string' as const }],
    }

    legacy.insertLegacyAdvice(p.id, {
      role: 'schema',
      scope: 'records',
      question: 'Propose a burial register template',
      answer: 'Here is a draft burial register template.',
      definition: suggestedRecordsDef,
    })
    legacy.insertLegacyAdvice(p.id, {
      role: 'schema',
      scope: 'document',
      question: 'Also suggest a document template',
      answer: 'Here is a document-level template.',
      definition: suggestedDocDef,
    })

    migrate(db)
    assert.equal(ver(db), CURRENT_VERSION)
    assert.equal(adviceObjects(db), 0)

    const q = new Queue(db)
    const defStore = new DefinitionStore(q)
    const chatStore = new ProjectChatStore(q)

    const templates = defStore.listExtractionSchemas(p.id)
    assert.equal(templates.length, 3)

    const existing = templates.find((tpl) => tpl.latestRevisionId === savedApproved.id)!
    assert.equal(existing.hasStabilisedRevision, true)

    // A previous archive without a preference opens the newest migrated template.
    assert.equal(directory(db).projects[0].summary.currentSchemaRevisionId, templates[0]!.latestRevisionId)
    defStore.selectProjectTemplate(p.id, existing.id)
    const dir = directory(db)
    assert.equal(dir.projects[0].summary.currentSchemaRevisionId, savedApproved.id)
    assert.equal(dir.projects[0].summary.schemaStabilised, true)

    const migratedDrafts = templates
      .filter((tpl) => tpl.id !== existing.id)
      .map((tpl) => ({
        name: tpl.name,
        hasStabilisedRevision: tpl.hasStabilisedRevision,
        rev: defStore.getSchemaRevision(tpl.latestRevisionId!),
      }))
    assert.equal(migratedDrafts.length, 2)
    assert.deepEqual(
      migratedDrafts.map((d) => d.name).sort(),
      ['Migrated Template Suggestion', 'Migrated Template Suggestion 2'],
    )
    for (const draft of migratedDrafts) {
      assert.equal(draft.hasStabilisedRevision, false)
      assert.equal(draft.rev.approved, false)
      assert.equal(draft.rev.stabilisedAt, null)
      assert.equal(draft.rev.origin, 'suggestion')
      assert.equal(draft.rev.summary, 'Migrated legacy template suggestion')
      assert.equal(draft.rev.revisionNumber, 1)
    }
    assert.deepEqual(
      migratedDrafts.find((d) => d.rev.recordScope === 'records')!.rev.definition,
      suggestedRecordsDef,
    )
    assert.deepEqual(
      migratedDrafts.find((d) => d.rev.recordScope === 'document')!.rev.definition,
      suggestedDocDef,
    )

    // Both Q&A exchanges are preserved in project_chat with provenance steps.
    const chatEntries = chatStore.list(p.id)
    assert.deepEqual(
      chatEntries.map((c) => c.entry),
      [
        { kind: 'step', title: 'Legacy template suggestion', choice: 'Many records per document' },
        { kind: 'message', role: 'user', text: 'Propose a burial register template' },
        { kind: 'message', role: 'assistant', text: 'Here is a draft burial register template.' },
        { kind: 'step', title: 'Legacy template suggestion', choice: 'One record per document' },
        { kind: 'message', role: 'user', text: 'Also suggest a document template' },
        { kind: 'message', role: 'assistant', text: 'Here is a document-level template.' },
      ],
    )
  })
}

for (const old of [2, 3] as const) {
  test(`v${old}→v4 migration preserves legacy advice provenance (provider, model, role, scope) and survives backup/restore round-trip`, (t) => {
    const legacy = legacyFixture(t, old)
    const { db, root, parse } = legacy
    const p = legacy.createProject('Provenance Archive')
    const draftWithoutScope = {
      recordScope: null,
      recordDescription: 'One letter summary.',
      schemaNodes: [{ id: 'f-sender', name: 'sender', type: 'string' as const }],
    }

    legacy.insertLegacyAdvice(p.id, {
      role: 'chat',
      scope: 'records',
      target: {
        id: randomUUID(),
        provider: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
      },
      question: 'How should I split entries?',
      answer: 'Each numbered line is one record.',
    })
    legacy.insertLegacyAdvice(p.id, {
      role: 'schema',
      scope: 'document',
      target: {
        id: randomUUID(),
        provider: 'openai-compatible',
        model: 'qwen2.5:14b',
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
      question: 'Suggest a letter template',
      answer: 'Draft letter template below.',
      definition: draftWithoutScope,
    })
    // Tampered target.model containing an auth URL must never be copied into migrated provenance.
    legacy.insertLegacyAdvice(p.id, {
      role: 'chat',
      scope: 'document',
      target: {
        id: randomUUID(),
        provider: 'codex-cli',
        model: 'https://auth.openai.com/oauth/authorize?code=secret',
      },
      question: 'Clean question',
      answer: 'Clean answer',
    })

    migrate(db)
    const verifyState = (targetDb: DatabaseSync) => {
      const q = new Queue(targetDb)
      const chatStore = new ProjectChatStore(q)
      const defStore = new DefinitionStore(q)
      const entries = chatStore.list(p.id).map((c) => c.entry)
      assert.deepEqual(entries, [
        {
          kind: 'step',
          title: 'Legacy conversation',
          choice: 'OpenAI · gpt-4o-mini · Many records per document',
        },
        { kind: 'message', role: 'user', text: 'How should I split entries?' },
        { kind: 'message', role: 'assistant', text: 'Each numbered line is one record.' },
        {
          kind: 'step',
          title: 'Legacy template suggestion',
          choice: 'OpenAI compatible · qwen2.5:14b · One record per document',
        },
        { kind: 'message', role: 'user', text: 'Suggest a letter template' },
        { kind: 'message', role: 'assistant', text: 'Draft letter template below.' },
        {
          kind: 'step',
          title: 'Legacy conversation',
          choice: 'Codex CLI · One record per document',
        },
        { kind: 'message', role: 'user', text: 'Clean question' },
        { kind: 'message', role: 'assistant', text: 'Clean answer' },
      ])
      // Verify no baseUrl or auth URL leaked into step entries.
      assert.equal(JSON.stringify(entries).includes('127.0.0.1'), false)
      assert.equal(JSON.stringify(entries).includes('auth.openai.com'), false)

      const templates = defStore.listExtractionSchemas(p.id)
      assert.equal(templates.length, 1)
      const rev = defStore.getSchemaRevision(templates[0].latestRevisionId!)
      assert.equal(rev.origin, 'suggestion')
      assert.equal(rev.recordScope, 'document', 'migrated draft restores recordScope from legacy body.scope when null')
      assert.equal(rev.summary, 'Migrated legacy template suggestion (OpenAI compatible · qwen2.5:14b)')
      assert.deepEqual(rev.definition, { ...draftWithoutScope, recordScope: 'document' })
    }

    verifyState(db)

    // Backup the migrated v4 archive, restore into a fresh folder, reopen, and verify provenance survived intact.
    const parent = dirname(root)
    const copy = join(parent, `backup-provenance-v${old}`)
    const recovered = join(parent, `restored-provenance-v${old}`)
    backup(db, root, copy)
    restore(copy, recovered)
    const db2 = new DatabaseSync(join(recovered, 'archive.sqlite'))
    try {
      assert.equal(ver(db2), CURRENT_VERSION)
      migrate(db2)
      verifyState(db2)
      // Library also opens cleanly against the restored archive.
      assert.equal(new Library(new Queue(db2), recovered, parse).projects().length, 1)
    } finally {
      db2.close()
    }
  })
}

test('v3→v4 migration strips Codex auth URLs and credentialed basic-auth URLs from legacy advice questions, answers, and definitions', (t) => {
  const legacy = legacyFixture(t, 3)
  const { db } = legacy
  const p = legacy.createProject('Auth URL Scrub')
  const codexOauth = 'https://auth.openai.com/oauth/authorize?response_type=code&state=legacy-secret'
  const codexDevice = 'https://auth.openai.com/codex/device?user_code=ABCD-1234'
  const basicAuth = 'https://alice:s3cr3t@proxy.example.org/v1'

  // 1. Clean legacy row survives intact.
  legacy.insertLegacyAdvice(p.id, {
    role: 'chat',
    scope: 'records',
    target: { id: randomUUID(), provider: 'openai', model: 'gpt-4o-mini' },
    question: 'Clean legacy question',
    answer: 'Clean legacy answer',
  })
  // 2. Row with Codex OAuth URL in question and clean answer -> question omitted, clean answer + step survive.
  legacy.insertLegacyAdvice(p.id, {
    role: 'chat',
    scope: 'document',
    target: { id: randomUUID(), provider: 'codex-cli', model: 'gpt-5' },
    question: `Sign in at ${codexOauth}`,
    answer: 'Only the safe answer survives.',
  })
  // 3. Row with basic-auth URL in answer and Codex device URL in suggested definition -> both tainted artifacts omitted.
  legacy.insertLegacyAdvice(p.id, {
    role: 'schema',
    scope: 'records',
    target: { id: randomUUID(), provider: 'openai-compatible', model: basicAuth },
    question: 'Keep this clean prompt',
    answer: `Proxy was ${basicAuth}`,
    definition: {
      recordScope: 'records',
      recordDescription: 'Burial entry',
      schemaNodes: [
        {
          id: 'grp',
          name: 'meta',
          type: 'object',
          children: [{ id: 'f1', name: 'link', type: 'string', description: `Visit ${codexDevice}` }],
        },
      ],
    },
  })
  // 4. Fully tainted row (both Q, A, and definition contain auth URLs) -> emits zero chat entries and zero templates.
  legacy.insertLegacyAdvice(p.id, {
    role: 'schema',
    scope: 'document',
    target: { id: randomUUID(), provider: 'openai', model: 'gpt-4o' },
    question: `Device login ${codexDevice}`,
    answer: `OAuth ${codexOauth}`,
    definition: {
      recordScope: 'document',
      recordDescription: `From ${basicAuth}`,
      schemaNodes: [{ id: 'f-ok', name: 'title', type: 'string' }],
    },
  })

  migrate(db)
  assert.equal(ver(db), CURRENT_VERSION)

  const q = new Queue(db)
  const chatEntries = new ProjectChatStore(q).list(p.id).map((c) => c.entry)
  const templates = new DefinitionStore(q).listExtractionSchemas(p.id)
  const serializedChat = JSON.stringify(chatEntries)
  assert.equal(serializedChat.includes('auth.openai.com'), false, 'Codex auth URLs must never survive in project_chat')
  assert.equal(serializedChat.includes('alice:s3cr3t'), false, 'basic-auth URLs must never survive in project_chat')
  assert.equal(templates.length, 0, 'suggested definitions containing auth URLs must not be migrated')
  assert.deepEqual(chatEntries, [
    { kind: 'step', title: 'Legacy conversation', choice: 'OpenAI · gpt-4o-mini · Many records per document' },
    { kind: 'message', role: 'user', text: 'Clean legacy question' },
    { kind: 'message', role: 'assistant', text: 'Clean legacy answer' },
    { kind: 'step', title: 'Legacy conversation', choice: 'Codex CLI · gpt-5 · One record per document' },
    { kind: 'message', role: 'assistant', text: 'Only the safe answer survives.' },
    { kind: 'step', title: 'Legacy template suggestion', choice: 'OpenAI compatible · Many records per document' },
    { kind: 'message', role: 'user', text: 'Keep this clean prompt' },
  ])
})

test('automatic pre-upgrade backup and v3→v4 migration scrub auth URLs from legacy advice and saved schema_revision rows while keeping revision IDs and job foreign keys intact', async (t) => {
  let live
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)
  const codexOauth = 'https://auth.openai.com/oauth/authorize?response_type=code&state=preupgrade-secret'
  const basicAuth = 'https://researcher:topsecret@proxy.example.org/v1'
  const p = legacy.createProject('Legacy Scrub')
  const s = await legacy.importPDF(p.id, file)

  // Save a legacy schema_revision containing credentialed URLs in description, recordDescription, node.id, name, and allowedValues.
  const taintedDef = {
    recordScope: 'records' as const,
    recordDescription: `Entries from ${basicAuth}`,
    schemaNodes: [
      { id: `id-${codexOauth}`, name: 'title', type: 'string' as const, description: `See ${codexOauth}` },
      { id: 'f-name', name: `field ${basicAuth}`, type: 'string' as const },
      { id: 'f-status', name: 'status', type: 'string' as const, allowedValues: ['open', `bad ${codexOauth}`] },
    ],
  }
  const savedRev = legacy.saveLegacySchema(p.id, taintedDef, 1)
  const job = q.admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s.id,
    schemaRevisionId: savedRev.id,
    selectionId: randomUUID(),
    generation: s.generation,
    strategy: 'CATALOG',
    model: 'test',
    schema: taintedDef,
  })
  legacy.insertLegacyAdvice(p.id, {
    role: 'chat',
    scope: 'records',
    target: { id: randomUUID(), provider: 'openai', model: 'gpt-4o-mini', baseUrl: basicAuth },
    question: `Check login ${codexOauth}`,
    answer: `Proxy ${basicAuth}`,
  })
  db.close()

  // Opening via vault.access triggers BOTH automatic pre-upgrade backup() AND migrate() to v4.
  let migratedDefStore: DefinitionStore
  const app = access(root, (openedDb, profile) => {
    const openedQ = new Queue(openedDb)
    migratedDefStore = new DefinitionStore(openedQ)
    new Library(openedQ, profile, parse)
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = app
  assert.equal((await app.call('archive', {})).recovery, false)

  // 1. Automatic pre-upgrade backup MUST contain ZERO auth URLs anywhere in raw SQLite bytes!
  const copies = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const backupSqliteBytes = readFileSync(join(parent, copies[0]!, 'archive.sqlite'))
  assert.equal(backupSqliteBytes.includes('auth.openai.com'), false, 'automatic pre-upgrade backup must not retain Codex auth URLs')
  assert.equal(backupSqliteBytes.includes('researcher:topsecret'), false, 'automatic pre-upgrade backup must not retain basic-auth URLs')

  // 2. Migrated active v4 archive preserves savedRev.id and job linkage while scrubbing every auth URL from schema_revision.
  const migratedRev = migratedDefStore!.getSchemaRevision(savedRev.id)
  assert.equal(migratedRev.id, savedRev.id)
  assert.equal(migratedRev.approved, true)
  const revJson = JSON.stringify(migratedRev.definition)
  assert.equal(revJson.includes('auth.openai.com'), false, 'migrated schema_revision must not retain Codex auth URLs')
  assert.equal(revJson.includes('researcher:topsecret'), false, 'migrated schema_revision must not retain basic-auth URLs')
  assert.match(migratedRev.definition.schemaNodes[0]!.description ?? '', /^See \[redacted-url:[0-9a-f]{8}\]$/)
  assert.match(migratedRev.definition.schemaNodes[1]!.name, /^Redacted field [0-9a-f]{8}$/)
  assert.equal(migratedRev.definition.schemaNodes[2]!.allowedValues?.length, 2)
  assert.equal(migratedRev.definition.schemaNodes[2]!.allowedValues?.[0], 'open')
  assert.match(migratedRev.definition.schemaNodes[2]!.allowedValues?.[1] ?? '', /^bad \[redacted-url:[0-9a-f]{8}\]$/)

  // 3. Subsequent manual v4 backup also contains ZERO auth URLs and preserves job reference.
  const v4Backup = join(parent, 'manual-v4-backup')
  await app.call('backup', { destination: v4Backup })
  const v4BackupBytes = readFileSync(join(v4Backup, 'archive.sqlite'))
  assert.equal(v4BackupBytes.includes('auth.openai.com'), false)
  assert.equal(v4BackupBytes.includes('researcher:topsecret'), false)
  const v4CheckDb = new DatabaseSync(join(v4Backup, 'archive.sqlite'), { readOnly: true })
  try {
    assert.ok(v4CheckDb.prepare('SELECT id FROM job WHERE id=?').get(job.id))
    assert.ok(v4CheckDb.prepare('SELECT id FROM schema_revision WHERE id=?').get(savedRev.id))
  } finally {
    v4CheckDb.close()
  }
  app.close()
})

test('v3→v4 migration and backups scrub auth URLs deterministically across part.body, escaped answers, table columns, correction.slot/decision, and project.name while stopping tainted open jobs and preserving clean resumable jobs', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)
  const codexOauth = 'https://auth.openai.com/oauth/authorize?response_type=code&state=part-body-secret'
  const colUrlA = 'https://alice:secret1@proxy.example.org/v1'
  const colUrlB = 'https://bob:secret2@proxy.example.org/v2'
  const basicAuth = 'https://researcher:topsecret@proxy.example.org/v1'

  db.exec(legacyReviewsV4)
  const p = legacy.createProject(`Legacy Project ${basicAuth}`)
  const s1 = await legacy.importPDF(p.id, file)
  // Second distinct PDF in the same archive for a clean paused job that MUST stay resumable.
  const file2 = join(parent, 'clean-doc.pdf')
  writeFileSync(file2, '%PDF-1.4\n% clean document payload\n')
  const s2 = await legacy.importPDF(p.id, file2)

  // Tainted schema with credentialed node.id + table with TWO distinct credentialed-URL column names (#4, #6).
  const taintedTitleField = {
    id: `node-${codexOauth}`,
    name: 'title',
    type: 'string' as const,
    description: `Read via ${codexOauth}`,
  }
  const taintedTableField = {
    id: 'tbl-1',
    name: 'entries',
    type: 'array' as const,
    children: [
      { id: 'col-a', name: colUrlA, type: 'string' as const },
      { id: 'col-b', name: colUrlB, type: 'string' as const },
    ],
  }
  const taintedDef = {
    recordScope: 'document' as const,
    recordDescription: `Document from ${basicAuth}`,
    schemaNodes: [taintedTitleField, taintedTableField],
  }
  const savedRev = legacy.saveLegacySchema(p.id, taintedDef, 1)

  const run = reading('article')
  const selectionId = randomUUID()
  const pausedInputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: savedRev.id,
    schema: taintedDef,
    selectionId,
    strategy: 'ARTICLE',
    mode: 'single',
  }
  const job = q.admit(randomUUID(), pausedInputs)
  const claimed = q.claim()!
  const val0 = run.snapshot.values[0]
  const valueId = val0.id
  const tableValueId = 'table-val-1'
  const makeTaintedValues = (titleText: string) => [
    {
      ...val0,
      selectionId,
      schemaRevisionId: savedRev.id,
      fieldId: taintedTitleField.id,
      node: taintedTitleField,
      modelValue: titleText,
    },
    {
      ...val0,
      id: tableValueId,
      path: ['records', 0, 'entries'],
      selectionId,
      schemaRevisionId: savedRev.id,
      fieldId: taintedTableField.id,
      node: taintedTableField,
      modelValue: [{ [colUrlA]: 'Cell Alpha', [colUrlB]: 'Cell Beta' }],
      evidence: [],
    },
  ]

  // Publish 2 cumulative checkpoints including JSON-escaped (https:\/\/...) AND Unicode-escaped (\u002f) URLs in answers (#5, #10).
  const escapedAnswerText = '{"note":"https:\\/\\/alice:secret1@proxy.example.org\\/v1","u":"https:\\u002f\\u002fbob:secret2@proxy.example.org\\u002fv2"}'
  const snap1 = {
    ...run.snapshot,
    coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: false },
    values: makeTaintedValues(`Initial ${basicAuth}`),
  }
  q.publish(
    claimed,
    1,
    {
      snapshot: snap1,
      answers: {
        ['1'.repeat(64)]: { text: escapedAnswerText, inputTokens: 12, outputTokens: 6 },
      },
    },
    false,
  )
  const snap2 = {
    ...run.snapshot,
    coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: false },
    values: makeTaintedValues(`Updated ${basicAuth}`),
  }
  q.publish(
    q.get(job.id),
    2,
    {
      snapshot: snap2,
      answers: {
        ['1'.repeat(64)]: { text: escapedAnswerText, inputTokens: 12, outputTokens: 6 },
        ['2'.repeat(64)]: { text: '{"ok":"clean"}', inputTokens: 8, outputTokens: 4 },
      },
    },
    false,
  )

  // Save BOTH a scalar decision with auth URL in decision.value AND a table-cell decision with auth URL in correction.slot (#4)!
  const legacyReviews = legacy.reviews()
  legacyReviews.decide(job.id, 2, 0, valueId, { action: 'EDITED', value: `Edited ${codexOauth}` })
  legacyReviews.decide(job.id, 2, 1, tableValueId, {
    action: 'EDITED',
    path: ['records', 0, 'entries', 0, colUrlA],
    value: 'Reviewed Alpha',
  })
  q.command(job.id, 'PAUSE')
  q.finish(claimed)
  assert.equal(q.get(job.id).state, 'paused')

  // Also admit a CLEAN paused job in the same legacy archive to prove clean jobs stay resumable (#7, #8).
  const cleanRev = legacy.saveLegacySchema(p.id, definition, 1)
  const cleanSelId = randomUUID()
  const cleanInputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s2.id,
    documentId: s2.documentId,
    sourceName: s2.name,
    sourceSha256: s2.sha256,
    sourceDigest: s2.digest,
    generation: s2.generation,
    incompletePages: [],
    schemaRevisionId: cleanRev.id,
    schema: definition,
    selectionId: cleanSelId,
    strategy: 'ARTICLE',
    mode: 'single',
  }
  const cleanJob = q.admit(randomUUID(), cleanInputs)
  const claimedClean = q.claim()!
  const cleanSnap = {
    ...run.snapshot,
    coverage: { ...run.snapshot.coverage, sourceGeneration: s2.generation, processingComplete: false },
    values: [{ ...val0, selectionId: cleanSelId, schemaRevisionId: cleanRev.id, fieldId: 'one', node: definition.schemaNodes[0] }],
  }
  q.publish(claimedClean, 1, { snapshot: cleanSnap, answers: {} }, false)
  q.command(cleanJob.id, 'PAUSE')
  q.finish(claimedClean)
  assert.equal(q.get(cleanJob.id).state, 'paused')
  db.close()

  // Opening via vault.access triggers automatic pre-upgrade backup() AND migrate() to v4.
  let migratedDb!: DatabaseSync
  let migratedQ!: Queue
  let migratedDefs!: DefinitionStore
  let migratedReviews!: Reviews
  const app = access(root, (openedDb, profile) => {
    migratedDb = openedDb
    migratedQ = new Queue(openedDb)
    migratedDefs = new DefinitionStore(migratedQ)
    migratedReviews = new Reviews(migratedQ)
    new Library(migratedQ, profile, parse)
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = app
  assert.equal((await app.call('archive', {})).recovery, false)

  // 1. Automatic pre-upgrade backup raw SQLite bytes contain ZERO credentials/auth URLs (incl. escaped slashes & correction.slot).
  const copies = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const preUpgradeBackupDir = join(parent, copies[0]!)
  const preUpgradeBytes = readFileSync(join(preUpgradeBackupDir, 'archive.sqlite'))
  for (const leak of ['auth.openai.com', 'researcher:topsecret', 'alice:secret1', 'bob:secret2']) {
    assert.equal(preUpgradeBytes.includes(leak), false, `pre-upgrade backup must not contain ${leak}`)
  }

  // 2. Migrated active v4 archive passes verifyCheckpoints, uses collision-free Redacted field <hash>, keeps cell & scalar reviews attached,
  //    stops the tainted job (#7/#8), and keeps the clean job paused!
  verifyCheckpoints(migratedDb)
  const migratedRev = migratedDefs.getSchemaRevision(savedRev.id)
  const redactedFieldId = migratedRev.definition.schemaNodes[0]!.id
  assert.match(redactedFieldId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const redactedColA = migratedRev.definition.schemaNodes[1]!.children![0]!.name
  const redactedColB = migratedRev.definition.schemaNodes[1]!.children![1]!.name
  assert.match(redactedColA, /^Redacted field [0-9a-f]{8}$/)
  assert.match(redactedColB, /^Redacted field [0-9a-f]{8}$/)
  assert.notEqual(redactedColA, redactedColB, 'two distinct credentialed URL columns MUST NOT collide (#6)')

  const migratedProject = migratedDb.prepare('SELECT name FROM project WHERE id=?').get(p.id) as { name: string }
  assert.equal(migratedProject.name.includes('researcher:topsecret'), false)

  const reviewedPage = migratedReviews.read(job.id, 2)
  assert.equal(reviewedPage.values[0]!.fieldId, redactedFieldId)
  assert.equal(reviewedPage.values[0]!.node.id, redactedFieldId)
  assert.match(reviewedPage.values[0]!.node.description ?? '', /^Read via \[redacted-url:[0-9a-f]{8}\]$/)
  assert.equal(reviewedPage.values[0]!.historicalCorrection, null)
  assert.equal(reviewedPage.values[0]!.correction?.decision.action, 'EDITED')
  assert.equal(String(reviewedPage.values[0]!.correction?.decision.value).includes('auth.openai.com'), false)

  // Table value preserves BOTH distinct columns without collision AND keeps cell edit attached via rewritten correction.slot (#4, #6)!
  const tableVal = reviewedPage.values[1]!
  const row0 = (tableVal.modelValue as Array<Record<string, unknown>>)[0]!
  assert.equal(row0[redactedColA], 'Cell Alpha', 'column A cell value must survive under consistent redacted column name')
  assert.equal(row0[redactedColB], 'Cell Beta', 'column B cell value must NOT be overwritten by column A')
  assert.equal(tableVal.historicalCorrection, null, 'rewritten table value keeps cell correction attached')
  assert.deepEqual(tableVal.editedCells, [
    { path: ['records', 0, 'entries', 0, redactedColA], value: 'Reviewed Alpha' },
  ])
  const slotRows = migratedDb.prepare('SELECT slot FROM correction WHERE job=?').all(job.id) as Array<{ slot: string }>
  assert.ok(slotRows.every(r => !r.slot.includes('alice:secret1') && !r.slot.includes('bob:secret2')))

  // Tainted open job was cleanly stopped (#7/#8); clean open job stays paused!
  assert.equal(migratedQ.get(job.id).state, 'stopped')
  assert.equal(migratedQ.get(cleanJob.id).state, 'paused')

  // Manual v4 backup also has ZERO leaks.
  const manualBackupDir = join(parent, 'manual-v4-scrub-backup')
  await app.call('backup', { destination: manualBackupDir })
  const manualBackupBytes = readFileSync(join(manualBackupDir, 'archive.sqlite'))
  for (const leak of ['auth.openai.com', 'researcher:topsecret', 'alice:secret1', 'bob:secret2']) {
    assert.equal(manualBackupBytes.includes(leak), false, `manual backup must not contain ${leak}`)
  }

  app.close()
  live = undefined
  const activeV4Bytes = readFileSync(join(root, 'archive.sqlite'))
  for (const leak of ['auth.openai.com', 'researcher:topsecret', 'alice:secret1', 'bob:secret2']) {
    assert.equal(activeV4Bytes.includes(leak), false, `active migrated archive must not retain ${leak}`)
  }

  // 3. Restoring the scrubbed pre-upgrade backup keeps the tainted job stopped (refusing broken resume)
  //    while the clean paused job resumes cleanly to completion!
  const restoredDir = join(parent, 'restored-from-scrubbed-backup')
  restore(preUpgradeBackupDir, restoredDir)
  const restoredDb = new DatabaseSync(join(restoredDir, 'archive.sqlite'))
  try {
    migrate(restoredDb)
    verifyCheckpoints(restoredDb)
    const restoredQ = new Queue(restoredDb)
    const restoredLib = new Library(restoredQ, restoredDir, parse)
    assert.equal(restoredQ.get(job.id).state, 'stopped', 'restored tainted job must be terminal stopped')
    assert.equal(restoredQ.get(cleanJob.id).state, 'paused', 'restored clean job remains paused')

    let workerStarts = 0
    const restoredEngine = new Engine(restoredQ, restoredLib, async (runningJob) => {
      workerStarts += 1
      return {
        finished: Promise.resolve().then(() => {
          const finalSnap = {
            ...cleanSnap,
            coverage: { ...cleanSnap.coverage, processingComplete: true },
            values: [{ ...cleanSnap.values[0], selectionId: runningJob.inputs.selectionId, modelValue: 'Resumed Clean Value' }],
          }
          restoredQ.publish(runningJob, 1, { snapshot: finalSnap, answers: {} }, true)
        }),
        control() {},
      }
    })
    assert.throws(() => restoredEngine.resume(job.id, false), /Cannot resume extraction/)
    restoredEngine.resume(cleanJob.id, false)
    await restoredEngine.idle()
    assert.equal(workerStarts, 1)
    assert.equal(restoredQ.get(cleanJob.id).state, 'complete')
  } finally {
    restoredDb.close()
  }
})

test('v3→v4 migration and backups scrub Unicode-escaped project names (#4), preserve colliding table columns (#6), rewrite object disagreement node-ID paths (#7), and never reactivate superseded historical corrections (#8)', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)

  const escapedProjectName = 'Source https:\\u002f\\u002falice:secret@example.org'
  const colUrl = 'https://alice:secret@example.org'
  const expectedBaseTag = createHash('sha256').update('free-redacted-field-name:' + colUrl).digest('hex').slice(0, 8)
  const collidingColName = `Redacted field ${expectedBaseTag}`
  const expectedSuffixedColName = `${collidingColName} 2`
  const childIdUrl = 'https://child-id:secret@example.org/node'
  const v1Url = 'https://alice:pw1@a.example'
  const v2Url = 'https://bob:pw2@b.example'

  db.exec(legacyReviewsV4)
  const p = legacy.createProject(escapedProjectName)
  const s1 = await legacy.importPDF(p.id, file)

  const tableField = {
    id: 'tbl-collision',
    name: 'entries',
    type: 'array' as const,
    children: [
      { id: 'col-tainted', name: colUrl, type: 'string' as const },
      { id: 'col-benign', name: collidingColName, type: 'string' as const },
    ],
  }
  const objectField = {
    id: 'obj-disagree',
    name: 'details',
    type: 'object' as const,
    children: [
      { id: childIdUrl, name: 'amount', type: 'string' as const },
    ],
  }
  const urlScalarField = {
    id: 'fld-url-scalar',
    name: 'source_link',
    type: 'string' as const,
  }
  const descScalarFieldV1 = {
    id: 'fld-desc-scalar',
    name: 'note',
    type: 'string' as const,
    description: `Read from ${v1Url}`,
  }
  const descScalarFieldV2 = {
    id: 'fld-desc-scalar',
    name: 'note',
    type: 'string' as const,
    description: `Read from ${v2Url}`,
  }
  const fullDef = {
    recordScope: 'document' as const,
    recordDescription: 'Historical ledger record',
    schemaNodes: [tableField, objectField, urlScalarField, descScalarFieldV2],
  }
  const savedRev = legacy.saveLegacySchema(p.id, fullDef, 1)

  const run = reading('article')
  const selectionId = randomUUID()
  const inputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: savedRev.id,
    schema: fullDef,
    selectionId,
    strategy: 'ARTICLE',
    mode: 'single',
  }
  const job = q.admit(randomUUID(), inputs)
  const claimed = q.claim()!
  const baseVal = run.snapshot.values[0]

  const tableVal = {
    ...baseVal,
    id: 'val-table-collision',
    path: ['records', 0, 'entries'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: tableField.id,
    node: tableField,
    modelValue: [{ [colUrl]: 'Secret Cell Alpha', [collidingColName]: 'Benign Cell Beta' }],
    evidence: [],
    check: {
      protocol: 2 as const,
      judgments: [
        { technique: 'token' as const, path: ['records', 0, 'entries', 0, colUrl], status: 'ok' as const, label: 1 as const },
      ],
      support: {
        protocol: 1 as const,
        model: { name: 'checker' },
        judgments: [
          { path: ['records', 0, 'entries', 0, colUrl], status: 'ok' as const, label: 1 as const },
        ],
      },
    },
  }
  const disagreeVal = {
    ...baseVal,
    id: 'val-disagreement-id',
    path: ['records', 0, 'details'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: objectField.id,
    node: objectField,
    modelValue: { amount: null },
    evidence: [],
    disagreement: [
      {
        path: [childIdUrl],
        alternatives: [
          { value: '10', segments: ['s1'] },
          { value: '20', segments: ['s2'] },
        ],
      },
    ],
  }
  const makeUrlVal = (val: string) => ({
    ...baseVal,
    id: 'val-url-change',
    path: ['records', 0, 'source_link'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: urlScalarField.id,
    node: urlScalarField,
    modelValue: val,
    evidence: [],
  })
  const makeDescVal = (node: typeof descScalarFieldV1) => ({
    ...baseVal,
    id: 'val-desc-change',
    path: ['records', 0, 'note'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: node.id,
    node,
    modelValue: 'Unchanged text',
    evidence: [],
  })

  // Checkpoint v1: approve urlScalarField (v1Url) and descScalarField (v1Url description).
  q.publish(
    claimed,
    1,
    {
      snapshot: {
        ...run.snapshot,
        coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: false },
        values: [tableVal, disagreeVal, makeUrlVal(v1Url), makeDescVal(descScalarFieldV1)],
      },
      answers: {},
    },
    false,
  )
  const legacyReviews = legacy.reviews()
  legacyReviews.decide(job.id, 1, 0, 'val-url-change', { action: 'APPROVED' })
  legacyReviews.decide(job.id, 1, 1, 'val-desc-change', { action: 'APPROVED' })

  // Checkpoint v2: BOTH urlScalarField and descScalarField change to v2Url (unreviewed at v2!),
  // while tableVal gets a cell edit on the colliding column and disagreeVal gets an APPROVED choice!
  q.publish(
    q.get(job.id),
    2,
    {
      snapshot: {
        ...run.snapshot,
        coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: true },
        values: [tableVal, disagreeVal, makeUrlVal(v2Url), makeDescVal(descScalarFieldV2)],
      },
      answers: {},
    },
    true,
  )
  legacyReviews.decide(job.id, 2, 2, 'val-table-collision', {
    action: 'EDITED',
    path: ['records', 0, 'entries', 0, colUrl],
    value: 'Reviewed Colliding Alpha',
  })
  legacyReviews.decide(job.id, 2, 3, 'val-table-collision', {
    action: 'APPROVED',
    path: ['records', 0, 'entries', 0, collidingColName],
  })
  legacyReviews.decide(job.id, 2, 4, 'val-disagreement-id', {
    action: 'APPROVED',
    choices: [{ path: [childIdUrl], value: '10' }],
  })
  // Confirm pre-migration baseline: v2 has remaining === 2 (val-url-change and val-desc-change are unreviewed!).
  const preMigrationV2 = legacyReviews.read(job.id, 2)
  assert.equal(preMigrationV2.remaining, 2)
  db.close()

  // Trigger v3→v4 migration + automatic pre-upgrade backup.
  let migratedDb!: DatabaseSync
  let migratedDefs!: DefinitionStore
  let migratedReviews!: Reviews
  const app = access(root, (openedDb, profile) => {
    migratedDb = openedDb
    const mq = new Queue(openedDb)
    migratedDefs = new DefinitionStore(mq)
    migratedReviews = new Reviews(mq)
    new Library(mq, profile, parse)
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = app
  assert.equal((await app.call('archive', {})).recovery, false)

  // Verify pre-upgrade backup & migrated archive have ZERO raw credential leaks (including Unicode-escaped project name #4).
  const copies = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const preUpgradeBackupDir = join(parent, copies[0]!)
  const preUpgradeBytes = readFileSync(join(preUpgradeBackupDir, 'archive.sqlite'))
  for (const leak of ['alice:secret', 'child-id:secret', 'alice:pw1', 'bob:pw2']) {
    assert.equal(preUpgradeBytes.includes(leak), false, `pre-upgrade backup must not contain ${leak}`)
  }

  // Verify migrated archive invariants (#4, #6, #7, #8)!
  const verifyMigrated = (checkDb: DatabaseSync, checkDefs: DefinitionStore, checkReviews: Reviews, label: string) => {
    verifyCheckpoints(checkDb)
    // #4: Unicode-escaped project name scrubbed cleanly.
    const projRow = checkDb.prepare('SELECT name FROM project WHERE id=?').get(p.id) as { name: string }
    assert.equal(projRow.name.includes('alice:secret'), false, `${label}: project name scrubbed`)
    assert.match(projRow.name, /^Source \[redacted-url:[0-9a-f]{8}\]$/, `${label}: project name keeps benign prefix`)

    // #6: Colliding table columns stay distinct across schema_revision, modelValue, check.judgments, and correction.slot!
    const rev = checkDefs.getSchemaRevision(savedRev.id)
    const cols = rev.definition.schemaNodes[0]!.children!
    assert.equal(cols[0]!.name, expectedSuffixedColName, `${label}: tainted column gets collision suffix 2`)
    assert.equal(cols[1]!.name, collidingColName, `${label}: pre-existing benign column keeps original name`)

    // #7: Disagreement child node.id rewritten to valid UUIDv4 in schema_revision, part.disagreement, AND correction.decision.choices!
    const redactedChildUuid = rev.definition.schemaNodes[1]!.children![0]!.id
    assert.match(redactedChildUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    const page2 = checkReviews.read(job.id, 2)
    const mTable = page2.values.find(v => v.id === 'val-table-collision')!
    const mRow0 = (mTable.modelValue as Array<Record<string, unknown>>)[0]!
    assert.equal(mRow0[expectedSuffixedColName], 'Secret Cell Alpha', `${label}: suffixed column cell preserved`)
    assert.equal(mRow0[collidingColName], 'Benign Cell Beta', `${label}: pre-existing column cell NOT overwritten`)
    assert.deepEqual(mTable.editedCells, [
      { path: ['records', 0, 'entries', 0, expectedSuffixedColName], value: 'Reviewed Colliding Alpha' },
    ], `${label}: table cell correction stays attached to suffixed column`)
    assert.deepEqual(mTable.check?.judgments[0]?.path, ['records', 0, 'entries', 0, expectedSuffixedColName])
    if (mTable.check?.protocol === 2) {
      assert.deepEqual(mTable.check.support?.judgments[0]?.path, ['records', 0, 'entries', 0, expectedSuffixedColName])
    }

    const mDisagree = page2.values.find(v => v.id === 'val-disagreement-id')!
    assert.equal(mDisagree.node.children![0]!.id, redactedChildUuid)
    assert.deepEqual(mDisagree.disagreement![0]!.path, [redactedChildUuid], `${label}: disagreement path uses child UUID`)
    assert.equal(mDisagree.correction?.decision.action, 'APPROVED', `${label}: disagreement approval stays attached`)
    assert.deepEqual(
      (mDisagree.correction?.decision.choices as Array<{ path: string[]; value: unknown }>)[0]?.path,
      [redactedChildUuid],
      `${label}: correction.decision.choices path uses child UUID`,
    )

    // #8: Superseded historical v1 approvals MUST NOT reactivate on v2!
    const mUrlV2 = page2.values.find(v => v.id === 'val-url-change')!
    const mDescV2 = page2.values.find(v => v.id === 'val-desc-change')!
    assert.equal(page2.remaining, 2, `${label}: v2 MUST still require review on both changed values (#8)`)
    assert.equal(mUrlV2.correction, null, `${label}: v1 approval for alice:pw1 MUST NOT approve bob:pw2`)
    assert.ok(mUrlV2.historicalCorrection, `${label}: v1 approval retained as historicalCorrection`)
    assert.match(String(mUrlV2.modelValue), /^\[redacted-url:[0-9a-f]{8}\]$/)
    assert.equal(mDescV2.correction, null, `${label}: v1 approval MUST NOT reactivate when destructive description deletion collides`)
    assert.ok(mDescV2.historicalCorrection, `${label}: v1 desc approval retained as historicalCorrection`)

    // Historical v1 URL AND description values stay distinct from v2 and preserve BOTH active v1 approvals (#5)!
    const page1 = checkReviews.read(job.id, 1)
    const mUrlV1 = page1.values.find(v => v.id === 'val-url-change')!
    const mDescV1 = page1.values.find(v => v.id === 'val-desc-change')!
    assert.notEqual(mUrlV1.modelValue, mUrlV2.modelValue, `${label}: distinct URLs produce distinct redacted tokens`)
    assert.equal(mUrlV1.correction?.decision.action, 'APPROVED', `${label}: v1 URL approval remains active on checkpoint 1`)
    assert.equal(mUrlV1.historicalCorrection, null, `${label}: v1 URL approval is active, not historical, on checkpoint 1`)
    assert.notEqual(mDescV1.node.description, mDescV2.node.description, `${label}: distinct description URLs stay distinct (#5)`)
    assert.match(mDescV1.node.description ?? '', /^Read from \[redacted-url:[0-9a-f]{8}\]$/)
    assert.match(mDescV2.node.description ?? '', /^Read from \[redacted-url:[0-9a-f]{8}\]$/)
    assert.equal(mDescV1.correction?.decision.action, 'APPROVED', `${label}: v1 description approval remains active on checkpoint 1 (#5)`)
    assert.equal(mDescV1.historicalCorrection, null, `${label}: v1 description approval is active, not historical, on checkpoint 1 (#5)`)
  }

  verifyMigrated(migratedDb, migratedDefs, migratedReviews, 'active v4')

  app.close()
  live = undefined
  const activeV4Bytes = readFileSync(join(root, 'archive.sqlite'))
  for (const leak of ['alice:secret', 'child-id:secret', 'alice:pw1', 'bob:pw2']) {
    assert.equal(activeV4Bytes.includes(leak), false, `active migrated archive must not retain ${leak}`)
  }

  // Restore from pre-upgrade backup and verify ALL invariants hold on the restored copy too!
  const restoredDir = join(parent, 'restored-r15-backup')
  restore(preUpgradeBackupDir, restoredDir)
  const restoredDb = new DatabaseSync(join(restoredDir, 'archive.sqlite'))
  try {
    migrate(restoredDb)
    const rq = new Queue(restoredDb)
    verifyMigrated(restoredDb, new DefinitionStore(rq), new Reviews(rq), 'restored backup')
  } finally {
    restoredDb.close()
  }
})

test('Round 16 scrubbing preserves website+email project_chat rows (#4), isolates sibling nested field collisions (#6), and keeps legacy auth-endpoint selections openable in Workspace.state (#7)', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)

  const colUrl = 'https://alice:secret@example.org'
  const baseTag = createHash('sha256').update('free-redacted-field-name:' + colUrl).digest('hex').slice(0, 8)
  const unsuffixedName = `Redacted field ${baseTag}`
  const suffixedName = `${unsuffixedName} 2`
  const firstChildId = 'first-tainted-child-id'
  const secondChildId = 'second-tainted-child-id'
  const authBaseUrl = 'https://auth.openai.com/codex/device'

  db.exec(legacyReviewsV4)
  db.exec(legacyConnectionsV6)
  const p = legacy.createProject('Sibling Scopes & Auth Endpoint')
  const s1 = await legacy.importPDF(p.id, file)

  // #6: Wrapper object with TWO sibling child objects ("first" and "second") sharing the SAME tainted child name,
  // where ONLY "second" also contains a legitimate field named `Redacted field <baseTag>`!
  const wrapperField = {
    id: 'obj-wrapper',
    name: 'wrapper',
    type: 'object' as const,
    children: [
      {
        id: 'obj-first',
        name: 'first',
        type: 'object' as const,
        children: [
          { id: firstChildId, name: colUrl, type: 'string' as const },
        ],
      },
      {
        id: 'obj-second',
        name: 'second',
        type: 'object' as const,
        children: [
          { id: secondChildId, name: colUrl, type: 'string' as const },
          { id: 'col-legit', name: unsuffixedName, type: 'string' as const },
        ],
      },
    ],
  }
  const nestedDef = {
    recordScope: 'document' as const,
    recordDescription: 'Nested sibling scope record',
    schemaNodes: [wrapperField],
  }
  const savedRev = legacy.saveLegacySchema(p.id, nestedDef, 1)

  // #7: Legacy connection & job selection whose target.baseUrl is the queryless Codex device auth URL!
  const legacyTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'legacy-model',
    baseUrl: authBaseUrl,
    contextTokens: 32_768,
    maxTokens: 4_096,
    credential: 'none' as const,
  }
  db.prepare('INSERT INTO connection VALUES(?,?,?,?)').run(root, legacyTarget.id, JSON.stringify(legacyTarget), 'active')
  db.prepare('INSERT INTO assignment VALUES(?,?,?)').run(root, 'extract', legacyTarget.id)

  const run = reading('article')
  const selectionId = randomUUID()
  const inputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: savedRev.id,
    schema: nestedDef,
    selectionId,
    target: legacyTarget,
    model: legacyTarget.model,
    strategy: 'ARTICLE',
    mode: 'single',
  }
  const job = q.admit(randomUUID(), inputs)
  const claimed = q.claim()!
  const baseVal = run.snapshot.values[0]
  const wrapperVal = {
    ...baseVal,
    id: 'val-nested-siblings',
    path: ['records', 0, 'wrapper'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: wrapperField.id,
    node: wrapperField,
    modelValue: {
      first: { [colUrl]: null },
      second: { [colUrl]: 'Second Tainted Cell', [unsuffixedName]: 'Second Benign Cell' },
    },
    evidence: [],
    disagreement: [
      {
        path: ['obj-first', firstChildId],
        alternatives: [
          { value: 'First Opt A', segments: ['s1'] },
          { value: 'First Opt B', segments: ['s2'] },
        ],
      },
    ],
    check: {
      protocol: 2 as const,
      judgments: [
        { technique: 'token' as const, path: ['records', 0, 'wrapper', 'second', colUrl], status: 'ok' as const, label: 1 as const },
      ],
    },
  }
  q.publish(
    claimed,
    1,
    {
      snapshot: {
        ...run.snapshot,
        coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: false },
        values: [wrapperVal],
      },
      answers: {},
    },
    false,
  )
  const legacyReviews = legacy.reviews()
  legacyReviews.decide(job.id, 1, 0, 'val-nested-siblings', {
    action: 'APPROVED',
    choices: [{ path: ['obj-first', firstChildId], value: 'First Opt A' }],
  })
  q.command(job.id, 'PAUSE')
  q.finish(claimed)
  db.close()

  // Trigger v3→v4 migration + automatic pre-upgrade backup.
  let migratedDb!: DatabaseSync
  let migratedQ!: Queue
  let migratedDefs!: DefinitionStore
  let migratedReviews!: Reviews
  let migratedChat!: ProjectChatStore
  const app = access(root, (openedDb, profile) => {
    migratedDb = openedDb
    migratedQ = new Queue(openedDb)
    migratedDefs = new DefinitionStore(migratedQ)
    migratedReviews = new Reviews(migratedQ)
    migratedChat = new ProjectChatStore(migratedQ)
    const lib = new Library(migratedQ, profile, parse)
    const conns = new Connections(migratedQ, profile, async () => { throw Error('missing') })
    const eng = new Engine(migratedQ, lib, async () => { throw Error('unused') })
    const ws = new Workspace(migratedQ, lib, conns, eng, migratedReviews, async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {})).recovery, false)

  // #4: Append legitimate website+email instruction row to v4 project_chat, then take a manual backup -> row MUST survive!
  migratedChat.append(p.id, { kind: 'instruction', text: 'https://example.org', answer: 'editor@example.org' })
  // Also directly insert a genuine credentialed row to prove real leaks are still deleted on backup.
  migratedDb.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)').run(
    randomUUID(),
    p.id,
    JSON.stringify({ kind: 'instruction', text: 'https://mallory:secret@evil.example', answer: 'ok' }),
    new Date().toISOString(),
  )
  const manualBackupDir = join(parent, 'r16-manual-backup')
  await app.call('backup', { destination: manualBackupDir })

  // Verify pre-upgrade and manual backup raw SQLite bytes have ZERO auth URLs.
  const copies = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const preUpgradeBackupDir = join(parent, copies[0]!)
  for (const dir of [preUpgradeBackupDir, manualBackupDir]) {
    const rawBytes = readFileSync(join(dir, 'archive.sqlite'))
    assert.equal(rawBytes.includes('alice:secret'), false)
    assert.equal(rawBytes.includes('mallory:secret'), false)
    assert.equal(rawBytes.includes('auth.openai.com'), false)
  }

  // #7: Active Workspace.state({ projectId }) succeeds cleanly with redacted inert baseUrl and stopped job!
  const activeState = await app.call('state', { projectId: p.id }) as any
  assert.equal(activeState.jobs.length, 1)
  assert.equal(activeState.jobs[0].state, 'stopped')
  assert.equal(activeState.jobs[0].inputs.target.baseUrl, 'https://redacted.invalid')

  const verifyNested = (checkDb: DatabaseSync, checkDefs: DefinitionStore, checkReviews: Reviews, label: string) => {
    verifyCheckpoints(checkDb)
    // #6: Schema preserves UNSUFFIXED name in "first" and SUFFIXED name in "second"!
    const rev = checkDefs.getSchemaRevision(savedRev.id)
    const firstChildren = rev.definition.schemaNodes[0]!.children![0]!.children!
    const secondChildren = rev.definition.schemaNodes[0]!.children![1]!.children!
    assert.equal(firstChildren[0]!.name, unsuffixedName, `${label}: first sibling keeps unsuffixed name`)
    assert.equal(secondChildren[0]!.name, suffixedName, `${label}: second colliding sibling gets suffix 2`)
    assert.equal(secondChildren[1]!.name, unsuffixedName, `${label}: second benign sibling keeps original name`)

    // Reviews.read() validates durableValueSchema (including disagreement in first & check.judgments in second) cleanly!
    const page = checkReviews.read(job.id, 1)
    const val = page.values[0]!
    const mv = val.modelValue as { first: Record<string, unknown>; second: Record<string, unknown> }
    assert.equal(Object.hasOwn(mv.first, unsuffixedName), true, `${label}: first.modelValue matches first schema name`)
    assert.equal(Object.hasOwn(mv.first, suffixedName), false, `${label}: first.modelValue NOT polluted by second's suffix`)
    assert.equal(mv.first[unsuffixedName], null)
    assert.equal(mv.second[suffixedName], 'Second Tainted Cell', `${label}: second.modelValue uses suffixed name`)
    assert.equal(mv.second[unsuffixedName], 'Second Benign Cell', `${label}: second benign cell preserved`)
    assert.deepEqual(val.check?.judgments[0]?.path, ['records', 0, 'wrapper', 'second', suffixedName])
    assert.equal(val.correction?.decision.action, 'APPROVED', `${label}: disagreement approval stays attached`)
    const approvedVal = val.correction?.decision.value as { first: Record<string, unknown>; second: Record<string, unknown> }
    assert.equal(approvedVal.first[unsuffixedName], 'First Opt A', `${label}: correction.decision.value first uses unsuffixed name`)
    assert.equal(approvedVal.second[suffixedName], 'Second Tainted Cell', `${label}: correction.decision.value second uses suffixed name`)
  }

  verifyNested(migratedDb, migratedDefs, migratedReviews, 'active v4')
  app.close()
  live = undefined

  // Restore manual backup and verify #4 (website+email chat row survived, real leak deleted), #6, and #7 (Workspace.state opens)!
  const restoredDir = join(parent, 'r16-restored-backup')
  restore(manualBackupDir, restoredDir)
  const restoredDb = new DatabaseSync(join(restoredDir, 'archive.sqlite'))
  try {
    migrate(restoredDb)
    const rq = new Queue(restoredDb)
    const rLib = new Library(rq, restoredDir, parse)
    const rConns = new Connections(rq, restoredDir, async () => { throw Error('missing') })
    const rEng = new Engine(rq, rLib, async () => { throw Error('unused') })
    const rRev = new Reviews(rq)
    const rChat = new ProjectChatStore(rq)
    const rWs = new Workspace(rq, rLib, rConns, rEng, rRev, async () => {}, render, async () => ({ ready: true }))

    verifyNested(restoredDb, new DefinitionStore(rq), rRev, 'restored backup')
    const restoredChat = rChat.list(p.id)
    assert.equal(restoredChat.length, 1, 'legitimate website+email instruction MUST survive backup while real leak is deleted (#4)')
    assert.deepEqual(restoredChat[0]!.entry, { kind: 'instruction', text: 'https://example.org', answer: 'editor@example.org' })

    const restoredState = await rWs.call('state', { projectId: p.id }) as any
    assert.equal(restoredState.jobs[0].state, 'stopped')
    assert.equal(restoredState.jobs[0].inputs.target.baseUrl, 'https://redacted.invalid')
  } finally {
    restoredDb.close()
  }
})

test('Round 17 scrubbing catches RFC 3986 parens/apostrophes (#2), explicit-port auth.openai.com with remembered keychain cleanup (#5, #6), and scoped snapshot.records when optional sibling is omitted (#7)', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)

  const parenCred = 'https://reader:p(ass)@example.org/file'
  const apostropheCred = "https://O'Neil:example@example.org/doc"
  const colUrl = 'https://alice:secret@example.org'
  const baseTag = createHash('sha256').update('free-redacted-field-name:' + colUrl).digest('hex').slice(0, 8)
  const unsuffixedName = `Redacted field ${baseTag}`
  const suffixedName = `${unsuffixedName} 2`
  const portAuthUrl = 'https://auth.openai.com:8443/v1'

  db.exec(legacyReviewsV4)
  db.exec(legacyConnectionsV6)
  const p = legacy.createProject(`Refs ${parenCred} and ${apostropheCred}`)
  const s1 = await legacy.importPDF(p.id, file)

  // #7: Nested object `second` has BOTH `colUrl` and `unsuffixedName` in schema,
  //     but `unsuffixedName` is OMITTED from the actual extraction result (`modelValue` AND `snapshot.records[0]`)!
  const wrapperField = {
    id: 'obj-wrapper',
    name: 'wrapper',
    type: 'object' as const,
    children: [
      {
        id: 'obj-second',
        name: 'second',
        type: 'object' as const,
        children: [
          { id: 'col-tainted', name: colUrl, type: 'string' as const },
          { id: 'col-optional-legit', name: unsuffixedName, type: 'string' as const },
        ],
      },
    ],
  }
  const nestedDef = {
    recordScope: 'document' as const,
    recordDescription: 'Record with omitted optional sibling',
    schemaNodes: [wrapperField],
  }
  const savedRev = legacy.saveLegacySchema(p.id, nestedDef, 1)

  // #5 & #6: Remembered legacy connection on explicit-port `https://auth.openai.com:8443/v1`!
  const legacyRememberedTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'legacy-port-model',
    baseUrl: portAuthUrl,
    contextTokens: 32_768,
    maxTokens: 4_096,
    credential: 'remembered' as const,
  }
  const expectedKeyringAcct = connectionKeyringAccount(root, legacyRememberedTarget)
  const mockKeyring = new Map<string, string>([[expectedKeyringAcct, 'sk-orphaned-remembered-secret']])
  db.prepare('INSERT INTO connection VALUES(?,?,?,?)').run(root, legacyRememberedTarget.id, JSON.stringify(legacyRememberedTarget), 'active')
  db.prepare('INSERT INTO assignment VALUES(?,?,?)').run(root, 'extract', legacyRememberedTarget.id)

  const run = reading('article')
  const selectionId = randomUUID()
  const inputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: savedRev.id,
    schema: nestedDef,
    selectionId,
    target: legacyRememberedTarget,
    model: legacyRememberedTarget.model,
    strategy: 'ARTICLE',
    mode: 'single',
  }
  const job = q.admit(randomUUID(), inputs)
  const claimed = q.claim()!
  const baseVal = run.snapshot.values[0]
  const omittedSiblingModelValue = { second: { [colUrl]: 'Only Tainted Present' } }
  const wrapperVal = {
    ...baseVal,
    id: 'val-omitted-sibling',
    path: ['records', 0, 'wrapper'],
    selectionId,
    schemaRevisionId: savedRev.id,
    fieldId: wrapperField.id,
    node: wrapperField,
    modelValue: omittedSiblingModelValue,
    evidence: [],
  }
  q.publish(
    claimed,
    1,
    {
      snapshot: {
        ...run.snapshot,
        records: [{ wrapper: omittedSiblingModelValue }],
        coverage: { ...run.snapshot.coverage, sourceGeneration: s1.generation, processingComplete: true },
        values: [wrapperVal],
      },
      answers: {},
    },
    true,
  )
  db.close()

  // Open via vault.access (deletes remembered keyring accounts BEFORE v3→v4 migration commits!).
  let migratedQ!: Queue
  let migratedReviews!: Reviews
  const deletedAccts: string[] = []
  const app = access(
    root,
    (openedDb, profile) => {
      migratedQ = new Queue(openedDb)
      migratedReviews = new Reviews(migratedQ)
      const lib = new Library(migratedQ, profile, parse)
      const conns = new Connections(migratedQ, profile, async (_svc, account) => ({
        async getPassword() { return mockKeyring.get(account) ?? null },
        async setPassword(v: string) { mockKeyring.set(account, v) },
        async deleteCredential() { return mockKeyring.delete(account) },
      }))
      const eng = new Engine(migratedQ, lib, async () => { throw Error('unused') })
      const ws = new Workspace(migratedQ, lib, conns, eng, migratedReviews, async () => {}, render, async () => ({ ready: true }))
      return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
    },
    {
      deleteKeyringAccount: async (account) => {
        deletedAccts.push(account)
        mockKeyring.delete(account)
      },
    },
  )
  live = app
  assert.equal((await app.call('archive', {})).recovery, false)

  // #6: Remembered keychain entry for https://auth.openai.com:8443/v1 MUST be deleted before migration commits!
  assert.deepEqual(deletedAccts, [expectedKeyringAcct])
  assert.equal(mockKeyring.has(expectedKeyringAcct), false, 'remembered OS keychain entry MUST NOT be orphaned after scrubbing (#6)')

  // #5: Workspace.state() loads cleanly (no invalid_connection!), with redacted inert baseUrl!
  const state = await app.call('state', { projectId: p.id }) as any
  assert.equal(state.connections.length, 0, 'scrubbed auth.openai.com:8443 connection marked forgotten and hidden from list')
  assert.equal(state.jobs[0].inputs.target.baseUrl, 'https://redacted.invalid')

  // #2: Project name scrubbed of paren & apostrophe credential URLs.
  assert.equal(state.projects[0].name.includes('p(ass)'), false)
  assert.equal(state.projects[0].name.includes("O'Neil"), false)

  // #7: BOTH value.modelValue AND snapshot.records[0].wrapper MUST use the exact same suffixed key even though optional sibling was omitted!
  const page = migratedReviews.read(job.id, 1)
  const latestPacket = migratedQ.latest(job.id, 1)!
  assert.deepEqual(page.values[0]!.modelValue, { second: { [suffixedName]: 'Only Tainted Present' } })
  assert.deepEqual(
    latestPacket.snapshot.records[0],
    { wrapper: { second: { [suffixedName]: 'Only Tainted Present' } } },
    'snapshot.records[0] MUST match modelValue using scoped suffixed key (#7)',
  )

  app.close()
  live = undefined
  const activeBytes = readFileSync(join(root, 'archive.sqlite'))
  for (const leak of ['p(ass)', "O'Neil", 'alice:secret', 'auth.openai.com']) {
    assert.equal(activeBytes.includes(leak), false, `active archive must not retain ${leak}`)
  }

  // Also test already-v4 archive repair (#5, #6): directly inject a legacy v4 auth.openai.com:8443 connection & reopen via vault.access!
  const v4LegacyTarget = { ...legacyRememberedTarget, id: randomUUID() }
  const v4Acct = connectionKeyringAccount(root, v4LegacyTarget)
  mockKeyring.set(v4Acct, 'sk-v4-orphaned-secret')
  const rawDb = new DatabaseSync(join(root, 'archive.sqlite'))
  rawDb
    .prepare('INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(root, v4LegacyTarget.id, 'Legacy Port', v4LegacyTarget.provider, v4LegacyTarget.baseUrl, v4LegacyTarget.credential, 'v1-model', v4LegacyTarget.model, 'active')
  rawDb.close()

  const v4Deleted: string[] = []
  const app2 = access(
    root,
    (openedDb, profile) => {
      const q2 = new Queue(openedDb)
      const lib2 = new Library(q2, profile, parse)
      const conns2 = new Connections(q2, profile, async (_svc, account) => ({
        async getPassword() { return mockKeyring.get(account) ?? null },
        async setPassword(v: string) { mockKeyring.set(account, v) },
        async deleteCredential() { return mockKeyring.delete(account) },
      }))
      const ws2 = new Workspace(q2, lib2, conns2, new Engine(q2, lib2, async () => { throw Error('unused') }), new Reviews(q2), async () => {}, render, async () => ({ ready: true }))
      return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws2.call(method, params))
    },
    {
      deleteKeyringAccount: async (account) => {
        v4Deleted.push(account)
        mockKeyring.delete(account)
      },
    },
  )
  live = app2
  assert.equal((await app2.call('archive', {})).recovery, false)
  assert.deepEqual(v4Deleted, [v4Acct])
  assert.equal(mockKeyring.has(v4Acct), false, 'already-v4 archive repair MUST also clean up remembered keychain entry (#5, #6)')
  const state2 = await app2.call('state', { projectId: p.id }) as any
  assert.equal(state2.connections.length, 0)
  app2.close()
  live = undefined
})

test('Round 18: existing v4 archives scrub newly recognized auth URLs (#2), OAuth URLs with parens/apostrophes redact in full (#3), and locked keychain fails closed before rewriting SQLite (#4)', async (t) => {
  // --- Part A (#2 & #3): Already-v4 archive with apostrophe credential URL in project.name & project_chat
  // AND OAuth URL with parentheses/apostrophes in query parameters (NO auth.openai.com connection/selection rows!) ---
  const v4 = fixture(t)
  const v4Root = v4.root
  const p = v4.lib.create('Clean')
  const apostropheCred = "https://O'Neil:example@example.org/doc"
  const oauthParensUrl = 'https://auth.openai.com/oauth/authorize?label=(test)&state=PRIVATE'
  const oauthApostropheUrl = "https://auth.openai.com/oauth/authorize?user=O'Neil&state=PRIVATE2"
  const credQueryUrl = "https://reader:p(ass)@example.org/file?label=(test)&state=PRIVATE3"
  v4.db.prepare('UPDATE project SET name=? WHERE id=?').run(
    `Study ${apostropheCred} | ${oauthParensUrl} | ${oauthApostropheUrl} | ${credQueryUrl}`,
    p.id,
  )
  const chatStore = new ProjectChatStore(v4.q)
  chatStore.append(p.id, { kind: 'message', role: 'user', text: 'Keep this clean question' })
  v4.db.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)').run(
    randomUUID(),
    p.id,
    JSON.stringify({ kind: 'message', role: 'user', text: `Leaked ${apostropheCred} and ${oauthParensUrl}` }),
    new Date().toISOString(),
  )
  v4.db.close()

  const openWs = (openedDb: DatabaseSync, profile: string) => {
    const q = new Queue(openedDb)
    const lib = new Library(q, profile, v4.parse)
    const conns = new Connections(q, profile, async () => ({
      async getPassword() { return null },
      async setPassword() {},
      async deleteCredential() { return false },
    }))
    const ws = new Workspace(q, lib, conns, new Engine(q, lib, async () => { throw Error('unused') }), new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return (method: string, params: unknown) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  }

  // Backup before reopen MUST also scrub #3 completely!
  const reopenedDb = new DatabaseSync(join(v4Root, 'archive.sqlite'))
  const backupDir = join(dirname(v4Root), 'r18-backup-' + randomUUID())
  backup(reopenedDb, v4Root, backupDir)
  reopenedDb.close()
  const backupBytes = readFileSync(join(backupDir, 'archive.sqlite'))
  for (const secret of ["O'Neil", 'PRIVATE', 'PRIVATE2', 'PRIVATE3', '&state=', 'p(ass)', 'auth.openai.com']) {
    assert.equal(backupBytes.includes(secret), false, `backup archive MUST NOT leak ${secret} (#3)`)
  }

  // Reopen existing v4 archive via vault.access -> #2 scans all v4 tables and scrubs cleanly!
  const v4App = access(v4Root, openWs)
  t.after(() => v4App.close())
  assert.equal((await v4App.call('archive', {})).recovery, false)
  const v4State = await v4App.call('state', { projectId: p.id }) as any
  assert.match(
    v4State.projects[0].name,
    /^Study \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\]$/,
    'all 4 auth/OAuth URLs including parens & apostrophes MUST be redacted in full without leaking &state=PRIVATE (#2, #3)',
  )
  const chatEntries = await v4App.call('listProjectChat', { projectId: p.id }) as any[]
  assert.equal(chatEntries.length, 1, 'tainted v4 project_chat entry deleted while clean entry preserved (#2)')
  assert.equal(chatEntries[0].entry.text, 'Keep this clean question')
  v4App.close()

  const scrubbedV4Bytes = readFileSync(join(v4Root, 'archive.sqlite'))
  for (const secret of ["O'Neil", 'PRIVATE', 'PRIVATE2', 'PRIVATE3', '&state=', 'p(ass)', 'auth.openai.com']) {
    assert.equal(scrubbedV4Bytes.includes(secret), false, `v4 active archive MUST NOT retain ${secret} (#2, #3)`)
  }

  // --- Part B (#4): Transient locked keychain during v3→v4 migration AND legacy v4 repair ---
  const legacy = legacyFixture(t, 3)
  const legacyRoot = legacy.root
  const lp = legacy.createProject('Locked Keychain Study')
  const legacyTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'manual/legacy',
    baseUrl: 'https://auth.openai.com:8443/v1',
    contextTokens: 32768,
    maxTokens: 8192,
    credential: 'remembered' as const,
  }
  const acct = connectionKeyringAccount(legacyRoot, legacyTarget)
  const keyring = new Map<string, string>([[acct, 'sk-must-not-orphan']])
  let keychainLocked = true
  legacy.db.exec(legacyConnectionsV6)
  legacy.db.prepare('INSERT INTO connection VALUES(?,?,?,?)').run(legacyRoot, legacyTarget.id, JSON.stringify(legacyTarget), 'active')
  legacy.db.close()

  const countAutoBackups = () => readdirSync(dirname(legacyRoot)).filter(n => n.startsWith('FREE-')).length
  const backupsBefore = countAutoBackups()

  // Direct migrate(db) without deleting the remembered keychain entry MUST fail closed with keyring_unavailable!
  const directCheckDb = new DatabaseSync(join(legacyRoot, 'archive.sqlite'))
  assert.throws(() => migrate(directCheckDb), /keyring_unavailable/)
  assert.equal(ver(directCheckDb), 3, 'direct migrate failure MUST leave v3 untouched')
  const untouchedRow = directCheckDb.prepare('SELECT target, state FROM connection WHERE id=?').get(legacyTarget.id) as any
  assert.equal(JSON.parse(untouchedRow.target).baseUrl, legacyTarget.baseUrl)
  assert.equal(untouchedRow.state, 'active')
  directCheckDb.close()

  // Opening via vault.access while keychain is locked -> recovery with keyring_unavailable, SQLite untouched, 0 automatic backups!
  const lockedApp = access(legacyRoot, openWs, {
    deleteKeyringAccount: async (account) => {
      if (keychainLocked) throw Error('OS keychain is locked')
      keyring.delete(account)
    },
  })
  const lockedStatus = await lockedApp.call('archive', {}) as any
  assert.equal(lockedStatus.recovery, true)
  assert.equal(lockedStatus.error, 'keyring_unavailable')
  const lockedReport = await lockedApp.call('report', {}) as string
  assert.match(lockedReport, /Archive recovery\nError keyring_unavailable$/)
  lockedApp.close()

  assert.equal(countAutoBackups(), backupsBefore, 'locked keychain MUST NOT create redundant pre-upgrade backups')
  assert.equal(keyring.has(acct), true, 'keychain entry still exists while locked')
  const afterLockedDb = new DatabaseSync(join(legacyRoot, 'archive.sqlite'), { readOnly: true })
  assert.equal(ver(afterLockedDb), 3, 'SQLite MUST stay at v3 until keychain deletion succeeds')
  assert.equal(
    JSON.parse((afterLockedDb.prepare('SELECT target FROM connection WHERE id=?').get(legacyTarget.id) as any).target).baseUrl,
    legacyTarget.baseUrl,
    'original baseUrl MUST stay intact so unlocking keychain can retry deletion (#4)',
  )
  afterLockedDb.close()

  // Unlock keychain and reopen -> deletes credential FIRST, then migrates cleanly!
  keychainLocked = false
  const unlockedApp = access(legacyRoot, openWs, {
    deleteKeyringAccount: async (account) => {
      if (keychainLocked) throw Error('OS keychain is locked')
      keyring.delete(account)
    },
  })
  t.after(() => unlockedApp.close())
  assert.equal((await unlockedApp.call('archive', {})).recovery, false)
  assert.equal(keyring.has(acct), false, 'unlocked retry MUST delete original keychain credential (#4)')
  const migratedState = await unlockedApp.call('state', { projectId: lp.id }) as any
  assert.equal(migratedState.connections.length, 0)
  unlockedApp.close()

  const finalV3MigratedBytes = readFileSync(join(legacyRoot, 'archive.sqlite'))
  assert.equal(finalV3MigratedBytes.includes('auth.openai.com'), false)

  // Repeat locked -> unlocked retry for an already-v4 archive repair!
  const v4Target = { ...legacyTarget, id: randomUUID() }
  const v4Acct = connectionKeyringAccount(legacyRoot, v4Target)
  keyring.set(v4Acct, 'sk-v4-must-not-orphan')
  const injectDb = new DatabaseSync(join(legacyRoot, 'archive.sqlite'))
  injectDb
    .prepare('INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(legacyRoot, v4Target.id, 'Legacy Locked', v4Target.provider, v4Target.baseUrl, v4Target.credential, 'v1-model', v4Target.model, 'active')
  injectDb.close()

  keychainLocked = true
  const lockedV4App = access(legacyRoot, openWs, {
    deleteKeyringAccount: async (account) => {
      if (keychainLocked) throw Error('OS keychain is locked')
      keyring.delete(account)
    },
  })
  const lockedV4Status = await lockedV4App.call('archive', {}) as any
  assert.equal(lockedV4Status.recovery, true)
  assert.equal(lockedV4Status.error, 'keyring_unavailable')
  lockedV4App.close()
  assert.equal(keyring.has(v4Acct), true)

  keychainLocked = false
  const unlockedV4App = access(legacyRoot, openWs, {
    deleteKeyringAccount: async (account) => {
      if (keychainLocked) throw Error('OS keychain is locked')
      keyring.delete(account)
    },
  })
  t.after(() => unlockedV4App.close())
  assert.equal((await unlockedV4App.call('archive', {})).recovery, false)
  assert.equal(keyring.has(v4Acct), false, 'unlocked v4 retry MUST delete remembered keychain credential (#4)')
  const v4RepairedState = await unlockedV4App.call('state', { projectId: lp.id }) as any
  assert.equal(v4RepairedState.connections.length, 0)
  unlockedV4App.close()
  assert.equal(readFileSync(join(legacyRoot, 'archive.sqlite')).includes('auth.openai.com'), false)
})

test('Round 19: brackets in OAuth query & IPv6 credential URLs redact in full (#1), v4 repair verifies checkpoints before scrubbing (#2), and locked-keychain restore preserves original archive as former (#3)', async (t) => {
  // --- Part A (#1): Brackets in OAuth array query params and IPv6 credential URLs redact completely ---
  const v4 = fixture(t)
  const v4Root = v4.root
  const p = v4.lib.create('Clean')
  const arrayOauthUrl = 'https://auth.openai.com/oauth/authorize?scope[]=openid&state=EXAMPLE'
  const ipv6CredUrl = 'https://user:pass@[::1]:8080/v1'
  v4.db.prepare('UPDATE project SET name=? WHERE id=?').run(`Study ${arrayOauthUrl} | ${ipv6CredUrl}`, p.id)
  v4.db.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)').run(
    randomUUID(),
    p.id,
    JSON.stringify({ kind: 'message', role: 'user', text: `Leak ${arrayOauthUrl} and ${ipv6CredUrl}` }),
    new Date().toISOString(),
  )
  v4.db.close()

  const openWs = (openedDb: DatabaseSync, profile: string) => {
    const q = new Queue(openedDb)
    const lib = new Library(q, profile, v4.parse)
    const conns = new Connections(q, profile, async () => ({
      async getPassword() { return null },
      async setPassword() {},
      async deleteCredential() { return false },
    }))
    const ws = new Workspace(q, lib, conns, new Engine(q, lib, async () => { throw Error('unused') }), new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return (method: string, params: unknown) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  }

  const backupDb = new DatabaseSync(join(v4Root, 'archive.sqlite'))
  const backupDir = join(dirname(v4Root), 'r19-backup-' + randomUUID())
  backup(backupDb, v4Root, backupDir)
  backupDb.close()
  const backupBytes = readFileSync(join(backupDir, 'archive.sqlite'))
  for (const leak of ['openid', 'EXAMPLE', 'user:pass', '[::1]', '8080', 'auth.openai.com']) {
    assert.equal(backupBytes.includes(leak), false, `backup archive MUST NOT leak ${leak} (#1)`)
  }

  const app1 = access(v4Root, openWs)
  t.after(() => app1.close())
  assert.equal((await app1.call('archive', {})).recovery, false)
  const st1 = await app1.call('state', { projectId: p.id }) as any
  assert.match(
    st1.projects[0].name,
    /^Study \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\]$/,
    'OAuth array-query URL and IPv6 credential URL MUST redact in full with zero leftover fragments (#1)',
  )
  assert.deepEqual(await app1.call('listProjectChat', { projectId: p.id }), [])
  app1.close()
  const activeBytes = readFileSync(join(v4Root, 'archive.sqlite'))
  for (const leak of ['openid', 'EXAMPLE', 'user:pass', '[::1]', '8080', 'auth.openai.com']) {
    assert.equal(activeBytes.includes(leak), false, `active archive MUST NOT leak ${leak} (#1)`)
  }

  // --- Part B (#2): v4 repair MUST verify existing checkpoints BEFORE scrubbing so corruption is never legitimized ---
  const corr = fixture(t)
  const corrRoot = corr.root
  const cp = corr.lib.create('Corrupt Checkpoint Study')
  const cs = await corr.lib.importPDF(cp.id, corr.file)
  const cStore = new DefinitionStore(corr.q)
  const cRev = cStore.initializeSchemaRevision({
    projectId: cp.id,
    name: 'Template',
    definition: {
      recordScope: 'document',
      recordDescription: 'Check',
      schemaNodes: [
        { id: 'c-1', name: 'url', type: 'string' },
        { id: 'c-2', name: 'code', type: 'string' },
      ],
    },
  })
  const cSelId = randomUUID()
  const cJob = corr.q.admit(randomUUID(), {
    projectId: cp.id,
    sourceRevisionId: cs.id,
    documentId: cs.documentId,
    schemaRevisionId: cRev.id,
    selectionId: cSelId,
    generation: cs.generation,
    strategy: 'ARTICLE',
    model: 'test',
    mode: 'single',
  })
  const cClaimed = corr.q.claim()!
  corr.q.publish(
    cClaimed,
    1,
    {
      snapshot: {
        values: [
          { id: 'v-1', selectionId: cSelId, schemaRevisionId: cRev.id, recordId: 'r-1', fieldId: 'c-1', path: ['records', 0, 'url'], node: cRev.definition.schemaNodes[0]!, modelValue: 'https://alice:secret@example.org/a', evidence: [] },
          { id: 'v-2', selectionId: cSelId, schemaRevisionId: cRev.id, recordId: 'r-1', fieldId: 'c-2', path: ['records', 0, 'code'], node: cRev.definition.schemaNodes[1]!, modelValue: 'AB', evidence: [] },
        ],
        records: [{ url: 'https://alice:secret@example.org/a', code: 'AB' }],
        coverage: { processingComplete: true, sourceGeneration: cs.generation },
      },
      answers: {},
    },
    true,
  )
  // Tamper unrelated record value AB -> AC directly in part table without updating checkpoint digest!
  const tampered = corr.db.prepare("UPDATE part SET body=replace(body,'\"AB\"','\"AC\"') WHERE job=? AND body LIKE '%\"AB\"%'").run(cJob.id)
  assert.ok(tampered.changes > 0, 'test setup must tamper saved record AB -> AC')
  assert.throws(() => verifyCheckpoints(corr.db), /Checkpoint digest mismatch/)
  // Direct migrate() MUST refuse to scrub/legitimize the corrupted checkpoint!
  assert.throws(() => migrate(corr.db), /invalid_archive/)
  assert.throws(() => verifyCheckpoints(corr.db), /Checkpoint digest mismatch/, 'corrupted checkpoint MUST still fail verification after refused migrate (#2)')
  corr.db.close()

  // Opening via vault.access MUST also fail into recovery with invalid_archive and NEVER legitimize corruption!
  const corrApp = access(corrRoot, openWs)
  t.after(() => corrApp.close())
  const corrStatus = await corrApp.call('archive', {}) as any
  assert.equal(corrStatus.recovery, true)
  assert.equal(corrStatus.error, 'invalid_archive')
  corrApp.close()
  const verifyAfterDb = new DatabaseSync(join(corrRoot, 'archive.sqlite'), { readOnly: true })
  assert.throws(() => verifyCheckpoints(verifyAfterDb), /Checkpoint digest mismatch/, 'vault.access MUST NOT legitimize pre-existing checkpoint corruption (#2)')
  verifyAfterDb.close()

  // --- Part C (#3): Locked-keychain recovery -> restore backup preserves original archive as `former`,
  // and unlocking keychain + rollback reopens the original archive cleanly! ---
  const cleanBackupSrc = fixture(t)
  cleanBackupSrc.lib.create('Backup Project')
  const cleanBackupDir = join(dirname(cleanBackupSrc.root), 'r19-clean-backup-' + randomUUID())
  backup(cleanBackupSrc.db, cleanBackupSrc.root, cleanBackupDir)
  cleanBackupSrc.db.close()

  const lockedArchive = fixture(t)
  const lockedRoot = lockedArchive.root
  const origProj = lockedArchive.lib.create('Original Locked Profile Project')
  const rememberedTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'manual/locked',
    baseUrl: 'https://auth.openai.com:8443/v1',
    contextTokens: 32768,
    maxTokens: 8192,
    credential: 'remembered' as const,
  }
  const acct = connectionKeyringAccountV2(lockedRoot, rememberedTarget)
  const keyring = new Map<string, string>([[acct, 'sk-locked-original']])
  let locked = true
  lockedArchive.db
    .prepare('INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(lockedRoot, rememberedTarget.id, 'Locked Connection', rememberedTarget.provider, rememberedTarget.baseUrl, rememberedTarget.credential, 'v2', null, 'active')
  lockedArchive.db.close()

  const deleteHook = async (account: string) => {
    if (locked) throw Error('OS keychain locked')
    keyring.delete(account)
  }

  // 1. Open while keychain is locked -> recovery with keyring_unavailable.
  const appLocked = access(lockedRoot, openWs, { deleteKeyringAccount: deleteHook })
  const stLocked = await appLocked.call('archive', {}) as any
  assert.equal(stLocked.recovery, true)
  assert.equal(stLocked.error, 'keyring_unavailable')
  // 2. Restore backup while in locked-keychain recovery -> MUST preserve 'original' as former!
  await appLocked.call('restore', { source: cleanBackupDir })
  assert.equal((await appLocked.call('archive', {}) as any).restart, true)
  appLocked.close()

  // 3. Reopen restored backup -> previous MUST be true (pointing to 'original')!
  const appRestored = access(lockedRoot, openWs, { deleteKeyringAccount: deleteHook })
  const stRestored = await appRestored.call('archive', {}) as any
  assert.equal(stRestored.recovery, false)
  assert.equal(stRestored.previous, true, 'restoring during locked-keychain recovery MUST keep original archive reachable as former (#3)')
  // 4. Unlock keychain and rollback ("Open previous archive")!
  locked = false
  await appRestored.call('rollback', {})
  assert.equal((await appRestored.call('archive', {}) as any).restart, true)
  appRestored.close()

  // 5. Reopen after rollback -> original archive deletes keychain credential, migrates cleanly, and restores original project!
  const appBack = access(lockedRoot, openWs, { deleteKeyringAccount: deleteHook })
  t.after(() => appBack.close())
  assert.equal((await appBack.call('archive', {}) as any).recovery, false)
  assert.equal(keyring.has(acct), false, 'reopening original after rollback MUST delete remembered keychain credential')
  const stateBack = await appBack.call('state', { projectId: origProj.id }) as any
  assert.equal(stateBack.projects[0].name, 'Original Locked Profile Project')
  appBack.close()
})

test('Round 20: userinfo brackets, FQDN trailing dot, and braced OAuth query params redact completely (#1, #2) and backup_failed recovery preserves original archive as former (#3)', async (t) => {
  // --- Part A (#1 & #2): Bracketed userinfo, FQDN auth.openai.com., and braced JSON OAuth query params ---
  const v4 = fixture(t)
  const v4Root = v4.root
  const p = v4.lib.create('Clean')
  const bracketUserinfo = 'https://alice:p[ass]@example.org/v1'
  const fqdnOauth = 'https://auth.openai.com./oauth/authorize?state=FQDN_SECRET'
  const bracedOauth = 'https://auth.openai.com/oauth/authorize?claims={%22a%22:1}&state=BRACE_SECRET'
  v4.db.prepare('UPDATE project SET name=? WHERE id=?').run(
    `Study ${bracketUserinfo} | ${fqdnOauth} | ${bracedOauth}`,
    p.id,
  )
  v4.db.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)').run(
    randomUUID(),
    p.id,
    JSON.stringify({ kind: 'message', role: 'user', text: `Leaked ${bracketUserinfo} ${fqdnOauth} ${bracedOauth}` }),
    new Date().toISOString(),
  )
  v4.db.close()

  const openWs = (openedDb: DatabaseSync, profile: string) => {
    const q = new Queue(openedDb)
    const lib = new Library(q, profile, v4.parse)
    const conns = new Connections(q, profile, async () => ({
      async getPassword() { return null },
      async setPassword() {},
      async deleteCredential() { return false },
    }))
    const ws = new Workspace(q, lib, conns, new Engine(q, lib, async () => { throw Error('unused') }), new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return (method: string, params: unknown) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  }

  const backupDb = new DatabaseSync(join(v4Root, 'archive.sqlite'))
  const backupDir = join(dirname(v4Root), 'r20-backup-' + randomUUID())
  backup(backupDb, v4Root, backupDir)
  backupDb.close()
  const backupBytes = readFileSync(join(backupDir, 'archive.sqlite'))
  for (const leak of ['p[ass]', 'FQDN_SECRET', 'BRACE_SECRET', 'claims=', '%22a%22', 'auth.openai.com']) {
    assert.equal(backupBytes.includes(leak), false, `backup archive MUST NOT leak ${leak} (#1, #2)`)
  }

  const app1 = access(v4Root, openWs)
  t.after(() => app1.close())
  assert.equal((await app1.call('archive', {}) as any).recovery, false)
  const st1 = await app1.call('state', { projectId: p.id }) as any
  assert.match(
    st1.projects[0].name,
    /^Study \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\] \| \[redacted-url:[0-9a-f]{8}\]$/,
    'all 3 Round 20 auth URLs MUST redact completely with zero leftover fragments (#1, #2)',
  )
  assert.deepEqual(await app1.call('listProjectChat', { projectId: p.id }), [])
  app1.close()
  const activeBytes = readFileSync(join(v4Root, 'archive.sqlite'))
  for (const leak of ['p[ass]', 'FQDN_SECRET', 'BRACE_SECRET', 'claims=', '%22a%22', 'auth.openai.com']) {
    assert.equal(activeBytes.includes(leak), false, `active archive MUST NOT leak ${leak} (#1, #2)`)
  }

  // --- Part B (#3): Pre-upgrade automatic backup failure enters recovery with `backup_failed`;
  // restoring a smaller verified backup preserves original v3 archive as `former` so rollback recovers it! ---
  const smallBackupSrc = fixture(t)
  smallBackupSrc.lib.create('Small Verified Backup')
  const smallBackupDir = join(dirname(smallBackupSrc.root), 'r20-small-backup-' + randomUUID())
  backup(smallBackupSrc.db, smallBackupSrc.root, smallBackupDir)
  smallBackupSrc.db.close()

  const v3 = legacyFixture(t, 3)
  const v3Root = v3.root
  const origV3Proj = v3.createProject('Original V3 Archive')
  v3.db.close()

  // 1. Open v3 while pre-upgrade automatic backup fails (e.g. disk full / permissions) -> recovery with backup_failed.
  const appFailedBackup = access(v3Root, openWs, {
    backup: () => { throw Error('backup_failed') },
  })
  const stFailed = await appFailedBackup.call('archive', {}) as any
  assert.equal(stFailed.recovery, true)
  assert.equal(stFailed.error, 'backup_failed')
  // 2. Restore smaller verified backup -> MUST preserve 'original' as former!
  await appFailedBackup.call('restore', { source: smallBackupDir })
  assert.equal((await appFailedBackup.call('archive', {}) as any).restart, true)
  appFailedBackup.close()

  // 3. Open restored backup -> previous MUST be true -> rollback back to 'original'!
  const appRestored = access(v3Root, openWs)
  const stRestored = await appRestored.call('archive', {}) as any
  assert.equal(stRestored.recovery, false)
  assert.equal(stRestored.previous, true, 'restoring after backup_failed MUST preserve original archive as former (#3)')
  await appRestored.call('rollback', {})
  assert.equal((await appRestored.call('archive', {}) as any).restart, true)
  appRestored.close()

  // 4. Reopen after rollback (storage issue resolved) -> original v3 archive backs up, upgrades to v4, and opens!
  const appRecovered = access(v3Root, openWs)
  t.after(() => appRecovered.close())
  assert.equal((await appRecovered.call('archive', {}) as any).recovery, false)
  const stRecovered = await appRecovered.call('state', { projectId: origV3Proj.id }) as any
  assert.equal(stRecovered.projects[0].name, 'Original V3 Archive')
  appRecovered.close()
})

test('v4→v5 migration creates pre-upgrade v4 backup, matches fresh v5 DDL verbatim, preserves checkpoints/decisions/finalization digest, rolls back on disk full, and scrubs correction.candidate + command auth URLs', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const v4 = legacyFixture(t, 4)
  const { db, q, root, file, parse } = v4
  const parent = dirname(root)

  const p = v4.createProject('V4 Archive')
  const s = await v4.importPDF(p.id, file)
  const tableDef = {
    recordScope: 'document' as const,
    recordDescription: 'One document with title and table',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' as const },
      {
        id: 'f-rows',
        name: 'rows',
        type: 'array' as const,
        children: [{ id: 'c-year', name: 'year', type: 'integer' as const }],
      },
    ],
  }
  const rev = v4.saveLegacySchema(p.id, tableDef, 1)
  const selId = randomUUID()
  const titleVal = {
    id: 'v-title',
    recordId: 'r-doc',
    fieldId: 'f-title',
    selectionId: selId,
    schemaRevisionId: rev.id,
    node: tableDef.schemaNodes[0],
    path: ['records', 0, 'title'],
    modelValue: 'Original Title',
    processing: 'saved' as const,
    grounding: 'ungrounded' as const,
    lineage: [],
    evidence: [],
  }
  const tableVal = {
    id: 'v-rows',
    recordId: 'r-doc',
    fieldId: 'f-rows',
    selectionId: selId,
    schemaRevisionId: rev.id,
    node: tableDef.schemaNodes[1],
    path: ['records', 0, 'rows'],
    modelValue: [{ year: 1901 }, { year: 1902 }],
    processing: 'saved' as const,
    grounding: 'ungrounded' as const,
    lineage: [],
    evidence: [],
  }

  const target = v4.addLegacyConnection({ provider: 'codex-cli', model: 'test-model' })
  const legacyReviews = v4.reviews()
  const job = q.admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s.id,
    documentId: s.documentId,
    sourceName: s.name,
    sourceSha256: s.sha256,
    sourceDigest: s.digest,
    generation: s.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: tableDef,
    selectionId: selId,
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'single',
  })
  const claimed = q.claim()!
  q.publish(
    claimed,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ title: 'Original Title', rows: [{ year: 1901 }, { year: 1902 }] }],
        values: [titleVal, tableVal],
        coverage: { processingComplete: true },
      },
    },
    true,
  )
  legacyReviews.decide(job.id, 1, 0, 'v-title', { action: 'EDITED', value: 'Edited Title' })
  legacyReviews.decide(job.id, 1, 1, 'v-rows', { action: 'APPROVED', path: ['records', 0, 'rows', 0, 'year'] })
  legacyReviews.decide(job.id, 1, 2, 'v-rows', { action: 'EDITED', path: ['records', 0, 'rows', 1, 'year'], value: 1905 })
  legacyReviews.finalize(job.id, 1, 3)

  // Verify disk-full rollback on v4 leaves v4 untouched.
  const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count)
  db.exec('PRAGMA max_page_count=' + pages)
  assert.throws(() => migrate(db))
  assert.equal(ver(db), 4)
  assert.equal(db.isTransaction, false)
  db.exec('PRAGMA max_page_count=100000')
  db.close()

  // Fresh v5 reference schema (with connections + reviews) for verbatim sqlite_schema comparison.
  const refDb = new DatabaseSync(':memory:')
  migrate(refDb)
  refDb.exec(connectionsDdl + reviewsDdl)
  const expectedSchema = schemaSnapshot(refDb)
  refDb.close()

  let openedDb!: DatabaseSync
  let ws!: Workspace
  const app = access(root, (handle, profile) => {
    openedDb = handle
    assert.equal(ver(handle), CURRENT_VERSION)
    assert.deepEqual(schemaSnapshot(handle), expectedSchema)
    verifyCheckpoints(handle)
    const mq = new Queue(handle)
    const lib = new Library(mq, profile, parse)
    const conns = new Connections(mq, profile)
    const eng = new Engine(mq, lib, async () => { throw Error('unused') })
    const revStore = new Reviews(mq)
    ws = new Workspace(mq, lib, conns, eng, revStore, async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {}) as any).recovery, false)

  // Automatic pre-upgrade backup was created and retains exact v4 schema.
  const backups = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(backups.length, 1)
  const bakDb = new DatabaseSync(join(parent, backups[0]!, 'archive.sqlite'), { readOnly: true })
  try {
    assert.equal(ver(bakDb), 4)
  } finally {
    bakDb.close()
  }

  // Migrated v5 job/selection/checkpoint/correction/finalization columns are populated cleanly.
  const page = await ws.call('durablePage', { id: job.id }) as any
  assert.equal(page.snapshotVersion, 1)
  assert.equal(page.feedbackVersion, 3)
  assert.equal(page.reviewCounts.required, 2)
  assert.equal(page.reviewCounts.toCheck, 0)
  assert.equal(page.review?.changed, false, 'migrated v4 finalization digest MUST match cut decisions')
  const rowsVal = page.values.find((v: any) => v.id === 'v-rows')
  assert.deepEqual(rowsVal.approvedCells, [['records', 0, 'rows', 0, 'year']])
  assert.deepEqual(rowsVal.editedCells, [{ path: ['records', 0, 'rows', 1, 'year'], value: 1905 }])
  assert.equal(rowsVal.reviewRevision, 2)

  // Round 2 #19: Migrated v4 whole-value edits have candidate=NULL and MUST have included=0!
  const migratedEditRow = openedDb
    .prepare('SELECT included, candidate FROM correction WHERE job=? AND valueId=?')
    .get(job.id, 'v-title') as { included: number; candidate: string | null }
  assert.equal(migratedEditRow.candidate, null)
  assert.equal(migratedEditRow.included, 0, 'migrated v4 edit with candidate=NULL must report included=0 (#19)')
  const migratedFb = (await ws.call('durableFeedback', { projectId: p.id })) as any[]
  const titleFb = migratedFb.find((f) => f.valueId === 'v-title')
  assert.ok(titleFb)
  assert.equal(titleFb.included, false)
  await assert.rejects(
    () =>
      ws.call('durableSetFeedbackIncluded', {
        projectId: p.id,
        id: titleFb.id,
        expectedRevision: titleFb.revision,
        included: true,
      }),
    /invalid_edit/,
  )

  // #12: Migrated v4 single-cell rows MUST be normalized into `__cells__` with explicit `approvedCells`
  // so whole-value Undo (cell approve -> cell undo -> whole edit -> Undo) never misclassifies cell rows!
  const migratedRowSlots = openedDb
    .prepare('SELECT slot, decision FROM correction WHERE job=? AND valueId=? ORDER BY revision ASC')
    .all(job.id, 'v-rows') as Array<{ slot: string; decision: string }>
  assert.ok(migratedRowSlots.every((r) => r.slot === '__cells__'))
  assert.ok(migratedRowSlots.every((r) => Array.isArray(JSON.parse(r.decision).approvedCells)))
  // Undo both cells, apply a whole-value edit, then inspect durableHistory: only the whole edit lacks `approvedCells`!
  await ws.call('durableSaveCellApproval', {
    id: job.id,
    valueId: 'v-rows',
    snapshotVersion: 1,
    expectedRevision: 2,
    paths: [
      ['records', 0, 'rows', 0, 'year'],
      ['records', 0, 'rows', 1, 'year'],
    ],
    approved: false,
  })
  await ws.call('durableSaveCorrection', {
    id: job.id,
    valueId: 'v-rows',
    snapshotVersion: 1,
    expectedRevision: 3,
    action: 'EDITED',
    value: [{ year: 2001 }, { year: 2002 }],
    included: true,
    evidence: [],
  })
  const rowsHist = (await ws.call('durableHistory', {
    id: job.id,
    valueId: 'v-rows',
    includeSnapshots: false,
  })) as any
  assert.deepEqual(rowsHist.snapshots, [])
  const wholeDecisions = rowsHist.corrections.filter((c: any) => c.decision?.approvedCells === undefined)
  assert.equal(wholeDecisions.length, 1, 'only the whole-value edit should be classified as a whole-value decision')
  assert.equal(wholeDecisions[0].decision.action, 'EDITED')

  // Verify v5 auth-URL scrubbing also cleans correction.candidate and command tables.
  const authUrl = 'https://alice:secret@proxy.example.org/v1'
  openedDb
    .prepare('UPDATE correction SET candidate=? WHERE job=? AND valueId=?')
    .run(JSON.stringify({ id: 'c1', fieldId: 'f-title', meaning: 'm', value: `Secret ${authUrl}` }), job.id, 'v-title')
  openedDb
    .prepare('INSERT INTO command(id,job,payload,response) VALUES(?,?,?,?)')
    .run(randomUUID(), job.id, JSON.stringify({ note: authUrl }), JSON.stringify({ ok: true }))
  app.close()

  const reopened = access(root, (handle) => {
    const corrCand = String(handle.prepare('SELECT candidate FROM correction WHERE job=? AND valueId=?').get(job.id, 'v-title')?.candidate ?? '')
    assert.equal(corrCand.includes('alice:secret'), false, 'correction.candidate auth URL MUST be scrubbed at v5')
    assert.equal(Number(handle.prepare('SELECT count(*) AS n FROM command').get()?.n), 0, 'tainted command row MUST be deleted at v5')
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = reopened
  assert.equal((await reopened.call('archive', {}) as any).recovery, false)
  reopened.close()
})

test('Round 2 #4: v4 -> v5 migration preserves cumulative cell edits across unchanged snapshots and finalized cuts', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const v4 = legacyFixture(t, 4)
  const { db, q, file, root, parse } = v4
  db.exec(legacyConnectionsV6 + legacyReviewsV4)

  const p = v4.createProject('V4 Multi-Snapshot Cell Carry-Forward')
  const s = await v4.importPDF(p.id, file)
  const tableDef = {
    recordScope: 'document' as const,
    recordDescription: 'Document with table',
    schemaNodes: [
      {
        id: 'f-rows',
        name: 'rows',
        type: 'array' as const,
        children: [{ id: 'c-year', name: 'year', type: 'number' as const }],
      },
    ],
  }
  const rev = v4.saveLegacySchema(p.id, tableDef, 1)
  const selId = randomUUID()
  const tableVal = {
    id: 'v-rows',
    recordId: 'r-doc',
    fieldId: 'f-rows',
    selectionId: selId,
    schemaRevisionId: rev.id,
    node: tableDef.schemaNodes[0],
    path: ['records', 0, 'rows'],
    modelValue: [{ year: 1901 }, { year: 1902 }],
    processing: 'saved' as const,
    grounding: 'ungrounded' as const,
    lineage: [],
    evidence: [],
  }
  const target = v4.addLegacyConnection({ provider: 'codex-cli', model: 'test-model' })
  const legacyReviews = v4.reviews()
  const job = q.admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s.id,
    documentId: s.documentId,
    sourceName: s.name,
    sourceSha256: s.sha256,
    sourceDigest: s.digest,
    generation: s.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: tableDef,
    selectionId: selId,
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'single',
  })

  // Snapshot 1: partial extraction -> edit cell X (row 0), then pause.
  const c1 = q.claim()!
  q.publish(
    c1,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ rows: [{ year: 1901 }, { year: 1902 }] }],
        values: [tableVal],
        coverage: { processingComplete: false },
      },
    },
    false,
  )
  q.command(job.id, 'PAUSE')
  q.finish(c1)
  legacyReviews.decide(job.id, 1, 0, 'v-rows', {
    action: 'EDITED',
    path: ['records', 0, 'rows', 0, 'year'],
    value: 1999,
  })

  // Resume and publish snapshot 2 with the UNCHANGED table -> approve cell Y (row 1) -> finalize!
  db.prepare("UPDATE job SET state='queued', intent='RUN' WHERE id=?").run(job.id)
  const c2 = q.claim()!
  q.publish(
    c2,
    1,
    {
      answers: {},
      snapshot: {
        records: [{ rows: [{ year: 1901 }, { year: 1902 }] }],
        values: [tableVal],
        coverage: { processingComplete: true },
      },
    },
    true,
  )
  legacyReviews.decide(job.id, 2, 1, 'v-rows', {
    action: 'APPROVED',
    path: ['records', 0, 'rows', 1, 'year'],
  })
  legacyReviews.finalize(job.id, 2, 2)
  db.close()

  let ws!: Workspace
  let migratedReviews!: Reviews
  const app = access(root, (handle, profile) => {
    const mq = new Queue(handle)
    const lib = new Library(mq, profile, parse)
    const conns = new Connections(mq, profile)
    const eng = new Engine(mq, lib, async () => { throw Error('unused') })
    migratedReviews = new Reviews(mq)
    ws = new Workspace(mq, lib, conns, eng, migratedReviews, async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {}) as any).recovery, false)

  // Snapshot 2 MUST keep BOTH cell X's edit from snapshot 1 AND cell Y's approval from snapshot 2!
  const page2 = (await ws.call('durablePage', { id: job.id, snapshotVersion: 2 })) as any
  assert.equal(page2.reviewCounts.toCheck, 0)
  assert.equal(page2.review?.changed, false, 'finalized snapshot 2 digest must remain unchanged')
  const rows2 = page2.values.find((v: any) => v.id === 'v-rows')
  assert.deepEqual(rows2.editedCells, [{ path: ['records', 0, 'rows', 0, 'year'], value: 1999 }])
  assert.deepEqual(rows2.approvedCells, [['records', 0, 'rows', 1, 'year']])
  assert.equal(rows2.correction?.decision.action, 'APPROVED')

  // Legacy Reviews.read(job.id, 2) also preserves BOTH cell X and cell Y!
  const legacyPage2 = migratedReviews.read(job.id, 2)
  const legacyRows2 = legacyPage2.values.find((v) => v.id === 'v-rows')!
  assert.deepEqual(legacyRows2.editedCells, [{ path: ['records', 0, 'rows', 0, 'year'], value: 1999 }])
  assert.deepEqual(legacyRows2.approvedCells, [['records', 0, 'rows', 1, 'year']])
  assert.equal(legacyPage2.remaining, 0)

  // Snapshot 1 retains ONLY cell X's edit (does not pull snapshot 2's approval backward).
  const page1 = (await ws.call('durablePage', { id: job.id, snapshotVersion: 1, feedbackVersion: 1 })) as any
  const rows1 = page1.values.find((v: any) => v.id === 'v-rows')
  assert.deepEqual(rows1.editedCells, [{ path: ['records', 0, 'rows', 0, 'year'], value: 1999 }])
  assert.deepEqual(rows1.approvedCells, [])
  app.close()
})

test('v5→v6 migration creates pre-upgrade v5 backup, matches fresh v6 DDL verbatim, backfills document.pageCount and batch_extraction, rolls back on disk full, and scrubs source_ingestion.sourcePath in backups', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const v5 = legacyFixture(t, 5)
  const { db, q, root, file, parse } = v5
  const parent = dirname(root)
  db.exec(legacyConnectionsV6 + reviewsDdl)

  const p = v5.createProject('V5 Archive')
  const file2 = join(dirname(file), 'Second.pdf')
  writeFileSync(file2, '%PDF-1.6\nsecond document bytes\n%%EOF')
  const s1 = await v5.importPDF(p.id, file)
  const s2 = await v5.importPDF(p.id, file2)
  const rev = v5.saveLegacySchema(p.id, definition, 1)
  const target = v5.addLegacyConnection({ provider: 'codex-cli', model: 'test-model' })

  // 1) Explicit batchId shared across two documents
  const explicitBatchId = randomUUID()
  const j1 = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'batch',
    batchId: explicitBatchId,
    options: { strategy: 'article', article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } },
  })
  const c1 = (q as Queue).claim()!
  ;(q as Queue).publish(c1, 1, { answers: {}, snapshot: { records: [{ title: 'A' }], values: [], coverage: { processingComplete: true } } }, true)

  const j2 = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s2.id,
    documentId: s2.documentId,
    sourceName: s2.name,
    sourceSha256: s2.sha256,
    sourceDigest: s2.digest,
    generation: s2.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'batch',
    batchId: explicitBatchId,
    options: { strategy: 'article', article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } },
  })
  const c2 = (q as Queue).claim()!
  ;(q as Queue).publish(c2, 1, { answers: {}, snapshot: { records: [{ title: 'B' }], values: [], coverage: { processingComplete: true } } }, true)

  // 2) Legacy sample job without explicit batchId -> single-member trial batch with batchId = job.id
  const jSample = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'sample',
    options: { strategy: 'article', article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } },
  })
  const c3 = (q as Queue).claim()!
  ;(q as Queue).publish(c3, 1, { answers: {}, snapshot: { records: [{ title: 'Pilot' }], values: [], coverage: { processingComplete: true } } }, true)

  // 3) Single-document extraction without batchId -> must NOT create a batch_extraction row
  const jSingle = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s2.id,
    documentId: s2.documentId,
    sourceName: s2.name,
    sourceSha256: s2.sha256,
    sourceDigest: s2.digest,
    generation: s2.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'single',
    options: { strategy: 'article', article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 } },
  })
  const c4 = (q as Queue).claim()!
  ;(q as Queue).publish(c4, 1, { answers: {}, snapshot: { records: [{ title: 'Single' }], values: [], coverage: { processingComplete: true } } }, true)

  // Verify disk-full rollback on v5 leaves v5 untouched.
  const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count)
  db.exec('PRAGMA max_page_count=' + pages)
  assert.throws(() => migrate(db))
  assert.equal(ver(db), 5)
  assert.equal(db.isTransaction, false)
  db.exec('PRAGMA max_page_count=100000')
  db.close()

  // Fresh v6 reference schema for verbatim sqlite_schema comparison.
  const refDb = new DatabaseSync(':memory:')
  migrate(refDb)
  refDb.exec(connectionsDdl + reviewsDdl)
  const expectedSchema = schemaSnapshot(refDb)
  refDb.close()

  let openedDb!: DatabaseSync
  let ws!: Workspace
  const app = access(root, (handle, profile) => {
    openedDb = handle
    assert.equal(ver(handle), CURRENT_VERSION)
    assert.deepEqual(schemaSnapshot(handle), expectedSchema)
    verifyCheckpoints(handle)
    const mq = new Queue(handle)
    const lib = new Library(mq, profile, parse)
    const conns = new Connections(mq, profile)
    const eng = new Engine(mq, lib, async () => { throw Error('unused') })
    const revStore = new Reviews(mq)
    ws = new Workspace(mq, lib, conns, eng, revStore, async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {}) as any).recovery, false)

  // Pre-upgrade automatic v5 backup exists and preserves user_version=5.
  const backups = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(backups.length, 1)
  const bakDb = new DatabaseSync(join(parent, backups[0]!, 'archive.sqlite'), { readOnly: true })
  try {
    assert.equal(ver(bakDb), 5)
  } finally {
    bakDb.close()
  }

  // Verify document.pageCount was backfilled from runs/<latestRevId>/result/result.json (12 pages each).
  const docRows = openedDb.prepare('SELECT id, createdAt, pageCount FROM document ORDER BY rowid ASC').all() as Array<{
    id: string
    createdAt: string
    pageCount: number
  }>
  assert.equal(docRows.length, 2)
  for (const row of docRows) {
    assert.equal(row.pageCount, 12)
    assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)
  }

  // Verify backfilled batches via listProjectExtractions IPC!
  const listing = (await ws.call('listProjectExtractions', { projectId: p.id })) as any
  assert.equal(listing.batchExtractions.length, 2, 'must backfill explicit batch + legacy sample job, skipping single job')
  const explicitBatch = listing.batchExtractions.find((b: any) => b.batchExtractionId === explicitBatchId)
  assert.ok(explicitBatch)
  assert.equal(explicitBatch.trial, false)
  assert.deepEqual(
    explicitBatch.members.map((m: any) => m.extractionId),
    [j1.id, j2.id],
  )
  const sampleBatch = listing.batchExtractions.find((b: any) => b.batchExtractionId === jSample.id)
  assert.ok(sampleBatch)
  assert.equal(sampleBatch.trial, true)
  assert.deepEqual(
    sampleBatch.members.map((m: any) => m.extractionId),
    [jSample.id],
  )
  assert.ok(listing.newestExtractionIds.includes(jSample.id))
  assert.ok(listing.newestExtractionIds.includes(jSingle.id))

  // Verify backup scrubs source_ingestion.sourcePath AND auth URLs from source_ingestion!
  const leakedHostPath = 'C:\\Users\\researcher\\private\\secret-host-path.pdf'
  const leakedAuthUrl = 'https://bob:topsecret@proxy.example.org/file.pdf'
  openedDb
    .prepare(
      `INSERT INTO source_ingestion(id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt)
       VALUES(?,?,?,?,'single',0,NULL,'failed',NULL,'conversion_failed',?,?,?)`,
    )
    .run(randomUUID(), p.id, `paper ${leakedAuthUrl}`, leakedHostPath, `err ${leakedAuthUrl}`, new Date().toISOString(), new Date().toISOString())

  const v6BackupDir = join(parent, 'v6-scrub-backup-' + randomUUID())
  backup(openedDb, root, v6BackupDir)
  const bakBytes = readFileSync(join(v6BackupDir, 'archive.sqlite'))
  assert.equal(bakBytes.includes('secret-host-path'), false, 'backup MUST scrub source_ingestion.sourcePath')
  assert.equal(bakBytes.includes('bob:topsecret'), false, 'backup MUST scrub auth URLs from source_ingestion')
  const v6BakDb = new DatabaseSync(join(v6BackupDir, 'archive.sqlite'), { readOnly: true })
  try {
    const ingRow = v6BakDb.prepare('SELECT sourcePath, name, errorMessage FROM source_ingestion').get() as {
      sourcePath: string
      name: string
      errorMessage: string
    }
    assert.equal(ingRow.sourcePath, '')
    assert.equal(ingRow.name.includes('bob:topsecret'), false)
    assert.equal(ingRow.errorMessage.includes('bob:topsecret'), false)
  } finally {
    v6BakDb.close()
  }

  // Tampering a backup to reintroduce a non-empty sourcePath MUST be rejected by restore().
  const badBackupDir = join(parent, 'v6-tampered-backup-' + randomUUID())
  backup(openedDb, root, badBackupDir)
  const badDb = new DatabaseSync(join(badBackupDir, 'archive.sqlite'))
  badDb.prepare("UPDATE source_ingestion SET sourcePath='/Users/leak/doc.pdf'").run()
  badDb.close()
  writeFileSync(join(badBackupDir, 'archive.sha256'), hash(readFileSync(join(badBackupDir, 'archive.sqlite'))))
  const restoreDest = join(parent, 'v6-restore-reject-' + randomUUID())
  assert.throws(() => restore(badBackupDir, restoreDest), /invalid_archive/)

  app.close()
})

test('P3 R1 #5: v5→v6 migration reconstructs batch_extraction from original selection.ordinal=1 even after member 1 changed inputs', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const v5 = legacyFixture(t, 5)
  const { db, q, root, file, parse } = v5
  db.exec(legacyConnectionsV6 + reviewsDdl)

  const p = v5.createProject('V5 Changed Inputs Batch')
  const file2 = join(dirname(file), 'DocB.pdf')
  writeFileSync(file2, '%PDF-1.6\ndocB bytes\n%%EOF')
  const s1 = await v5.importPDF(p.id, file)
  const s2 = await v5.importPDF(p.id, file2)
  const revA = v5.saveLegacySchema(p.id, definition, 1)
  const revB = v5.saveLegacySchema(
    p.id,
    {
      ...definition,
      recordDescription: 'Updated Article B',
      schemaNodes: [
        ...definition.schemaNodes,
        { id: 'two', type: 'string' as const, name: 'author' },
      ],
    },
    1,
  )
  const target = v5.addLegacyConnection({ provider: 'codex-cli', model: 'test-model' })
  const batchId = randomUUID()
  const baseOpts = {
    strategy: 'article',
    article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 },
  }
  const j1 = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s1.id,
    documentId: s1.documentId,
    sourceName: s1.name,
    sourceSha256: s1.sha256,
    sourceDigest: s1.digest,
    generation: s1.generation,
    incompletePages: [],
    schemaRevisionId: revA.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'batch',
    batchId,
    options: baseOpts,
  })
  const c1 = (q as Queue).claim()!
  ;(q as Queue).publish(
    c1,
    1,
    { answers: {}, snapshot: { records: [{ title: 'Doc A' }], values: [], coverage: { processingComplete: true } } },
    true,
  )

  const j2 = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s2.id,
    documentId: s2.documentId,
    sourceName: s2.name,
    sourceSha256: s2.sha256,
    sourceDigest: s2.digest,
    generation: s2.generation,
    incompletePages: [],
    schemaRevisionId: revA.id,
    schema: definition,
    selectionId: randomUUID(),
    target,
    model: target.model,
    strategy: 'ARTICLE',
    mode: 'batch',
    batchId,
    options: baseOpts,
  })
  const c2 = (q as Queue).claim()!
  ;(q as Queue).publish(
    c2,
    1,
    { answers: {}, snapshot: { records: [{ title: 'Doc B' }], values: [], coverage: { processingComplete: true } } },
    true,
  )

  // Change member 1's inputs to revB (selection.ordinal = 2, updating job.selection to sel2)!
  const sel2 = randomUUID()
  const staged = (q as Queue).stageSelection(j1.id, 0, {
    ...j1.inputs,
    schemaRevisionId: revB.id,
    schema: revB.definition,
    selectionId: sel2,
  })
  ;(q as Queue).adoptSelection(j1.id, staged.controlVersion, staged.selectionId, [])
  db.close()

  let ws!: Workspace
  const app = access(root, (handle, profile) => {
    const mq = new Queue(handle)
    const lib = new Library(mq, profile, parse)
    const conns = new Connections(mq, profile)
    const eng = new Engine(mq, lib, async () => { throw Error('unused') })
    const revStore = new Reviews(mq)
    ws = new Workspace(mq, lib, conns, eng, revStore, async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {}) as any).recovery, false)

  const listing = (await ws.call('listProjectExtractions', { projectId: p.id })) as any
  assert.equal(listing.batchExtractions.length, 1)
  assert.equal(listing.batchExtractions[0].batchExtractionId, batchId)
  assert.equal(
    listing.batchExtractions[0].schemaRevisionId,
    revA.id,
    'migrated batch MUST preserve original admission schemaRevisionId (selection.ordinal=1), not member 1 changed revB (#5)',
  )
  assert.deepEqual(
    listing.batchExtractions[0].members.map((m: any) => m.extractionId),
    [j1.id, j2.id],
  )
  app.close()
})

test('v6→v7 migration creates pre-upgrade v6 backup, matches fresh v7 DDL verbatim, normalizes codex→codex-cli, preserves 1:1 IDs & routes, lazily re-keys v1-model→v2 keychain, rolls back on disk full, and scrubs v7 connection.name + reasoningTarget auth URLs', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const v6 = legacyFixture(t, 6)
  const { db, q, root, file, parse } = v6
  const parent = dirname(root)
  db.exec(legacyConnectionsV6 + reviewsDdl)

  const p = v6.createProject('V6 Archive')
  const s = await v6.importPDF(p.id, file)
  const rev = v6.saveLegacySchema(p.id, definition, 1)

  const extractConn = v6.addLegacyConnection({
    provider: 'codex',
    model: 'gpt-5-codex',
    baseUrl: 'codex://local',
    contextTokens: 400_000,
    maxTokens: 32_768,
    credential: 'none',
  })
  const chatConn = v6.addLegacyConnection({
    provider: 'openai',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 400_000,
    maxTokens: 32_768,
    credential: 'remembered',
  })
  const schemaConn = v6.addLegacyConnection({
    provider: 'openai-compatible',
    model: 'qwen-32k',
    baseUrl: 'http://127.0.0.1:8080/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  })
  const forgottenConn = v6.addLegacyConnection({
    provider: 'openai',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'none',
    state: 'forgotten',
  })
  v6.assignLegacyRole('extract', extractConn.id)
  v6.assignLegacyRole('chat', chatConn.id)
  v6.assignLegacyRole('schema', schemaConn.id)

  const job = (q as Queue).admit(randomUUID(), {
    projectId: p.id,
    sourceRevisionId: s.id,
    documentId: s.documentId,
    sourceName: s.name,
    sourceSha256: s.sha256,
    sourceDigest: s.digest,
    generation: s.generation,
    incompletePages: [],
    schemaRevisionId: rev.id,
    schema: definition,
    selectionId: randomUUID(),
    target: extractConn,
    model: extractConn.model,
    strategy: 'ARTICLE',
    mode: 'single',
  })
  const claimed = (q as Queue).claim()!
  ;(q as Queue).publish(
    claimed,
    1,
    { answers: {}, snapshot: { records: [{ title: 'Kept' }], values: [], coverage: { processingComplete: true } } },
    true,
  )

  const preJobRows = db.prepare('SELECT * FROM job ORDER BY rowid').all()
  const preSelectionRows = db.prepare('SELECT * FROM selection ORDER BY rowid').all()
  const preCheckpointRows = db.prepare('SELECT * FROM checkpoint ORDER BY rowid').all()
  const prePartRows = db.prepare('SELECT * FROM part ORDER BY rowid').all()
  db.close()

  // Fresh v7 reference schema (connections is now unconditional in migrate()).
  const refDb = new DatabaseSync(':memory:')
  migrate(refDb)
  refDb.exec(reviewsDdl)
  const expectedSchema = schemaSnapshot(refDb)
  refDb.close()

  // Seed mock keyring under legacy v1-model account for chatConn.
  const v1Account = connectionKeyringAccount(hash(root), chatConn)
  const keyring = new Map<string, string>([[v1Account, 'sk-legacy-v6-remembered-key']])
  let openedDb!: DatabaseSync
  let openedConns!: Connections
  let openedProfile = ''
  let ws!: Workspace
  const app = access(root, (handle, profile) => {
    openedDb = handle
    openedProfile = profile
    assert.equal(ver(handle), CURRENT_VERSION)
    assert.deepEqual(schemaSnapshot(handle), expectedSchema)
    verifyCheckpoints(handle)
    const mq = new Queue(handle)
    const lib = new Library(mq, profile, parse)
    openedConns = new Connections(mq, profile, async (_svc, account) => ({
      async getPassword() { return keyring.get(account) ?? null },
      async setPassword(v: string) { keyring.set(account, v) },
      async deleteCredential() { return keyring.delete(account) },
    }))
    const eng = new Engine(mq, lib, async () => { throw Error('unused') })
    ws = new Workspace(mq, lib, openedConns, eng, new Reviews(mq), async () => {}, render, async () => ({ ready: true }))
    return (method, params) => (method === 'prepareExit' ? Promise.resolve(false) : ws.call(method, params))
  })
  live = app
  assert.equal((await app.call('archive', {}) as any).recovery, false)

  // Pre-upgrade automatic v6 backup exists and preserves user_version=6 & legacy connection/assignment tables.
  const backups = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(backups.length, 1)
  const bakDb = new DatabaseSync(join(parent, backups[0]!, 'archive.sqlite'), { readOnly: true })
  try {
    assert.equal(ver(bakDb), 6)
    const bakTables = bakDb.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r: any) => r.name)
    assert.ok(bakTables.includes('assignment'))
    assert.ok(!bakTables.includes('route'))
  } finally {
    bakDb.close()
  }

  // Byte-identical job, selection, checkpoint, part rows after v6→v7 upgrade.
  assert.deepEqual(openedDb.prepare('SELECT * FROM job ORDER BY rowid').all(), preJobRows)
  assert.deepEqual(openedDb.prepare('SELECT * FROM selection ORDER BY rowid').all(), preSelectionRows)
  assert.deepEqual(openedDb.prepare('SELECT * FROM checkpoint ORDER BY rowid').all(), preCheckpointRows)
  assert.deepEqual(openedDb.prepare('SELECT * FROM part ORDER BY rowid').all(), prePartRows)

  // P4-12: Workspace.state(), durableRead(), and durableHistory() cleanly decode historical v6 provider:'codex'
  // jobs as 'codex-cli' without mutating persisted SQLite selection bytes!
  const migratedState = (await ws.call('state', { projectId: p.id })) as {
    jobs: Array<{ id: string; inputs: { target: { provider: string; baseUrl: string } } }>
  }
  assert.equal(migratedState.jobs.length, 1)
  assert.equal(migratedState.jobs[0]!.id, job.id)
  assert.equal(migratedState.jobs[0]!.inputs.target.provider, 'codex-cli')
  assert.equal(migratedState.jobs[0]!.inputs.target.baseUrl, 'codex://local')
  const migratedDurable = (await ws.call('durableRead', { id: job.id })) as {
    selection: { target: { provider: string; baseUrl: string } }
  }
  assert.equal(migratedDurable.selection.target.provider, 'codex-cli')
  const migratedHist = (await ws.call('durableHistory', { id: job.id, summary: true })) as {
    effective: Array<{ configuration: { models: { fields: { provider: string }; reasoning: { provider: string } } } }>
  }
  assert.equal(migratedHist.effective[0]!.configuration.models.fields.provider, 'codex-cli')
  assert.equal(migratedHist.effective[0]!.configuration.models.reasoning.provider, 'codex-cli')

  // 1:1 ID preservation + codex→codex-cli normalization + forgotten preserved.
  const connsList = openedConns.listConnections()
  assert.equal(connsList.length, 3, 'active connections only (forgotten excluded from listConnections)')
  const migratedExtract = connsList.find((c) => c.id === extractConn.id)!
  assert.equal(migratedExtract.provider, 'codex-cli')
  assert.equal(migratedExtract.baseUrl, 'codex://local')
  const migratedChat = connsList.find((c) => c.id === chatConn.id)!
  assert.equal(migratedChat.provider, 'openai')
  assert.equal(migratedChat.credential, 'remembered')
  assert.equal(migratedChat.keyBinding, 'v1-model')
  assert.equal(migratedChat.legacyModel, 'gpt-4.1')
  const forgottenRow = openedDb.prepare('SELECT state FROM connection WHERE id=?').get(forgottenConn.id) as { state: string }
  assert.equal(forgottenRow.state, 'forgotten')

  // Materialized routes: fields + reasoning -> extract, interaction -> chat, schemaSuggestion -> schema.
  const routes = openedConns.listRoutes()
  assert.equal(routes.fields?.connectionId, extractConn.id)
  assert.equal(routes.fields?.modelId, 'gpt-5-codex')
  assert.equal(routes.reasoning?.connectionId, extractConn.id)
  assert.equal(routes.reasoning?.modelId, 'gpt-5-codex')
  assert.equal(routes.interaction?.connectionId, chatConn.id)
  assert.equal(routes.interaction?.modelId, 'gpt-4.1')
  assert.equal(routes.schemaSuggestion?.connectionId, schemaConn.id)
  assert.equal(routes.schemaSuggestion?.modelId, 'qwen-32k')

  // Lazy v1-model -> v2 keychain re-keying on first load!
  const chatTarget = openedConns.routeTarget('interaction')!
  const loaded1 = await openedConns.load(chatTarget)
  assert.equal(loaded1.apiKey, 'sk-legacy-v6-remembered-key')
  const v2Account = connectionKeyringAccountV2(hash(openedProfile), {
    id: chatConn.id,
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
  })
  assert.equal(keyring.get(v2Account), 'sk-legacy-v6-remembered-key', 'must write secret to v2 connection-scoped account')
  assert.equal(keyring.has(v1Account), false, 'must remove legacy v1-model account after v2 write succeeds')
  const updatedRow = openedDb
    .prepare('SELECT keyBinding, legacyModel FROM connection WHERE id=?')
    .get(chatConn.id) as { keyBinding: string; legacyModel: string | null }
  assert.equal(updatedRow.keyBinding, 'v2')
  assert.equal(updatedRow.legacyModel, 'gpt-4.1')
  // Second load reads directly from v2!
  const loaded2 = await openedConns.load(chatTarget)
  assert.equal(loaded2.apiKey, 'sk-legacy-v6-remembered-key')

  // Verify v7 auth-URL scrubbing cleans connection.name AND selection.inputs.reasoningTarget.baseUrl!
  const badCredUrl = 'https://mallory:pw123@proxy.example.org/v1'
  openedDb.prepare('UPDATE connection SET name=? WHERE id=?').run(`Corp ${badCredUrl}`, schemaConn.id)
  const selRow = openedDb.prepare('SELECT id, inputs FROM selection WHERE job=?').get(job.id) as { id: string; inputs: string }
  const taintedInputs = {
    ...JSON.parse(selRow.inputs),
    reasoningTarget: {
      id: schemaConn.id,
      provider: 'openai-compatible',
      model: 'qwen-32k',
      baseUrl: badCredUrl,
      contextTokens: 32_768,
      maxTokens: 8_192,
      credential: 'none',
    },
  }
  openedDb.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?').run(JSON.stringify(taintedInputs), job.id, selRow.id)

  const v7BackupDir = join(parent, 'v7-scrub-backup-' + randomUUID())
  backup(openedDb, root, v7BackupDir)
  const v7BackupBytes = readFileSync(join(v7BackupDir, 'archive.sqlite'))
  assert.equal(v7BackupBytes.includes('mallory:pw123'), false, 'v7 backup MUST scrub connection.name and reasoningTarget.baseUrl')
  app.close()
  live = undefined

  const reopened = access(root, (handle) => {
    const connRow = handle.prepare('SELECT name FROM connection WHERE id=?').get(schemaConn.id) as { name: string }
    assert.equal(connRow.name.includes('mallory:pw123'), false, 'reopened v7 archive MUST scrub connection.name')
    const sRow = handle.prepare('SELECT inputs FROM selection WHERE job=?').get(job.id) as { inputs: string }
    const sParsed = JSON.parse(sRow.inputs)
    assert.equal(sParsed.reasoningTarget.baseUrl, 'https://redacted.invalid', 'reopened v7 archive MUST scrub reasoningTarget.baseUrl')
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = reopened
  assert.equal((await reopened.call('archive', {}) as any).recovery, false)
  reopened.close()
  live = undefined

  // Second v6 fixture: disk-full rollback on v6 leaves v6 untouched, AND when ONLY extract is assigned,
  // interaction falls back to extract while schemaSuggestion stays null!
  const v6Fallback = legacyFixture(t, 6)
  const fallbackPages = Number(v6Fallback.db.prepare('PRAGMA page_count').get()?.page_count)
  v6Fallback.db.exec('PRAGMA max_page_count=' + fallbackPages)
  assert.throws(() => migrate(v6Fallback.db))
  assert.equal(ver(v6Fallback.db), 6)
  assert.equal(v6Fallback.db.isTransaction, false)
  v6Fallback.db.exec('PRAGMA max_page_count=100000')

  const onlyExtract = v6Fallback.addLegacyConnection({
    provider: 'openai',
    model: 'gpt-4.1-mini',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'session',
  })
  v6Fallback.assignLegacyRole('extract', onlyExtract.id)
  v6Fallback.db.close()

  const fallbackApp = access(v6Fallback.root, (handle, profile) => {
    const mq = new Queue(handle)
    const c = new Connections(mq, profile)
    const r = c.listRoutes()
    assert.equal(r.fields?.connectionId, onlyExtract.id)
    assert.equal(r.reasoning?.connectionId, onlyExtract.id)
    assert.equal(r.interaction?.connectionId, onlyExtract.id, 'interaction falls back to legacy extract when chat was unassigned')
    assert.equal(r.schemaSuggestion, null, 'schemaSuggestion stays null when legacy schema role was unassigned')
    return async (method) => (method === 'prepareExit' ? false : null)
  })
  live = fallbackApp
  assert.equal((await fallbackApp.call('archive', {}) as any).recovery, false)
  fallbackApp.close()
  live = undefined
})

test('M11: post-commit VACUUM failure throws compaction_failed, persists archiveVacuumPending, and retries compaction on next open', (t) => {
  const v6 = legacyFixture(t, 6)
  v6.db.exec(legacyConnectionsV6 + reviewsDdl)
  const p = v6.createProject('https://user:pass@secret.example/proj')
  assert.ok(p.id)

  let vacuumCalls = 0
  assert.throws(
    () =>
      migrate(v6.db, {
        vacuum: () => {
          vacuumCalls += 1
          throw new Error('SQLITE_FULL: disk full during VACUUM')
        },
      }),
    (err: Error) => err.message === 'compaction_failed',
  )
  assert.equal(vacuumCalls, 1)
  assert.equal(ver(v6.db), CURRENT_VERSION, 'schema upgrade transaction committed before compaction')
  const markerBefore = v6.db.prepare("SELECT value FROM preference WHERE key='archiveVacuumPending'").get() as
    | { value?: string }
    | undefined
  assert.equal(markerBefore?.value, '1', 'archiveVacuumPending marker must survive post-commit VACUUM failure')

  // Next open at CURRENT_VERSION MUST NOT skip compaction on the current-version fast path!
  let secondVacuumCalls = 0
  migrate(v6.db, {
    vacuum: (db) => {
      secondVacuumCalls += 1
      db.exec('VACUUM')
    },
  })
  assert.equal(secondVacuumCalls, 1, 'next migrate() at CURRENT_VERSION must run pending compaction')
  const markerAfter = v6.db.prepare("SELECT value FROM preference WHERE key='archiveVacuumPending'").get()
  assert.equal(markerAfter, undefined, 'archiveVacuumPending marker must be cleared after successful VACUUM')

  // Subsequent open with no pending compaction is a true no-op.
  let thirdVacuumCalls = 0
  migrate(v6.db, {
    vacuum: () => {
      thirdVacuumCalls += 1
    },
  })
  assert.equal(thirdVacuumCalls, 0)
  v6.db.close()
})
