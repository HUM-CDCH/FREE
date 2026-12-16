import type { ReactNode, Ref } from 'react'

export function MarkdownView({ ref, children, marksShown }: {
  ref?: Ref<HTMLDivElement>
  children: ReactNode
  marksShown: boolean
}) {
  return <div ref={ref} className={`markdown-view scrollbar-subtle absolute inset-0 z-10 overflow-auto bg-canvas py-4 sm:py-8 ${marksShown ? '' : 'evidence-marks-off'}`}>
    {children}
  </div>
}

export function MarkdownText({ ref, children, dimmed = false }: {
  ref?: Ref<HTMLPreElement>
  children: ReactNode
  dimmed?: boolean
}) {
  return <pre ref={ref} aria-label="Parsed Markdown" className={`${dimmed ? 'evidence-dimmed ' : ''}mx-auto m-0 w-[calc(100%-2rem)] max-w-[724px] rounded-control bg-surface px-5 py-8 sm:px-10 font-mono text-secondary whitespace-pre-wrap text-ink shadow-page`}>
    {children}
  </pre>
}
