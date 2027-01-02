import { useEffect, useId, useMemo, useState, type ComponentPropsWithRef, type ReactNode } from 'react'
import type { SchemaNode } from 'extraction/schema'
import type { SchemaRevisionDiff, SchemaRevisionFieldChange } from '../shared/schemaChanges'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import { RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'
import { SchemaTree } from './FieldRow'
import { fieldTypeWords } from './fieldTypeWords'
import { Button, ModalDialog, Spinner } from './ui'
import { DockToRailGlyph, ExpandGlyph } from './ui/icons'
import { computeTextDiffSegments, type TextDiffSegment } from './extractionResultDiff'
import { useSchemaRevisionDiff, type InlineCurrentSchema } from './useSchemaRevisionDiff'

/** Earlier reading with removed spans softly highlighted in rose crimson. */
export function DiffRemovedText({
  segments,
  fallback,
  strike = true,
}: {
  segments: readonly TextDiffSegment[] | null
  fallback: string
  strike?: boolean
}) {
  if (!segments || segments.length === 0) {
    return strike ? (
      <del className="text-danger decoration-danger/60 line-through">{fallback}</del>
    ) : (
      <>{fallback}</>
    )
  }
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'same') {
          return (
            <span key={idx} className="text-ink-muted">
              {seg.text}
            </span>
          )
        }
        if (seg.kind === 'removed') {
          return (
            <del
              key={idx}
              className="rounded-[3px] bg-danger-soft px-0.5 text-danger decoration-danger/60 line-through"
            >
              {seg.text}
            </del>
          )
        }
        return null
      })}
    </>
  )
}

/** Later reading with inserted spans softly highlighted in sage green. */
export function DiffInsertedText({
  segments,
  fallback,
}: {
  segments: readonly TextDiffSegment[] | null
  fallback: string
}) {
  if (!segments || segments.length === 0) {
    return <>{fallback}</>
  }
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'same') {
          return (
            <span key={idx} className="text-ink">
              {seg.text}
            </span>
          )
        }
        if (seg.kind === 'added') {
          return (
            <ins
              key={idx}
              className="rounded-[3px] bg-green-soft px-0.5 font-medium text-green no-underline"
            >
              {seg.text}
            </ins>
          )
        }
        return null
      })}
    </>
  )
}

export type RevisionDiffFilter = 'changed' | 'all'

/** Choice pills in FREE's quiet tab rhythm: active holds soft terracotta with a hairline edge; both weights match
 *  so toggling moves no neighbour. */
export function QuietChoice<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: T
  onChange: (value: T) => void
  options: ReadonlyArray<{ value: T; label: string; count?: number }>
}) {
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-wrap items-center gap-1.5 text-compact">
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={`min-h-6 cursor-pointer rounded-control px-2.5 py-1 font-medium outline-none transition-colors ${
              active
                ? 'bg-accent-soft text-accent ring-1 ring-inset ring-accent/25'
                : 'text-ink-muted hover:bg-surface-muted hover:text-ink'
            }`}
          >
            {option.label}
            {option.count !== undefined && (
              <>
                {' '}
                <span className={active ? 'text-accent/75' : 'text-ink-faint'}>({option.count})</span>
              </>
            )}
          </button>
        )
      })}
    </div>
  )
}

/** A text action in running prose: neutral underlined by default, or FREE resting terracotta (`tone="accent"`) for
 *  comparison/navigation links. */
export function QuietAction({
  className = '',
  tone = 'neutral',
  type,
  ...props
}: ComponentPropsWithRef<'button'> & { tone?: 'neutral' | 'accent' }) {
  const toneClass =
    tone === 'accent'
      ? 'font-medium text-accent hover:underline'
      : 'text-ink-muted underline decoration-line-strong decoration-1 underline-offset-4 hover:text-ink'
  return (
    <button
      type={type ?? 'button'}
      className={`cursor-pointer rounded-sm outline-none transition-colors ${toneClass} ${className}`}
      {...props}
    />
  )
}

/** A state said in two calm lines, with no box around it. */
export function QuietNote({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="py-6 [overflow-wrap:anywhere]">
      <p className="m-0 text-content font-medium text-ink">{title}</p>
      {children && <p className="mt-1 mb-0 text-compact leading-relaxed text-ink-muted">{children}</p>}
    </div>
  )
}

const QUIET_SELECT =
  'w-full min-w-0 cursor-pointer truncate rounded-control border border-line bg-surface px-2.5 py-1 text-compact text-ink outline-none transition-colors hover:border-line-strong focus-visible:border-accent'

/** The two sides of a comparison as two labelled lines: native selects in FREE hairline frames. */
export function EarlierLaterPicker({
  earlierLabel = 'Earlier',
  laterLabel = 'Later',
  earlier,
  later,
  options,
  onEarlier,
  onLater,
  onSwap,
  swapLabel,
  swapDisabled = false,
}: {
  earlierLabel?: string
  laterLabel?: string
  earlier: string
  later: string
  options: ReadonlyArray<{ value: string; label: string }>
  onEarlier: (value: string) => void
  onLater: (value: string) => void
  onSwap: () => void
  /** The swap's full name ("Swap earlier and later runs"); it shows as "Swap". */
  swapLabel: string
  swapDisabled?: boolean
}) {
  const earlierId = useId()
  const laterId = useId()
  const hasEmptyOption = options.some((option) => option.value === '')
  return (
    <div className="grid max-w-2xl grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-compact">
      <label htmlFor={earlierId} className="col-start-1 row-start-1 text-ink-faint">
        {earlierLabel}
      </label>
      <select
        id={earlierId}
        className={`col-start-2 row-start-1 ${QUIET_SELECT}`}
        value={earlier}
        onChange={(event) => onEarlier(event.target.value)}
      >
        {earlier === '' && !hasEmptyOption && (
          <option value="" disabled>
            Select an earlier run…
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <label htmlFor={laterId} className="col-start-1 row-start-2 text-ink-faint">
        {laterLabel}
      </label>
      <select
        id={laterId}
        className={`col-start-2 row-start-2 ${QUIET_SELECT}`}
        value={later}
        onChange={(event) => onLater(event.target.value)}
      >
        {later === '' && !hasEmptyOption && (
          <option value="" disabled>
            Select a later run…
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={swapLabel}
        disabled={swapDisabled}
        onClick={onSwap}
        className="col-start-3 row-span-2 row-start-1 min-h-6 cursor-pointer self-center rounded-control px-2 py-1 text-compact font-medium text-ink-muted outline-none transition-colors hover:bg-surface-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-muted"
      >
        Swap
      </button>
    </div>
  )
}

function filterDiffNodes(
  nodes: readonly SchemaNode[],
  changesById: SchemaRevisionDiff['changesById'],
): SchemaNode[] {
  const out: SchemaNode[] = []
  for (const node of nodes) {
    const selfChanged = changesById.has(node.id)
    const filteredChildren = node.children ? filterDiffNodes(node.children, changesById) : undefined
    if (selfChanged || (filteredChildren && filteredChildren.length > 0)) {
      out.push(
        node.children !== undefined
          ? { ...node, children: selfChanged ? node.children : filteredChildren! }
          : node,
      )
    }
  }
  return out
}

const scopeText = (scope: 'document' | 'records' | null) =>
  scope ? RECORD_SCOPE_WORDS[scope].long : 'Scope not chosen'

/** A field's type, or how it changed. */
function fieldTypeText(node: SchemaNode, change: SchemaRevisionFieldChange | undefined): string {
  if (change?.kind === 'modified' && change.before && change.after) {
    const before = fieldTypeWords(change.before)
    const after = fieldTypeWords(change.after)
    return before === after ? after : `${before} → ${after}`
  }
  return fieldTypeWords(change?.after ?? change?.before ?? node)
}

/** What happened to a field, in words: the signal that needs neither colour nor a strikethrough. */
function fieldChangeNotes(change: SchemaRevisionFieldChange): string[] {
  if (change.kind === 'added') return ['new field']
  if (change.kind === 'removed') return ['removed']
  const { before, after, details } = change
  const notes: string[] = []
  if (details.includes('renamed')) notes.push('renamed')
  if (details.includes('retyped') && before && after && fieldTypeWords(before) === fieldTypeWords(after)) {
    notes.push('type changed')
  }
  if (details.includes('note')) {
    notes.push(!before?.description ? 'note added' : !after?.description ? 'note removed' : 'note edited')
  }
  if (details.includes('descriptionSource')) {
    notes.push(`description source ${before?.descriptionSource ?? 'none'} → ${after?.descriptionSource ?? 'none'}`)
  }
  if (details.includes('valueSource')) {
    const fmtSource = (v: SchemaNode['valueSource']) =>
      v === 'source-filename' ? 'source filename' : v === 'document' ? 'document' : 'record'
    notes.push(`value source ${fmtSource(before?.valueSource)} → ${fmtSource(after?.valueSource)}`)
  }
  if (details.includes('allowedValues')) notes.push('allowed values edited')
  if (details.includes('recordIdentity')) notes.push(after?.recordIdentity ? 'Record ID added' : 'Record ID removed')
  if (details.includes('uniqueItems')) notes.push(after?.uniqueItems ? 'Unique Article items' : 'Keep repeated Article items')
  if (details.includes('evidencePolicy')) {
    notes.push(`evidence policy ${before?.evidencePolicy ?? 'default'} → ${after?.evidencePolicy ?? 'default'}`)
  }
  if (details.includes('calculation')) {
    notes.push(`calculation ${before?.calculation ?? 'none'} → ${after?.calculation ?? 'none'}`)
  }
  if (details.includes('reparented')) notes.push('moved to another group')
  if (details.includes('moved')) notes.push('moved')
  return notes
}

/** One field of a compared template, read rather than edited: the earlier name struck beside the later one, the change
 *  said in words after it, and its notes below. No tinted row and no pills. */
function TemplateFieldEntry({
  node,
  change,
  impliedRemoved,
}: {
  node: SchemaNode
  change: SchemaRevisionFieldChange | undefined
  impliedRemoved: boolean
}) {
  const removed = change?.kind === 'removed' || impliedRemoved
  const renamedFrom =
    change?.kind === 'modified' && change.before && change.after && change.before.name !== change.after.name
      ? change.before.name
      : null
  const name = change?.after?.name ?? node.name
  const marker = change?.kind === 'added' ? '+' : removed ? '−' : change ? '~' : ''
  const markerTone = change?.kind === 'added' ? 'text-green' : removed ? 'text-danger' : 'text-stale-ink'
  const rowTone =
    change?.kind === 'added'
      ? 'bg-green-soft/30 -mx-1.5 rounded px-1.5'
      : removed
        ? 'bg-danger-soft/25 -mx-1.5 rounded px-1.5'
        : ''
  const notes = change ? fieldChangeNotes(change) : impliedRemoved ? ['removed with its group'] : []
  const noteBefore = change?.before?.description ?? ''
  const noteAfter = change?.after?.description ?? ''
  const noteSegments =
    change && noteBefore && noteAfter && noteBefore !== noteAfter
      ? computeTextDiffSegments(noteBefore, noteAfter)
      : null
  const removedValues = change?.removedAllowedValues ?? []
  const addedValues = change?.addedAllowedValues ?? []

  return (
    <div role="listitem" className={`py-2 [overflow-wrap:anywhere] ${rowTone}`}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span aria-hidden="true" className={`w-3 shrink-0 text-center font-mono text-compact font-medium ${markerTone}`}>
          {marker}
        </span>
        {renamedFrom !== null && (
          <>
            <del className="min-w-0 rounded-[3px] bg-danger-soft px-1 font-mono text-secondary text-danger decoration-danger/60">
              {renamedFrom}
            </del>
            <span aria-hidden="true" className="shrink-0 text-compact text-ink-faint">→</span>
          </>
        )}
        {removed ? (
          <del className="min-w-0 font-mono text-content text-danger decoration-danger/60">{name}</del>
        ) : (
          <span
            className={`min-w-0 font-mono text-content ${
              renamedFrom !== null
                ? 'rounded-[3px] bg-green-soft px-1 font-medium text-green'
                : change?.kind === 'added'
                  ? 'font-medium text-green'
                  : change
                    ? 'font-medium text-ink'
                    : 'text-ink-muted'
            }`}
          >
            {name}
          </span>
        )}
        <span className="min-w-0 text-compact text-ink-faint">
          {[fieldTypeText(node, change), ...notes].join(' · ')}
        </span>
      </div>
      {change && noteBefore !== noteAfter && (
        <div className="mt-1 space-y-0.5 pl-5 text-compact leading-relaxed whitespace-pre-line">
          {noteBefore && (
            <p className="m-0 rounded bg-danger-soft/30 px-1.5 py-0.5 text-ink-muted">
              <span className="sr-only">Earlier note: </span>
              <DiffRemovedText segments={noteSegments} fallback={noteBefore} />
            </p>
          )}
          {noteAfter && (
            <p className="m-0 rounded bg-green-soft/35 px-1.5 py-0.5 text-ink">
              {noteBefore && <span className="sr-only">Later note: </span>}
              <DiffInsertedText segments={noteSegments} fallback={noteAfter} />
            </p>
          )}
        </div>
      )}
      {(removedValues.length > 0 || addedValues.length > 0) && (
        <p className="mt-1 mb-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-1 pl-5 text-compact text-ink-muted">
          <span className="text-ink-faint">Allowed values</span>
          {removedValues.map((value) => (
            <del
              key={`removed-${value}`}
              className="rounded-[3px] bg-danger-soft px-1 text-danger decoration-danger/60"
            >
              <span className="sr-only">removed </span>
              {value}
            </del>
          ))}
          {addedValues.map((value) => (
            <ins
              key={`added-${value}`}
              className="rounded-[3px] bg-green-soft px-1 font-medium text-green no-underline"
            >
              <span aria-hidden="true">+ </span>
              <span className="sr-only">added </span>
              {value}
            </ins>
          ))}
        </p>
      )}
    </div>
  )
}

export function SchemaRevisionDiffBody({
  diff,
  filter = 'changed',
  compact = false,
}: {
  diff: SchemaRevisionDiff
  filter?: RevisionDiffFilter
  compact?: boolean
}) {
  const visibleNodes = useMemo(
    () => (filter === 'changed' ? filterDiffNodes(diff.reviewNodes, diff.changesById) : diff.reviewNodes),
    [diff.reviewNodes, diff.changesById, filter],
  )
  const recordDescSegments = useMemo(
    () =>
      diff.recordDescriptionChange?.before && diff.recordDescriptionChange?.after
        ? computeTextDiffSegments(diff.recordDescriptionChange.before, diff.recordDescriptionChange.after)
        : null,
    [diff.recordDescriptionChange],
  )

  if (diff.sameDefinition) {
    return (
      <QuietNote title="No template differences">
        These two revisions define the same record description, scope, and fields.
      </QuietNote>
    )
  }

  return (
    <div className={compact ? 'space-y-3' : 'space-y-5'}>
      {diff.scopeChange && (
        <div className="text-compact [overflow-wrap:anywhere]">
          <p className="m-0 text-ink-faint">Record scope</p>
          <p className="mt-0.5 mb-0 flex flex-wrap items-baseline gap-1.5">
            <span className="sr-only">Earlier: </span>
            <del className="rounded-[3px] bg-danger-soft px-1 text-danger decoration-danger/60">
              {scopeText(diff.scopeChange.before)}
            </del>
            <span className="text-ink-faint" aria-hidden="true">→</span>
            <span className="sr-only">Later: </span>
            <ins className="rounded-[3px] bg-green-soft px-1 font-medium text-green no-underline">
              {scopeText(diff.scopeChange.after)}
            </ins>
          </p>
        </div>
      )}

      {diff.recordDescriptionChange && (
        <div className="text-secondary leading-relaxed [overflow-wrap:anywhere]">
          <p className="m-0 text-compact text-ink-faint">What one record is</p>
          <p className="mt-0.5 mb-0 rounded bg-danger-soft/30 px-1.5 py-0.5 text-ink-muted">
            <span className="sr-only">Earlier: </span>
            <DiffRemovedText segments={recordDescSegments} fallback={diff.recordDescriptionChange.before} />
          </p>
          <p className="mt-0.5 mb-0 rounded bg-green-soft/35 px-1.5 py-0.5 text-ink">
            <span className="sr-only">Later: </span>
            <DiffInsertedText segments={recordDescSegments} fallback={diff.recordDescriptionChange.after} />
          </p>
        </div>
      )}

      {visibleNodes.length > 0 ? (
        <SchemaTree
          listLabel="Template field differences"
          listClassName="divide-y divide-line/50"
          nodes={visibleNodes}
          expanded={() => true}
          removed={(node) => diff.changesById.get(node.id)?.kind === 'removed'}
          renderRow={(node, _parentId, _index, ancestorRemoved) => (
            <TemplateFieldEntry
              node={node}
              change={diff.changesById.get(node.id)}
              impliedRemoved={ancestorRemoved}
            />
          )}
        />
      ) : (
        <p className="m-0 text-compact text-ink-muted">No field-level changes in this pair.</p>
      )}
    </div>
  )
}

export type SchemaRevisionDiffViewProps = {
  projectContextId: string | null | undefined
  extractionSchemaId: string | null | undefined
  revisions: readonly SchemaRevisionSummary[]
  initialFromRevisionId?: string | null
  initialToRevisionId?: string | null
  currentRevision?: InlineCurrentSchema | null
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision> | null
  loadRevision?: (schemaRevisionId: string, signal?: AbortSignal) => Promise<SchemaRevision>
  layout?: 'rail' | 'wide'
  onLayoutChange?: (layout: 'rail' | 'wide') => void
  onRevisionsChange?: (fromRevisionId: string, toRevisionId: string) => void
  onClose?: () => void
  embedded?: boolean
}

export default function SchemaRevisionDiffView({
  projectContextId,
  extractionSchemaId,
  revisions,
  initialFromRevisionId,
  initialToRevisionId,
  currentRevision,
  preloadedRevisions,
  loadRevision,
  layout = 'rail',
  onLayoutChange,
  onRevisionsChange,
  onClose,
  embedded = false,
}: SchemaRevisionDiffViewProps) {
  const headingId = useId()
  const sorted = useMemo(
    () => [...revisions].sort((a, b) => b.revisionNumber - a.revisionNumber),
    [revisions],
  )
  const defaultTo = initialToRevisionId ?? currentRevision?.schemaRevisionId ?? sorted[0]?.schemaRevisionId ?? ''
  const defaultFrom =
    initialFromRevisionId ??
    sorted.find((r) => r.schemaRevisionId !== defaultTo)?.schemaRevisionId ??
    defaultTo

  const [fromId, setFromId] = useState<string>(defaultFrom)
  const [toId, setToId] = useState<string>(defaultTo)
  const [seenInitialPair, setSeenInitialPair] = useState<string>(
    `${initialFromRevisionId ?? ''}|${initialToRevisionId ?? ''}`,
  )
  const incomingInitialPair = `${initialFromRevisionId ?? ''}|${initialToRevisionId ?? ''}`
  if (incomingInitialPair !== '|' && incomingInitialPair !== seenInitialPair) {
    setSeenInitialPair(incomingInitialPair)
    setFromId(defaultFrom)
    setToId(defaultTo)
  }
  const [filter, setFilter] = useState<RevisionDiffFilter>('changed')

  const canResolveExternal = Boolean(loadRevision || preloadedRevisions)
  const effectiveFrom =
    sorted.some((r) => r.schemaRevisionId === fromId) || (fromId && canResolveExternal)
      ? fromId
      : defaultFrom
  const effectiveTo =
    sorted.some((r) => r.schemaRevisionId === toId) || (toId && canResolveExternal)
      ? toId
      : defaultTo

  useEffect(() => {
    if (effectiveFrom && effectiveTo) {
      onRevisionsChange?.(effectiveFrom, effectiveTo)
    }
  }, [effectiveFrom, effectiveTo, onRevisionsChange])

  const { loading, error, diff, fromRevision, toRevision } = useSchemaRevisionDiff({
    projectContextId,
    extractionSchemaId,
    fromRevisionId: effectiveFrom,
    toRevisionId: effectiveTo,
    currentRevision,
    preloadedRevisions,
    loadRevision,
  })

  const swap = () => {
    setFromId(effectiveTo)
    setToId(effectiveFrom)
  }

  const revisionOptions = sorted.map((rev) => ({
    value: rev.schemaRevisionId,
    label: `Revision ${rev.revisionNumber}${
      rev.schemaRevisionId === currentRevision?.schemaRevisionId ? ' · Current' : ''
    } · ${new Date(rev.createdAt).toLocaleDateString()}`,
  }))
  for (const extraId of [effectiveFrom, effectiveTo]) {
    if (extraId && !revisionOptions.some((opt) => opt.value === extraId)) {
      // R22-6: Fall back to the loaded `fromRevision` / `toRevision` returned by `useSchemaRevisionDiff`
      // when `preloadedRevisions` lacks an older or cross-template revision opened via a direct URL.
      const pre =
        preloadedRevisions?.get(extraId) ??
        (fromRevision?.schemaRevisionId === extraId ? fromRevision : undefined) ??
        (toRevision?.schemaRevisionId === extraId ? toRevision : undefined)
      // R21-4: Only append `(other template)` when the loaded revision's `extractionSchemaId`
      // is confirmed to differ from the current template; older revisions of the same template
      // outside the newest-30 summary window keep a neutral label.
      const isOtherTemplate = Boolean(
        pre?.extractionSchemaId &&
          extractionSchemaId &&
          pre.extractionSchemaId !== extractionSchemaId,
      )
      revisionOptions.push({
        value: extraId,
        label: pre
          ? `Revision ${pre.revisionNumber}${
              isOtherTemplate
                ? ' (other template)'
                : pre.createdAt
                  ? ` · ${new Date(pre.createdAt).toLocaleDateString()}`
                  : ''
            }`
          : `Revision ${extraId.slice(0, 8)}`,
      })
    }
  }

  const content = (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {!embedded && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-5 py-2">
          <div className="min-w-0">
            {layout === 'wide' ? (
              <h1 id={headingId} className="m-0 text-content font-semibold text-ink">
                Template history
              </h1>
            ) : (
              <h3 id={headingId} className="m-0 text-content font-semibold text-ink">
                Template history
              </h3>
            )}
          </div>
          <div className="-mr-3 flex shrink-0 items-center">
            {onLayoutChange && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onLayoutChange(layout === 'wide' ? 'rail' : 'wide')}
              >
                {layout === 'wide' ? <DockToRailGlyph /> : <ExpandGlyph />}
                {layout === 'wide' ? 'Dock to rail' : 'Expand'}
              </Button>
            )}
            {onClose && (
              <Button size="sm" variant="ghost" onClick={onClose}>
                Close
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className={layout === 'wide' ? 'mx-auto max-w-3xl px-8 py-7' : 'px-5 py-5'}>
          {revisionOptions.length > 0 && (
            <EarlierLaterPicker
              earlier={effectiveFrom}
              later={effectiveTo}
              options={revisionOptions}
              onEarlier={setFromId}
              onLater={setToId}
              onSwap={swap}
              swapLabel="Swap earlier and later revisions"
            />
          )}

          {diff && (
            <div className="mt-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <p className="m-0 min-w-0 text-secondary leading-relaxed text-ink-muted first-letter:uppercase [overflow-wrap:anywhere]">
                {diff.sameDefinition ? 'Identical template definition' : diff.summary}
              </p>
              <QuietChoice
                label="Template diff filter"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'changed', label: 'Changed', count: diff.counts.total },
                  { value: 'all', label: 'All fields' },
                ]}
              />
            </div>
          )}

          <div className="mt-5">
            {loading && (
              <div className="py-8">
                <Spinner label="Loading template revisions…" />
              </div>
            )}
            {error && (
              <p role="alert" className="m-0 text-compact text-danger [overflow-wrap:anywhere]">
                {error}
              </p>
            )}
            {!loading && !error && diff && <SchemaRevisionDiffBody diff={diff} filter={filter} />}
          </div>
        </div>
      </div>
    </div>
  )

  if (layout === 'wide' && !embedded) {
    return (
      <ModalDialog
        labelledBy={headingId}
        onDismiss={() => (onLayoutChange ? onLayoutChange('rail') : onClose?.())}
        className="m-auto flex h-[min(85vh,780px)] w-[min(92vw,960px)] flex-col overflow-hidden overscroll-contain rounded-card border border-line bg-surface text-ink shadow-float backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-ink/35"
      >
        {content}
      </ModalDialog>
    )
  }

  return content
}
