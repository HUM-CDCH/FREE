import type { ResultSchemaRevision } from 'extraction/durable-types'
import type { SchemaRevisionDiff, SchemaRevisionFieldChange } from '../shared/schemaChanges'
import { recordScopeLabel, resultSchemaFacts, resultSchemaLabel, type ShownSchema } from './resultSchema'
import { CHOOSE_RECORD_SCOPE } from '../shared/recordScopeWords'

const MAX_INLINE_DELTA_CHIPS = 5

/** A resting terracotta link for primary template-comparison navigation, and FREE neutral underline for secondary actions. */
const NOTICE_PRIMARY_ACTION =
  'cursor-pointer rounded-sm font-medium text-accent outline-none transition-colors hover:underline'
const NOTICE_ACTION =
  'cursor-pointer rounded-sm underline decoration-line-strong decoration-1 underline-offset-4 outline-none transition-colors hover:text-ink'

function deltaMarkerTone(change: SchemaRevisionFieldChange): string {
  if (change.kind === 'added') return 'text-green'
  if (change.kind === 'removed') return 'text-danger'
  return 'text-ink-faint'
}

function deltaChipPrefix(change: SchemaRevisionFieldChange): string {
  return change.kind === 'added' ? '+' : change.kind === 'removed' ? '−' : '~'
}

/** The marker's meaning in a word, for a reader who does not see it. */
function deltaKindWord(change: SchemaRevisionFieldChange): string {
  return change.kind === 'added' ? 'added' : change.kind === 'removed' ? 'removed' : 'changed'
}

function deltaChipLabel(change: SchemaRevisionFieldChange): string {
  const name = change.after?.name ?? change.before?.name ?? change.id
  if (change.kind === 'modified' && change.before && change.after && change.before.name !== change.after.name) {
    return `${change.before.name} → ${change.after.name}`
  }
  return name
}

/** A saved cut's values name their producers; the head's inputs may already have changed. */
export function ResultSchemaNotice({
  onSchema,
  diffRevisionId = null,
  schemaDiff = null,
  onCompareTemplate,
  onCompareRuns,
  ...shown
}: ShownSchema & {
  onSchema?: () => void
  /** Explicit differing producing revision ID when mixed results contain an equivalent first producer (R7-7). */
  diffRevisionId?: string | null
  schemaDiff?: SchemaRevisionDiff | null
  onCompareTemplate?: (
    fromRevisionId: string,
    toRevisionId: string,
    schemaFamilies?: { fromSchemaId?: string; toSchemaId?: string },
  ) => void
  onCompareRuns?: () => void
}) {
  const { state, current, controlled, readOnly } = shown
  const { ids, producing, mismatch, equivalentRevision, active, pending, continuing, sameScope, quiet } = resultSchemaFacts(shown)
  if (ids.length === 0 || quiet) return null
  const label = (revision: ResultSchemaRevision) =>
    `${current?.extractionSchemaId && current.extractionSchemaId !== revision.extractionSchemaId ? `${revision.name} · ` : ''}${resultSchemaLabel(revision)}`

  const firstDiffId =
    (diffRevisionId && ids.includes(diffRevisionId) ? diffRevisionId : null) ??
    (current ? ids.find((id) => id !== current.schemaRevisionId) ?? null : null)
  const firstDiffRevision = firstDiffId
    ? producing.find((revision) => revision?.schemaRevisionId === firstDiffId) ?? null
    : null
  // R8-2: Allow template comparison across schema families whenever both family IDs are known
  // (or when the caller omits current.extractionSchemaId), forwarding both families to Document Compare.
  const canCompareTemplate = Boolean(
    mismatch &&
    onCompareTemplate &&
    current &&
    firstDiffId &&
    firstDiffRevision &&
    (!current.extractionSchemaId || Boolean(firstDiffRevision.extractionSchemaId)),
  )

  const shownChanges = schemaDiff && !schemaDiff.sameDefinition ? schemaDiff.changes.slice(0, MAX_INLINE_DELTA_CHIPS) : []
  const hiddenChangesCount = schemaDiff && !schemaDiff.sameDefinition ? Math.max(0, schemaDiff.changes.length - shownChanges.length) : 0

  return (
    <div
      className={`shrink-0 space-y-1 border-b border-line px-3 py-3 text-compact leading-relaxed text-ink-muted [overflow-wrap:anywhere] ${
        mismatch ? 'shadow-[inset_2px_0_0_var(--color-stale)]' : ''
      }`}
      aria-label="Results template"
    >
      <p className={`m-0 ${mismatch ? 'text-ink' : ''}`}>
        {producing.some((revision) => !revision)
          ? 'The producing template revision could not be read.'
          : producing.length > 1
            ? `These results contain values from multiple template revisions: ${producing.map((revision) => label(revision!)).join(', ')}.`
            : equivalentRevision && current
              ? `Made with ${label(producing[0]!)} (matches current revision ${current.revisionNumber}).`
              : `${mismatch ? 'These results use' : 'Made with'} ${label(producing[0]!)}.`}
      </p>
      {mismatch && current && (
        <p className="m-0">
          The current template is revision {current.revisionNumber}
          {current.recordScope ? ` (${recordScopeLabel(current.recordScope)})` : ''}.
        </p>
      )}
      {mismatch && schemaDiff && !schemaDiff.sameDefinition && (
        <div className="space-y-1 pt-1">
          <p className="m-0">
            Since revision {firstDiffRevision?.revisionNumber ?? producing[0]?.revisionNumber ?? 'earlier'}: {schemaDiff.summary}.
          </p>
          {shownChanges.length > 0 && (
            <ul role="list" aria-label="Changed template fields" className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0 font-mono text-overline">
              {shownChanges.map((change) => (
                <li
                  key={change.id}
                  className="inline-flex min-w-0 items-baseline gap-1"
                  title={change.details.length ? change.details.join(', ') : change.kind}
                >
                  <span aria-hidden="true" className={deltaMarkerTone(change)}>
                    {deltaChipPrefix(change)}
                  </span>
                  <span className="sr-only">{deltaKindWord(change)}</span>
                  <span className={`min-w-0 ${change.kind === 'removed' ? 'text-ink-faint line-through' : ''}`}>
                    {deltaChipLabel(change)}
                  </span>
                </li>
              ))}
              {hiddenChangesCount > 0 && (
                <li className="font-sans text-ink-faint">+{hiddenChangesCount} more</li>
              )}
            </ul>
          )}
        </div>
      )}
      {pending && <p className="m-0">Pending inputs use {resultSchemaLabel(pending)}.</p>}
      {controlled && !readOnly && state.pendingSelection && (
        <p className="m-0">Apply or discard the pending inputs before resuming.</p>
      )}
      {continuing && active && current && (
        <p className="m-0">
          {state.status === 'FAILED' ? 'Retry' : 'Resume'} continues this extraction with {resultSchemaLabel(active)}.{' '}
          {!current.recordScope
            ? `${CHOOSE_RECORD_SCOPE} in Template before starting a new extraction.`
            : sameScope
              ? 'Use Change inputs to adopt a revised template, or stop this extraction and run again.'
              : 'To use the current template, stop this extraction, then Run extraction. Its saved values and decisions stay.'}
        </p>
      )}
      {(mismatch || equivalentRevision) && (canCompareTemplate || onCompareRuns || (mismatch && onSchema)) && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 pt-1">
          {canCompareTemplate && firstDiffId && firstDiffRevision && current && onCompareTemplate && (
            <button
              type="button"
              className={NOTICE_PRIMARY_ACTION}
              onClick={() =>
                onCompareTemplate(firstDiffId, current.schemaRevisionId, {
                  ...(firstDiffRevision.extractionSchemaId ? { fromSchemaId: firstDiffRevision.extractionSchemaId } : {}),
                  ...(current.extractionSchemaId ? { toSchemaId: current.extractionSchemaId } : {}),
                })
              }
            >
              Compare template changes
            </button>
          )}
          {onCompareRuns && (
            <button type="button" className={NOTICE_ACTION} onClick={onCompareRuns}>
              Compare runs
            </button>
          )}
          {mismatch && onSchema && (
            <button type="button" className={NOTICE_ACTION} onClick={onSchema}>
              Open Template
            </button>
          )}
        </div>
      )}
    </div>
  )
}
