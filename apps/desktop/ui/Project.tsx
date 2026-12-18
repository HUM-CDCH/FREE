import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { BATCH_EXTRACTION_SELECTION_LIMIT, type BatchExtraction } from '../../studio/shared/batchExtraction.contract'
import { isLiveIngestion, type SourceIngestion } from '../../studio/shared/sourceDocumentIngestion.contract'
import { liveIngestionLabel, parsingSummary, useNow } from '../../studio/src/projectContexts/ingestionEstimate'
import { BatchApiContext, type BatchActionConfirmation } from '../../studio/src/batchApi'
import { DurableApiContext } from '../../studio/src/durableApi'
import { ProjectApiContext } from '../../studio/src/projectApi'
import ProjectSpreadsheetPanel from '../../studio/src/projectContexts/ProjectSpreadsheetPanel'
import BatchExtractionsPanel from '../../studio/src/projectContexts/BatchExtractionsPanel'
import ProjectExportDialog from '../../studio/src/projectContexts/ProjectExportDialog'
import ProjectPageView from '../../studio/src/projectContexts/ProjectPageView'
import ProjectSources from '../../studio/src/projectContexts/ProjectSources'
import ProjectStatusView from '../../studio/src/projectContexts/ProjectStatusView'
import { PdfIcon } from '../../studio/src/projectContexts/projectIcons'
import { SchemaImport, type SchemaImportTarget } from '../../studio/src/SchemaImport'
import SchemaNameEditor from '../../studio/src/SchemaNameEditor'
import SchemaRevisionDiffView from '../../studio/src/SchemaRevisionDiffView'
import SchemaView from '../../studio/src/SchemaView'
import { defaultSchemaName, UNTITLED_SCHEMA_NAME } from '../../studio/src/schemaNames'
import { Button, DeleteDialog, ModalDialog } from '../../studio/src/ui'
import type { NavigableRoute, ProjectResource } from '../../studio/src/projectNavigation'
import {
  extractionSchemaNameLimit,
  type SchemaRevision,
  type SchemaRevisionSummary,
} from '../../studio/shared/schemaRevision.contract'
import { desktopPreviewWorkbook } from './desktopChat.ts'
import {
  createDesktopExtractionSchema,
  deleteDesktopExtractionSchema,
  getDesktopSchemaRevision,
  listDesktopExtractionSchemas,
  listDesktopSchemaRevisions,
  renameDesktopExtractionSchema,
} from './desktopSchema.ts'
import { call } from './native.ts'
import {
  destination,
  errorCodeOf,
  explainDesktopError,
  hasOpenJob,
  stopActiveBatchJobs,
  stoppableActiveBatchJobs,
  useSession,
  type DesktopExtractionSchemaSummary,
  type DesktopJobSummary,
  type DesktopWorkspaceState,
} from './session.ts'

export type ProjectNavLocation = {
  projectId: string
  documentId: string
  navGen: number
}

/**
 * Only apply/open a newly created or imported template if the Project overview stayed mounted,
 * remained on the originating project overview, and the researcher did not cancel creation,
 * switch project tabs, or select another template while creation IPC was running.
 */
export function shouldApplyCreatedTemplate(options: {
  mounted: boolean
  origin: ProjectNavLocation | undefined
  current: ProjectNavLocation | undefined
  startActionGen: number
  currentActionGen: number
  importingSchema?: boolean
}): boolean {
  if (!options.mounted) return false
  if (options.importingSchema) return false
  if (options.currentActionGen !== options.startActionGen) return false
  if (!options.origin || !options.current) return true
  return (
    !options.origin.documentId
    && !options.current.documentId
    && options.current.projectId === options.origin.projectId
    && options.current.navGen === options.origin.navGen
  )
}

type Props = {
  data: DesktopWorkspaceState
  projectId: string
  /** Stable `document.id` of the most recently active tab in this project. */
  activeDocumentId: string | null
  /** Currently selected extraction schema ID across Project and Inspector views. */
  selectedSchemaId?: string | null
  onSelectSchema?: (extractionSchemaId: string | null) => void
  /** Notified immediately when a template is deleted so stale async summaries never re-pin it. */
  onSchemaDeleted?: (extractionSchemaId: string) => void
  openDocument: (documentId: string) => void
  /** Reads the live navigation location so async template creation never overrides newer navigation. */
  getNavLocation?: () => ProjectNavLocation
  /** Opens a template in a document's Template editor. */
  onOpenTemplate: (extractionSchemaId: string, origin?: ProjectNavLocation) => void
  /** Admits a post-approval batch extraction over the pending project PDFs. */
  onRunBatch: (schemaRevisionId: string, sourceRevisionIds: readonly string[]) => Promise<void>
  onStopJob?: (jobId: string) => Promise<unknown>
  onHome: () => void
  onImport: () => void
  onReprocess: (sourceRevisionId: string) => void
  modelControls: ReactNode
  /** Optional custom Runs tab override (omitted in Desktop to mount Studio's real `BatchExtractionsPanel`). */
  runs?: ReactNode
  /** Routed Project tab & batch subview (sources / schemas / extractions / members / grid / compare). */
  resource?: ProjectResource
  onNavigate?: (next: NavigableRoute, replace?: boolean) => void
  onConfirmBatchAction?: (action: BatchActionConfirmation) => Promise<boolean>
  onResumeBatch?: (batch: BatchExtraction) => Promise<void>
  canResumeBatch?: (batch: BatchExtraction) => boolean
  ingestions?: readonly SourceIngestion[]
  onRetryIngestion?: (workflowId: string) => Promise<void>
  onDismissIngestion?: (workflowId: string) => Promise<void>
  onDeleteSource?: (sourceDocumentId: string) => Promise<void>
  onDownloadSource?: (sourceDocumentId: string, name: string) => Promise<void>
}

/** Derives a workbook/source default template name without double-stripping extensions, clamping safely at 512 chars. */
export function desktopImportedSchemaName(workbookName: string): string {
  const stem = workbookName.replace(/\.[^./\\]+$/, '').trim()
  if (stem.length <= extractionSchemaNameLimit) {
    return defaultSchemaName(workbookName)
  }
  const clamped = stem.slice(0, extractionSchemaNameLimit).trim()
  return clamped || UNTITLED_SCHEMA_NAME
}

export type DefaultTemplateHints = {
  /** Authoritative default template ID from backend `directory()` summary when available. */
  defaultExtractionSchemaId?: string | null
  /** Authoritative default template head revision ID from `project.summary.currentSchemaRevisionId`. */
  currentSchemaRevisionId?: string | null
  /** Optional reviewed-latest schema IDs from `project.schemaSummaries`. */
  reviewedSchemaIds?: ReadonlySet<string>
  /** Optional workspace jobs used to detect reviewed latest revisions when summary hints are absent. */
  jobs?: readonly DesktopJobSummary[]
}

/** Extracts default-template selection hints from workspace project summaries so Project & Inspector match Home. */
export function defaultTemplateHintsForProject(
  data: Pick<DesktopWorkspaceState, 'jobs'> & {
    projects?: DesktopWorkspaceState['projects']
  },
  projectId?: string | null,
): DefaultTemplateHints {
  const project = projectId ? data.projects?.find(p => p.id === projectId) : undefined
  const summary = project?.summary as
    | (DesktopWorkspaceState['projects'][number]['summary'] & { defaultExtractionSchemaId?: string | null })
    | undefined
  const schemaSummaries = (
    project as { schemaSummaries?: ReadonlyArray<{ extractionSchemaId: string; reviewed?: boolean }> } | undefined
  )?.schemaSummaries
  const reviewedSchemaIds = schemaSummaries
    ? new Set(schemaSummaries.filter(s => s.reviewed).map(s => s.extractionSchemaId))
    : undefined
  return {
    defaultExtractionSchemaId: summary?.defaultExtractionSchemaId ?? null,
    currentSchemaRevisionId: summary?.currentSchemaRevisionId ?? null,
    reviewedSchemaIds,
    jobs: data.jobs,
  }
}

/**
 * Resolves the active template for project-level status and batch extraction.
 * Honors explicit researcher selection first; otherwise matches Home (`directory.ts`) priority:
 * authoritative default template / head revision -> latest approved template -> reviewed draft ready
 * for approval -> newest untouched draft.
 */
export function resolveSelectedProjectTemplate(
  schemas: readonly DesktopExtractionSchemaSummary[],
  selectedSchemaId: string | null | undefined,
  hints?: DefaultTemplateHints | null,
): DesktopExtractionSchemaSummary | null {
  if (selectedSchemaId) {
    const matched = schemas.find(item => item.id === selectedSchemaId)
    if (matched) return matched
  }
  if (hints?.defaultExtractionSchemaId) {
    const matched = schemas.find(item => item.id === hints.defaultExtractionSchemaId)
    if (matched) return matched
  }
  if (hints?.currentSchemaRevisionId) {
    const matched = schemas.find(item => item.latestRevisionId === hints.currentSchemaRevisionId)
    if (matched) return matched
  }
  const isReviewed = (schema: DesktopExtractionSchemaSummary): boolean => {
    if (hints?.reviewedSchemaIds?.has(schema.id)) return true
    if (!schema.latestStabilisedAt && schema.hasStabilisedRevision) return true
    if (schema.latestRevisionId && hints?.jobs) {
      return hints.jobs.some(
        job =>
          job.state === 'complete'
          && job.version > 0
          && Boolean(job.reviewed)
          && job.inputs.schemaRevisionId === schema.latestRevisionId,
      )
    }
    return false
  }
  const rank = (schema: DesktopExtractionSchemaSummary) =>
    schema.latestStabilisedAt ? 2 : isReviewed(schema) ? 1 : 0
  const compareRevisionRecency = (
    left: DesktopExtractionSchemaSummary,
    right: DesktopExtractionSchemaSummary,
  ): number => {
    const leftOrd = left.latestRevisionOrdinal
    const rightOrd = right.latestRevisionOrdinal
    if (typeof leftOrd === 'number' && typeof rightOrd === 'number' && leftOrd !== rightOrd) {
      return leftOrd - rightOrd
    }
    const leftTime = left.latestRevisionCreatedAt ?? left.latestCreatedAt ?? left.createdAt
    const rightTime = right.latestRevisionCreatedAt ?? right.latestCreatedAt ?? right.createdAt
    if (leftTime !== rightTime) return leftTime > rightTime ? 1 : -1
    return 0
  }
  let chosen: DesktopExtractionSchemaSummary | null = null
  for (const schema of schemas) {
    if (!chosen) {
      chosen = schema
      continue
    }
    const rNew = rank(schema)
    const rCur = rank(chosen)
    if (rNew !== rCur) {
      if (rNew > rCur) chosen = schema
      continue
    }
    if (schema.latestStabilisedAt && chosen.latestStabilisedAt && schema.latestStabilisedAt !== chosen.latestStabilisedAt) {
      if (schema.latestStabilisedAt > chosen.latestStabilisedAt) chosen = schema
      continue
    }
    if (compareRevisionRecency(schema, chosen) > 0) {
      chosen = schema
    }
  }
  return chosen
}

type ProjectSummary = DesktopWorkspaceState['projects'][number]['summary']

/** Projects the project-level status summary for the chosen/active template in multi-template projects. */
export function projectSummaryForTemplate(
  baseSummary: ProjectSummary,
  data: Pick<DesktopWorkspaceState, 'sources' | 'jobs'> & { schemas?: DesktopWorkspaceState['schemas'] },
  selectedSchema: DesktopExtractionSchemaSummary | null,
): ProjectSummary {
  if (!selectedSchema) return baseSummary
  const currentSchemaRevisionId = selectedSchema.latestRevisionId
  const schemaStabilised = Boolean(selectedSchema.latestStabilisedAt)
  const templateRevisionIds = new Set<string>()
  if (currentSchemaRevisionId) templateRevisionIds.add(currentSchemaRevisionId)
  for (const rev of data.schemas ?? []) {
    if ((rev.extractionSchemaId ?? rev.id) === selectedSchema.id) {
      templateRevisionIds.add(rev.id)
    }
  }
  const templateJobs = data.jobs.filter(job =>
    job.extractionSchemaId != null
      ? job.extractionSchemaId === selectedSchema.id
      : templateRevisionIds.has(job.inputs.schemaRevisionId),
  )
  const currentSchemaRevisionReviewed = Boolean(
    (!schemaStabilised && selectedSchema.hasStabilisedRevision)
    || (
      currentSchemaRevisionId
      && templateJobs.some(
        job =>
          job.state === 'complete'
          && job.version > 0
          && Boolean(job.reviewed)
          && job.inputs.schemaRevisionId === currentSchemaRevisionId,
      )
    ),
  )
  let pendingCount = 0
  let extractedSourceDocumentCount = 0
  let reviewedSourceDocumentCount = 0
  for (const source of data.sources) {
    // Inspect only the document's newest extraction for this template (matching chatGuide's review queue
    // and ADR 0041 remaining-PDF batch calculation): a newer extraction under an unrelated template B
    // must never invalidate PDF 1's completed extraction under template A.
    const latestTemplateJob = templateJobs.find(job => job.documentId === source.documentId)
    const upToDate = Boolean(
      currentSchemaRevisionId
      && latestTemplateJob?.state === 'complete'
      && latestTemplateJob.inputs.sourceRevisionId === source.id
      && latestTemplateJob.inputs.schemaRevisionId === currentSchemaRevisionId,
    )
    if (!upToDate) pendingCount += 1

    const templateDone = latestTemplateJob && (
      (latestTemplateJob.state === 'complete' && latestTemplateJob.version > 0)
      || (latestTemplateJob.state === 'stopped' && latestTemplateJob.version > 0 && Boolean(latestTemplateJob.reviewed))
    )
      ? latestTemplateJob
      : undefined
    if (templateDone) {
      // Match chatGuide's review queue: an unreviewed single extraction from a superseded revision of
      // the template must be re-run rather than counted as a pending trial review (which would suppress
      // the current revision's pilot picker).
      const staleUnreviewedSingle =
        templateDone.inputs.mode === 'single'
        && !templateDone.reviewed
        && templateDone.inputs.schemaRevisionId !== currentSchemaRevisionId
      if (!staleUnreviewedSingle) {
        extractedSourceDocumentCount += 1
        if (templateDone.reviewed) reviewedSourceDocumentCount += 1
      }
    }
  }
  let phase: ProjectSummary['phase'] = baseSummary.phase
  if (data.sources.length === 0) {
    phase = 'upload'
  } else if (!currentSchemaRevisionId) {
    phase = 'schema'
  } else if (!schemaStabilised) {
    phase = currentSchemaRevisionReviewed ? 'approve' : 'pilot'
  } else {
    phase = pendingCount > 0 ? 'batch' : 'review'
  }
  return {
    ...baseSummary,
    phase,
    extractionCount: templateJobs.length,
    extractedSourceDocumentCount,
    reviewedSourceDocumentCount,
    currentSchemaRevisionId,
    schemaStabilised,
    currentSchemaRevisionReviewed,
    pendingExtractionSourceDocumentCount: pendingCount,
  }
}

/**
 * Resolves the template list for the Project view without letting a stale tab-scoped
 * `fetchedSchemas` cache shadow fresher `data.extractionSchemas` after import/creation.
 */
export function resolveProjectSchemaList(
  data: DesktopWorkspaceState,
  projectId: string,
  fetchedSchemas: {
    projectId: string
    sourceRef: DesktopWorkspaceState['extractionSchemas']
    list: DesktopExtractionSchemaSummary[]
  } | null,
): DesktopExtractionSchemaSummary[] {
  if (fetchedSchemas && fetchedSchemas.projectId === projectId && fetchedSchemas.sourceRef === data.extractionSchemas) {
    return fetchedSchemas.list
  }
  return fallbackSchemaSummaries(data, projectId)
}

export function pendingExtractSource(
  data: Pick<DesktopWorkspaceState, 'sources' | 'schemas' | 'jobs'>,
  activeDocumentId: string | null,
) {
  const current = data.sources.find(s => s.documentId === activeDocumentId || s.id === activeDocumentId) ?? data.sources[0]
  // The first document the current template has not extracted yet (its newest extraction decides), else the current one.
  const template = data.schemas.at(-1)?.id
  return data.sources.find(s => {
    if (hasOpenJob(data.jobs, s.id)) return false
    const newest = data.jobs.find(j => j.documentId === s.documentId)
    return newest?.state !== 'complete' || newest.inputs.sourceRevisionId !== s.id || newest.inputs.schemaRevisionId !== template
  }) ?? (current && !hasOpenJob(data.jobs, current.id) ? current : undefined)
}

/**
 * Returns every project PDF that still needs batch extraction on the approved `schemaRevisionId`
 * (excluding PDFs that already have a non-terminal extraction open), inspecting each PDF's newest
 * extraction belonging to the selected template rather than unrelated templates.
 */
export function pendingBatchSources(
  data: Pick<DesktopWorkspaceState, 'sources' | 'jobs'> & {
    schemas?: DesktopWorkspaceState['schemas']
    extractionSchemas?: DesktopWorkspaceState['extractionSchemas']
  },
  schemaRevisionId: string | null,
  extractionSchemaId?: string | null,
) {
  if (!schemaRevisionId) return []
  const resolvedSchemaId =
    extractionSchemaId
    ?? data.schemas?.find(s => s.id === schemaRevisionId)?.extractionSchemaId
    ?? data.extractionSchemas?.find(s => s.latestRevisionId === schemaRevisionId)?.id
    ?? null
  const templateRevisionIds = new Set<string>([schemaRevisionId])
  if (resolvedSchemaId) {
    for (const rev of data.schemas ?? []) {
      if ((rev.extractionSchemaId ?? rev.id) === resolvedSchemaId) {
        templateRevisionIds.add(rev.id)
      }
    }
  }
  const templateJobs = resolvedSchemaId
    ? data.jobs.filter(job =>
        job.extractionSchemaId != null
          ? job.extractionSchemaId === resolvedSchemaId
          : templateRevisionIds.has(job.inputs.schemaRevisionId),
      )
    : data.jobs.filter(job => job.inputs.schemaRevisionId === schemaRevisionId)
  return data.sources.filter(source => {
    if (hasOpenJob(data.jobs, source.id)) return false
    const latestTemplateJob = templateJobs.find(job => job.documentId === source.documentId)
    return (
      latestTemplateJob?.state !== 'complete'
      || latestTemplateJob.inputs.sourceRevisionId !== source.id
      || latestTemplateJob.inputs.schemaRevisionId !== schemaRevisionId
    )
  })
}

/** Caps project-level Run extraction submissions to the 50-document batch limit. */
export function sliceBatchRunSources<T>(sources: readonly T[]): T[] {
  return sources.slice(0, BATCH_EXTRACTION_SELECTION_LIMIT)
}

type SchemaHistoryState =
  | { status: 'loading' }
  | { status: 'ready'; revisions: SchemaRevisionSummary[] }
  | { status: 'error'; message: string }

function SchemaFieldsPreviewDialog({
  schemaRevisionId,
  schemaName,
  onDismiss,
  returnFocusRef,
}: {
  schemaRevisionId: string
  schemaName: string
  onDismiss: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; revision: SchemaRevision }
    | { status: 'error'; message: string }
  >({ status: 'loading' })

  useEffect(() => {
    let active = true
    getDesktopSchemaRevision(schemaRevisionId).then(
      revision => { if (active) setState({ status: 'ready', revision }) },
      error => {
        if (active) setState({ status: 'error', message: explainDesktopError(error) })
      },
    )
    return () => { active = false }
  }, [schemaRevisionId])

  return (
    <ModalDialog
      className="m-auto flex h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
      labelledBy={titleId}
      initialFocusRef={closeRef}
      returnFocusRef={returnFocusRef}
      onDismiss={onDismiss}
    >
      <div className="flex shrink-0 items-center justify-between gap-2">
        <h2 id={titleId} className="min-w-0 text-sm font-bold text-ink [overflow-wrap:anywhere]">
          {schemaName} — fields
        </h2>
        <Button ref={closeRef} size="sm" className="shrink-0" onClick={onDismiss}>
          Close
        </Button>
      </div>
      <div className="mt-3 min-h-0 flex-1 overflow-hidden rounded-md border border-line bg-surface">
        {state.status === 'loading' && (
          <p className="p-4 text-xs text-ink-muted" aria-busy="true">
            Loading fields…
          </p>
        )}
        {state.status === 'error' && (
          <p className="p-4 text-xs text-danger [overflow-wrap:anywhere]" role="alert">
            {state.message}
          </p>
        )}
        {state.status === 'ready' && (
          <SchemaView definition={state.revision} recordScope={state.revision.recordScope} />
        )}
      </div>
    </ModalDialog>
  )
}

function fallbackSchemaSummaries(
  data: DesktopWorkspaceState,
  projectId: string,
): DesktopExtractionSchemaSummary[] {
  if (data.extractionSchemas) return data.extractionSchemas
  const latest = data.schemas.at(-1)
  if (!latest) return []
  const def = latest.definition as { schemaNodes?: unknown[] } | undefined
  const createdAt = latest.createdAt ?? new Date(0).toISOString()
  return [{
    id: latest.extractionSchemaId ?? latest.id,
    projectContextId: projectId,
    name: 'Extraction Template',
    createdAt,
    latestRevisionId: latest.id,
    latestRevisionNumber: latest.revisionNumber ?? data.schemas.length,
    latestOrigin: latest.origin ?? 'researcher-edit',
    latestSummary: latest.summary ?? 'Template revision',
    latestCreatedAt: createdAt,
    latestStabilisedAt: latest.stabilisedAt ?? (latest.approved ? createdAt : null),
    latestFieldCount: Array.isArray(def?.schemaNodes) ? def.schemaNodes.length : 0,
    hasStabilisedRevision: data.schemas.some(s => s.approved || !!s.stabilisedAt),
    extractionCount: data.jobs.length,
  }]
}

export default function Project({
  data,
  projectId,
  activeDocumentId,
  selectedSchemaId,
  onSelectSchema,
  onSchemaDeleted,
  openDocument,
  getNavLocation,
  onOpenTemplate,
  onRunBatch,
  onStopJob,
  onHome,
  onImport,
  onReprocess,
  modelControls,
  runs,
  resource,
  onNavigate,
  onConfirmBatchAction,
  onResumeBatch,
  canResumeBatch,
  ingestions = [],
  onRetryIngestion,
  onDismissIngestion,
  onDeleteSource,
  onDownloadSource,
}: Props) {
  const { work, refresh, connect } = useSession()
  const projectApi = useContext(ProjectApiContext)
  const batchApi = useContext(BatchApiContext)
  const durableApi = useContext(DurableApiContext)
  const mountedRef = useRef(true)
  const templateActionGenRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [internalTab, setInternalTab] = useState<ProjectResource['tab']>('sources')
  const activeResource: ProjectResource = resource ?? { tab: internalTab }
  const tab = activeResource.tab
  const handleTabChange = (nextTab: ProjectResource['tab']) => {
    templateActionGenRef.current += 1
    if (onNavigate) {
      onNavigate({ kind: 'project', projectContextId: projectId, tab: nextTab })
    } else {
      setInternalTab(nextTab)
    }
  }
  const [guidedRequest, setGuidedRequest] = useState<'pilot' | 'batch' | 'review' | null>(null)
  const [exportingProject, setExportingProject] = useState(false)
  const exportButtonRef = useRef<HTMLButtonElement>(null)
  const [deletingSource, setDeletingSource] = useState<{ sourceDocumentId: string; name: string } | null>(null)
  const deleteSourceReturnFocus = useRef<HTMLElement | null>(null)
  const [downloadFailure, setDownloadFailure] = useState<string | null>(null)
  const [retryingIngestions, setRetryingIngestions] = useState<ReadonlySet<string>>(() => new Set())
  const [ingestionActionError, setIngestionActionError] = useState<string | null>(null)
  const [uncontrolledSchemaId, setUncontrolledSchemaId] = useState<string | null>(null)
  const effectiveSelectedSchemaId = selectedSchemaId !== undefined ? selectedSchemaId : uncontrolledSchemaId
  const selectSchema = (id: string | null) => {
    if (selectedSchemaId === undefined) setUncontrolledSchemaId(id)
    onSelectSchema?.(id)
  }
  const selectSchemaByUser = (id: string | null) => {
    templateActionGenRef.current += 1
    selectSchema(id)
  }
  const runsTrigger = useRef<HTMLButtonElement>(null)
  const schemaActionReturnFocus = useRef<HTMLElement>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [stoppingBatch, setStoppingBatch] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)

  const [fetchedSchemas, setFetchedSchemas] = useState<{
    projectId: string
    sourceRef: DesktopWorkspaceState['extractionSchemas']
    list: DesktopExtractionSchemaSummary[]
  } | null>(null)
  const [schemaLoadError, setSchemaLoadError] = useState<string | null>(null)
  const [schemaVersion, setSchemaVersion] = useState(0)
  const [expandedHistory, setExpandedHistory] = useState<ReadonlySet<string>>(() => new Set())
  const [schemaHistory, setSchemaHistory] = useState<Record<string, SchemaHistoryState>>({})
  const [previewingSchema, setPreviewingSchema] = useState<{ schemaRevisionId: string; name: string } | null>(null)
  const [comparingSchema, setComparingSchema] = useState<{
    extractionSchemaId: string
    revisions: readonly SchemaRevisionSummary[]
    fromRevisionId: string
    toRevisionId: string
  } | null>(null)
  const [deletingSchema, setDeletingSchema] = useState<{ id: string; name: string } | null>(null)
  const [codebookOpen, setCodebookOpen] = useState(false)
  const codebookOpenRef = useRef(false)
  codebookOpenRef.current = codebookOpen
  const [creatingTemplate, setCreatingTemplate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [creatingBusy, setCreatingBusy] = useState(false)

  const previewWorkbook = useMemo(() => desktopPreviewWorkbook(), [])

  useEffect(() => {
    if (tab !== 'schemas') return
    let active = true
    const sourceRef = data.extractionSchemas
    setSchemaLoadError(null)
    listDesktopExtractionSchemas(projectId).then(
      list => {
        if (active) setFetchedSchemas({ projectId, sourceRef, list })
      },
      error => {
        if (!active) return
        // Pre-Wave-2 backends may not register listExtractionSchemas yet: keep fallback summaries quietly.
        if (errorCodeOf(error) === 'invalid_request') return
        setSchemaLoadError(explainDesktopError(error))
      },
    )
    return () => { active = false }
  }, [projectId, tab, schemaVersion, data.extractionSchemas, data.schemas.length])

  const handleGuidedRequestHandled = useCallback(() => {
    setGuidedRequest(null)
  }, [])
  const handleBatchProgressChange = useCallback(() => {
    refresh?.()
  }, [refresh])

  const project = data.projects.find(p => p.id === projectId)
  if (!project) return null
  const current = data.sources.find(s => s.documentId === activeDocumentId || s.id === activeDocumentId) ?? data.sources[0]
  const extractTarget = destination(data, 'extract')
  const schemas = resolveProjectSchemaList(data, projectId, fetchedSchemas)
  const activeSchema = resolveSelectedProjectTemplate(
    schemas,
    effectiveSelectedSchemaId,
    defaultTemplateHintsForProject(data, projectId),
  )
  const effectiveSummary = projectSummaryForTemplate(project.summary, data, activeSchema)
  const approvedRevisionId = effectiveSummary.schemaStabilised ? effectiveSummary.currentSchemaRevisionId : null
  const batchSources = pendingBatchSources(data, approvedRevisionId, activeSchema?.id ?? null)
  const activeBatchJobs = stoppableActiveBatchJobs(data.jobs)

  async function startBatch() {
    if (batchBusy || !approvedRevisionId || !batchSources.length) return
    const batchSlice = sliceBatchRunSources(batchSources)
    setBatchBusy(true)
    setBatchError(null)
    try {
      await onRunBatch(approvedRevisionId, batchSlice.map(s => s.id))
      showRuns()
    } catch (reason) {
      setBatchError(explainDesktopError(reason))
    } finally {
      setBatchBusy(false)
    }
  }

  async function stopProjectBatch() {
    if (stoppingBatch || activeBatchJobs.length === 0) return
    setStoppingBatch(true)
    setBatchError(null)
    try {
      await stopActiveBatchJobs(data.jobs, onStopJob ?? (id => call('control', { id, intent: 'STOP' })))
    } catch (reason) {
      setBatchError(explainDesktopError(reason))
    } finally {
      refresh?.()
      setStoppingBatch(false)
    }
  }

  async function write(name?: string) {
    const saved = name === undefined
      ? await work('Deleting project…', () => call('deleteProject', { id: projectId }))
      : await work('Renaming project…', () => call('renameProject', { id: projectId, name }))
    return saved ? null : { message: 'Could not save your changes. Try again.' }
  }

  function showRuns(nextGuided: 'pilot' | 'batch' | 'review' | null = null) {
    if (nextGuided) setGuidedRequest(nextGuided)
    handleTabChange('extractions')
    runsTrigger.current?.focus()
    requestAnimationFrame(() => runsTrigger.current?.scrollIntoView({ block: 'start' }))
  }

  async function handleDownloadSource(sourceDocumentId: string, name: string) {
    setDownloadFailure(null)
    try {
      if (onDownloadSource) {
        await onDownloadSource(sourceDocumentId, name)
      } else if (projectApi) {
        await projectApi.downloadSource(projectId, sourceDocumentId, name)
      }
    } catch (reason) {
      if (mountedRef.current) setDownloadFailure(explainDesktopError(reason))
    }
  }

  async function handleRetryIngestionRow(workflowId: string) {
    if (retryingIngestions.has(workflowId)) return
    setIngestionActionError(null)
    setRetryingIngestions(current => new Set(current).add(workflowId))
    try {
      if (onRetryIngestion) await onRetryIngestion(workflowId)
      else if (projectApi) await projectApi.retrySourceIngestion(projectId, workflowId)
    } catch (reason) {
      if (mountedRef.current) setIngestionActionError(explainDesktopError(reason))
    } finally {
      if (mountedRef.current) {
        setRetryingIngestions(current => {
          const next = new Set(current)
          next.delete(workflowId)
          return next
        })
      }
    }
  }

  async function handleDismissIngestionRow(workflowId: string) {
    setIngestionActionError(null)
    try {
      if (onDismissIngestion) await onDismissIngestion(workflowId)
      else if (projectApi) await projectApi.dismissSourceIngestion(projectId, workflowId)
    } catch (reason) {
      if (mountedRef.current) setIngestionActionError(explainDesktopError(reason))
    }
  }

  function toggleSchemaHistory(extractionSchemaId: string) {
    setExpandedHistory(current => {
      const next = new Set(current)
      if (next.has(extractionSchemaId)) next.delete(extractionSchemaId)
      else next.add(extractionSchemaId)
      return next
    })
    const loaded = schemaHistory[extractionSchemaId]
    if (loaded && loaded.status !== 'error') return
    setSchemaHistory(current => ({ ...current, [extractionSchemaId]: { status: 'loading' } }))
    listDesktopSchemaRevisions(extractionSchemaId, call, 50).then(
      revisions => {
        setSchemaHistory(current => ({ ...current, [extractionSchemaId]: { status: 'ready', revisions } }))
      },
      error => {
        setSchemaHistory(current => ({
          ...current,
          [extractionSchemaId]: { status: 'error', message: explainDesktopError(error) },
        }))
      },
    )
  }

  const codebookTarget: SchemaImportTarget = {
    operationScope: () => ({ projectContextId: projectId, extractionSchemaId: null }),
    snapshot: () => ({ draftVersion: 0, extractionSchemaId: null }),
    async confirmDefinition(definition, workbookName) {
      const origin = getNavLocation?.()
      const startActionGen = templateActionGenRef.current
      const created = await createDesktopExtractionSchema({
        projectId,
        name: desktopImportedSchemaName(workbookName),
        origin: 'researcher-edit',
        summary: 'Imported from Excel codebook',
        definition: { ...definition, recordScope: null },
      })
      refresh?.()
      if (!shouldApplyCreatedTemplate({
        mounted: mountedRef.current,
        origin,
        current: getNavLocation?.(),
        startActionGen,
        currentActionGen: templateActionGenRef.current,
      })) return
      setFetchedSchemas(null)
      selectSchema(created.extractionSchemaId)
      setSchemaVersion(v => v + 1)
    },
  }

  async function handleCreateTemplate(event: React.FormEvent) {
    event.preventDefault()
    const trimmedName = newName.trim()
    const trimmedDescription = newDescription.trim() || 'One extracted record.'
    if (!trimmedName || creatingBusy) return
    const origin = getNavLocation?.()
    const startActionGen = templateActionGenRef.current
    setCreatingBusy(true)
    setCreateError(null)
    try {
      const created = await createDesktopExtractionSchema({
        projectId,
        name: trimmedName,
        origin: 'researcher-edit',
        summary: 'Created blank template',
        definition: { recordDescription: trimmedDescription, schemaNodes: [], recordScope: null },
      })
      refresh?.()
      if (!shouldApplyCreatedTemplate({
        mounted: mountedRef.current,
        origin,
        current: getNavLocation?.(),
        startActionGen,
        currentActionGen: templateActionGenRef.current,
        importingSchema: codebookOpenRef.current,
      })) return
      setCreatingTemplate(false)
      setNewName('')
      setNewDescription('')
      setFetchedSchemas(null)
      selectSchema(created.extractionSchemaId)
      setSchemaVersion(v => v + 1)
      if (data.sources.length > 0) onOpenTemplate(created.extractionSchemaId, origin)
    } catch (error) {
      if (mountedRef.current) setCreateError(explainDesktopError(error))
    } finally {
      if (mountedRef.current) setCreatingBusy(false)
    }
  }

  const templatesContent = (
    <>
      <section className="-mx-3 -mt-3 mb-6 space-y-2 rounded-md border-b border-line px-3 pb-6 pt-3" aria-label="Your templates">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold text-ink">Your templates</h2>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              templateActionGenRef.current += 1
              setCreateError(null)
              setCreatingTemplate(open => !open)
            }}
          >
            {creatingTemplate ? 'Cancel' : 'New template'}
          </Button>
        </div>

        {creatingTemplate && (
          <form onSubmit={handleCreateTemplate} className="space-y-2 rounded-md border border-line bg-surface p-3 text-compact">
            <label className="block space-y-1">
              <span className="font-semibold text-ink">Template name</span>
              <input
                type="text"
                required
                maxLength={extractionSchemaNameLimit}
                value={newName}
                onChange={event => setNewName(event.target.value)}
                placeholder="e.g. Correspondence records"
                className="w-full rounded-control border border-line bg-canvas px-2 py-1 text-secondary text-ink outline-none focus-visible:border-accent"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold text-ink">What one record is</span>
              <input
                type="text"
                maxLength={1000}
                value={newDescription}
                onChange={event => setNewDescription(event.target.value)}
                placeholder="Describe one extracted record…"
                className="w-full rounded-control border border-line bg-canvas px-2 py-1 text-secondary text-ink outline-none focus-visible:border-accent"
              />
            </label>
            {createError && <p role="alert" className="text-danger">{createError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" disabled={creatingBusy} onClick={() => {
                templateActionGenRef.current += 1
                setCreatingTemplate(false)
              }}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="positive" disabled={creatingBusy || !newName.trim()}>
                {creatingBusy ? 'Creating…' : 'Create template'}
              </Button>
            </div>
          </form>
        )}

        {schemaLoadError && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-compact text-danger" role="alert">
            <span>{schemaLoadError}</span>
            <Button size="sm" onClick={() => setSchemaVersion(v => v + 1)}>Retry</Button>
          </div>
        )}

        {schemas.length === 0 ? (
          <p className="text-[11px] text-ink-faint">
            No templates yet. Ask the chat in a document, choose several sources in Runs &amp; exports,
            or use an Excel codebook or a spreadsheet of examples below.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {schemas.map(schema => {
              const updatedAt = schema.latestCreatedAt ?? schema.createdAt
              const expanded = expandedHistory.has(schema.id)
              const history = schemaHistory[schema.id]
              const orderedRevisions = history?.status === 'ready'
                ? [...history.revisions].sort((a, b) => b.revisionNumber - a.revisionNumber)
                : []
              const latestRevision = orderedRevisions[0]
              const previousRevision = orderedRevisions[1]
              const isSelected = activeSchema?.id === schema.id
              return (
                <li className="px-1 py-3" key={schema.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <SchemaNameEditor
                        name={schema.name}
                        className="text-xs font-semibold text-ink"
                        onSubmit={async name => {
                          try {
                            const renamed = await renameDesktopExtractionSchema(schema.id, name)
                            setFetchedSchemas(curr =>
                              curr?.projectId === projectId
                                ? {
                                    ...curr,
                                    list: curr.list.map(item => item.id === renamed.id ? { ...item, name: renamed.name } : item),
                                  }
                                : curr,
                            )
                            refresh?.()
                            return null
                          } catch (error) {
                            return explainDesktopError(error)
                          }
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isSelected && schemas.length > 1 && (
                        <span className="rounded-full bg-surface-muted px-1.5 py-0.5 text-[9.5px] font-semibold text-ink">
                          Active
                        </span>
                      )}
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold ${
                          schema.latestStabilisedAt
                            ? 'bg-green/10 text-green'
                            : 'bg-accent-soft text-accent'
                        }`}
                      >
                        {schema.latestStabilisedAt ? 'Approved' : 'Not approved yet'}
                      </span>
                    </div>
                  </div>
                  <dl className="mt-1 flex flex-wrap gap-3 text-[11px] text-ink-faint">
                    <div>
                      <dt className="sr-only">Current version</dt>
                      <dd>
                        {schema.latestRevisionNumber
                          ? `Current version ${schema.latestRevisionNumber}`
                          : 'No current version'}
                      </dd>
                    </div>
                    <div>
                      <dt className="sr-only">Fields</dt>
                      <dd>{schema.latestFieldCount} {schema.latestFieldCount === 1 ? 'field' : 'fields'}</dd>
                    </div>
                    <div>
                      <dt className="sr-only">Updated</dt>
                      <dd>
                        <time dateTime={updatedAt}>
                          Updated {new Date(updatedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                        </time>
                      </dd>
                    </div>
                  </dl>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3">
                    {schemas.length > 1 && !isSelected && (
                      <button
                        type="button"
                        onClick={() => selectSchemaByUser(schema.id)}
                        className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
                      >
                        Select
                      </button>
                    )}
                    {data.sources.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          selectSchemaByUser(schema.id)
                          onOpenTemplate(schema.id)
                        }}
                        className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
                      >
                        Open
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleSchemaHistory(schema.id)}
                      aria-expanded={expanded}
                      className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
                    >
                      {expanded ? 'Hide version history' : 'Show version history'}
                    </button>
                    {schema.latestRevisionId && (
                      <button
                        type="button"
                        onClick={event => {
                          schemaActionReturnFocus.current = event.currentTarget
                          setPreviewingSchema({
                            schemaRevisionId: schema.latestRevisionId!,
                            name: schema.name,
                          })
                        }}
                        className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
                      >
                        View fields
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={event => {
                        schemaActionReturnFocus.current = event.currentTarget
                        setDeletingSchema({ id: schema.id, name: schema.name })
                      }}
                      className="cursor-pointer text-[11px] font-semibold text-danger hover:underline"
                    >
                      Delete
                    </button>
                  </div>
                  {expanded && (
                    <div className="mt-2 rounded-md border border-line bg-ink/[0.02] p-2">
                      {!history || history.status === 'loading' ? (
                        <p className="text-[11px] text-ink-muted" aria-busy="true">
                          Loading versions…
                        </p>
                      ) : history.status === 'error' ? (
                        <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
                          {history.message}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {latestRevision && previousRevision && (
                            <div className="flex items-center justify-end">
                              <button
                                type="button"
                                onClick={event => {
                                  schemaActionReturnFocus.current = event.currentTarget
                                  setComparingSchema({
                                    extractionSchemaId: schema.id,
                                    revisions: history.revisions,
                                    fromRevisionId: previousRevision.schemaRevisionId,
                                    toRevisionId: latestRevision.schemaRevisionId,
                                  })
                                }}
                                className="cursor-pointer rounded-sm text-[11px] font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent/40"
                              >
                                Compare revisions
                              </button>
                            </div>
                          )}
                          <ul className="space-y-1.5">
                            {orderedRevisions.map(revision => (
                              <li key={revision.schemaRevisionId} className="flex items-center justify-between gap-2 text-[11px]">
                                <span>
                                  <span className="font-semibold text-ink">v{revision.revisionNumber}</span>{' '}
                                  <span className="text-ink-muted">
                                    {new Date(revision.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
                                  </span>
                                  {revision.summary && <span className="text-ink-faint"> · {revision.summary}</span>}
                                </span>
                                <div className="flex items-center gap-2">
                                  {latestRevision && revision.schemaRevisionId !== latestRevision.schemaRevisionId && (
                                    <button
                                      type="button"
                                      aria-label={`Compare v${revision.revisionNumber} with v${latestRevision.revisionNumber}`}
                                      onClick={event => {
                                        schemaActionReturnFocus.current = event.currentTarget
                                        setComparingSchema({
                                          extractionSchemaId: schema.id,
                                          revisions: history.revisions,
                                          fromRevisionId: revision.schemaRevisionId,
                                          toRevisionId: latestRevision.schemaRevisionId,
                                        })
                                      }}
                                      className="cursor-pointer rounded-sm text-[11px] font-medium text-ink-muted outline-none hover:text-ink hover:underline"
                                    >
                                      Compare
                                    </button>
                                  )}
                                  <span
                                    className={`rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold ${
                                      revision.stabilisedAt
                                        ? 'bg-green/10 text-green'
                                        : 'bg-accent-soft text-accent'
                                    }`}
                                  >
                                    {revision.stabilisedAt ? 'Approved' : 'Not approved yet'}
                                  </span>
                                </div>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="mb-6 space-y-1 border-b border-line pb-6" aria-label="From a codebook">
        <h2 className="text-xs font-bold text-ink-muted">
          <button
            type="button"
            disabled={creatingTemplate || creatingBusy}
            onClick={() => {
              templateActionGenRef.current += 1
              codebookOpenRef.current = true
              setCodebookOpen(true)
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-default disabled:opacity-40 disabled:hover:text-ink-muted"
          >
            <span aria-hidden="true" className="inline-block text-[10px]">＋</span>
            Or import an Excel codebook…
          </button>
        </h2>
        <p className="text-[11px] text-ink-faint">
          Each codebook column becomes a template field.
        </p>
        <SchemaImport
          schema={codebookTarget}
          disabled={creatingTemplate || creatingBusy}
          open={codebookOpen}
          onClose={() => {
            codebookOpenRef.current = false
            setCodebookOpen(false)
          }}
          previewWorkbook={previewWorkbook}
        />
      </section>

      {tab === 'schemas' && projectApi?.spreadsheet && projectApi.capabilities?.spreadsheets !== false && (
        <ProjectSpreadsheetPanel
          key={projectId}
          projectContextId={projectId}
          api={projectApi.spreadsheet}
          disabled={creatingTemplate || creatingBusy || codebookOpen}
          onSaved={() => {
            setFetchedSchemas(null)
            setSchemaVersion(v => v + 1)
          }}
        />
      )}
    </>
  )

  const handleBatchNavigate = (next: NavigableRoute, replace?: boolean) => {
    if (onNavigate) {
      onNavigate(next, replace)
      return
    }
    if (next.kind === 'document') {
      openDocument(next.sourceDocumentId)
    } else if (next.kind === 'project') {
      setInternalTab(next.tab)
    } else {
      onHome()
    }
  }

  const canProjectExport = Boolean(
    batchApi
    && durableApi
    && effectiveSummary.currentSchemaRevisionId
    && effectiveSummary.reviewedSourceDocumentCount > 0,
  )

  const visibleIngestions = ingestions.filter(row => row.status !== 'succeeded')
  const importing = visibleIngestions.some(isLiveIngestion)
  const nowMs = useNow(importing)
  const importSummary = parsingSummary(visibleIngestions, nowMs)
  const pendingIngestionRows = visibleIngestions.length > 0 ? (
    <>
      {visibleIngestions.map(ingestion => (
        <li className="flex items-center gap-3 px-1 py-3" key={ingestion.workflowId}>
          <PdfIcon />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-semibold text-ink" title={ingestion.name}>
              {ingestion.name}
            </span>
            {ingestion.status === 'failed' ? (
              <span className="block text-[11px] leading-snug text-danger [overflow-wrap:anywhere]">
                {ingestion.failure.message}
              </span>
            ) : (
              <span className="block text-[11px] text-ink-faint">
                {liveIngestionLabel(ingestion, nowMs)}
              </span>
            )}
          </span>
          {ingestion.status === 'failed' && (
            <span className="flex shrink-0 gap-2">
              {ingestion.retryable && (
                <Button
                  size="sm"
                  disabled={retryingIngestions.has(ingestion.workflowId)}
                  aria-label={`Retry ${ingestion.name}`}
                  onClick={() => void handleRetryIngestionRow(ingestion.workflowId)}
                >
                  Retry
                </Button>
              )}
              <Button
                size="sm"
                aria-label={`Dismiss ${ingestion.name}`}
                onClick={() => void handleDismissIngestionRow(ingestion.workflowId)}
              >
                Dismiss
              </Button>
            </span>
          )}
        </li>
      ))}
    </>
  ) : undefined

  const resolvedRuns = runs !== undefined ? runs : (
    <BatchExtractionsPanel
      key={projectId}
      projectContextId={projectId}
      sourceDocuments={data.sources.map(source => ({
        sourceDocumentId: source.documentId,
        sourceRepresentationRevisionId: source.id,
        name: source.name,
        pageCount: source.pageCount ?? null,
      }))}
      openBatchExtractionId={
        activeResource.tab === 'extractions' ? (activeResource.batchExtractionId ?? null) : null
      }
      openBatchExtractionView={
        activeResource.tab === 'extractions' ? (activeResource.view ?? null) : null
      }
      openBatchCompare={
        activeResource.tab === 'extractions' ? (activeResource.compare ?? null) : null
      }
      pilotSchemaRevisionId={
        activeResource.tab === 'extractions' ? (activeResource.pilotSchemaRevisionId ?? null) : null
      }
      summary={{
        ...effectiveSummary,
        lastActivityAt: project.createdAt ?? new Date(0).toISOString(),
      }}
      guidedRequest={guidedRequest}
      onGuidedRequestHandled={handleGuidedRequestHandled}
      onNavigate={handleBatchNavigate}
      onProgressChange={handleBatchProgressChange}
      onConfirmBatchAction={onConfirmBatchAction}
      onResumeBatch={onResumeBatch}
      canResumeBatch={canResumeBatch}
    />
  )

  return (
    <ProjectPageView
      key={projectId}
      project={project}
      onRename={write}
      onDelete={() => write()}
      onHome={onHome}
      tab={tab}
      onTab={handleTabChange}
      runsTrigger={runsTrigger}
      status={
        <ProjectStatusView
          summary={effectiveSummary}
          sourcesInFlight={importing}
          onContinue={current ? () => openDocument(current.documentId) : null}
          batch={{
            upload: onImport,
            controls: (workflow, lead) => (
              <>
                {lead === 'extract' && approvedRevisionId && batchSources.length > 0 ? (
                  <Button variant="positive" size="md" disabled={batchBusy || Boolean(workflow.waiting)} onClick={() => void startBatch()}>
                    {batchBusy
                      ? 'Starting batch…'
                      : batchSources.length > BATCH_EXTRACTION_SELECTION_LIMIT
                        ? `Run on first ${BATCH_EXTRACTION_SELECTION_LIMIT} pending PDFs`
                        : 'Run extraction'}
                  </Button>
                ) : null}
                {(workflow.next?.step === 'review' || effectiveSummary.reviewedSourceDocumentCount < effectiveSummary.extractedSourceDocumentCount) && (
                  <Button
                    variant={lead === 'review' ? 'positive' : 'secondary'}
                    size="md"
                    onClick={() => showRuns('review')}
                  >
                    Review in grid
                  </Button>
                )}
                {batchApi && durableApi && (
                  <Button
                    ref={exportButtonRef}
                    variant={lead === 'export' ? 'positive' : 'secondary'}
                    size="md"
                    disabled={!canProjectExport}
                    onClick={() => setExportingProject(true)}
                    title={canProjectExport ? 'Every reviewed document, in one file' : 'Export once a document is reviewed'}
                  >
                    Export results…
                  </Button>
                )}
                <Button
                  variant={lead === 'extract' && approvedRevisionId && batchSources.length > 0 ? 'secondary' : lead === 'review' || lead === 'export' ? 'secondary' : 'positive'}
                  size="md"
                  onClick={() => showRuns()}
                >
                  View runs
                </Button>
              </>
            ),
          }}
        >
          {exportingProject && batchApi && durableApi && effectiveSummary.currentSchemaRevisionId && (
            <ProjectExportDialog
              projectContextId={projectId}
              currentSchemaRevisionId={effectiveSummary.currentSchemaRevisionId}
              documents={data.sources.map(source => ({ id: source.documentId, name: source.name }))}
              name={project.name}
              returnFocusRef={exportButtonRef}
              onDismiss={() => setExportingProject(false)}
            />
          )}
          {activeBatchJobs.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-canvas px-3 py-2 text-compact text-ink-muted">
              <span>
                Batch extraction active ({activeBatchJobs.length} {activeBatchJobs.length === 1 ? 'document' : 'documents'} running or queued)
              </span>
              <Button
                variant="outline-danger"
                size="sm"
                disabled={stoppingBatch}
                onClick={() => void stopProjectBatch()}
              >
                {stoppingBatch ? 'Stopping…' : 'Stop batch extraction'}
              </Button>
            </div>
          )}
          {schemas.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 text-compact text-ink-muted">
              <label className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-semibold text-ink">Active template</span>
                <select
                  aria-label="Active template"
                  className="min-w-0 max-w-full rounded-control border border-line-strong bg-canvas px-2 py-1 text-compact text-ink outline-none focus-visible:border-accent"
                  value={activeSchema?.id ?? ''}
                  onChange={event => selectSchemaByUser(event.target.value || null)}
                >
                  {schemas.map(schema => (
                    <option key={schema.id} value={schema.id}>
                      {schema.name}{schema.latestStabilisedAt ? ' (Approved)' : ' (Draft)'}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {batchError && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-compact text-danger" role="alert">
              <span className="[overflow-wrap:anywhere]">{batchError}</span>
              <div className="flex items-center gap-1.5">
                {!extractTarget && <Button size="sm" onClick={connect}>Configure models</Button>}
                <Button size="sm" onClick={() => setBatchError(null)}>Dismiss</Button>
              </div>
            </div>
          )}
        </ProjectStatusView>
      }
      sources={
        <ProjectSources
          documents={data.sources.map(({ documentId, name, createdAt, pageCount, info, reprocessing }) => ({
            sourceDocumentId: documentId,
            reprocessing,
            name,
            ...(createdAt ? { createdAt } : {}),
            ...(pageCount != null ? { pageCount } : {}),
            note: info?.incompletePages.length ? `Incomplete pages: ${info.incompletePages.join(', ')}` : undefined,
          }))}
          picker={{ open: onImport }}
          controls={modelControls}
          notices={(downloadFailure || ingestionActionError || importSummary) ? (
            <div className="mt-2 space-y-1">
              {importSummary && <p className="py-2 text-xs text-ink-muted">{importSummary}</p>}
              {downloadFailure && (
                <p className="text-xs text-danger [overflow-wrap:anywhere]" role="alert">
                  {downloadFailure}
                </p>
              )}
              {ingestionActionError && (
                <p className="text-xs text-danger [overflow-wrap:anywhere]" role="alert">
                  {ingestionActionError}
                </p>
              )}
            </div>
          ) : undefined}
          pending={pendingIngestionRows}
          onOpen={({ sourceDocumentId }) => openDocument(sourceDocumentId)}
          onReprocess={({ sourceDocumentId }) => {
            const matched = data.sources.find(s => s.documentId === sourceDocumentId)
            if (matched) onReprocess(matched.id)
          }}
          onDownload={(onDownloadSource || projectApi) ? (id, name) => void handleDownloadSource(id, name) : undefined}
          onDelete={(onDeleteSource || projectApi) ? (source, trigger) => {
            deleteSourceReturnFocus.current = trigger
            setDeletingSource({ sourceDocumentId: source.sourceDocumentId, name: source.name })
          } : undefined}
        />
      }
      templateDescription="Your templates, revisions and Excel imports"
      runsDescription="Trials, extractions and their results"
      templates={templatesContent}
      runs={resolvedRuns}
    >
      {deletingSource && (
        <DeleteDialog
          title="Delete Source Document"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{deletingSource.name}” permanently removes its local copy, extractions, and reviews. This cannot be undone.
            </span>
          }
          onConfirm={async () => {
            try {
              if (onDeleteSource) {
                await onDeleteSource(deletingSource.sourceDocumentId)
              } else if (projectApi) {
                await projectApi.deleteSourceDocument(projectId, deletingSource.sourceDocumentId)
              }
              refresh?.()
              return null
            } catch (error) {
              return { message: explainDesktopError(error) }
            }
          }}
          onCancel={() => setDeletingSource(null)}
          returnFocusRef={deleteSourceReturnFocus}
        />
      )}
      {deletingSchema && (
        <DeleteDialog
          title="Delete template"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{deletingSchema.name}” permanently removes it and its version history. This cannot be undone.
            </span>
          }
          onConfirm={async () => {
            try {
              await deleteDesktopExtractionSchema(deletingSchema.id)
              onSchemaDeleted?.(deletingSchema.id)
              if (deletingSchema.id === effectiveSelectedSchemaId) selectSchemaByUser(null)
              setFetchedSchemas(curr =>
                curr?.projectId === projectId
                  ? { ...curr, list: curr.list.filter(item => item.id !== deletingSchema.id) }
                  : curr,
              )
              refresh?.()
              return null
            } catch (error) {
              return { message: explainDesktopError(error) }
            }
          }}
          onCancel={() => setDeletingSchema(null)}
          returnFocusRef={schemaActionReturnFocus}
        />
      )}
      {previewingSchema && (
        <SchemaFieldsPreviewDialog
          schemaRevisionId={previewingSchema.schemaRevisionId}
          schemaName={previewingSchema.name}
          onDismiss={() => setPreviewingSchema(null)}
          returnFocusRef={schemaActionReturnFocus}
        />
      )}
      {comparingSchema && (
        <SchemaRevisionDiffView
          layout="wide"
          projectContextId={projectId}
          extractionSchemaId={comparingSchema.extractionSchemaId}
          revisions={comparingSchema.revisions}
          initialFromRevisionId={comparingSchema.fromRevisionId}
          initialToRevisionId={comparingSchema.toRevisionId}
          loadRevision={(id) => getDesktopSchemaRevision(id)}
          onClose={() => {
            setComparingSchema(null)
            queueMicrotask(() => schemaActionReturnFocus.current?.focus())
          }}
        />
      )}
    </ProjectPageView>
  )
}
