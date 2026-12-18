import type { ReactNode } from 'react'
import type { ChatMsg, SchemaChat } from './useSchemaChat'
import { chatMessageClass } from './chatMessageClass'
import { InstructionItem } from './SchemaInstructions'

/** The label over the chat composer, before and after the first schema alike. */
export function ChatLabel({ optional = false }: { optional?: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-overline font-bold uppercase tracking-[0.12em] text-ink-muted">Chat</span>
      {optional && <span className="rounded bg-canvas px-1.5 py-0.5 text-overline font-semibold uppercase tracking-wide text-ink-faint">Optional</span>}
    </span>
  )
}

/** Requests a reload found still running, each with its Stop. */
export function RunningRequests({ recovery }: { recovery: SchemaChat['recovery'] }) {
  return recovery.running.map((operation) => (
    <div
      key={operation.workflowId}
      className="flex items-center justify-between gap-2 rounded-[11px_11px_11px_3px] border border-line bg-surface px-3 py-2 text-secondary text-ink-muted"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{`Still working on an earlier request: “${operation.instruction}”`}</span>
      <button
        type="button"
        className="min-h-6 shrink-0 cursor-pointer text-compact text-ink underline"
        aria-label={`Stop earlier request “${operation.instruction}”`}
        onClick={() => recovery.stop(operation.workflowId)}
      >
        Stop
      </button>
    </div>
  ))
}

type AnsweredStep = Extract<ChatMsg, { role: 'step' }>

/** Keep each run of answered steps beside the messages and document it belongs to. */
function transcriptItems(messages: readonly ChatMsg[]) {
  const items: (Exclude<ChatMsg, AnsweredStep> | { role: 'steps'; steps: AnsweredStep[] })[] = []
  for (const message of messages) {
    if (message.role !== 'step') {
      items.push(message)
      continue
    }
    const previous = items.at(-1)
    if (previous?.role === 'steps') previous.steps.push(message)
    else items.push({ role: 'steps', steps: [message] })
  }
  return items
}

function AnsweredSteps({ steps }: { steps: AnsweredStep[] }) {
  const entries = steps.map((step, index) => {
    // A choice named as its step ("Approve template · Approve template") is said once.
    const choice = step.choice === step.title ? '' : ` · ${step.choice}`
    return (
      <li key={index} className="flex items-baseline gap-2 text-secondary text-ink-muted">
        <span aria-hidden="true" className="text-green">✓</span>
        <span className="min-w-0 [overflow-wrap:anywhere]" title={`${step.title}${choice}`}><strong>{step.title}</strong>{choice}</span>
      </li>
    )
  })
  if (steps.length === 1) return <ul>{entries}</ul>
  return (
    <details className="group rounded-card bg-surface-muted">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-card px-4 py-3 text-content font-semibold [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="text-green">✓</span>
        {steps.length} steps completed
        <span aria-hidden="true" className="ml-auto transition-transform group-open:rotate-180">⌄</span>
      </summary>
      <ul className="space-y-2 px-4 pb-4">{entries}</ul>
    </details>
  )
}

export function ChatMessage({ role, children, verbatim = false }: {
  role: 'user' | 'assistant'; children: string; verbatim?: boolean
}) {
  return <div className={`${chatMessageClass(role)} [overflow-wrap:anywhere]${verbatim ? ' whitespace-pre-wrap' : ''}`}>{children}</div>
}

export function Messages({ empty, loading, children }: { empty?: string; loading?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      {empty && <p className="text-secondary leading-relaxed text-ink-faint">{empty}</p>}
      {children}
      {loading && (
        <div className="self-start rounded-[11px_11px_11px_3px] border border-line bg-surface px-3 py-2">
          <span className="flex gap-1">
            <span className="animate-pulse text-content text-ink-faint">•</span>
            <span className="animate-pulse text-content text-ink-faint" style={{ animationDelay: '0.15s' }}>•</span>
            <span className="animate-pulse text-content text-ink-faint" style={{ animationDelay: '0.3s' }}>•</span>
          </span>
        </div>
      )}
    </div>
  )
}

/** The conversation in the order it was said: messages, answered steps, document turns, and the instructions and
 *  questions kept for generation where they were said. `after` follows it, e.g. a reply still coming. */
export function ChatTranscript({ chat, empty, before, after, readOnly = false }: {
  chat: SchemaChat
  empty: string
  before?: ReactNode
  after?: ReactNode
  readOnly?: boolean
}) {
  const showEmpty = chat.messages.length === 0 && chat.recovery.running.length === 0 && !chat.loading && !before && !after
  return (
    <Messages empty={showEmpty ? empty : undefined} loading={chat.loading}>
      <RunningRequests recovery={chat.recovery} />
      {before}
      {transcriptItems(chat.messages).map((message, index) => message.role === 'instruction' ? (
        <InstructionItem key={message.id} instructions={chat.instructions} id={message.id} messageClass={chatMessageClass} readOnly={readOnly} />
      ) : message.role === 'document' ? (
        // A turn to another Source Document: what follows was said about it.
        <p key={index} className="flex min-w-0 items-center gap-2 self-stretch text-overline font-semibold uppercase tracking-[0.08em] text-ink-faint">
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
          <span className="min-w-0 truncate normal-case tracking-normal" title={message.name}>{message.name}</span>
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
        </p>
      ) : message.role === 'steps' ? (
        <AnsweredSteps key={index} steps={message.steps} />
      ) : (
        <ChatMessage key={index} role={message.role}>{message.text}</ChatMessage>
      ))}
      {after}
      {chat.unsaved && (
        <p role="status" className="text-compact text-ink-muted">Part of this conversation is not saved yet; it is saved with the next message.</p>
      )}
    </Messages>
  )
}
