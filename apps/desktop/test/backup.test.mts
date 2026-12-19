import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, relative, sep, toNamespacedPath as ns } from 'node:path'
import { fixture, legacyFixture, hash, definition } from './archive.mts'
import { Queue } from '../src/queue.ts'
import { Library } from '../src/library.ts'
import { DefinitionStore } from '../src/definition.ts'
import { ProjectChatStore } from '../src/project-chat.ts'
import { Reviews } from '../src/reviews.ts'
import { Connections } from '../src/connections.ts'
import { CURRENT_VERSION, backup, restore, migrate } from '../src/archive.ts'

for (const name of ['Q: 2026.pdf', 'Atlas\\Medical.pdf'])
  test('preserves a POSIX document name across backup and restore: ' + name, async (t) => {
    const { lib, root, db, file, parse } = fixture(t)
    migrate(db)
    const folder = dirname(root)
    const path = process.platform === 'win32' ? file : join(folder, name)
    if (path !== file) renameSync(file, path)
    const source = await lib.importPDF(lib.create('Atlas').id, path)
    // An archive copied from POSIX can have a label that is not a valid Windows filename.
    if (process.platform === 'win32') db.prepare('UPDATE document SET name=?').run(name)
    const copy = join(folder, 'copy')
    const out = join(folder, 'restored')
    backup(db, root, copy)
    restore(copy, out)
    const restored = new DatabaseSync(join(out, 'archive.sqlite'))
    try {
      migrate(restored)
      const library = new Library(new Queue(restored), out, parse)
      assert.equal(library.source(source.id).name, name)
      assert.deepEqual(readFileSync(library.source(source.id).pdf), readFileSync(path))
    } finally {
      restored.close()
    }
  })

async function original(t) {
  const data = fixture(t)
  const { lib, root, file } = data
  const p = lib.create('AAA')
  const s = await lib.importPDF(p.id, file)
  return { ...data, p, s, copy: join(dirname(root), 'Backup à'), out: join(dirname(root), 'Recovered θ') }
}

const version = (db) => db.prepare('PRAGMA user_version').get().user_version

test('committed WAL, duplicate PDF across projects and generations, decisions, calls, keys, chat, templates and relocated restore', async (t) => {
  const { q, db, lib, root, parse, file, pdf } = fixture(t)
  const proj = lib.create('Book')
  const s = await lib.importPDF(proj.id, file)
  const s2 = await lib.reprocess(s.id, false)
  const s3 = await lib.importPDF(lib.create('Second').id, file)
  const defs = new DefinitionStore(q)
  const rev = defs.initializeSchemaRevision({
    projectId: proj.id,
    name: 'Primary',
    origin: 'suggestion',
    definition,
  })
  lib.approve(rev.id)
  const chat = new ProjectChatStore(q)
  const chatEntry = chat.append(proj.id, { kind: 'message', role: 'user', text: 'Keep across backup' })
  const reviews = new Reviews(q)
  const connections = new Connections(q, root)
  const target = await connections.add({ provider: 'openai', model: 'test', apiKey: 'synthetic-secret-111' })
  connections.assign({ extract: target.id })
  q.admit(randomUUID(), {
    projectId: proj.id,
    sourceRevisionId: s.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: s.generation,
    strategy: 'ARTICLE',
    model: 'test',
  })
  const job = q.claim()
  q.publish(job, 1, {
    answers: {},
    snapshot: {
      records: [{ title: 'Atlante' }],
      values: [
        {
          id: 'v',
          recordId: 'r',
          fieldId: 'one',
          path: ['records', 0, 'title'],
          modelValue: 'Atlante',
          selectionId: job.inputs.selectionId,
          schemaRevisionId: rev.id,
          processing: 'saved',
          grounding: 'ungrounded',
          node: { id: 'one', type: 'string', name: 'title' },
          evidence: [],
          lineage: [],
        },
      ],
      coverage: { processingComplete: false, sourceGeneration: s.generation },
    },
  })
  reviews.decide(job.id, 1, 0, 'v', { action: 'EDITED', value: 'Second' })
  q.calling(q.get(job.id), 'call')
  writeFileSync(join(root, 'staging', 'ignore'), 'secret')
  writeFileSync(join(root, 'pdfs', 'ignore.pdf'), 'secret')
  writeFileSync(join(root, 'archive-other.sqlite'), 'secret')
  writeFileSync(join(s.runDir, 'notes.private'), 'secret')
  const dst = join(dirname(root), 'save')
  assert(existsSync(join(root, 'archive.sqlite-wal')))
  backup(q.db, root, dst)
  assert.equal(q.get(job.id).state, 'running')
  assert.equal(version(db), CURRENT_VERSION)
  assert.equal(connections.current('extract').id, target.id)
  assert.equal(readdirSync(dst).length, 4)
  assert.deepEqual(readdirSync(join(dst, 'pdfs')), [hash(pdf) + '.pdf'])
  assert.equal(readdirSync(join(dst, 'runs')).length, 3)
  assert.deepEqual(readdirSync(join(dst, 'runs', s.id)), ['result'])
  assert(!readFileSync(join(dst, 'archive.sqlite')).includes('synthetic-secret-111'))
  const moved = join(dirname(root), 'trasferito più tardi'),
    recovered = join(dirname(root), 'active2')
  lib.create('newer')
  renameSync(dst, moved)
  restore(moved, recovered)
  const db2 = new DatabaseSync(join(recovered, 'archive.sqlite'))
  try {
    assert.equal(version(db2), CURRENT_VERSION)
    migrate(db2)
    assert.equal(version(db2), CURRENT_VERSION)
    const q2 = new Queue(db2)
    const lib2 = new Library(q2, recovered, parse)
    const defs2 = new DefinitionStore(q2)
    const chat2 = new ProjectChatStore(q2)
    const reviews2 = new Reviews(q2)
    assert.deepEqual(new Connections(q2, recovered).list(), [])
    assert.equal(lib2.projects().length, 2)
    q2.recover()
    assert.equal(q2.get(job.id).state, 'interrupted')
    assert.deepEqual(q2.unknown(job.id), ['call'])
    assert.deepEqual(q2.latest(job.id), q.latest(job.id))
    assert.deepEqual(reviews2.read(job.id), reviews.read(job.id))
    assert.deepEqual(lib2.schema(rev.id), lib.schema(rev.id))
    assert.deepEqual(defs2.getSchemaRevision(rev.id), defs.getSchemaRevision(rev.id))
    assert.deepEqual(chat2.list(proj.id), [chatEntry])
    for (const revSource of [s, s2, s3]) assert.equal(lib2.source(revSource.id).digest, revSource.digest)
    assert.equal(q2.claim(), undefined)
    lib2.delete(proj.id)
    assert.equal(lib2.source(s3.id).digest, s3.digest)
  } finally {
    db2.close()
  }
})

for (const kind of ['page', 'pdf', 'manifest', 'metadata', 'database', 'hardlink']) {
  test(kind + ' tampering fails cleanly and permits retry', async (t) => {
    const { q, root, lib, file } = fixture(t)
    const s = await lib.importPDF(lib.create('project').id, file)
    const dst = join(dirname(root), 'save')
    const out = join(dirname(root), 'out')
    backup(q.db, root, dst)
    const run = join(dst, 'runs', s.id, 'result')
    const dbFile = join(dst, 'archive.sqlite')
    if (kind === 'page') writeFileSync(join(run, 'pages', '1.json'), '{}')
    if (kind === 'pdf') writeFileSync(join(dst, 'pdfs', s.sha256 + '.pdf'), 'changed')
    if (kind === 'manifest') writeFileSync(join(run, 'result.json'), '{"page_count":2001}')
    if (kind === 'metadata') writeFileSync(join(dst, 'archive.sha256'), '{}')
    if (kind === 'database') writeFileSync(dbFile, 'bad')
    if (kind === 'hardlink') linkSync(dbFile, join(dirname(root), 'linked'))
    assert.throws(() => restore(dst, out), /invalid_archive|restore_failed/)
    assert(!existsSync(out))
    assert(!readdirSync(dirname(root)).some((path) => path.startsWith('.free-')))
    assert.equal(lib.source(s.id).digest, s.digest)
    const safe = join(dirname(root), 'safe')
    backup(q.db, root, safe)
    restore(safe, out)
    assert(existsSync(join(out, 'archive.sqlite')))
  })
}

test('migrations are idempotent and reject incompatible data without writes', async (t) => {
  const legacy = legacyFixture(t, 0)
  const { db, file, q } = legacy
  const s = await legacy.importPDF(legacy.createProject('project').id, file)
  migrate(db)
  migrate(db)
  assert.equal(version(db), CURRENT_VERSION)
  const lib = new Library(q, legacy.root, legacy.parse)
  assert.equal(lib.source(s.id).digest, s.digest)
  db.exec('PRAGMA user_version=' + (CURRENT_VERSION + 1))
  assert.throws(() => migrate(db), /unsupported_version/)
  assert.equal(version(db), CURRENT_VERSION + 1)
  db.exec('PRAGMA user_version=' + CURRENT_VERSION)
  q.write(() => db.exec("UPDATE source_revision SET id='../x'"))
  assert.throws(() => migrate(db), /invalid_archive/)
  assert.equal(version(db), CURRENT_VERSION)
  const fresh = new DatabaseSync(':memory:')
  try {
    migrate(fresh)
    assert.equal(version(fresh), CURRENT_VERSION)
    fresh.exec('PRAGMA user_version=0; CREATE TABLE foreign_db(v); INSERT INTO foreign_db VALUES(1);')
    assert.throws(() => migrate(fresh), /invalid_archive/)
    assert.equal(version(fresh), 0)
    assert.equal(fresh.prepare('SELECT v FROM foreign_db').get().v, 1)
  } finally {
    fresh.close()
  }
})

test('a failed migration and an empty database alongside existing files cannot trigger cleanup', async (t) => {
  const legacy = legacyFixture(t, 0)
  const { db, root, file } = legacy
  const p = legacy.createProject('AAA')
  const s = await legacy.importPDF(p.id, file)
  const blank = new DatabaseSync(join(root, 'empty.sqlite'))
  try {
    assert.throws(() => migrate(blank), /invalid_archive|migration_failed/)
    assert.equal(blank.prepare('PRAGMA user_version').get().user_version, 0)
  } finally {
    blank.close()
  }
  db.exec('PRAGMA query_only=ON')
  assert.throws(() => migrate(db), /migration_failed|invalid_archive/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.equal(db.isTransaction, false)
  db.exec('PRAGMA query_only=OFF')
  migrate(db)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_VERSION)
  const lib = new Library(legacy.q, root, legacy.parse)
  assert.equal(lib.source(s.id).projectId, p.id)
})

test('no overwrite, no traversal or nesting, no hardlinks and no open transaction', async (t) => {
  const { q, root, db, copy, out, s } = await original(t)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(() => backup(q.db, root, copy))
  assert.equal(db.isTransaction, true)
  db.exec('ROLLBACK')
  for (const name of [root, join(root, 'new'), root + sep + '..' + sep + 'out', root + '/../save', relative(root, out)])
    assert.throws(() => backup(q.db, root, name))
  backup(q.db, root, copy)
  assert.throws(() => backup(q.db, root, copy))
  assert.throws(() => restore(copy, join(copy, 'nested')))
  assert.throws(() => restore(copy, root))
  assert(!existsSync(join(copy, 'nested')))
  mkdirSync(out)
  assert.throws(() => restore(copy, out))
  const path = join(copy, relative(root, s.pdf))
  unlinkSync(path)
  linkSync(s.pdf, path)
  assert.throws(() => restore(copy, out + 'X'))
  assert.equal(existsSync(out + 'X'), false)
  assert.ok(readFileSync(s.pdf))
})

test('junctions in either direction are refused', async (t) => {
  const { q, root, copy, out, s } = await original(t)
  const alias = join(dirname(root), 'alias')
  symlinkSync(root, alias, 'junction')
  assert.throws(() => backup(q.db, root, join(alias, 'inside')))
  assert.throws(() => backup(q.db, alias, copy))
  backup(q.db, root, copy)
  const dir = join(copy, 'runs', s.id, 'result', 'pages')
  renameSync(dir, dir + ' moved')
  symlinkSync(join(s.runDir, 'result', 'pages'), dir, 'junction')
  assert.throws(() => restore(copy, out))
  assert.equal(existsSync(out), false)
})

test('Tauri canonicalized paths and ordinary paths refer to the same archive', async (t) => {
  const { root, copy, out, s } = await original(t)
  const handle = new DatabaseSync(ns(join(root, 'archive.sqlite')))
  try {
    migrate(handle)
    const q = new Queue(handle)
    assert.throws(() => backup(q.db, ns(root), join(root, 'new')))
    backup(q.db, ns(root), ns(copy))
    assert.throws(() => restore(ns(copy), join(copy, 'child')))
    restore(ns(copy), ns(out))
    assert.deepEqual(readFileSync(join(out, relative(root, s.pdf))), readFileSync(s.pdf))
  } finally {
    handle.close()
  }
})

for (const change of ['foreign id', 'added trigger', 'active tx', 'corrupt asset', 'missing asset'])
  test('dangerous legacy migration rejects ' + change, async (t) => {
    const legacy = legacyFixture(t, 0)
    const { db, file } = legacy
    const s = await legacy.importPDF(legacy.createProject('AAA').id, file)
    if (change === 'foreign id') db.exec('PRAGMA application_id=2468')
    if (change === 'added trigger')
      db.exec('CREATE TRIGGER unexpected AFTER INSERT ON project BEGIN DELETE FROM project; END')
    if (change === 'active tx') db.exec('BEGIN IMMEDIATE')
    if (change === 'corrupt asset') writeFileSync(s.pdf, 'changed')
    if (change === 'missing asset') unlinkSync(join(s.runDir, 'result', 'pages', '2.json'))
    assert.throws(() => migrate(db))
    assert.equal(version(db), 0)
  })

test('unrelated active DB cannot fabricate a backup', async (t) => {
  const a = await original(t),
    b = await original(t)
  assert.throws(() => backup(a.q.db, b.root, a.copy))
  assert.equal(existsSync(a.copy), false)
})

test('missing reference before copy cannot publish incomplete archive', async (t) => {
  const { q, s, root, copy } = await original(t)
  unlinkSync(join(s.runDir, 'result', 'result.json'))
  assert.throws(() => backup(q.db, root, copy))
  assert.equal(existsSync(copy), false)
})

test('connection selectors cannot be restored as credentials with original profile', async (t) => {
  const { q, root, copy, out } = await original(t)
  const c = new Connections(q, root)
  const target = await c.add({ provider: 'openai', model: 'test', apiKey: 'synthetic' })
  c.assign({ extract: target.id })
  backup(q.db, root, copy)
  restore(copy, out)
  const db = new DatabaseSync(join(out, 'archive.sqlite'))
  try {
    migrate(db)
    const recovered = new Connections(new Queue(db), root)
    await assert.rejects(() => recovered.load(target))
    assert.deepEqual(recovered.list(), [])
  } finally {
    db.close()
  }
})

for (const n of [0, 1])
  for (const dir of ['pdfs', 'staging', 'runs'])
    test('unclaimed files ' + n + ' ' + dir + ' prevent initialization', (t) => {
      const { root } = fixture(t),
        dest = join(dirname(root), 'old')
      mkdirSync(join(dest, dir), { recursive: true })
      writeFileSync(join(dest, dir, 'protect'), 'safe')
      const db = new DatabaseSync(join(dest, 'archive.sqlite'))
      try {
        db.exec('PRAGMA user_version=' + n)
        assert.throws(() => migrate(db))
        assert.equal(version(db), n)
        assert.equal(readFileSync(join(dest, dir, 'protect'), 'utf8'), 'safe')
      } finally {
        db.close()
      }
    })

for (const kind of [
  'malformed part',
  'hole',
  'absolute name',
  'path escape',
  'digest',
  'malformed header',
  'future interval',
  'old body',
])
  test('broken history ' + kind, async (t) => {
    const legacy = legacyFixture(t, 0)
    const { db, q, root, file } = legacy
    const copy = join(dirname(root), 'copy')
    const s = await legacy.importPDF(legacy.createProject('AAA').id, file)
    new Connections(q, root)
    legacy.reviews()
    q.admit(randomUUID(), {
      projectId: s.projectId,
      sourceRevisionId: s.id,
      schemaRevisionId: randomUUID(),
      selectionId: randomUUID(),
      generation: s.generation,
      strategy: 'ARTICLE',
      model: 'test',
    })
    const job = q.claim()
    q.publish(job, 1, {
      answers: {},
      snapshot: { records: [{ a: 0 }], values: [], coverage: { processingComplete: false } },
    })
    q.publish(
      q.get(job.id),
      2,
      { answers: {}, snapshot: { records: [{ a: 1 }], values: [], coverage: { processingComplete: true } } },
      true,
    )
    const sql = {
      'malformed part': "UPDATE part SET body='bad'",
      'future interval': 'UPDATE part SET until=40 WHERE first=2',
      'old body': `UPDATE part SET body='{"a":2}' WHERE first=1`,
      hole: 'UPDATE job SET version=4',
      'absolute name': "UPDATE document SET name='/tmp/forbidden.pdf'",
      'path escape': "UPDATE document SET name='../alternate.pdf'",
      digest: "UPDATE document SET sha256='xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'",
      'malformed header': "UPDATE checkpoint SET header='{'",
    }[kind]
    db.exec(sql)
    if (kind === 'old body') assert.deepEqual(q.latest(job.id).snapshot.records, [{ a: 1 }])
    assert.throws(() => migrate(db))
    assert.equal(version(db), 0)
    assert.throws(() => backup(q.db, root, copy))
    assert(!existsSync(copy))
  })

test('actual version and SQL are preserved on v4 after backup, restore and re-open', async (t) => {
  const { db, s, q, root, copy, out } = await original(t)
  migrate(db)
  q.write(() =>
    db.prepare('INSERT INTO preference(key, value) VALUES(?, ?)').run('ocrModel', JSON.stringify('surya')),
  )
  backup(q.db, root, copy)
  restore(copy, out)
  const reopened = new DatabaseSync(join(out, 'archive.sqlite'))
  try {
    assert.equal(version(reopened), CURRENT_VERSION)
    migrate(reopened)
    assert.equal(reopened.prepare('SELECT generation FROM source_revision').get().generation, s.generation)
    assert.equal(
      JSON.parse(reopened.prepare("SELECT value FROM preference WHERE key='ocrModel'").get().value),
      'surya',
    )
  } finally {
    reopened.close()
  }
})

test('backup and restore scrub keychain preference journals and never leak host archive paths', async (t) => {
  const { db, q, root, copy, out } = await original(t)
  migrate(db)
  const fakeHostPath = 'C:\\Users\\researcher-secret-name\\AppData\\Roaming\\org.free.desktop\\archive'
  q.write(() => {
    const upsert = db.prepare('INSERT OR REPLACE INTO preference(key, value) VALUES(?, ?)')
    upsert.run('ocrModel', JSON.stringify('surya'))
    upsert.run('keychainGen', JSON.stringify({ [fakeHostPath]: { 'conn-1': 'gen-uuid-1' } }))
    upsert.run('keychainPendingDelete', JSON.stringify({ [fakeHostPath]: ['v2:acct-1'] }))
    upsert.run('keychainPendingStage', JSON.stringify({ [fakeHostPath]: ['v2:acct-2'] }))
  })
  backup(q.db, root, copy)
  const backupRaw = readFileSync(join(copy, 'archive.sqlite')).toString('latin1')
  assert.equal(backupRaw.includes('researcher-secret-name'), false)
  assert.equal(backupRaw.includes('keychainPendingDelete'), false)
  const checkBackup = new DatabaseSync(join(copy, 'archive.sqlite'), { readOnly: true })
  try {
    const leaked = checkBackup
      .prepare("SELECT key FROM preference WHERE key IN ('keychainGen','keychainPendingDelete','keychainPendingStage')")
      .all()
    assert.deepEqual(leaked, [])
    assert.equal(
      JSON.parse(String(checkBackup.prepare("SELECT value FROM preference WHERE key='ocrModel'").get()?.value)),
      'surya',
    )
  } finally {
    checkBackup.close()
  }

  // Simulate an older backup that still carried keychain preference journals and verify restore scrubs them too.
  const legacyBackup = new DatabaseSync(join(copy, 'archive.sqlite'))
  try {
    legacyBackup.prepare('INSERT INTO preference(key, value) VALUES(?, ?)').run(
      'keychainGen',
      JSON.stringify({ [fakeHostPath]: { 'conn-old': 'gen-old' } }),
    )
  } finally {
    legacyBackup.close()
  }
  writeFileSync(join(copy, 'archive.sha256'), hash(readFileSync(join(copy, 'archive.sqlite'))))
  restore(copy, out)
  const restoredRaw = readFileSync(join(out, 'archive.sqlite')).toString('latin1')
  assert.equal(restoredRaw.includes('researcher-secret-name'), false)
  const checkRestored = new DatabaseSync(join(out, 'archive.sqlite'), { readOnly: true })
  try {
    const leaked = checkRestored
      .prepare("SELECT key FROM preference WHERE key IN ('keychainGen','keychainPendingDelete','keychainPendingStage')")
      .all()
    assert.deepEqual(leaked, [])
  } finally {
    checkRestored.close()
  }
})
