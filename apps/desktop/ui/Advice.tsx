import { useEffect, useRef, useState } from 'react'
import type { SavedSchemaDefinition } from 'extraction/schema'
import type { Turn } from '../src/advice.ts'
import type { Target } from '../src/connections.ts'
import { RECORD_SCOPE_QUESTION, RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords'
import ChatDrawer, { MessageComposer } from '../../studio/src/ChatDrawer'
import { ChatStep, StepChoice } from '../../studio/src/ChatStep'
import { ChatMessage, Messages } from '../../studio/src/SchemaChatParts'
import { SchemaDefinitionBody } from '../../studio/src/SchemaView'
import RecordScopeSelect from '../../studio/src/RecordScopeSelect'
import { Button } from '../../studio/src/ui'
import { call } from './native.ts'
import { destination, providers, sameTarget, useSession } from './session.ts'

type Props = { projectId: string; scope?: Turn['scope'] | null; edit: (definition: SavedSchemaDefinition) => void }
export type AskRequest = Pick<Turn, 'projectId' | 'role' | 'scope' | 'question' | 'target'>

export function effectiveScope(choice: Turn['scope'] | undefined, initial: Turn['scope'] | null | undefined) {
  return choice ?? initial ?? null
}

export function stageAskRequest({
  projectId, role, scope, question, ready, target,
}: {
  projectId: string
  role: Turn['role']
  scope: Turn['scope'] | null
  question: string
  ready: boolean
  target: Target | undefined
}): AskRequest | undefined {
  if (!scope || !ready || !target) return undefined
  return { projectId, role, scope, question, target: { ...target } }
}

export function adviceTargetChanged(current: Target | undefined, target: Target) {
  return !sameTarget(current, target)
}

export default function Advice(props: Props) {
  return <ProjectChat key={props.projectId} {...props} />
}

function ProjectChat({ projectId, scope: initial, edit }: Props) {
  const { data, work, busy, connect } = useSession()
  const [choice, setScope] = useState<Turn['scope']>()
  const scope = effectiveScope(choice, initial)
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<AskRequest>()
  const [history, setHistory] = useState<Turn[]>()
  const [error, setError] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const quote = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let current = true
    call<Turn[]>('conversation', { projectId }).then(turns => {
      if (current) setHistory(turns)
    }, () => {
      if (current) { setError('Could not load this project’s local conversation.'); setHistory([]) }
    })
    return () => { current = false }
  }, [projectId])

  useEffect(() => {
    if (preview) quote.current?.focus({ preventScroll: true })
    else if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [history, preview])

  if (preview) {
    const { target, role } = preview
    const changed = adviceTargetChanged(destination(data, role), target)
    return (
      <ChatDrawer key="review" open fill title="Review before sending" composer={null} bar={
        <ChatStep title={role === 'chat' ? 'Chat' : 'Template suggestion'} busy={!!busy}
          detail={[
            ['Records', RECORD_SCOPE_WORDS[preview.scope].perDocument],
            ['Provider', providers[target.provider]],
            ['Model', target.model],
            ['Destination', target.baseUrl],
          ]}
          error={changed ? 'The connection has changed. Cancel and check the new destination.' : undefined}
          question="FREE will send this message and template instructions. No PDF, project data or chat history is added.">
          <div className="flex flex-wrap gap-2">
            <StepChoice inline label="Cancel" tone="secondary" disabled={!!busy} onClick={() => setPreview(undefined)} />
            <StepChoice inline label="Confirm send" tone="positive" disabled={changed || !!busy}
              onClick={() => work('Sending message…', async () => {
                try {
                  const turn = await call<Turn>('ask', preview)
                  setHistory(previous => [...(previous ?? []), turn])
                  setText('')
                } finally { setPreview(undefined) }
              })} />
          </div>
        </ChatStep>
      }>
        <div ref={quote} tabIndex={0} className="flex flex-col gap-2">
          <p className="self-end text-overline text-ink-muted">Message to send</p>
          <ChatMessage role="user" verbatim>{preview.question}</ChatMessage>
        </div>
      </ChatDrawer>
    )
  }

  const question = text.trim()
  const tooLong = question.length > 12_000
  const lengthError = tooLong ? 'Shorten the message to 12,000 characters.' : undefined
  const chat = destination(data, 'chat'), schema = destination(data, 'schema')
  const ready = !!history && !!question && !tooLong && !busy
  function chooseScope(next: Turn['scope']) {
    setScope(next)
    composer.current?.focus()
  }
  function stage(role: Turn['role']) {
    const next = stageAskRequest({ projectId, role, scope, question, ready, target: destination(data, role) })
    if (next) setPreview(next)
  }

  const connections = (!chat || !schema) && (
    <div className="flex flex-wrap items-center justify-between gap-1 text-compact text-ink-muted">
      <span>Choose a connection for {!chat && !schema ? 'both roles' : chat ? 'template suggestions' : 'chat'}.</span>
      <Button onClick={connect} disabled={!!busy}>Configure connections</Button>
    </div>
  )

  return (
    <ChatDrawer open fill title="Conversation" bodyRef={log}
      bar={scope === null ? (
        <ChatStep title="One record or many?" question={RECORD_SCOPE_QUESTION} error={lengthError}>
          <StepChoice label={RECORD_SCOPE_WORDS.records.long} hint={RECORD_SCOPE_WORDS.records.hint}
            tone="secondary" disabled={!!busy} onClick={() => chooseScope('records')} />
          <StepChoice label={RECORD_SCOPE_WORDS.document.long} hint={RECORD_SCOPE_WORDS.document.hint}
            tone="secondary" disabled={!!busy} onClick={() => chooseScope('document')} />
          {connections}
        </ChatStep>
      ) : (
        <ChatStep title="Design a template" error={lengthError}>
          <RecordScopeSelect value={scope} onChange={setScope} disabled={!!busy} />
          {connections}
          <StepChoice inline label="Suggest template" tone="secondary" disabled={!ready || !schema} onClick={() => stage('schema')} />
        </ChatStep>
      )}
      composer={
        <MessageComposer ref={composer} aria-label="Message" placeholder="Ask a question or describe what to extract…"
          autoFocus autoComplete="off" spellCheck={false} aria-invalid={tooLong} maxLines={6} disabled={!!busy}
          value={text} onChange={setText} sendLabel="Ask" onSend={scope && ready && chat ? () => stage('chat') : undefined} />
      }>
      <div role="log" aria-label="Local project conversation">
        <Messages loading={!history} empty={history?.length === 0 && !error
          ? 'Ask about a template or describe the fields you need. You can review each message before sending. This conversation is saved locally.'
          : undefined}>
          {error && <p role="alert" className="text-compact text-danger">{error}</p>}
          {history?.map(({ id, target, question, answer, scope, definition }) => (
            <article key={id} className="flex flex-col gap-1 [overflow-wrap:anywhere]">
              <p className="self-end text-overline text-ink-muted">You · {RECORD_SCOPE_WORDS[scope].long}</p>
              <ChatMessage role="user" verbatim>{question}</ChatMessage>
              <p className="text-overline text-ink-muted">{providers[target.provider]} · {target.model}</p>
              <ChatMessage role="assistant" verbatim>{answer}</ChatMessage>
              {definition && (
                <div className="rounded-card border border-line bg-surface text-secondary text-ink">
                  <SchemaDefinitionBody definition={definition} recordScope={scope} view="fields" />
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button disabled={!!busy} onClick={() => {
                  setText('Previous question\n' + question + '\n\nAnswer\n' + answer + '\n\n' + text)
                  composer.current?.focus()
                }}>Reuse message</Button>
                {definition && <Button variant="positive" disabled={!!busy} onClick={() => edit(definition)}>Open draft</Button>}
              </div>
            </article>
          ))}
        </Messages>
      </div>
    </ChatDrawer>
  )
}
