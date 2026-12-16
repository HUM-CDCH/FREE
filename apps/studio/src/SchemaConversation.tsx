import { useEffect, useRef } from 'react'
import ChatDrawer, { MessageComposer } from './ChatDrawer'
import { ChatLabel, ChatTranscript } from './SchemaChatParts'
import { ProposalReviewBar } from './SchemaProposalReview'
import type { SchemaChat } from './useSchemaChat'

export default function SchemaConversation({ chat }: { chat: SchemaChat }) {
  const chatRef = useRef<HTMLDivElement>(null)
  const { pending, canApply } = chat.proposalReview
  const drawerShown = chat.drawerOpen ?? chat.recovery.running.length > 0
  useEffect(() => {
    const element = chatRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [chat.messages.length, pending, drawerShown])
  const chatLoading = chat.loading
  const chatBlocked = !!pending || chatLoading
  const dot = drawerShown ? null : chat.recovery.running.length ? { title: 'An earlier request is still running' } : chat.messages.length || pending ? { title: 'Show conversation' } : null
  const applyProposal = chat.apply
  const discardProposal = chat.discard
  const CONVERSATION_EMPTY = "Describe a change to review it before applying."
  return (
        <ChatDrawer open={drawerShown} onCollapse={() => chat.setDrawerOpen(false)} onExpand={() => chat.setDrawerOpen(true)}
          title="Conversation" label={<ChatLabel />} dot={dot} bodyRef={chatRef}
          bar={pending ? <ProposalReviewBar proposal={pending} canApply={canApply} onApply={applyProposal} onDiscard={discardProposal} /> : undefined}
          composer={
            <MessageComposer maxLines={6} placeholder="Describe a change to the template…" value={chat.input}
              disabled={chatBlocked} onChange={chat.setInput} onSend={() => void chat.send(chat.input)}
              onStop={chatLoading ? chat.cancel : undefined} />
          }>
          <ChatTranscript chat={chat} empty={CONVERSATION_EMPTY} />
        </ChatDrawer>
  )
}
