import { useEffect, useRef } from 'react'
import type { ChatRecipients } from '../shared/modelConfig.contract'
import { PROJECT_CHAT_TEXT_LIMIT } from '../shared/projectChat.contract'
import ChatDrawer, { MessageComposer } from './ChatDrawer'
import { ChatLabel, ChatTranscript } from './SchemaChatParts'
import { ProposalReviewBar } from './SchemaProposalReview'
import type { SchemaChat } from './useSchemaChat'

export default function SchemaConversation({
  chat,
  recipients,
  maxMessageLength = PROJECT_CHAT_TEXT_LIMIT,
}: {
  chat: SchemaChat
  recipients?: ChatRecipients | null
  /** Maximum characters accepted by the conversation composer (defaults to PROJECT_CHAT_TEXT_LIMIT). */
  maxMessageLength?: number
}) {
  const chatRef = useRef<HTMLDivElement>(null)
  const { pending, canApply } = chat.proposalReview
  const drawerShown = chat.drawerOpen ?? chat.recovery.running.length > 0
  useEffect(() => {
    const element = chatRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [chat.messages.length, pending, drawerShown])
  const chatLoading = chat.loading
  const chatBlocked = !!pending || chatLoading
  const missingAssistant = recipients !== undefined && !recipients?.assistant
  const destinations = recipients !== undefined && (
    <div className="text-[11px] text-ink-muted [overflow-wrap:anywhere]">
      <div>Assistant · {recipients?.assistant ?? 'Choose an Assistant model in Settings.'}</div>
      <div>Template · {recipients?.template ?? 'Choose a Template model in Settings.'}</div>
    </div>
  )
  const composerTooLong = chat.input.trim().length > maxMessageLength
  const composerError = composerTooLong ? (
    <p role="alert" className="text-compact leading-snug text-danger [overflow-wrap:anywhere]">
      Messages can be at most {maxMessageLength.toLocaleString('en-US')} characters. Shorten your message or split it into smaller messages.
    </p>
  ) : undefined
  const send = () => {
    const trimmed = chat.input.trim()
    if (missingAssistant || !trimmed || trimmed.length > maxMessageLength) return
    void chat.send(chat.input)
  }
  const dot = drawerShown ? null : chat.recovery.running.length ? { title: 'An earlier request is still running' } : chat.messages.length || pending ? { title: 'Show conversation' } : null
  const applyProposal = chat.apply
  const discardProposal = chat.discard
  const CONVERSATION_EMPTY = "Describe a change to review it before applying."
  return (
        <ChatDrawer open={drawerShown} onCollapse={() => chat.setDrawerOpen(false)} onExpand={() => chat.setDrawerOpen(true)}
          title="Conversation" label={<><ChatLabel />{destinations}</>} dot={dot} bodyRef={chatRef}
          bar={pending || destinations ? (
            <>
              {pending && <ProposalReviewBar proposal={pending} canApply={canApply} onApply={applyProposal} onDiscard={discardProposal} />}
              {destinations && <div className="shrink-0 px-3.5">{destinations}</div>}
            </>
          ) : undefined}
          composerError={composerError}
          composer={
            <MessageComposer maxLines={6} placeholder="Describe a change to the template…" value={chat.input}
              disabled={chatBlocked} sendDisabled={missingAssistant || composerTooLong} onChange={chat.setInput} onSend={send}
              onStop={chatLoading ? chat.cancel : undefined} />
          }>
          <ChatTranscript chat={chat} empty={CONVERSATION_EMPTY} />
        </ChatDrawer>
  )
}
