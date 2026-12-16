import { useEffect, useRef, useState } from 'react'
import type { SavedSchemaDefinition } from 'extraction/schema'
import type { Turn } from '../src/advice.ts'
import { fieldTypeWords } from '../../studio/src/fieldTypeWords'
import { providers } from './Connections.tsx'
import { call } from './native.ts'
import { explain, useSession } from './session.ts'

type Props = { projectId: string; scope: Turn['scope']; edit: (definition: SavedSchemaDefinition) => void }
type Request = Pick<Turn, 'projectId' | 'role' | 'scope' | 'question' | 'target'>
const scopes = { document: 'Article · Un oggetto per documento', records: 'Catalog · Una scheda per voce' }
const plain = { whiteSpace: 'pre-wrap', color: 'var(--ink)' } as const

export default function Advice({ projectId, scope: initial, edit }: Props) {
  const { data, work, connect } = useSession()
  const [scope, setScope] = useState(initial)
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<Request>()
  const [history, setHistory] = useState<Turn[]>()
  const [error, setError] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    let current = true
    call<Turn[]>('conversation', { projectId }).then(turns => {
      if (current) setHistory(turns)
    }, reason => {
      if (current) { setError(explain(reason)); setHistory([]) }
    })
    return () => { current = false }
  }, [projectId])

  useEffect(() => {
    if (preview) heading.current?.focus()
    else if (log.current?.lastElementChild instanceof HTMLElement)
      log.current.scrollTop = log.current.lastElementChild.offsetTop
  }, [history, preview])

  function destination(role: Turn['role']) {
    const target = data.roles[role]
    if (target && target.credential !== 'forgotten' && !data.sessionMissing.includes(target.id)) return target
  }

  if (preview) {
    const { target, role } = preview
    const changed = JSON.stringify(destination(role)) !== JSON.stringify(target)
    return <section className="stack">
      <h3 ref={heading} tabIndex={-1}>{role === 'chat' ? 'Chat' : 'Suggerimento schema'} · {scopes[preview.scope]}</h3>
      <div className="connection">
        <strong>{providers[target.provider]} · {target.model}</strong>
        <small>{target.baseUrl}</small>
      </div>
      <p>FREE invierà solo questo messaggio e le istruzioni sullo schema. Non invierà PDF, dati del progetto o cronologia.</p>
      <p tabIndex={0} style={{ ...plain, maxHeight: '32dvh', overflow: 'auto' }}>{preview.question}</p>
      {changed && <p className="warning" role="alert">{explain('connection_changed')}</p>}
      <div className="actions">
        <button onClick={() => setPreview(undefined)}>Annulla</button>
        <button className="primary" disabled={changed} onClick={() => work('Invio in corso…', async () => {
          try {
            const turn = await call<Turn>('ask', preview)
            setHistory(previous => [...(previous ?? []), turn])
            setText('')
          } finally { setPreview(undefined) }
        })}>Conferma invio</button>
      </div>
    </section>
  }

  const question = text.trim()
  const tooLong = question.length > 12_000
  const chat = destination('chat'), schema = destination('schema')
  function stage(role: Turn['role']) {
    const target = destination(role)
    if (target) setPreview({ projectId, role, scope, question, target: { ...target } })
  }

  return <>
    {error && <p className="warning" role="alert">Cronologia non disponibile. {error}</p>}
    {!!history?.length && <div role="log" aria-label="Cronologia locale del progetto" ref={log} tabIndex={0}
        style={{ maxHeight: '32dvh', overflow: 'auto', position: 'relative', padding: 4 }}>
      {history.map(({ id, target, question, answer, scope, definition }) =>
        <article className="connection" key={id}>
          <small>Tu · {scopes[scope]}</small>
          <p style={plain}>{question}</p>
          <strong>{providers[target.provider]} · {target.model}</strong>
          <p style={plain}>{answer}</p>
          {definition && <>
            <strong>Proposta · {scopes[scope]}</strong>
            <p>{definition.recordDescription}</p>
            <ul>{definition.schemaNodes.map(field => <li key={field.id}>
              <strong>{field.name}</strong> · {fieldTypeWords(field)}
              {field.description && <p>{field.description}</p>}
            </li>)}</ul>
          </>}
          <div className="actions">
            <button onClick={() => {
              setText('Domanda precedente\n' + question + '\n\nRisposta\n' + answer + '\n\n' + text)
              composer.current?.focus()
            }}>Riprendi messaggio</button>
            {definition && <button className="primary" onClick={() => edit(definition)}>Apri bozza</button>}
          </div>
        </article>)}
    </div>}
    <section className="stack">
      <label>Tipo di schema<select aria-label="Tipo di schema" value={scope} onChange={event => setScope(event.target.value as Turn['scope'])}>
        {Object.entries(scopes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Messaggio<textarea aria-label="Messaggio" ref={composer} value={text} autoFocus autoComplete="off" spellCheck={false}
        style={{ minHeight: '6.5em' }} aria-invalid={tooLong} onChange={event => setText(event.target.value)}/></label>
      {tooLong ? <p role="alert" className="warning">Riduci il messaggio a 12.000 caratteri.</p> :
        <small>Prima di inviare potrai verificare il testo e la destinazione. Gli scambi restano nella cronologia locale del progetto.</small>}
      {(!chat || !schema) && <div className="actions">
        <span>Serve una connessione per {!chat && !schema ? 'chat e suggerimenti' : chat ? 'i suggerimenti' : 'la chat'}.</span>
        <button className="link" onClick={connect}>Configura connessioni</button>
      </div>}
      <div className="actions">
        <button disabled={!history || !question || tooLong || !chat} onClick={() => stage('chat')}>Invia alla chat</button>
        <button disabled={!history || !question || tooLong || !schema} className="primary" onClick={() => stage('schema')}>Suggerisci schema</button>
      </div>
    </section>
  </>
}
