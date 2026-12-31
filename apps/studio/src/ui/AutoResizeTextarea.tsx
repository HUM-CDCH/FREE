import { useEffectEvent, useLayoutEffect, useRef, type Ref, type TextareaHTMLAttributes } from 'react'

export type AutoResizeTextareaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'rows' | 'value'> & {
  ref?: Ref<HTMLTextAreaElement>
  value: string
  /** Maximum lines before the textarea caps and scrolls internally (4 in a step card, 5 in step mode, 6 in full/schema chat). */
  maxLines: 4 | 5 | 6
  /** Compact density uses py-1 (28px single-line height); default uses py-2 (36px single-line height). */
  density?: 'default' | 'compact'
  /** Called when the rendered height increases (e.g. to keep a transcript anchored to the bottom or a step card composer in view). */
  onGrow?: (deltaPx: number) => void
}

/**
 * Auto-growing textarea backed by the CSS grid mirror pattern (matching `ReviewedValueEditor`).
 * Both the invisible mirror span and the textarea share typography, padding, and responsive `max-height` caps
 * so the grid row fits the draft or, when empty, the wrapped placeholder up to the cap.
 */
export default function AutoResizeTextarea({
  ref,
  value,
  maxLines,
  density = 'default',
  onGrow,
  className = '',
  ...props
}: AutoResizeTextareaProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null)
  const prevHeightRef = useRef<number | null>(null)
  const notifyGrow = useEffectEvent((deltaPx: number) => {
    onGrow?.(deltaPx)
  })

  const assignRef = (node: HTMLTextAreaElement | null) => {
    internalRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }

  const syncLayout = useEffectEvent(() => {
    const element = internalRef.current
    if (!element) return
    const capped = element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1
    element.style.overflowY = capped ? 'auto' : 'hidden'
    const height = element.clientHeight
    if (prevHeightRef.current !== null && height !== prevHeightRef.current) {
      const delta = height - prevHeightRef.current
      if (delta > 0) notifyGrow(delta)
      element.dispatchEvent(new CustomEvent('composer-resize', { bubbles: true, detail: { delta } }))
    }
    prevHeightRef.current = height
  })

  useLayoutEffect(() => {
    syncLayout()
  }, [value, props.placeholder, maxLines, density])

  useLayoutEffect(() => {
    const element = internalRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      syncLayout()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const text = value || props.placeholder || ''
  const padding = density === 'compact' ? 'py-1' : 'py-2'
  const cap = `chat-composer-cap-${maxLines}`
  const shared = `col-start-1 row-start-1 min-w-0 font-sans text-secondary leading-5 whitespace-pre-wrap break-words ${padding} ${cap}`

  return (
    <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
      <span aria-hidden="true" className={`invisible pointer-events-none overflow-hidden ${shared}`}>
        {`${text}\u200b`}
      </span>
      <textarea
        {...props}
        ref={assignRef}
        rows={1}
        value={value}
        className={`scrollbar-subtle w-full resize-none overflow-y-hidden bg-transparent text-ink outline-none placeholder:text-ink-faint disabled:opacity-50 ${shared} ${className}`}
      />
    </span>
  )
}
