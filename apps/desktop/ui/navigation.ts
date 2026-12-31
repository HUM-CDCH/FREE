import type { DocumentCompareRoute, NavigableRoute, ProjectResource } from '../../studio/src/projectNavigation'
import type { InspectorView } from './Inspector.tsx'
import type { DesktopJobSummary } from './session.ts'

export const MAX_ROUTE_HISTORY = 100

export type DesktopRouteEntry = {
  route: NavigableRoute
  /** Optional Inspector rail panel preference when visiting a document route. */
  panel?: InspectorView
}

export type RouteHistoryState = {
  entries: readonly DesktopRouteEntry[]
  index: number
}

export function createRouteHistory(
  initial: DesktopRouteEntry = { route: { kind: 'root' } },
): RouteHistoryState {
  return { entries: [initial], index: 0 }
}

export function sameNavigableRoute(a: NavigableRoute, b: NavigableRoute): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'root' && b.kind === 'root') return true
  if (a.kind === 'project' && b.kind === 'project') {
    if (a.projectContextId !== b.projectContextId || a.tab !== b.tab) return false
    if (a.tab !== 'extractions' || b.tab !== 'extractions') return true
    return (
      (a.batchExtractionId ?? null) === (b.batchExtractionId ?? null)
      && (a.view ?? null) === (b.view ?? null)
      && (a.pilotSchemaRevisionId ?? null) === (b.pilotSchemaRevisionId ?? null)
      && (a.compare?.baselineBatchId ?? null) === (b.compare?.baselineBatchId ?? null)
      && (a.compare?.targetBatchId ?? null) === (b.compare?.targetBatchId ?? null)
    )
  }
  if (a.kind === 'document' && b.kind === 'document') {
    return (
      a.projectContextId === b.projectContextId
      && a.sourceDocumentId === b.sourceDocumentId
      && (a.extractionId ?? null) === (b.extractionId ?? null)
      && Boolean(a.fromSchemaBuilder) === Boolean(b.fromSchemaBuilder)
      && (a.fromBatchExtractionId ?? null) === (b.fromBatchExtractionId ?? null)
      && (a.fromBatchCompare?.baselineBatchId ?? null) === (b.fromBatchCompare?.baselineBatchId ?? null)
      && (a.fromBatchCompare?.targetBatchId ?? null) === (b.fromBatchCompare?.targetBatchId ?? null)
      && JSON.stringify(a.compare ?? null) === JSON.stringify(b.compare ?? null)
      && JSON.stringify(a.reviewCut ?? null) === JSON.stringify(b.reviewCut ?? null)
    )
  }
  return false
}

/** An admission and a subsequent explicit Open results visit the same place. */
export function resolveInspectorView(panel: InspectorView | undefined, jobId: string): InspectorView {
  return panel ?? (jobId ? 'results' : 'chat')
}

function panelFor({ route, panel }: DesktopRouteEntry) {
  if (route.kind !== 'document') return panel
  return route.compare ? 'compare' : resolveInspectorView(panel, route.extractionId ?? '')
}

export function sameRouteEntry(a: DesktopRouteEntry, b: DesktopRouteEntry): boolean {
  return sameNavigableRoute(a.route, b.route) && panelFor(a) === panelFor(b)
}

/** The return link survives a History switch. Batch actions follow the
 * inspected Extraction, including legacy jobs with no separate batch ID.
 * Undefined means the selection is still loading. Null is an unpinned guide. */
export function guideBatchId(route: NavigableRoute, job: DesktopJobSummary | undefined): string | null | undefined {
  if (route.kind !== 'document' || (!route.extractionId && !route.fromBatchExtractionId)) return null
  if (route.extractionId && (job?.id !== route.extractionId || job.documentId !== route.sourceDocumentId)) return undefined
  if (!job) return route.fromBatchExtractionId ?? null
  return job.inputs.batchId ?? (job.inputs.mode === 'batch' || job.inputs.mode === 'sample' ? job.id : null)
}

/** A panel switch on the same PDF keeps the way back to its batch. */
export function retainDocumentOrigin(current: NavigableRoute, next: NavigableRoute): NavigableRoute {
  if (current.kind !== 'document' || next.kind !== 'document' ||
      current.projectContextId !== next.projectContextId || current.sourceDocumentId !== next.sourceDocumentId) return next
  return {
    ...(current.fromBatchExtractionId && { fromBatchExtractionId: current.fromBatchExtractionId }),
    ...(current.fromBatchCompare && { fromBatchCompare: current.fromBatchCompare }),
    ...(current.fromSchemaBuilder && { fromSchemaBuilder: true }),
    ...next,
  }
}

/** An asynchronous comparison load can finish after the document has changed. */
export function rememberComparison(state: RouteHistoryState, expected: DesktopRouteEntry, compare: DocumentCompareRoute) {
  if (currentRouteEntry(state) !== expected || expected.route.kind !== 'document' || panelFor(expected) !== 'compare') return state
  return pushRoute(state, { ...expected, route: { ...expected.route, compare } }, true)
}

export function currentRouteEntry(state: RouteHistoryState): DesktopRouteEntry {
  return state.entries[state.index] ?? { route: { kind: 'root' } }
}

export function canGoBack(state: RouteHistoryState): boolean {
  return state.index > 0
}

export function canGoForward(state: RouteHistoryState): boolean {
  return state.index < state.entries.length - 1
}

export function pushRoute(
  state: RouteHistoryState,
  entry: DesktopRouteEntry,
  replace = false,
): RouteHistoryState {
  const current = currentRouteEntry(state)
  if (replace) {
    if (sameRouteEntry(current, entry)) return state
    const entries = state.entries.slice()
    entries[state.index] = entry
    return { entries, index: state.index }
  }
  if (sameRouteEntry(current, entry)) return state
  const prefix = state.entries.slice(0, state.index + 1)
  prefix.push(entry)
  const trimmed = prefix.length > MAX_ROUTE_HISTORY
    ? prefix.slice(prefix.length - MAX_ROUTE_HISTORY)
    : prefix
  return { entries: trimmed, index: trimmed.length - 1 }
}

export function goBack(state: RouteHistoryState): RouteHistoryState {
  if (!canGoBack(state)) return state
  return { entries: state.entries, index: state.index - 1 }
}

export function goForward(state: RouteHistoryState): RouteHistoryState {
  if (!canGoForward(state)) return state
  return { entries: state.entries, index: state.index + 1 }
}

export function pruneDeletedProject(
  state: RouteHistoryState,
  liveProjectIds: ReadonlySet<string>,
): RouteHistoryState {
  const isLive = (entry: DesktopRouteEntry) =>
    entry.route.kind === 'root' || liveProjectIds.has(entry.route.projectContextId)
  if (state.entries.every(isLive)) return state
  const kept: DesktopRouteEntry[] = []
  let nextIndex = -1
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i]!
    if (isLive(entry)) {
      if (kept.length === 0 || !sameRouteEntry(kept[kept.length - 1]!, entry)) {
        kept.push(entry)
      }
      if (i <= state.index) nextIndex = kept.length - 1
    }
  }
  if (kept.length === 0) return createRouteHistory()
  const currentWasRemoved = !isLive(currentRouteEntry(state))
  if (currentWasRemoved) {
    const rootEntry: DesktopRouteEntry = { route: { kind: 'root' } }
    if (!sameRouteEntry(kept[kept.length - 1]!, rootEntry)) {
      kept.push(rootEntry)
    }
    return { entries: kept, index: kept.length - 1 }
  }
  return { entries: kept, index: Math.max(0, Math.min(nextIndex, kept.length - 1)) }
}

export function pruneDeletedDocument(
  state: RouteHistoryState,
  projectContextId: string,
  deletedDocumentId: string,
): RouteHistoryState {
  const matchesDeleted = (entry: DesktopRouteEntry) =>
    entry.route.kind === 'document'
    && entry.route.projectContextId === projectContextId
    && entry.route.sourceDocumentId === deletedDocumentId
  if (!state.entries.some(matchesDeleted)) return state
  const fallback: DesktopRouteEntry = {
    route: { kind: 'project', projectContextId, tab: 'sources' },
  }
  const currentWasDeleted = matchesDeleted(currentRouteEntry(state))
  const kept: DesktopRouteEntry[] = []
  let nextIndex = -1
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i]!
    if (!matchesDeleted(entry)) {
      if (kept.length === 0 || !sameRouteEntry(kept[kept.length - 1]!, entry)) {
        kept.push(entry)
      }
      if (i <= state.index) nextIndex = kept.length - 1
    }
  }
  if (currentWasDeleted) {
    const prefix = nextIndex >= 0 ? kept.slice(0, nextIndex + 1) : []
    if (prefix.length === 0 || !sameRouteEntry(prefix[prefix.length - 1]!, fallback)) {
      prefix.push(fallback)
    }
    return { entries: prefix, index: prefix.length - 1 }
  }
  if (kept.length === 0) return createRouteHistory(fallback)
  return { entries: kept, index: Math.max(0, Math.min(nextIndex, kept.length - 1)) }
}

export function routeProjectId(route: NavigableRoute): string {
  return route.kind === 'root' ? '' : route.projectContextId
}

export function routeDocumentId(route: NavigableRoute): string {
  return route.kind === 'document' ? route.sourceDocumentId : ''
}

export function routeExtractionId(route: NavigableRoute): string {
  return route.kind === 'document' ? (route.extractionId ?? '') : ''
}

export function routeProjectResource(route: NavigableRoute): ProjectResource {
  if (route.kind !== 'project') return { tab: 'sources' }
  if (route.tab === 'extractions') {
    return {
      tab: 'extractions',
      ...(route.batchExtractionId ? { batchExtractionId: route.batchExtractionId } : {}),
      ...(route.view ? { view: route.view } : {}),
      ...(route.compare ? { compare: route.compare } : {}),
      ...(route.pilotSchemaRevisionId ? { pilotSchemaRevisionId: route.pilotSchemaRevisionId } : {}),
    }
  }
  return { tab: route.tab }
}

export function isLeavingDocumentRoute(
  current: NavigableRoute,
  next: NavigableRoute,
): boolean {
  if (current.kind !== 'document') return false
  if (next.kind !== 'document') return true
  if (
    next.projectContextId !== current.projectContextId
    || next.sourceDocumentId !== current.sourceDocumentId
  ) {
    return true
  }
  return (next.extractionId ?? '') !== (current.extractionId ?? '') ||
    next.reviewCut?.snapshotVersion !== current.reviewCut?.snapshotVersion ||
    next.reviewCut?.feedbackVersion !== current.reviewCut?.feedbackVersion
}
