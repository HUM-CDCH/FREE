import { useState } from 'react'
import { Button, Pill } from '../../studio/src/ui'
import { models } from '../src/models.ts'
import { call } from './native.ts'
import { useSession } from './session.ts'

const kinds = ['layout', 'ocr', 'cuda'] as const
type Kind = typeof kinds[number]
const labels = { layout: 'Layout', ocr: 'OCR', cuda: 'CUDA' }
const purpose = {
  layout: 'Docling uses Heron to read text and page layout.',
  ocr: 'Granite Docling reads scans and missing text. OCR is optional.',
  cuda: 'Optional acceleration for layout and OCR on compatible NVIDIA GPUs. You can continue using the CPU.',
}

function size(bytes: number) {
  if (bytes < 1e6) return bytes.toLocaleString('en-US') + ' bytes'
  const gb = bytes >= 1e9
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString('en-US', { maximumFractionDigits: 2 }) + (gb ? ' GB' : ' MB')
}

export default function Models() {
  const { data: { preparation, cuda }, work } = useSession()
  const [preview, select] = useState<{ kind: Kind; revision: string }>()
  const choices = { ...models, cuda }
  const active = preparation?.state === 'downloading' ? preparation : null
  const confirm = preview && preview.revision === choices[preview.kind]?.revision ? preview : undefined
  const selected = active?.kind ?? confirm?.kind
  const checking = active?.kind === 'cuda' && active.bytes === active.total

  return <section className="space-y-3 text-compact text-ink-muted [overflow-wrap:anywhere]">
    <p>FREE reads PDFs on this device. Downloads come from Hugging Face only when you confirm. Your PDFs stay here.</p>
    {kinds.map(kind => {
      const item = choices[kind]
      if (!item || selected && selected !== kind) return null
      const { repo, revision } = item
      const bytes = 'size' in item ? item.size : item.files.reduce((sum, file) => sum + file.size, 0)
      const last = preparation?.kind === kind && !selected ? preparation.state : null
      return <section key={kind} className="space-y-2 rounded-xl border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-secondary font-bold text-ink">{labels[kind]}</h3>
          <Pill>{size(bytes)}</Pill>
          {!selected && <Button className="ml-auto" onClick={() => select({ kind, revision })}>Download {labels[kind]}</Button>}
        </div>
        <p>{purpose[kind]}</p>
        {'expanded' in item && <>
          <p>Allow {size(bytes)} for the archive and {size(item.expanded)} for installed files.</p>
          {item.installed && !selected && <p>CUDA is installed. FREE checks it before each reading. Download again to verify or repair it.</p>}
        </>}
        {selected && <>
          <p className="font-mono text-ink">{repo}</p>
          <p>Revision <code>{revision}</code></p>
          <p>Up to {bytes.toLocaleString('en-US')} bytes. FREE verifies and reuses local files.</p>
          {kind === 'cuda' && <p>Confirming also installs CUDA. FREE verifies the component and tests the GPU before activation.</p>}
        </>}
        {last === 'failed' && <p role="alert" className="text-danger">{kind === 'cuda'
          ? 'CUDA setup failed. You can use the CPU. Check the connection, disk space and NVIDIA driver before retrying.'
          : 'Download failed. Check the connection and disk space before retrying.'}</p>}
        {last === 'cancelled' && <p role="status">{kind === 'cuda' ? 'CUDA setup cancelled.' : 'Download cancelled.'}</p>}
        {last === 'ready' && <p role="status" className="font-bold text-ink">{'installed' in item && !item.installed
          ? 'CUDA is missing. Download it again.' : 'Download complete and verified.'}</p>}
      </section>
    })}
    {active ? <>
      {checking && <p role="status" className="font-bold text-ink">Verifying and installing CUDA. This can take several minutes.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <progress className="min-w-0 flex-1 accent-green" aria-label={'Download ' + labels[active.kind]} value={active.bytes} max={active.total} />
        <span>{size(active.bytes)} of {size(active.total)}</span>
        <Button variant="outline-danger" onClick={() => work('Cancelling…', () => call('cancelDownload', {}))}>Cancel download</Button>
      </div>
    </> : confirm && <div className="flex flex-wrap justify-end gap-2">
      <Button autoFocus onClick={() => select(undefined)}>Cancel</Button>
      <Button variant="positive" onClick={() => work('Starting download…', async () => {
        select(undefined)
        await call('downloadWeights', confirm)
      })}>Confirm download</Button>
    </div>}
    <p>To resume an interrupted download, choose the same component again.</p>
  </section>
}
