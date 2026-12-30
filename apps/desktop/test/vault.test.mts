import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { basename, dirname, join, sep, toNamespacedPath } from 'node:path'
import { tmpdir } from 'node:os'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { Queue } from '../src/queue.ts'
import { Library } from '../src/library.ts'
import { Reviews } from '../src/reviews.ts'
import { Connections } from '../src/connections.ts'
import { definition, legacyFixture } from './archive.mts'
import { CURRENT_VERSION } from '../src/archive.ts'
import { DefinitionStore } from '../src/definition.ts'
import { ProjectChatStore } from '../src/project-chat.ts'
import { access } from '../src/vault.ts'
import { report } from '../src/report.ts'
const database = (root) => join(root, 'archive.sqlite')
function testApp(t) {
  const parent = mkdtempSync(join(tmpdir(), 'free-test-'))
  const dir = join(parent, 'Profilo à'),
    copy = join(parent, 'Copia')
  mkdirSync(dir)
  let app,
    opened = 0,
    active = false,
    frozen = false,
    db,
    lib,
    root
  const events = []
  function boot(ns = false) {
    app?.close()
    frozen = false
    app = access(ns ? toNamespacedPath(dir) : dir, (d, p) => {
      opened++
      db = d
      root = p
      const q = new Queue(db)
      q.recover()
      lib = new Library(q, p, async () => {
        throw Error()
      })
      lib.reconcile()
      new Reviews(q)
      new Connections(q, p)
      return async (op, args) => {
        events.push(op)
        if (op === 'prepareExit') {
          frozen = true
          return active
        }
        if (op === 'cancelExit') {
          frozen = false
          return null
        }
        if (op === 'state') return lib.projects().map((p) => p.name)
        if (op === 'hold') return await args.gate
        if (op === 'drain') {
          frozen = true
          return null
        }
        if (op === 'add') {
          assert(!frozen)
          return lib.create(args)
        }
        throw Error('unexpected ' + op)
      }
    })
  }
  t.after(() => {
    app?.close()
    rmSync(parent, { recursive: true, force: true, maxRetries: 3 })
  })
  const call = (op, args = {}) => app.call(op, args)
  const automatic = () => readdirSync(parent).filter((n) => n.startsWith('FREE-'))
  return {
    boot,
    dir,
    parent,
    copy,
    call,
    events,
    automatic,
    status: () => call('archive'),
    stop: () => app?.close(),
    opened: () => opened,
    setActive: (v) => (active = v),
    isFrozen: () => frozen,
    db: () => db,
    root: () => root,
    lib: () => lib,
  }
}
test('document views stop reading the prior archive when its selector changes', async (t) => {
  const x = testApp(t)
  x.boot()
  writeFileSync(join(x.dir, 'selector.json'), JSON.stringify({ active: 'original' }))
  for (const method of ['pdf', 'markdown']) await assert.rejects(x.call(method), /invalid_archive/)
  assert.deepEqual(x.events, [])
})
test('local report excludes content, rejects caller input and works during recovery', async (t) => {
  const x = testApp(t)
  x.boot()
  await x.call('add', 'private-project')
  await assert.rejects(x.call('report', { path: x.root() }))
  const db = x.db()
  const before = db.prepare('SELECT total_changes() AS n').get().n
  const report = await x.call('report')
  assert.match(report, new RegExp(`Archive ready\\nSchema ${CURRENT_VERSION}\\nJobs\\nqueued 0`))
  for (const field of [process.versions.sqlite, process.versions.node, process.platform, process.arch])
    assert(report.includes(field))
  assert(!report.includes('private-project') && !report.includes(x.root()))
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before)
  db.exec('PRAGMA user_version=999')
  x.boot()
  const recovery = await x.call('report')
  assert.match(recovery, /recovery\nError unsupported_version$/)
  assert(!recovery.includes('Jobs'))
  assert.equal(x.opened(), 1)
})

test('local report counts only known job states, even on a malformed archive', () => {
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE job(state TEXT COLLATE NOCASE); INSERT INTO job VALUES ('paused'),('paused'),('running')")
  const status = { restart: false, error: 'private-error' }
  assert.match(report(db, status), /running 1\ninterrupted 0\npaused 2/)
  for (const unknown of ['PAUSED', 'paused\0private', null, Buffer.from('paused'), '__proto__']) {
    db.prepare('INSERT INTO job VALUES (?)').run(unknown)
    const result = report(db, status)
    assert.match(result, /Archive recovery$/)
    assert(!result.includes('private') && !result.includes('Jobs'))
    db.exec('DELETE FROM job WHERE rowid = 4')
  }
  db.close()
  assert.match(report(db, status), /recovery$/)
  assert.match(report(undefined, { restart: true }), /restart$/)
})

test('new profile, no automatic backup, no paths in status', async (t) => {
  const x = testApp(t)
  x.boot()
  assert.deepEqual(await x.status(), { recovery: false, restart: false, previous: false })
  assert.deepEqual(x.automatic(), [])
  assert.equal(x.db().prepare('PRAGMA user_version').get().user_version, CURRENT_VERSION)
  await x.call('add', 'one')
  x.boot()
  assert.deepEqual(await x.call('state'), ['one'])
  assert.deepEqual(x.automatic(), [])
})
for (const ns of [false, true])
  test('publish, restart and double rollback ' + ns, async (t) => {
    const x = testApp(t)
    x.boot(ns)
    await x.call('add', 'before')
    await x.call('backup', { destination: x.copy })
    await x.call('add', 'after')
    await x.call('restore', { source: x.copy })
    assert.equal((await x.status()).restart, true)
    await assert.rejects(x.call('add', 'bad'))
    assert.equal(await x.call('prepareExit'), false)
    await x.call('drain')
    x.boot(ns)
    assert.deepEqual(await x.call('state'), ['before'])
    const recovered = x.root()
    assert.match(basename(recovered), /^archive-[0-9a-f-]{36}$/)
    await x.call('add', 'restored')
    assert.equal((await x.status()).previous, true)
    await x.call('rollback')
    x.boot(ns)
    assert.equal(toNamespacedPath(x.root()), toNamespacedPath(x.dir))
    assert.deepEqual((await x.call('state')).sort(), ['after', 'before'])
    await x.call('rollback')
    x.boot(ns)
    assert.equal(toNamespacedPath(x.root()), toNamespacedPath(recovered))
    assert.deepEqual((await x.call('state')).sort(), ['before', 'restored'])
  })
test('no backup while busy and no freeze on errors', async (t) => {
  const x = testApp(t)
  x.boot()
  x.setActive(true)
  for (const op of ['backup', 'rollback', 'restore']) {
    await assert.rejects(x.call(op, op === 'backup' ? { destination: x.copy } : { source: x.copy }))
    assert(!x.isFrozen())
  }
  assert(!existsSync(x.copy))
  x.setActive(false)
  await assert.rejects(x.call('rollback'))
  assert(!x.isFrozen())
  await assert.rejects(x.call('restore', { source: x.copy }))
  await x.call('add', 'still editable')
  await x.call('prepareExit')
  await assert.rejects(x.call('backup', { destination: x.copy }))
  assert(!existsSync(x.copy))
  await x.call('cancelExit')
  await x.call('backup', { destination: x.copy })
  await assert.rejects(x.call('backup', { destination: x.copy }))
  await x.call('add', 'editable')
})
test('do not interleave writes or lose a pending operation', async (t) => {
  const x = testApp(t)
  x.boot()
  const { promise, resolve } = Promise.withResolvers()
  const wait = x.call('hold', { gate: promise })
  try {
    await assert.rejects(x.call('backup', { destination: x.copy }))
  } finally {
    resolve()
  }
  await wait
  const copy = x.call('backup', { destination: x.copy })
  await assert.rejects(x.call('add', 'concurrent'))
  await copy
  await x.call('add', 'saved')
})
for (const legacyVersion of [0, 3, 5] as const)
  test(`valid v${legacyVersion} before migration creates one recoverable copy`, async (t) => {
    const x = testApp(t),
      old = legacyFixture(t, legacyVersion)
    const proj = old.createProject('Legacy')
    const s = await old.importPDF(proj.id, old.file)
    const rev = old.saveLegacySchema(proj.id, definition, 1)
    if (legacyVersion === 3) {
      old.insertLegacyAdvice(proj.id, { question: 'Old Q', answer: 'Old A' })
      old.setLegacyPreference('ocrModel', 'surya')
    }
    old.db.close()
    renameSync(x.dir, x.dir + '-empty')
    renameSync(old.root, x.dir)
    x.boot()
    assert.deepEqual(await x.call('state'), ['Legacy'])
    assert.equal(x.lib().source(s.id).digest, s.digest)
    assert.equal(x.db().prepare('PRAGMA user_version').get().user_version, CURRENT_VERSION)
    assert.equal(new DefinitionStore(new Queue(x.db())).getSchemaRevision(rev.id).approved, true)
    if (legacyVersion === 3) {
      const chat = new ProjectChatStore(new Queue(x.db())).list(proj.id)
      assert.equal(chat.length, 2)
      assert.deepEqual(chat[0].entry, { kind: 'message', role: 'user', text: 'Old Q' })
      assert.deepEqual(chat[1].entry, { kind: 'message', role: 'assistant', text: 'Old A' })
    }
    assert.equal(x.automatic().length, 1)
    const source = join(x.parent, x.automatic()[0])
    const previous = new DatabaseSync(database(source), { readOnly: true })
    assert.equal(previous.prepare('PRAGMA user_version').get().user_version, legacyVersion)
    previous.close()
    x.boot()
    assert.equal(x.automatic().length, 1)
    await x.call('restore', { source })
    x.boot()
    assert.equal(x.lib().source(s.id).digest, s.digest)
  })
for (const kind of ['future', 'corrupt', 'orphan', 'foreign', 'missing-selected', 'unreadable-selector'])
  test('fail closed and support manual restore ' + kind, async (t) => {
    const x = testApp(t)
    x.boot()
    await x.call('add', 'Saved')
    await x.call('backup', { destination: x.copy })
    if (kind === 'future') x.db().exec(`PRAGMA user_version=${CURRENT_VERSION + 1}`)
    if (kind === 'foreign') x.db().exec('PRAGMA application_id=888')
    if (kind === 'missing-selected' || kind === 'unreadable-selector') await x.call('restore', { source: x.copy })
    x.stop()
    if (kind === 'corrupt') writeFileSync(database(x.dir), 'unreadable')
    if (kind === 'orphan') {
      renameSync(database(x.dir), database(x.dir) + '.old')
      writeFileSync(join(x.dir, 'pdfs', 'keep'), 'safe')
    }
    if (kind === 'missing-selected')
      renameSync(
        join(
          x.dir,
          readdirSync(x.dir).find((v) => v.startsWith('archive-')),
        ),
        join(x.dir, 'moved'),
      )
    if (kind === 'unreadable-selector')
      writeFileSync(
        join(
          x.dir,
          readdirSync(x.dir).find((v) => v.endsWith('.json')),
        ),
        '{"active":"../forbidden"}',
      )
    x.boot()
    assert.equal((await x.status()).recovery, true)
    assert.equal(x.opened(), 1)
    await assert.rejects(x.call('add', 'bad'))
    await assert.rejects(x.call('backup', { destination: x.copy + '-X' }))
    assert.equal(await x.call('prepareExit'), false)
    await x.call('cancelExit')
    if (kind === 'orphan') assert.equal(readFileSync(join(x.dir, 'pdfs', 'keep'), 'utf8'), 'safe')
    await x.call('restore', { source: x.copy })
    x.boot()
    assert.deepEqual(await x.call('state'), ['Saved'])
  })
test('broken previous cannot become current', async (t) => {
  const x = testApp(t)
  x.boot()
  await x.call('backup', { destination: x.copy })
  await x.call('restore', { source: x.copy })
  x.boot()
  const d = x.root()
  writeFileSync(database(x.dir), 'broken')
  await assert.rejects(x.call('rollback'))
  await x.call('add', 'ok')
  x.boot()
  assert.equal(x.root(), d)
  assert.deepEqual(await x.call('state'), ['ok'])
})
test('secure boundaries', async (t) => {
  const x = testApp(t)
  x.boot()
  for (const destination of ['relative', join(x.dir, 'backup'), x.dir + sep + '..' + sep + 'free', x.dir, x.parent]) {
    await assert.rejects(x.call('backup', { destination }))
  }
  await x.call('backup', { destination: x.copy })
  for (const source of [x.dir, 'relative', x.copy + sep + '..' + sep + 'Copia']) {
    await assert.rejects(x.call('restore', { source }))
  }
  assert(!x.isFrozen())
})
