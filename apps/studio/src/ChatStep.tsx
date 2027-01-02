import { useId, type KeyboardEventHandler, type ReactNode } from 'react'
import type { StepCard, StepOption } from './chatGuide'

/** The next step, folded or open, is one raised card with one badge, so it is told apart from the conversation and
 *  found again in the same place: tinted where folded (its title line), the same tint heading it when open. */
const STEP_CARD = 'rounded-card border border-line bg-surface-muted shadow-control'
function NextStepBadge({ busy = false }: { busy?: boolean }) {
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center gap-1 text-overline font-bold tracking-[0.12em] text-ink-muted uppercase">
      {busy && <span className="size-2.5 shrink-0 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />}
      Next step
    </span>
  )
}

const optionClass: Record<StepOption['tone'], string> = {
  positive: 'border-green bg-green text-white hover:brightness-108',
  secondary: 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-muted',
  danger: 'border-danger/40 bg-surface text-danger hover:border-danger hover:bg-danger-soft',
  dismiss: 'border-transparent bg-transparent text-ink-muted hover:bg-surface-muted hover:text-ink',
}

/** A step folded to the card's title line (set aside, or under another view): the same card and Next step badge, a
 *  summary, and its actions, which take further lines where the rail is narrow. The title (⌃) brings the whole step back. */
export function SetAsideStepView({ title, label = `${title}, set aside`, busy = false, summary, description, live = false, expandLabel, onExpand, actions }: {
  /** `live`: the summary carries the step's notice, announced as it changes. */
  title: string; label?: string; busy?: boolean; summary: string; description?: string | null; live?: boolean; expandLabel: string; onExpand: () => void
  actions: readonly { label: string; name: string; title?: string; tone?: StepOption['tone']; disabled: boolean; run: () => void }[]
}) {
  const descriptionId = useId()
  return (
    <section aria-label={label} className={`mx-4 my-2 flex max-h-[25dvh] shrink-0 flex-wrap items-center overflow-y-auto gap-x-2 gap-y-1 bg-accent-ghost px-2.5 py-1.5 ${STEP_CARD}`}>
      <button type="button" aria-label={expandLabel} title={expandLabel} onClick={onExpand}
        className="group/open flex max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-[3px] text-left outline-none">
        <NextStepBadge busy={busy} />
        <span className="truncate text-secondary font-bold text-ink group-hover/open:underline">{title}</span>
        <span aria-hidden="true" className="shrink-0 text-compact leading-none text-accent">⌃</span>
      </button>
      {/* Outside the button, whose content is not announced; it also keeps the actions at the line's end. */}
      <span role={live ? 'status' : undefined} title={summary} className="min-w-0 flex-[1_1_4rem] truncate text-compact text-ink-faint">{summary && `· ${summary}`}</span>
      {actions.map((action) => (
        <button key={action.name} type="button" aria-label={action.name} title={action.title ?? action.name} aria-describedby={action.disabled && description ? descriptionId : undefined} disabled={action.disabled} onClick={action.run}
          className={`max-w-full cursor-pointer truncate rounded-[3px] border px-2 py-0.5 text-compact font-semibold outline-none transition-colors disabled:cursor-default disabled:opacity-50 ${optionClass[action.tone ?? 'positive']}`}>
          {action.label}
        </button>
      ))}
      {description && <p id={descriptionId} className="basis-full text-compact leading-snug text-ink-muted [overflow-wrap:anywhere]">{description}</p>}
    </section>
  )
}

export function ChatStep({ title, busy, detail, error, notice, question, onKeyDown, onFold, onDismiss, review, children }:
  Pick<StepCard, 'title' | 'busy' | 'detail' | 'error' | 'notice' | 'question'> & {
    onKeyDown?: KeyboardEventHandler<HTMLElement>
    onFold?: () => void
    onDismiss?: () => void
    review?: boolean
    children: ReactNode
  }) {
  return (
    <section aria-label={title} className={`mx-3.5 ${onFold ? 'max-h-[25dvh]' : 'max-h-[60%]'} shrink-0 overflow-y-auto ${STEP_CARD} ${onDismiss ? 'mt-2 mb-3' : 'my-2'}`}
      onKeyDown={onKeyDown}>
      <div className={`flex items-center gap-2 px-4 ${review ? "pt-3.5" : "pt-3"}`}>
        <NextStepBadge busy={busy} />
        <span className={review ? "sr-only" : "min-w-0 flex-1 truncate text-secondary font-bold text-ink"} title={title}>{title}</span>
        {onFold && !error && (
          <button type="button" aria-label="Fold the step" title="Fold" onClick={onFold}
            className="shrink-0 cursor-pointer rounded-md px-1 leading-none text-ink-faint outline-none transition-colors hover:bg-surface-muted hover:text-ink">
            <span aria-hidden="true">⌄</span>
          </button>
        )}
        {onDismiss && (
          <button type="button" aria-label="Not yet" title="Not yet (Esc)" onClick={onDismiss}
            className="shrink-0 cursor-pointer rounded-md px-1 leading-none text-ink-faint outline-none transition-colors hover:bg-surface-muted hover:text-ink">
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      <div className="flex flex-col gap-2.5 px-4 py-3">
        {detail && (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-compact">
            {detail.map(([term, value]) => (
              <div key={term} className="contents">
                <dt className="text-ink-faint">{term}</dt>
                <dd className="min-w-0 font-mono [overflow-wrap:anywhere] text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {error && <p role="alert" className="text-compact leading-snug text-danger [overflow-wrap:anywhere]">{error}</p>}
        {notice && <p role="status" className="text-compact leading-snug text-ink-muted [overflow-wrap:anywhere]">{notice}</p>}
        {question && <p className="text-secondary text-ink-muted [overflow-wrap:anywhere]">{question}</p>}
        {children}
      </div>
    </section>
  )
}

export function StepChoice({ label, hint, description, tone, disabled, inline, accent, index, describedBy, icon, onClick }:
  Pick<StepOption, 'label' | 'hint' | 'description' | 'tone' | 'disabled'> & {
    inline?: boolean
    accent?: boolean
    index?: number
    describedBy?: string
    icon?: ReactNode
    onClick: () => void
  }) {
  return (
    <button type="button" disabled={disabled} aria-describedby={describedBy}
      title={description} aria-description={description}
      className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-control border px-2.5 py-1.5 text-left text-compact font-semibold shadow-control outline-none transition-colors disabled:cursor-default disabled:opacity-50 [&>svg]:size-5 ${inline ? 'flex-auto justify-center' : ''} ${accent ? 'border-accent bg-accent text-white hover:brightness-110' : optionClass[tone]}`}
      onClick={onClick}>
      {/* Side by side, an option's number is only a key; listed, it leads the line as in a permission prompt. */}
      {index !== undefined && <span aria-hidden="true" className={inline ? 'sr-only' : 'w-3 shrink-0 font-mono opacity-70'}>{index + 1}</span>}
      {icon}
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {label}
        {hint && <span className="block font-normal opacity-80">{hint}</span>}
      </span>
    </button>
  )
}
