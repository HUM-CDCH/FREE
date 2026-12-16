import type { ReactNode } from 'react'

export const FIELD_CLASS =
  'w-full rounded-lg border border-line-strong bg-canvas px-2.75 py-2 text-[12.5px] text-ink outline-none transition-colors placeholder:text-ink-faint focus-visible:border-accent aria-invalid:border-danger'

export function ConnectionField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[11px] font-semibold text-ink-muted">{label}</span>
      {children}
    </label>
  )
}
