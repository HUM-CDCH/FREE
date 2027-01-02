import { pageList } from './sourceCoverageNotice'

const warnings = [
  ['continuation_limit', 'The reader reached the continuation limit. Some items may be missing.'],
  ['possible_repeated_prefix', 'A list may repeat earlier items. Check the original occurrences.'],
  ['missing_fields', 'The reader left fields unanswered.'],
  ['derived_unverified', 'The independent check could not confirm a derived value.'],
  ['ocr_failed', 'Local OCR failed. The reader used only the page image.'],
] as const

/** Show only known diagnostics from the displayed snapshot, never raw model text. */
export function PdfReadingWarnings({ issues }: { issues: unknown }) {
  if (!Array.isArray(issues)) return null
  const items = warnings.flatMap(([code, message]) => {
    const matches = issues.filter(issue => issue?.code === code)
    if (!matches.length) return []
    const pages = new Set<number>()
    let count = 0
    for (const issue of matches) {
      if (Array.isArray(issue.pages)) {
        for (const page of issue.pages) {
          if (Number.isInteger(page) && page >= 1 && page <= 10000) pages.add(page)
        }
      }
      if (Number.isSafeInteger(issue.count) && issue.count > 0) count += issue.count
    }
    const where = pages.size ? `Page${pages.size === 1 ? '' : 's'} ${pageList([...pages].sort((a, b) => a - b))}` : ''
    const detail = code === 'missing_fields' && count
      ? `${count} field reading${count === 1 ? '' : 's'} missing.`
      : message
    return [<li key={code}>{where && <strong>{where} · </strong>}{detail}</li>]
  })
  if (!items.length) return null
  return (
    <details open className="max-h-32 shrink-0 overflow-y-auto border-b border-line bg-amber-50 px-3 py-2 text-compact text-amber-950">
      <summary className="cursor-pointer font-semibold">PDF reading warnings</summary>
      <ul className="mt-1 mb-0 list-disc space-y-1 pl-4 [overflow-wrap:anywhere]">{items}</ul>
    </details>
  )
}
