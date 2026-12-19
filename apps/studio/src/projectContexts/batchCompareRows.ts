import {
  canCompareBatchMember,
  type BatchCompareDocumentRow,
  type BatchComparisonResult,
} from '../batchComparison'

export type BatchCompareRow = BatchCompareDocumentRow & { loadError?: string }
export type BatchCompareResult = Omit<BatchComparisonResult, 'rows'> & { rows: BatchCompareRow[] }

export type BatchCompareStrategies = {
  baseline?: 'ARTICLE' | 'CATALOG'
  target?: 'ARTICLE' | 'CATALOG'
}

/** A document in one round only: "Extracted" only when that round's run has saved results. */
export function oneRoundText(row: BatchCompareRow, strategies?: BatchCompareStrategies): string {
  const earlier = row.alignment === 'only-in-baseline'
  const member = earlier ? row.baselineMember : row.targetMember
  const round = earlier ? 'earlier' : 'later'
  const strategy = earlier ? strategies?.baseline : strategies?.target
  if (member?.executionStatus === 'FAILED') return `Only in ${round} round. Its extraction failed.`
  if (!member) return `Only in ${round} round. It has no saved results.`
  if (!canCompareBatchMember(member, strategy)) {
    return member.completed || member.executionStatus === 'STOPPED'
      ? `Only in ${round} round. It has no saved results.`
      : `Only in ${round} round. It has no saved results yet.`
  }
  return `Extracted only in ${round} round.`
}

/** The row status is the same in the grid, CSV, and workbook. */
export function batchCompareRowStatus(row: BatchCompareRow, strategies?: BatchCompareStrategies): string | null {
  if (row.loadError) return `Could not load results. ${row.loadError}`
  if (row.alignment === 'shared') return null
  if (row.alignment !== 'unavailable') return oneRoundText(row, strategies)
  if (row.unavailableReason) return row.unavailableReason
  const earlier = row.baselineMember?.executionStatus === 'FAILED'
  const later = row.targetMember?.executionStatus === 'FAILED'
  if (earlier && later) return 'Both extractions failed.'
  if (earlier) return 'Earlier extraction failed.'
  if (later) return 'Later extraction failed.'
  return 'Saved results are not available in both rounds.'
}
