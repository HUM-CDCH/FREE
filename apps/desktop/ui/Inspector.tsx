import { useState, type ReactNode } from 'react'
import type { SavedSchemaDefinition } from 'extraction/schema'
import { RailLayout, RailPanel, WorkflowCard } from '../../studio/src/RailLayout'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'

type View = 'chat' | 'schema' | 'results' | 'history'

const states = {
  queued: 'QUEUED', running: 'RUNNING', interrupted: 'INTERRUPTED',
  paused: 'PAUSED', stopped: 'STOPPED', complete: 'COMPLETED', failed: 'FAILED',
} as const

function status({ state, intent }: JobSummary) {
  if (state === 'running' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSING' : 'STOPPING'
  if (state === 'queued' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSED' : 'STOPPED'
  return states[state]
}

export default function Inspector({
  projectName, view, onView, schema, job, chat, template, results, history, actions,
}: {
  projectName: string
  view: View
  onView: (view: View) => void
  schema?: WorkspaceState['schemas'][number]
  job?: JobSummary
  chat: ReactNode
  template: ReactNode
  results: ReactNode
  history: ReactNode
  actions: ReactNode
}) {
  const [open, setOpen] = useState(true)
  const definition = schema?.definition as SavedSchemaDefinition | undefined

  return (
    <RailLayout
      open={open}
      onToggle={() => setOpen(current => !current)}
      projectName={projectName}
      view={view}
      onBack={() => onView('chat')}
      onHistory={() => onView('history')}
    >
      {view === 'chat' && (
        <WorkflowCard
          template={schema && { nodes: definition?.schemaNodes, scope: definition?.recordScope, approved: schema.approved }}
          shown={job && { executionStatus: status(job) }}
          sourceDocumentName={job?.inputs.sourceName}
          onView={onView}
          actions={actions}
        />
      )}
      <RailPanel view="chat" active={view} scroll>{chat}</RailPanel>
      <RailPanel view="schema" active={view} scroll>{template}</RailPanel>
      <RailPanel view="results" active={view} scroll>{results}</RailPanel>
      <RailPanel view="history" active={view}>{history}</RailPanel>
    </RailLayout>
  )
}
