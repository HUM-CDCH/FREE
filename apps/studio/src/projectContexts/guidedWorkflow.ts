import { phaseLabels, phaseOrder, type WorkflowPhase } from '../ui'
import { runningBatchEtaFragment } from './ingestionEstimate'
import type { ProjectContextActivitySummary } from './transport'

export type GuidedStepStatus = 'done' | 'current' | 'upcoming'

export type GuidedStep = {
  step: WorkflowPhase
  label: string
  status: GuidedStepStatus
  /** Work a later change left on a done step; Next leads here first. */
  attention: string | null
  /** Something worth knowing that Next does not wait for. */
  hint: string | null
}

/** The work Next opens. It is the step's own, except a pilot that has run opens its results for `review`. */
export type GuidedAction = WorkflowPhase

export type GuidedWorkflow = {
  steps: readonly GuidedStep[]
  /** The one way forward: the earliest step with work left, else the current one. Null once everything is done. */
  next: { step: WorkflowPhase; label: string; action: GuidedAction } | null
  /** Current progress in place of the next-step notice. */
  waiting: string | null
  /** The step before the current position, for "Back". */
  previous: WorkflowPhase | null
}

/** The pilot step's name once the template changed since its pilot, said in the chat and the project's status. */
export const REVISED_PILOT = 'Try the revised template on a few documents'

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`

/**
 * The guided workflow as one forward path (guided-workflow-phases). The
 * position is the active template's phase. A change made
 * upstream afterwards (a revised schema, added or changed documents, new
 * results) is shown as attention on the step it reopens, and Next leads to
 * the earliest such step before anything further.
 */
export function guidedWorkflow(
  summary: Omit<ProjectContextActivitySummary, 'lastActivityAt'>,
  { sourcesInFlight = false, nowMs }: { sourcesInFlight?: boolean; nowMs?: number } = {},
): GuidedWorkflow {
  const position = phaseOrder.indexOf(summary.phase)
  const reached = (step: WorkflowPhase) => phaseOrder.indexOf(step) < position
  const pending = summary.pendingExtractionSourceDocumentCount
  const unreviewed = Math.max(
    0,
    summary.extractedSourceDocumentCount - summary.reviewedSourceDocumentCount,
  )
  const revised = summary.currentSchemaRevisionId !== null && !summary.schemaStabilised

  // A first approval needs a reviewed pilot of the revision it approves; a
  // re-approval does not, so a revised schema is only a hint on the pilot then.
  const pilotAttention =
    summary.phase === 'approve' && !summary.currentSchemaRevisionReviewed
      ? 'Template changed since the trial'
      : null
  const pilotHint =
    reached('approve') && revised && !summary.currentSchemaRevisionReviewed
      ? 'Revised template not tried yet'
      : null
  const approveAttention = (reached('approve') || (summary.phase === 'approve' && summary.hasStabilisedSibling)) && revised ? 'Template changed since approval' : null
  const batchAttention = reached('batch') && pending > 0 ? `${plural(pending, 'document')} to extract` : null
  const complete = summary.phase === 'review' && unreviewed === 0 && pending === 0 && !revised

  const attention: Record<WorkflowPhase, string | null> = {
    upload: null,
    schema: null,
    pilot: pilotAttention,
    approve: approveAttention,
    batch: batchAttention,
    review: null,
  }
  const hint: Record<WorkflowPhase, string | null> = {
    upload: sourcesInFlight && reached('upload') ? 'Parsing documents' : null,
    schema: null,
    pilot: pilotHint,
    approve: null,
    batch: null,
    review: summary.phase === 'review' && unreviewed > 0 ? `${plural(unreviewed, 'result')} to review` : null,
  }

  const steps = phaseOrder.map((step, index): GuidedStep => ({
    step,
    label: phaseLabels[step],
    status:
      index < position || (index === position && complete)
        ? 'done'
        : index === position
          ? 'current'
          : 'upcoming',
    attention: attention[step],
    hint: hint[step],
  }))

  // A pilot that has run waits for its results to be reviewed, not for another pilot.
  const pilotToReview = summary.phase === 'pilot' && unreviewed > 0
  const nextLabel = (step: WorkflowPhase): string => {
    switch (step) {
      case 'upload':
        return 'Upload documents'
      case 'schema':
        return 'Create template'
      case 'pilot':
        return pilotToReview
          ? `Review ${plural(unreviewed, 'trial result')}`
          : pilotAttention
            ? REVISED_PILOT
            : 'Try template on a few documents'
      case 'approve':
        return approveAttention ? 'Re-approve template' : 'Approve template'
      case 'batch':
        return pending > 0 ? `Extract ${plural(pending, 'document')}` : 'Batch extraction'
      case 'review':
        return unreviewed > 0 ? `Review ${plural(unreviewed, 'result')}` : 'Review results'
    }
  }
  const owed = phaseOrder.find((step) => attention[step] !== null)
  const nextStep = owed ?? (complete ? null : summary.phase)

  const runningEta = summary.runningBatch
    ? runningBatchEtaFragment(summary.runningBatch, nowMs ?? Date.now())
    : null
  const waiting = summary.runningBatch
    ? `Extraction ${summary.runningBatch.estimateBasis === 'paused' ? 'paused' : 'running'} · ${summary.runningBatch.completedMemberCount}/${summary.runningBatch.memberCount}${runningEta ? ` · ${runningEta}` : ''}`
    : nextStep === 'upload' && sourcesInFlight
      ? 'Parsing documents…'
      : null

  return {
    steps,
    next: nextStep
      ? { step: nextStep, label: nextLabel(nextStep), action: nextStep === 'pilot' && pilotToReview ? 'review' : nextStep }
      : null,
    waiting,
    previous: position > 0 ? phaseOrder[position - 1]! : null,
  }
}
