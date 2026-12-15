import { useEffect, useState } from 'react'
import { originPages, reviewedValue } from 'extraction/value-disagreement'
import { schemaNodesToZod } from 'extraction/schema'
import type { JobSummary } from '../src/workspace.ts'
import type { Decision, Page } from '../src/reviews.ts'
import { evidence } from '../src/citations.ts'
import { call } from './native.ts'
import { explain, useSession } from './session.ts'

export type Mark = ReturnType<typeof evidence>[number]
type Value = Page['values'][number]
const text = (input: unknown) => input == null ? '—' : typeof input === 'object' ? JSON.stringify(input) : String(input)
const source = { exact: 'Citazione esatta', indirect: 'Supporto indiretto', none: 'Nessuna evidenza' }
const decisions = { APPROVED: 'Approvato', REJECTED: 'Rifiutato', EDITED: 'Corretto', PENDING: 'Da verificare' }

function Editor({ value, decide, cancel }: { value: Value; decide: (d: Decision) => void; cancel: () => void }) {
  const [error, setError] = useState('')
  const node = value.node, original = reviewedValue(value)
  return <form className="stack" onSubmit={e => {
    e.preventDefault()
    const input = String(new FormData(e.currentTarget).get('edited'))
    let next: unknown = input
    if (node.type === 'number' || node.type === 'integer') next = Number(input.replace(',', '.'))
    if (['array', 'object', 'boolean'].includes(node.type)) {
      try { next = JSON.parse(input) } catch { setError(explain('invalid_edit')); return }
    }
    if (next == null || !input.trim() || !schemaNodesToZod([node]).safeParse({ [node.name]: next }).success) {
      setError(explain('invalid_edit')); return
    }
    decide({ action: 'EDITED', value: next })
  }}>
    <label>Nuovo valore<input autoFocus name="edited" required defaultValue={original == null ? '' : text(original)}/></label>
    {error && <span role="alert" className="warning">{error}</span>}
    <div className="row"><button type="button" onClick={cancel}>Annulla</button><button className="primary">Salva correzione</button></div>
  </form>
}

export default function Review({ job, mark }: { job: JobSummary; mark: (m?: Mark) => void }) {
  const { work, busy } = useSession()
  const [page, setPage] = useState<Page>(), [error, setError] = useState('')
  const [history, setHistory] = useState<{version:number; revision?:number}>()
  const [selected, select] = useState(''), [editing, edit] = useState(false)
  const [format, setFormat] = useState('csv')
  const { id, version } = job
  useEffect(() => {
    if (!version) return
    let current = true
    setError(''); edit(false)
    call<Page>('review', { id, ...history }).then(next => {
      if (current) setPage(next)
    }, reason => { if (current) setError(explain(reason)) })
    return () => { current = false }
  }, [id, version, history])
  const active = page?.values.find(v => v.id === selected) ?? page?.values[0]
  useEffect(() => { mark(active && evidence(active, active.path)[0]) }, [active, mark])
  if (!version) return <p className="empty">{job.state === 'running' ? 'In attesa del primo risultato…' : 'Nessun risultato salvato.'}</p>
  if (error) return <div className="empty"><p className="warning">{error}</p><button onClick={() => {setHistory(undefined); setError('')}}>Torna all’ultima versione</button></div>
  if (!page) return <p className="empty">Apertura risultati…</p>
  const pair = { id, version: page.version, revision: page.revision }
  const locked = !!history || busy !== '' || pair.version !== version
  function decide(decision: Decision) {
    work('Salvataggio decisione…', async () => {
      const updated = await call<Page>('decide', { ...pair, valueId: active?.id, decision })
      setPage(updated); edit(false)
    })
  }
  return <>
    <div className="review">
      <details className="history">
        <summary>Risultati v{page.version} · Decisioni {page.revision}</summary>
        <form className="stack" onSubmit={e => {
          e.preventDefault()
          const fields = new FormData(e.currentTarget)
          setHistory({version:Number(fields.get('version')), revision: fields.get('revision') ? Number(fields.get('revision')) : undefined})
          setPage(undefined)
        }}>
          <div className="pair">
            <label>Risultati<input name="version" type="number" defaultValue={page.version} min={1} max={version} required/></label>
            <label>Decisioni<input name="revision" type="number" min={0} placeholder="Ultima"/></label>
          </div>
          <button>Apri in sola lettura</button>
        </form>
      </details>
      {history && <button onClick={() => { setPage(undefined); setHistory(undefined) }}>Torna all’ultima versione</button>}
      <div className="row"><strong>{page.values.length} valori</strong><small>{page.finalized ? 'Revisione completata' : page.remaining + ' da verificare'}</small></div>
      {!page.values.length && <p>{job.state === 'complete' ? 'Nessuna scheda trovata.' : 'Nessun valore salvato per ora.'}</p>}
      {page.values.map((v, i) => {
        const chosen = active === v, action = v.correction?.decision.action
        const citation = evidence(v,v.path)
        const label = v.node.valueSource || job.inputs.strategy === 'ARTICLE' ? 'Documento' : 'Scheda ' + (Number(v.path[1]) + 1)
        return <section key={v.id}>
          {page.values[i - 1]?.recordId !== v.recordId && <h3 className="section-title">{label}</h3>}
          <div className={'value' + (chosen ? ' chosen' : '')}>
            <button aria-pressed={chosen} className="reading" onClick={() => { select(v.id); edit(false); mark(citation[0]) }}>
              <span>{v.node.name}</span><small>{action && decisions[action]} {citation[0].page && 'p. ' + citation[0].page}</small>
              <strong>{text(reviewedValue(v))}</strong>
            </button>
            {chosen && <div className="details">
              {action === 'EDITED' && <p>Originale · {text(v.modelValue)}</p>}
              {!!v.historicalCorrection && <p>La correzione precedente appartiene a un’altra lettura.</p>}
              {citation.map((c, n) => c.page ? <button className="link" key={n} title={c.text} onClick={() => mark({ ...c, boxes: c.boxes?.slice() })}>
                {source[c.kind]} · p. {c.page}</button> : <small key={n}>{source[c.kind]}</small>)}
              {v.disagreement?.map((d,n) => <div key={n}><small>Letture discordanti</small>
                {d.alternatives.map((a,j) => <p key={j}>{text(a.value)} · {originPages(a.segments)}</p>)}</div>)}
              {!history && <fieldset disabled={locked}>
                {editing ? <Editor value={v} decide={decide} cancel={() => edit(false)}/> : <div className="actions">
                  {action ? <button onClick={() => decide({ action: 'PENDING' })}>Annulla decisione</button> : <>
                    {v.processing === 'saved' && !v.disagreement && <button onClick={() => decide({ action: 'APPROVED' })}>Approva</button>}
                    {['saved','absent'].includes(v.processing) && <button onClick={() => edit(true)}>Correggi</button>}
                    {v.processing === 'saved' && <button className="danger" onClick={() => decide({ action: 'REJECTED' })}>Rifiuta</button>}
                  </>}
                </div>}
              </fieldset>}
            </div>}
          </div>
        </section>
      })}
    </div>
    <div className="export">
      {!page.finalized && !page.remaining && !history && ['complete','stopped'].includes(job.state) &&
        <button disabled={locked} onClick={() => work('Chiusura revisione…', async () => setPage(await call('finalize',pair)))}>Finalizza revisione</button>}
      <div className="pair">
        <select aria-label="Formato" value={format} onChange={e => setFormat(e.target.value)}>
          {['csv','xlsx','json'].map(f => <option value={f} key={f}>{f.toUpperCase()}</option>)}
        </select>
        <button disabled={!!busy} className="primary" onClick={() => work('Esportazione…', async () => {
          if (await call<boolean>('export', { ...pair, format })) return 'File esportato.'
        })}>Esporta</button>
      </div>
    </div>
  </>
}
