import { assign, fromPromise, setup } from 'xstate'
import { savedReviewCut, type SavedReviewCut } from './durableReviewLinks'
import type { z } from 'zod'
import {
  canonicalUuidSchema,
  type projectContextErrorSchema,
} from '../shared/projectContext.contract'
import {
  type DocumentSnapshot,
  getDocumentReopenSnapshot,
  toProjectContextFailure,
} from './projectContexts/transport'
import { browserStudioPath } from './studioUrl.js'

export type BatchCompareRoute = {
  baselineBatchId: string
  targetBatchId: string
}

/**
 * The Project Context page's routed view: which resource tab is open, and —
 * because only Extractions has one — the opened Batch Extraction.
 */
export type ProjectResource =
  | { tab: 'sources' }
  | { tab: 'schemas' }
  | {
      tab: 'extractions'
      batchExtractionId?: string
      /** The opened Batch Extraction's review grid (`/review`) rather than its documents. */
      view?: 'grid'
      /** Comparing two Batch Extractions side by side (`/extractions/compare`). */
      compare?: BatchCompareRoute
      /** Set right after approving a Schema Revision from the document
       *  workspace, so the Extractions tab opens straight into "Pilot
       *  Extraction" — a small Source Document selection pre-picked, on this
       *  exact Revision — instead of the researcher having to find and
       *  re-pick it from the history screen. Pure navigation metadata —
       *  never affects which Batch Extractions are fetched. */
      pilotSchemaRevisionId?: string
    }

export type ProjectRoute = {
  kind: 'project'
  projectContextId: string
} & ProjectResource

export type DocumentCompareRoute =
  | {
      mode: 'runs'
      baselineExtractionId: string
      targetExtractionId?: string
      baselineCut?: SavedReviewCut
      targetCut?: SavedReviewCut
      basis?: 'model' | 'reviewed'
    }
  | {
      mode: 'template'
      fromRevisionId: string
      toRevisionId: string
      fromSchemaId?: string
      toSchemaId?: string
    }

export type Route =
  | { kind: 'root' }
  | ProjectRoute
  | {
      kind: 'document'
      projectContextId: string
      sourceDocumentId: string
      extractionId?: string
      /** The explicit result/decision cut to open the routed Extraction on (a
       *  finalized review or saved-correction link); absent opens its live cut. */
      reviewCut?: SavedReviewCut
      /** A value link's value (`?value=`), selected once when it arrives. `href`
       *  never writes it, so a navigation in Studio drops it and a reload keeps it. */
      value?: string
      /** The Batch Extraction whose members list opened this document, so the
       *  document view can offer a direct way back to it. Pure navigation
       *  metadata — never affects which document snapshot is fetched. */
      fromBatchExtractionId?: string
      /** The Batch Compare view that opened this document, so the document view
       *  can offer a direct way back to that comparison. Pure navigation
       *  metadata — never affects which document snapshot is fetched. */
      fromBatchCompare?: BatchCompareRoute
      /** Active Compare state serialized in document query params (`?compare=runs|template&...`). */
      compare?: DocumentCompareRoute
      /** Set when the Project Context page's "Build your schema from a
       *  document" picker opened this document, so the document view can
       *  offer a way back to the project's Schemas tab once a schema is
       *  saved. Pure navigation metadata — never affects which document
       *  snapshot is fetched. */
      fromSchemaBuilder?: boolean
    }
  | { kind: 'badReference'; resource?: 'batchCompare' }

export type NavigableRoute = Exclude<Route, { kind: 'badReference' }>
export type DocumentRoute = Extract<Route, { kind: 'document' }>
type Failure = z.output<typeof projectContextErrorSchema>
const sourceArtifactUnavailable: Failure = {
  code: 'source_artifact_unavailable',
  message: 'The retained Source Document artifact is unavailable.',
}

type Deps = {
  push(route: NavigableRoute): void
  replace(route: NavigableRoute): void
  acceptTraversal?(canLeave: () => boolean): boolean
}
type Context = {
  deps: Deps
  route: Route
  /** The open Source Document's durable snapshot; it outlives the next opening. */
  snapshot: DocumentSnapshot | null
  failure: Failure | null
}
type Event =
  | { type: 'NAVIGATE'; route: NavigableRoute; replace?: boolean; fromExtractionId?: string }
  | { type: 'ROUTE_CHANGED'; route: Route }
  | { type: 'RETRY' }
  | { type: 'SOURCE_REPROCESSED' }
  /** The open document's Source Representation may be stale (a run was refused as superseded): read it again. */
  | { type: 'REFRESH' }
  /** A review was finalized: read "Latest reviewed" again, and nothing else. */
  | { type: 'REFRESH_REVIEWED' }
  | { type: 'RESOURCE_FAILED' }
  | { type: 'DOCUMENT_CONTAINED' }
  | { type: 'DOCUMENT_NOT_CONTAINED' }

function parseCompareCut(
  params: URLSearchParams,
  prefix: 'baseline' | 'target',
): { cut: SavedReviewCut | undefined; valid: boolean } {
  const snapshotRaw = params.get(`${prefix}Snapshot`)
  const feedbackRaw = params.get(`${prefix}Feedback`)
  if (snapshotRaw === null && feedbackRaw === null) return { cut: undefined, valid: true }
  if (
    snapshotRaw === null ||
    feedbackRaw === null ||
    !/^\d+$/.test(snapshotRaw) ||
    !/^\d+$/.test(feedbackRaw)
  ) {
    return { cut: undefined, valid: false }
  }
  const snapshotVersion = Number(snapshotRaw)
  const feedbackVersion = Number(feedbackRaw)
  if (
    !Number.isSafeInteger(snapshotVersion) ||
    snapshotVersion <= 0 ||
    !Number.isSafeInteger(feedbackVersion)
  ) {
    return { cut: undefined, valid: false }
  }
  return { cut: { snapshotVersion, feedbackVersion }, valid: true }
}

function parseCompareRoute(
  params: URLSearchParams,
): { compare: DocumentCompareRoute | undefined; valid: boolean } {
  const mode = params.get('compare')
  if (mode === null) return { compare: undefined, valid: true }
  if (mode === 'runs') {
    const baseline = params.get('baseline')
    const target = params.get('target')
    const baselineCut = parseCompareCut(params, 'baseline')
    const targetCut = parseCompareCut(params, 'target')
    const basisRaw = params.get('basis')
    const validBasis = basisRaw === null || basisRaw === 'model' || basisRaw === 'reviewed'
    if (
      !baseline ||
      !canonicalUuidSchema.safeParse(baseline).success ||
      (target !== null && !canonicalUuidSchema.safeParse(target).success) ||
      !baselineCut.valid ||
      !targetCut.valid ||
      !validBasis
    ) {
      return { compare: undefined, valid: false }
    }
    return {
      compare: {
        mode: 'runs',
        baselineExtractionId: baseline,
        ...(target ? { targetExtractionId: target } : {}),
        ...(baselineCut.cut ? { baselineCut: baselineCut.cut } : {}),
        ...(targetCut.cut ? { targetCut: targetCut.cut } : {}),
        ...(basisRaw === 'model' || basisRaw === 'reviewed' ? { basis: basisRaw } : {}),
      },
      valid: true,
    }
  }
  if (mode === 'template') {
    const from = params.get('from')
    const to = params.get('to')
    const fromSchema = params.get('fromSchema')
    const toSchema = params.get('toSchema')
    if (
      !from ||
      !to ||
      !canonicalUuidSchema.safeParse(from).success ||
      !canonicalUuidSchema.safeParse(to).success ||
      (fromSchema !== null && !canonicalUuidSchema.safeParse(fromSchema).success) ||
      (toSchema !== null && !canonicalUuidSchema.safeParse(toSchema).success)
    ) {
      return { compare: undefined, valid: false }
    }
    return {
      compare: {
        mode: 'template',
        fromRevisionId: from,
        toRevisionId: to,
        ...(fromSchema ? { fromSchemaId: fromSchema } : {}),
        ...(toSchema ? { toSchemaId: toSchema } : {}),
      },
      valid: true,
    }
  }
  return { compare: undefined, valid: false }
}

function serializeCompareParams(compare: DocumentCompareRoute): Record<string, string> {
  if (compare.mode === 'template') {
    return {
      compare: 'template',
      from: compare.fromRevisionId,
      to: compare.toRevisionId,
      ...(compare.fromSchemaId ? { fromSchema: compare.fromSchemaId } : {}),
      ...(compare.toSchemaId ? { toSchema: compare.toSchemaId } : {}),
    }
  }
  return {
    compare: 'runs',
    baseline: compare.baselineExtractionId,
    ...(compare.targetExtractionId ? { target: compare.targetExtractionId } : {}),
    ...(compare.baselineCut
      ? {
          baselineSnapshot: String(compare.baselineCut.snapshotVersion),
          baselineFeedback: String(compare.baselineCut.feedbackVersion),
        }
      : {}),
    ...(compare.targetCut
      ? {
          targetSnapshot: String(compare.targetCut.snapshotVersion),
          targetFeedback: String(compare.targetCut.feedbackVersion),
        }
      : {}),
    ...(compare.basis === 'reviewed' ? { basis: 'reviewed' } : {}),
  }
}

export function sameDocumentSnapshotRoute(current: Route, next: Route): boolean {
  return (
    current.kind === 'document' &&
    next.kind === 'document' &&
    current.projectContextId === next.projectContextId &&
    current.sourceDocumentId === next.sourceDocumentId &&
    current.extractionId === next.extractionId &&
    current.reviewCut?.snapshotVersion === next.reviewCut?.snapshotVersion &&
    current.reviewCut?.feedbackVersion === next.reviewCut?.feedbackVersion &&
    current.value === next.value &&
    current.fromBatchExtractionId === next.fromBatchExtractionId &&
    current.fromBatchCompare?.baselineBatchId === next.fromBatchCompare?.baselineBatchId &&
    current.fromBatchCompare?.targetBatchId === next.fromBatchCompare?.targetBatchId &&
    current.fromSchemaBuilder === next.fromSchemaBuilder
  )
}

export function parseRoute(pathname: string, search = ''): Route {
  const [pathOnly, inlineSearch = ''] = pathname.split('?', 2)
  const path =
    pathOnly.length > 1 && pathOnly.endsWith('/')
      ? pathOnly.slice(0, -1)
      : pathOnly
  if (path === '/projects') return { kind: 'root' }

  // Sources keeps the bare Project Context path; `/documents` is its alias, so
  // truncating a Source Document's URL lands on the list that contains it.
  const project = /^\/projects\/([^/]+)(?:\/(documents|schemas))?$/.exec(path)
  if (project) {
    const [, projectContextId, segment] = project
    return canonicalUuidSchema.safeParse(projectContextId).success
      ? {
          kind: 'project',
          projectContextId,
          tab: segment === 'schemas' ? 'schemas' : 'sources',
        }
      : { kind: 'badReference' }
  }

  // Batch Compare is a dedicated sub-route under `/extractions` so it cannot
  // be confused with `/extractions/:batchExtractionId`.
  const batchCompare = /^\/projects\/([^/]+)\/extractions\/compare$/.exec(path)
  if (batchCompare) {
    const [, projectContextId] = batchCompare
    if (!canonicalUuidSchema.safeParse(projectContextId).success) return { kind: 'badReference' }
    const params = new URLSearchParams(search || inlineSearch)
    const baseline = params.get('baseline')
    const target = params.get('target')
    return baseline !== null &&
      target !== null &&
      canonicalUuidSchema.safeParse(baseline).success &&
      canonicalUuidSchema.safeParse(target).success
      ? {
          kind: 'project',
          projectContextId,
          tab: 'extractions',
          compare: { baselineBatchId: baseline, targetBatchId: target },
        }
      : { kind: 'badReference', resource: 'batchCompare' }
  }

  // Extractions is the one tab with a resource of its own beneath it.
  const extractions = /^\/projects\/([^/]+)\/extractions(?:\/([^/]+)(\/review)?)?$/.exec(
    path,
  )
  if (extractions) {
    const [, projectContextId, batchExtractionId, review] = extractions
    const params = new URLSearchParams(search || inlineSearch)
    const pilotSchemaRevisionId = params.get('pilotSchemaRevisionId')
    return canonicalUuidSchema.safeParse(projectContextId).success &&
      (batchExtractionId === undefined ||
        canonicalUuidSchema.safeParse(batchExtractionId).success) &&
      (pilotSchemaRevisionId === null ||
        canonicalUuidSchema.safeParse(pilotSchemaRevisionId).success)
      ? {
          kind: 'project',
          projectContextId,
          tab: 'extractions',
          ...(batchExtractionId ? { batchExtractionId } : {}),
          ...(batchExtractionId && review ? { view: 'grid' as const } : {}),
          ...(pilotSchemaRevisionId ? { pilotSchemaRevisionId } : {}),
        }
      : { kind: 'badReference' }
  }

  const document =
    /^\/projects\/([^/]+)\/documents\/([^/]+)$/.exec(path)
  if (document) {
    const [, projectContextId, sourceDocumentId] = document
    const params = new URLSearchParams(search || inlineSearch)
    const extractionId = params.get('extractionId')
    const value = params.get('value')
    const fromBatchExtractionId = params.get('fromBatchExtractionId')
    const fromCompareBaseline = params.get('fromCompareBaseline')
    const fromCompareTarget = params.get('fromCompareTarget')
    const fromCompareValid =
      (fromCompareBaseline === null && fromCompareTarget === null) ||
      (fromCompareBaseline !== null &&
        fromCompareTarget !== null &&
        canonicalUuidSchema.safeParse(fromCompareBaseline).success &&
        canonicalUuidSchema.safeParse(fromCompareTarget).success)
    const fromSchemaBuilder = params.get('fromSchemaBuilder') === '1'
    const reviewCut = extractionId ? savedReviewCut(params.toString()) : null
    const parsedCompare = parseCompareRoute(params)
    return canonicalUuidSchema.safeParse(projectContextId).success &&
      canonicalUuidSchema.safeParse(sourceDocumentId).success &&
      (extractionId === null || canonicalUuidSchema.safeParse(extractionId).success) &&
      (fromBatchExtractionId === null ||
        canonicalUuidSchema.safeParse(fromBatchExtractionId).success) &&
      fromCompareValid &&
      parsedCompare.valid
      ? {
          kind: 'document',
          projectContextId,
          sourceDocumentId,
          ...(extractionId ? { extractionId } : {}),
          ...(reviewCut ? { reviewCut } : {}),
          ...(value ? { value } : {}),
          ...(fromBatchExtractionId ? { fromBatchExtractionId } : {}),
          ...(fromCompareBaseline && fromCompareTarget
            ? {
                fromBatchCompare: {
                  baselineBatchId: fromCompareBaseline,
                  targetBatchId: fromCompareTarget,
                },
              }
            : {}),
          ...(parsedCompare.compare ? { compare: parsedCompare.compare } : {}),
          ...(fromSchemaBuilder ? { fromSchemaBuilder: true } : {}),
        }
      : { kind: 'badReference' }
  }

  return path.startsWith('/projects/')
    ? { kind: 'badReference' }
    : { kind: 'root' }
}

export function href(route: NavigableRoute): string {
  if (route.kind === 'root') return '/projects'
  const project = `/projects/${route.projectContextId}`
  if (route.kind === 'document') {
    const params = new URLSearchParams({
      ...(route.extractionId ? { extractionId: route.extractionId } : {}),
      ...(route.extractionId && route.reviewCut
        ? { snapshotVersion: String(route.reviewCut.snapshotVersion), feedbackVersion: String(route.reviewCut.feedbackVersion) }
        : {}),
      ...(route.fromBatchExtractionId
        ? { fromBatchExtractionId: route.fromBatchExtractionId }
        : {}),
      ...(route.fromBatchCompare
        ? {
            fromCompareBaseline: route.fromBatchCompare.baselineBatchId,
            fromCompareTarget: route.fromBatchCompare.targetBatchId,
          }
        : {}),
      ...(route.compare ? serializeCompareParams(route.compare) : {}),
      ...(route.fromSchemaBuilder ? { fromSchemaBuilder: '1' } : {}),
    })
    return `${project}/documents/${route.sourceDocumentId}${params.size ? `?${params}` : ''}`
  }
  if (route.tab === 'sources') return project
  if (route.tab === 'schemas') return `${project}/schemas`
  if (route.compare) {
    const params = new URLSearchParams({
      baseline: route.compare.baselineBatchId,
      target: route.compare.targetBatchId,
    })
    return `${project}/extractions/compare?${params}`
  }
  const params = new URLSearchParams({
    ...(route.pilotSchemaRevisionId
      ? { pilotSchemaRevisionId: route.pilotSchemaRevisionId }
      : {}),
  })
  return `${project}/extractions${
    route.batchExtractionId ? `/${route.batchExtractionId}${route.view === 'grid' ? '/review' : ''}` : ''
  }${
    params.size ? `?${params}` : ''
  }`
}

/** Only `opening` reads, and `routing` holds document routes until containment. */
function assertDocumentRoute(route: Route): DocumentRoute {
  if (route.kind !== 'document')
    throw new Error('Opening a Source Document requires a document route.')
  return route
}

/** What the routed document is read by, when it opens and when it refreshes. */
function reopenInput({ context }: { context: Context }) {
  const { projectContextId, sourceDocumentId, extractionId, reviewCut } = assertDocumentRoute(context.route)
  return { projectContextId, sourceDocumentId, extractionId, snapshotVersion: reviewCut?.snapshotVersion }
}

// @xstate/react stops the actor on React's StrictMode remount, then rehydrates
// the abandoned promise actor's snapshot as `active` again — so xstate's own
// late-rejection guard lets the abandoned read's AbortError reach the restarted
// machine. An abandoned read must never settle. The pending promise is built per
// call so nothing module-scoped keeps the abandoned actor's closure alive.
function settleUnlessAborted<T>(
  read: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return read.catch((error: unknown) =>
    signal.aborted ? new Promise<never>(() => {}) : Promise.reject(error),
  )
}

export const navigationMachine = setup({
  types: {
    context: {} as Context,
    events: {} as Event,
    input: {} as { deps: Deps; initialRoute: Route },
  },
  actors: {
    reopenDocument: fromPromise<
      DocumentSnapshot,
      { projectContextId: string; sourceDocumentId: string; extractionId?: string; snapshotVersion?: number }
    >(({ input, signal }) =>
      settleUnlessAborted(
        getDocumentReopenSnapshot(
          input.projectContextId,
          input.sourceDocumentId,
          signal,
          input.extractionId,
          ...(input.snapshotVersion === undefined ? [] : [input.snapshotVersion]),
        ),
        signal,
      ),
    ),
  },
  actions: {
    setRoute: assign(({ event }) =>
      event.type === 'NAVIGATE' || event.type === 'ROUTE_CHANGED'
        ? { route: event.route }
        : {},
    ),
    pushRoute: ({ context, event }) => {
      if (event.type === 'NAVIGATE') {
        if(event.replace)context.deps.replace(event.route)
        else context.deps.push(event.route)
      }
    },
    closeDocument: assign({ snapshot: null, failure: null }),
    clearFailure: assign({ failure: null }),
    failResource: assign({
      snapshot: null,
      failure: sourceArtifactUnavailable,
    }),
  },
  guards: {
    isNotDocumentRoute: ({ context }) => context.route.kind !== 'document',
  },
}).createMachine({
  id: 'projectNavigation',
  context: ({ input }) => ({
    deps: input.deps,
    route: input.initialRoute,
    snapshot: null,
    failure: null,
  }),
  initial: 'routing',
  // Every route change re-enters `routing`, which stops a superseded read.
  on: {
    SOURCE_REPROCESSED: {
      guard: ({ context }) =>
        context.route.kind === 'document' && !context.route.extractionId,
      target: '.opening',
    },
    NAVIGATE: {
      // Admission may answer after a newer navigation, before that document's reopen finishes.
      guard:({context,event})=>!event.fromExtractionId||(context.route.kind==='document'&&event.route.kind==='document'&&
        context.route.projectContextId===event.route.projectContextId&&context.route.sourceDocumentId===event.route.sourceDocumentId&&
        context.route.extractionId===event.fromExtractionId),
      target: '.routing',
      actions: [{ type: 'pushRoute' }, { type: 'setRoute' }],
    },
    ROUTE_CHANGED: { target: '.routing', actions: [{ type: 'setRoute' }] },
  },
  states: {
    routing: {
      always: {
        guard: 'isNotDocumentRoute',
        target: 'idle',
        actions: [{ type: 'closeDocument' }],
      },
      on: {
        DOCUMENT_CONTAINED: { target: 'opening' },
        DOCUMENT_NOT_CONTAINED: {
          target: 'idle',
          actions: [{ type: 'closeDocument' }],
        },
      },
    },
    idle: {},
    opening: {
      entry: [{ type: 'clearFailure' }],
      invoke: {
        src: 'reopenDocument',
        input: reopenInput,
        // Inline so the done/error event payloads stay typed.
        onDone: {
          target: 'open',
          actions: [assign({ snapshot: ({ event }) => event.output })],
        },
        onError: {
          target: 'failed',
          actions: [
            assign({
              snapshot: null,
              failure: ({ event }) => toProjectContextFailure(event.error),
            }),
          ],
        },
      },
    },
    open: {
      on: {
        NAVIGATE: {
          guard: ({ context, event }) =>
            sameDocumentSnapshotRoute(context.route, event.route) &&
            (!event.fromExtractionId ||
              (context.route.kind === 'document' &&
                context.route.extractionId === event.fromExtractionId)),
          actions: [{ type: 'pushRoute' }, { type: 'setRoute' }],
        },
        ROUTE_CHANGED: {
          guard: ({ context, event }) => sameDocumentSnapshotRoute(context.route, event.route),
          actions: [{ type: 'setRoute' }],
        },
        RESOURCE_FAILED: { target: 'failed', actions: [{ type: 'failResource' }] },
        REFRESH: { target: 'refreshing' },
        REFRESH_REVIEWED: { target: 'refreshingReviewed' },
      },
    },
    // The open workspace stays on screen while its document is read again; only a successful read replaces it,
    // so a failed refresh keeps the workspace as it was.
    refreshing: {
      invoke: {
        src: 'reopenDocument',
        input: reopenInput,
        onDone: {
          target: 'open',
          actions: [assign({ snapshot: ({ event }) => event.output })],
        },
        onError: { target: 'open' },
      },
      on: {
        NAVIGATE: {
          guard: ({ context, event }) =>
            sameDocumentSnapshotRoute(context.route, event.route) &&
            (!event.fromExtractionId ||
              (context.route.kind === 'document' &&
                context.route.extractionId === event.fromExtractionId)),
          actions: [{ type: 'pushRoute' }, { type: 'setRoute' }],
        },
        ROUTE_CHANGED: {
          guard: ({ context, event }) => sameDocumentSnapshotRoute(context.route, event.route),
          actions: [{ type: 'setRoute' }],
        },
        RESOURCE_FAILED: { target: 'failed', actions: [{ type: 'failResource' }] },
      },
    },
    // Only "Latest reviewed" is taken from the read: the rest would reseed the workspace, and could swap the shown
    // Extraction for a newer batch member.
    refreshingReviewed: {
      invoke: {
        src: 'reopenDocument',
        input: reopenInput,
        onDone: {
          target: 'open',
          actions: [
            assign({
              snapshot: ({ context, event }) =>
                context.snapshot && { ...context.snapshot, latestReviewed: event.output.latestReviewed },
            }),
          ],
        },
        onError: { target: 'open' },
      },
      on: {
        NAVIGATE: {
          guard: ({ context, event }) =>
            sameDocumentSnapshotRoute(context.route, event.route) &&
            (!event.fromExtractionId ||
              (context.route.kind === 'document' &&
                context.route.extractionId === event.fromExtractionId)),
          actions: [{ type: 'pushRoute' }, { type: 'setRoute' }],
        },
        ROUTE_CHANGED: {
          guard: ({ context, event }) => sameDocumentSnapshotRoute(context.route, event.route),
          actions: [{ type: 'setRoute' }],
        },
        RESOURCE_FAILED: { target: 'failed', actions: [{ type: 'failResource' }] },
        REFRESH: { target: 'refreshing' },
      },
    },
    failed: { on: { RETRY: { target: 'opening' } } },
  },
})

export function browserNavigationDeps(): Deps {
  // popstate fires after Back or Forward. Number our own entries so a blocked
  // traversal can return to the editor without truncating the forward history.
  function position(): number | null {
    const index = history.state?.studioIndex
    return Number.isSafeInteger(index) && index >= 0 ? index : null
  }
  let index = position() ?? 0
  let current = location.href
  let restoring = false
  return {
    push(route) {
      if (position() === null) history.replaceState({ ...history.state, studioIndex: index }, '')
      history.pushState({ studioIndex: index + 1 }, '', browserStudioPath(href(route)))
      index += 1
      current = location.href
    },
    replace(route) {
      history.replaceState({ ...history.state, studioIndex: index }, '', browserStudioPath(href(route)))
      current = location.href
    },
    acceptTraversal(canLeave) {
      const next = position()
      if (restoring && next === index) {
        restoring = false
        return false
      }
      if (!canLeave()) {
        if (next !== null && next !== index && Math.abs(index - next) < history.length) {
          restoring = true
          history.go(index - next)
        } else {
          // A legacy entry has no position. Keep the editor at its existing URL.
          history.replaceState({ ...history.state, studioIndex: index }, '', current)
        }
        return false
      }
      restoring = false
      index = next ?? 0
      current = location.href
      return true
    },
  }
}
