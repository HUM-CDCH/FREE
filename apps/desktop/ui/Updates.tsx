import { useId, useRef, useState } from 'react'
import { call } from './native.ts'

type Release = { installed: string; version: string | null; origin: string }
type View = { release?: Release; waiting?: string; error?: string; done?: boolean }

function message(error: unknown) {
  switch (error instanceof Error ? error.message : error) {
    case 'update_unconfigured': return 'Gli aggiornamenti non sono configurati per questa versione di FREE.'
    case 'update_unavailable': return 'Aggiornamenti non raggiungibili. Controlla la connessione e riprova.'
    case 'update_invalid': return 'Aggiornamento non valido. FREE non può verificarne l’autenticità.'
    case 'update_changed': return 'La versione disponibile è cambiata. Verifica di nuovo gli aggiornamenti.'
    case 'update_failed': return 'Installazione non riuscita. Controlla lo spazio disponibile e i permessi, poi riprova.'
    case 'save_failed': return 'Impossibile salvare i progressi. FREE ha interrotto l’aggiornamento.'
    case 'update_busy': return 'È già in corso un aggiornamento o l’uscita da FREE.'
    case 'cancelled': return 'Aggiornamento annullato.'
    case 'service_unavailable': return 'Il servizio locale non risponde. Chiudi FREE e riaprilo.'
    default: return 'Operazione non riuscita. Verifica di nuovo gli aggiornamenti.'
  }
}

export default function Updates({ disabled, lock }: { disabled: boolean; lock: (value: boolean) => void }) {
  const advice = useId()
  const running = useRef(false)
  const [{ release, waiting, error, done }, show] = useState<View>({})
  const version = release?.version

  async function run(version?: string) {
    if (disabled || running.current) return
    running.current = true
    show({ waiting: version ? 'Download e installazione di FREE ' + version + '…' : 'Verifica degli aggiornamenti…' })
    try {
      if (version) {
        lock(true)
        await call('installUpdate', { version })
        show({ done: true })
      } else {
        show({ release: await call<Release>('checkUpdate') })
      }
    } catch (reason) { show({ error: message(reason) }) }
    finally {
      running.current = false
      if (version) lock(false)
    }
  }

  return <details>
    <summary>Aggiornamenti</summary>
    <div className="connection">
      {!done && <button disabled={disabled || !!waiting} onClick={() => run()}>Verifica aggiornamenti</button>}
      {waiting && <p role="status">{waiting}</p>}
      {error && <p role="alert" className="warning">{error}</p>}
      {done && <p role="status">Aggiornamento installato. Riapri FREE.</p>}
      {release && <div role="status">
        <small>Versione installata {release.installed} · Origine {release.origin}</small>
        <p>{version ? 'È disponibile FREE ' + version + '.' : 'Nessun aggiornamento disponibile.'}</p>
      </div>}
      {version && <>
        <p id={advice}>FREE verificherà la firma prima dell’installazione. Se ci sono lavori attivi, ti chiederà conferma per salvare i progressi e metterli in pausa. Al termine riapri FREE e riprendi i lavori manualmente.</p>
        <button className="primary" aria-describedby={advice} disabled={disabled} onClick={() => run(version)}>
          Scarica e installa {version}
        </button>
      </>}
    </div>
  </details>
}
