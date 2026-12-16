import type { ReactNode } from 'react'

export default function ProfileMenu({ displayName, label, description, children }: {
  displayName: string
  label: string
  description: string
  children: ReactNode
}) {
  return (
    <details className="relative min-w-0 flex-1">
      <summary
        className="flex cursor-pointer list-none items-center gap-2.5 rounded-control text-secondary font-semibold text-ink outline-none hover:text-ink [&::-webkit-details-marker]:hidden"
        role="button"
        aria-label={label}
        title={displayName}
      >
        <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-soft text-compact text-accent">{displayName.trim().split(/\s+/u).filter((_, index, names) => index === 0 || index === names.length - 1).map(word => Array.from(word)[0]).join('').toLocaleUpperCase()}</span>
        <span className="min-w-0 truncate">{displayName}</span>
      </summary>
      <div
        aria-label={description}
        className="absolute bottom-full left-0 z-10 mb-2 flex w-max max-w-56 flex-col items-start gap-1 rounded-2xl border border-line bg-surface p-2.5 shadow-float"
      >
        {children}
      </div>
    </details>
  )
}
