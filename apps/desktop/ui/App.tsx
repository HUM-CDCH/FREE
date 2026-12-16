import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Inspector from './Inspector.tsx'
import { strategyOf, type SavedSchemaDefinition } from 'extraction/schema'
import Advice from './Advice.tsx'
import Models, { Details } from './Models.tsx'
import Editor from './Editor.tsx'
import { fieldTypeWords } from '../../studio/src/fieldTypeWords'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { Target } from '../src/connections.ts'
import { call, onDrop, type Ticket } from './native.ts'
import Connections, { providers } from './Connections.tsx'
import Archive, { showModal, type Status } from './Archive.tsx'
import Pdf from './Pdf.tsx'
import Review, { type Mark } from './Review.tsx'
import { Session, useSession, jobStatus, explain, type Work } from './session.ts'
import ProfileMenu from '../../studio/src/ui/ProfileMenu'
import { Button, ModalDialog } from '../../studio/src/ui'
import Shell from './Shell.tsx'
import Project from './Project.tsx'
import './style.css'

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const { busy, error, notice } = useSession()
  return <dialog ref={showModal} aria-label={title} onCancel={e => { e.preventDefault(); if (!busy) close() }}>
    <header className="row"><h2>{title}</h2><button className="icon" aria-label="Chiudi" disabled={!!busy} onClick={close}>×</button></header>
    <fieldset disabled={!!busy}>{children}</fieldset>
    {(busy || error || notice) && <p className={error ? 'warning' : 'hint'} role={error ? 'alert' : 'status'}>{busy || error || notice}</p>}
  </dialog>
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
      <p>Per ogni documento, FREE verifica prima la connessione con «Title: Atlante» e uno schema JSON con un codice casuale. Se la prova riesce, invia lo schema e il testo estratto, inclusi i passaggi da verificare. I PDF restano sul dispositivo.</p>
      {!!send.unknown && <label className="check warning"><input type="checkbox" required/>Accetto il possibile doppio addebito per {send.unknown} {send.unknown === 1 ? 'richiesta' : 'richieste'} con esito ignoto.</label>}
      <div className="row"><button type="button" onClick={close}>Annulla</button><button className="primary">Conferma invio</button></div>
    </form>
  </Dialog>
}

function Board({ projectId, sourceId, activeDocumentId, jobId, select, onHome, column }: {
  column: HTMLElement | null
  projectId: string
  activeDocumentId: string | null
  sourceId: string
  jobId: string
  select: (source: string, job?: string) => void
  onHome: () => void
}) {
  const { data, busy, error, work, connect } = useSession()
  const { jobs, schemas, sources, roles, preparation } = data
  const [panel, setPanel] = useState<'chat' | 'schema' | 'results' | 'history'>('chat')
  const view = jobId ? 'results' : panel
  const [schemaId, setSchema] = useState('')
  const [reprocessing, setReprocessing] = useState('')
  const [ocr, setOcr] = useState(false), [stop, setStop] = useState(false)
  const [dialog, open] = useState<'new' | 'chat' | 'models' | SavedSchemaDefinition>()
  const [send, setSend] = useState<Send>()
  const [evidence, setEvidence] = useState<{ jobId: string; mark: Mark }>()
  const schema = schemas.find(s => s.id === schemaId) ?? schemas.at(-1)
  const definition = schema?.definition as SavedSchemaDefinition | undefined
  const source = sources.find(s => s.id === sourceId)
  const latest = jobs.find(j => j.documentId === source?.documentId)
  const job = jobId ? jobs.find(j => j.id === jobId) : latest
  const shownId = job?.id
  const mark = view === 'results' && evidence?.jobId === shownId ? evidence?.mark : undefined
  const reveal = useCallback((mark?: Mark) => {
    setEvidence(shownId && mark ? { jobId: shownId, mark } : undefined)
  }, [shownId])
  function show(next: typeof panel) {
    setPanel(next === 'results' && latest ? 'chat' : next)
    select(sourceId, next === 'results' ? latest?.id : undefined)
  }
  const jobSchema = schemas.find(s => s.id === job?.inputs.schemaRevisionId)
  const pdfId = view === 'results' && job ? job.inputs.sourceRevisionId : source?.id
  const target = roles.extract
  function selectJob(j: JobSummary) {
    const current = sources.find(s => s.documentId === j.documentId)
    if (!current) return
    select(current.id, j.id)
    setSchema(j.inputs.schemaRevisionId)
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
      if (first && sourceId) select(first)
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
      select(source.id, id)
    } })
  }
  function resume(job: JobSummary) {
    setSend({ target: job.inputs.target, unknown: job.unknown, names: [job.inputs.sourceName],
      description: (jobSchema?.definition as SavedSchemaDefinition)?.recordDescription,
      perform: replace => call('resume', { id: job.id, confirmedUnknown: !!job.unknown, target: replace ? target : undefined }) })
  }
  const approve = (id: string) => jobs.some(j => j.inputs.schemaRevisionId === id &&
    j.inputs.mode === 'sample' && j.state === 'complete' && j.version > 0) ?
    <Button size="sm" onClick={() => work('Approving…', () => call('approveSchema', { id }))}>Approve template</Button> :
    <small>Try this draft on a PDF before approving it.</small>
  const unavailable = (id: string) => jobs.some(j => j.inputs.sourceRevisionId === id && !['complete','stopped'].includes(j.state))
  const blocked = !source || unavailable(source.id)
  function reprocess(id: string, useOcr: boolean) {
    work('Reading PDF…', async () => {
      await call('weights', { ocr: useOcr })
      const saved = await call<{ id: string }>('reprocess', { id, ocr: useOcr })
      setReprocessing('')
      if (sourceId) select(saved.id)
    })
  }
  const advice = <Advice projectId={projectId} scope={definition?.recordScope ?? 'document'} edit={open}/>
  const template = <>
        <div className="row"><h2>Schema</h2><button onClick={() => open('new')}>Nuovo schema</button></div>
        <div className="actions">
          {!sourceId && <button onClick={() => open('chat')}>Project chat</button>}
          {definition && <button onClick={() => open(definition)}>Modifica schema</button>}
        </div>
        {schema && definition ? <>
          <select aria-label="Schema" value={schema.id} onChange={e => setSchema(e.target.value)}>
            {schemas.map((s, i) => <option key={s.id} value={s.id}>v{i + 1} · {(s.definition as SavedSchemaDefinition).recordDescription}</option>)}
          </select>
          <div className="row"><h3>{definition.recordScope && strategyOf(definition.recordScope) === 'ARTICLE' ? 'Article' : 'Catalog'}</h3>
            <span className="badge">{schema.approved ? 'Approvato' : 'Bozza'}</span></div>
          <p>{definition.recordDescription}</p>
          <div>{definition.schemaNodes.map(n => <div key={n.id} className="row field-summary"><span>{n.name}</span><small>{fieldTypeWords(n)}</small></div>)}</div>
          {!schema.approved && approve(schema.id)}
        </> : <p>Definisci i campi da estrarre. Scegli Article per un singolo oggetto o Catalog per una raccolta di schede.</p>}
  </>
  function runs(entries: JobSummary[]) {
    return (
        <nav aria-label="Extractions" className="mt-3 divide-y divide-line">
          {entries.map((j, i) => <button key={j.id}
            className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-control px-2 py-3 text-left text-compact text-ink hover:bg-surface-muted"
            disabled={!!busy} onClick={() => selectJob(j)}>
            <span className="min-w-0 flex-1 truncate font-semibold" title={j.inputs.sourceName}>{j.inputs.sourceName}</span>
            <span className="text-ink-muted">{j.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} {entries.length - i} · {j.inputs.mode === 'sample' && 'Trial · '}<span className="capitalize">{jobStatus(j).toLowerCase()}</span></span>
          </button>)}
          {!entries.length && <p className="py-4 text-center text-compact text-ink-muted">No extractions yet.</p>}
        </nav>
    )
  }
  return <>
    {!sourceId ? <Project
      data={data} projectId={projectId} activeDocumentId={activeDocumentId} openDocument={select} onHome={onHome}
      onImport={() => importFiles()} onReprocess={setReprocessing}
      modelControls={
        <div className="mt-2 flex flex-wrap items-center justify-end gap-3 text-compact text-ink-muted">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" className="accent-accent" checked={ocr} onChange={e => setOcr(e.target.checked)}/>Local OCR
          </label>
          <Button size="sm" onClick={() => open('models')}>PDF models{preparation?.state === 'downloading' && ' · ' + Math.floor(100 * preparation.bytes / preparation.total) + '%'}</Button>
        </div>
      }
      templates={<div className="local-controls"><section className="stack setup">{template}</section></div>}
      runs={runs(jobs)}
    /> : <div className="flex h-full min-h-0 min-w-0 bg-canvas">
      {pdfId && <Pdf key={pdfId} id={pdfId} page={mark?.page} boxes={mark?.boxes}/>}
      {column && createPortal(
        <Inspector
          projectName={data.projects.find(p => p.id === projectId)!.name}
          view={view} onView={show} schema={schema} job={job}
          chat={<div className="flex h-full min-h-0 flex-col">{advice}</div>}
          template={<div className="local-controls h-full overflow-y-auto">
          <section className="stack setup">
            {template}
        <hr/>
        <h3>Modello di estrazione</h3>
        <button className="endpoint" onClick={connect}>{target ? <><strong>{target.model}</strong><small>{target.baseUrl}</small></> : 'Configura una connessione'}</button>
        {source && <Details info={source.info}/>}
        {source && !!source.info.incompletePages.length && <div className="stack warning">Pagine incomplete · {source.info.incompletePages.join(', ')}
          <button onClick={() => reprocess(source.id, true)}>Rileggi con OCR</button>
        </div>}
        {source && unavailable(source.id) && <p>Riprendi o ferma l’estrazione aperta per questo PDF.</p>}
        <div className="pair">
          <button disabled={!!busy || !schema || !target || blocked} onClick={() => admit('sample')}>Prova schema</button>
          <button className="primary" disabled={!!busy || !schema?.approved || !target || blocked} onClick={() => admit('single')}>Estrai</button>
        </div>
        {sources.length > 1 && schema?.approved && <button disabled={!!busy || !target || sources.some(s => unavailable(s.id))} onClick={() => admit('batch')}>Estrai tutti i PDF ({sources.length})</button>}
          </section>
          </div>}
          results={job ? <div className="flex h-full min-h-0 flex-col">
            <section aria-label="Extraction" className="max-h-[36%] shrink-0 overflow-y-auto border-b border-line px-3.5 py-2 text-compact text-ink-muted">
              <div className="flex items-center justify-between gap-2">
                <strong className="capitalize text-ink">{jobStatus(job).toLowerCase()}</strong>
                <span>{job.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v{job.version}</span>
              </div>
              <p className="truncate" title={job.inputs.target.baseUrl}>{job.inputs.target.model} · {job.inputs.target.baseUrl}</p>
              {job.error && <p className="text-danger">{explain(job.error)}</p>}
              <div className="mt-1 flex flex-wrap items-center gap-1 empty:hidden">
                {['running','queued'].includes(job.state) && job.intent === 'RUN' &&
                  <Button size="sm" onClick={() => work('Pausing…', () => call('control', { id: job.id, intent: 'PAUSE' }))}>Pause</Button>}
                {(['paused','failed','interrupted'].includes(job.state) || job.state === 'queued' && job.intent === 'PAUSE') &&
                  <Button size="sm" onClick={() => resume(job)}>Resume</Button>}
                {!['complete','stopped'].includes(job.state) && job.intent !== 'STOP' &&
                  <Button size="sm" variant="outline-danger" onClick={() => setStop(true)}>Stop</Button>}
                {jobSchema && !jobSchema.approved && job.state === 'complete' && approve(jobSchema.id)}
              </div>
            </section>
            <div className="flex min-h-0 flex-1 flex-col"><Review key={job.id} job={job} mark={reveal}/></div>
          </div> : <p className="p-4 text-secondary text-ink-muted">No results yet.</p>}
          history={runs(jobs.filter(j => j.documentId === source?.documentId))}
          actions={schema && schema.id !== latest?.inputs.schemaRevisionId && (
            <Button disabled={!!busy || !target || blocked} variant="positive" onClick={() => admit('sample')}>Try template</Button>
          )}
        />,
        column,
      )}
    </div>}
    {dialog && dialog !== 'models' && (
      <ModalDialog ariaLabel={dialog === 'chat' ? 'Project chat' : 'Template'} onDismiss={() => open(undefined)} dismissDisabled={!!busy}
        className="m-auto h-[min(90dvh,48rem)] w-full max-w-xl rounded-card border border-line bg-surface text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
        <div className="flex h-full flex-col">
          <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <h2 className="text-content font-semibold">{dialog === 'chat' ? 'Project chat' : dialog === 'new' ? 'Create template' : 'Edit template'}</h2>
            <Button size="sm" disabled={!!busy} onClick={() => open(undefined)}>{dialog === 'chat' ? 'Close' : 'Cancel'}</Button>
          </header>
          <div className="flex min-h-0 flex-1 flex-col">
            {dialog === 'chat' ? advice : <Editor projectId={projectId} initial={dialog === 'new' ? undefined : dialog}
              select={id => { setSchema(id); if (sourceId) show('schema'); open(undefined) }}/>}
          </div>
          {error && <p className="px-4 pb-2 text-compact text-danger" role="alert">{error}</p>}
        </div>
      </ModalDialog>
    )}
    <div className="local-controls">
    {dialog === 'models' && <Dialog title="Modelli PDF" close={() => open(undefined)}><Models/></Dialog>}
    {reprocessing && <Dialog title="Reprocess PDF" close={() => setReprocessing('')}>
      <p>Read the local copy of {sources.find(s => s.id === reprocessing)?.name} again. Previous extractions will keep their original sources.</p>
      <label className="check"><input type="checkbox" checked={ocr} onChange={e => setOcr(e.target.checked)}/>Local OCR</label>
      <div className="actions">
        <button onClick={() => setReprocessing('')}>Cancel</button>
        <button className="primary" onClick={() => reprocess(reprocessing, ocr)}>Reprocess</button>
      </div>
    </Dialog>}
    {send && <Consent send={send} close={() => setSend(undefined)}/>}
    {stop && job && <Dialog title="Fermare l’estrazione?" close={() => setStop(false)}>
      <p>Manterrai i risultati già salvati. Lo stop è definitivo.</p>
      <button className="danger" onClick={() => work('Arresto…', async () => {
        await call('control', { id: job.id, intent: 'STOP' }); setStop(false)
      })}>Conferma stop</button>
    </Dialog>}
    </div>
  </>
}

export default function App() {
  const [data, setData] = useState<WorkspaceState>()
  const [projectId, setProject] = useState('')
  const [documentId, setDocument] = useState('')
  const [jobId, setJob] = useState('')
  const [dialog, open] = useState<'connections' | 'archive'>()
  const [column, setColumn] = useState<HTMLDivElement | null>(null)
  const [archive, setArchive] = useState<Status>()
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [revision, update] = useState(0)
  const lock = useRef(false)
  const work: Work = async (label, operation) => {
    if (lock.current) return false
    lock.current = true
    setBusy(label); setError(''); setNotice('')
    try {
      setNotice(await operation() || '')
      return true
    } catch (reason) {
      setError(explain(reason))
      return false
    } finally {
      lock.current = false; setBusy(''); update(v => v + 1)
    }
  }
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout>
    let active = !!data?.active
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
        if (projectId && !next.projects.some(p => p.id === projectId)) { setProject(''); setDocument(''); setJob('') }
        setData(next)
        active = next.active
      } catch (reason) { if (alive) setError(explain(reason)) }
      if (alive && (busy || active)) timer = setTimeout(read, 1000)
    }
    void read()
    return () => { alive = false; clearTimeout(timer) }
  }, [projectId, revision, busy])
  const panel = archive && <Archive status={archive} active={!!data?.active} close={() => open(undefined)}
    refresh={() => { open(undefined); setArchive(undefined); setData(undefined); update(v => v + 1) }}/>
  if (archive?.recovery || archive?.restart) return <div className="local-controls grid h-dvh">{panel}</div>
  if (!data) return <main className="grid h-dvh place-content-center text-secondary"><p>{error || 'Opening archive…'}</p>{error && <button onClick={() => update(v => v + 1)}>Riprova</button>}</main>
  const project = data.projects.find(p => p.id === projectId)
  const select = (source = '', job = '') => {
    setDocument(source); setJob(job)
  }
  const choose = (id: string, documentId = '') => {
    setProject(id)
    select(documentId)
    open(undefined); setError(''); setNotice('')
  }
  const connect = () => { setError(''); setNotice(''); open('connections') }
  const settings = (
    <ProfileMenu label="Local archive" description="Desktop actions" displayName="Local archive">
      <Button onClick={connect}>Configure models</Button>
      <Button disabled={!!busy} onClick={() => open('archive')}>Backup &amp; updates</Button>
      <Button onClick={() => void call('exit').catch(e => setError(explain(e)))}>Quit FREE</Button>
    </ProfileMenu>
  )
  return <Session.Provider value={{ data, busy, error, notice, work, connect }}>
    <div className="contents" inert={!!busy}>
    <Shell panels={<div ref={setColumn} data-project-chat className="relative flex min-h-0 shrink-0" />}
      data={data} projectId={projectId} sourceId={documentId} onProject={choose} onConfigure={connect}
      session={!data.connections.length ? <div className="min-w-0 flex-1">
        {!data.projects.length && <button className="mb-3 cursor-pointer text-secondary font-semibold text-accent"
          onClick={connect} title="Use a signed-in Codex CLI session. No API key required.">Configure Codex</button>}
        {settings}
      </div> : settings}>
      {active => project && data.projectId === projectId ? <Board key={project.id} activeDocumentId={active} column={column}
        projectId={project.id} sourceId={documentId} jobId={jobId} select={select} onHome={() => choose('')}
      /> : <p role="status" className="p-6 text-secondary text-ink-muted">Opening project…</p>}
    </Shell>
    </div>
    {!dialog && (busy || error || notice) && <div className={`fixed bottom-4 left-1/2 z-40 max-w-lg -translate-x-1/2 rounded-card border border-line bg-surface px-4 py-2 text-sm shadow-lift ${error ? 'text-danger' : 'text-ink'}`} role={error ? 'alert' : 'status'}>
      {busy || error || notice}
      {!busy && <button aria-label="Dismiss" className="ml-3 cursor-pointer" onClick={() => {setError('');setNotice('')}}>×</button>}
    </div>}
    <div className="local-controls">
      {dialog === 'archive' && panel}
      {dialog === 'connections' && <Dialog title="Connessioni" close={() => open(undefined)}><Connections/></Dialog>}
    </div>
  </Session.Provider>
}
