import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Inspector from './Inspector.tsx'
import type { SavedSchemaDefinition } from 'extraction/schema'
import Advice from './Advice.tsx'
import Models, { ocrEngineOptions } from './Models.tsx'
import SetupWizard from './SetupWizard.tsx'
import Editor from './Editor.tsx'
import Template from './Template.tsx'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { OcrModel } from '../src/models.ts'
import { parseHardwareReport, type HardwareReport } from '../src/hardware.ts'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { Target } from '../src/connections.ts'
import { call, onDrop, type Ticket } from './native.ts'
import Connections from './Connections.tsx'
import Archive, { type Status } from './Archive.tsx'
import Pdf from './Pdf.tsx'
import Review, { type Mark } from './Review.tsx'
import { Session, useSession, destination, hasOpenJob, jobControls, jobStatus, providers, explain, sameTarget, type Work } from './session.ts'
import { RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords'
import ProfileMenu from '../../studio/src/ui/ProfileMenu'
import { ChatStep } from '../../studio/src/ChatStep'
import { createSelectionChannel } from '../../studio/src/selectionChannel'
import { Button, ModalDialog, Panel, Toast } from '../../studio/src/ui'
import { PlayGlyph, RerunExtractionGlyph } from '../../studio/src/ui/icons'
import Shell from './Shell.tsx'
import Project from './Project.tsx'

type DialogProps = {
  title: string
  close: () => void
  children: ReactNode
  confirm?: { label: string; run: () => void; disabled?: boolean; danger?: boolean }
}

function Dialog({ title, close, children, confirm }: DialogProps) {
  const { busy, error, notice } = useSession()
  const contents = <fieldset disabled={!!busy} className="min-w-0 space-y-4 text-secondary [overflow-wrap:anywhere]">
    {children}
    {confirm && <div className="flex flex-wrap justify-end gap-2">
      <Button onClick={close}>Cancel</Button>
      <Button type="submit" variant={confirm.danger ? 'danger' : 'positive'} disabled={confirm.disabled}>{confirm.label}</Button>
    </div>}
  </fieldset>
  return <ModalDialog ariaLabel={title} onDismiss={close} dismissDisabled={!!busy}
    className="m-auto w-[min(94vw,36rem)] overflow-hidden rounded-card border border-line bg-surface text-ink shadow-lift backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
    <Panel className="max-h-[90dvh]"
      header={<>
        <h2 className="text-content font-semibold">{title}</h2>
        {!confirm && <Button disabled={!!busy} onClick={close}>Close</Button>}
      </>}
      footer={(busy || error || notice) && <p className={`text-secondary ${error ? 'text-danger' : 'text-ink-muted'}`}
        role={error ? 'alert' : 'status'}>{busy || error || notice}</p>}>
      {confirm ? <form onSubmit={event => {
        event.preventDefault()
        if (!busy && !confirm.disabled && event.currentTarget.checkValidity()) confirm.run()
      }}>{contents}</form> : contents}
    </Panel>
  </ModalDialog>
}

export type Send = {
  target: Target; names: string[]; description: string
  /** The template revision sent, as numbered in the template's own list, and its records per document. */
  revision?: number; scope?: SavedSchemaDefinition['recordScope']
} & (
  | { kind: 'admit'; perform: (target: Target) => Promise<void> }
  | { kind: 'resume'; id: string; unknown: number }
)

type BoardDialog = Send
  | { kind: 'stop' | 'reprocess'; id: string }
  | { kind: 'chat' }
  | { kind: 'models' }
  | { kind: 'template'; initial?: SavedSchemaDefinition }

export { sameTarget } from './session.ts'

export function workflowActionsState({
  schema, sourceId, jobs,
}: {
  schema?: WorkspaceState['schemas'][number]
  sourceId: string
  jobs: readonly JobSummary[]
}) {
  const hasTrial = (id: string, sourceRevisionId?: string) => jobs.some(j => j.inputs.schemaRevisionId === id &&
    (sourceRevisionId === undefined || j.inputs.sourceRevisionId === sourceRevisionId) &&
    j.inputs.mode === 'sample' && j.state === 'complete' && j.version > 0)
  const open = hasOpenJob(jobs, sourceId)
  const canRun = !!schema?.approved && !open
  // Ignore trial samples after approval so primary Run extraction is offered before the compact Re-run icon.
  const rerun = canRun && jobs.some(j => j.inputs.sourceRevisionId === sourceId &&
    j.inputs.schemaRevisionId === schema?.id && j.inputs.mode !== 'sample' && j.state === 'complete')
  return {
    hasTrial,
    showCreate: !schema,
    showTry: !!schema && !schema.approved && !open && !hasTrial(schema.id, sourceId),
    showRun: canRun && !rerun,
    showRerun: rerun,
  }
}

export function batchJobForSource(sourceIds: readonly string[], jobIds: readonly string[], activeSourceId: string) {
  const index = sourceIds.indexOf(activeSourceId)
  return index >= 0 ? jobIds[index] : undefined
}

export function consentState(
  send: Send,
  current: Target | undefined,
  replacement: Target | undefined,
  confirmedUnknown: boolean,
) {
  const target = replacement ?? send.target
  const changed = (send.kind === 'admit' || !!replacement) && !sameTarget(current, target)
  const unknown = send.kind === 'resume' ? send.unknown : 0
  // Keep the switch toggle visible while checked so the user can uncheck to revert to the job's original target.
  const canSwitch = send.kind === 'resume' && (!!replacement || (!!current && !sameTarget(current, send.target)))
  const canConfirm = !changed && (unknown === 0 || confirmedUnknown)
  return { target, changed, unknown, canSwitch, canConfirm, resumeTarget: replacement }
}

export function shouldAutoOpenWizard(
  data: WorkspaceState | undefined,
  archive: Status | undefined,
  wizardDismissed: boolean,
): boolean {
  return !!data?.preferences.wizardNeeded && !archive?.recovery && !archive?.restart && !wizardDismissed
}

export function syncOcrPreference(
  currentOcr: OcrModel,
  prevPrefOcr: OcrModel,
  nextPrefOcr: OcrModel,
): { ocrModel: OcrModel; prefOcr: OcrModel } {
  if (nextPrefOcr !== prevPrefOcr) return { ocrModel: nextPrefOcr, prefOcr: nextPrefOcr }
  return { ocrModel: currentOcr, prefOcr: prevPrefOcr }
}

export function bindDrop(
  subscribe: (receive: (files: Ticket[]) => void) => Promise<void>,
  onFiles: (files: Ticket[]) => void,
  hasOpenDialog: () => boolean,
) {
  let active = true
  void subscribe(files => {
    if (active && !hasOpenDialog()) onFiles(files)
  }).catch(() => {})
  return () => { active = false }
}

function Consent({ send, close }: { send: Send; close: () => void }) {
  const { data, work } = useSession()
  const [replacement, setReplacement] = useState<Target>()
  const [confirmedUnknown, setConfirmedUnknown] = useState(false)
  const current = destination(data, 'extract')
  const { target, changed, unknown, canSwitch, canConfirm, resumeTarget } = consentState(send, current, replacement, confirmedUnknown)
  // Two revisions can share a description: the number and the records per document tell them apart.
  const template = [send.revision && `Revision ${send.revision}`, send.scope && RECORD_SCOPE_WORDS[send.scope].perDocument]
    .filter(Boolean).join(' · ')
  return <Dialog title="Confirm extraction" close={close} confirm={{
    label: 'Confirm send', disabled: !canConfirm,
    run: () => work(send.kind === 'admit' ? 'Starting extraction…' : 'Resuming extraction…', async () => {
      if (send.kind === 'admit') await send.perform(target)
      else await call('resume', { id: send.id, confirmedUnknown: !!unknown, target: resumeTarget })
      close()
    }),
  }}>
    {canSwitch &&
      <label className="flex cursor-pointer items-center gap-2">
        <input type="checkbox" className="accent-accent" checked={!!replacement}
          onChange={event => setReplacement(event.target.checked && current ? { ...current } : undefined)}/>
        Switch to the current connection and restart extraction
      </label>}
    <ChatStep title="Extraction model"
      detail={[...template ? [['Template', template] as const] : [],
        ['Provider', providers[target.provider]], ['Model', target.model], ['Destination', target.baseUrl]]}
      error={changed ? explain('connection_changed') : undefined}>
      <strong>{send.description}</strong>
      <ul className="list-disc pl-5">{send.names.map((name, i) => <li key={i}>{name}</li>)}</ul>
    </ChatStep>
    <p className="text-ink-muted">For each PDF, FREE first tests the connection with “Title: Atlante” and a JSON schema containing a random code.
      If the test succeeds, FREE sends the template and extracted text, including passages to verify. Your PDFs stay on this device.</p>
    {unknown > 0 && <label className="flex cursor-pointer items-center gap-2 text-danger">
      <input type="checkbox" className="accent-accent" required checked={confirmedUnknown}
        onChange={event => setConfirmedUnknown(event.target.checked)}/>
      I accept the risk of a double charge for {unknown} {unknown === 1 ? 'request' : 'requests'} with an unknown outcome.
    </label>}
  </Dialog>
}

function Board({ projectId, sourceId, activeDocumentId, jobId, select, onHome, onOpenWizard, column }: {
  column: HTMLElement | null
  projectId: string
  activeDocumentId: string | null
  sourceId: string
  jobId: string
  select: (source: string, job?: string) => void
  onHome: () => void
  onOpenWizard?: () => void
}) {
  const { data, busy, error, work } = useSession()
  const { jobs, schemas, sources, preparation } = data
  const [panel, setPanel] = useState<'chat' | 'schema' | 'results' | 'history'>('chat')
  const view = jobId ? 'results' : panel
  const [railOpen, setRailOpen] = useState(true)
  const [selection] = useState(createSelectionChannel)
  const [schemaId, setSchema] = useState('')
  const [ocr, setOcr] = useState(false)
  const [ocrModel, setOcrModel] = useState<OcrModel>(data.preferences.ocrModel)
  const prevPrefOcr = useRef<OcrModel>(data.preferences.ocrModel)
  useEffect(() => {
    const synced = syncOcrPreference(ocrModel, prevPrefOcr.current, data.preferences.ocrModel)
    prevPrefOcr.current = synced.prefOcr
    if (synced.ocrModel !== ocrModel) setOcrModel(synced.ocrModel)
  }, [data.preferences.ocrModel, ocrModel])
  const [dialog, open] = useState<BoardDialog>()
  const [evidence, setEvidence] = useState<{ jobId: string; mark: Mark }>()
  const close = () => open(undefined)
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
  const target = destination(data, 'extract')
  function selectJob(j: JobSummary) {
    const current = sources.find(s => s.documentId === j.documentId)
    if (!current) return
    select(current.id, j.id)
    setSchema(j.inputs.schemaRevisionId)
  }
  function importFiles(files?: Ticket[]) {
    work('Importing PDFs…', async () => {
      const picked = files ?? await call<Ticket[]>('choosePDF')
      if (!picked.length) return
      await call('weights', { ocr, ocrModel })
      const failures = []
      let first = ''
      for (const { ticket, name } of picked) {
        try {
          const saved = await call<{ id: string }>('importPDF', { projectId, ticket, ocr, ocrModel })
          first ||= saved.id
        } catch (reason) { failures.push(name + ' · ' + explain(reason)) }
      }
      if (first && sourceId) select(first)
      if (failures.length) return failures.join(' · ')
      return picked.length === 1 ? 'PDF imported.' : picked.length + ' PDFs imported.'
    })
  }
  const receive = useEffectEvent((files: Ticket[]) => importFiles(files))
  useEffect(() => bindDrop(onDrop, receive, () => !!document.querySelector('dialog[open]')), [])
  function admit(mode: 'sample' | 'batch' | 'single') {
    if (!source || !schema || !definition?.recordScope || !target) return
    const list = mode === 'batch' ? sources : [source]
    const request = crypto.randomUUID()
    const sourceIds = list.map(s => s.id)
    open({
      kind: 'admit', target: { ...target }, names: list.map(s => s.name), description: definition.recordDescription,
      revision: schemas.indexOf(schema) + 1, scope: definition.recordScope,
      perform: async target => {
        const ids = await call<string[]>('admit', { request, mode, projectId, schemaId: schema.id, sourceIds, target })
        select(source.id, batchJobForSource(sourceIds, ids, source.id))
      },
    })
  }
  function resume(job: JobSummary) {
    const sent = jobSchema?.definition as SavedSchemaDefinition | undefined
    open({
      kind: 'resume', id: job.id, target: { ...job.inputs.target }, unknown: job.unknown, names: [job.inputs.sourceName],
      description: sent?.recordDescription ?? '',
      revision: jobSchema && schemas.indexOf(jobSchema) + 1, scope: sent?.recordScope,
    })
  }
  const workflow = workflowActionsState({ schema, sourceId, jobs })
  const approve = (id: string) => workflow.hasTrial(id) ?
    <Button size="sm" onClick={() => work('Approving…', () => call('approveSchema', { id }))}>Approve template</Button> :
    <small>Try this draft on a PDF before approving it.</small>
  const unavailable = (id: string) => hasOpenJob(jobs, id)
  const controls = job ? jobControls(job) : undefined
  const blocked = !source || !definition?.recordScope || unavailable(source.id)
  const admitDisabled = !!busy || !target || blocked
  function reprocess(id: string, useOcr: boolean, selectedOcr: OcrModel = ocrModel) {
    work('Reading PDF…', async () => {
      await call('weights', { ocr: useOcr, ocrModel: selectedOcr })
      const saved = await call<{ id: string }>('reprocess', { id, ocr: useOcr, ocrModel: selectedOcr })
      close()
      if (sourceId) select(saved.id)
    })
  }
  const edit = (initial?: SavedSchemaDefinition) => open({ kind: 'template', initial })
  const advice = <Advice projectId={projectId} scope={definition?.recordScope ?? null} edit={edit}/>
  const template = <Template schema={schema} source={source} select={setSchema} create={() => edit()}
    edit={edit} chat={() => sourceId ? show('chat') : open({ kind: 'chat' })} approve={approve}
    admit={admit} reprocess={reprocess} unavailable={unavailable}/>
  const ocrOptions = ocrEngineOptions(data.modelInventory)
  const localOcr = (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex cursor-pointer items-center gap-1.5">
        <input type="checkbox" className="accent-accent" checked={ocr} onChange={e => setOcr(e.target.checked)}/>Local OCR
      </label>
      {ocr && (
        <select
          aria-label="OCR model"
          className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
          value={ocrModel}
          onChange={event => setOcrModel(event.target.value as OcrModel)}
        >
          {ocrOptions.map(opt => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
        </select>
      )}
    </div>
  )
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
      onExtract={id => { setSchema(''); setPanel('schema'); setRailOpen(true); select(id) }}
      onImport={() => importFiles()} onReprocess={id => open({ kind: 'reprocess', id })}
      modelControls={
        <div className="mt-2 flex flex-wrap items-center justify-end gap-3 text-compact text-ink-muted">
          {localOcr}
          <Button size="sm" onClick={() => open({ kind: 'models' })}>PDF models{preparation?.state === 'downloading' && ' · ' + Math.floor(100 * preparation.bytes / preparation.total) + '%'}</Button>
        </div>
      }
      templates={template}
      runs={runs(jobs)}
    /> : <div className="flex h-full min-h-0 min-w-0 bg-canvas">
      {pdfId && <Pdf key={pdfId} id={pdfId} mark={mark} selection={selection} railOpen={railOpen}/>}
      {column && createPortal(
        <Inspector
          open={railOpen} onToggle={() => setRailOpen(current => !current)}
          projectName={data.projects.find(p => p.id === projectId)!.name}
          view={view} onView={show} schema={schema} job={job}
          chat={<div className="flex h-full min-h-0 flex-col">{advice}</div>}
          template={template}
          results={job && controls ? <div className="flex h-full min-h-0 flex-col">
            <section aria-label="Extraction" className="max-h-[36%] shrink-0 overflow-y-auto border-b border-line px-3.5 py-2 text-compact text-ink-muted">
              <div className="flex items-center justify-between gap-2">
                <strong className="capitalize text-ink">{controls.status.toLowerCase()}</strong>
                <span>{job.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v{job.version}</span>
              </div>
              <p className="truncate" title={job.inputs.target.baseUrl}>{job.inputs.target.model} · {job.inputs.target.baseUrl}</p>
              {job.error && <p className="text-danger">{explain(job.error)}</p>}
              <div className="mt-1 flex flex-wrap items-center gap-1 empty:hidden">
                {controls.canPause &&
                  <Button size="sm" onClick={() => work('Pausing…', () => call('control', { id: job.id, intent: 'PAUSE' }))}>Pause</Button>}
                {controls.canResume &&
                  <Button size="sm" onClick={() => resume(job)}>Resume</Button>}
                {controls.canStop &&
                  <Button size="sm" variant="outline-danger" onClick={() => open({ kind: 'stop', id: job.id })}>Stop</Button>}
                {jobSchema && !jobSchema.approved && job.state === 'complete' && approve(jobSchema.id)}
              </div>
            </section>
            <div className="flex min-h-0 flex-1 flex-col"><Review key={job.id} job={job} mark={reveal} selection={selection}/></div>
          </div> : <p className="p-4 text-secondary text-ink-muted">No results yet.</p>}
          history={runs(jobs.filter(j => j.documentId === source?.documentId))}
          actions={<>
            {workflow.showCreate && <Button variant="positive" disabled={!!busy} onClick={() => edit()}>Create template</Button>}
            {workflow.showTry &&
              <Button variant="positive" disabled={admitDisabled} onClick={() => admit('sample')}>Try template</Button>}
            {workflow.showRun &&
              <Button variant="positive" disabled={admitDisabled} onClick={() => admit('single')}><PlayGlyph />Run extraction</Button>}
          </>}
          repeat={workflow.showRerun && (
            <Button className="size-9 !p-0 [&>svg]:size-5" aria-label="Re-run extraction" title="Re-run extraction"
              disabled={admitDisabled} onClick={() => admit('single')}><RerunExtractionGlyph /></Button>
          )}
        />,
        column,
      )}
    </div>}
    {(dialog?.kind === 'chat' || dialog?.kind === 'template') && (
      <ModalDialog ariaLabel={dialog.kind === 'chat' ? 'Project chat' : 'Template'} onDismiss={close} dismissDisabled={!!busy}
        className="m-auto h-[min(90dvh,48rem)] w-full max-w-xl rounded-card border border-line bg-surface text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
        <Panel bodyClassName="flex min-h-0 flex-1 flex-col"
          header={<>
            <h2 className="text-content font-semibold">{dialog.kind === 'chat' ? 'Project chat' : dialog.initial ? 'Edit template' : 'Create template'}</h2>
            <Button disabled={!!busy} onClick={close}>{dialog.kind === 'chat' ? 'Close' : 'Cancel'}</Button>
          </>}
          footer={error && <p className="text-compact text-danger" role="alert">{error}</p>}>
          {dialog.kind === 'chat' ? advice : <Editor projectId={projectId} initial={dialog.initial}
            select={id => { setSchema(id); if (sourceId) show('schema'); close() }}/>}
        </Panel>
      </ModalDialog>
    )}
    {dialog?.kind === 'models' && <Dialog title="PDF models" close={close}><Models onOpenWizard={onOpenWizard ? () => { close(); onOpenWizard() } : undefined}/></Dialog>}
    {dialog?.kind === 'reprocess' && <Dialog title="Reprocess PDF" close={close}
      confirm={{ label: 'Reprocess', run: () => reprocess(dialog.id, ocr) }}>
      <p>Read the local copy of {sources.find(s => s.id === dialog.id)?.name} again. Previous extractions will keep their original sources.</p>
      {localOcr}
    </Dialog>}
    {(dialog?.kind === 'admit' || dialog?.kind === 'resume') &&
      <Consent key={dialog.kind === 'resume' ? dialog.id : dialog.kind} send={dialog} close={close}/>}
    {dialog?.kind === 'stop' && <Dialog title="Stop extraction?" close={close} confirm={{
      label: 'Confirm stop', danger: true,
      run: () => work('Stopping extraction…', async () => {
        await call('control', { id: dialog.id, intent: 'STOP' })
        close()
      }),
    }}>
      <p>Stopping is permanent. You cannot resume this extraction. Saved results and corrections will be kept.</p>
    </Dialog>}
  </>
}

export default function App() {
  const [data, setData] = useState<WorkspaceState>()
  const [projectId, setProject] = useState('')
  const [documentId, setDocument] = useState('')
  const [jobId, setJob] = useState('')
  const [dialog, open] = useState<'connections' | 'archive'>()
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardDismissed, setWizardDismissed] = useState(false)
  const [column, setColumn] = useState<HTMLDivElement | null>(null)
  const [archive, setArchive] = useState<Status>()
  const [hardware, setHardware] = useState<HardwareReport | null>(null)
  const [hardwareLoading, setHardwareLoading] = useState(false)
  const hardwareFetched = useRef(false)
  const hardwareMounted = useRef(true)
  const hardwareSeq = useRef(0)
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [revision, update] = useState(0)
  const lock = useRef(false)
  useEffect(() => {
    hardwareMounted.current = true
    return () => { hardwareMounted.current = false }
  }, [])
  const loadHardware = useCallback(async (refresh: boolean) => {
    const seq = ++hardwareSeq.current
    setHardwareLoading(true)
    try {
      const raw = await call<unknown>('hardware', refresh ? { refresh: true } : {})
      if (!hardwareMounted.current || hardwareSeq.current !== seq) return
      const parsed = parseHardwareReport(raw)
      if (parsed) {
        setHardware(prev => (!prev || parsed.generation >= prev.generation ? parsed : prev))
      }
    } catch {
      // Hardware probing is advisory only; keep neutral state on failure.
    } finally {
      if (hardwareMounted.current && hardwareSeq.current === seq) setHardwareLoading(false)
    }
  }, [])
  const refreshHardware = useCallback(async () => {
    await loadHardware(true)
  }, [loadHardware])
  useEffect(() => {
    if (!data || hardwareFetched.current) return
    hardwareFetched.current = true
    void loadHardware(false)
  }, [data, loadHardware])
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
    // Read once: the polling below repeats `read`, and the archive status changes only through `refresh`.
    let known = !!archive
    async function read() {
      try {
        if (!known) {
          const status = await call<Status>('archive')
          if (!alive) return
          known = true
          setArchive(status)
          if (status.recovery || status.restart) return
        }
        const next = await call<WorkspaceState>('state', projectId ? { projectId } : {})
        if (!alive) return
        if (projectId && !next.projects.some(p => p.id === projectId)) { setProject(''); setDocument(''); setJob('') }
        setData(next)
        active = next.active || !!next.codexRuntime?.inUse
      } catch (reason) { if (alive) setError(explain(reason)) }
      if (alive && (busy || active)) timer = setTimeout(read, 1000)
    }
    void read()
    return () => { alive = false; clearTimeout(timer) }
  }, [projectId, revision, busy])
  const panel = archive && <Archive status={archive} active={!!data?.active} close={() => open(undefined)}
    refresh={() => { open(undefined); setArchive(undefined); setData(undefined); update(v => v + 1) }}/>
  if (archive?.recovery || archive?.restart) return panel
  if (!data) return <main className="grid h-dvh place-content-center gap-2 text-secondary"><p>{error || 'Opening archive…'}</p>{error && <Button onClick={() => update(v => v + 1)}>Retry</Button>}</main>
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
  const openWizard = () => { setError(''); setNotice(''); setWizardOpen(true) }
  const showWizard = wizardOpen || shouldAutoOpenWizard(data, archive, wizardDismissed)
  const settings = (
    <ProfileMenu label="Local archive" description="Desktop actions" displayName="Local archive">
      <Button onClick={connect}>Configure models</Button>
      <Button disabled={!!busy} onClick={openWizard}>Setup wizard</Button>
      <Button disabled={!!busy} onClick={() => open('archive')}>Backup &amp; updates</Button>
      <Button onClick={() => void call('exit').catch(e => setError(explain(e)))}>Quit FREE</Button>
    </ProfileMenu>
  )
  const applyCodexRuntime = useCallback((snapshot: CodexRuntimeSnapshot) => {
    setData(prev => {
      if (!prev) return prev
      const busyNow = snapshot.state === 'downloading' || snapshot.state === 'verifying' || !!snapshot.operation
      return { ...prev, codexRuntime: snapshot, active: prev.active || busyNow }
    })
  }, [])
  return <Session.Provider value={{ data, busy, error, notice, work, connect, applyCodexRuntime, hardware, hardwareLoading, refreshHardware }}>
    <div className="contents" inert={!!busy}>
    <Shell panels={<div ref={setColumn} data-project-chat className="relative flex min-h-0 shrink-0" />}
      data={data} projectId={projectId} sourceId={documentId} onProject={choose} onConfigure={connect}
      session={!data.connections.length ? <div className="min-w-0 flex-1">
        {!data.projects.length && <button className="mb-3 cursor-pointer text-secondary font-semibold text-accent"
          onClick={connect} title="Sign in with Codex or configure an API key connection.">Configure Codex</button>}
        {settings}
      </div> : settings}>
      {active => project && data.projectId === projectId ? <Board key={project.id} activeDocumentId={active} column={column}
        projectId={project.id} sourceId={documentId} jobId={jobId} select={select} onHome={() => choose('')}
        onOpenWizard={openWizard}
      /> : <p role="status" className="p-6 text-secondary text-ink-muted">Opening project…</p>}
    </Shell>
    </div>
    {!dialog && !showWizard && (busy || error || notice) && <div className="fixed bottom-4 left-1/2 z-40 max-w-lg -translate-x-1/2">
      <Toast message={busy || (error ? <span role="alert" className="text-danger">{error}</span> : notice)}
        action={busy ? undefined : { label: 'Dismiss', onAction: () => { setError(''); setNotice('') } }}/>
    </div>}
    {dialog === 'archive' && panel}
    {dialog === 'connections' && <Dialog title="Configure models" close={() => open(undefined)}><Connections/></Dialog>}
    {showWizard && <SetupWizard onClose={() => { setWizardOpen(false); setWizardDismissed(true) }}/>}
  </Session.Provider>
}
