import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { backup, CURRENT_VERSION, migrate, pendingScrubbedKeyringAccounts, restore, validate } from '../src/archive.ts'
import { ddl as connectionsDdl } from '../src/connections.ts'
import { DefinitionStore } from '../src/definition.ts'
import { currentSpreadsheet, spreadsheetProposal } from '../src/project-spreadsheet.ts'
import { fingerprint } from '../src/queue.ts'
import { SuggestionStore } from '../src/suggestions.ts'
import { access } from '../src/vault.ts'
import { definition, fixture, hash, legacyFixture, restorePreV11Index } from './archive.mts'

const version = db => db.prepare('PRAGMA user_version').get().user_version
const schema = db => db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all()

function archiveV7(t) {
  const legacy = legacyFixture(t, 6)
  const { db } = legacy
  // v7 made the new connection and route tables unconditional. No v8 tables yet.
  db.exec(connectionsDdl + 'PRAGMA user_version=7')
  const project = legacy.createProject('Before spreadsheets')
  const revision = legacy.saveLegacySchema(project.id, definition, 1)
  const profile = hash(legacy.root), connection = randomUUID()
  db.prepare("INSERT INTO connection VALUES(?,?,'Local','ollama','http://127.0.0.1:11434','none','none',NULL,'active')")
    .run(profile, connection)
  db.prepare("INSERT INTO route VALUES(?,'fields',?,'example',4096,1024)").run(profile, connection)
  return { ...legacy, project, revision }
}

test('v7 pre-upgrade backup remains restorable and distinct from the atomically upgraded archive', async t => {
  let app
  t.after(() => app?.close())
  const { db, root, revision } = archiveV7(t)
  const old = schema(db)
  const route = db.prepare('SELECT * FROM route').get()
  const original = db.prepare('SELECT * FROM schema_revision WHERE id=?').get(revision.id)
  assert.ok(original)
  db.close()
  let opened
  app = access(root, handle => {
    opened = handle
    return async () => null
  })
  assert.equal((await app.call('archive', {})).recovery, false)
  assert.equal(version(opened), CURRENT_VERSION)
  const fresh = new DatabaseSync(':memory:')
  try {
    migrate(fresh)
    assert.deepEqual(schema(opened), schema(fresh))
    assert.deepEqual(opened.prepare('SELECT * FROM route').get(), route)
    assert.deepEqual(opened.prepare('SELECT * FROM schema_revision WHERE id=?').get(revision.id), original)
    migrate(opened)
    assert.deepEqual(schema(opened), schema(fresh))
  } finally { fresh.close() }
  const copies = readdirSync(dirname(root)).filter(name => name.startsWith('FREE-'))
  assert.equal(copies.length, 1)
  const copy = join(dirname(root), copies[0]), out = join(dirname(root), 'recovered')
  restore(copy, out)
  const restored = new DatabaseSync(join(out, 'archive.sqlite'))
  try {
    assert.equal(version(restored), 7)
    assert.deepEqual(schema(restored), old)
    assert.equal(restored.prepare('SELECT 1 FROM route').get(), undefined)
    assert.equal(restored.prepare('SELECT 1 FROM connection').get(), undefined)
    migrate(restored)
    assert.equal(version(restored), CURRENT_VERSION)
    assert.deepEqual(restored.prepare('SELECT * FROM schema_revision WHERE id=?').get(revision.id), original)
  } finally { restored.close() }
})

test('interruption between spreadsheet and suggestion DDL rolls the entire v7 upgrade back', t => {
  const { db } = archiveV7(t)
  const old = schema(db)
  db.setAuthorizer((op, name) =>
    op === constants.SQLITE_CREATE_TABLE && name === 'batch_schema_suggestion' ? constants.SQLITE_DENY : constants.SQLITE_OK)
  assert.throws(() => migrate(db))
  db.setAuthorizer(null)
  assert.equal(db.isTransaction, false)
  assert.equal(version(db), 7)
  assert.deepEqual(schema(db), old)
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  migrate(db)
  assert.equal(version(db), CURRENT_VERSION)
  db.exec('DROP TABLE batch_schema_suggestion')
  assert.throws(() => migrate(db), /invalid_archive/)
  db.exec('PRAGMA user_version=7')
  assert.throws(() => migrate(db), /invalid_archive/, 'v7 with a stray spreadsheet table must not be adopted')
})

test('v10 migrates unfinished work atomically and allows overlapping batches only after upgrade', t => {
  const { db, q } = fixture(t)
  const inputs = {
    projectId: randomUUID(), sourceRevisionId: randomUUID(), schemaRevisionId: randomUUID(),
    selectionId: randomUUID(), strategy: 'ARTICLE', generation: '1', model: 'test',
  }
  const first = q.admit('first', inputs)
  q.command(first.id, 'PAUSE')
  restorePreV11Index(db)
  db.exec('PRAGMA user_version=10')
  db.setAuthorizer((op, name) =>
    op === constants.SQLITE_CREATE_INDEX && name === 'job_source' ? constants.SQLITE_DENY : constants.SQLITE_OK)
  assert.throws(() => migrate(db))
  db.setAuthorizer(null)
  assert.equal(version(db), 10)
  assert.equal(q.get(first.id).state, 'paused')
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='unfinished'").get())
  migrate(db)
  assert.equal(version(db), CURRENT_VERSION)
  assert.throws(() => q.admit('single', { ...inputs, selectionId: randomUUID() }), /document_busy/)
  const second = q.admit('second', { ...inputs, mode: 'batch', batchId: randomUUID(), selectionId: randomUUID() })
  migrate(db)
  assert.equal(q.get(first.id).state, 'paused')
  assert.equal(q.get(second.id).state, 'queued')
  q.command(second.id, 'STOP')
  assert.equal(q.admit('single', { ...inputs, selectionId: randomUUID() }).state, 'queued')
  assert.equal(q.get(first.id).state, 'paused')
})

const proposal = { recordDescription: definition.recordDescription, schemaNodes: definition.schemaNodes }

function populated(t) {
  const { db, root, lib, q } = fixture(t)
  const project = lib.create('Collection')
  const spreadsheet = randomUUID()
  const now = new Date().toISOString()
  const columns = JSON.stringify([{ columnName: 'Filename' }, { columnName: 'title' }])
  const rows = JSON.stringify([{ Filename: 'sample.pdf', title: 'Carte à Paris' }])
  const insert = db.prepare('INSERT INTO project_spreadsheet_version(id, projectId, revisionNumber, originalFilename, columnsJson, rowsJson, createdAt) VALUES(?,?,?,?,?,?,?)')
  insert.run(spreadsheet, project.id, 1, 'original.xlsx', columns, rows, now)
  const store = new SuggestionStore(q, new DefinitionStore(q))
  const built = spreadsheetProposal(currentSpreadsheet(q, project.id))
  const pending = q.write(() => store.fromSpreadsheet({ projectId: project.id, versionId: spreadsheet, ...built }))
  const saved = store.apply(project.id, pending.batchSchemaSuggestionId)
  assert.ok(saved.savedSchema)
  insert.run(randomUUID(), project.id, 2, 'later.xlsx', '[{"columnName":"year"}]', '[]', now)
  return { db, root, lib, q, project, copy: join(dirname(root), 'copy'), out: join(dirname(root), 'out') }
}

test('a v8 backup restores spreadsheet history and a suggestion pinned to a previous version', t => {
  const { db, root, copy, out } = populated(t)
  restorePreV11Index(db)
  db.exec('DROP TRIGGER retire_schema_operations; DROP TABLE schema_operation; DROP TABLE source_reprocessing; PRAGMA user_version=8')
  const versions = 'SELECT * FROM project_spreadsheet_version ORDER BY revisionNumber'
  const proposals = 'SELECT * FROM batch_schema_suggestion'
  backup(db, root, copy)
  restore(copy, out)
  const restored = new DatabaseSync(join(out, 'archive.sqlite'))
  try {
    migrate(restored)
    validate(restored, out)
    assert.deepEqual(restored.prepare(versions).all(), db.prepare(versions).all())
    assert.deepEqual(restored.prepare(proposals).all(), db.prepare(proposals).all())
    restored.exec('PRAGMA foreign_keys=ON; DELETE FROM project')
    assert.deepEqual(restored.prepare(versions).all(), [])
    assert.deepEqual(restored.prepare(proposals).all(), [])
  } finally { restored.close() }
})

test('v8 refuses malformed, cross-project and sensitive data before opening or copying', t => {
  const { db, root, lib, q, copy } = populated(t)
  restorePreV11Index(db)
  db.exec('DROP TRIGGER retire_schema_operations; DROP TABLE schema_operation; DROP TABLE source_reprocessing; PRAGMA user_version=8')
  const second = lib.create('Elsewhere')
  const unrelated = new DefinitionStore(q).initializeSchemaRevision({ projectId: second.id, definition })
  const auth = 'https://auth.openai.com/oauth/authorize?code=synthetic'
  const credential = 'https://sample:user@example.invalid/path'
  const encoded = JSON.stringify([{ Filename: 'sample.pdf', title: auth }]).replaceAll('/', '\\u002f')
  const sheets = 'project_spreadsheet_version', suggestions = 'batch_schema_suggestion'
  for (const [table, column, value] of [
    [sheets, 'originalFilename', credential],
    [sheets, 'rowsJson', encoded],
    [sheets, 'rowsJson', '[{"unknown":"one"}]'],
    [suggestions, 'proposal', JSON.stringify({ ...proposal, recordDescription: auth })],
    [suggestions, 'columnFieldMapping', JSON.stringify({ [credential]: 'one' })],
    [suggestions, 'columnFieldMapping', JSON.stringify({ title: 'unknown' })],
    [suggestions, 'columnFieldMapping', JSON.stringify({ unknown: 'one' })],
    [suggestions, 'savedRevisionId', unrelated.id],
    [suggestions, 'failure', credential],
    [suggestions, 'projectId', second.id],
  ]) {
    const before = db.prepare(`SELECT rowid, ${column} AS value FROM ${table} ORDER BY rowid LIMIT 1`).get()
    const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`)
    update.run(value, before.rowid)
    assert.throws(() => validate(db, root), /invalid_archive/)
    assert.throws(() => pendingScrubbedKeyringAccounts(db), /invalid_archive/)
    assert.throws(() => migrate(db), /invalid_archive/)
    assert.throws(() => backup(db, root, copy), /invalid_archive/)
    assert.equal(existsSync(copy), false)
    update.run(before.value, before.rowid)
  }
  validate(db, root)
})

test('a document proposal can outlive its source but cannot pin another project’s document or revision', async t => {
  const { db, lib, root, file } = fixture(t)
  const project = lib.create('Previous survey')
  const source = await lib.importPDF(project.id, file)
  const other = await lib.importPDF(lib.create('Other survey').id, file)
  const pins = (doc, rev) => JSON.stringify([{ sourceDocumentId: doc, sourceRepresentationRevisionId: rev }])
  const original = pins(source.documentId, source.id)
  db.prepare("INSERT INTO batch_schema_suggestion(id,projectId,selectionKey,attempt,status,phase,sources,proposal,createdAt) VALUES (?,?,?,1,'COMPLETED','READY',?,?,?)")
    .run(randomUUID(), project.id, fingerprint(JSON.parse(original)), original, JSON.stringify(proposal), new Date().toISOString())
  validate(db, root)
  const change = db.prepare('UPDATE batch_schema_suggestion SET sources=?,selectionKey=?')
  change.run(original, hash('wrong pin'))
  assert.throws(() => migrate(db), /invalid_archive/)
  for (const replacement of [pins(other.documentId, other.id), pins(source.documentId, other.id)]) {
    change.run(replacement, fingerprint(JSON.parse(replacement)))
    assert.throws(() => migrate(db), /invalid_archive/)
  }
  change.run(original, fingerprint(JSON.parse(original)))
  lib.deleteSourceDocument(project.id, source.documentId)
  validate(db, root)
  assert.equal(db.prepare('SELECT sources FROM batch_schema_suggestion').get().sources, original)
})

test('restore rejects a tampered spreadsheet with a matching file checksum and publishes no destination', t => {
  const { db, root, copy, out } = populated(t)
  backup(db, root, copy)
  const path = join(copy, 'archive.sqlite')
  const modified = new DatabaseSync(path)
  try {
    modified.prepare('UPDATE project_spreadsheet_version SET rowsJson=? WHERE revisionNumber=1')
      .run(JSON.stringify([{ Filename: 'sample.pdf', title: 'https://sample:user@example.invalid/path' }]))
  } finally { modified.close() }
  writeFileSync(join(copy, 'archive.sha256'), hash(readFileSync(path)))
  assert.throws(() => restore(copy, out), /invalid_archive/)
  assert.equal(existsSync(out), false)
})
