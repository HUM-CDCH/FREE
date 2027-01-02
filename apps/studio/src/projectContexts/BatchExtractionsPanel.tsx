import { stopBatchExtraction } from '../stopBatchExtraction'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExportChoices, ExportFormat } from 'extraction-result-export'
import type { BatchCompareRoute, NavigableRoute } from '../projectNavigation'
import { SchemaRevisionRequestError } from '../schemaRevisions'
import {
  extractBatchErrorCode,
  useBatchApi,
  type BatchActionConfirmation,
  type BatchApi,
  type BatchExtractionRecipients,
  type OpenBatchExtractionResponse,
} from '../batchApi'
import { useDurableApi } from '../durableApi'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import { Button } from '../ui'
import {
  BATCH_EXTRACTION_SELECTION_LIMIT,
  reviewableMember,
  type BatchExtraction,
  type CoveredSourceRevision,
} from '../../shared/batchExtraction.contract'
import { recordScopeOf, strategyOf } from 'extraction/schema'
import type { ExtractionStrategy } from '../../shared/extraction.contract'
import PlusIcon from '../PlusIcon'
import { savedMethodFor, useBatchDestinations, useSavedMethod } from '../savedMethod'
import { SavedMethodSummary } from '../SavedMethodSummary'
import { useNow } from './ingestionEstimate'
import type { ProjectContext } from './transport'
import { BatchPreparation, type PreparationKind } from './BatchPreparation'
import { TemplateExit, useTemplateExit } from './templateExitGuard'
import {
  BatchExtractionHistory,
  BatchExtractionMembers,
} from './BatchExtractionScreens'
import BatchReviewGrid from './BatchReviewGrid'
import BatchCompareScreen from './BatchCompareScreen'
import { defaultBatchComparePair } from '../batchComparison'
import { RECORD_SCOPE_WORDS } from '../../shared/recordScopeWords'

type Screen = 'history' | 'prepare' | 'members' | 'grid' | 'compare'

type SourceDocument = {
  sourceDocumentId: string
  sourceRepresentationRevisionId?: string
  name: string
  pageCount: number | null
}

/** A read is loading while it has neither answered nor failed. */
type Read<T> = { value: T | null; failure: string | null }

const reading = <T,>(read: Read<T>) =>
  read.value === null && read.failure === null

function failureText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** Refusals said with the saved-method summary: the saved extraction settings changed after it was shown, or the
 *  strategy is not the schema's saved Article/Catalog scope. Nothing started. */
const METHOD_REFUSALS: ReadonlySet<string> = new Set([
  'method_changed',
  'record_scope_required',
  'record_scope_mismatch',
])

function methodChanged(error: unknown): boolean {
  const code = extractBatchErrorCode(error)
  return code !== null && METHOD_REFUSALS.has(code)
}

const STRATEGY_NAME: Readonly<Record<ExtractionStrategy, string>> = {
  ARTICLE: RECORD_SCOPE_WORDS.document.long.toLowerCase(), CATALOG: RECORD_SCOPE_WORDS.records.long.toLowerCase() }

function stamp(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

/** Keep the routed batch (or both sides of a comparison) separate from the page cursor.
 * A deep link must never cause the intervening history to be loaded or skipped. */
async function readBatchWindow(
  api: BatchApi,
  projectContextId: string,
  pages: number,
  routed: readonly (string | null | undefined)[],
  signal: AbortSignal,
  reviewRevision?: string | null,
) {
  const listed = await api.listProjectExtractions(projectContextId, signal)
  const batches = new Map(listed.batchExtractions.map(batch => [batch.batchExtractionId, batch]))
  let page = listed.batchExtractions
  for (let index = 1; index < pages && page.length === 50; index++) {
    signal.throwIfAborted()
    const beforeBatchExtractionId = page.at(-1)!.batchExtractionId
    page = await api.readBatchHistory(projectContextId, { beforeBatchExtractionId }, signal)
    for (const batch of page) batches.set(batch.batchExtractionId, batch)
  }
  const hasMore = page.length === 50
  // Only an explicit Review in grid searches beyond the visible history.
  // Keep the page cursor and the direct links independent of that search.
  let reviewTarget: BatchExtraction | undefined
  if (reviewRevision !== undefined) {
    // Coverage has only one entry per PDF and revision. Overlapping batches
    // can hide an earlier result, so prefer each member's own publication.
    const displaced = new Set(listed.coveredSourceRevisions?.flatMap(pair =>
      pair.schemaRevisionId === reviewRevision && pair.earlierResult ? [pair.earlierResult.extractionId] : []))
    const needsReview = (batch: BatchExtraction) => !batchRunning(batch) && batch.members.some(member =>
      reviewableMember(member) && !(member.resultReviewed ?? member.currentReview) &&
      (!reviewRevision || (member.resultSchemaRevisionId
        ? member.resultSchemaRevisionId === reviewRevision
        : batch.schemaRevisionId === reviewRevision && !displaced.has(member.extractionId))))
    reviewTarget = [...batches.values()].find(needsReview)
    const visited = new Set<string>()
    while (!reviewTarget && page.length === 50) {
      signal.throwIfAborted()
      const beforeBatchExtractionId = page.at(-1)!.batchExtractionId
      if (visited.has(beforeBatchExtractionId)) break
      visited.add(beforeBatchExtractionId)
      page = await api.readBatchHistory(projectContextId, { beforeBatchExtractionId }, signal)
      reviewTarget = page.find(needsReview)
    }
  }
  const linkedBatchIds: string[] = []
  if (hasMore) {
    const linked = await Promise.all([...new Set(routed)].map(async batchExtractionId => {
      if (!batchExtractionId || batches.has(batchExtractionId)) return
      signal.throwIfAborted()
      const [batch] = await api.readBatchHistory(projectContextId, { batchExtractionId }, signal)
      if (batch?.projectContextId === projectContextId && batch.batchExtractionId === batchExtractionId) return batch
    }))
    // Linked rounds outside the loaded pages are separate picker options.
    // Keep them stable across reversed routes and out-of-order responses.
    for (const batch of linked.filter(item => item !== undefined)
      .sort((left, right) => left.batchExtractionId.localeCompare(right.batchExtractionId))) {
      linkedBatchIds.push(batch.batchExtractionId)
      batches.set(batch.batchExtractionId, batch)
    }
  }
  return { ...listed, batchExtractions: [...batches.values()], hasMore, linkedBatchIds, reviewRevision, reviewTarget }
}

function batchRunning(batch: BatchExtraction): boolean {
  return batch.executionStatus === 'QUEUED' || batch.executionStatus === 'RUNNING'
}

/** One preparation of a new Batch Extraction: how it was entered, and what it opens on. Each one is a new session, so
 *  its screen mounts fresh and a response to an earlier one never acts on it. */
type Preparing = {
  kind: PreparationKind
  schemaRevisionId: string | null
  selected: readonly string[]
  session: number
}

/**
 * The Extractions tab: past Batch Extractions, preparing a new one over selected Source Documents, and each one's
 * members, with its grid review, Run again, Stop and export. Extraction Results and single reviews open in the full
 * Source Document workspace.
 */
export default function BatchExtractionsPanel({
  projectContextId,
  sourceDocuments,
  openBatchExtractionId,
  openBatchExtractionView = null,
  openBatchCompare = null,
  pilotSchemaRevisionId,
  guidedRequest = null,
  guidedBatchSourceIds,
  onGuidedRequestHandled,
  summary = null,
  activeTemplateId,
  onSelectTemplate,
  onNavigate,
  onProgressChange,
  extractionRecipients,
  onConfirmBatchAction,
  onResumeBatch,
  canResumeBatch,
}: {
  projectContextId: string
  sourceDocuments: readonly SourceDocument[]
  /** The project's workflow position: which Schema Revision the guided pilot and batch run. */
  summary?: ProjectContext['summary'] | null
  activeTemplateId?: string | null
  onSelectTemplate?: (id: string) => void
  /** The routed Batch Extraction, so one is linkable and survives a refresh. */
  openBatchExtractionId: string | null
  /** The routed view over that Batch Extraction: its review grid, else its documents. */
  openBatchExtractionView?: 'grid' | null
  /** The routed Batch Compare pair (`/extractions/compare`), so the view survives refresh and Back/Forward. */
  openBatchCompare?: BatchCompareRoute | null
  /** Set right after approving a Schema Revision from the document workspace
   *  — opens straight into "Pilot Extraction" on this exact Revision. */
  pilotSchemaRevisionId: string | null
  /** The workflow bar's Next for a step whose work starts here (guided-workflow-phases): open the pilot or the
   *  collection-scale preparation on the Current Schema Revision, or the first result left to review, once what it
   *  needs has loaded. */
  guidedRequest?: 'pilot' | 'batch' | 'review' | null
  /** A host with live local jobs can provide its pending, unblocked documents in display order. */
  guidedBatchSourceIds?: readonly string[]
  onGuidedRequestHandled?: () => void
  onNavigate: (route: NavigableRoute, replace?: boolean) => void
  onProgressChange?: () => void
  extractionRecipients?: BatchExtractionRecipients
  /** Optional batch-level confirmation / consent gate (Desktop uses this for open, Run again, and batch Resume). */
  onConfirmBatchAction?: (action: BatchActionConfirmation) => Promise<boolean>
  /** Optional batch-level resume handler (Desktop paused/interrupted batch members). */
  onResumeBatch?: (batch: BatchExtraction) => Promise<void>
  /** Optional predicate deciding whether a batch offers batch-level Resume. */
  canResumeBatch?: (batch: BatchExtraction) => boolean
}) {
  const batchApi = useBatchApi()
  const durableApi = useDurableApi()
  const confirmBatchAction = onConfirmBatchAction ?? batchApi.capabilities?.confirmBatchAction
  const sourceDocumentIds = sourceDocuments.map(
    (document) => document.sourceDocumentId,
  )
  const [preparing, setPreparing] = useState<Preparing | null>(null)
  const sessions = useRef(0)
  // Preparing a new Batch Extraction is a draft over whichever view is routed;
  // everything else follows the route.
  const screen: Screen = preparing
    ? 'prepare'
    : openBatchCompare
      ? 'compare'
      : openBatchExtractionId
        ? openBatchExtractionView === 'grid' ? 'grid' : 'members'
        : 'history'
  // What is on screen now. A response that finishes after the researcher moved on (Back, another batch, another tab of
  // the project) records what it opened but leaves the screen alone.
  const shown = useRef<string | null>(null)
  const shownKey = `${screen}:${preparing?.session ?? (openBatchCompare ? `${openBatchCompare.baselineBatchId}:${openBatchCompare.targetBatchId}` : (openBatchExtractionId ?? ''))}`
  useEffect(() => {
    shown.current = shownKey
    return () => {
      shown.current = null
    }
  }, [shownKey])
  const [batches, setBatches] = useState<Read<BatchExtraction[]>>({
    value: null,
    failure: null,
  })
  const [reload, setReload] = useState(0)
  const [checkingOrder, setCheckingOrder] = useState(false)
  const [pages, setPages] = useState(1)
  const [guidedGrid, setGuidedGrid] = useState<{ batchId: string; revision: string } | null>(null)
  const reviewRevision = guidedRequest === 'review' ? summary?.currentSchemaRevisionId ?? null : undefined
  const [windowRead, setWindowRead] = useState<{
    pages: number; hasMore: boolean; routeKey: string; reviewRevision?: string | null; reviewTarget?: BatchExtraction
    linkedBatchIds?: readonly string[]
  }>({ pages: 0, hasMore: false, routeKey: '' })
  const baselineId = openBatchCompare?.baselineBatchId
  const targetId = openBatchCompare?.targetBatchId
  const routeKey = JSON.stringify([openBatchExtractionId, baselineId, targetId])
  const [coverage, setCoverage] = useState<readonly CoveredSourceRevision[]>([])
  const [newest, setNewest] = useState<ReadonlySet<string> | null>(null)
  const templateExit = useTemplateExit()
  const showHistory = useCallback(() => {
    if (!templateExit.canLeave()) return
    setPreparing(null)
    onNavigate({ kind: 'project', projectContextId, tab: 'extractions' })
  }, [templateExit, onNavigate, projectContextId])
  const startPreparing = (kind: PreparationKind, schemaRevisionId: string | null, selected: readonly string[]) => {
    if (!templateExit.canLeave()) return
    setRunFailure(null)
    setRunFailureCode(null)
    setMethodConflict(null)
    setRunNotice(null)
    setPreparing({ kind, schemaRevisionId, selected, session: ++sessions.current })
  }
  const onProgressChangeRef = useRef(onProgressChange)
  useEffect(() => {
    onProgressChangeRef.current = onProgressChange
  }, [onProgressChange])
  const lastProgressRef = useRef<string | null>(null)
  const progress = batches.value && JSON.stringify(batches.value.map(batch => [
    batch.batchExtractionId, batch.executionStatus,
    batch.members.map(member => [member.extractionId, member.executionStatus, member.completed, member.currentReview,
      member.resultSchemaRevisionId, member.resultReviewed]),
  ]))
  useEffect(() => {
    if (progress === null) return
    const previous = lastProgressRef.current
    if (previous === progress) return
    lastProgressRef.current = progress
    if (previous === null && progress === '[]') return
    onProgressChangeRef.current?.()
  }, [progress])
  const [openingBatch, setOpeningBatch] = useState(false)
  const opening = useRef(false)
  // The account's saved method: a start submits what it saw, and admission refuses it if an Apply changed it since.
  const saved = useSavedMethod()
  const destinations = useBatchDestinations(saved.state, extractionRecipients)
  const [runFailure, setRunFailure] = useState<string | null>(null)
  const [stoppingBatch, setStoppingBatch] = useState(false)
  const [resumingBatch, setResumingBatch] = useState(false)
  // A Run again refused because the saved settings changed after the summary was shown: nothing started.
  const [methodConflict, setMethodConflict] = useState<string | null>(null)
  // Set when `runFailure` came from a known API error code (e.g. `schema_not_stabilised`), so the failure area can
  // offer a specific next step instead of just the message (guided-workflow-phases).
  const [runFailureCode, setRunFailureCode] = useState<string | null>(null)
  // A replayed selection reopens a Batch Extraction the researcher already has,
  // which is indistinguishable from nothing happening unless it is said.
  const [runNotice, setRunNotice] = useState<string | null>(null)
  const [pinnedBatchSchema, setPinnedBatchSchema] =
    useState<SchemaRevision | null>(null)
  const [pinnedBatchSchemaFailure, setPinnedBatchSchemaFailure] = useState<{
    schemaRevisionId: string
    message: string
  } | null>(null)
  const [pinnedBatchSchemaReload, setPinnedBatchSchemaReload] = useState(0)
  // The current revision of the open batch's schema, for Run again; unknown until read.
  const [pinnedSchemaCurrent, setPinnedSchemaCurrent] = useState<{
    extractionSchemaId: string
    schemaRevisionId: string
  } | null>(null)
  const [exportCoverage, setExportCoverage] = useState<{
    batchExtractionId: string
    message: string
  } | null>(null)
  const historyGeneration = useRef(0)
  const pendingRefresh = useRef(false)

  /** Stops the open Batch Extraction: each member still at work, as its own Stop would. */
  const stopOpenBatch = async (batch: BatchExtraction) => {
    setStoppingBatch(true)
    setRunFailure(null)
    try {
      await stopBatchExtraction([batch], durableApi)
    } catch (error) {
      setRunFailure(error instanceof Error ? error.message : 'The Batch Extraction could not be stopped.')
    } finally {
      setStoppingBatch(false)
      setReload((value) => value + 1)
    }
  }

  /** Resumes paused or interrupted members of the open Batch Extraction through one batch-level consent check. */
  const resumeOpenBatch = async (batch: BatchExtraction) => {
    if (!onResumeBatch || resumingBatch) return
    setResumingBatch(true)
    setRunFailure(null)
    try {
      if (confirmBatchAction) {
        const confirmed = await confirmBatchAction({
          kind: 'resume',
          projectContextId,
          schemaRevisionId: batch.schemaRevisionId,
          strategy: batch.strategy,
          sourceDocumentIds: batch.members.map((member) => member.sourceDocumentId),
          batch,
        })
        if (!confirmed) return
      }
      await onResumeBatch(batch)
    } catch (error) {
      setRunFailure(error instanceof Error ? error.message : 'The Batch Extraction could not be resumed.')
    } finally {
      setResumingBatch(false)
      setReload((value) => value + 1)
    }
  }

  const documentName = useCallback(
    (sourceDocumentId: string) =>
      sourceDocuments.find(
        (document) => document.sourceDocumentId === sourceDocumentId,
      )?.name ?? 'Source Document',
    [sourceDocuments],
  )

  // A document deleted (its members go with it), a template deleted (its Batch Extractions go with it) or any other
  // change the project's summary counts is read again, not left to the next focus.
  const changeKey = `${sourceDocuments.map((document) => [document.sourceDocumentId, document.sourceRepresentationRevisionId].join(':')).join(',')}|${summary?.extractionCount ?? ''}|${summary?.currentSchemaRevisionId ?? ''}`
  const [seenChange, setSeenChange] = useState(changeKey)
  if (seenChange !== changeKey) {
    setSeenChange(changeKey)
    setReload((value) => value + 1)
  }

  useEffect(() => {
    const controller = new AbortController()
    const requestGeneration = ++historyGeneration.current
    pendingRefresh.current = true
    // Newer runs are offered for comparison without changing this batch’s review targets.
    void readBatchWindow(batchApi, projectContextId, pages, [openBatchExtractionId, baselineId, targetId], controller.signal, reviewRevision).then(
      (listed) => {
        if (
          !controller.signal.aborted &&
          requestGeneration === historyGeneration.current
        ) {
          setBatches({ value: listed.batchExtractions, failure: null })
          setCheckingOrder(false)
          if (reviewRevision !== undefined) {
            setGuidedGrid(reviewRevision && listed.reviewTarget
              ? { batchId: listed.reviewTarget.batchExtractionId, revision: reviewRevision } : null)
          }
          setWindowRead({ pages, hasMore: listed.hasMore, linkedBatchIds: listed.linkedBatchIds, routeKey,
            reviewRevision, reviewTarget: listed.reviewTarget })
          // Older servers only expose the current page and latest results.
          setCoverage(listed.coveredSourceRevisions ?? [
            ...listed.latestExtractions.filter(run => run.completed || run.review),
            ...listed.batchExtractions.flatMap(batch => batch.members
              .filter(member => member.currentReview || (member.completed && !member.inputsRevised))
              .map(member => ({ ...member, schemaRevisionId: member.currentReview?.schemaRevisionId ?? batch.schemaRevisionId }))),
          ])
          setNewest(new Set(listed.newestExtractionIds))
        }
      },
      (error: unknown) => {
        if (
          controller.signal.aborted ||
          requestGeneration !== historyGeneration.current
        )
          return
        setCheckingOrder(false)
        setBatches({
          value: null,
          failure: failureText(error, 'Batch Extractions could not be read.'),
        })
      },
    ).finally(() => {
      if (!controller.signal.aborted) pendingRefresh.current = false
    })
    return () => controller.abort()
  }, [batchApi, projectContextId, reload, pages, routeKey, openBatchExtractionId, baselineId, targetId, reviewRevision])

  const working = batches.value?.some(batchRunning) ?? false
  const hasLiveEstimate =
    batches.value?.some(
      (batch) =>
        batchRunning(batch) &&
        batch.estimate !== undefined &&
        batch.estimate.basis !== 'paused' &&
        batch.estimate.remainingMs !== null,
    ) ?? false
  const now = useNow(hasLiveEstimate, 15_000)
  useEffect(() => {
    const refresh = () => {
      if (!pendingRefresh.current) setReload((value) => value + 1)
    }
    const interval = working ? window.setInterval(refresh, 2_000) : undefined
    return () => {
      window.clearInterval(interval)
    }
  }, [working])

  useEffect(() => {
    if (!durableApi.subscribeSchemaSync) return
    return durableApi.subscribeSchemaSync(projectContextId, (event) => {
      if (event.kind === 'focus') {
        if (!pendingRefresh.current) setReload((value) => value + 1)
      } else {
        setReload((value) => value + 1)
      }
      setPinnedBatchSchemaReload((value) => value + 1)
    })
  }, [durableApi, projectContextId])

  const batchList = batches.value ?? []
  const openBatch =
    batchList.find(
      (batch) => batch.batchExtractionId === openBatchExtractionId,
    ) ?? null
  const onBatchScreen = screen === 'members' || screen === 'grid'
  // Guided bulk actions apply only to results of the requested revision.
  // Opening the batch manually still gives access to all its members.
  const gridBatch = openBatch && guidedGrid?.batchId === openBatch.batchExtractionId
    ? { ...openBatch, members: openBatch.members.filter(member =>
        (member.resultSchemaRevisionId ?? openBatch.schemaRevisionId) === guidedGrid.revision) }
    : openBatch
  const currentSources = new Map(sourceDocuments.map(doc => [doc.sourceDocumentId, doc.sourceRepresentationRevisionId]))
  const changedReading = (member: { sourceDocumentId: string; sourceRepresentationRevisionId: string }) => {
    const current = currentSources.get(member.sourceDocumentId)
    return current !== undefined && member.sourceRepresentationRevisionId !== current
  }
  const changedNames = onBatchScreen && openBatch
    ? openBatch.members.filter(changedReading).map(member => documentName(member.sourceDocumentId))
    : []
  const earlierResults = coverage.flatMap(pair =>
    pair.schemaRevisionId === summary?.currentSchemaRevisionId && currentSources.has(pair.sourceDocumentId)
      && !changedReading(pair) && pair.earlierResult && !pair.earlierResult.reviewed
      ? [{ sourceDocumentId: pair.sourceDocumentId, ...pair.earlierResult }] : [])
  const revisedNames = onBatchScreen && openBatch
    ? openBatch.members.filter(member => member.inputsRevised).map(member => documentName(member.sourceDocumentId))
    : []
  const pinnedExtractionSchemaId = onBatchScreen
    ? (openBatch?.extractionSchemaId ?? null)
    : null
  const pinnedSchemaRevisionId = onBatchScreen
    ? (openBatch?.schemaRevisionId ?? null)
    : null
  const currentPinnedBatchSchema =
    pinnedBatchSchema?.schemaRevisionId === pinnedSchemaRevisionId
      ? pinnedBatchSchema
      : null
  const currentPinnedBatchSchemaFailure =
    pinnedBatchSchemaFailure?.schemaRevisionId === pinnedSchemaRevisionId
      ? pinnedBatchSchemaFailure.message
      : null
  const currentPinnedSchemaCurrent =
    pinnedSchemaCurrent?.extractionSchemaId === pinnedExtractionSchemaId
      ? pinnedSchemaCurrent
      : null
  // Run again repeats the batch on its own Schema Revision under its own strategy, which admission accepts only while
  // that revision is its schema's current one and its scope names the strategy. A revision a later save replaced, or
  // one left undeclared (it ran as both Article and Catalog), runs again only as a New Batch Extraction.
  const runAgainRefusal = !openBatch
    ? null
    : currentPinnedSchemaCurrent?.extractionSchemaId === openBatch.extractionSchemaId &&
        currentPinnedSchemaCurrent.schemaRevisionId !== openBatch.schemaRevisionId
      ? `Template Revision ${openBatch.schemaRevisionNumber} is no longer the current revision of ${openBatch.extractionSchemaName}, so this Batch Extraction cannot run again. Start a New Batch Extraction with the template instead.`
      : currentPinnedBatchSchema &&
          currentPinnedBatchSchema.recordScope !== recordScopeOf(openBatch.strategy)
        ? `Template Revision ${openBatch.schemaRevisionNumber} ${currentPinnedBatchSchema.recordScope === null
          ? 'does not say whether each document holds one record or many'
          : `is saved as ${STRATEGY_NAME[strategyOf(currentPinnedBatchSchema.recordScope)]}`}, so this Batch Extraction cannot run again as ${STRATEGY_NAME[openBatch.strategy]}. Start a New Batch Extraction with the template and choose one record or many per document there.`
        : null
  // Read the pinned Schema Revision to check its record scope before Run again.
  useEffect(() => {
    if (!pinnedExtractionSchemaId || !pinnedSchemaRevisionId) return
    const controller = new AbortController()
    durableApi.getSchemaRevision(
      projectContextId,
      pinnedExtractionSchemaId,
      pinnedSchemaRevisionId,
      controller.signal,
    ).then(
      (revision) => {
        if (!controller.signal.aborted) {
          setPinnedBatchSchema(revision)
          setPinnedBatchSchemaFailure(null)
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setPinnedBatchSchemaFailure({
            schemaRevisionId: pinnedSchemaRevisionId,
            message: failureText(
              error,
              'The pinned Template Revision could not be read.',
            ),
          })
      },
    )
    return () => controller.abort()
  }, [
    durableApi,
    projectContextId,
    pinnedExtractionSchemaId,
    pinnedSchemaRevisionId,
    pinnedBatchSchemaReload,
  ])
  // The schema's newest revision is its current one. Unread, Run again stays offered and admission decides.
  useEffect(() => {
    if (!pinnedExtractionSchemaId || !pinnedSchemaRevisionId) return
    const controller = new AbortController()
    durableApi.listSchemaRevisions(projectContextId, pinnedExtractionSchemaId, 1, controller.signal).then(
      ([newest]) => {
        if (controller.signal.aborted) return
        setPinnedSchemaCurrent(
          newest
            ? { extractionSchemaId: pinnedExtractionSchemaId, schemaRevisionId: newest.schemaRevisionId }
            : null,
        )
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        const code = extractBatchErrorCode(error)
        if (
          (error instanceof SchemaRevisionRequestError && error.status === 404) ||
          code === 'not_found' ||
          code === 'unknown_schema'
        ) {
          setPinnedSchemaCurrent(null)
        }
      },
    )
    return () => controller.abort()
  }, [durableApi, projectContextId, pinnedExtractionSchemaId, pinnedSchemaRevisionId, pinnedBatchSchemaReload])

  /** Each member contributes its own saved result and decision versions. */
  const exportOpenBatch = async (format: ExportFormat, choices: ExportChoices) => {
    if (!openBatch) return
    setExportCoverage(null)
    const exported = await batchApi.exportBatch(
      { batchExtractionId: openBatch.batchExtractionId, name: openBatch.extractionSchemaName },
      openBatch.members.map((member) => ({
        sourceDocumentId: member.sourceDocumentId,
        sourceDocumentName: documentName(member.sourceDocumentId),
        extractionId: member.extractionId,
        sourceRevisionId: member.sourceRepresentationRevisionId,
        status: member.executionStatus,
      })),
      format,
      choices,
      undefined,
      durableApi,
    )
    if (exported !== true) return
    const coverage = {
      json: 'The JSON includes every document, even those with no saved records.',
      xlsx: 'The Members sheet lists every document. The Results sheet contains only saved records.',
      csv: 'The CSV includes only saved records. Documents with no saved records have no rows.',
    }
    setExportCoverage({ batchExtractionId: openBatch.batchExtractionId, message: `${coverage[format]} Recall is unmeasured.` })
  }
  const recordBatch = useCallback(({ batchExtraction: batch, disposition }: OpenBatchExtractionResponse) => {
    historyGeneration.current += 1
    setBatches((current) => {
      const rows = current.value ?? []
      // Keep a visible replay in place until the authoritative list arrives.
      const index = rows.findIndex(item => item.batchExtractionId === batch.batchExtractionId)
      const value = index >= 0 ? rows.with(index, batch)
        : disposition === 'replayed' ? [...rows, batch] : [batch, ...rows]
      return { value, failure: null }
    })
    // Another tab can have admitted a replay after the last read. A response
    // can also arrive after Back or a later Run. Only the server knows the order.
    setCheckingOrder(true)
    setReload(value => value + 1)
  }, [])
  /** A Run from preparation session `session`: recorded always, shown only while that session is still on screen. */
  const acceptOpenedBatch = (session: number, opened: OpenBatchExtractionResponse) => {
    recordBatch(opened)
    if (shown.current !== `prepare:${session}`) return
    setPreparing(null)
    if (opened.disposition === 'replayed') {
      setRunNotice('This selection had already been run. Its existing Batch Extraction is open below; choose Run again to run the same selection fresh.')
      openMembers(opened.batchExtraction)
    } else showHistory()
  }

  /**
   * Runs the open Batch Extraction's selection again as its own Batch
   * Extraction. The stored one is immutable research state, so a rerun is a new
   * Batch Extraction over the same Source Documents rather than an overwrite.
   */
  const runOpenBatchAgain = async (batch: BatchExtraction) => {
    if (opening.current || saved.state.status !== 'ready') return
    const checkDestinations = destinations.pin()
    // A fresh run of the stored selection: its strategy, with today's saved method.
    const method = savedMethodFor(saved.state, batch.strategy)
    const sourceIds = batch.members.map((member) => member.sourceDocumentId)
    const from = shown.current
    opening.current = true
    setOpeningBatch(true)
    setRunFailure(null)
    setMethodConflict(null)
    setRunFailureCode(null)
    setRunNotice(null)
    try {
      if (confirmBatchAction) {
        const confirmed = await confirmBatchAction({
          kind: 'rerun',
          projectContextId,
          schemaRevisionId: batch.schemaRevisionId,
          strategy: batch.strategy,
          sourceDocumentIds: sourceIds,
          batch,
        })
        if (!confirmed) return
      }
      if (shown.current !== from) return
      checkDestinations()
      const opened = await batchApi.openBatchExtraction({
        projectContextId,
        schemaRevisionId: batch.schemaRevisionId,
        // A rerun repeats the stored Batch Extraction, including its strategy.
        strategy: batch.strategy,
        sourceDocumentIds: sourceIds,
        force: true,
        method,
      })
      recordBatch(opened)
      if (shown.current === from) openMembers(opened.batchExtraction)
    } catch (error) {
      if (shown.current !== from) return
      const code = extractBatchErrorCode(error)
      if (methodChanged(error)) setMethodConflict(failureText(error, 'Your saved extraction settings changed.'))
      else setRunFailure(failureText(error, 'The Batch Extraction could not be run again.'))
      setRunFailureCode(code)
      if (code === 'invalid_batch_selection') {
        setPinnedBatchSchemaReload((value) => value + 1)
        if (!pendingRefresh.current) setReload((value) => value + 1)
      }
    } finally {
      opening.current = false
      setOpeningBatch(false)
    }
  }

  const openMembers = (batch: BatchExtraction) => {
    setPreparing(null)
    onNavigate({
      kind: 'project',
      projectContextId,
      tab: 'extractions',
      batchExtractionId: batch.batchExtractionId,
    })
  }

  /** The workflow's pilot: the preparation screen on the Current Schema Revision with a small (2-3) Source Document
   *  selection pre-picked, so a researcher can start piloting in one click — still free to change the selection before
   *  running (guided-workflow-phases). */
  const beginPilotExtraction = (revisionId: string | null) =>
    startPreparing('pilot', revisionId, sourceDocumentIds.slice(0, Math.min(3, sourceDocumentIds.length)))

  // A Schema Revision just approved from the document workspace hands off here via `pilotSchemaRevisionId`
  // (guided-pilot-extraction-workflow): open straight into "Pilot Extraction" on that exact Revision. The hand-off
  // usually lands while the project's Source Documents are still loading, so it waits for them instead of being spent
  // on an empty list.
  const hasSourceDocuments = sourceDocumentIds.length > 0
  const handledPilotRevisionId = useRef<string | null>(null)
  useEffect(() => {
    if (!pilotSchemaRevisionId || !hasSourceDocuments) return
    if (handledPilotRevisionId.current === pilotSchemaRevisionId) return
    handledPilotRevisionId.current = pilotSchemaRevisionId
    // A one-shot hand-off from the document workspace's "Approve schema and go to next step".
    beginPilotExtraction(pilotSchemaRevisionId)
    // Only the hand-off id and the documents' arrival should retrigger this;
    // `sourceDocumentIds` just needs to be readable once it fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pilotSchemaRevisionId, hasSourceDocuments])

  const openBatchHasSuccessfulResult = openBatch?.members.some(reviewableMember) ?? false
  // Both screens depend on the list read: a routed Batch Extraction is reached
  // before it has been read, and until then the batch is unknown, not missing.
  const waitingForRoute = !batches.failure && windowRead.routeKey !== routeKey &&
    [openBatchExtractionId, baselineId, targetId].some(id => id && !batchList.some(batch => batch.batchExtractionId === id))
  const batchesUnread = reading(batches) || waitingForRoute ? (
    <p className="py-6 text-center text-xs text-ink-muted" aria-busy="true">
      Loading Batch Extractions…
    </p>
  ) : batches.failure ? (
    <div className="flex flex-col items-center gap-3 py-6 text-center">
      <p className="text-xs text-danger [overflow-wrap:anywhere]" role="alert">
        Could not load Batch Extractions. {batches.failure}
      </p>
      <Button
        onClick={() => {
          setBatches({ value: null, failure: null })
          setReload((attempt) => attempt + 1)
        }}
      >
        Retry
      </Button>
    </div>
  ) : null
  const heading =
    screen === 'history'
      ? 'History'
      : screen === 'prepare'
        ? 'New Batch Extraction'
        : openBatch
          ? stamp(openBatch.createdAt)
          : 'Batch Extraction'
  // The "← Back to history" header reads as a second, conflicting framing on
  // top of the pilot banner below it (which already explains what's
  // happening and offers its own way out), so it's left out entirely here.
  const isPilotPrepare = preparing?.kind === 'pilot'

  /** Opens the batch's review grid (ADR 0041): each document opens from there where its source is needed. */
  const reviewBatch = (batch: BatchExtraction) =>
    onNavigate({ kind: 'project', projectContextId, tab: 'extractions', batchExtractionId: batch.batchExtractionId, view: 'grid' })

  // The approved revision's batch ticks the documents it has no result for yet: completed or reviewed ones keep theirs.
  const prepareCollectionRun = (revisionId: string) => {
    const covered = new Set(coverage.filter(run => run.schemaRevisionId === revisionId && !changedReading(run))
      .map(run => run.sourceDocumentId))
    const left = guidedBatchSourceIds
      ? guidedBatchSourceIds.filter(id => currentSources.has(id))
      : sourceDocumentIds.filter((id) => !covered.has(id))
    startPreparing('batch', revisionId, left.slice(0, BATCH_EXTRACTION_SELECTION_LIMIT))
  }

  // The workflow bar's Next lands here once what it opens has loaded.
  const batchesRead = batches.value !== null
  const handledGuidedRequest = useRef<typeof guidedRequest>(null)
  useEffect(() => {
    if (!guidedRequest) {
      handledGuidedRequest.current = null
      return
    }
    if (handledGuidedRequest.current === guidedRequest) return
    // The batch ticks the documents left, so it waits for the batches too.
    if (guidedRequest === 'pilot' ? !hasSourceDocuments : !batchesRead || (guidedRequest === 'batch' && !hasSourceDocuments)) return
    if (guidedRequest === 'review' && windowRead.reviewRevision !== reviewRevision) return
    handledGuidedRequest.current = guidedRequest
    onGuidedRequestHandled?.()
    const revisionId = summary?.currentSchemaRevisionId ?? null
    // A one-shot hand-off from the workflow bar, like the pilot hand-off above.
    if (guidedRequest === 'pilot') beginPilotExtraction(revisionId)
    else if (guidedRequest === 'batch') {
      if (revisionId) prepareCollectionRun(revisionId)
    } else {
      if (windowRead.reviewTarget) reviewBatch(windowRead.reviewTarget)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      else showHistory()
    }
    // Only a new request, or the data it waits for arriving, should act.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guidedRequest, hasSourceDocuments, batchesRead, reviewRevision, windowRead])

  return (
    <div
      id="project-extractions-panel"
      className="flex flex-col pt-1"
    >
      {!isPilotPrepare && screen !== 'compare' && (
        <div
          className={`flex shrink-0 min-h-10 justify-between gap-3 ${
            screen === 'history'
              ? 'mb-2 items-start pt-4'
              : 'mb-4 items-center border-b border-line pb-3'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            {screen !== 'history' && (
              <button
                className="shrink-0 rounded-md text-xs font-semibold text-ink-muted outline-none hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                type="button"
                disabled={openingBatch}
                onClick={showHistory}
              >
                <span aria-hidden="true">← </span>Back to history
              </button>
            )}
            {screen === 'history' ? (
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-ink">
                  {heading}
                </span>
                <span className="mt-0.5 block text-xs text-ink-faint">
                  View and monitor your Batch Extraction runs.
                </span>
              </span>
            ) : (
              <p className="min-w-0 truncate text-sm font-semibold text-ink" title={heading}>{heading}</p>
            )}
          </div>
          {/* On `prepare` these only reopen the screen already shown. */}
          {screen !== 'prepare' && (
            <div className="flex flex-wrap items-center gap-2">
              {batchList.length >= 2 && (
                <Button
                  variant="secondary"
                  size="md"
                  disabled={openingBatch || checkingOrder}
                  onClick={() => {
                    const { baseline, target } = defaultBatchComparePair(batchList, openBatch?.batchExtractionId)
                    if (!baseline || !target) return
                    onNavigate({
                      kind: 'project',
                      projectContextId,
                      tab: 'extractions',
                      compare: {
                        baselineBatchId: baseline.batchExtractionId,
                        targetBatchId: target.batchExtractionId,
                      },
                    })
                  }}
                >
                  Compare batches
                </Button>
              )}
              <Button
                variant="secondary"
                size="md"
                disabled={openingBatch}
                title="Advanced: choose the template and Source Documents yourself, outside the guided workflow."
                onClick={() => startPreparing('custom', summary?.currentSchemaRevisionId ?? null, sourceDocumentIds)}
              >
                {openingBatch ? (
                  'Opening Batch Extraction…'
                ) : (
                  <>
                    <PlusIcon />
                    Custom Batch Extraction
                  </>
                )}
              </Button>
            </div>
          )}
        </div>
      )}
      {runFailure && (
        <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
          <p className="min-w-0 text-[11px] leading-snug text-danger [overflow-wrap:anywhere]" role="alert">
            {runFailure}
          </p>
          {runFailureCode === 'schema_not_stabilised' && (
            <p className="text-[11px] leading-snug text-ink-muted">
              Approve the template in the chat, then run again.
            </p>
          )}
        </div>
      )}
      {revisedNames.length > 0 && (
        <p role="status" className="mb-3 text-xs leading-snug text-ink-muted [overflow-wrap:anywhere]">
          Inputs changed for {revisedNames.join(', ')} after this batch started. Saved values may come from different templates or models.
        </p>
      )}
      {screen === 'grid' && openBatch && gridBatch && gridBatch.members.length < openBatch.members.length && (
        <p role="status" className="mb-3 text-xs leading-snug text-ink-muted">
          Showing only results for the selected template revision. Choose Back to documents, then Review in grid to see all members.
        </p>
      )}
      {openBatch && changedNames.length > 0 && (
        <p role="status" className="mb-3 text-xs leading-snug text-ink-muted [overflow-wrap:anywhere]">
          This batch uses earlier PDF readings for {changedNames.join(', ')}.{' '}
          {runAgainRefusal === null && <>Run again processes {openBatch.members.length === 1 ? 'this document' : `all ${openBatch.members.length} documents`} using their current readings and may incur new charges.</>}
        </p>
      )}
      {runNotice && (
        <p className="mb-3 shrink-0 text-[11px] leading-snug text-ink-muted [overflow-wrap:anywhere]" role="status">
          {runNotice}
        </p>
      )}

      {screen === 'history' && !batchesUnread && earlierResults.length > 0 && (
        <section className="mb-3 space-y-2 text-xs" aria-label="Earlier results to review">
          <p>These extractions now use a different template revision. Open the document and choose the indicated result in History under Intermediate results.</p>
          {earlierResults.map(({ sourceDocumentId, extractionId, snapshotVersion }) => (
            <Button key={extractionId} size="sm" variant="secondary"
              onClick={() => onNavigate({ kind: 'document', projectContextId, sourceDocumentId, extractionId })}>
              Open {documentName(sourceDocumentId)} · Results {snapshotVersion}
            </Button>
          ))}
        </section>
      )}
      {(screen === 'history' || screen === 'compare') && !batchesUnread && windowRead.hasMore && (
        <div className="mb-3">
          <Button size="sm" variant="secondary" disabled={windowRead.pages < pages} onClick={() => setPages(value => value + 1)}>
            {windowRead.pages < pages ? 'Loading older batches…' : 'Show older batches'}
          </Button>
        </div>
      )}
      <div className="min-h-[430px]">
        {screen === 'history' ? (
          batchesUnread ? (
            batchesUnread
          ) : (
            <BatchExtractionHistory batches={batchList} now={now} onOpen={openMembers} />
          )
        ) : preparing ? (
          <TemplateExit.Provider value={templateExit}>
            <BatchPreparation
              key={preparing.session}
              projectContextId={projectContextId}
              sourceDocuments={sourceDocuments}
              batches={batchList}
              kind={preparing.kind}
              initialSchemaRevisionId={preparing.schemaRevisionId}
              activeTemplateId={activeTemplateId}
              onSelectTemplate={onSelectTemplate}
              initialSelection={preparing.selected}
              saved={saved}
              extractionRecipients={extractionRecipients}
              onCancel={showHistory}
              onOpened={(opened, selectionChanged) => {
                if (selectionChanged) recordBatch(opened)
                else acceptOpenedBatch(preparing.session, opened)
              }}
              onConfirmBatchAction={confirmBatchAction}
            />
          </TemplateExit.Provider>
        ) : screen === 'compare' && openBatchCompare ? (
          batchesUnread ? (
            batchesUnread
          ) : !batchList.some((b) => b.batchExtractionId === openBatchCompare.baselineBatchId) ||
            !batchList.some((b) => b.batchExtractionId === openBatchCompare.targetBatchId) ? (
            <div className="space-y-3 py-6 text-center">
              <p className="text-xs text-ink-muted">
                Those Batch Extractions are no longer listed.
              </p>
              <button
                type="button"
                className="cursor-pointer rounded-md text-xs font-semibold text-ink-muted outline-none hover:text-ink"
                onClick={showHistory}
              >
                <span aria-hidden="true">← </span>Back to Extractions
              </button>
            </div>
          ) : (
            <BatchCompareScreen
              projectContextId={projectContextId}
              batches={batchList}
              linkedBatchIds={windowRead.linkedBatchIds}
              initialBaselineId={openBatchCompare.baselineBatchId}
              initialTargetId={openBatchCompare.targetBatchId}
              documentName={documentName}
              onBack={showHistory}
              onCompareChange={(baselineBatchId, targetBatchId) =>
                onNavigate(
                  {
                    kind: 'project',
                    projectContextId,
                    tab: 'extractions',
                    compare: { baselineBatchId, targetBatchId },
                  },
                  true,
                )
              }
              onCompareDocument={(sourceDocumentId, baselineExtractionId, targetExtractionId, context) =>
                onNavigate({
                  kind: 'document',
                  projectContextId,
                  sourceDocumentId,
                  extractionId: targetExtractionId,
                  ...(context?.targetCut ? { reviewCut: context.targetCut } : {}),
                  fromBatchCompare: openBatchCompare,
                  compare: {
                    mode: 'runs',
                    baselineExtractionId,
                    targetExtractionId,
                    ...(context?.baselineCut ? { baselineCut: context.baselineCut } : {}),
                    ...(context?.targetCut ? { targetCut: context.targetCut } : {}),
                    ...(context?.basis ? { basis: context.basis } : {}),
                  },
                })
              }
            />
          )
        ) : batchesUnread ? (
          batchesUnread
        ) : !openBatch ? (
          <p className="py-6 text-center text-xs text-ink-muted">
            That Batch Extraction is no longer listed.
          </p>
        ) : screen === 'grid' && gridBatch ? (
          <BatchReviewGrid
            key={openBatch.batchExtractionId}
            batch={gridBatch}
            schemaNodes={currentPinnedBatchSchema?.schemaNodes ?? []}
            documentName={documentName}
            onBack={() => onNavigate({ kind: 'project', projectContextId, tab: 'extractions', batchExtractionId: openBatch.batchExtractionId })}
            onOpenMember={(sourceDocumentId, extractionId) =>
              onNavigate({ kind: 'document', projectContextId, sourceDocumentId, extractionId, fromBatchExtractionId: openBatch.batchExtractionId })
            }
            onCompareSuperseded={(sourceDocumentId, extractionId) =>
              onNavigate({
                kind: 'document',
                projectContextId,
                sourceDocumentId,
                compare: {
                  mode: 'runs',
                  baselineExtractionId: extractionId,
                },
                fromBatchExtractionId: openBatch.batchExtractionId,
              })
            }
            onFinalized={() => setReload((value) => value + 1)}
            newest={newest}
          />
        ) : (
          <BatchExtractionMembers
            batch={openBatch}
            now={now}
            pinnedSchemaFailure={currentPinnedBatchSchemaFailure}
            hasSuccessfulResult={openBatchHasSuccessfulResult}
            coverageMessage={
              exportCoverage?.batchExtractionId === openBatch.batchExtractionId
                ? exportCoverage.message
                : null
            }
            opening={openingBatch}
            canRunAgain={saved.state.status === 'ready'}
            runAgainRefusal={runAgainRefusal ?? destinations.unavailableReason ?? null}
            runAgainMethod={
              <SavedMethodSummary saved={saved.state} conflict={methodConflict} recipients={destinations.label}
                method={saved.state.status === 'ready' ? savedMethodFor(saved.state, openBatch.strategy) : null}
                onRefresh={() => { setMethodConflict(null); void saved.refresh() }} />
            }
            documentName={documentName}
            exportSchemaNodes={currentPinnedBatchSchema?.schemaNodes ?? []}
            onExport={exportOpenBatch}
            onRetrySchema={() =>
              setPinnedBatchSchemaReload((value) => value + 1)
            }
            onRunAgain={() => void runOpenBatchAgain(openBatch)}
            onStop={() => void stopOpenBatch(openBatch)}
            stopping={stoppingBatch}
            onResume={
              onResumeBatch && (!canResumeBatch || canResumeBatch(openBatch))
                ? () => void resumeOpenBatch(openBatch)
                : undefined
            }
            resuming={resumingBatch}
            onOpenGridReview={() => {
              setGuidedGrid(null)
              reviewBatch(openBatch)
            }}
            onOpenMember={(sourceDocumentId, extractionId) =>
              onNavigate({
                kind: 'document',
                projectContextId,
                sourceDocumentId,
                extractionId,
                // The document offers its way back here and the pilot round's next member.
                fromBatchExtractionId: openBatch.batchExtractionId,
              })
            }
            newest={newest}
          />
        )}
      </div>
    </div>
  )
}