import { useEffect, useRef, useState } from 'react'
import {
  projectContextNameLimit,
  projectContextNameSchema,
} from '../../shared/projectContext.contract'
import { Button, ModalDialog } from '../ui'
import { toProjectContextFailure } from './transport'
import type { WriteResult } from './useProjectContexts'

type CreateProjectState =
  | { phase: 'editing' }
  | { phase: 'invalid'; message: string }
  | { phase: 'saving' }
  | { phase: 'failed'; message: string }

/**
 * Accessible modal creation. The dialog owns its draft and shows a retryable
 * failure in place; only an acknowledged write or a dismissal closes it.
 */
export function CreateProjectModal({
  onSubmit,
  onClose,
}: {
  onSubmit: (name: string) => WriteResult
  onClose: () => void
}) {
  const initialFocus = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [state, setState] = useState<CreateProjectState>({ phase: 'editing' })
  const saving = state.phase === 'saving'
  const message = state.phase === 'invalid' || state.phase === 'failed' ? state.message : null
  // The shared contract decides, so the field never narrows it: a name that
  // trims down to the limit stays submittable however it was typed.
  const named = projectContextNameSchema.safeParse(name)

  useEffect(() => {
    if (state.phase === 'failed') initialFocus.current?.focus()
  }, [state])

  return (
    <ModalDialog
      className="m-auto w-full max-w-sm rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
      labelledBy="create-project-context-title"
      describedBy="create-project-context-description"
      initialFocusRef={initialFocus}
      dismissDisabled={saving}
      onDismiss={onClose}
    >
      <h2
        id="create-project-context-title"
        className="text-sm font-bold text-ink"
      >
        New Project
      </h2>
      <p
        id="create-project-context-description"
        className="mt-2 text-xs leading-relaxed text-ink-muted"
      >
        Give this project a name.
      </p>
      <form
        className="mt-4 flex flex-col gap-2"
        onSubmit={async (event) => {
          event.preventDefault()
          if (saving) return
          if (!named.success) {
            setState({
              phase: 'invalid',
              message: name.trim() ? `Use no more than ${projectContextNameLimit} characters.` : 'Enter a project name.',
            })
            initialFocus.current?.focus()
            return
          }
          setState({ phase: 'saving' })
          try {
            const rejected = await onSubmit(named.data)
            if (rejected) {
              setState({ phase: 'failed', message: rejected.message })
              return
            }
          } catch (error) {
            setState({ phase: 'failed', message: toProjectContextFailure(error).message })
            return
          }
          onClose()
        }}
      >
        <label
          className="text-xs font-semibold text-ink"
          htmlFor="new-project-context-name"
        >
          Project name
        </label>
        <input
          id="new-project-context-name"
          ref={initialFocus}
          className="rounded-sm border border-line bg-canvas px-2 py-1.5 text-base text-ink outline-none focus-visible:border-accent disabled:opacity-60 sm:text-sm"
          value={name}
          disabled={saving}
          aria-invalid={state.phase === 'invalid' ? true : undefined}
          aria-describedby={message === null ? undefined : 'create-project-context-error'}
          onChange={(event) => {
            setName(event.target.value)
            setState({ phase: 'editing' })
          }}
        />
        {message !== null && (
          <p
            id="create-project-context-error"
            className="text-[11px] leading-snug text-danger [overflow-wrap:anywhere]"
            role="alert"
          >
            {message}
          </p>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <Button
            type="button"
            size="md"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="md"
            variant="positive"
            disabled={saving}
          >
            Create
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
