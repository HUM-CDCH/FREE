import { useState, type ComponentProps } from 'react'
import type { SourceIngestion } from '../../shared/sourceDocumentIngestion.contract'
import { SchemaImport } from '../SchemaImport'
import { Button } from '../ui'
import { liveIngestionLabel } from './ingestionEstimate'
import { PdfIcon } from './projectIcons'

export function ProjectCodebook({
  open, onOpen, onClose, schema, disabled, previewWorkbook,
}: ComponentProps<typeof SchemaImport> & { onOpen: () => void }) {
  return (
    <section className="mb-6 space-y-1 border-b border-line pb-6" aria-label="From a codebook">
      <h2 className="text-xs font-bold text-ink-muted">
        <button
          type="button"
          disabled={disabled}
          onClick={onOpen}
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
        schema={schema}
        disabled={disabled}
        open={open}
        onClose={onClose}
        previewWorkbook={previewWorkbook}
      />
    </section>
  )
}

type IngestionAction = (workflowId: string) => Promise<{ message: string } | null | void>

export function ProjectIngestions({
  ingestions, nowMs, onUpload, onRetry, onRetryWithSettings, onDismiss, explainError,
}: {
  ingestions: readonly Exclude<SourceIngestion, { status: 'succeeded' }>[]
  nowMs: number
  onUpload: () => void
  onRetry: IngestionAction
  onRetryWithSettings?: IngestionAction
  onDismiss: IngestionAction
  explainError?: (error: unknown) => string
}) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [failures, setFailures] = useState<Record<string, string>>({})
  async function run(id: string, action: IngestionAction) {
    if (busy.has(id)) return
    setBusy(current => new Set(current).add(id))
    try {
      const refusal = await action(id)
      setFailures(current => ({ ...current, [id]: refusal?.message ?? '' }))
    } catch (error) {
      const message = explainError?.(error) ?? 'Could not update this PDF.'
      setFailures(current => ({ ...current, [id]: message }))
    } finally {
      setBusy(current => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
    }
  }

  return (
    <>
      {ingestions.map((ingestion) => (
        <li
          className="flex flex-wrap items-center gap-3 px-1 py-3"
          key={ingestion.workflowId}
        >
          <PdfIcon />
          <span className="min-w-0 flex-1 basis-36">
            <span className="block truncate text-xs font-semibold text-ink" title={ingestion.name}>
              {ingestion.name}
            </span>
            {ingestion.status === 'failed' ? (
              <span className="block text-[11px] leading-snug text-danger [overflow-wrap:anywhere]">
                {ingestion.failure.message}
                {failures[ingestion.workflowId] && (
                  <span className="block" role="alert">{failures[ingestion.workflowId]}</span>
                )}
              </span>
            ) : (
              <span className="block text-[11px] text-ink-faint">
                {liveIngestionLabel(ingestion, nowMs)}
              </span>
            )}
          </span>
          {ingestion.status === 'failed' && (
            <span className="flex flex-wrap gap-2">
              {/* The project kept the PDF: Retry needs no new upload. */}
              {ingestion.retryable ? (
                <>
                  <Button
                    onClick={() => void run(ingestion.workflowId, onRetry)}
                    disabled={busy.has(ingestion.workflowId)}
                    aria-label={`Retry ${ingestion.name}${ingestion.retryWithSettings && onRetryWithSettings ? ' with the same settings' : ''}`}
                  >
                    {ingestion.retryWithSettings && onRetryWithSettings ? 'Retry with same settings' : 'Retry'}
                  </Button>
                  {ingestion.retryWithSettings && onRetryWithSettings && (
                    <Button
                      onClick={() => void run(ingestion.workflowId, onRetryWithSettings)}
                      disabled={busy.has(ingestion.workflowId)}
                      aria-label={`Retry ${ingestion.name} with current settings`}
                    >
                      Use current settings
                    </Button>
                  )}
                </>
              ) : (
                <Button
                  onClick={onUpload}
                  aria-label={`Upload ${ingestion.name} again`}
                >
                  Upload again
                </Button>
              )}
              <Button
                disabled={busy.has(ingestion.workflowId)}
                onClick={() => void run(ingestion.workflowId, onDismiss)}
                aria-label={`Dismiss ${ingestion.name}`}
              >
                Dismiss
              </Button>
            </span>
          )}
        </li>
      ))}
    </>
  )
}
