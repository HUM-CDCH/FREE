import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import type { SchemaRevision, SchemaRevisionSummary } from '../../shared/schemaRevision.contract'
import type { ProjectApi } from '../projectApi'
import type { DurableApi } from '../durableApi'
import SchemaNameEditor from '../SchemaNameEditor'
import SchemaRevisionDiffView from '../SchemaRevisionDiffView'
import { useTemplateHistory } from '../useTemplateHistory'
import SchemaView from '../SchemaView'
import { ExtractionSchemaHasExtractionsError } from '../schemaRevisions'
import { extractBatchErrorCode } from '../batchApi'
import { Button, DeleteDialog, ModalDialog } from '../ui'

type RevisionReader = Pick<DurableApi, 'getSchemaRevision' | 'listSchemaRevisions'>

function SchemaFieldsPreview({ revision }: { revision: SchemaRevision }) {
  return <SchemaView definition={revision} recordScope={revision.recordScope} />
}

type SchemaFieldsPreviewState =
  | { status: 'loading' }
  | { status: 'ready'; revision: SchemaRevision }
  | { status: 'error'; message: string }

function SchemaFieldsPreviewDialog({
  durableApi,
  projectContextId,
  extractionSchemaId,
  schemaRevisionId,
  schemaName,
  onDismiss,
  returnFocusRef,
}: {
  durableApi: RevisionReader
  projectContextId: string
  extractionSchemaId: string
  schemaRevisionId: string
  schemaName: string
  onDismiss: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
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

type Template = {
  id: string
  name: string
  createdAt: string
  latestCreatedAt?: string | null
  latestRevisionId?: string | null
  latestRevisionNumber?: number | null
  latestFieldCount?: number
  latestStabilisedAt?: string | null
}

type TemplateActions = {
  projectContextId: string
  durableApi: RevisionReader
  syncVersion: number
  historyLimit?: number
  allowForceDelete?: boolean
  projectApi: Pick<ProjectApi, 'renameExtractionSchema' | 'deleteExtractionSchema'>
  onRenamed: (id: string, name: string) => void
  explainError?: (error: unknown) => string
  onDeleted: (id: string) => void
  onSelect?: (id: string) => void
  onOpen?: (id: string) => void
  activeId?: string
}

export default function ProjectTemplates({ schemas, ...actions }: TemplateActions & {
  schemas: readonly Template[]
}) {
  return (
    <ul className="divide-y divide-line">
      {schemas.map(schema => (
        <TemplateRow key={actions.projectContextId + ':' + schema.id} schema={schema} {...actions} />
      ))}
    </ul>
  )
}

// Only expanded rows fetch revisions. Keep an existing comparison visible during
// refresh, but never let a late response replace a more recent head or project.
function TemplateRow({
  schema, durableApi, projectContextId, syncVersion, historyLimit = 20, allowForceDelete,
  onSelect, onOpen, onDeleted, onRenamed, projectApi, explainError, activeId,
}: TemplateActions & { schema: Template }) {
  const returnFocusRef = useRef<HTMLElement>(null)
  const [deletingSchema, setDeletingSchema] = useState<{ name: string; blocked: boolean } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [history, setHistory] = useState<
    | { status: 'ready'; revisions: SchemaRevisionSummary[]; version: number; head?: string | null }
    | { status: 'error'; message: string }
  >()
  const [previewingSchema, setPreviewingSchema] = useState<{ schemaRevisionId: string; name: string } | null>(null)
  const [comparingSchema, setComparingSchema] = useState<{ fromRevisionId: string; toRevisionId: string } | null>(null)
  const updatedAt = schema.latestCreatedAt ?? schema.createdAt
  const isSelected = activeId === schema.id
  const cached = history?.status === 'ready' && history.version === syncVersion && history.head === schema.latestRevisionId
  useEffect(() => {
    if (!expanded || cached) return
    const controller = new AbortController()
    durableApi.listSchemaRevisions(projectContextId, schema.id, historyLimit, controller.signal).then(
      revisions => {
        if (!controller.signal.aborted) {
          setHistory({ status: 'ready', revisions, version: syncVersion, head: schema.latestRevisionId })
        }
      },
      error => {
        if (!controller.signal.aborted) {
          setHistory(current => current?.status === 'ready' ? current : {
            status: 'error',
            message: error instanceof Error ? error.message : 'Could not load version history.',
          })
        }
      },
    )
    return () => controller.abort()
  }, [expanded, cached, durableApi, projectContextId, schema.id, historyLimit, syncVersion, schema.latestRevisionId])

  async function onRename(id: string, name: string) {
    if (!projectApi.renameExtractionSchema) return 'Renaming templates is not available here.'
    try {
      const renamed = await projectApi.renameExtractionSchema(projectContextId, id, name)
      onRenamed(renamed.extractionSchemaId, renamed.name)
      return null
    } catch (error) {
      return explainError?.(error) ?? (error instanceof Error ? error.message : 'Template could not be renamed.')
    }
  }

  function toggleHistory() {
    if (!expanded && !cached) setHistory(undefined)
    setExpanded(!expanded)
  }

  const { revisions: orderedRevisions, more } = useTemplateHistory(
    history?.status === 'ready' ? history.revisions : undefined,
    (before, signal) => durableApi.listSchemaRevisions(projectContextId, schema.id, historyLimit, signal, before),
  )
  const [latestRevision, previousRevision] = orderedRevisions
  return (
    <li className="px-1 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <SchemaNameEditor
            name={schema.name}
            className="text-xs font-semibold text-ink"
            onSubmit={name => onRename(schema.id, name)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {isSelected && onSelect && (
            <span className="rounded-full bg-surface-muted px-1.5 py-0.5 text-[9.5px] font-semibold text-ink">
              Active
            </span>
          )}
          {schema.latestStabilisedAt !== undefined && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold ${
                schema.latestStabilisedAt
                  ? 'bg-green/10 text-green'
                  : 'bg-accent-soft text-accent'
              }`}
            >
              {schema.latestStabilisedAt ? 'Approved' : 'Not approved yet'}
            </span>
          )}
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
        {schema.latestFieldCount !== undefined && (
          <div>
            <dt className="sr-only">Fields</dt>
            <dd>{schema.latestFieldCount} {schema.latestFieldCount === 1 ? 'field' : 'fields'}</dd>
          </div>
        )}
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
        {onSelect && !isSelected && (
          <button
            type="button"
            onClick={() => onSelect(schema.id)}
            className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
          >
            Select
          </button>
        )}
        {onOpen && (
          <button
            type="button"
            onClick={() => {
              onSelect?.(schema.id)
              onOpen(schema.id)
            }}
            className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
          >
            Open
          </button>
        )}
        <button
          type="button"
          onClick={() => toggleHistory()}
          aria-expanded={expanded}
          className="cursor-pointer text-[11px] font-semibold text-accent hover:underline"
        >
          {expanded ? 'Hide version history' : 'Show version history'}
        </button>
        {schema.latestRevisionId && (
          <button
            type="button"
            onClick={event => {
              returnFocusRef.current = event.currentTarget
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
            returnFocusRef.current = event.currentTarget
            setDeletingSchema({ name: schema.name, blocked: false })
          }}
          className="cursor-pointer text-[11px] font-semibold text-danger hover:underline"
        >
          Delete
        </button>
      </div>
      {expanded && (
        <div className="mt-2 rounded-md border border-line bg-ink/[0.02] p-2">
          {!history ? (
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
                      returnFocusRef.current = event.currentTarget
                      setComparingSchema({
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
                            returnFocusRef.current = event.currentTarget
                            setComparingSchema({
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
              {more}
            </div>
          )}
        </div>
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
                schema.id,
                { force: deletingSchema.blocked },
              )
              onDeleted(schema.id)
              return null
            } catch (error) {
              const batchErrCode = extractBatchErrorCode(error)
              if (
                batchErrCode === 'extraction_schema_referenced_by_other_extractions' ||
                batchErrCode === 'extraction_schema_pending_in_extractions' ||
                batchErrCode === 'extraction_schema_referenced_by_adopted_and_pending_extractions'
              ) {
                if (deletingSchema.blocked) {
                  setDeletingSchema({ ...deletingSchema, blocked: false })
                }
                return {
                  message:
                    error instanceof Error
                      ? error.message
                      : batchErrCode === 'extraction_schema_pending_in_extractions'
                        ? 'An existing Extraction has unapplied pending changes pointing to this template. Open that Extraction and use Discard changes, then delete this template.'
                        : batchErrCode === 'extraction_schema_referenced_by_adopted_and_pending_extractions'
                          ? 'This template cannot be deleted because Extractions under another template adopted revisions of it that must remain available for their results and history. Other Extractions also have unapplied pending changes pointing to it, which can be cleared with Discard changes.'
                          : 'This template cannot be deleted because Extractions under another template adopted revisions of it that must remain available for their results and history.',
                }
              }
              if (
                allowForceDelete &&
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
                message: explainError?.(error) ?? (
                  error instanceof Error
                    ? error.message
                    : 'Extraction Template could not be deleted.'
                ),
              }
            }
          }}
          onCancel={() => setDeletingSchema(null)}
          returnFocusRef={returnFocusRef}
        />
      )}
      {previewingSchema && (
        <SchemaFieldsPreviewDialog
          key={previewingSchema.schemaRevisionId}
          durableApi={durableApi}
          projectContextId={projectContextId}
          extractionSchemaId={schema.id}
          schemaRevisionId={previewingSchema.schemaRevisionId}
          schemaName={previewingSchema.name}
          onDismiss={() => setPreviewingSchema(null)}
          returnFocusRef={returnFocusRef}
        />
      )}
      {comparingSchema && history?.status === 'ready' && (
        <SchemaRevisionDiffView
          layout="wide"
          projectContextId={projectContextId}
          extractionSchemaId={schema.id}
          revisions={orderedRevisions}
          initialFromRevisionId={comparingSchema.fromRevisionId}
          initialToRevisionId={comparingSchema.toRevisionId}
          loadRevision={(id, signal) => durableApi.getSchemaRevision(projectContextId, schema.id, id, signal)}
          onClose={() => {
            setComparingSchema(null)
            queueMicrotask(() => returnFocusRef.current?.focus())
          }}
        />
      )}
    </li>
  )
}
