import { ReprocessSourceModal } from './ReprocessSourceModal'
import { sourceName } from '../sourceIngestionMachine'
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import type { NavigableRoute, ProjectResource } from '../projectNavigation'
import type { SourceIngestionItem, SourceLayout } from '../sourceIngestionMachine'
import ProjectPageView from './ProjectPageView'
import ProjectSources from './ProjectSources'
import { PdfIcon } from './projectIcons'
import type { ProjectSpreadsheetVersion } from '../../shared/projectSpreadsheet.contract'
import { isLiveIngestion } from '../../shared/sourceDocumentIngestion.contract'
import { ExtractionSchemaHasExtractionsError } from '../schemaRevisions'
import { extractBatchErrorCode, useBatchApi, type ExtractionSchemaListItem } from '../batchApi'
import { useDurableApi } from '../durableApi'
import { useProjectApi } from '../projectApi'
import { SchemaImport, type SchemaImportTarget } from '../SchemaImport'
import { defaultSchemaName } from '../schemaNames'
import type { SchemaRevision, SchemaRevisionSummary } from '../../shared/schemaRevision.contract'
import SchemaRevisionDiffView from '../SchemaRevisionDiffView'
import SchemaNameEditor from '../SchemaNameEditor'
import SchemaView from '../SchemaView'
import { Button, DeleteDialog, ModalDialog, EmptyState } from '../ui'
import BatchExtractionsPanel from './BatchExtractionsPanel'
import {
  createSpreadsheetBatchSchemaSuggestion,
  getCurrentProjectSpreadsheet,
  uploadProjectSpreadsheet,
} from './batchExtractions'
import { useSourceDocumentDownload } from './useSourceDocumentDownload'
import { pendingSources, useProjectContexts } from './useProjectContexts'
import ProjectStatus from './ProjectStatus'
import { liveIngestionLabel, parsingSummary, useNow } from './ingestionEstimate'
import { EvaluationRoundsPanel } from './EvaluationRoundsPanel'

export type ProjectContextPageProps = {
  projectContextId: string
  activeDocumentId?: string | null
  /** The routed view. The route owns which resource tab is open, so a tab is
   * linkable, survives a refresh, and takes part in browser history. */
  resource: ProjectResource
  onNavigate: (route: NavigableRoute, replace?: boolean) => void
  /** Opening a Source Document from this page is a deliberate action, so it
   * opens as a pinned tab rather than a quick preview. */
  onOpenSourceDocument: (
    projectContextId: string,
    sourceDocumentId: string,
    name: string,
  ) => void
}

type SchemaListState =
  | {
      status: 'ready'
      requestKey: string
      schemas: ExtractionSchemaListItem[]
    }
  | { status: 'error'; requestKey: string; message: string }

// A schema's version history is fetched lazily, per schema, only once its
// row is expanded — most projects have one schema with a handful of
// revisions, so there's no need to fan out a request per schema on load.
type SchemaHistoryState =
  | { status: 'loading' }
  | { status: 'ready'; revisions: SchemaRevisionSummary[] }
  | { status: 'error'; message: string }

const FORMAT_EXAMPLE_COLUMNS = [
  'filename',
  'patient.name',
  'patient.address.city',
  'diagnosis.code',
]
const FORMAT_EXAMPLE_ROW = [
  'report-01.pdf',
  'Alex Rivera',
  'Boston',
  'J45.909',
]

/** Shows how a dot-separated header row nests into a hierarchical schema —
 *  triggered from the spreadsheet-import help link, since the mapping from
 *  flat columns to nested fields isn't obvious from prose alone. */
function SpreadsheetFormatExampleDialog({
  onDismiss,
  returnFocusRef,
}: {
  onDismiss: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)

  return (
    <ModalDialog
      className="m-auto w-full max-w-lg rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
      labelledBy={titleId}
      initialFocusRef={closeRef}
      returnFocusRef={returnFocusRef}
      onDismiss={onDismiss}
    >
      <h2 id={titleId} className="text-sm font-bold text-ink">
        Nesting fields with a hierarchy separator
      </h2>
      <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
        Set a separator (e.g. "."), then use it in column headers. Columns
        that share a prefix group into one nested field.
      </p>

      <div className="mt-3 overflow-x-auto rounded-md border border-line">
        <table className="w-full border-collapse text-[10.5px]">
          <thead>
            <tr>
              {FORMAT_EXAMPLE_COLUMNS.map((header) => (
                <th
                  key={header}
                  className="border-b border-line bg-accent-soft px-2 py-1 text-left font-mono font-semibold text-accent"
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {FORMAT_EXAMPLE_ROW.map((value, index) => (
                <td
                  key={FORMAT_EXAMPLE_COLUMNS[index]}
                  className="px-2 py-1 text-ink"
                >
                  {value}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-[11px] font-semibold text-ink">Becomes:</p>
      <div className="mt-1 rounded-md border border-line bg-ink/[0.03] p-3 text-[11px] leading-relaxed text-ink">
        <ul className="space-y-1">
          <li>
            <span className="font-semibold">patient</span>
            <ul className="mt-1 space-y-1 border-l border-line pl-3">
              <li>
                name: <span className="text-ink-muted">Alex Rivera</span>
              </li>
              <li>
                <span className="font-semibold">address</span>
                <ul className="mt-1 space-y-1 border-l border-line pl-3">
                  <li>
                    city: <span className="text-ink-muted">Boston</span>
                  </li>
                </ul>
              </li>
            </ul>
          </li>
          <li>
            <span className="font-semibold">diagnosis</span>
            <ul className="mt-1 space-y-1 border-l border-line pl-3">
              <li>
                code: <span className="text-ink-muted">J45.909</span>
              </li>
            </ul>
          </li>
        </ul>
      </div>

      <div className="mt-4 flex justify-end">
        <Button ref={closeRef} size="md" onClick={onDismiss}>
          Got it
        </Button>
      </div>
    </ModalDialog>
  )
}

function SchemaFieldsPreview({ revision }: { revision: SchemaRevision }) {
  return <SchemaView definition={revision} recordScope={revision.recordScope} />
}

type SchemaFieldsPreviewState =
  | { status: 'loading' }
  | { status: 'ready'; revision: SchemaRevision }
  | { status: 'error'; message: string }

function SchemaFieldsPreviewDialog({
  projectContextId,
  extractionSchemaId,
  schemaRevisionId,
  schemaName,
  onDismiss,
  returnFocusRef,
}: {
  projectContextId: string
  extractionSchemaId: string
  schemaRevisionId: string
  schemaName: string
  onDismiss: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const durableApi = useDurableApi()
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)
  const [state, setState] = useState<SchemaFieldsPreviewState>({
    status: 'loading',
  })

  useEffect(() => {
    const controller = new AbortController()
    durableApi.getSchemaRevision(
      projectContextId,
      extractionSchemaId,
      schemaRevisionId,
      controller.signal,
    ).then(
      (revision) => {
        if (!controller.signal.aborted)
          setState({ status: 'ready', revision })
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            status: 'error',
            message:
              error instanceof Error
                ? error.message
                : 'Could not load this Template Revision.',
          })
      },
    )
    return () => controller.abort()
  }, [durableApi, projectContextId, extractionSchemaId, schemaRevisionId])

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
          <SchemaFieldsPreview revision={state.revision} />
        )}
      </div>
    </ModalDialog>
  )
}

/**
 * Managing one Project Context: its name, its Source Documents, and adding
 * more. An ingesting file renders as the same row it will become, so the list
 * never shows more entries than there are Source Documents-to-be.
 */
/** A card's line for this tab's items: an upload until Studio admits it, then until Studio lists it. */
function localLabel(source: SourceIngestionItem): string {
  if (source.kind === 'reprocess') return source.status === 'parsing' ? 'Parsing…' : 'Queued'
  return source.status === 'admitted' ? 'Queued' : 'Sending…'
}
function localStatus(source: SourceIngestionItem): string {
  if (source.kind === 'reprocess') return source.status
  return source.status === 'admitted' ? 'queued' : 'sending'
}

export default function ProjectContextPage({
  projectContextId,
  activeDocumentId,
  resource,
  onNavigate,
  onOpenSourceDocument,
}: ProjectContextPageProps) {
  const tab = resource.tab
  // The saved advanced settings a Batch Extraction pins: the spreadsheet
  // suggestion's "Confirm schema" runs an Article batch, and admission refuses
  // a start whose method is stale.
  const {
    projects,
    branches,
    loadBranch,
    renameProject,
    deleteProject,
    ingestingSources,
    ingestions,
    observeIngestions,
    dismissIngestion,
    retryIngestion,
    addSources,
    retrySource,
    deleteSourceDocument,
    refreshProjects,
  } = useProjectContexts()
  const [dismissFailures, setDismissFailures] = useState<Readonly<Record<string, string>>>({})
  const fileInput = useRef<HTMLInputElement>(null)
  const [reprocessingSource, setReprocessingSource] = useState<{
    sourceDocumentId: string
    name: string
  } | null>(null)
  const [deletingSource, setDeletingSource] = useState<{
    sourceDocumentId: string
    name: string
  } | null>(null)
  // The status's Extract or Review in grid, handed to Runs & exports once it is open (ADR 0041).
  const [guidedRequest, setGuidedRequest] = useState<'batch' | 'review' | null>(null)
  // How new uploads are read: scanned two-page spreads are split into book
  // pages; everything else is read page by page. Born-digital PDFs are read
  // natively whatever is chosen.
  const [layout, setLayout] = useState<SourceLayout>('pages')
  const previousSchemaCount = useRef<number | null>(null)
  const generateSchemaSectionRef = useRef<HTMLElement>(null)
  // The spreadsheet route is the rarer way in, so it stays folded away
  // unless opened, or unless this project already has spreadsheet work.
  const [spreadsheetExpanded, setSpreadsheetExpanded] = useState<boolean | null>(null)
  const [codebookOpen, setCodebookOpen] = useState(false)
  const [settledSchemaList, setSettledSchemaList] =
    useState<SchemaListState | null>(null)
  const [schemaRetry, setSchemaRetry] = useState(0)
  const [schemaSyncVersion, setSchemaSyncVersion] = useState(0)
  const [historySyncVersion, setHistorySyncVersion] = useState(0)
  const schemaListPendingRef = useRef(false)
  const schemaRequestKey = `${projectContextId}:${schemaRetry}`
  const [expandedSchemaHistory, setExpandedSchemaHistory] = useState<
    ReadonlySet<string>
  >(new Set())
  const expandedSchemaHistoryRef = useRef(expandedSchemaHistory)
  useEffect(() => {
    expandedSchemaHistoryRef.current = expandedSchemaHistory
  }, [expandedSchemaHistory])
  const [schemaHistory, setSchemaHistory] = useState<
    Record<string, SchemaHistoryState>
  >({})
  const [deletingSchema, setDeletingSchema] = useState<{
    extractionSchemaId: string
    name: string
    /** Set once a plain delete was refused for having Extractions — the
     *  dialog stays open with a stronger warning, and confirming again
     *  retries with `force: true`. */
    blocked: boolean
  } | null>(null)
  const [previewingSchema, setPreviewingSchema] = useState<{
    extractionSchemaId: string
    schemaRevisionId: string
    name: string
  } | null>(null)
  const [comparingSchema, setComparingSchema] = useState<{
    extractionSchemaId: string
    revisions: readonly SchemaRevisionSummary[]
    fromRevisionId: string
    toRevisionId: string
  } | null>(null)
  const schemaActionReturnFocus = useRef<HTMLElement>(null)
  const [spreadsheet, setSpreadsheet] = useState<
    | { status: 'loading' }
    | { status: 'ready'; version: ProjectSpreadsheetVersion | null }
    | { status: 'error'; message: string }
  >({ status: 'loading' })
  const [spreadsheetUploading, setSpreadsheetUploading] = useState(false)
  const [spreadsheetError, setSpreadsheetError] = useState<string | null>(null)
  const [spreadsheetDragging, setSpreadsheetDragging] = useState(false)
  const [showFormatExample, setShowFormatExample] = useState(false)
  const formatExampleTrigger = useRef<HTMLButtonElement>(null)
  const [separator, setSeparator] = useState('')
  const schemaList =
    settledSchemaList?.requestKey === schemaRequestKey
      ? settledSchemaList
      : null
  const deleteSourceReturnFocus = useRef<HTMLElement>(null)
  const batchApi = useBatchApi()
  const durableApi = useDurableApi()
  const projectApi = useProjectApi()
  const spreadsheetsSupported = projectApi.capabilities?.spreadsheets !== false
  const evaluationRoundsSupported = projectApi.capabilities?.evaluationRounds !== false
  const { downloadSource, downloadFailure } =
    useSourceDocumentDownload(projectContextId)
  const branch = branches[projectContextId]
  const project =
    branch?.status === 'ready'
      ? branch.detail.projectContext
      : projects.find(
          (candidate) => candidate.projectContextId === projectContextId,
        )
  // One list: this tab's uploads until Studio lists them, then Studio's
  // Source Ingestions. A succeeded one is the branch's Source Document.
  const listed = ingestions[projectContextId]
  // The detail read (`branch`) doesn't carry the persisted activity summary
  // (phase, schemaStabilised, …) — that only ever comes from the list read,
  // so it's looked up separately here regardless of which one supplied
  // `project` above.
  const projectSummary = projects.find(
    (candidate) => candidate.projectContextId === projectContextId,
  )?.summary
  const { queued, listed: serverIngestions } = pendingSources({ ingestingSources, ingestions }, projectContextId)
  // The ingest step's own unfinished work: a file still sending, or an
  // admitted Source Ingestion still queued or parsing. Terminal failures are
  // not "in flight" — they wait for the researcher, not the other way round.
  const sourcesInFlight =
    queued.some((source) => source.status !== 'failed') ||
    serverIngestions.some(isLiveIngestion)
  const nowMs = useNow(serverIngestions.some(isLiveIngestion))
  const summary = parsingSummary(serverIngestions, nowMs)
  const sourceStatus =
    branch?.status === 'loading'
      ? 'Loading Source Documents…'
      : [
          ...queued.map((source) =>
            source.status === 'failed'
              ? `${sourceName(source)}: failed. ${source.failure}`
              : `${sourceName(source)}: ${localStatus(source)}.`,
          ),
          ...serverIngestions.map((ingestion) =>
            ingestion.status === 'failed'
              ? `${ingestion.name}: failed. ${ingestion.failure.message}`
              : `${ingestion.name}: ${ingestion.status}.`,
          ),
        ].join(' ')
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set())
  const noteRowFailure = (workflowId: string, refused: { message: string } | null) =>
    setDismissFailures((current) => {
      const next = { ...current }
      if (refused) next[workflowId] = refused.message
      else delete next[workflowId]
      return next
    })
  const dismiss = async (workflowId: string) => {
    noteRowFailure(workflowId, await dismissIngestion(projectContextId, workflowId))
  }
  const retryIngestionRow = async (workflowId: string) => {
    setRetrying((current) => new Set(current).add(workflowId))
    noteRowFailure(workflowId, await retryIngestion(projectContextId, workflowId))
    setRetrying((current) => {
      const next = new Set(current)
      next.delete(workflowId)
      return next
    })
  }

  const addFiles = (files: readonly File[]) => {
    if (!files.length) return
    addSources(files.map((file) => ({ projectContextId, file, layout })))
  }

  useEffect(() => observeIngestions(projectContextId), [observeIngestions, projectContextId])
  async function uploadSpreadsheetFile(file: File) {
    setSpreadsheetUploading(true)
    setSpreadsheetError(null)
    try {
      const version = await uploadProjectSpreadsheet(projectContextId, file)
      setSpreadsheet({ status: 'ready', version })
    } catch (error) {
      setSpreadsheetError(
        error instanceof Error
          ? error.message
          : 'The spreadsheet could not be uploaded.',
      )
    } finally {
      setSpreadsheetUploading(false)
    }
  }

  function toggleSchemaHistory(extractionSchemaId: string) {
    setExpandedSchemaHistory((current) => {
      const next = new Set(current)
      if (next.has(extractionSchemaId)) next.delete(extractionSchemaId)
      else next.add(extractionSchemaId)
      return next
    })
    const loaded = schemaHistory[extractionSchemaId]
    if (loaded && loaded.status !== 'error') return
    setSchemaHistory((current) => ({
      ...current,
      [extractionSchemaId]: { status: 'loading' },
    }))
    durableApi.listSchemaRevisions(projectContextId, extractionSchemaId).then(
      (revisions) => {
        setSchemaHistory((current) => ({
          ...current,
          [extractionSchemaId]: { status: 'ready', revisions },
        }))
      },
      (error: unknown) => {
        setSchemaHistory((current) => ({
          ...current,
          [extractionSchemaId]: {
            status: 'error',
            message:
              error instanceof Error
                ? error.message
                : 'Could not load version history.',
          },
        }))
      },
    )
  }

  useEffect(() => {
    if (tab !== 'schemas' || !durableApi.subscribeSchemaSync) return
    return durableApi.subscribeSchemaSync(projectContextId, (event) => {
      if (event.kind === 'focus' && schemaListPendingRef.current) return
      setSchemaSyncVersion((value) => value + 1)
      setHistorySyncVersion((value) => value + 1)
      setSchemaHistory((current) => {
        const expanded = expandedSchemaHistoryRef.current
        if (expanded.size === 0) {
          return Object.keys(current).length === 0 ? current : {}
        }
        const next: Record<string, SchemaHistoryState> = {}
        for (const id of expanded) {
          if (current[id]) next[id] = current[id]
        }
        return next
      })
    })
  }, [durableApi, projectContextId, tab])

  useEffect(() => {
    if (tab !== 'schemas' || historySyncVersion === 0) return
    const expandedIds = [...expandedSchemaHistory]
    if (expandedIds.length === 0) return
    const controller = new AbortController()
    for (const extractionSchemaId of expandedIds) {
      void durableApi
        .listSchemaRevisions(projectContextId, extractionSchemaId, undefined, controller.signal)
        .then(
        (revisions) => {
          if (controller.signal.aborted) return
          setSchemaHistory((current) => ({
            ...current,
            [extractionSchemaId]: { status: 'ready', revisions },
          }))
        },
        () => {
          // Keep existing visible history on transient error; deleted schemas disappear from schemaList.
        },
      )
    }
    return () => controller.abort()
    // Only re-fetch expanded rows when a schema sync event fires; expanding a row is handled by toggleSchemaHistory.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectContextId, tab, historySyncVersion])

  useEffect(() => {
    if (tab !== 'schemas') return
    const controller = new AbortController()
    schemaListPendingRef.current = true
    batchApi.listExtractionSchemas(projectContextId, undefined, controller.signal).then(
      (schemas) => {
        if (controller.signal.aborted) return
        setSettledSchemaList({
          status: 'ready',
          requestKey: schemaRequestKey,
          schemas,
        })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setSettledSchemaList({
          status: 'error',
          requestKey: schemaRequestKey,
          message: error instanceof Error ? error.message : 'Unknown error.',
        })
      },
    ).finally(() => {
      schemaListPendingRef.current = false
    })
    return () => controller.abort()
  }, [batchApi, projectContextId, schemaRequestKey, schemaSyncVersion, tab])

  // A template from the uploaded spreadsheet is saved as an ordinary Extraction Schema by the request that builds it,
  // then listed and edited like any other.
  const [spreadsheetTemplate, setSpreadsheetTemplate] = useState<
    { status: 'idle' | 'building' | 'saved' } | { status: 'failed'; message: string }
  >({ status: 'idle' })
  async function createSchemaFromSpreadsheet(hierarchySeparator: string | undefined) {
    setSpreadsheetTemplate({ status: 'building' })
    try {
      await createSpreadsheetBatchSchemaSuggestion(projectContextId, hierarchySeparator)
      setSpreadsheetTemplate({ status: 'saved' })
      setSchemaRetry((attempt) => attempt + 1)
      // A first template moves the project's workflow phase (schema -> pilot): refresh the stepper's summary.
      refreshProjects()
    } catch (error) {
      setSpreadsheetTemplate({
        status: 'failed',
        message: error instanceof Error ? error.message : 'The template could not be built from the spreadsheet.',
      })
    }
  }

  const allSourceDocuments =
    branch?.status === 'ready' ? branch.detail.sourceDocuments : []
  // Continue opens the chat where the researcher left it: the project's open document, else its first.
  const continueDocument = allSourceDocuments.find(({ sourceDocumentId }) => sourceDocumentId === activeDocumentId)
    ?? allSourceDocuments[0] ?? null

  // A codebook import from the Schemas tab starts a new Extraction Schema of
  // its own: no document's schema editor is open to write into.
  const codebookTarget: SchemaImportTarget = {
    operationScope: () => ({ projectContextId, extractionSchemaId: null }),
    snapshot: () => ({ draftVersion: 0, extractionSchemaId: null }),
    async confirmDefinition(definition, workbookName) {
      if (!projectApi.createExtractionSchema) {
        throw new Error('Creating a template from a codebook is not available here.')
      }
      await projectApi.createExtractionSchema(
        projectContextId,
        definition,
        defaultSchemaName(workbookName),
      )
      setSchemaRetry((attempt) => attempt + 1)
      refreshProjects()
    },
  }

  const spreadsheetShown =
    spreadsheetExpanded ??
    ((spreadsheet.status === 'ready' && spreadsheet.version !== null) ||
      spreadsheetUploading ||
      spreadsheetTemplate.status !== 'idle')

  useEffect(() => {
    if (tab !== 'schemas' || !spreadsheetsSupported) return
    const controller = new AbortController()
    void (async () => {
      setSpreadsheet({ status: 'loading' })
      try {
        const version = await getCurrentProjectSpreadsheet(
          projectContextId,
          controller.signal,
        )
        if (controller.signal.aborted) return
        setSpreadsheet({ status: 'ready', version })
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        setSpreadsheet({
          status: 'error',
          message: error instanceof Error ? error.message : 'Unknown error.',
        })
      }
    })()
    return () => controller.abort()
  }, [projectContextId, tab, schemaRequestKey, spreadsheetsSupported])

  // Going back to zero schemas (the last one was just deleted) -> there's
  // nothing left in Schema history, so jump straight back to creating one
  // instead of leaving the researcher looking at an empty list.
  useEffect(() => {
    if (schemaList?.status !== 'ready') return
    const count = schemaList.schemas.length
    const previous = previousSchemaCount.current
    previousSchemaCount.current = count
    if (previous !== null && previous > 0 && count === 0)
      generateSchemaSectionRef.current?.focus()
  }, [schemaList])

  if (branch?.status === 'error')
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="flex flex-col items-center gap-4">
          <EmptyState
            className="max-w-sm bg-surface [overflow-wrap:anywhere]"
            icon="▢"
            title={
              branch.failure.code === 'not_found'
                ? 'That project no longer exists'
                : 'Could not load this project'
            }
            description={branch.failure.message}
            tone="danger"
          />
          <Button
            variant="secondary"
            size="md"
            onClick={() => loadBranch(projectContextId, true)}
          >
            Try again
          </Button>
        </div>
      </div>
    )

  return (
    <ProjectPageView
      project={project}
      onRename={(name) => renameProject(projectContextId, name)}
      onDelete={() => deleteProject(projectContextId)}
      onHome={() => onNavigate({ kind: 'root' })}
      tab={tab}
      onTab={(tab) => onNavigate({ kind: 'project', projectContextId, tab })}
      status={
        <>
          {projectSummary && (
            <ProjectStatus
              summary={projectSummary}
              sourcesInFlight={sourcesInFlight}
              onContinue={continueDocument ? () => onOpenSourceDocument(projectContextId, continueDocument.sourceDocumentId, continueDocument.name) : null}
              batch={{
                // Extracting and reviewing open in Runs & exports, where the batch's preparation and grid are.
                extract: () => { setGuidedRequest('batch'); onNavigate({ kind: 'project', projectContextId, tab: 'extractions' }) },
                review: () => { setGuidedRequest('review'); onNavigate({ kind: 'project', projectContextId, tab: 'extractions' }) },
                upload: () => fileInput.current?.click(),
                exported: { projectContextId, name: project?.name ?? 'Project',
                  documents: allSourceDocuments.map(({ sourceDocumentId, name }) => ({ id: sourceDocumentId, name })) },
              }}
            />
          )}

          {evaluationRoundsSupported && (
            <EvaluationRoundsPanel projectContextId={projectContextId} />
          )}
        </>
      }
      sources={
        <ProjectSources
          documents={branch?.status === 'ready' ? branch.detail.sourceDocuments : undefined}
          picker={{ addFiles }}
          inputRef={fileInput}
          status={sourceStatus}
          onOpen={({ sourceDocumentId, name }) => onOpenSourceDocument(projectContextId, sourceDocumentId, name)}
          onReprocess={({ sourceDocumentId, name }) => setReprocessingSource({ sourceDocumentId, name })}
          onDownload={downloadSource}
          onDelete={({ sourceDocumentId, name }, trigger) => {
            deleteSourceReturnFocus.current = trigger
            setDeletingSource({ sourceDocumentId, name })
          }}
          controls={
            <label className="mt-2 flex items-center justify-end gap-2 text-xs text-ink-muted">
              Page layout
              <select
                className="h-8 rounded-md border border-line bg-surface px-2 text-xs text-ink outline-none hover:border-line-strong focus-visible:border-accent"
                value={layout}
                onChange={(event) => setLayout(event.target.value as SourceLayout)}
              >
                <option value="pages">Single pages</option>
                <option value="spreads">Scanned two-page spreads</option>
              </select>
            </label>
          }
          notices={
            <>
              {downloadFailure && (
                <p className="mt-3 text-xs text-danger [overflow-wrap:anywhere]" role="alert">
                  {downloadFailure}
                </p>
              )}

              {listed?.stale && (
                <p className="py-2 text-xs text-ink-muted">
                  Ingestion status is unavailable; retrying.
                </p>
              )}

              {branch?.status === 'loading' && (
                <p className="py-4 text-xs text-ink-muted" aria-busy="true">
                  Loading Source Documents…
                </p>
              )}

              {/* Visual only: the countdown would re-announce every tick; the sr-only status names each state. */}
              {summary && (
                <p className="py-2 text-xs text-ink-muted">
                  {summary}
                </p>
              )}
            </>
          }
          pending={(queued.length > 0 || serverIngestions.length > 0) && (
            <>
              {/* In-flight first: new work stays visible without scrolling. */}
              {queued.map((source) => (
                <li
                  className="flex items-center gap-3 px-1 py-3"
                  key={source.itemId}
                >
                  <PdfIcon />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-semibold text-ink" title={sourceName(source)}>
                      {sourceName(source)}
                    </span>
                    {source.status === 'failed' ? (
                      <span className="block text-[11px] leading-snug text-danger [overflow-wrap:anywhere]">
                        {source.failure}
                      </span>
                    ) : (
                      <span className="block text-[11px] text-ink-faint">
                        <span>{localLabel(source)}</span>
                      </span>
                    )}
                  </span>
                  {source.status === 'failed' &&
                    source.validationFailure === undefined && (
                    <Button
                      onClick={() => retrySource(source.itemId)}
                      aria-label={`Retry ${sourceName(source)}`}
                    >
                      Retry
                    </Button>
                    )}
                </li>
              ))}
              {serverIngestions.map((ingestion) => (
                <li
                  className="flex items-center gap-3 px-1 py-3"
                  key={ingestion.workflowId}
                >
                  <PdfIcon />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-semibold text-ink" title={ingestion.name}>
                      {ingestion.name}
                    </span>
                    {ingestion.status === 'failed' ? (
                      <span className="block text-[11px] leading-snug text-danger [overflow-wrap:anywhere]">
                        {ingestion.failure.message}
                        {dismissFailures[ingestion.workflowId] && (
                          <span className="block">{dismissFailures[ingestion.workflowId]}</span>
                        )}
                      </span>
                    ) : (
                      <span className="block text-[11px] text-ink-faint">
                        {liveIngestionLabel(ingestion, nowMs)}
                      </span>
                    )}
                  </span>
                  {ingestion.status === 'failed' && (
                    <span className="flex shrink-0 gap-2">
                      {/* Studio kept the PDF: Retry needs no new upload. */}
                      {ingestion.retryable ? (
                        <Button
                          onClick={() => void retryIngestionRow(ingestion.workflowId)}
                          disabled={retrying.has(ingestion.workflowId)}
                          aria-label={`Retry ${ingestion.name}`}
                        >
                          Retry
                        </Button>
                      ) : (
                        <Button
                          onClick={() => fileInput.current?.click()}
                          aria-label={`Upload ${ingestion.name} again`}
                        >
                          Upload again
                        </Button>
                      )}
                      <Button
                        onClick={() => void dismiss(ingestion.workflowId)}
                        aria-label={`Dismiss ${ingestion.name}`}
                      >
                        Dismiss
                      </Button>
                    </span>
                  )}
                </li>
              ))}
            </>
          )}
        />
      }
      templates={
        <>
          {/* Every template this project has used, in view: the chat makes and changes them, here they are kept. */}
          <section
            ref={generateSchemaSectionRef}
            tabIndex={-1}
            className="-mx-3 -mt-3 mb-6 space-y-1 rounded-md border-b border-line px-3 pb-6 pt-3 outline-none"
            aria-label="Your templates"
          >
            <h2 className="text-xs font-bold text-ink">Your templates</h2>
            {schemaList?.status === 'ready' ? (
              schemaList.schemas.length === 0 ? (
                <p className="text-[11px] text-ink-faint">
                  No templates yet. Open any document above: its chat suggests one from it.
                </p>
              ) : (
                <ul className="divide-y divide-line">
                  {schemaList.schemas.map((schema) => {
                    const updatedAt =
                      schema.currentRevision?.createdAt ?? schema.createdAt
                    const expanded = expandedSchemaHistory.has(
                      schema.extractionSchemaId,
                    )
                    const history = schemaHistory[schema.extractionSchemaId]
                    const orderedRevisions =
                      history?.status === 'ready'
                        ? [...history.revisions].sort((a, b) => b.revisionNumber - a.revisionNumber)
                        : []
                    const latestRevision = orderedRevisions[0]
                    const previousRevision = orderedRevisions[1]
                    return (
                      <li className="px-1 py-3" key={schema.extractionSchemaId}>
                        <SchemaNameEditor
                          name={schema.name}
                          className="text-xs font-semibold text-ink"
                          onSubmit={async (name) => {
                            try {
                              if (!projectApi.renameExtractionSchema) {
                                return 'Renaming templates is not available here.'
                              }
                              const renamed = await projectApi.renameExtractionSchema(
                                projectContextId,
                                schema.extractionSchemaId,
                                name,
                              )
                              setSettledSchemaList((current) =>
                                current?.status === 'ready' &&
                                current.requestKey === schemaRequestKey
                                  ? {
                                      ...current,
                                      schemas: current.schemas.map((item) =>
                                        item.extractionSchemaId ===
                                        renamed.extractionSchemaId
                                          ? { ...item, name: renamed.name }
                                          : item,
                                      ),
                                    }
                                  : current,
                              )
                              return null
                            } catch (error) {
                              return error instanceof Error
                                ? error.message
                                : 'Template could not be renamed.'
                            }
                          }}
                        />
                        <dl className="mt-1 flex gap-3 text-[11px] text-ink-faint">
                          <div>
                            <dt className="sr-only">Current version</dt>
                            <dd>
                              {schema.currentRevision
                                ? `Current version ${schema.currentRevision.revisionNumber}`
                                : 'No current version'}
                            </dd>
                          </div>
                          <div>
                            <dt className="sr-only">Updated</dt>
                            <dd>
                              <time dateTime={updatedAt}>
                                Updated{' '}
                                {new Date(updatedAt).toLocaleDateString(
                                  undefined,
                                  {
                                    dateStyle: 'medium',
                                  },
                                )}
                              </time>
                            </dd>
                          </div>
                        </dl>
                        <div className="mt-1.5 flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              toggleSchemaHistory(schema.extractionSchemaId)
                            }
                            aria-expanded={expanded}
                            className="text-[11px] font-semibold text-accent"
                          >
                            {expanded
                              ? 'Hide version history'
                              : 'Show version history'}
                          </button>
                          {schema.currentRevision && (
                            <button
                              type="button"
                              onClick={(event) => {
                                schemaActionReturnFocus.current =
                                  event.currentTarget
                                setPreviewingSchema({
                                  extractionSchemaId:
                                    schema.extractionSchemaId,
                                  schemaRevisionId:
                                    schema.currentRevision!.schemaRevisionId,
                                  name: schema.name,
                                })
                              }}
                              className="text-[11px] font-semibold text-accent"
                            >
                              View fields
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(event) => {
                              schemaActionReturnFocus.current =
                                event.currentTarget
                              setDeletingSchema({
                                extractionSchemaId:
                                  schema.extractionSchemaId,
                                name: schema.name,
                                blocked: false,
                              })
                            }}
                            className="text-[11px] font-semibold text-danger"
                          >
                            Delete
                          </button>
                        </div>
                        {expanded && (
                          <div className="mt-2 rounded-md border border-line bg-ink/[0.02] p-2">
                            {!history || history.status === 'loading' ? (
                              <p
                                className="text-[11px] text-ink-muted"
                                aria-busy="true"
                              >
                                Loading versions…
                              </p>
                            ) : history.status === 'error' ? (
                              <p
                                className="text-[11px] text-danger [overflow-wrap:anywhere]"
                                role="alert"
                              >
                                {history.message}
                              </p>
                            ) : (
                              <div className="space-y-2">
                                {latestRevision && previousRevision && (
                                  <div className="flex items-center justify-end">
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        schemaActionReturnFocus.current = event.currentTarget
                                        setComparingSchema({
                                          extractionSchemaId: schema.extractionSchemaId,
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
                                  {history.revisions.map((revision) => (
                                    <li
                                      key={revision.schemaRevisionId}
                                      className="flex items-center justify-between gap-2 text-[11px]"
                                    >
                                      <span>
                                        <span className="font-semibold text-ink">
                                          v{revision.revisionNumber}
                                        </span>{' '}
                                        <span className="text-ink-muted">
                                          {new Date(
                                            revision.createdAt,
                                          ).toLocaleDateString(undefined, {
                                            dateStyle: 'medium',
                                          })}
                                        </span>
                                      </span>
                                      <div className="flex items-center gap-2">
                                        {latestRevision &&
                                          revision.schemaRevisionId !== latestRevision.schemaRevisionId && (
                                            <button
                                              type="button"
                                              aria-label={`Compare v${revision.revisionNumber} with v${latestRevision.revisionNumber}`}
                                              onClick={(event) => {
                                                schemaActionReturnFocus.current = event.currentTarget
                                                setComparingSchema({
                                                  extractionSchemaId: schema.extractionSchemaId,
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
                                          {revision.stabilisedAt
                                            ? 'Approved'
                                            : 'Not approved yet'}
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
              )
            ) : schemaList?.status === 'error' ? (
              <div className="flex flex-col items-center gap-3 py-6 text-center">
                <p className="text-xs text-danger [overflow-wrap:anywhere]" role="alert">
                  Could not load templates. {schemaList.message}
                </p>
                <Button onClick={() => setSchemaRetry((attempt) => attempt + 1)}>
                  Retry
                </Button>
              </div>
            ) : (
              <p
                className="py-6 text-center text-xs text-ink-muted"
                aria-busy="true"
              >
                Loading templates…
              </p>
            )}
          </section>

          <section
            className="mb-6 space-y-1 border-b border-line pb-6"
            aria-label="From a codebook"
          >
            <h2 className="text-xs font-bold text-ink-muted">
              <button
                type="button"
                onClick={() => setCodebookOpen(true)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <span aria-hidden="true" className="inline-block text-[10px]">
                  ＋
                </span>
                Or import an Excel codebook…
              </button>
            </h2>
            <p className="text-[11px] text-ink-faint">
              Each codebook column becomes a template field.
            </p>
            <SchemaImport
              schema={codebookTarget}
              disabled={!projectApi.createExtractionSchema}
              open={codebookOpen}
              onClose={() => setCodebookOpen(false)}
              previewWorkbook={projectApi.previewWorkbook}
            />
          </section>

          {spreadsheetsSupported && (
            <section
              className="mb-6 space-y-3 border-b border-line pb-6"
              aria-label="From a spreadsheet"
            >
            <h2 className="text-xs font-bold text-ink-muted">
              <button
                type="button"
                aria-expanded={spreadsheetShown}
                aria-controls="project-spreadsheet-schema"
                onClick={() => setSpreadsheetExpanded(!spreadsheetShown)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <span
                  aria-hidden="true"
                  className={`inline-block text-[10px] transition-transform ${spreadsheetShown ? 'rotate-90' : ''}`}
                >
                  ▶
                </span>
                Or suggest a template from a spreadsheet of examples
              </button>
            </h2>
            {spreadsheetShown && (
              <div id="project-spreadsheet-schema" className="space-y-3">
                <button
                  ref={formatExampleTrigger}
                  type="button"
                  onClick={() => setShowFormatExample(true)}
                  className="text-[11px] font-semibold text-accent underline decoration-dotted underline-offset-2 outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  How should I format my spreadsheet?
                </button>
                {showFormatExample && (
                  <SpreadsheetFormatExampleDialog
                    onDismiss={() => setShowFormatExample(false)}
                    returnFocusRef={formatExampleTrigger}
                  />
                )}

                {spreadsheet.status === 'error' && (
                  <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
                    Could not load this project's spreadsheet. {spreadsheet.message}
                  </p>
                )}
                {spreadsheet.status === 'ready' && spreadsheet.version && (
                  <p className="text-[11px] text-ink-faint [overflow-wrap:anywhere]">
                    Current spreadsheet:{' '}
                    <span className="font-semibold text-ink">
                      {spreadsheet.version.originalFilename}
                    </span>{' '}
                    (revision {spreadsheet.version.revisionNumber}, uploaded{' '}
                    {new Date(spreadsheet.version.createdAt).toLocaleDateString(
                      undefined,
                      { dateStyle: 'medium' },
                    )}
                    )
                  </p>
                )}

                <div className="flex flex-col gap-3">
                  <label
                    className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-4 text-center text-xs font-semibold outline-none transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 ${
                      spreadsheetDragging
                        ? 'border-accent bg-accent-soft text-accent'
                        : 'border-line-strong text-ink hover:border-accent'
                    }`}
                    onDragEnter={(event) => {
                      event.preventDefault()
                      setSpreadsheetDragging(true)
                    }}
                    onDragOver={(event) => event.preventDefault()}
                    onDragLeave={(event) => {
                      const next = event.relatedTarget
                      if (
                        !(next instanceof Node) ||
                        !event.currentTarget.contains(next)
                      )
                        setSpreadsheetDragging(false)
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      setSpreadsheetDragging(false)
                      const file = event.dataTransfer.files[0]
                      if (file) uploadSpreadsheetFile(file)
                    }}
                  >
                    {spreadsheetUploading
                      ? 'Uploading…'
                      : spreadsheet.status === 'ready' && spreadsheet.version
                        ? 'Drop to replace, or click to browse'
                        : 'Drop a spreadsheet here, or click to browse'}
                    <input
                      className="sr-only"
                      type="file"
                      accept=".xlsx,.xls,.csv"
                      disabled={spreadsheetUploading}
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        if (file) uploadSpreadsheetFile(file)
                      }}
                    />
                  </label>

                  <details className="text-[11px] text-ink-muted">
                    <summary className="cursor-pointer select-none font-semibold">
                      Options
                    </summary>
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      <label className="inline-flex items-center gap-1.5">
                        Hierarchy separator
                        <input
                          className="h-7 w-14 rounded-md border border-line bg-surface px-2 text-xs text-ink outline-none focus-visible:border-accent"
                          type="text"
                          maxLength={1}
                          placeholder="none"
                          aria-label="Hierarchy separator (optional)"
                          value={separator}
                          onChange={(event) => setSeparator(event.target.value)}
                        />
                      </label>

                    </div>
                  </details>

                  <Button
                    size="sm"
                    className="self-start"
                    disabled={
                      spreadsheet.status !== 'ready' ||
                      !spreadsheet.version ||
                      spreadsheetTemplate.status === 'building'
                    }
                    onClick={() =>
                      void createSchemaFromSpreadsheet(
                        separator.trim() || undefined,
                      )
                    }
                  >
                    Generate template suggestion
                  </Button>
                </div>

                {spreadsheetError && (
                  <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
                    {spreadsheetError}
                  </p>
                )}
                {spreadsheetTemplate.status === 'building' && (
                  <p className="text-xs text-ink-muted" aria-busy="true">
                    Building…
                  </p>
                )}
                {spreadsheetTemplate.status === 'failed' && (
                  <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
                    {spreadsheetTemplate.message}
                  </p>
                )}
                {spreadsheetTemplate.status === 'saved' && (
                  <p className="text-[11px] text-ink-muted" role="status">
                    Saved as a new Extraction Template named after the spreadsheet, listed above. Open it to review or
                    edit its fields.
                  </p>
                )}
              </div>
            )}
            </section>
          )}
        </>
      }
      runs={
        <BatchExtractionsPanel
          // A different Project Context is different research state, never a
          // continuation of what this panel currently shows.
          key={projectContextId}
          projectContextId={projectContextId}
          sourceDocuments={
            branch?.status === 'ready' ? branch.detail.sourceDocuments : []
          }
          openBatchExtractionId={
            resource.tab === 'extractions'
              ? (resource.batchExtractionId ?? null)
              : null
          }
          openBatchExtractionView={
            resource.tab === 'extractions' ? (resource.view ?? null) : null
          }
          openBatchCompare={
            resource.tab === 'extractions' ? (resource.compare ?? null) : null
          }
          pilotSchemaRevisionId={
            resource.tab === 'extractions'
              ? (resource.pilotSchemaRevisionId ?? null)
              : null
          }
          summary={projectSummary ?? null}
          guidedRequest={guidedRequest}
          onGuidedRequestHandled={() => setGuidedRequest(null)}
          onNavigate={onNavigate}
          onProgressChange={refreshProjects}
        />
      }
    >
      {reprocessingSource && (
        <ReprocessSourceModal
          source={{ ...reprocessingSource, projectContextId }}
          onClose={() => setReprocessingSource(null)}
        />
      )}
      {deletingSource && (
        <DeleteDialog
          title="Delete Source Document"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{deletingSource.name}” permanently removes its
              annotations and extractions. This cannot be undone.
            </span>
          }
          onConfirm={() =>
            deleteSourceDocument(
              projectContextId,
              deletingSource.sourceDocumentId,
            )
          }
          onCancel={() => setDeletingSource(null)}
          returnFocusRef={deleteSourceReturnFocus}
        />
      )}
      {deletingSchema && (
        <DeleteDialog
          title="Delete template"
          description={
            deletingSchema.blocked ? (
              <span className="[overflow-wrap:anywhere]">
                “{deletingSchema.name}” has Extractions run against it.
                Deleting it anyway also permanently deletes those
                Extractions, along with its version history. This cannot be
                undone.
              </span>
            ) : (
              <span className="[overflow-wrap:anywhere]">
                Deleting “{deletingSchema.name}” permanently removes it and
                its version history. This cannot be undone.
              </span>
            )
          }
          confirmLabel={deletingSchema.blocked ? 'Delete anyway' : undefined}
          onConfirm={async () => {
            try {
              if (!projectApi.deleteExtractionSchema) {
                return { message: 'Deleting templates is not available here.' }
              }
              await projectApi.deleteExtractionSchema(
                projectContextId,
                deletingSchema.extractionSchemaId,
                { force: deletingSchema.blocked },
              )
              setSettledSchemaList((current) =>
                current?.status === 'ready' &&
                current.requestKey === schemaRequestKey
                  ? {
                      ...current,
                      schemas: current.schemas.filter(
                        (item) =>
                          item.extractionSchemaId !==
                          deletingSchema.extractionSchemaId,
                      ),
                    }
                  : current,
              )
              // Its revisions, Extractions, reviews and Batch Extractions went with it: the project's summary (its phase
              // and counts) and its Batch Extractions are read again.
              refreshProjects()
              return null
            } catch (error) {
              if (
                (error instanceof ExtractionSchemaHasExtractionsError ||
                  extractBatchErrorCode(error) === 'extraction_schema_has_extractions') &&
                !deletingSchema.blocked
              ) {
                setDeletingSchema({ ...deletingSchema, blocked: true })
                return {
                  message:
                    error instanceof Error
                      ? error.message
                      : 'This template has extractions run against it.',
                }
              }
              return {
                message:
                  error instanceof Error
                    ? error.message
                    : 'Extraction Template could not be deleted.',
              }
            }
          }}
          onCancel={() => setDeletingSchema(null)}
          returnFocusRef={schemaActionReturnFocus}
        />
      )}
      {previewingSchema && (
        <SchemaFieldsPreviewDialog
          projectContextId={projectContextId}
          extractionSchemaId={previewingSchema.extractionSchemaId}
          schemaRevisionId={previewingSchema.schemaRevisionId}
          schemaName={previewingSchema.name}
          onDismiss={() => setPreviewingSchema(null)}
          returnFocusRef={schemaActionReturnFocus}
        />
      )}
      {(() => {
        if (!comparingSchema) return null
        if (
          schemaList?.status === 'ready' &&
          !schemaList.schemas.some((item) => item.extractionSchemaId === comparingSchema.extractionSchemaId)
        ) {
          return null
        }
        const liveHistory = schemaHistory[comparingSchema.extractionSchemaId]
        const liveRevisions =
          liveHistory?.status === 'ready' ? liveHistory.revisions : comparingSchema.revisions
        return (
          <SchemaRevisionDiffView
            layout="wide"
            projectContextId={projectContextId}
            extractionSchemaId={comparingSchema.extractionSchemaId}
            revisions={liveRevisions}
            initialFromRevisionId={comparingSchema.fromRevisionId}
            initialToRevisionId={comparingSchema.toRevisionId}
            onClose={() => {
              setComparingSchema(null)
              queueMicrotask(() => schemaActionReturnFocus.current?.focus())
            }}
          />
        )
      })()}
    </ProjectPageView>
  )
}
