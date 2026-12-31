import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { Button, ModalDialog } from '../ui'
import type { SchemaEditorController } from '../currentSchemaRevision'
import { useTemplateExit } from './templateExitGuard'

export function TemplateExitWarning({ schema, pendingProposal, onReturn }: {
  schema: SchemaEditorController
  pendingProposal: boolean
  onReturn?: () => void
}) {
  const exit = useTemplateExit()
  const snap = useSyncExternalStore(schema.subscribe, schema.snapshot)
  const saveStatus = snap.save?.status
  const [leaveWarning, setLeaveWarning] = useState(false)
  useLayoutEffect(() => exit.register(() => {
    const { input, save } = schema.snapshot()
    if (!input && !pendingProposal && (!save || save.status === 'saved')) return true
    if (save?.status === 'dirty') void schema.flush().catch(() => undefined)
    setLeaveWarning(true)
    return false
  }), [exit, schema, pendingProposal])

  if (!leaveWarning) return null
  const returnToEditor = () => {
    setLeaveWarning(false)
    onReturn?.()
  }
  return (
    <ModalDialog
      className="m-auto w-full max-w-sm rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55"
      ariaLabel="Template changes"
      onDismiss={() => setLeaveWarning(false)}
    >
      <p className="text-sm">
        {snap.input ? 'Save or cancel your open template edit before leaving.'
          : pendingProposal ? 'Apply or discard the pending proposal before leaving.'
          : saveStatus === 'error' || saveStatus === 'conflict' ? 'Your template changes have not been saved. Return to the editor to resolve the problem or discard your changes.'
          : saveStatus === 'saved' ? 'Template saved. You can now leave.'
          : 'Please wait for your template to finish saving before leaving.'}
      </p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button onClick={returnToEditor}>Return to editor</Button>
        {!snap.input && !pendingProposal && (saveStatus === 'error' || saveStatus === 'conflict') && (
          <Button variant="danger" onClick={() => {
            schema.reloadCurrent()
            setLeaveWarning(false)
          }}>Discard unsaved changes</Button>
        )}
      </div>
    </ModalDialog>
  )
}
