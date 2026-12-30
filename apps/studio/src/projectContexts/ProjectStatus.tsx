import { useRef, useState } from 'react'
import { Button } from '../ui'
import ProjectExportDialog from './ProjectExportDialog'
import ProjectStatusView, { type ProjectStatusProps } from './ProjectStatusView'

/** The batch's work on this page (ADR 0041): extracting the documents left, reviewing them in the grid, exporting. */
export type ProjectBatchActions = {
  extract: () => void
  review: () => void
  upload: () => void
  /** What the project's export reads: its documents, and the name its file takes. */
  exported: { projectContextId: string; documents: readonly { id: string; name: string }[]; name: string }
}

export default function ProjectStatus({
  batch, summary, ...props
}: ProjectStatusProps & { batch?: ProjectBatchActions | null }) {
  const [exporting, setExporting] = useState(false)
  const canExport = (summary.exportableSourceDocumentCount ?? summary.reviewedSourceDocumentCount) > 0
  const exportButton = useRef<HTMLButtonElement>(null)
  return (
    <ProjectStatusView
      {...props}
      summary={summary}
      batch={batch && {
        upload: batch.upload,
        controls: ({ next, waiting }, lead) => (
          <>
            {next?.step === 'batch' && (
              <Button variant={lead === 'extract' ? 'positive' : 'secondary'} size="md" disabled={!!waiting} onClick={batch.extract}>
                {next.label}
              </Button>
            )}
            {(next?.step === 'review' || summary.reviewedSourceDocumentCount < summary.extractedSourceDocumentCount) && (
              <Button variant={lead === 'review' ? 'positive' : 'secondary'} size="md" onClick={batch.review}>Review in grid</Button>
            )}
            <Button ref={exportButton} variant={lead === 'export' ? 'positive' : 'secondary'} size="md"
              disabled={!canExport} onClick={() => setExporting(true)}
              title={!canExport ? 'Export once a document is reviewed' : 'Every reviewed document, in one file'}>
              Export results…
            </Button>
          </>
        ),
      }}
    >
      {exporting && batch && summary.currentSchemaRevisionId && (
        <ProjectExportDialog projectContextId={batch.exported.projectContextId} currentSchemaRevisionId={summary.currentSchemaRevisionId}
          documents={batch.exported.documents} name={batch.exported.name} returnFocusRef={exportButton} onDismiss={() => setExporting(false)} />
      )}
    </ProjectStatusView>
  )
}
