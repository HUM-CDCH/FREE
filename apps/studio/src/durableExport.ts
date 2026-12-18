import {
  buildDurableBatchExportBlob, buildDurableExportBlob, createExportFilename, DEFAULT_EXPORT_CHOICES,
  downloadBlob, exportFilename, type DurableBatchExportMember, type ExportChoices, type ExportFormat,
} from 'extraction-result-export'
import type { DurablePage, DurableRead } from 'extraction/durable-types'
import { readDurable, readDurableWith, readValues } from './durableExtractionApi'
import { assertDefaultDurableApiAllowed, getDefaultDurableApi, type DurableApi } from './durableApi'

/** One fixed cut of a durable Extraction: its state and the result page (a named result and decision version) the
 * researcher has open. The export reads nothing else: no history, no model calls, no other versions. */
export type Fixed={state:DurableRead;page:DurablePage}
/** `batchExtractionId`: the member's own Batch Extraction, where the export spans several (the chat's); else the batch's.
 * `status`: its state where no saved page says it (the chat exports saved pages only). `review`: the finalized cut to
 * export (the chat's reviewed results), else the latest results and decisions. */
export type BatchExportMember = DurableBatchExportMember
export type BatchExportSnapshot={fixed:Fixed;values:DurablePage['values'];member:BatchExportMember}
export {
  buildDurableBatchExportBlob as durableBatchExportBlob, buildDurableExportBlob as durableExportBlob,
  DEFAULT_EXPORT_CHOICES, durableExportTables, durableJsonDocument, exportFilename, MEMBERS_SHEET,
} from 'extraction-result-export'
export type DurableExportTransport = Pick<DurableApi, 'readHead' | 'readValues'> & {
  download?: (blob: Blob, filename: string) => void | Promise<void>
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

export async function downloadDurableExport(fixed:Fixed,format:ExportFormat,choices:ExportChoices,sourceName:string,signal?:AbortSignal,transport?:Partial<DurableExportTransport>):Promise<void> {
  const values=await fixedDurableValues(fixed,signal,transport?.readValues?{readValues:transport.readValues}:undefined)
  const blob=await buildDurableExportBlob(fixed,values,format,choices,sourceName)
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
  const blob=await buildDurableBatchExportBlob(batch,members,snapshots,format,choices)
  signal?.throwIfAborted()
  const filename=createExportFilename(batch.name,format,'batch-extraction-results')
  if(transport?.download)await transport.download(blob,filename)
  else downloadBlob(blob,filename)
  return true
}
