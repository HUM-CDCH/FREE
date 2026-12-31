/** DBOS can return a final status while an interrupted step is still writing its checkpoint.
 *  Never infer a process boundary from a wall clock alone (spec, *Cancelled Studio history*). */
type WorkflowStamp = Readonly<{ workflowID: string; status: string; updatedAt?: number }>

export const STOPPED_STATUSES = ['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'] as const

export type WorkflowBoot = Readonly<{
  bootTimestampMs: number
  stoppedBeforeBoot: (row: WorkflowStamp) => boolean
}>

/** Retain only the identity and timestamp of stops observed before this process can dispatch work. */
export function workflowBoot(bootTimestampMs: number, rows: readonly WorkflowStamp[]): WorkflowBoot {
  const prior = new Map<string, { status: string; updatedAt: number }>()
  for (const { workflowID, status, updatedAt } of rows) {
    if (updatedAt !== undefined && updatedAt < bootTimestampMs && STOPPED_STATUSES.some(kind => kind === status)) {
      prior.set(workflowID, { status, updatedAt })
    }
  }
  return {
    bootTimestampMs,
    stoppedBeforeBoot: ({ workflowID, status, updatedAt }) => {
      const match = prior.get(workflowID)
      return !!match && match.status === status && match.updatedAt === updatedAt
    },
  }
}

export function isQuiescent(row: WorkflowStamp, boot: WorkflowBoot): boolean {
  return row.status === 'SUCCESS' || row.status === 'ERROR' || boot.stoppedBeforeBoot(row)
}
