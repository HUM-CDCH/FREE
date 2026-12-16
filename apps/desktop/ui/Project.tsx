import { useRef, useState, type ReactNode } from 'react'
import ProjectPageView from '../../studio/src/projectContexts/ProjectPageView'
import ProjectSources from '../../studio/src/projectContexts/ProjectSources'
import ProjectStatusView from '../../studio/src/projectContexts/ProjectStatusView'
import { Button } from '../../studio/src/ui'
import type { ProjectResource } from '../../studio/src/projectNavigation'
import type { WorkspaceState } from '../src/workspace.ts'
import { call } from './native.ts'
import { useSession } from './session.ts'

type Props = {
  data: WorkspaceState
  projectId: string
  activeDocumentId: string | null
  openDocument: (id: string) => void
  onHome: () => void
  onImport: () => void
  onReprocess: (id: string) => void
  modelControls: ReactNode
  templates: ReactNode
  runs: ReactNode
}

export default function Project({
  data, projectId, activeDocumentId, openDocument, onHome, onImport, onReprocess, modelControls, templates, runs,
}: Props) {
  const { work } = useSession()
  const [tab, setTab] = useState<ProjectResource['tab']>('sources')
  const runsTrigger = useRef<HTMLButtonElement>(null)
  const project = data.projects.find(p => p.id === projectId)
  if (!project) return null
  const current = data.sources.find(s => s.id === activeDocumentId) ?? data.sources[0]

  async function write(name?: string) {
    const saved = name === undefined
      ? await work('Deleting project…', () => call('deleteProject', { id: projectId }))
      : await work('Renaming project…', () => call('renameProject', { id: projectId, name }))
    return saved ? null : { message: 'Could not save your changes. Try again.' }
  }

  function showRuns() {
    setTab('extractions')
    runsTrigger.current?.focus()
    requestAnimationFrame(() => runsTrigger.current?.scrollIntoView({ block: 'start' }))
  }

  return (
    <ProjectPageView
      key={projectId}
      project={project}
      onRename={write}
      onDelete={() => write()}
      onHome={onHome}
      tab={tab}
      onTab={setTab}
      runsTrigger={runsTrigger}
      status={
        <ProjectStatusView
          summary={project.summary}
          onContinue={current ? () => openDocument(current.id) : null}
          batch={{
            upload: onImport,
            controls: () => (
              <Button variant="positive" size="md" onClick={showRuns}>View runs</Button>
            ),
          }}
        />
      }
      sources={
        <ProjectSources
          documents={data.sources.map(({ id, name, info }) => ({
            sourceDocumentId: id,
            name,
            note: info?.incompletePages.length ? `Incomplete pages: ${info.incompletePages.join(', ')}` : undefined,
          }))}
          picker={{ open: onImport }}
          controls={modelControls}
          onOpen={({ sourceDocumentId }) => openDocument(sourceDocumentId)}
          onReprocess={({ sourceDocumentId }) => onReprocess(sourceDocumentId)}
        />
      }
      templateDescription="Your templates and their revisions"
      runsDescription="Trials, extractions and their results"
      templates={templates}
      runs={runs}
    />
  )
}
