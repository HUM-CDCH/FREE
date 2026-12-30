import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { batchSchemaSuggestionSchema } from '../../studio/shared/batchSchemaSuggestion.contract.ts'
import { projectSpreadsheetVersionSchema } from '../../studio/shared/projectSpreadsheet.contract.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { validateSpreadsheetVersion } from '../src/project-spreadsheet.ts'
import { Reviews } from '../src/reviews.ts'
import { Workspace } from '../src/workspace.ts'
import { createDesktopProjectApi } from '../ui/desktopProjectApi.ts'
import { fixture } from './archive.mts'

function columnLetter(index: number) {
  let label = ''
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label
  return label
}

function workbook(headers: string[], rows: string[][] = [], extra = '') {
  const xml = [headers, ...rows].map((row, i) => {
    const cells = row.map((value, j) =>
      `<c r="${columnLetter(j)}${i + 1}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')
    return `<row r="${i + 1}">${cells}</row>`
  }).join('')
  return zipSync({
    '[Content_Types].xml': strToU8('<Types><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'),
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Examples" r:id="one"/><sheet name="Other" r:id="two"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="one" Target="worksheets/first.xml"/><Relationship Id="two" Target="worksheets/other.xml"/></Relationships>'),
    'xl/worksheets/first.xml': strToU8(`<worksheet><sheetData>${xml}${extra}</sheetData></worksheet>`),
    'xl/worksheets/other.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ignored</t></is></c></row></sheetData></worksheet>'),
  })
}

async function setup(t: TestContext) {
  const { db, q, lib } = fixture(t)
  const connections = new Connections(q, 'profile', async () => { throw Error('missing') })
  const unexpected = () => assert.fail('Spreadsheet imports must not call a model or read a PDF')
  const workspace = new Workspace(q, lib, connections, new Engine(q, lib, unexpected),
    new Reviews(q), unexpected, render, unexpected)
  const call = (method: string, params = {}) => workspace.call(method, params)
  const { id: projectId } = await call('createProject', { name: 'Books' })
  const upload = (xlsx: Uint8Array, versionId: string | null = null, filename = 'Books.xlsx') =>
    call('uploadProjectSpreadsheet', { projectId, versionId, filename, base64: Buffer.from(xlsx).toString('base64') })
  const suggest = (versionId: string, separator?: string) =>
    call('createSpreadsheetBatchSchemaSuggestion', { projectId, versionId, separator })
  const current = () => call('getCurrentProjectSpreadsheet', { projectId })
  return { db, call, connections, projectId, upload, suggest, current }
}

test('Excel project import is versioned, first-sheet only, distinct from codebook previews and local to the project', async t => {
  const { db, call, projectId, current, suggest } = await setup(t)
  const api = createDesktopProjectApi(call).spreadsheet!
  const signal = new AbortController().signal
  assert.equal(await api.current(projectId, signal), null)
  const data = workbook([' Filename ', ' title ', '', 'author.first', 'author.last'], [
    ['book.pdf', 'Private answer', 'ignore', 'Ada'], [' ', '', 'ignore'], ['other.pdf'],
  ])
  const file = new File([data], 'Books.xlsx')
  const preview = await call('previewSchemaImport', { filename: file.name,
    base64: Buffer.from(data).toString('base64'), worksheet: 'Other', headerRow: 1 })
  assert.equal(preview.columns[0].name, 'ignored')
  assert.equal(await current(), null)
  const v1 = projectSpreadsheetVersionSchema.parse(await api.upload(projectId, file, null, signal))
  assert.equal(v1.revisionNumber, 1)
  assert.deepEqual(v1.columns.map(c => c.columnName), ['Filename', 'title', 'author.first', 'author.last'])
  assert.deepEqual(await current(), v1)
  const first = db.prepare('SELECT * FROM project_spreadsheet_version').get()!
  assert.deepEqual(JSON.parse(first.rowsJson), [
    { Filename: 'book.pdf', title: 'Private answer', 'author.first': 'Ada', 'author.last': '' },
    { Filename: 'other.pdf', title: '', 'author.first': '', 'author.last': '' },
  ])
  assert.equal(validateSpreadsheetVersion(first).size, 4)
  assert.throws(() => validateSpreadsheetVersion({ ...first, rowsJson: '[{"title":"extra"}]' }), /invalid_spreadsheet/)
  await api.suggest(projectId, v1.projectSpreadsheetVersionId, '.', signal)
  const [created] = await call('listSchemaSuggestions', { projectId })
  assert.deepEqual(await call('listSchemaSuggestions', { projectId, documentsOnly: true }), [])
  const result = batchSchemaSuggestionSchema.parse(created)
  assert.equal(result.projectSpreadsheetVersionId, v1.projectSpreadsheetVersionId)
  assert.equal(result.sourceKind, 'SPREADSHEET')
  assert.equal(result.phase, 'READY')
  assert.equal(result.executionStatus, 'COMPLETED')
  assert.deepEqual(result.sources, [])
  const { schemaNodes } = result.proposal!
  assert.deepEqual(schemaNodes.map(node => node.name), ['title', 'author'])
  assert.deepEqual(schemaNodes[1].children.map(node => node.name), ['first', 'last'])
  assert.deepEqual(result.columnFieldMapping, { title: schemaNodes[0].id,
    'author.first': schemaNodes[1].children[0].id, 'author.last': schemaNodes[1].children[1].id })
  const saved = await call('getSchemaRevision', { schemaRevisionId: result.savedSchema!.schemaRevisionId })
  assert.deepEqual(saved.definition, { ...result.proposal, recordScope: null })
  assert.equal(saved.origin, 'suggestion')
  assert.equal(saved.approved, false)
  assert.equal((await call('listExtractionSchemas', { projectId }))[0].name, 'Books')
  assert.doesNotMatch(JSON.stringify([v1, result, await call('state', { projectId })]), /Private answer|book\.pdf|other\.pdf/)
  const repeated = await suggest(v1.projectSpreadsheetVersionId, '.')
  assert.notEqual(repeated.savedSchema.extractionSchemaId, result.savedSchema!.extractionSchemaId)
  assert.equal((await call('listExtractionSchemas', { projectId }))[0].name, 'Books (2)')
  const flat = await suggest(v1.projectSpreadsheetVersionId)
  assert.deepEqual(flat.proposal.schemaNodes.map(node => node.name), ['title', 'author.first', 'author.last'])
  assert.notEqual(flat.savedSchema.extractionSchemaId, result.savedSchema!.extractionSchemaId)

  const v2 = await api.upload(projectId, new File([workbook(['new'])], 'new.xlsx'), v1.projectSpreadsheetVersionId, signal)
  assert.equal(v2.revisionNumber, 2)
  assert.deepEqual(await current(), v2)
  assert.equal(db.prepare('SELECT count(*) n FROM project_spreadsheet_version').get().n, 2)
  await assert.rejects(suggest(v1.projectSpreadsheetVersionId), /spreadsheet_changed/)
  await assert.rejects(api.upload(projectId, file, null, signal), /spreadsheet changed/i)
  const { id: other } = await call('createProject', { name: 'Other' })
  assert.equal(await api.current(other, signal), null)
  await assert.rejects(call('createSpreadsheetBatchSchemaSuggestion', {
    projectId: other, versionId: v2.projectSpreadsheetVersionId,
  }), /spreadsheet_changed/)
  await call('deleteProject', { id: projectId })
  assert.equal(db.prepare('SELECT count(*) n FROM project_spreadsheet_version').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM batch_schema_suggestion').get().n, 0)
  await assert.rejects(current(), /unknown_project/)
})

test('project spreadsheets above the codebook dimensions save every row, reopen and generate from headers only', async t => {
  const { db, current, upload, suggest } = await setup(t)
  const rows = Array.from({ length: 5_001 }, (_, i) => [`私用-${i}`])
  const tall = await upload(workbook(['名前'], rows))
  const stored = () => db.prepare('SELECT * FROM project_spreadsheet_version ORDER BY revisionNumber DESC LIMIT 1').get()!
  const original = stored()
  assert.equal(validateSpreadsheetVersion(original).size, 1)
  assert.deepEqual(JSON.parse(original.rowsJson).at(-1), { 名前: '私用-5000' })
  const headers = Array.from({ length: 201 }, (_, i) => `col${i}`)
  const wide = await upload(workbook(headers, [['first']], '<row r="1048576"><c r="GS1048576"><v>9</v></c></row>'),
    tall.projectSpreadsheetVersionId)
  assert.equal((await current()).columns.length, 201)
  assert.equal(validateSpreadsheetVersion(stored()).size, 201)
  assert.equal(JSON.parse(stored().rowsJson).at(-1).col200, '9')
  const result = await suggest(wide.projectSpreadsheetVersionId)
  assert.equal(result.proposal.schemaNodes.length, 201)
  assert.equal(Object.keys(result.columnFieldMapping).length, 201)
  assert.equal(validateSpreadsheetVersion(original).size, 1)
})

test('Desktop reports measured limits before publishing a version or disclosing workbook text', async t => {
  const { call, current, projectId, upload } = await setup(t)
  const api = createDesktopProjectApi(call).spreadsheet!
  const saved = await upload(workbook(['keep']))
  const submit = (data: Uint8Array) =>
    api.upload(projectId, new File([data], 'test.xlsx'), saved.projectSpreadsheetVersionId, new AbortController().signal)
  const rows = (n: number) => Array.from({ length: n }, () => ['x'])
  const headers = Array.from({ length: 1_000 }, (_, i) => `c${i}`)
  await assert.rejects(submit(workbook(headers, rows(1_001))), /1,001 nonblank rows × 1,000 columns.*1,001,000 cells.*1,000,000/)
  await assert.rejects(submit(workbook(['A'], [], '<row r="1048577"/>')), /1048577.*1,048,575 data rows/)
  await assert.rejects(submit(workbook(['A'], [], '<row r="2"><c r="XFE2"/></row>')), /column 16385.*16384 columns/)
  await assert.rejects(submit(workbook(['A'], [['x'.repeat(65_537)]])), /64 KiB.*65,537 bytes/)
  await assert.rejects(submit(new Uint8Array(5 * 1024 * 1024 + 1)), /5 MiB.*5,242,881 bytes/)
  const label = '私'.repeat(21_844) + '"'
  const rowBytes = Buffer.byteLength(JSON.stringify({ [label]: 'x' }))
  const actual = 1 + (rowBytes + 1) * 400
  await assert.rejects(submit(workbook([label], rows(400))), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /25 MiB.*repeated headers/)
    assert.ok(error.message.includes(actual.toLocaleString('en-US')))
    assert.ok(!error.message.includes('私'))
    return true
  })
  assert.deepEqual(await current(), saved)
})

test('legacy Unicode metadata and rows each keep their own 25 MiB storage budget', () => {
  const columnName = '📚'.repeat(16_384)
  const row = JSON.stringify({ [columnName]: 'é' })
  const original = {
    id: randomUUID(), projectId: randomUUID(), originalFilename: '本.xlsx', revisionNumber: 1,
    columnsJson: JSON.stringify([{ columnName }]),
    rowsJson: '[' + Array(399).fill(row).join(',') + ']', createdAt: new Date().toISOString(),
  }
  assert.ok(Buffer.byteLength(original.rowsJson) < 25 * 1024 * 1024)
  assert.ok(Buffer.byteLength(original.columnsJson) + Buffer.byteLength(original.rowsJson) > 25 * 1024 * 1024)
  assert.equal(validateSpreadsheetVersion(original).size, 1)
})

test('Untrusted workbooks fail closed without inserting a project version or sending answer rows to an assistant', async t => {
  const { call, current, upload, projectId } = await setup(t)
  const secret = 'fixture-credential-6281'
  await call('addConnection', { provider: 'openai', model: 'test', apiKey: secret })
  const xlsx = workbook(['safe'])
  for (const payload of [
    workbook([secret]), workbook(['field'], [[secret]]),
    workbook(['field'], [['https://auth.openai.com/oauth/authorize?code=example']]),
  ]) await assert.rejects(upload(payload), /secret_in_message/)
  await assert.rejects(upload(xlsx, null, secret + '.xlsx'), /secret_in_message/)
  for (const payload of [
    workbook([' ']), workbook(['title', ' title ']), workbook(['__proto__']),
    workbook(['title'], [], '<row r="2"><c r="A2"><f>1+2</f></c></row>'),
    new Uint8Array([0x50, 0x4b]),
  ]) await assert.rejects(upload(payload), /invalid_spreadsheet/)
  await assert.rejects(upload(xlsx, null, '../outside.xlsx'))
  await assert.rejects(upload(xlsx, null, 'macro.xlsm'))
  await assert.rejects(call('uploadProjectSpreadsheet', { projectId, filename: 'data.xlsx', versionId: null,
    base64: 'AA==', columns: [{ columnName: 'injected' }] }))
  assert.equal(await current(), null)
})

test('A deep template is refused but the saved project sheet stays available with a different separator', async t => {
  const { current, upload, suggest } = await setup(t)
  const filenameOnly = await upload(workbook(['FileName']))
  await assert.rejects(suggest(filenameOnly.projectSpreadsheetVersionId, '.'), /spreadsheet_no_fields/)
  const deepest = await upload(workbook(['a.'.repeat(59) + 'field']), filenameOnly.projectSpreadsheetVersionId)
  await suggest(deepest.projectSpreadsheetVersionId, '.')
  const version = await upload(workbook(['a.'.repeat(60) + 'field']), deepest.projectSpreadsheetVersionId)
  await assert.rejects(suggest(version.projectSpreadsheetVersionId, '.'), /spreadsheet_depth/)
  assert.deepEqual(await current(), version)
  await suggest(version.projectSpreadsheetVersionId, '/')
})

test('Conflicting paths and stale versions roll back without publishing a template or a suggestion', async t => {
  const { db, call, current, upload, suggest, connections, projectId } = await setup(t)
  let currentId: string | null = null
  for (const headers of [['who', 'who.name'], ['who..name', 'who.name'], ['__proto__.name'], ['constructor.name']]) {
    const version = await upload(workbook(headers), currentId)
    currentId = version.projectSpreadsheetVersionId
    await assert.rejects(suggest(currentId, '.'), /spreadsheet_conflict/)
  }
  await assert.rejects(suggest(currentId!, '12345'))
  assert.equal(({} as { name?: string }).name, undefined)
  const { projectSpreadsheetVersionId } = await upload(workbook(['allowed']), currentId)
  const blocker = Promise.withResolvers<boolean>()
  t.mock.method(connections, 'containsAnySecretIn', () => blocker.promise, { times: 1 })
  const pending = suggest(projectSpreadsheetVersionId)
  const next = await upload(workbook(['new']), projectSpreadsheetVersionId)
  blocker.resolve(false)
  await assert.rejects(pending, /spreadsheet_changed/)
  assert.deepEqual(await current(), next)
  const [first, second] = await Promise.allSettled([
    upload(workbook(['first']), next.projectSpreadsheetVersionId),
    upload(workbook(['second']), next.projectSpreadsheetVersionId),
  ])
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.status, 'rejected')
  assert.match(second.reason.message, /spreadsheet_changed/)
  assert.equal((await current()).revisionNumber, next.revisionNumber + 1)
  db.exec("CREATE TRIGGER stop_schema BEFORE INSERT ON schema_revision BEGIN SELECT RAISE(ABORT, 'fixture'); END;")
  await assert.rejects(suggest(first.value.projectSpreadsheetVersionId), /fixture/)
  assert.deepEqual(await call('listSchemaSuggestions', { projectId }), [])
  assert.deepEqual(await call('listExtractionSchemas', { projectId }), [])
})

test('The Desktop adapter only accepts bounded .xlsx files and respects cancellation before IPC', async () => {
  const api = createDesktopProjectApi(async () => assert.fail('unexpected IPC')).spreadsheet!
  const project = randomUUID()
  const controller = new AbortController()
  for (const file of [new File(['data'], 'other.xls'), new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.xlsx')]) {
    await assert.rejects(api.upload(project, file, null, controller.signal), /5 MiB/)
  }
  controller.abort()
  await assert.rejects(api.current(project, controller.signal), { name: 'AbortError' })
  await assert.rejects(api.upload(project, new File(['data'], 'valid.xlsx'), null, controller.signal), { name: 'AbortError' })
  await assert.rejects(api.suggest(project, randomUUID(), '.', controller.signal), { name: 'AbortError' })
})
