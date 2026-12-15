import { useRef, useState } from 'react'
import { call } from './native.ts'
import Updates from './Updates.tsx'
import Report from './Report.tsx'

export type Status = { recovery: boolean; previous: boolean; restart: boolean; error?: string }
type Props = { status: Status; active: boolean; close: () => void; refresh: () => void }

const progress = {
  backup: 'Creazione e verifica del backup…',
  restore: 'Verifica e ripristino del backup…',
  rollback: 'Verifica dell’archivio precedente…',
  exit: 'Uscita da FREE…',
}

function message(error: unknown) {
  switch (error instanceof Error ? error.message : error) {
    case 'archive_busy': return 'Metti in pausa le estrazioni e attendi la fine delle operazioni prima di riprovare.'
    case 'unsupported_version': return 'Questa versione di FREE non può aprire l’archivio. Usa una versione compatibile.'
    case 'migration_failed': return 'Aggiornamento interrotto. Verifica spazio e permessi, poi riapri FREE.'
    case 'backup_failed': return 'Copia non riuscita. Controlla lo spazio disponibile e scegli una cartella locale scrivibile.'
    case 'invalid_archive': return 'Archivio non valido. Scegli una copia completa in una cartella locale senza collegamenti.'
    case 'restore_failed': return 'Ripristino interrotto. Controlla lo spazio disponibile e riprova con una copia completa.'
    case 'service_unavailable': return 'Il servizio locale non risponde. Chiudi FREE e riaprilo.'
    default: return 'Operazione non riuscita. Riprova o riapri FREE.'
  }
}

// React detaches this ref before removing the dialog, so close() can restore focus natively.
export function showModal(dialog: HTMLDialogElement) {
  dialog.showModal()
  return () => dialog.close()
}

export default function Archive({ status, active, close, refresh }: Props) {
  const { recovery, previous, restart } = status
  const modal = !recovery && !restart
  const lock = useRef(false)
  const [busy, setBusy] = useState('')
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState(''), [notice, setNotice] = useState('')

  async function run(method: keyof typeof progress) {
    if (lock.current || (active && method !== 'exit')) return
    lock.current = true
    setBusy(progress[method])
    setNotice('')
    setError('')
    try {
      const result = await call<unknown>(method)
      if (method === 'exit' || result === false) return
      if (method === 'backup' && typeof result === 'string' && /^FREE-[a-zA-Z0-9-]{1,64}$/.test(result))
        setNotice('Backup verificato nella cartella ' + result + '.')
      else if (result !== true) throw Error()
      else if (method === 'backup') setNotice('Backup verificato nella cartella scelta.')
      else refresh()
    } catch (reason) { setError(message(reason)) }
    finally { lock.current = false; setBusy('') }
  }

  const actions = <>
    {restart ? <>
      <h1>Archivio pronto</h1>
      <p>Esci da FREE e riaprilo per usare l’archivio selezionato. I lavori sospesi ripartiranno solo su tua richiesta.</p>
    </> : <>
      {recovery && <>
        <h1>Recupero dell’archivio</h1>
        <p role="alert" className="warning">{message(status.error)}</p>
        <p>FREE ha bloccato le modifiche all’archivio attuale. Puoi uscire o aprire una copia verificata.</p>
      </>}
      {active && <p className="warning" role="status">{message('archive_busy')}</p>}
      <fieldset className="stack" disabled={active || !!busy || updating}>
        {modal && <>
          <section className="stack">
            <h3>Copia di sicurezza</h3>
            <p>Il backup contiene PDF, risultati e revisioni in chiaro. Scegli una cartella protetta. Le credenziali sono escluse.</p>
            <button className="primary" onClick={() => run('backup')}>Crea backup</button>
          </section>
          <hr/>
        </>}
        <section className="stack">
          <h3>Apri una copia</h3>
          <p>FREE conserverà l’archivio attuale e aprirà la copia separatamente al riavvio. La copia esclude le modifiche successive al backup e le credenziali.</p>
          <button className={recovery ? 'primary' : undefined} onClick={() => run('restore')}>Ripristina da backup</button>
        </section>
        {modal && previous && <>
          <hr/>
          <p>Puoi riaprire l’archivio precedente. Le modifiche dei due archivi resteranno separate.</p>
          <button onClick={() => run('rollback')}>Torna all’archivio precedente</button>
        </>}
      </fieldset>
      <small>I lavori sospesi si riprendono manualmente.</small>
      {modal && <Updates disabled={!!busy || updating} lock={value => {
        lock.current = value
        setUpdating(value)
      }}/>}
    </>}
    <Report/>
    {error && <p role="alert" className="warning">{error}</p>}
    {(busy || notice) && <p role="status">{busy || notice}</p>}
    {!modal && <button className={restart ? 'primary' : undefined} disabled={!!busy} onClick={() => run('exit')}>Esci</button>}
  </>

  if (!modal) return <main style={{ gridRow: '1 / -1', display: 'grid', overflow: 'auto', padding: 'var(--pad)' }}>
    <section className="stack" style={{ width: 'min(100%, 34rem)', margin: 'auto' }}>{actions}</section>
  </main>

  return <dialog ref={showModal} aria-label="Archivio" onCancel={event => {
    event.preventDefault()
    if (!lock.current) close()
  }}>
    <header className="row"><h2>Archivio</h2><button disabled={!!busy || updating} onClick={close}>Chiudi</button></header>
    <div className="stack">{actions}</div>
  </dialog>
}
