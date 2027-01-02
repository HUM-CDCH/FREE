import { ReprocessSourceModal } from './ReprocessSourceModal'
import { sourceName } from '../sourceIngestionMachine'
import { useEffect, useRef, useState } from 'react'
import type { NavigableRoute, ProjectResource } from '../projectNavigation'
import type { SourceIngestionItem, SourceLayout } from '../sourceIngestionMachine'
import ProjectPageView from './ProjectPageView'
import ProjectSources from './ProjectSources'
import { PdfIcon } from './projectIcons'
import ProjectSpreadsheetPanel from './ProjectSpreadsheetPanel'
import { isLiveIngestion } from '../../shared/sourceDocumentIngestion.contract'
import { useBatchApi, type ExtractionSchemaListItem } from '../batchApi'
import { useDurableApi } from '../durableApi'
import { useProjectApi } from '../projectApi'
import { ProjectIngestions, ProjectCodebook } from './ProjectImports'
import type { SchemaImportTarget } from '../SchemaImport'
import { defaultSchemaName } from '../schemaNames'
import ProjectTemplates from './ProjectTemplates'
import { Button, DeleteSourceDialog, EmptyState } from '../ui'
import BatchExtractionsPanel from './BatchExtractionsPanel'
import { useSourceDocumentDownload } from './useSourceDocumentDownload'
import { pendingSources, useProjectContexts } from './useProjectContexts'
import ProjectStatus from './ProjectStatus'
import { parsingSummary, useNow } from './ingestionEstimate'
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
  // The saved extraction settings a Batch Extraction pins: the spreadsheet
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
    selectTemplate,
    deleteSourceDocument,
    refreshProjects,
  } = useProjectContexts()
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
  const [codebookOpen, setCodebookOpen] = useState(false)
  const [settledSchemaList, setSettledSchemaList] =
    useState<SchemaListState | null>(null)
  const [schemaRetry, setSchemaRetry] = useState(0)
  const [schemaSyncVersion, setSchemaSyncVersion] = useState(0)
  const schemaListPendingRef = useRef(false)
  const schemaRequestKey = `${projectContextId}:${schemaRetry}`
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
  const listedProject = projects.find(candidate => candidate.projectContextId === projectContextId)
  const projectSummary = listedProject?.summary
  const activeTemplate = listedProject?.templateSummaries?.find(item =>
    item.summary.currentSchemaRevisionId === projectSummary?.currentSchemaRevisionId)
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
  const addFiles = (files: readonly File[]) => {
    if (!files.length) return
    addSources(files.map((file) => ({ projectContextId, file, layout })))
  }

  useEffect(() => observeIngestions(projectContextId), [observeIngestions, projectContextId])

  useEffect(() => {
    if (tab !== 'schemas' || !durableApi.subscribeSchemaSync) return
    return durableApi.subscribeSchemaSync(projectContextId, (event) => {
      if (event.kind === 'focus' && schemaListPendingRef.current) return
      setSchemaSyncVersion((value) => value + 1)
    })
  }, [durableApi, projectContextId, tab])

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
      const revision = await projectApi.createExtractionSchema(
        projectContextId,
        definition,
        defaultSchemaName(workbookName),
      )
      selectTemplate?.(projectContextId, revision.extractionSchemaId)
      setSchemaRetry((attempt) => attempt + 1)
      refreshProjects()
    },
  }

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
          {activeTemplate && (
            <label className="flex min-w-0 flex-wrap items-center gap-2 text-compact text-ink-muted">
              <span className="font-semibold text-ink">Active template</span>
              {selectTemplate && (listedProject?.templateSummaries?.length ?? 0) > 1 ? (
                <select
                  aria-label="Active template"
                  className="min-w-0 max-w-full rounded-control border border-line-strong bg-canvas px-2 py-1 text-compact text-ink focus-visible:border-accent"
                  value={activeTemplate.extractionSchemaId}
                  onChange={event => selectTemplate(projectContextId, event.target.value)}
                >
                  {listedProject?.templateSummaries?.map(item => (
                    <option key={item.extractionSchemaId} value={item.extractionSchemaId}>
                      {item.name}{item.summary.schemaStabilised ? ' (Approved)' : ' (Draft)'} · v{item.revisionNumber}
                    </option>
                  ))}
                </select>
              ) : <span>{activeTemplate.name} · v{activeTemplate.revisionNumber}</span>}
            </label>
          )}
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
              <ProjectIngestions
                key={projectContextId}
                ingestions={serverIngestions}
                nowMs={nowMs}
                onRetry={id => retryIngestion(projectContextId, id)}
                onDismiss={id => dismissIngestion(projectContextId, id)}
                onUpload={() => fileInput.current?.click()}
              />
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
                <ProjectTemplates
                  activeId={activeTemplate?.extractionSchemaId}
                  onSelect={selectTemplate ? id => selectTemplate(projectContextId, id) : undefined}
                  schemas={schemaList.schemas.map(schema => ({
                    id: schema.extractionSchemaId,
                    name: schema.name,
                    createdAt: schema.createdAt,
                    latestCreatedAt: schema.currentRevision?.createdAt,
                    latestRevisionNumber: schema.currentRevision?.revisionNumber,
                    latestRevisionId: schema.currentRevision?.schemaRevisionId,
                  }))}
                  projectContextId={projectContextId}
                  durableApi={durableApi}
                  projectApi={projectApi}
                  syncVersion={schemaSyncVersion}
                  allowForceDelete
                  onDeleted={id => {
                    if (activeTemplate?.extractionSchemaId === id) selectTemplate?.(projectContextId, null)
                    setSettledSchemaList((current) =>
                      current?.status === 'ready' &&
                      current.requestKey === schemaRequestKey
                        ? {
                            ...current,
                            schemas: current.schemas.filter(item => item.extractionSchemaId !== id),
                          }
                        : current,
                    )
                    // Its revisions, Extractions, reviews and Batch Extractions went with it: the project's summary (its phase
                    // and counts) and its Batch Extractions are read again.
                    refreshProjects()
                  }}
                  onRenamed={(id, name) => {
                    refreshProjects()
                    setSettledSchemaList(current =>
                      current?.status === 'ready' && current.requestKey === schemaRequestKey
                        ? {
                            ...current,
                            schemas: current.schemas.map(item => item.extractionSchemaId === id ? { ...item, name } : item),
                          }
                        : current,
                    )
                  }}
                />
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

          <ProjectCodebook
            schema={codebookTarget}
            disabled={!projectApi.createExtractionSchema}
            open={codebookOpen}
            onOpen={() => setCodebookOpen(true)}
            onClose={() => setCodebookOpen(false)}
            previewWorkbook={projectApi.previewWorkbook}
          />

          {spreadsheetsSupported && projectApi.spreadsheet && tab === 'schemas' && (
            <ProjectSpreadsheetPanel
              key={projectContextId}
              projectContextId={projectContextId}
              api={projectApi.spreadsheet}
              onSaved={() => {
                setSchemaRetry((attempt) => attempt + 1)
                refreshProjects()
              }}
            />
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
          activeTemplateId={activeTemplate?.extractionSchemaId}
          onSelectTemplate={selectTemplate ? id => selectTemplate(projectContextId, id) : undefined}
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
        <DeleteSourceDialog
          name={deletingSource.name}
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
    </ProjectPageView>
  )
}
