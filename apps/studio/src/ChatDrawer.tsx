import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import AutoResizeTextarea, { type AutoResizeTextareaProps } from './ui/AutoResizeTextarea'
import { SendGlyph, StopGlyph } from './ui/icons'

export type ChatDrawerProps = {
  open: boolean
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
  /** Inline validation alert displayed beside the composer (e.g. message exceeds length limit). */
  composerError?: ReactNode
  /** The conversation's scroll container, for keeping the newest message in view. */
  bodyRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
  /** The conversation is the whole of its host (the rail chat's home): it fills it, always open, with no header. */
  fill?: boolean
} & ({ open: true; fill: true; onCollapse?: never; onExpand?: never } | {
  onCollapse: () => void
  onExpand: () => void
})

/** The rail's conversation: a composer line at rest; sending opens a drawer of 40% of the rail with the conversation,
 *  a header and a collapse chevron. Collapsing hides, never discards. */
export default function ChatDrawer({ open, onCollapse, onExpand, title, label, dot, actions, bar, composer, composerError, bodyRef, children, fill = false }: ChatDrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null)
  const prevClientHeightRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    const body = open ? bodyRef?.current : null
    const drawer = drawerRef.current
    if (!body) {
      prevClientHeightRef.current = null
      return
    }
    prevClientHeightRef.current = body.clientHeight

    const syncStickyScroll = (grew: boolean) => {
      const target = bodyRef?.current
      if (!target) return
      const prev = prevClientHeightRef.current
      const current = target.clientHeight
      const shrink = prev !== null ? Math.max(0, prev - current) : 0
      if (grew || shrink > 0) {
        const distanceFromBottom = target.scrollHeight - target.scrollTop - current - shrink
        if (distanceFromBottom <= STICKY_THRESHOLD_PX) {
          target.scrollTop = target.scrollHeight
        }
      }
      prevClientHeightRef.current = current
    }

    const onComposerResize = (event: Event) => {
      const delta = (event as CustomEvent<{ delta?: number }>).detail?.delta ?? 0
      syncStickyScroll(delta > 0)
    }

    drawer?.addEventListener('composer-resize', onComposerResize)
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => syncStickyScroll(false))
      observer.observe(body)
    }
    return () => {
      drawer?.removeEventListener('composer-resize', onComposerResize)
      observer?.disconnect()
    }
  }, [bodyRef, open])

  // A bar (a proposal's review, a guided step) can be taller than 40% of the rail leaves it: the drawer then takes its
  // content's height, up to 75%, and the conversation scrolls, so the bar is never drawn under the composer.
  const height = !open ? '' : bar ? 'max-h-[75%]' : 'min-h-[max(40%,12rem)] max-h-[75%]'
  if (fill)
    return (
      <section ref={drawerRef} aria-label={title} className="flex min-h-0 flex-1 flex-col bg-chat">
        {actions && <div className="flex shrink-0 items-center justify-end gap-1.5 px-4 pt-1.5">{actions}</div>}
        {/* Messages scrolled up fade out over the top padding, so no line is cut flush against what stands above. */}
        <div ref={bodyRef} className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto px-3.5 py-4 [mask-image:linear-gradient(to_bottom,transparent,black_1rem)]">{children}</div>
        {bar}
        {/* A step card can carry the composer itself (its way past the step); the drawer then draws none. */}
        {composer != null && <ChatComposer error={composerError}>{composer}</ChatComposer>}
      </section>
    )
  return (
    <div ref={drawerRef} className={`flex shrink-0 flex-col border-t border-line bg-surface-muted ${height}`}>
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
          <div ref={bodyRef} className="scrollbar-subtle min-h-16 flex-1 overflow-y-auto px-4 py-2.5">{children}</div>
          {bar}
        </section>
      )}
      <ChatComposer label={open ? undefined : label} error={composerError} leading={!open && dot && (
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
export function ChatComposer({ standalone = false, label, leading, error, children }: { standalone?: boolean; label?: ReactNode; leading?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <div className={`flex shrink-0 flex-col gap-1.5 px-3.5 pb-5 pt-3 ${standalone ? 'border-t border-line bg-surface-muted' : ''}`}>
      {label}
      {children != null ? (
        <div className="flex min-w-0 items-end gap-2">
          {leading}
          <div className="chat-composer flex min-w-0 flex-1 items-end gap-2 rounded-[18px] border border-accent/50 bg-surface pl-4 pr-2 py-2 shadow-control focus-within:border-accent">{children}</div>
        </div>
      ) : leading}
      {error}
    </div>
  )
}

const STICKY_THRESHOLD_PX = 24

/** Enter follows the same path as the send button. Shift+Enter and IME input stay in the field. */
export function MessageComposer({
  value, onChange, onSend, onStop, sendDisabled = false, sendLabel = 'Send', stopLabel = 'Stop template edit request', ...input
}: Omit<AutoResizeTextareaProps, 'onChange'> & {
  onChange: (value: string) => void
  onSend?: () => void
  onStop?: () => void
  sendDisabled?: boolean
  sendLabel?: string
  stopLabel?: string
}) {
  const size = input.density === 'compact' ? 'size-7 rounded-md' : 'h-9 w-10 rounded-control'
  const button = `grid ${size} shrink-0 cursor-pointer place-items-center text-compact text-white outline-none hover:brightness-108`
  return (
    <>
      <AutoResizeTextarea {...input} value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            if (!sendDisabled && !input.disabled) onSend?.()
          }
        }} />
      {onStop ? (
        <button type="button" className={`${button} bg-danger`}
          onClick={onStop} title="Stop and edit the message" aria-label={stopLabel}><StopGlyph /></button>
      ) : (
        <button type="button" className={`${button} bg-accent disabled:opacity-40`} title={sendLabel}
          aria-label={sendLabel} disabled={input.disabled || sendDisabled || !value.trim() || !onSend} onClick={onSend}><SendGlyph /></button>
      )}
    </>
  )
}
