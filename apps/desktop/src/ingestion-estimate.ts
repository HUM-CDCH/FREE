import type { DatabaseSync } from 'node:sqlite'
import {
  calibrateConversion,
  CONVERSION_SAMPLE_SIZE,
  estimateConversionLane,
  typicalConversionPages,
  type ConversionSample,
} from 'extraction/conversion-estimate'
import type { Library } from './library.ts'

type LiveEstimate = { pageCount: number; estimatedCompletionAt: string }

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2000
}

/** Count only the immutable staged copies. Missing counts cannot prevent admission or retry. */
export async function countStagedPages(library: Library, ids: string[]) {
  const measured = new Map<string, number>()
  if (ids.length && library.countIngestionPages) {
    try {
      const counts = await library.countIngestionPages(ids.map(id => library.stagedIngestionPath(id)))
      if (counts.length === ids.length) {
        counts.forEach((pages, i) => { if (validCount(pages)) measured.set(ids[i]!, pages) })
      }
    } catch { /* Leave these jobs uncounted. */ }
  }
  return measured
}

/** The local writer has one conversion lane across all projects. Timings and staged counts stay in memory.
 *  On restart interrupted rows need explicit retry, which counts their staged PDFs again. */
export class IngestionEstimates {
  private readonly counts = new Map<string, number>()
  private readonly samples: ConversionSample[] = []

  admit(measured: ReadonlyMap<string, number>) {
    for (const [id, pages] of measured) this.counts.set(id, pages)
  }

  forget(id: string) {
    this.counts.delete(id)
  }

  record(startedAt: string, pages: number) {
    const ms = Date.now() - Date.parse(startedAt)
    if (!validCount(pages) || !(ms > 0)) return
    this.samples.push({ pages, ms })
    if (this.samples.length > CONVERSION_SAMPLE_SIZE) this.samples.shift()
  }

  snapshot(db: DatabaseSync, now = Date.now()) {
    // Claim order includes retries in their original position, behind the job already parsing.
    const rows = db.prepare(`SELECT i.id, i.status, i.updatedAt, d.pageCount FROM source_ingestion i
      LEFT JOIN document d ON i.sourceDocumentId=d.id AND i.projectId=d.projectId
      WHERE i.status IN ('queued','parsing') ORDER BY i.status='parsing' DESC, i.createdAt, i.rowid`).all()
    const jobs = rows.map(row => {
      const conversionId = String(row.id)
      const started = Date.parse(String(row.updatedAt))
      return {
        conversionId,
        pages: validCount(row.pageCount) ? row.pageCount : this.counts.get(conversionId) ?? null,
        startedAt: row.status === 'parsing' && Number.isFinite(started) ? started : null,
      }
    })
    const { completions } = estimateConversionLane(
      jobs, now, calibrateConversion(this.samples), typicalConversionPages(this.samples),
    )
    const estimates = new Map<string, LiveEstimate>()
    for (const { conversionId, pages } of jobs) {
      if (pages === null) continue
      const end = new Date(completions.get(conversionId)!)
      if (Number.isFinite(end.getTime())) estimates.set(conversionId, { pageCount: pages, estimatedCompletionAt: end.toISOString() })
    }
    return estimates
  }
}
