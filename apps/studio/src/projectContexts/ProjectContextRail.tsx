import type { ReactNode } from 'react'
import { SessionControls } from '../auth/SessionControls.tsx'
import { sourceName } from '../sourceIngestionMachine'
import { ProjectContextRailView, type ProjectContextRailProps } from './ProjectContextRailView'
import { ReprocessSourceModal } from './ReprocessSourceModal'
import { pendingSources, useProjectContexts } from './useProjectContexts'

export type { ProjectContextRailProps }

export function ProjectContextRail({
  session,
  ...props
}: ProjectContextRailProps & { session?: ReactNode }) {
  const list = useProjectContexts()
  function pendingFor(projectContextId: string) {
    // One list: an upload's row never disappears before parsing ends.
    const { queued, listed } = pendingSources(
      list,
      projectContextId,
    )
    return [
      ...queued.map((source) => ({
        key: source.itemId,
        name: sourceName(source),
        status:
          source.status === 'failed' || source.status === 'parsing'
            ? source.status
            : 'queued',
      })),
      ...listed.map((row) => ({
        key: row.workflowId,
        name: row.name,
        status: row.status,
      })),
    ]
  }

  return (
    <ProjectContextRailView
      {...props}
      list={list}
      pendingFor={pendingFor}
      session={session === undefined ? <SessionControls /> : session}
      ReprocessSourceModal={ReprocessSourceModal}
    />
  )
}
