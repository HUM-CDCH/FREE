import { useState } from 'react'
import { call } from './native.ts'

export default function Report() {
  const [{ text, busy, failed }, show] = useState<{ text?: string; busy?: boolean; failed?: boolean }>({})

  async function generate() {
    show({ busy: true })
    try { show({ text: await call<string>('report') }) }
    catch { show({ failed: true }) }
  }

  return <details>
    <summary>Rapporto locale</summary>
    <div className="connection">
      <p>FREE non invia il rapporto. Controlla il testo e copialo solo se vuoi condividerlo con l’assistenza.</p>
      <button disabled={busy} onClick={generate}>Genera rapporto</button>
      {busy && <p role="status">Preparazione del rapporto…</p>}
      {failed && <p role="alert" className="warning">Impossibile generare il rapporto. Riprova.</p>}
      {text && <textarea aria-label="Rapporto locale" readOnly spellCheck={false} rows={8} style={{ height: 'auto' }} value={text}/>}
    </div>
  </details>
}
