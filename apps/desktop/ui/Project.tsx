import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { BATCH_EXTRACTION_SELECTION_LIMIT } from '../../studio/shared/batchExtraction.contract'
import { isLiveIngestion, type SourceIngestion } from '../../studio/shared/sourceDocumentIngestion.contract'
import { parsingSummary, useNow } from '../../studio/src/projectContexts/ingestionEstimate'
import { BatchApiContext } from '../../studio/src/batchApi'
import { DurableApiContext } from '../../studio/src/durableApi'
import { ProjectApiContext } from '../../studio/src/projectApi'
import ProjectSpreadsheetPanel from '../../studio/src/projectContexts/ProjectSpreadsheetPanel'
import BatchExtractionsPanel from '../../studio/src/projectContexts/BatchExtractionsPanel'
import ProjectExportDialog from '../../studio/src/projectContexts/ProjectExportDialog'
import ProjectPageView from '../../studio/src/projectContexts/ProjectPageView'
import ProjectSources from '../../studio/src/projectContexts/ProjectSources'
import ProjectStatusView from '../../studio/src/projectContexts/ProjectStatusView'
import { ProjectIngestions, ProjectCodebook } from '../../studio/src/projectContexts/ProjectImports'
import type { SchemaImportTarget } from '../../studio/src/SchemaImport'
import ProjectTemplates from '../../studio/src/projectContexts/ProjectTemplates'
import { desktopDurableApi } from './desktopDurableApi.ts'
import { desktopBatchRecipients } from './desktopBatchApi.ts'
import { desktopProjectApi } from './desktopProjectApi.ts'
import { defaultSchemaName, UNTITLED_SCHEMA_NAME } from '../../studio/src/schemaNames'
import { Button, DeleteSourceDialog } from '../../studio/src/ui'
import type { NavigableRoute, ProjectResource } from '../../studio/src/projectNavigation'
import { extractionSchemaNameLimit } from '../../studio/shared/schemaRevision.contract'
import { desktopPreviewWorkbook } from './desktopChat.ts'
import {
  createDesktopExtractionSchema,
  listDesktopExtractionSchemas,
} from './desktopSchema.ts'
import { call } from './native.ts'
import { batchMemberState, phaseOf, summaryForHead, templateMetrics, type TemplateJob } from '../src/template-progress.ts'
import {
  destination,
  errorCodeOf,
  explainDesktopError,
  hasOpenJob,
  jobControls,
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

type Props = Pick<ComponentProps<typeof BatchExtractionsPanel>,
  'onConfirmBatchAction' | 'onResumeBatch' | 'canResumeBatch'
> & {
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
  ingestions?: readonly SourceIngestion[]
  onRetryIngestion?: (workflowId: string, useCurrentSettings?: boolean) => Promise<void>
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
  const summary = project?.summary
  const schemaSummaries = project?.schemaSummaries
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
 * Use an explicit selection, then the directory preference, then the newest template by creation.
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
  // The backend orders templates by creation, even when the clock moves backwards.
  return schemas[0] ?? null
}

/** Newer jobs carry the template ID. Historical jobs carry only a revision. */
export function templateFilter(
  schemaId: string | null,
  revisions: readonly { id: string; extractionSchemaId?: string | null }[],
  head: string | null,
) {
  const ids = new Set(revisions.filter(rev => (rev.extractionSchemaId ?? rev.id) === schemaId).map(rev => rev.id))
  if (head) ids.add(head)
  return (revisionId: string, templateId?: string | null) =>
    schemaId && templateId != null ? schemaId === templateId : ids.has(revisionId)
}

function jobsForTemplate(
  data: Pick<DesktopWorkspaceState, 'jobs'> & { schemas?: DesktopWorkspaceState['schemas'] },
  id: string | null,
  head: string | null,
) {
  const matches = templateFilter(id, data.schemas ?? [], head)
  const jobs = data.jobs.filter(job => matches(job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId, job.extractionSchemaId))
  // Results follow the selection that published them. Stop and its progress
  // follow the admission of the whole batch, even after inputs change.
  const batchJobs = data.jobs.filter(job => matches(job.batchTemplate?.schemaRevisionId ?? job.inputs.schemaRevisionId,
    job.batchTemplate?.extractionSchemaId ?? job.extractionSchemaId))
  const newest = new Map<string, TemplateJob>()
  for (const job of jobs) {
    if (!job.documentId || newest.has(job.documentId)) continue
    newest.set(job.documentId, {
      state: job.state,
      source: job.inputs.sourceRevisionId,
      completed: job.completedSchemaRevisionIds?.includes(job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId),
      schemaId: job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId,
      mode: job.inputs.mode,
      version: job.version,
      reviewed: Boolean(job.reviewed),
    })
  }
  return { jobs, newest, batchJobs }
}

type ProjectSummary = DesktopWorkspaceState['projects'][number]['summary']

/** Projects the project-level status summary for the chosen/active template in multi-template projects. */
export function projectSummaryForTemplate(
  baseSummary: ProjectSummary,
  data: Pick<DesktopWorkspaceState, 'sources' | 'jobs'> & Partial<Pick<DesktopWorkspaceState, 'schemas' | 'projects'>>,
  selectedSchema: DesktopExtractionSchemaSummary | null,
): ProjectSummary {
  if (!selectedSchema) return baseSummary
  const currentSchemaRevisionId = selectedSchema.latestRevisionId
  const schemaStabilised = Boolean(selectedSchema.latestStabilisedAt)
  const { jobs: templateJobs, newest, batchJobs } = jobsForTemplate(data, selectedSchema.id, currentSchemaRevisionId)
  const lead = stoppableActiveBatchJobs(batchJobs)[0]
  const batchId = lead && (lead.inputs.batchId ?? lead.id)
  const members = batchId ? batchJobs.filter(job => (job.inputs.batchId ?? job.id) === batchId) : []
  const states = members.map(job => batchMemberState(job.state, job.intent))
  const runningBatch = batchId ? {
    batchId, memberCount: members.length,
    completedMemberCount: states.filter(state => state === 'finished').length,
    ...(!states.includes('working') && { estimateBasis: 'paused' as const, estimatedCompletionAt: null }),
  } : null
  // Prefer the same directory snapshot as Home. Local jobs are still needed for
  // a just-created or newly approved revision before the next refresh arrives.
  const status = data.projects?.find(project => project.id === selectedSchema.projectContextId)
    ?.schemaSummaries?.find(item =>
      item.extractionSchemaId === selectedSchema.id && item.latestRevisionId === currentSchemaRevisionId
      && item.approved === schemaStabilised,
    )
  if (status) return {
    ...baseSummary,
    ...summaryForHead(status),
    runningBatch,
    extractionCount: selectedSchema.extractionCount,
  }
  const currentSchemaRevisionReviewed = Boolean(
    (!schemaStabilised && selectedSchema.hasStabilisedRevision)
    || (
      currentSchemaRevisionId
      && data.jobs.some(job => job.reviewedSchemaRevisionId === currentSchemaRevisionId)
    ),
  )
  const covered = coveredBatchSources(data.jobs, currentSchemaRevisionId)
  const metrics = templateMetrics(data.sources.map(source => ({
    current: source.id, covered: covered.has(source.id), latest: newest.get(source.documentId),
  })), currentSchemaRevisionId)
  const phase = phaseOf(
    data.sources.length, Boolean(currentSchemaRevisionId), schemaStabilised, currentSchemaRevisionReviewed, metrics.pending,
  )
  return {
    ...baseSummary,
    phase,
    extractionCount: templateJobs.length,
    runningBatch,
    extractedSourceDocumentCount: metrics.extracted,
    reviewedSourceDocumentCount: metrics.reviewed,
    hasStabilisedSibling: selectedSchema.hasStabilisedRevision,
    exportableSourceDocumentCount: currentSchemaRevisionId === baseSummary.currentSchemaRevisionId
      ? baseSummary.exportableSourceDocumentCount ?? metrics.reviewed
      : new Set(templateJobs.filter(job => job.reviewed && (job.reviewedSchemaRevisionId ?? job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId) === currentSchemaRevisionId)
        .map(job => job.documentId)).size,
    staleSourceDocumentCount: metrics.stale,
    currentSchemaRevisionId,
    schemaStabilised,
    currentSchemaRevisionReviewed,
    pendingExtractionSourceDocumentCount: metrics.pending,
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
 * Like the shared batch panel, preselect only current readings without a completed
 * or reviewed result on this revision. A newer unfinished run cannot hide an older
 * result. Every PDF remains available for an explicit selection.
 */
function coveredBatchSources(jobs: DesktopWorkspaceState['jobs'], revision: string | null) {
  const covered = new Set<string>()
  if (!revision) return covered
  for (const job of jobs) {
    const producer = job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId
    const completed = job.completedSchemaRevisionIds?.includes(revision) ?? (job.state === 'complete' && producer === revision)
    if (completed || job.reviewedSchemaRevisionId === revision || (job.reviewed && producer === revision))
      covered.add(job.inputs.sourceRevisionId)
  }
  return covered
}

export function pendingBatchSources(
  data: Pick<DesktopWorkspaceState, 'sources' | 'jobs'>,
  schemaRevisionId: string | null,
) {
  if (!schemaRevisionId) return []
  const covered = coveredBatchSources(data.jobs, schemaRevisionId)
  return data.sources.filter(source => !covered.has(source.id))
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
  const [stoppingBatch, setStoppingBatch] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)

  const [fetchedSchemas, setFetchedSchemas] = useState<{
    projectId: string
    sourceRef: DesktopWorkspaceState['extractionSchemas']
    list: DesktopExtractionSchemaSummary[]
  } | null>(null)
  const [schemaLoadError, setSchemaLoadError] = useState<string | null>(null)
  const [schemaVersion, setSchemaVersion] = useState(0)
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

  const visibleIngestions = ingestions.filter(row => row.status !== 'succeeded')
  const importing = visibleIngestions.some(isLiveIngestion)
  const nowMs = useNow(importing)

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
  const batchSources = pendingBatchSources(data, approvedRevisionId)
  const activeBatchId = effectiveSummary.runningBatch?.batchId
  const activeBatchJobs = activeBatchId ? stoppableActiveBatchJobs(data.jobs, activeBatchId) : []

  async function stopProjectBatch() {
    if (stoppingBatch || activeBatchJobs.length === 0) return
    setStoppingBatch(true)
    setBatchError(null)
    try {
      await stopActiveBatchJobs(data.jobs, onStopJob ?? (id => call('control', { id, intent: 'STOP' })), activeBatchId)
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
    window.requestAnimationFrame(() => runsTrigger.current?.scrollIntoView?.({ block: 'start' }))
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
          <ProjectTemplates
            schemas={schemas}
            projectContextId={projectId}
            projectApi={{
              renameExtractionSchema: projectApi?.renameExtractionSchema ?? desktopProjectApi.renameExtractionSchema,
              deleteExtractionSchema: projectApi?.deleteExtractionSchema ?? desktopProjectApi.deleteExtractionSchema,
            }}
            durableApi={durableApi ?? desktopDurableApi}
            syncVersion={schemaVersion}
            activeId={activeSchema?.id}
            onSelect={schemas.length > 1 ? selectSchemaByUser : undefined}
            onOpen={data.sources.length ? onOpenTemplate : undefined}
            onDeleted={id => {
              onSchemaDeleted?.(id)
              if (id === effectiveSelectedSchemaId) selectSchemaByUser(null)
              setFetchedSchemas(curr =>
                curr?.projectId === projectId
                  ? { ...curr, list: curr.list.filter(item => item.id !== id) }
                  : curr,
              )
              refresh?.()
            }}
            explainError={explainDesktopError}
            onRenamed={(id, name) => {
              setFetchedSchemas(curr => curr?.projectId === projectId ? {
                ...curr,
                list: curr.list.map(item => item.id === id ? { ...item, name } : item),
              } : curr)
              refresh?.()
            }}
          />
        )}
      </section>

      <ProjectCodebook
        schema={codebookTarget}
        disabled={creatingTemplate || creatingBusy}
        open={codebookOpen}
        onOpen={() => {
          templateActionGenRef.current += 1
          codebookOpenRef.current = true
          setCodebookOpen(true)
        }}
        onClose={() => {
          codebookOpenRef.current = false
          setCodebookOpen(false)
        }}
        previewWorkbook={previewWorkbook}
      />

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
    && (effectiveSummary.exportableSourceDocumentCount ?? effectiveSummary.reviewedSourceDocumentCount) > 0,
  )

  const importSummary = parsingSummary(visibleIngestions, nowMs)
  const pendingIngestionRows = visibleIngestions.length > 0 ? (
    <ProjectIngestions
      key={projectId}
      ingestions={visibleIngestions}
      nowMs={nowMs}
      onRetry={async id => {
        if (onRetryIngestion) await onRetryIngestion(id)
        else await projectApi?.retrySourceIngestion(projectId, id)
      }}
      onRetryWithSettings={onRetryIngestion ? id => onRetryIngestion(id, true) : undefined}
      onDismiss={async id => {
        if (onDismissIngestion) await onDismissIngestion(id)
        else await projectApi?.dismissSourceIngestion(projectId, id)
      }}
      onUpload={onImport}
      explainError={explainDesktopError}
    />
  ) : undefined

  const openBatchId = activeResource.tab === 'extractions' ? activeResource.batchExtractionId : null
  const resolvedRuns = runs !== undefined ? runs : (
    <>
      {openBatchId && data.jobs.some(job => (job.inputs.batchId === openBatchId || job.id === openBatchId) && job.unknown > 0 && jobControls(job).canResume) && (
        <p className="m-0 text-compact text-danger" role="status">
          Some earlier requests may have been billed. Resuming this batch may incur additional charges.
        </p>
      )}
      <BatchExtractionsPanel
        key={projectId}
        extractionRecipients={desktopBatchRecipients(data)}
        projectContextId={projectId}
        sourceDocuments={data.sources.map(source => ({
          sourceDocumentId: source.documentId,
          sourceRepresentationRevisionId: source.id,
          name: source.name,
          pageCount: source.pageCount ?? null,
        }))}
        openBatchExtractionId={openBatchId ?? null}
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
          lastActivityAt: effectiveSummary.lastActivityAt ?? project.createdAt ?? new Date(0).toISOString(),
        }}
        activeTemplateId={activeSchema?.id}
        onSelectTemplate={selectSchemaByUser}
        guidedRequest={guidedRequest}
        guidedBatchSourceIds={batchSources.map(source => source.documentId)}
        onGuidedRequestHandled={handleGuidedRequestHandled}
        onNavigate={handleBatchNavigate}
        onProgressChange={handleBatchProgressChange}
        onConfirmBatchAction={onConfirmBatchAction}
        onResumeBatch={onResumeBatch}
        canResumeBatch={canResumeBatch}
      />
    </>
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
                  <Button variant="positive" size="md" onClick={() => showRuns('batch')}>
                    {batchSources.length > BATCH_EXTRACTION_SELECTION_LIMIT
                      ? `Select first ${BATCH_EXTRACTION_SELECTION_LIMIT} of ${batchSources.length} pending PDFs`
                      : `Extract ${batchSources.length} ${batchSources.length === 1 ? 'document' : 'documents'}`}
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
            <div key={activeBatchId} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-canvas px-3 py-2 text-compact text-ink-muted">
              <span>
                {activeSchema?.name} · Batch {activeBatchId?.slice(0, 8)} · Batch extraction {effectiveSummary.runningBatch?.estimateBasis === 'paused' ? 'paused' : 'active'} ({activeBatchJobs.length} {activeBatchJobs.length === 1 ? 'document' : 'documents'} running, queued or paused)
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
                      {schema.name}{schema.latestStabilisedAt ? ' (Approved)' : ' (Draft)'} · v{schema.latestRevisionNumber}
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
          notices={(downloadFailure || importSummary) ? (
            <div className="mt-2 space-y-1">
              {importSummary && <p className="py-2 text-xs text-ink-muted">{importSummary}</p>}
              {downloadFailure && (
                <p className="text-xs text-danger [overflow-wrap:anywhere]" role="alert">
                  {downloadFailure}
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
        <DeleteSourceDialog
          name={deletingSource.name}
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
    </ProjectPageView>
  )
}
