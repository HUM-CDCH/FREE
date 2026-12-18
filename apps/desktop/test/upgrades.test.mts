import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { Queue, verifyCheckpoints } from '../src/queue.ts'
import { Connections, ddl as connectionsDdl } from '../src/connections.ts'
import { DefinitionStore } from '../src/definition.ts'
import { directory } from '../src/directory.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { PROJECT_CHAT_TEXT_LIMIT, ProjectChatStore } from '../src/project-chat.ts'
import { Reviews, tables as reviewsDdl } from '../src/reviews.ts'
import { definition, fixture, legacyFixture } from './archive.mts'
import { reading } from './reading.mts'
import { CURRENT_VERSION, migrate, backup, restore } from '../src/archive.ts'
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
    const keys = new Connections(q, root)
    new Reviews(q)
    const target = await keys.add({ provider: 'codex-cli', model: 'test' })
    keys.assign({ chat: target.id })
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

    // Migrated unapproved draft suggestions must NOT mask the pre-existing approved template in directory().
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
  assert.equal(migratedRev.definition.schemaNodes[0]!.description, undefined)
  assert.equal(migratedRev.definition.schemaNodes[1]!.name, 'Redacted field')
  assert.equal(migratedRev.definition.schemaNodes[2]!.allowedValues, undefined, 'allowedValues < 2 entries dropped to remain valid')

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

test('v3→v4 migration and backups scrub auth URLs deterministically across part.body, correction.decision, and project.name while keeping restored paused jobs resumable', async (t) => {
  let live: ReturnType<typeof access> | undefined
  t.after(() => live?.close())
  const legacy = legacyFixture(t, 3)
  const { db, q, file, root, parse } = legacy
  const parent = dirname(root)
  const codexOauth = 'https://auth.openai.com/oauth/authorize?response_type=code&state=part-body-secret'
  const codexDevice = 'https://auth.openai.com/codex/device?user_code=DEV-999'
  const basicAuth = 'https://researcher:topsecret@proxy.example.org/v1'

  db.exec(reviewsDdl)
  const p = legacy.createProject(`Legacy Project ${basicAuth}`)
  const s = await legacy.importPDF(p.id, file)

  const taintedField = {
    id: `node-${codexOauth}`,
    name: 'title',
    type: 'string' as const,
    description: `Read via ${codexOauth}`,
  }
  const taintedDef = {
    recordScope: 'document' as const,
    recordDescription: `Document from ${basicAuth}`,
    schemaNodes: [taintedField],
  }
  const savedRev = legacy.saveLegacySchema(p.id, taintedDef, 1)

  const run = reading('article')
  const selectionId = randomUUID()
  const pausedInputs = {
    ...run.inputs,
    projectId: p.id,
    sourceRevisionId: s.id,
    documentId: s.documentId,
    sourceName: s.name,
    sourceSha256: s.sha256,
    sourceDigest: s.digest,
    generation: s.generation,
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
  const taintedSnapshot = {
    ...run.snapshot,
    coverage: { ...run.snapshot.coverage, sourceGeneration: s.generation, processingComplete: false },
    values: [
      {
        ...val0,
        selectionId,
        schemaRevisionId: savedRev.id,
        fieldId: taintedField.id,
        node: taintedField,
        modelValue: `Extracted via ${basicAuth}`,
      },
    ],
  }
  q.publish(
    claimed,
    1,
    {
      snapshot: taintedSnapshot,
      answers: {
        ['1'.repeat(64)]: { text: `Cached reply ${codexDevice}`, inputTokens: 12, outputTokens: 6 },
      },
    },
    false,
  )
  // Save a review correction containing an auth URL in decision.value on this tainted value.
  new Reviews(q).decide(job.id, 1, 0, valueId, { action: 'EDITED', value: `Edited ${codexOauth}` })
  // Pause the job cleanly so it can be resumed after restoring the scrubbed backup.
  q.command(job.id, 'PAUSE')
  q.finish(claimed)
  assert.equal(q.get(job.id).state, 'paused')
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

  // 1. Automatic pre-upgrade backup raw SQLite bytes contain ZERO auth URLs.
  const copies = readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const preUpgradeBackupDir = join(parent, copies[0]!)
  const preUpgradeBytes = readFileSync(join(preUpgradeBackupDir, 'archive.sqlite'))
  assert.equal(preUpgradeBytes.includes('auth.openai.com'), false, 'pre-upgrade backup must scrub part.body/correction/project auth URLs')
  assert.equal(preUpgradeBytes.includes('researcher:topsecret'), false, 'pre-upgrade backup must scrub basic-auth URLs')

  // 2. Migrated active v4 archive raw SQLite bytes contain ZERO auth URLs, pass verifyCheckpoints, and preserve correction attachment!
  verifyCheckpoints(migratedDb)
  const migratedRev = migratedDefs.getSchemaRevision(savedRev.id)
  const redactedFieldId = migratedRev.definition.schemaNodes[0]!.id
  assert.match(redactedFieldId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const migratedProject = migratedDb.prepare('SELECT name FROM project WHERE id=?').get(p.id) as { name: string }
  assert.equal(migratedProject.name.includes('researcher:topsecret'), false)
  const reviewedPage = migratedReviews.read(job.id, 1)
  assert.equal(reviewedPage.values[0]!.fieldId, redactedFieldId, 'part.body fieldId matches deterministic redacted schema node.id')
  assert.equal(reviewedPage.values[0]!.node.id, redactedFieldId)
  assert.equal(reviewedPage.values[0]!.node.description, undefined)
  assert.equal(String(reviewedPage.values[0]!.modelValue).includes('researcher:topsecret'), false)
  assert.equal(reviewedPage.values[0]!.historicalCorrection, null, 'updated correction digest keeps decision attached')
  assert.equal(reviewedPage.values[0]!.correction?.decision.action, 'EDITED')
  assert.equal(String(reviewedPage.values[0]!.correction?.decision.value).includes('auth.openai.com'), false)

  // Manual v4 backup also has ZERO auth URLs.
  const manualBackupDir = join(parent, 'manual-v4-scrub-backup')
  await app.call('backup', { destination: manualBackupDir })
  const manualBackupBytes = readFileSync(join(manualBackupDir, 'archive.sqlite'))
  assert.equal(manualBackupBytes.includes('auth.openai.com'), false)
  assert.equal(manualBackupBytes.includes('researcher:topsecret'), false)

  app.close()
  live = undefined
  const activeV4Bytes = readFileSync(join(root, 'archive.sqlite'))
  assert.equal(activeV4Bytes.includes('auth.openai.com'), false, 'active migrated v4 archive must retain zero auth URL bytes on disk')
  assert.equal(activeV4Bytes.includes('researcher:topsecret'), false, 'active migrated v4 archive must retain zero basic-auth bytes on disk')

  // 3. (#4) Restoring the scrubbed automatic pre-upgrade backup and upgrading to v4 keeps the paused job resumable without source_changed!
  const restoredDir = join(parent, 'restored-from-scrubbed-backup')
  restore(preUpgradeBackupDir, restoredDir)
  const restoredDb = new DatabaseSync(join(restoredDir, 'archive.sqlite'))
  try {
    migrate(restoredDb)
    verifyCheckpoints(restoredDb)
    const restoredQ = new Queue(restoredDb)
    const restoredLib = new Library(restoredQ, restoredDir, parse)
    let workerStarts = 0
    const restoredEngine = new Engine(restoredQ, restoredLib, async (runningJob) => {
      workerStarts += 1
      return {
        finished: Promise.resolve().then(() => {
          const finalSnapshot = {
            ...taintedSnapshot,
            coverage: { ...taintedSnapshot.coverage, processingComplete: true },
            values: [
              {
                ...taintedSnapshot.values[0],
                selectionId: runningJob.inputs.selectionId,
                fieldId: redactedFieldId,
                node: { id: redactedFieldId, name: 'title', type: 'string' },
                modelValue: 'Clean Resumed Value',
              },
            ],
          }
          restoredQ.publish(runningJob, 1, { snapshot: finalSnapshot, answers: {} }, true)
        }),
        control() {},
      }
    })
    restoredEngine.resume(job.id, false)
    await restoredEngine.idle()
    assert.equal(workerStarts, 1, 'restored scrubbed paused job MUST resume cleanly without failing source_changed')
    assert.equal(restoredQ.get(job.id).state, 'complete')
  } finally {
    restoredDb.close()
  }
})
