import {
  buildDurableEvidenceTable, buildDurableDisagreementsTable, DISAGREEMENTS_SHEET, unusedColumn, buildExportTable, buildIdentityTable, createExportFilename, createFieldRegistry, createXlsxBlob,
  downloadBlob, durableJsonResults, durableRecords, deriveRowsRepresentOptions, serializeCsv, EVIDENCE_SHEET, EXTRACTION_SHEET, ROOT_ROWS,
  type CellValue, type CompanionSheet, type ExportChoices, type ExportFormat, type Table,
} from 'extraction-result-export'
import type { DurablePage, DurableRead } from 'extraction/durable-types'
import { readDurable, readDurableWith, readValues } from './durableExtractionApi'
import { assertDefaultDurableApiAllowed, getDefaultDurableApi, type DurableApi } from './durableApi'
import { reviewState } from './durableRailModel'

/** One fixed cut of a durable Extraction: its state and the result page (a named result and decision version) the
 * researcher has open. The export reads nothing else: no history, no model calls, no other versions. */
export type Fixed={state:DurableRead;page:DurablePage}
/** `batchExtractionId`: the member's own Batch Extraction, where the export spans several (the chat's); else the batch's.
 * `status`: its state where no saved page says it (the chat exports saved pages only). `review`: the finalized cut to
 * export (the chat's reviewed results), else the latest results and decisions. */
export type BatchExportMember={extractionId:string;sourceDocumentId:string;sourceDocumentName:string;sourceRevisionId:string;status?:string;batchExtractionId?:string;
  review?:{snapshotVersion:number;feedbackVersion:number}}
export type BatchExportSnapshot={fixed:Fixed;values:DurablePage['values'];member:BatchExportMember}
export const DEFAULT_EXPORT_CHOICES:ExportChoices={rowsRepresent:ROOT_ROWS,otherRepeatedFields:'preserve'}
export const MEMBERS_SHEET='Members'
const SOURCE_DOCUMENT='Source Document',SOURCE_DOCUMENT_ID='Source Document ID',BATCH_EXTRACTION_ID='Batch Extraction ID'
/** Excel holds 32,767 characters in a cell; a longer composite value is cut with a note, never silently. */
const CELL_LIMIT=32000
const csvBlob=(table:Table)=>new Blob([serializeCsv(table)],{type:'text/csv;charset=utf-8'})
export type DurableExportTransport = Pick<DurableApi, 'readHead' | 'readValues'> & {
  download?: (blob: Blob, filename: string) => void | Promise<void>
}
const fitCell=(value:CellValue):CellValue=>typeof value==='string'&&value.length>CELL_LIMIT?`${value.slice(0,CELL_LIMIT)}… [cut: the full value is in FREE]`:value
const fitTable=(table:Table):Table=>({...table,rows:table.rows.map(row=>Object.fromEntries(Object.entries(row).map(([key,value])=>[key,fitCell(value)])))})
const toneOf=(status:string)=>status.charAt(0)+status.slice(1).toLowerCase()
const jsonBlob=(content:unknown)=>new Blob([JSON.stringify(content,null,2)],{type:'application/json'})
const isReviewed=(page:Fixed['page'])=>reviewState(page)==='reviewed'

/** One Source Document's results as JSON, the template's hierarchy kept (groups as objects, lists as lists), with
 *  what identifies the cut it was read from. */
export function durableJsonDocument(fixed:Fixed,values:DurablePage['values'],sourceName:string) {
  return {
    sourceDocument:sourceName,extractionId:fixed.state.extractionId,
    resultsVersion:fixed.page.snapshotVersion,decisionsVersion:fixed.page.feedbackVersion,reviewed:isReviewed(fixed.page),
    ...durableJsonResults(values,createFieldRegistry(values,fixed.state.selection?.schemaTree?.schemaNodes)),
  }
}

/** The tables of one fixed cut: the research table, the compact Extraction identity and the Evidence sheet. */
export function durableExportTables(fixed:Fixed,values:DurablePage['values'],choices:ExportChoices,sourceName:string):{results:Table;extraction:Table;evidence:Table;disagreements:Table} {
  const registry=createFieldRegistry(values,fixed.state.selection?.schemaTree?.schemaNodes)
  const records=durableRecords(values,registry)
  const results=buildExportTable(registry.columns,records.map(record=>record.fields),choices)
  const revisions=[...new Set(values.map(value=>value.schemaRevisionId))]
  const extraction=buildIdentityTable([
    ['Extraction ID',fixed.state.extractionId],['Strategy',fixed.state.strategy],['Source Document',sourceName],
    ['Source Representation Revision ID',fixed.state.sourceRevisionId],['State',toneOf(fixed.page.status)],
    ['Results version',fixed.page.snapshotVersion],['Decisions version',fixed.page.feedbackVersion],
    ['Review saved',isReviewed(fixed.page)?'Yes':'Not saved'],
    ['Current inputs version',fixed.state.selection?.ordinal??null],['Producing Schema Revision IDs',revisions.join(', ')||'None'],
    ['Records',records.length],['Fields',registry.schemaNodes.length],['Values',values.length],
    ['Approved',fixed.page.reviewCounts.approved],['Edited',fixed.page.reviewCounts.edited],['Rejected',fixed.page.reviewCounts.rejected],['To check',fixed.page.reviewCounts.toCheck],
    ...registry.ambiguous.map(({name,columns})=>[`Field "${name}" produced under more than one type`,columns.join(', ')] as const),
    ['Rows represent',choices.rowsRepresent===ROOT_ROWS?'Root result':choices.rowsRepresent],['Other repeated fields',choices.otherRepeatedFields==='preserve'?'Preserved as indexed columns':'Omitted'],
    ['Record recall','Unmeasured'],['Exported at',new Date().toISOString()],
  ])
  return {results,extraction,evidence:buildDurableEvidenceTable(values,registry),disagreements:buildDurableDisagreementsTable(values,registry)}
}

/** Every value of the fixed cut: the open page already holds them all; only a partial page is read again, by value pages. */
export async function fixedDurableValues(fixed:Fixed,signal?:AbortSignal,api?:Pick<DurableApi,'readValues'>):Promise<DurablePage['values']> {
  if(fixed.page.values.length>=fixed.page.total)return fixed.page.values
  const {snapshotVersion,feedbackVersion,assessmentVersion}=fixed.page
  const reader = api ?? getDefaultDurableApi()
  const page=await reader.readValues(fixed.state.extractionId,{snapshotVersion,feedbackVersion,
    ...(assessmentVersion===undefined?{}:{assessmentVersion})},signal)
  return page.values
}

/** CSV holds the research table alone; the workbook adds the Extraction and Evidence sheets; JSON keeps the values
 *  nested as the template declares them (the row choices are a spreadsheet's and do not apply). */
export async function durableExportBlob(fixed:Fixed,values:DurablePage['values'],format:ExportFormat,choices:ExportChoices=DEFAULT_EXPORT_CHOICES,sourceName=fixed.state.extractionId):Promise<Blob> {
  if(format==='json')return jsonBlob({...durableJsonDocument(fixed,values,sourceName),exportedAt:new Date().toISOString()})
  const tables=durableExportTables(fixed,values,choices,sourceName)
  if(format==='csv')return csvBlob(tables.results)
  return createXlsxBlob(fitTable(tables.results),[{sheet:EXTRACTION_SHEET,table:fitTable(tables.extraction)},{sheet:EVIDENCE_SHEET,table:fitTable(tables.evidence)},{sheet:DISAGREEMENTS_SHEET,table:fitTable(tables.disagreements)}])
}

export const exportFilename=(sourceName:string,snapshotVersion:number,format:ExportFormat)=>createExportFilename(sourceName,format,`extraction-result-s${snapshotVersion}`)

export async function downloadDurableExport(fixed:Fixed,format:ExportFormat,choices:ExportChoices,sourceName:string,signal?:AbortSignal,transport?:Partial<DurableExportTransport>):Promise<void> {
  const values=await fixedDurableValues(fixed,signal,transport?.readValues?{readValues:transport.readValues}:undefined)
  const blob=await durableExportBlob(fixed,values,format,choices,sourceName)
  signal?.throwIfAborted()
  const filename=exportFilename(sourceName,fixed.page.snapshotVersion,format)
  if(transport?.download)await transport.download(blob,filename)
  else downloadBlob(blob,filename)
}

/** Batch members keep independent result and decision versions; each row names its Source Document. */
export async function downloadDurableBatch(batch:{batchExtractionId:string;name:string},members:readonly BatchExportMember[],format:ExportFormat,choices:ExportChoices=DEFAULT_EXPORT_CHOICES,signal?:AbortSignal,transport?:Partial<DurableExportTransport>):Promise<boolean> {
  const snapshots:BatchExportSnapshot[]=[]
  const useInjected=Boolean(transport?.readHead&&transport?.readValues)
  for(const member of members) {
    if(!useInjected)assertDefaultDurableApiAllowed()
    const {state,page,pageError}=useInjected
      ? (member.review
        ? {...await readDurableWith(transport!.readHead!,transport!.readValues!,member.extractionId,signal,null,false),page:await transport!.readValues!(member.extractionId,member.review,signal),pageError:undefined}
        : await readDurableWith(transport!.readHead!,transport!.readValues!,member.extractionId,signal))
      : (member.review
        ? {...await readDurable(member.extractionId,signal,null,false),page:await readValues(member.extractionId,member.review,signal),pageError:undefined}
        : await readDurable(member.extractionId,signal))
    if(!page)throw pageError
    const fixed={state,page}
    snapshots.push({fixed,values:await fixedDurableValues(fixed,signal,transport?.readValues?{readValues:transport.readValues}:undefined),member})
  }
  if(!snapshots.length)return false
  const blob=await durableBatchExportBlob(batch,members,snapshots,format,choices)
  signal?.throwIfAborted()
  const filename=createExportFilename(batch.name,format,'batch-extraction-results')
  if(transport?.download)await transport.download(blob,filename)
  else downloadBlob(blob,filename)
  return true
}

/** One table over every member, projected through the fields their values were produced with (one registry, so a
 * field produced under two types stays two named columns), with the member's Source Document on each row. */
export async function durableBatchExportBlob(batch:{batchExtractionId:string},members:readonly BatchExportMember[],snapshots:readonly BatchExportSnapshot[],format:ExportFormat,choices:ExportChoices=DEFAULT_EXPORT_CHOICES):Promise<Blob> {
  // JSON keeps each document's own records under it, each in the shape its own fields declare.
  if(format==='json')return jsonBlob({exportedAt:new Date().toISOString(),documents:snapshots.map(({fixed,values,member})=>({
    ...durableJsonDocument(fixed,values,member.sourceDocumentName),sourceDocumentId:member.sourceDocumentId,
    ...((member.batchExtractionId??batch.batchExtractionId)?{batchExtractionId:member.batchExtractionId??batch.batchExtractionId}:{}),
  }))})
  const registry=createFieldRegistry(snapshots.flatMap(snapshot=>snapshot.values),snapshots.flatMap(snapshot=>snapshot.fixed.state.selection?.schemaTree?.schemaNodes??[]))
  if(!deriveRowsRepresentOptions(registry.schemaNodes).some(option=>option.value===choices.rowsRepresent))
    throw new Error('These saved results have no such list to give its own rows. Choose “Each record”, or another list.')
  const projected=snapshots.map(snapshot=>({snapshot,records:durableRecords(snapshot.values,registry)}))
  const attribution:string[]=[]
  for(const base of [SOURCE_DOCUMENT,SOURCE_DOCUMENT_ID,BATCH_EXTRACTION_ID])attribution.push(unusedColumn(base,[...registry.columns.map(node=>node.name),...attribution]))
  const [document,documentId,batchId]=attribution as [string,string,string]
  // One projection over all records keeps repeated-item columns together, regardless of each member's list length.
  const records=projected.flatMap(({snapshot,records})=>records.map(record=>({
    [document]:snapshot.member.sourceDocumentName,[documentId]:snapshot.member.sourceDocumentId,[batchId]:snapshot.member.batchExtractionId??batch.batchExtractionId,...record.fields})))
  const results=buildExportTable([...attribution.map(name=>({id:name,name,type:'string' as const})),...registry.columns],records,choices)
  if(format==='csv')return csvBlob(results)
  const membersTable:Table={columns:[SOURCE_DOCUMENT,SOURCE_DOCUMENT_ID,'Extraction ID','State','Results version','Decisions version','Review saved','Values','Source Representation Revision ID'],rows:members.map(member=> {
    const saved=snapshots.find(snapshot=>snapshot.member.extractionId===member.extractionId)
    return {[SOURCE_DOCUMENT]:member.sourceDocumentName,[SOURCE_DOCUMENT_ID]:member.sourceDocumentId,'Extraction ID':member.extractionId,
      'State':toneOf(saved?.fixed.page.status??member.status??''),'Results version':saved?.fixed.page.snapshotVersion??null,'Decisions version':saved?.fixed.page.feedbackVersion??null,
      'Review saved':saved?isReviewed(saved.fixed.page)?'Yes':'Not saved':null,'Values':saved?.values.length??null,'Source Representation Revision ID':saved?.fixed.state.sourceRevisionId??member.sourceRevisionId}
  })}
  const evidenceRows=snapshots.flatMap(snapshot=>buildDurableEvidenceTable(snapshot.values,registry).rows.map(row=>({[SOURCE_DOCUMENT]:snapshot.member.sourceDocumentName,...row})))
  const evidence:Table={columns:[SOURCE_DOCUMENT,...buildDurableEvidenceTable([]).columns],rows:evidenceRows}
  const disagreementRows=snapshots.flatMap(snapshot=>buildDurableDisagreementsTable(snapshot.values,registry).rows.map(row=>({[SOURCE_DOCUMENT]:snapshot.member.sourceDocumentName,...row})))
  const disagreements:Table={columns:[SOURCE_DOCUMENT,...buildDurableDisagreementsTable([]).columns],rows:disagreementRows}
  const companions:CompanionSheet[]=[{sheet:MEMBERS_SHEET,table:fitTable(membersTable)},{sheet:EVIDENCE_SHEET,table:fitTable(evidence)},{sheet:DISAGREEMENTS_SHEET,table:fitTable(disagreements)}]
  return createXlsxBlob(fitTable(results),companions)
}
