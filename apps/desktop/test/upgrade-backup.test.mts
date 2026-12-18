import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { legacyFixture } from './archive.mts'
import { CURRENT_VERSION } from '../src/archive.ts'
import { access } from '../src/vault.ts'

function read(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }))
  } finally {
    db.close()
  }
}

async function legacyArchive(t, prepare = (_old) => {}) {
  const old = legacyFixture(t, 3)
  const project = old.createProject('Legacy')
  const source = await old.importPDF(project.id, old.file)
  prepare(old)
  old.db.close()
  const root = old.root, parent = dirname(root), database = join(root, 'archive.sqlite')
  const backups = () => readdirSync(parent).filter((name) => name.startsWith('FREE-'))
  const launch = async () => {
    let opened
    const app = access(root, (db) => {
      opened = db.prepare('PRAGMA user_version').get().user_version
      return async (method) => (method === 'prepareExit' ? false : null)
    })
    try {
      await app.ready
      return { status: await app.call('archive', {}), opened }
    } finally {
      app.close()
    }
  }
  return { root, parent, database, source, backups, launch }
}

test('a failed upgrade reuses its verified pre-upgrade backup until the upgrade succeeds', async (t) => {
  const x = await legacyArchive(t)
  // Another writer holds the write lock, so the migration fails after the backup is saved.
  const writer = new DatabaseSync(x.database)
  t.after(() => writer.isOpen && writer.close())
  writer.exec('BEGIN IMMEDIATE')

  const failed = { recovery: true, previous: false, restart: false, error: 'migration_failed' }
  assert.deepEqual((await x.launch()).status, failed)
  const [backup] = x.backups()
  assert.equal(x.backups().length, 1)
  assert.deepEqual(read(join(x.parent, backup, 'archive.sqlite'), 'PRAGMA user_version'), [{ user_version: 3 }])
  assert.deepEqual(read(x.database, 'PRAGMA user_version'), [{ user_version: 3 }])
  const record = JSON.parse(readFileSync(join(x.parent, backup, 'upgrade.json'), 'utf8'))
  assert.equal(record.version, 3)
  assert.equal(record.archive, readFileSync(join(x.parent, backup, 'archive.sha256'), 'utf8'))

  assert.deepEqual((await x.launch()).status, failed)
  assert.deepEqual(x.backups(), [backup])

  writer.exec('ROLLBACK')
  writer.close()
  const upgraded = await x.launch()
  assert.deepEqual(upgraded.status, { recovery: false, previous: false, restart: false })
  assert.equal(upgraded.opened, CURRENT_VERSION)
  assert.deepEqual(x.backups(), [backup])
  assert.deepEqual((await x.launch()).status, { recovery: false, previous: false, restart: false })
  assert.deepEqual(x.backups(), [backup])
})

test('a changed archive or a damaged backup gets a new pre-upgrade backup and keeps the old ones', async (t) => {
  // The v7 upgrade rejects this connection, so every launch fails with no other connection open.
  const x = await legacyArchive(t, (old) => old.addLegacyConnection({ provider: 'retired', model: 'old' }))
  const fresh = (known) => x.backups().filter((name) => !known.includes(name))

  assert.equal((await x.launch()).status.error, 'invalid_archive')
  const first = x.backups()
  assert.equal(first.length, 1)
  assert.equal((await x.launch()).status.error, 'invalid_archive')
  assert.deepEqual(x.backups(), first)

  const db = new DatabaseSync(x.database)
  db.prepare('INSERT INTO project VALUES(?,?)').run(randomUUID(), 'Added later')
  db.close()
  assert.equal((await x.launch()).status.error, 'invalid_archive')
  const [changed] = fresh(first)
  assert.equal(x.backups().length, 2)
  const names = (backup) => read(join(x.parent, backup, 'archive.sqlite'), 'SELECT name FROM project ORDER BY name').map((r) => r.name)
  assert.deepEqual(names(first[0]), ['Legacy'])
  assert.deepEqual(names(changed), ['Added later', 'Legacy'])
  assert.equal((await x.launch()).status.error, 'invalid_archive')
  assert.equal(x.backups().length, 2)

  writeFileSync(join(x.parent, changed, 'pdfs', x.source.sha256 + '.pdf'), '%PDF-1.6\ndamaged\n%%EOF')
  assert.equal((await x.launch()).status.error, 'invalid_archive')
  const [replacement] = fresh([...first, changed])
  assert.equal(x.backups().length, 3)
  assert(existsSync(join(x.parent, changed, 'archive.sqlite')))
  assert.deepEqual(names(replacement), ['Added later', 'Legacy'])
  assert.equal((await x.launch()).status.error, 'invalid_archive')
  assert.equal(x.backups().length, 3)
})
