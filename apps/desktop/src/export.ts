import { displayName } from './library.ts'
import { parseSavedSchemaDefinition } from 'extraction/schema'
import {
  buildDurableDisagreementsTable, buildDurableEvidenceTable, buildExportTable, buildIdentityTable,
  createFieldRegistry, createXlsxBlob, durableJsonResults, durableRecords, serializeCsv, unusedColumn,
  DISAGREEMENTS_SHEET, EVIDENCE_SHEET, EXTRACTION_SHEET, ROOT_ROWS, type CellValue, type Table,
} from 'extraction-result-export'
import type { Job } from './queue.ts'
import type { Reviews } from './reviews.ts'

// Check the normalized prefix a spreadsheet may see. Preserve the author's original characters.
function spreadsheet(table: Table, excel: boolean): Table {
  function safe(value: CellValue) {
    if (typeof value !== 'string') return value
    if (/^[\s\p{Cc}\p{Cf}]*[=+@-]/u.test(value.normalize('NFKC'))) value = "'" + value
    if (excel && value.length > 32767) throw Error('xlsx_cell_too_long')
    return value
  }
  const headers = new Map<string, string>()
  for (const name of table.columns) {
    const text = safe(name) as string
    headers.set(name, text === name ? name : unusedColumn(text, [...table.columns, ...headers.values()]))
  }
  return { columns: [...headers.values()], rows: table.rows.map(row => Object.fromEntries(
    Object.entries(row).map(([name, value]) => [headers.get(name)!, safe(value)]))) }
}

/** Project only the selected snapshot and decision revision. Connection and reader internals stay private. */
export async function render(job: Job, page: ReturnType<Reviews['read']>, format: 'csv' | 'xlsx' | 'json'): Promise<Uint8Array> {
  const { inputs } = job
  const { values, version, revision, finalized } = page
  const schema = parseSavedSchemaDefinition(inputs.schema)
  const registry = createFieldRegistry(values, schema.schemaNodes)
  const sourceDocument = displayName(String(inputs.sourceName))
  const revisions = values.length ? [...new Set(values.map(v => v.schemaRevisionId))] : [inputs.schemaRevisionId]
  const selections = values.length ? [...new Set(values.map(v => v.selectionId))] : [inputs.selectionId]
  const model = selections.length === 1 && selections[0] === inputs.selectionId ? inputs.model : undefined
  const unresolved = values.reduce((n, value) => n + (value.correction ? 0 : value.disagreement?.length ?? 0), 0)
  const warning = unresolved ? 'Unresolved alternatives remain. See the review and alternatives columns.' : ''
  const utf8 = new TextEncoder()
  const records = durableRecords(values, registry)
  if (format === 'json') {
    const data = durableJsonResults(values, registry)
    const result = inputs.strategy === 'ARTICLE' ? {
      document: { ...data.document, ...data.records[0] },
      disagreements: data.disagreements?.map(entry => ({ ...entry, record: null })),
    } : data
    const positions = new Map(records.map(({ recordId }, i) => [recordId, i]))
    const decisions = values.flatMap(v => {
      const owner = inputs.strategy === 'ARTICLE' || v.node.valueSource ? ['document'] : ['records', positions.get(v.recordId)]
      const field = [...owner, registry.column(v.node).name]
      return [
        ...(v.correction ? [{ path: field, action: v.correction.decision.action }] : []),
        ...(v.approvedCells ?? []).map(path => ({ path: [...field, ...path.slice(3)], action: 'APPROVED' })),
        ...(v.editedCells ?? []).map(({ path }) => ({ path: [...field, ...path.slice(3)], action: 'EDITED' })),
      ]
    })
    return utf8.encode(JSON.stringify({
      extractionId: job.id, projectId: inputs.projectId, sourceRevisionId: inputs.sourceRevisionId,
      sourceDocument, model, strategy: inputs.strategy, version, revision, reviewed: finalized,
      schemaRevisionIds: revisions, selectionIds: selections, decisions,
      ...(unresolved && { warning: 'Unresolved alternatives', unresolved }), ...result,
    }, null, 2))
  }

  const table = buildExportTable(values.length ? registry.columns : schema.schemaNodes, records.map(r => r.fields),
    { rowsRepresent: ROOT_ROWS, otherRepeatedFields: 'preserve' })
  if (format === 'csv') {
    const column = unusedColumn('Warning', table.columns)
    return utf8.encode(serializeCsv(spreadsheet(warning ? {
      columns: [...table.columns, column], rows: table.rows.map(row => ({ ...row, [column]: warning })),
    } : table, false)))
  }
  if (format !== 'xlsx') throw Error('invalid_format')
  const extraction = buildIdentityTable([
    ['Extraction ID', job.id], ['Project ID', inputs.projectId], ['Strategy', inputs.strategy], ['Model', model ?? null],
    ['Source Document', sourceDocument], ['Source Representation Revision ID', inputs.sourceRevisionId],
    ['Results version', version], ['Decisions version', revision], ['Review saved', finalized ? 'Yes' : 'Not saved'],
    ['Producing Schema Revision IDs', revisions.join(', ')], ['Producing selection IDs', selections.join(', ')],
    ['To check', page.remaining], ['Unresolved alternatives', unresolved], ['Warning', warning || null],
  ])
  const blob = await createXlsxBlob(spreadsheet(table, true), [
    { sheet: EXTRACTION_SHEET, table: spreadsheet(extraction, true) },
    { sheet: EVIDENCE_SHEET, table: spreadsheet(buildDurableEvidenceTable(values, registry), true) },
    { sheet: DISAGREEMENTS_SHEET, table: spreadsheet(buildDurableDisagreementsTable(values, registry), true) },
  ])
  return new Uint8Array(await blob.arrayBuffer())
}
