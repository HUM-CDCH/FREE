import { useState } from 'react'
import { Button } from '../../studio/src/ui'
import { call } from './native.ts'

export default function Report() {
  const [{ text, busy, failed }, show] = useState<{ text?: string; busy?: boolean; failed?: boolean }>({})

  async function generate() {
    show({ busy: true })
    try { show({ text: await call<string>('report') }) }
    catch { show({ failed: true }) }
  }

  return <details className="rounded-md border border-line p-3">
    <summary className="cursor-pointer font-semibold text-ink">Local report</summary>
    <div className="mt-2 space-y-2">
      <p>FREE keeps the report on this device. Review it and copy it only if you choose to share it with support.</p>
      <Button disabled={busy} onClick={generate}>Generate report</Button>
      {busy && <p role="status">Preparing report…</p>}
      {failed && <p role="alert" className="text-danger">Could not generate the report. Try again.</p>}
      {text && <textarea aria-label="Local report" className="block w-full rounded-control border border-line bg-canvas p-2 font-mono text-compact text-ink"
        readOnly spellCheck={false} rows={8} value={text}/>}
    </div>
  </details>
}
