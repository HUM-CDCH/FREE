import { useState } from 'react'
import { call } from './native.ts'
import { useSession } from './session.ts'
import { models } from '../src/models.ts'
import type { WorkspaceState } from '../src/workspace.ts'

const kinds = ['layout', 'ocr'] as const
type Kind = typeof kinds[number]
const labels = { layout: 'Layout · Heron', ocr: 'OCR · Granite' }
const purpose = {
  layout: 'Docling legge il testo e la struttura del PDF.',
  ocr: 'Granite Docling legge scansioni e parti illeggibili. È facoltativo.',
}

function size(bytes: number) {
  if (bytes < 1e6) return bytes.toLocaleString('it-IT') + ' byte'
  const gb = bytes >= 1e9
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString('it-IT', { maximumFractionDigits: 2 }) + (gb ? ' GB' : ' MB')
}

export default function Models() {
  const { data: { preparation }, work } = useSession()
  const [preview, select] = useState<Kind>()
  const active = preparation?.state === 'downloading' ? preparation : null
  const selected = active?.kind ?? preview

  return <section className="stack">
    <p>FREE legge i PDF sul dispositivo. Scarica i modelli da Hugging Face solo su richiesta, senza inviare i PDF.</p>
    {(selected ? [selected] : kinds).map(kind => {
      const { repo, revision, files } = models[kind]
      const bytes = files.reduce((total, file) => total + file.size, 0)
      const last = preparation?.kind === kind ? preparation.state : null
      return <section key={kind} className="connection" style={{ margin: 0 }}>
        <div className="row">
          <h3>{labels[kind]} · {size(bytes)}</h3>
          {!selected && <button onClick={() => select(kind)}>{kind === 'layout' ? 'Prepara layout' : 'Prepara OCR'}</button>}
        </div>
        <p>{purpose[kind]}</p>
        {selected && <>
          <strong>{repo}</strong>
          <small>Versione {revision}</small>
          <small>Fino a {bytes.toLocaleString('it-IT')} byte. FREE verifica e riusa i file già presenti.</small>
        </>}
        {!selected && last === 'failed' && <p role="alert" className="warning">Download non riuscito. Controlla la rete e lo spazio disponibile, poi riprova.</p>}
        {!selected && last === 'cancelled' && <strong role="status">Download interrotto.</strong>}
        {!selected && last === 'ready' && <strong role="status">Download completato e verificato.</strong>}
      </section>
    })}
    {active ? <>
      <div className="row">
        <progress style={{ flex: 1, minWidth: 0, accentColor: 'var(--primary)' }}
          aria-label={'Download ' + labels[active.kind]} value={active.bytes} max={active.total}/>
        <span>{size(active.bytes)} di {size(active.total)}</span>
      </div>
      <button onClick={() => work('Interruzione…', () => call('cancelDownload', {}))}>Interrompi download</button>
    </> : preview && <div className="actions">
      <button autoFocus onClick={() => select(undefined)}>Annulla</button>
      <button className="primary" onClick={() => work('Avvio download…', async () => {
        select(undefined)
        await call('downloadWeights', { kind: preview, revision: models[preview].revision })
      })}>Conferma download</button>
    </div>}
    <small>Se il download si interrompe, scegli di nuovo «Prepara» per riprenderlo.</small>
  </section>
}

const reasons: Record<string, string> = {
  cpu_only: 'CPU selezionata, nessuna GPU compatibile disponibile',
  unsupported_device: 'Dispositivo non supportato, lettura su CPU',
  gpu_oom: 'Memoria GPU insufficiente, lettura ripetuta su CPU',
}

export function Details({ info }: { info: WorkspaceState['sources'][number]['info'] }) {
  return <details>
    <summary>Dettagli lettura</summary>
    {!info.layout && !info.ocr && <small>Dettagli non disponibili per questa lettura.</small>}
    {kinds.map(kind => {
      const phase = info[kind]
      return phase && <section key={kind} className="connection">
        <div className="row">
          <strong>{labels[kind]}</strong>
          {phase.device && <span className="badge">{phase.device}</span>}
        </div>
        <span>{phase.model}</span>
        {phase.version && <small>Versione {phase.version}</small>}
        {phase.fallback && <small>{Object.hasOwn(reasons, phase.fallback) ? reasons[phase.fallback] : phase.fallback}</small>}
      </section>
    })}
  </details>
}
