import {
  type ReactNode,
  type RefObject,
  useId,
  useRef,
  useState,
} from 'react'
import Button from './Button'
import ModalDialog from './ModalDialog'

export type DeleteDialogProps = {
  title: string
  description: ReactNode
  onConfirm: () => Promise<{ message: string } | null>
  onCancel: () => void
  returnFocusRef?: RefObject<HTMLElement | null>
  /** Overrides the confirm button's idle label — e.g. "Delete anyway" for a
   *  second, escalated confirmation. Defaults to "Delete permanently". */
  confirmLabel?: string
}

type DeleteState =
  | { phase: 'confirming' }
  | { phase: 'deleting' }
  | { phase: 'failed'; message: string }

/** Permanent deletion is confirmed in a labelled modal, never on one click. */
export default function DeleteDialog({
  title,
  description,
  onConfirm,
  onCancel,
  returnFocusRef,
  confirmLabel = 'Delete permanently',
}: DeleteDialogProps) {
  const [state, setState] = useState<DeleteState>({ phase: 'confirming' })
  const deleting = state.phase === 'deleting'
  const initialFocus = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  const confirm = async () => {
    if (deleting) return
    setState({ phase: 'deleting' })
    try {
      const rejected = await onConfirm()
      if (rejected) {
        setState({ phase: 'failed', message: rejected.message })
        return
      }
    } catch (error) {
      setState({ phase: 'failed', message: error instanceof Error ? error.message : 'The item could not be deleted.' })
      return
    }
    onCancel()
  }

  return (
    <ModalDialog
      className="m-auto w-full max-w-sm rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={initialFocus}
      returnFocusRef={returnFocusRef}
      dismissDisabled={deleting}
      onDismiss={onCancel}
    >
      <h2 id={titleId} className="text-sm font-bold text-ink">
        {title}
      </h2>
      <p
        id={descriptionId}
        className="mt-2 text-xs leading-relaxed text-ink-muted"
      >
        {description}
      </p>
      {state.phase === 'failed' && (
        <p className="mt-2 text-[11px] leading-snug text-danger" role="alert">
          {state.message}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button
          ref={initialFocus}
          size="md"
          onClick={onCancel}
          disabled={deleting}
        >
          Cancel
        </Button>
        <Button
          size="md"
          variant="danger"
          disabled={deleting}
          onClick={() => void confirm()}
        >
          {deleting ? 'Deleting…' : confirmLabel}
        </Button>
      </div>
    </ModalDialog>
  )
}
