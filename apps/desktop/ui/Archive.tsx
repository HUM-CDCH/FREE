import { useRef, useState } from 'react'
import { Button, ModalDialog, Overline } from '../../studio/src/ui'
import { call } from './native.ts'
import { explainDesktopError } from './session.ts'
import Updates from './Updates.tsx'
import Report from './Report.tsx'

export type Status = { recovery: boolean; previous: boolean; restart: boolean; error?: string }
type Props = {
  status: Status
  active: boolean
  close: () => void
  refresh: () => void
  beforeInstallUpdate?: (() => Promise<void>) | null
}
export type ArchiveMethod = 'backup' | 'restore' | 'rollback' | 'exit'
export type Release = { installed: string; version: string | null; origin: string }
export type UpdateView = { release?: Release; waiting?: string; error?: string; done?: boolean }
export type Invoke = <T>(method: string, params?: object) => Promise<T>

const progress: Record<ArchiveMethod, string> = {
  backup: 'Creating and verifying the backup…',
  restore: 'Verifying and restoring the backup…',
  rollback: 'Verifying the previous archive…',
  exit: 'Quitting FREE…',
}

export function archiveMessage(error: unknown) {
  switch (error instanceof Error ? error.message : error) {
    case 'archive_busy': return 'Pause extractions and wait for other work to finish before changing archives or creating a backup.'
    case 'unsupported_version': return 'This version of FREE cannot open the archive. Use a compatible version.'
    case 'migration_failed': return 'Archive upgrade interrupted. Check disk space and permissions, then reopen FREE.'
    case 'compaction_failed': return 'Archive upgrade finished, but compaction was interrupted. Free disk space and reopen FREE to complete compaction.'
    case 'keyring_unavailable': return 'The operating system keychain is locked or unavailable. Unlock your keychain, quit FREE, and reopen it to open your original archive without restoring a backup.'
    case 'backup_failed': return 'Backup failed. Check disk space and choose a local folder you can write to.'
    case 'invalid_archive': return 'Invalid archive. Choose a complete backup in a local folder without links.'
    case 'restore_failed': return 'Restore interrupted. Check disk space and try again with a complete backup.'
    case 'service_unavailable': return 'The local service is not responding. Quit FREE and reopen it.'
    default: return 'The operation failed. Try again or reopen FREE.'
  }
}

function updateMessage(error: unknown) {
  switch (error instanceof Error ? error.message : error) {
    case 'update_unconfigured': return 'Updates are not configured for this version of FREE.'
    case 'update_unavailable': return 'Cannot reach the update service. Check your connection and try again.'
    case 'update_invalid': return 'FREE could not verify the authenticity of this update.'
    case 'update_changed': return 'The available version has changed. Check for updates again.'
    case 'update_failed': return 'Installation failed. Check disk space and permissions, then try again.'
    case 'save_failed': return 'FREE stopped the update because it could not save your progress.'
    case 'update_busy': return 'FREE is already updating or quitting.'
    case 'cancelled': return 'Update cancelled.'
    case 'service_unavailable': return 'The local service is not responding. Quit FREE and reopen it.'
    default: return 'The operation failed. Check for updates again.'
  }
}

type ArchiveCallbacks = {
  active: boolean
  setBusy: (value: string) => void
  setNotice: (value: string) => void
  setError: (value: string) => void
  refresh: () => void
}

export type ArchiveControl = ReturnType<typeof createArchiveControl>

// Both Archive and Updates acquire the same synchronous lock before React
// re-renders disabled controls, so two clicks in the same tick cannot overlap.
export function createArchiveControl(
  invoke: Invoke,
  onLock: (locked: boolean) => void,
  beforeInstallUpdate?: (() => Promise<void>) | null,
) {
  let locked = false
  let updating = false

  function setLocked(value: boolean) {
    locked = value
    onLock(value)
  }

  return {
    get locked() { return locked },

    async archive(method: ArchiveMethod, { active, setBusy, setNotice, setError, refresh }: ArchiveCallbacks) {
      if ((active && method !== 'exit') || locked) return false
      setLocked(true)
      setBusy(progress[method])
      setNotice('')
      setError('')
      try {
        if ((method === 'backup' || method === 'restore' || method === 'rollback') && beforeInstallUpdate) {
          try {
            await beforeInstallUpdate()
          } catch (reason) {
            setError(explainDesktopError(reason))
            return false
          }
        }
        const result = await invoke<unknown>(method)
        if (method === 'exit' || result === false) return true
        if (method === 'backup' && typeof result === 'string' && /^FREE-[a-zA-Z0-9-]{1,64}$/.test(result))
          setNotice('Backup verified in ' + result + '.')
        else if (result !== true) throw Error()
        else if (method === 'backup') setNotice('Backup verified in the selected folder.')
        else refresh()
        return true
      } catch (reason) {
        setError(archiveMessage(reason))
        return false
      } finally {
        setLocked(false)
        setBusy('')
      }
    },

    async update(version: string | undefined, show: (view: UpdateView) => void) {
      if (updating || locked) return false
      updating = true
      const exclusive = !!version
      if (exclusive) setLocked(true)
      show({ waiting: version ? 'Downloading and installing FREE ' + version + '…' : 'Checking for updates…' })
      try {
        if (version) {
          if (beforeInstallUpdate) {
            try {
              await beforeInstallUpdate()
            } catch (reason) {
              show({ error: explainDesktopError(reason) })
              return false
            }
          }
          await invoke('installUpdate', { version })
          show({ done: true })
        } else {
          show({ release: await invoke<Release>('checkUpdate') })
        }
        return true
      } catch (reason) {
        show({ error: updateMessage(reason) })
        return false
      } finally {
        updating = false
        if (exclusive) setLocked(false)
      }
    },
  }
}

export default function Archive({ status, active, close, refresh, beforeInstallUpdate }: Props) {
  const { recovery, previous, restart } = status
  const modal = !recovery && !restart
  const [busy, setBusy] = useState('')
  const [locked, setLocked] = useState(false)
  const [error, setError] = useState(''), [notice, setNotice] = useState('')
  const beforeInstallRef = useRef(beforeInstallUpdate)
  beforeInstallRef.current = beforeInstallUpdate
  const [control] = useState(() => createArchiveControl(
    call,
    setLocked,
    () => beforeInstallRef.current?.() ?? Promise.resolve(),
  ))
  const dismiss = () => { if (!control.locked) close() }
  const run = (method: ArchiveMethod) => void control.archive(method, { active, setBusy, setNotice, setError, refresh })

  const contents = <div className="space-y-3 p-4 text-secondary text-ink-muted [overflow-wrap:anywhere]">
    {restart ? <>
      <h1 className="text-display font-semibold text-ink">Archive ready</h1>
      <p>Quit FREE and reopen it to use the selected archive. Resume paused work manually.</p>
    </> : <>
      {recovery && <>
        <h1 className="text-display font-semibold text-ink">Archive recovery</h1>
        <p role="alert" className="text-danger">{archiveMessage(status.error)}</p>
        <p>
          {status.error === 'keyring_unavailable'
            ? 'FREE has blocked changes to the current archive until your keychain is unlocked. Unlock your OS keychain, then quit and reopen FREE to try opening your original archive again, or restore a verified backup below.'
            : 'FREE has blocked changes to the current archive. You can quit or restore a verified backup.'}
        </p>
      </>}
      {active && <p role="status" className="rounded-control bg-stale-soft p-2 text-stale-ink">{archiveMessage('archive_busy')}</p>}
      <fieldset className="min-w-0 space-y-4" disabled={active || locked}>
        {modal && <section className="space-y-2 border-b border-line pb-4">
          <Overline as="h3">Backup</Overline>
          <p>Backups contain <strong className="text-ink">unencrypted</strong> PDFs, results, review decisions and local conversations.
            Choose a protected folder outside the archive. Credentials and saved connections are excluded.</p>
          <Button variant="positive" onClick={() => run('backup')}>Create backup</Button>
        </section>}
        <section className="space-y-2">
          <Overline as="h3">Restore</Overline>
          <p>Choose a trusted backup. FREE keeps your current archive and opens a separate copy on restart.
            The copy excludes later changes and credentials. Configure a connection again before resuming work.</p>
          <Button variant={recovery ? 'positive' : 'secondary'} onClick={() => run('restore')}>Restore from backup</Button>
        </section>
        {modal && previous && <section className="space-y-2 border-t border-line pt-4">
          <p>Switch back on restart. Changes to each archive stay separate.</p>
          <Button onClick={() => run('rollback')}>Open previous archive</Button>
        </section>}
      </fieldset>
      <p className="text-compact">Resume paused work manually.</p>
      {modal && <Updates disabled={locked} control={control}/>}
    </>}
    <Report/>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {(busy || notice) && <p role="status" className="font-semibold text-ink">{busy || notice}</p>}
    {!modal && <Button variant={restart ? 'positive' : 'secondary'} disabled={locked} onClick={() => run('exit')}>Quit FREE</Button>}
  </div>

  if (!modal) return <main className="flex h-dvh overflow-y-auto bg-canvas p-4">
    <section className="m-auto w-full max-w-xl rounded-card border border-line bg-surface">{contents}</section>
  </main>

  return <ModalDialog ariaLabel="Backup & updates" onDismiss={dismiss} dismissDisabled={locked}
    className="m-auto max-h-[90dvh] w-full max-w-xl overflow-y-auto rounded-card border border-line bg-surface text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
    <header className="sticky top-0 flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2.5">
      <h2 className="text-content font-semibold">Backup &amp; updates</h2>
      <Button disabled={locked} onClick={dismiss}>Close</Button>
    </header>
    {contents}
  </ModalDialog>
}
