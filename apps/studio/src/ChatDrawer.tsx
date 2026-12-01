import type { ReactNode, RefObject } from 'react'

export type ChatDrawerProps = {
  open: boolean
  onCollapse: () => void
  onExpand: () => void
  title: string
  /** Shown above the composer while collapsed, as above the standalone composer, so the two read the same. */
  label?: ReactNode
  /** While collapsed, marks the composer: an open conversation or an earlier request still running. */
  dot?: { title: string } | null
  /** The conversation's own controls (e.g. Clear conversation), shown with it while it is open. */
  actions?: ReactNode
  /** Sticky controls between the conversation and the composer, e.g. the proposal's Apply / Discard bar. */
  bar?: ReactNode
  composer: ReactNode
  /** The conversation's scroll container, for keeping the newest message in view. */
  bodyRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
  /** The conversation is the whole of its host (the rail chat's home): it fills it, always open, with no header. */
  fill?: boolean
}

/** The rail's conversation: a composer line at rest; sending opens a drawer of 40% of the rail with the conversation,
 *  a header and a collapse chevron. Collapsing hides, never discards. */
export default function ChatDrawer({ open, onCollapse, onExpand, title, label, dot, actions, bar, composer, bodyRef, children, fill = false }: ChatDrawerProps) {
  // A bar (a proposal's review, a guided step) can be taller than 40% of the rail leaves it: the drawer then takes its
  // content's height, up to 75%, and the conversation scrolls, so the bar is never drawn under the composer.
  const height = !open ? '' : bar ? 'max-h-[75%]' : 'h-[40%] min-h-48'
  if (fill)
    return (
      <section aria-label={title} className="flex min-h-0 flex-1 flex-col bg-chat">
        {actions && <div className="flex shrink-0 items-center justify-end gap-1.5 px-4 pt-1.5">{actions}</div>}
        {/* Messages scrolled up fade out over the top padding, so no line is cut flush against what stands above. */}
        <div ref={bodyRef} className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto px-3.5 py-4 [mask-image:linear-gradient(to_bottom,transparent,black_1rem)]">{children}</div>
        {bar}
        {/* A step card can carry the composer itself (its way past the step); the drawer then draws none. */}
        {composer != null && <ChatComposer>{composer}</ChatComposer>}
      </section>
    )
  return (
    <div className={`flex shrink-0 flex-col border-t border-line bg-surface-muted ${height}`}>
      {open && (
        <section aria-label="Conversation" className="flex min-h-0 flex-1 flex-col">
          {/* At the 264px rail the title gives way (truncates) and the collapse control keeps its width. */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-1.5">
            <span className="min-w-0 truncate text-overline font-bold uppercase tracking-[0.12em] text-ink-muted" title={title}>{title}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              {actions}
              <button type="button" aria-label="Collapse conversation" title="Collapse"
                className="grid size-6 cursor-pointer place-items-center rounded-[3px] text-ink-muted outline-none hover:text-ink" onClick={onCollapse}>
                <span aria-hidden="true">⌄</span>
              </button>
            </div>
          </div>
          <div ref={bodyRef} className={`scrollbar-subtle flex-1 overflow-y-auto px-4 py-2.5 ${bar ? 'min-h-16' : 'min-h-0'}`}>{children}</div>
          {bar}
        </section>
      )}
      <ChatComposer label={open ? undefined : label} leading={!open && dot && (
        <button type="button" aria-label={dot.title} title={dot.title}
          className="mb-1.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-full outline-none hover:bg-surface" onClick={onExpand}>
          <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
        </button>
      )}>{composer}</ChatComposer>
    </div>
  )
}

/** The composer row beneath a conversation; outside a drawer it carries the drawer's top edge and ground itself.
 *  The box is the same size in and out of the drawer, so the chat keeps its size once a schema exists. */
export function ChatComposer({ standalone = false, label, leading, children }: { standalone?: boolean; label?: ReactNode; leading?: ReactNode; children: ReactNode }) {
  return (
    <div className={`flex shrink-0 flex-col gap-1.5 px-3.5 pb-5 pt-3 ${standalone ? 'border-t border-line bg-surface-muted' : ''}`}>
      {label}
      {children != null ? (
        <div className="flex min-w-0 items-end gap-2">
          {leading}
          <div className="chat-composer flex min-w-0 flex-1 items-end gap-2 rounded-[18px] border border-accent/50 bg-surface px-4 py-3 shadow-control focus-within:border-accent">{children}</div>
        </div>
      ) : leading}
    </div>
  )
}
