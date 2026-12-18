/** At most this many pages convert on kei-convert-small, beside a book on kei-convert-large (decision 14). */
export const SMALL_DOCUMENT_PAGES = 30

/** M0R 4's measured cost of one conversion once it runs: 20 s + 6.3 s × pages, provisional until the ~2000-page Spark
 *  run. A native PDF or a reused result finishes sooner; Studio shows it as an estimate, never a deadline. */
export const CONVERSION_OVERHEAD_MS = 20_000
export const CONVERSION_MS_PER_PAGE = 6_300
/** Estimates and deadline admission can supply a per-page calibration from kei's own history. */
export function expectedConversionMs(pages: number, msPerPage: number = CONVERSION_MS_PER_PAGE): number {
  return CONVERSION_OVERHEAD_MS + msPerPage * pages
}

/** How many of the latest conversions calibrate the cost per page, and how few still say nothing. */
export const CONVERSION_SAMPLE_SIZE = 50
const MIN_SAMPLES = 3
/** Bounds on a calibrated cost per page, so a run of reused results cannot promise an instant conversion. */
const MIN_MS_PER_PAGE = 500
const MAX_MS_PER_PAGE = 120_000

export type ConversionSample = { pages: number; ms: number }

export const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Use positive page counts from matched samples. Each worker owns its fixed overhead and bounds. */
export function medianPageRate(samples: readonly ConversionSample[], overheadMs = 0): number {
  return median(samples.map(sample => Math.max(0, sample.ms - overheadMs) / sample.pages))
}

/** The cost per page beyond kei's fixed overhead: the median, which a few reused or native results do not drag. */
export function calibrateConversion(samples: readonly ConversionSample[], overheadMs = CONVERSION_OVERHEAD_MS): number | null {
  if (samples.length < MIN_SAMPLES) return null
  const perPage = medianPageRate(samples, overheadMs)
  return Math.min(MAX_MS_PER_PAGE, Math.max(MIN_MS_PER_PAGE, Math.round(perPage)))
}

/** Account for the queue wait behind an uncounted PDF without displaying a page count for it. */
export function typicalConversionPages(samples: readonly ConversionSample[]): number | undefined {
  return samples.length ? Math.round(median(samples.map(sample => sample.pages))) : undefined
}

type LaneJob = { conversionId: string; startedAt: number | null; pages: number | null }

/** A serial conversion lane is free at the last job's completion, or now if it has overrun. */
export function estimateConversionLane(
  jobs: readonly LaneJob[],
  nowMs: number,
  msPerPage: number | null,
  typicalPages: number = SMALL_DOCUMENT_PAGES,
) {
  const completions = new Map<string, number>()
  let free = nowMs
  for (const job of jobs) {
    const completion = (job.startedAt ?? free) + expectedConversionMs(job.pages ?? typicalPages, msPerPage ?? undefined)
    completions.set(job.conversionId, completion)
    free = Math.max(completion, nowMs)
  }
  return { completions, free }
}
