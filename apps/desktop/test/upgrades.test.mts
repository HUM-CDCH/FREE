import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { Queue } from '../src/queue.ts'
import { Connections } from '../src/connections.ts'
import { Advice, tables as adviceTables } from '../src/advice.ts'
import { Library } from '../src/library.ts'
import { Reviews } from '../src/reviews.ts'
import { fixture } from './archive.mts'
import { migrate, backup } from '../src/archive.ts'
import { access } from '../src/vault.ts'
const ver = (db) => db.prepare('PRAGMA user_version').get().user_version
const count = (db) =>
  db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('advice','project_advice')").get().n
const hasPref = (db) =>
  db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='preference'").get().n

for (const old of [0, 1, 2])
  test('archive v' + old + ' pause, verify before opening, upgrade, chat, restore and rollback', async (t) => {
    let live
    t.after(() => live?.close())
    const { db, q, lib, file, root, parse } = fixture(t),
      parent = dirname(root)
    const p = lib.create('Keep'),
      s = await lib.importPDF(p.id, file)
    const keys = new Connections(q, root)
    new Reviews(q)
    const target = await keys.add({ provider: 'codex-cli', model: 'test' })
    keys.assign({ chat: target.id })
    const job = q.admit(randomUUID(), {
      projectId: p.id,
      sourceRevisionId: s.id,
      schemaRevisionId: randomUUID(),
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
    if (old === 2) db.exec(adviceTables)
    db.exec('PRAGMA user_version=' + old)
    db.close()
    let current, history, retrieved
    const boot = () => {
      const app = access(root, (db, profile) => {
        assert.equal(ver(db), 3)
        assert.equal(count(db), 2)
        assert.equal(hasPref(db), 1)
        assert.equal(db.isTransaction, false)
        current = new Queue(db)
        current.recover()
        const assets = new Library(current, profile, parse)
        assets.reconcile()
        const connections = new Connections(current, profile)
        retrieved = connections.current('chat')
        history = new Advice(current, connections, async () => ({ text: JSON.stringify({ answer: 'yes' }) }))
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
    const safe = join(parent, copies()[0])
    assert(existsSync(join(safe, 'archive.sha256')))
    const original = new DatabaseSync(join(safe, 'archive.sqlite'), { readOnly: true })
    try {
      assert.equal(ver(original), old)
      assert.equal(count(original), old === 2 ? 2 : 0)
      assert.equal(hasPref(original), 0)
    } finally {
      original.close()
    }
    const turn = await history.ask({ projectId: p.id, role: 'chat', scope: 'records', target, question: 'Hello' })
    app.close()
    app = boot()
    assert.deepEqual(history.list(p.id), [turn])
    assert.equal(copies().length, 1)
    const v3 = join(parent, 'v3')
    await app.call('backup', { destination: v3 })
    await app.call('restore', { source: safe })
    app.close()
    app = boot()
    assert.equal(copies().length, 1)
    assert.deepEqual(history.list(p.id), old === 2 ? [] : [])
    assert.equal(retrieved, undefined)
    await app.call('rollback', {})
    app.close()
    app = boot()
    assert.deepEqual(history.list(p.id), [turn])
    await app.call('restore', { source: v3 })
    app.close()
    app = boot()
    assert.deepEqual(history.list(p.id), [turn])
    assert.equal(copies().length, 1)
    assert.equal(retrieved, undefined)
    app.close()
  })
for (const old of [0, 1, 2])
  test('disk full at v' + old + ' rolls back DDL and header', async (t) => {
    const { db, lib } = fixture(t)
    lib.create('Keep')
    if (old === 2) db.exec(adviceTables)
    db.exec('PRAGMA user_version=' + old)
    const pages = db.prepare('PRAGMA page_count').get().page_count
    db.exec('PRAGMA max_page_count=' + pages)
    assert.throws(() => migrate(db))
    assert.equal(ver(db), old)
    assert.equal(count(db), old === 2 ? 2 : 0)
    assert.equal(hasPref(db), 0)
    assert.equal(db.isTransaction, false)
    assert.equal(lib.projects()[0].name, 'Keep')
    db.exec('PRAGMA max_page_count=100000')
    migrate(db)
    assert.equal(ver(db), 3)
    assert.equal(count(db), 2)
    assert.equal(hasPref(db), 1)
  })
for (const old of [0, 1, 2])
  test('tampered source at v' + old + ' cannot bypass verification', async (t) => {
    const { db, lib, root, file } = fixture(t)
    const s = await lib.importPDF(lib.create('Keep').id, file)
    if (old === 2) db.exec(adviceTables)
    db.exec('PRAGMA user_version=' + old)
    writeFileSync(s.pdf, 'tampered')
    assert.throws(() => migrate(db))
    assert.equal(ver(db), old)
    assert.equal(count(db), old === 2 ? 2 : 0)
    assert.equal(hasPref(db), 0)
    db.close()
    let opened = false
    const app = access(root, () => {
      opened = true
    })
    assert.equal((await app.call('archive', {})).recovery, true)
    assert(!opened)
    app.close()
  })
for (const n of [1, 2, 3])
  test('missing DDL in v' + n + ' is incompatible', (t) => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA user_version=' + n)
      assert.throws(() => migrate(db))
      assert.equal(ver(db), n)
      assert.equal(count(db), 0)
      assert.equal(hasPref(db), 0)
    } finally {
      db.close()
    }
  })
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
    assert.equal(ver(db), 3)
    assert.equal(count(db), 2)
    assert.equal(hasPref(db), 1)
  } finally {
    db.close()
  }
  const db2 = new DatabaseSync(file)
  try {
    migrate(db2)
    new Library(new Queue(db2), path, async () => {}).create('ok')
    db2.exec('DROP TABLE preference')
    assert.throws(() => migrate(db2))
    assert.throws(() => backup(db2, path, join(dirname(root), 'copy')))
  } finally {
    db2.close()
  }
})
test('migrating a live source checks unexpected page files before publication', async (t) => {
  const { db, lib, root, file } = fixture(t)
  const s = await lib.importPDF(lib.create('Keep').id, file)
  db.exec('PRAGMA user_version=1')
  writeFileSync(join(s.runDir, 'result', 'pages', '13.json'), 'unexpected')
  assert.throws(() => backup(db, root, join(dirname(root), 'copy')))
  db.close()
  let opened = false
  const app = access(root, () => {
    opened = true
  })
  try {
    assert.equal((await app.call('archive', {})).recovery, true)
    assert(!opened)
  } finally {
    app.close()
  }
})
test('interruption before publishing the version leaves all old tables intact', async (t) => {
  const { db, lib } = fixture(t)
  lib.create('Keep')
  db.exec(adviceTables)
  db.exec('PRAGMA user_version=2')
  const { constants } = await import('node:sqlite')
  db.setAuthorizer((op, name, value) =>
    op === constants.SQLITE_PRAGMA && name === 'user_version' && value === '3'
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  )
  assert.throws(() => migrate(db))
  db.setAuthorizer(null)
  assert.equal(ver(db), 2)
  assert.equal(hasPref(db), 0)
  assert.equal(db.isTransaction, false)
  assert.equal(lib.projects()[0].name, 'Keep')
  migrate(db)
  assert.equal(ver(db), 3)
  assert.equal(hasPref(db), 1)
})
for (const action of ['begin', 'commit', 'ddl', 'version'])
  test('skipped schema operation ' + action + ' cannot publish an inconsistent upgrade', async (t) => {
    const { db, lib } = fixture(t)
    lib.create('Keep')
    db.exec('PRAGMA user_version=1')
    const { constants: c } = await import('node:sqlite')
    db.setAuthorizer((op, name, value) => {
      const ignore =
        action === 'ddl'
          ? op === c.SQLITE_CREATE_TABLE && name === 'preference'
          : action === 'version'
            ? op === c.SQLITE_PRAGMA && name === 'user_version' && value === '3'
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
    assert.deepEqual([ver(db), count(db), hasPref(db)], [1, 0, 0])
    assert.equal(lib.projects()[0].name, 'Keep')
  })
