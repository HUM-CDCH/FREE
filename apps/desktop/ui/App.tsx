import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { parseSavedSchemaDefinition, strategyOf, type SavedSchemaDefinition } from 'extraction/schema'
import { SCALAR_FIELD_TYPES } from 'extraction/allowed-values'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { Target, Spec } from '../src/connections.ts'
import { call, onDrop, type Ticket } from './native.ts'
import Archive, { type Status } from './Archive.tsx'
import Pdf from './Pdf.tsx'
import Review, { type Mark } from './Review.tsx'
import { Session, useSession, explain, type Work } from './session.ts'
import logo from '../src-tauri/icons/128x128.png'
import './style.css'

const providers = { 'codex-cli': 'Codex CLI', openai: 'OpenAI', 'openai-compatible': 'Compatibile con OpenAI' }
const fieldTypes = { 'verbatim-string': 'Testo letterale', string: 'Testo', number: 'Numero', integer: 'Intero', boolean: 'Sì / No', date: 'Data', array: 'Lista', object: 'Oggetto' }
const states = { queued: 'In coda', running: 'In corso', interrupted: 'Interrotta', complete: 'Completata', failed: 'Errore', stopped: 'Fermata', paused: 'In pausa' }
const stateOf = (job: JobSummary) => job.intent === 'PAUSE' && job.state === 'queued' ? 'In pausa' :
  job.state === 'running' && job.intent !== 'RUN' ? 'Salvataggio…' : states[job.state]
const unlock = (t: Target) => ({ none: 'Senza chiave', session: 'Sessione', remembered: 'Portachiavi', forgotten: 'Revocata' })[t.credential]

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const { busy, error, notice } = useSession()
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close() }, [])
  return <dialog ref={ref} aria-label={title} onCancel={e => { e.preventDefault(); if (!busy) close() }}>
    <header className="row"><h2>{title}</h2><button className="icon" aria-label="Chiudi" disabled={!!busy} onClick={close}>×</button></header>
    <fieldset disabled={!!busy}>{children}</fieldset>
    {(busy || error || notice) && <p className={error ? 'warning' : 'hint'} role={error ? 'alert' : 'status'}>{busy || error || notice}</p>}
  </dialog>
}

function Connections({ close }: { close: () => void }) {
  const { data, work } = useSession()
  const [provider, setProvider] = useState<Spec['provider']>('codex-cli')
  const [ring, setRing] = useState(''), [removing, setRemoving] = useState('')
  useEffect(() => {
    if (provider !== 'codex-cli') void call<string>('keyring').then(setRing, () => setRing('missing'))
  }, [provider])
  return <Dialog title="Connessioni" close={close}>
    {!!data.connections.length && <section>
      <p>La prova invia solo un titolo di esempio al modello indicato.</p>
      {data.connections.map(t => <div className="connection" key={t.id}>
        <strong>{providers[t.provider]} · {t.model}</strong>
        <small>{t.baseUrl} · {unlock(t)}</small>
        <div className="actions">
          {data.roles.extract?.id === t.id ? <b className="badge">In uso</b> : t.credential !== 'forgotten' &&
            <button onClick={() => work('Selezione…', () => call('assign', { extract: t.id }))}>Usa per estrarre</button>}
          {t.credential !== 'forgotten' && <button onClick={() => work('Verifica in corso…', async () => {
            await call('probe', { id: t.id }); return 'Prova riuscita con ' + t.model + '.'
          })}>Prova connessione</button>}
          <button className="danger" onClick={() => removing === t.id
            ? work('Rimozione…', () => call('forget', { id: t.id })) : setRemoving(t.id)}>
            {removing === t.id ? 'Conferma rimozione' : 'Dimentica'}</button>
        </div>
      </div>)}
    </section>}
    <form className="stack" onSubmit={e => {
      e.preventDefault()
      const form = e.currentTarget, values = new FormData(form)
      work('Salvataggio…', async () => {
        const target = await call<Target>('addConnection', { provider, model: String(values.get('model')).trim(),
          baseUrl: values.get('url') || undefined, apiKey: values.get('key') || undefined, remember: values.has('remember') })
        form.reset()
        await call('assign', { extract: target.id })
        return 'Connessione salvata e attiva per le nuove estrazioni.'
      })
    }}>
      <h3>Nuova connessione</h3>
      <div className="pair">
        <label>Provider<select value={provider} onChange={e => setProvider(e.target.value as Spec['provider'])}>
          {Object.entries(providers).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select></label>
        <label>Modello<input key={provider} name="model" placeholder="ID del modello" required maxLength={256}/></label>
      </div>
      {provider === 'codex-cli' ? <p>Usa la sessione locale di Codex. L’elaborazione del modello avviene tramite il tuo account.</p> :
        <section key={provider} className="stack">
          {provider === 'openai-compatible' && <label>URL di base<input name="url" type="url" placeholder="https://…/v1" required /></label>}
          <label>Chiave API{provider !== 'openai' && ' (facoltativa)'}<input name="key" type="password" autoComplete="off" required={provider === 'openai'}/></label>
          <label className="check"><input name="remember" type="checkbox" disabled={ring !== 'available'}/>Ricorda nel portachiavi di sistema</label>
          <small>{ring === 'locked' ? 'Portachiavi bloccato. Sbloccalo e riprova.' : ring === 'missing' ? 'Portachiavi non disponibile.' : ''} Per impostazione iniziale la chiave dura una sessione.</small>
        </section>}
      <button className="primary">Salva connessione</button>
    </form>
  </Dialog>
}

function SchemaEditor({ projectId, close, select }: { projectId: string; close: () => void; select: (id: string) => void }) {
  const [ids, setIds] = useState(() => [crypto.randomUUID()])
  const { work } = useSession()
  return <Dialog title="Nuovo schema" close={close}>
    <form className="stack" onSubmit={event => {
      event.preventDefault()
      const f = new FormData(event.currentTarget)
      work('Salvataggio…', async () => {
        const schemaNodes = ids.map(id => ({ id, name: String(f.get(id)).trim(), type: f.get('type' + id), description: String(f.get('note' + id)).trim() || undefined }))
        if (new Set(schemaNodes.map(n => n.name)).size !== ids.length) throw Error('duplicate')
        const definition = parseSavedSchemaDefinition({ recordScope: f.get('scope'), recordDescription: f.get('description'), schemaNodes })
        const { id } = await call<{ id: string }>('saveSchema', { projectId, definition })
        select(id); close()
      })
    }}>
      <label>Tipo di schema<select name="scope"><option value="document">Article · Un oggetto per documento</option>
        <option value="records">Catalog · Una scheda per voce</option></select></label>
      <label>Descrizione<textarea name="description" rows={2} placeholder="Quali dati vuoi estrarre?" required maxLength={1000}/></label>
      {ids.map(id => <div key={id} className="field">
        <label>Nome campo<input name={id} required /></label>
        <label>Tipo campo<select name={'type' + id} defaultValue="string">{SCALAR_FIELD_TYPES.map(type =>
          <option value={type} key={type}>{fieldTypes[type]}</option>)}</select></label>
        <button type="button" className="icon" aria-label="Elimina campo" disabled={ids.length === 1} onClick={() => setIds(ids.filter(i => i !== id))}>×</button>
        <input style={{gridColumn:'1/-1'}} name={'note' + id} aria-label="Indicazioni per il campo" placeholder="Indicazioni facoltative per l’estrazione" />
      </div>)}
      <div className="row"><button type="button" onClick={() => setIds([...ids, crypto.randomUUID()])}>Aggiungi campo</button><button className="primary">Salva schema</button></div>
    </form>
  </Dialog>
}

type Send = { target: Target; names: string[]; description: string; unknown?: number; perform: (replace: boolean) => Promise<void> }
function Consent({ send, close }: { send: Send; close: () => void }) {
  const { data, work } = useSession()
  const [replace, setReplace] = useState(false)
  const target = replace ? data.roles.extract! : send.target
  return <Dialog title="Conferma estrazione" close={close}>
    <form className="stack" onSubmit={e => { e.preventDefault(); work('Avvio…', async () => { await send.perform(replace); close() }) }}>
      {send.unknown !== undefined && data.roles.extract && data.roles.extract.id !== send.target.id &&
        <label className="check"><input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)}/>Passa alla connessione corrente e riavvia l’elaborazione</label>}
      <section className="connection"><strong>{providers[target.provider]} · {target.model}</strong><small>{target.baseUrl}</small></section>
      <strong>{send.description}</strong>
      <ul>{send.names.map((name, i) => <li key={i}>{name}</li>)}</ul>
      <p>FREE invierà al modello lo schema e il testo estratto, inclusi i passaggi da verificare. I file PDF restano sul dispositivo.</p>
      {!!send.unknown && <label className="check warning"><input type="checkbox" required/>Accetto il possibile doppio addebito per {send.unknown} {send.unknown === 1 ? 'richiesta' : 'richieste'} con esito ignoto.</label>}
      <div className="row"><button type="button" onClick={close}>Annulla</button><button className="primary">Conferma invio</button></div>
    </form>
  </Dialog>
}

function Board({ projectId }: { projectId: string }) {
  const { data: { jobs, schemas, sources, roles }, busy, work, connect } = useSession()
  const [reading, setReading] = useState(!!jobs.length)
  const [schemaId, setSchema] = useState(''), [jobId, setJob] = useState(''), [sourceId, setSource] = useState('')
  const [ocr, setOcr] = useState(false), [edit, setEdit] = useState(false), [stop, setStop] = useState(false)
  const [send, setSend] = useState<Send>(), [mark, setMark] = useState<Mark>()
  const schema = schemas.find(s => s.id === schemaId) ?? schemas.at(-1)
  const definition = schema?.definition as SavedSchemaDefinition | undefined
  const source = sources.find(s => s.id === sourceId) ?? sources.at(-1)
  const job = jobId ? jobs.find(j => j.id === jobId) : jobs[0]
  const jobSchema = schemas.find(s => s.id === job?.inputs.schemaRevisionId)
  const title = reading && job ? job.inputs.sourceName : source?.name
  const pdfId = reading && job ? job.inputs.sourceRevisionId : source?.id
  const target = roles.extract
  function selectJob(j: JobSummary) {
    setReading(true); setJob(j.id); setMark(undefined)
    setSource(j.inputs.sourceRevisionId); setSchema(j.inputs.schemaRevisionId)
  }
  function importFiles(files?: Ticket[]) {
    work('Importazione in corso…', async () => {
      const picked = files ?? await call<Ticket[]>('choosePDF')
      if (!picked.length) return
      await call('weights', { ocr })
      const failures = []
      let first = ''
      for (const { ticket, name } of picked) {
        try {
          const saved = await call<{ id: string }>('importPDF', { projectId, ticket, ocr })
          first ||= saved.id
        } catch (reason) { failures.push(name + ' · ' + explain(reason)) }
      }
      if (first) { setSource(first); setReading(false); setMark(undefined) }
      if (failures.length) return failures.join(' · ')
      return picked.length === 1 ? 'PDF importato.' : picked.length + ' PDF importati.'
    })
  }
  const receive = useEffectEvent((files: Ticket[]) => { if (!document.querySelector('dialog[open]')) importFiles(files) })
  useEffect(() => { void onDrop(files => receive(files)).catch(() => {}) }, [])
  function admit(mode: 'sample' | 'batch' | 'single') {
    if (!source || !schema || !definition?.recordScope || !target) return
    const list = mode === 'batch' ? sources : [source]
    const request = crypto.randomUUID()
    setSend({ target, names: list.map(s => s.name), description: definition.recordDescription, perform: async () => {
      const [id] = await call<string[]>('admit', { request, mode, projectId, schemaId: schema.id, sourceIds: list.map(s => s.id), target })
      setJob(id); setMark(undefined); setReading(true)
    } })
  }
  function resume(job: JobSummary) {
    setSend({ target: job.inputs.target, unknown: job.unknown, names: [job.inputs.sourceName],
      description: (jobSchema?.definition as SavedSchemaDefinition)?.recordDescription,
      perform: replace => call('resume', { id: job.id, confirmedUnknown: !!job.unknown, target: replace ? target : undefined }) })
  }
  const approve = (id: string) => <button onClick={() => work('Approvazione…', () => call('approveSchema', { id }))}>Approva schema</button>
  const unavailable = (id: string) => jobs.some(j => j.inputs.sourceRevisionId === id && !['complete','stopped'].includes(j.state))
  const blocked = !source || unavailable(source.id)
  return <main className="workspace">
    <aside className="library">
      <section>
        <div className="row"><h3>Documenti</h3><span className="count">{sources.length}</span></div>
        <button className="wide" disabled={!!busy} onClick={() => importFiles()}>
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20"><path d="M10 13V3m-5 5 5-5 5 5M3 12v5h14v-5"/></svg>Importa PDF</button>
        <label className="check"><input type="checkbox" checked={ocr} onChange={e => setOcr(e.target.checked)}/>OCR locale</label>
      </section>
      <nav aria-label="Documenti del progetto">
        {sources.map(s => <button key={s.id} aria-pressed={s.id === pdfId} title={s.name} onClick={() => {
          setSource(s.id); setReading(false); setMark(undefined)
        }}>
          <svg aria-hidden="true" width="18" height="22" viewBox="0 0 20 24"><path d="M3 2h9l5 5v15H3ZM12 2v6h5M6 13h8M6 17h6"/></svg>
          <span>{s.name}</span>{!!s.info.incompletePages.length && <b title="Pagine incomplete">!</b>}
        </button>)}
        {!sources.length && <p>Trascina qui uno o più PDF.</p>}
      </nav>
      <div className="row"><h3>Estrazioni</h3><span className="count">{jobs.length}</span></div>
      <nav aria-label="Estrazioni">
        {jobs.map((j, i) => <button className="job" key={j.id} aria-pressed={reading && job?.id === j.id} onClick={() => selectJob(j)}>
          <span title={j.inputs.sourceName}>{j.inputs.sourceName}</span>
          <small>{j.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} {jobs.length - i} · {j.inputs.mode === 'sample' && 'Prova · '}{stateOf(j)}</small>
        </button>)}
        {!jobs.length && <p>Nessuna estrazione</p>}
      </nav>
    </aside>
    <section className="reader">
      {pdfId ? <><div className="filename">{title}</div><div className="preview">
        <Pdf key={pdfId} id={pdfId} page={mark?.page} boxes={mark?.boxes}/>
      </div></> : <div className="placeholder">
        <svg width="64" height="68" viewBox="0 0 64 68" aria-hidden="true">
          <path d="M10 8l-5 50 36 4M18 5h28l12 12v39H18ZM45 5v13h13M28 27h20M28 34h20M28 41h14"/>
        </svg><h2>Anteprima del documento</h2><p>Importa un PDF o trascinalo in questa finestra.</p>
      </div>}
    </section>
    <aside className="inspector">
      <div className="tabs">
        <button aria-pressed={!reading} onClick={() => { setReading(false); setMark(undefined) }}>Schema</button>
        <button aria-pressed={reading} disabled={!job} onClick={() => job && selectJob(job)}>Revisione</button>
      </div>
      {!reading ? <section className="stack setup">
        <div className="row"><h2>Schema</h2><button onClick={() => setEdit(true)}>Nuovo schema</button></div>
        {schema && definition ? <>
          <select aria-label="Schema" value={schema.id} onChange={e => setSchema(e.target.value)}>
            {schemas.map((s, i) => <option key={s.id} value={s.id}>v{i + 1} · {(s.definition as SavedSchemaDefinition).recordDescription}</option>)}
          </select>
          <div className="row"><h3>{definition.recordScope && strategyOf(definition.recordScope) === 'ARTICLE' ? 'Article' : 'Catalog'}</h3>
            <span className="badge">{schema.approved ? 'Approvato' : 'Bozza'}</span></div>
          <p>{definition.recordDescription}</p>
          <div>{definition.schemaNodes.map(n => <div key={n.id} className="row field-summary"><span>{n.name}</span><small>{fieldTypes[n.type]}</small></div>)}</div>
          {!schema.approved && approve(schema.id)}
        </> : <p>Definisci i campi da estrarre. Scegli Article per un singolo oggetto o Catalog per una raccolta di schede.</p>}
        <hr/>
        <h3>Modello di estrazione</h3>
        <button className="endpoint" onClick={connect}>{target ? <><strong>{target.model}</strong><small>{target.baseUrl}</small></> : 'Configura una connessione'}</button>
        {source && !!source.info.incompletePages.length && <div className="stack warning">Pagine incomplete · {source.info.incompletePages.join(', ')}
          <button onClick={() => work('Lettura con OCR…', async () => {
            await call('weights',{ocr:true})
            setSource((await call<{id:string}>('reprocess',{id:source.id,ocr:true})).id)
          })}>Rileggi con OCR</button>
        </div>}
        {source && unavailable(source.id) && <p>Riprendi o ferma l’estrazione aperta per questo PDF.</p>}
        <div className="pair">
          <button disabled={!!busy || !schema || !target || blocked} onClick={() => admit('sample')}>Prova schema</button>
          <button className="primary" disabled={!!busy || !schema?.approved || !target || blocked} onClick={() => admit('single')}>Estrai</button>
        </div>
        {sources.length > 1 && schema?.approved && <button disabled={!!busy || !target || sources.some(s => unavailable(s.id))} onClick={() => admit('batch')}>Estrai tutti i PDF ({sources.length})</button>}
      </section> : job && <>
        <div className="job-info">
          <div className="row"><h3>{stateOf(job)}</h3><small>{job.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v{job.version}</small></div>
          <small>{job.inputs.target.model} · {job.inputs.target.baseUrl}</small>
          {job.error && <p className="warning">{explain(job.error)}</p>}
          <div className="actions">
            {['running','queued'].includes(job.state) && job.intent === 'RUN' && <button onClick={() => work('Pausa…', () => call('control', { id: job.id, intent: 'PAUSE' }))}>Pausa</button>}
            {(['paused','failed','interrupted'].includes(job.state) || job.state === 'queued' && job.intent === 'PAUSE') && <button onClick={() => resume(job)}>Riprendi</button>}
            {!['complete','stopped'].includes(job.state) && job.intent !== 'STOP' && <button className="danger" onClick={() => setStop(true)}>Stop</button>}
            {jobSchema && !jobSchema.approved && job.state === 'complete' && approve(jobSchema.id)}
          </div>
        </div>
        <Review key={job.id} job={job} mark={setMark}/>
      </>}
    </aside>
    {edit && <SchemaEditor projectId={projectId} close={() => setEdit(false)} select={id => { setSchema(id); setReading(false) }} />}
    {send && <Consent send={send} close={() => setSend(undefined)}/>}
    {stop && job && <Dialog title="Fermare l’estrazione?" close={() => setStop(false)}>
      <p>Manterrai i risultati già salvati. Lo stop è definitivo.</p>
      <button className="danger" onClick={() => work('Arresto…', async () => {
        await call('control', { id: job.id, intent: 'STOP' }); setStop(false)
      })}>Conferma stop</button>
    </Dialog>}
  </main>
}

export default function App() {
  const [data, setData] = useState<WorkspaceState>()
  const [projectId, setProject] = useState('')
  const [dialog, open] = useState<'new' | 'connections' | 'manage' | 'archive'>()
  const [archive, setArchive] = useState<Status>()
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [revision, update] = useState(0)
  const lock = useRef(false)
  const work: Work = (label, operation) => {
    if (lock.current) return
    lock.current = true
    setBusy(label); setError(''); setNotice('')
    operation().then(msg => setNotice(msg || ''), reason => setError(explain(reason))).finally(() => {
      lock.current = false; setBusy(''); update(v => v + 1)
    })
  }
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        if (!archive) {
          const status = await call<Status>('archive')
          if (!alive) return
          setArchive(status)
          if (status.recovery || status.restart) return
        }
        const next = await call<WorkspaceState>('state', projectId ? { projectId } : {})
        if (!alive) return
        if (!next.projects.some(p => p.id === projectId) && next.projects.length) setProject(next.projects.at(-1)!.id)
        else setData(next)
        if (next.active) timer = setTimeout(read, 1000)
      } catch (reason) { if (alive) setError(explain(reason)) }
    }
    void read()
    return () => { alive = false; clearTimeout(timer) }
  }, [projectId, revision])
  const panel = archive && <Archive status={archive} active={!!data?.active} close={() => open(undefined)}
    refresh={() => { open(undefined); setArchive(undefined); setData(undefined); update(v => v + 1) }}/>
  if (archive?.recovery || archive?.restart) return panel
  if (!data) return <main className="placeholder"><p>{error || 'Apertura archivio…'}</p>{error && <button onClick={() => update(v => v + 1)}>Riprova</button>}</main>
  const project = data.projects.find(p => p.id === projectId)
  const choose = (id: string) => { setProject(id); setData(undefined); open(undefined); setError(''); setNotice('') }
  const connect = () => { setError(''); setNotice(''); open('connections') }
  return <Session.Provider value={{ data, busy, error, notice, work, connect }}>
    <header className="top">
      <div className="brand"><img src={logo} alt=""/>FREE</div>
      {project && <>
        <select aria-label="Progetto" value={project.id} onChange={e => choose(e.target.value)} disabled={!!busy}>
          {data.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="icon" aria-label="Gestisci progetto" onClick={() => open('manage')}>•••</button>
        <button onClick={() => open('new')}>Nuovo progetto</button>
      </>}
      <i/>
      <button onClick={() => open('archive')} disabled={!!busy}>Archivio</button>
      <button onClick={connect} aria-label="Connessioni"><span className={'dot' + (data.roles.extract ? ' active' : '')}/>Connessioni</button>
      <button className="subtle" onClick={() => void call('exit').catch(e => setError(explain(e)))}>Esci</button>
    </header>
    {project ? <Board key={project.id} projectId={project.id}/> : <main className="placeholder welcome">
      <img src={logo} width="58" alt=""/><h1>Archivio progetti</h1>
      <p>Ogni progetto raccoglie i PDF, gli schemi e le revisioni sul tuo dispositivo.</p>
      <button className="primary" onClick={() => open('new')}>Nuovo progetto</button>
    </main>}
    <footer><span>{data.active ? 'In elaborazione' : 'Archivio locale'}</span>
      <span className={error ? 'warning' : ''} role={error ? 'alert' : 'status'}>{busy || error || notice}</span>
      <span>{data.roles.extract?.model ?? 'Modello da configurare'}</span></footer>
    {dialog === 'archive' && panel}
    {dialog === 'connections' && <Connections close={() => open(undefined)} />}
    {(dialog === 'new' || dialog === 'manage') && <Dialog title={dialog === 'new' ? 'Nuovo progetto' : 'Gestisci progetto'} close={() => open(undefined)}>
      <form className="stack" onSubmit={e => {
        e.preventDefault()
        const name = String(new FormData(e.currentTarget).get('name')).trim()
        work('Salvataggio…', async () => {
          if (dialog === 'new') choose((await call<{id:string}>('createProject', { name })).id)
          else { await call('renameProject', { id: projectId, name }); open(undefined) }
        })
      }}>
        <label>Nome progetto<input name="name" required maxLength={1000} defaultValue={dialog === 'manage' ? project?.name : ''}/></label>
        <button className="primary">{dialog === 'new' ? 'Crea progetto' : 'Rinomina progetto'}</button>
      </form>
      {dialog === 'manage' && <details><summary>Elimina progetto</summary>
        <p>Eliminerai tutti i documenti e le revisioni di questo progetto.</p>
        <button className="danger" onClick={() => work('Eliminazione…', async () => { await call('deleteProject', { id: projectId }); choose('') })}>Conferma eliminazione</button>
      </details>}
    </Dialog>}
  </Session.Provider>
}
