import { useEffect, useRef } from 'react'
import { PROJECT_CHAT_TEXT_LIMIT } from '../shared/projectChat.contract'
import ChatDrawer, { MessageComposer } from './ChatDrawer'
import { ChatLabel, ChatTranscript } from './SchemaChatParts'
import { ProposalReviewBar } from './SchemaProposalReview'
import type { SchemaChat } from './useSchemaChat'

export default function SchemaConversation({
  chat,
  maxMessageLength = PROJECT_CHAT_TEXT_LIMIT,
}: {
  chat: SchemaChat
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
  const composerTooLong = chat.input.trim().length > maxMessageLength
  const composerError = composerTooLong ? (
    <p role="alert" className="text-compact leading-snug text-danger [overflow-wrap:anywhere]">
      Messages can be at most {maxMessageLength.toLocaleString('en-US')} characters. Shorten your message or split it into smaller messages.
    </p>
  ) : undefined
  const send = () => {
    const trimmed = chat.input.trim()
    if (!trimmed || trimmed.length > maxMessageLength) return
    void chat.send(chat.input)
  }
  const dot = drawerShown ? null : chat.recovery.running.length ? { title: 'An earlier request is still running' } : chat.messages.length || pending ? { title: 'Show conversation' } : null
  const applyProposal = chat.apply
  const discardProposal = chat.discard
  const CONVERSATION_EMPTY = "Describe a change to review it before applying."
  return (
        <ChatDrawer open={drawerShown} onCollapse={() => chat.setDrawerOpen(false)} onExpand={() => chat.setDrawerOpen(true)}
          title="Conversation" label={<ChatLabel />} dot={dot} bodyRef={chatRef}
          bar={pending ? <ProposalReviewBar proposal={pending} canApply={canApply} onApply={applyProposal} onDiscard={discardProposal} /> : undefined}
          composerError={composerError}
          composer={
            <MessageComposer maxLines={6} placeholder="Describe a change to the template…" value={chat.input}
              disabled={chatBlocked} sendDisabled={composerTooLong} onChange={chat.setInput} onSend={send}
              onStop={chatLoading ? chat.cancel : undefined} />
          }>
          <ChatTranscript chat={chat} empty={CONVERSATION_EMPTY} />
        </ChatDrawer>
  )
}
