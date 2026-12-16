import { useEffect, useMemo, useState } from 'react'
import { originPages, partName, reviewedValue } from 'extraction/value-disagreement'
import { cellNode, tableCellReview } from 'extraction/table-cell-review'
import { isRecord, schemaNodesToZod, type SchemaNode } from 'extraction/schema'
import type { JobSummary } from '../src/workspace.ts'
import type { Decision, Page } from '../src/reviews.ts'
import { evidence } from '../src/citations.ts'
import { call } from './native.ts'
import { explain, useSession } from './session.ts'

export type Mark = ReturnType<typeof evidence>[number]
type Value = Page['values'][number]
type Part = {
  path: Value['path']; label: string; original: unknown; cell: boolean; approved: boolean; edit?: unknown
}
type Decide = (d: Decision) => void
const text = (input: unknown) => input == null ? '—' : typeof input === 'object' ? JSON.stringify(input) : String(input)
const source = { exact: 'Citazione esatta', indirect: 'Supporto indiretto', none: 'Nessuna evidenza' }
const decisions = { APPROVED: 'Approvato', REJECTED: 'Rifiutato', EDITED: 'Corretto', PENDING: 'Da verificare' }

function Editor({ node, initial, cell, save, cancel }: {
  node: SchemaNode; initial: unknown; cell: boolean; save: (v: unknown) => void; cancel: () => void
}) {
  const [error, setError] = useState('')
  const Field = node.type === 'verbatim-string' || typeof initial === 'string' && /[\r\n]/.test(initial) ? 'textarea' : 'input'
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
    if (cell && next === initial) { setError('Per confermare il valore originale scegli «Approva cella».'); return }
    save(next)
  }}>
    <label>Nuovo valore<Field autoFocus name="edited" required defaultValue={initial == null ? '' : text(initial)}/></label>
    {error && <span role="alert" className="warning">{error}</span>}
    <div className="actions"><button type="button" onClick={cancel}>Annulla</button><button className="primary">Salva correzione</button></div>
  </form>
}

function Alternatives({ value, decide }: { value: Value; decide?: Decide }) {
  const [selected, choose] = useState<Record<number, number>>({})
  const entries = value.disagreement!
  return <>
    <strong>Letture discordanti</strong>
    {entries.map((entry, i) => <fieldset key={i}>
      <legend style={{ overflowWrap: 'anywhere' }}>{partName(value.node, entry.path) || value.node.name}</legend>
      {entry.alternatives.map((alternative, n) => {
        const pages = originPages(alternative.segments)
        const label = <span>{text(alternative.value)}{pages && ' · ' + pages}</span>
        return decide ? <label className="check" key={n}>
          <input type="radio" name={'choice-' + i} checked={selected[i] === n}
            style={{ width: 16, height: 16, flex: 'none' }} onChange={() => choose({ ...selected, [i]: n })}/>
          {label}
        </label> : <p key={n}>{label}</p>
      })}
    </fieldset>)}
    {decide && <button disabled={!entries.every((_, i) => selected[i] !== undefined)} onClick={() => decide({
      action: 'APPROVED', choices: entries.map((entry, i) => ({ path: entry.path, value: entry.alternatives[selected[i]].value })),
    })}>Approva letture</button>}
  </>
}

// Even after a whole-list edit, evidence belongs to the original positions only.
function partsOf(value: Value) {
  const table = tableCellReview(value)
  const cells = new Set(table.paths.map(path => JSON.stringify(path)))
  const approved = new Set(value.approvedCells?.map(path => JSON.stringify(path)))
  const edited = new Map(value.editedCells?.map(e => [JSON.stringify(e.path), e.value]))
  const items = new Map<string, Part>()
  function visit(at: unknown, path: Value['path']) {
    if (Array.isArray(at)) at.forEach((v, i) => visit(v, [...path, i]))
    else if (isRecord(at)) for (const [k, v] of Object.entries(at)) visit(v, [...path, k])
    else if (at != null && at !== '') {
      const key = JSON.stringify(path), relative = path.slice(value.path.length)
      items.set(key, {
        path, original: at, approved: approved.has(key), edit: edited.get(key),
        label: relative.map(k => typeof k === 'number' ? 'Riga ' + (k + 1) : k).join(' · '),
        cell: cells.has(key),
      })
    }
  }
  if (value.node.children || value.node.type === 'array') visit(value.modelValue, value.path)
  return { items, decisions: !!(approved.size + edited.size), whole: table.wholeValue }
}

function Actions({ value, part, decide }: { value: Value; part?: Part; decide: Decide }) {
  const [editing, edit] = useState(false)
  const node = part ? cellNode(value.node, part.path.slice(value.path.length)) : value.node
  if (!node) return null
  const path = part ? { path: part.path } : {}
  if (part ? part.approved || part.edit !== undefined : value.correction)
    return <button onClick={() => decide({ action: 'PENDING', ...path })}>{part ? 'Annulla decisione cella' : 'Annulla decisione'}</button>
  if (editing) return <Editor node={node} cell={!!part} initial={part ? part.original : reviewedValue(value)}
    cancel={() => edit(false)} save={next => decide({ action: 'EDITED', value: next, ...path })}/>
  return <div className="actions">
    {value.processing === 'saved' && (part || !value.disagreement) &&
      <button onClick={() => decide({ action: 'APPROVED', ...path })}>{part ? 'Approva cella' : 'Approva'}</button>}
    {['saved','absent'].includes(value.processing) && <button onClick={() => edit(true)}>{part ? 'Correggi cella' : 'Correggi'}</button>}
    {!part && value.processing === 'saved' && <button className="danger" onClick={() => decide({ action: 'REJECTED' })}>Rifiuta</button>}
  </div>
}

export default function Review({ job, mark }: { job: JobSummary; mark: (m?: Mark) => void }) {
  const { work, busy } = useSession()
  const [page, setPage] = useState<Page>(), [error, setError] = useState('')
  const [query, open] = useState<{version?:number; revision?:number}>({})
  const [selected, select] = useState<{ id: string; part?: string }>()
  const [format, setFormat] = useState('csv')
  const { id, version } = job
  const wanted = query.version ?? version
  const history = query.version !== undefined
  useEffect(() => {
    let current = true
    setError(''); setPage(undefined)
    if (wanted) call<Page>('review', { id, ...query }).then(next => {
      if (current) setPage(next)
    }, reason => { if (current) setError(explain(reason)) })
    return () => { current = false }
  }, [id, wanted, query])
  const active = page?.values.find(v => v.id === selected?.id) ?? page?.values[0]
  const parts = useMemo(() => active && partsOf(active), [active])
  const part = selected?.part ? parts?.items.get(selected.part) : undefined
  const citations = useMemo(() => active ? evidence(active, part?.path ?? active.path) : [], [active, part])
  useEffect(() => {
    const first = citations[0]
    mark(first?.page ? { ...first, boxes: first.boxes?.slice() } : undefined)
  }, [citations, selected, mark])

  if (!version) return <p className="empty">{job.state === 'running' ? 'In attesa del primo risultato…' : 'Nessun risultato salvato.'}</p>
  if (error) return <div className="empty"><p className="warning" role="alert">{error}</p><button onClick={() => {select(undefined); open({})}}>Torna all’ultima versione</button></div>
  if (!page) return <p className="empty">Apertura risultati…</p>
  const pair = { id, version: page.version, revision: page.revision }
  const locked = !!busy || pair.version !== version
  function save(label: string, method: 'decide' | 'finalize', params: object) {
    work(label, async () => {
      const next = await call<Page>(method, { ...pair, ...params })
      setPage(current => current === page ? next : current)
    })
  }
  const decide: Decide = decision => save('Salvataggio decisione…', 'decide', { valueId: active?.id, decision })
  const wholeDecision = !!active?.correction && !parts?.decisions
  const available = !history && (part ? part.cell && !wholeDecision : !parts?.decisions)
  const detail = active && <>
    {!part && parts?.items.size ? <small>Scegli una voce per verificarne la fonte.</small> :
      citations.map((c, n) => c.page ? <div key={n}>
        <button className="link" title={c.text} onClick={() => mark({ ...c, boxes: c.boxes?.slice() })}>
          {source[c.kind]} · p. {c.page}</button>
        {c.area && <div><small>Nel PDF è evidenziata solo l’area.</small></div>}
        {c.excerpt && <div dir="auto" role="group" aria-label="Estratto della citazione"
          style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {c.excerpt.before}<mark>{c.text}</mark>{c.excerpt.after}
        </div>}
      </div> : <small key={n}>{source[c.kind]}</small>)}
    {available && <fieldset disabled={locked}>
      <Actions key={page.revision} value={active} part={part} decide={decide}/>
    </fieldset>}
  </>

  return <>
    <div className="review">
      <details className="history">
        <summary>Risultati v{page.version} · Decisioni {page.revision}</summary>
        <form className="stack" onSubmit={e => {
          e.preventDefault()
          const fields = new FormData(e.currentTarget)
          select(undefined)
          open({version:Number(fields.get('version')), revision: fields.get('revision') ? Number(fields.get('revision')) : undefined})
        }}>
          <div className="pair">
            <label>Risultati<input name="version" type="number" defaultValue={page.version} min={1} max={version} required/></label>
            <label>Decisioni<input name="revision" type="number" min={0} placeholder="Ultima"/></label>
          </div>
          <button disabled={!!busy}>Apri in sola lettura</button>
        </form>
      </details>
      {history && <button onClick={() => open({})}>Torna all’ultima versione</button>}
      <div className="row"><strong>{page.values.length === 1 ? '1 valore' : page.values.length + ' valori'}</strong><small>{page.finalized ? 'Revisione completata' : page.remaining + ' da verificare'}</small></div>
      {!page.values.length && <p>{job.state === 'complete' ? 'Nessuna scheda trovata.' : 'Nessun valore salvato per ora.'}</p>}
      {page.values.map((v, i) => {
        const chosen = active === v, action = v.correction?.decision.action
        const citation = evidence(v,v.path)[0]
        const model = v.modelValue
        const summary = action === 'EDITED' || v.correction?.decision.choices ? text(reviewedValue(v)) :
          Array.isArray(model) ? model.length === 1 ? (v.node.children ? '1 riga' : '1 elemento') :
            model.length + (v.node.children ? ' righe' : ' elementi') :
          isRecord(model) ? Object.keys(model).length + ' campi' : text(model)
        const label = v.node.valueSource || job.inputs.strategy === 'ARTICLE' ? 'Documento' : 'Scheda ' + (Number(v.path[1]) + 1)
        return <section key={v.id}>
          {page.values[i - 1]?.recordId !== v.recordId && <h3 className="section-title">{label}</h3>}
          <div className={'value' + (chosen ? ' chosen' : '')}>
            <button aria-pressed={chosen && !part} className="reading" onClick={() => select({ id: v.id })}>
              <span>{v.node.name}</span><small>{action && decisions[action]} {citation.page && 'p. ' + citation.page}</small>
              <strong>{summary}</strong>
            </button>
            {chosen && parts && <div className="details">
              {action === 'EDITED' && <p>{parts.items.size ? 'Valori originali' : 'Originale · ' + text(v.modelValue)}</p>}
              {!!v.historicalCorrection && <p>La correzione precedente appartiene a un’altra lettura.</p>}
              {v.disagreement && <fieldset className="stack" disabled={locked}>
                <Alternatives key={page.revision} value={v} decide={available && !part && !action ? decide : undefined}/>
              </fieldset>}
              {!part && detail}
              {!history && parts.decisions && !parts.whole && <p>Per decidere sull’intero valore, annulla prima le decisioni sulle celle.</p>}
              {Array.from(parts.items, ([key, item]) => <div key={key} className={part === item ? 'value chosen' : 'value'}>
                <button aria-pressed={part === item} className="reading" onClick={() => select({ id: v.id, part: key })}>
                  <span>{item.label}</span><small>{item.approved ? 'Approvato' : item.edit !== undefined && 'Corretto'}</small>
                  <strong>{text(item.edit ?? item.original)}</strong>
                  {item.edit !== undefined && <span>Originale · {text(item.original)}</span>}
                </button>
                {part === item && <div className="details">{detail}</div>}
              </div>)}
            </div>}
          </div>
        </section>
      })}
    </div>
    <div className="export">
      {!page.finalized && !page.remaining && !history && ['complete','stopped'].includes(job.state) &&
        <button disabled={locked} onClick={() => save('Chiusura revisione…', 'finalize', {})}>Finalizza revisione</button>}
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
