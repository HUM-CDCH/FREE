import type { ReactNode } from 'react'
import { Button, phaseLabels } from '../ui'
import { guidedWorkflow } from './guidedWorkflow'
import { useNow } from './ingestionEstimate'
import type { ProjectContext } from './transport'

export type ProjectStatusProps = {
  summary: Omit<ProjectContext['summary'], 'lastActivityAt'>
  /** Source Ingestions this project still has queued or parsing. */
  sourcesInFlight?: boolean
  /** Opens a document, where the chat goes on; null while the project has none. */
  onContinue: (() => void) | null
}

/**
 * Where the project stands. Until the template is approved the chat leads the workflow (pilot, approval), so this page
 * offers only the way into the chat on a document; uploading happens here, so that step points to the documents
 * below. Once it is approved the batch is this page's (ADR 0041): extracting the documents left, reviewing them in the
 * grid and exporting start here, and the chat points here.
 */
export default function ProjectStatusView({
  summary, sourcesInFlight = false, onContinue, batch = null, children,
}: ProjectStatusProps & {
  batch?: {
    upload: () => void
    controls: (workflow: ReturnType<typeof guidedWorkflow>, lead: 'extract' | 'review' | 'export' | null) => ReactNode
  } | null
  children?: ReactNode
}) {
  const hasRunningEstimate = Boolean(
    summary.runningBatch?.estimatedCompletionAt &&
    summary.runningBatch.estimateBasis !== 'paused',
  )
  const nowMs = useNow(hasRunningEstimate, 15_000)
  const workflow = guidedWorkflow(summary, { sourcesInFlight, nowMs })
  const next = workflow.next
  // The approved template's batch: its steps, or a finished project, are this page's.
  const here = batch !== null && summary.schemaStabilised && summary.currentSchemaRevisionId !== null
    && (!next || next.step === 'batch' || next.step === 'review')
  const state = workflow.waiting
    ?? (!next
      ? 'Every document is extracted and reviewed.'
      : next.step === 'upload'
        ? 'Next: upload documents below.'
        : here ? `Next: ${next.label}` : `Next in the chat: ${next.label}`)
  // A pending document can also be admitted in a separate batch.
  const lead = !here ? null : next?.step === 'batch' ? 'extract' : workflow.waiting ? null : !next ? 'export' : 'review'
  return (
    <section aria-label="Project status"
      className="mb-5 flex flex-col gap-3 rounded-card border border-line bg-surface px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="m-0 text-overline font-bold uppercase tracking-[0.12em] text-ink-muted">{phaseLabels[summary.phase]}</p>
          <p className="m-0 text-xs font-semibold text-ink">{state}</p>
        </div>
        {!here && onContinue && (
          <Button variant="positive" size="md" onClick={onContinue}>
            Continue in chat<span aria-hidden="true"> →</span>
          </Button>
        )}
      </div>
      {here && batch && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Batch extraction">
          {batch.controls(workflow, lead)}
          <Button variant="secondary" size="md" onClick={batch.upload}>Upload more documents</Button>
          {onContinue && (
            <button type="button" onClick={onContinue}
              className="ml-auto cursor-pointer text-xs font-semibold text-ink-muted outline-none hover:text-ink"
              title="Change the template in the chat; a changed template is approved again before the batch goes on">
              Change the template in the chat<span aria-hidden="true"> →</span>
            </button>
          )}
        </div>
      )}
      {children}
    </section>
  )
}
