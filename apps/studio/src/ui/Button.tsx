import type { ComponentPropsWithRef } from 'react'

type Variant = 'primary' | 'positive' | 'danger' | 'secondary' | 'pill' | 'outline-positive' | 'outline-danger' | 'ghost'
type Size = 'sm' | 'md'

export type ButtonProps = ComponentPropsWithRef<'button'> & {
  /** Visual weight: green `positive` (run, apply, accept, save, finalize), danger `danger` (delete, clear, discard,
   *  cancel), outline `secondary`, or rounded `pill`. Accent is for brand, active and selection states only.
   *  `outline-positive` and `outline-danger` are the rail's positive and destructive actions beside the one filled
   *  primary (Run); `ghost` is a quiet text action. */
  variant?: Variant
  size?: Size
}

const base =
  'inline-flex max-w-full shrink-0 cursor-pointer items-center justify-center gap-1.5 font-semibold [overflow-wrap:anywhere] outline-none transition-colors disabled:cursor-default disabled:opacity-60'

const variants: Record<Variant, string> = {
  primary: 'rounded-control border border-accent bg-accent text-white shadow-control hover:brightness-110',
  positive:
    'rounded-control shadow-control border border-green bg-green text-white transition-[filter] hover:brightness-108 disabled:border-line disabled:bg-line disabled:text-ink-muted',
  danger:
    'rounded-control border border-danger bg-danger text-white transition-[filter] hover:brightness-108 disabled:border-line disabled:bg-line disabled:text-ink-muted',
  secondary:
    'rounded-control shadow-control border border-line-strong bg-surface text-ink hover:border-line-strong hover:text-ink focus-visible:border-accent',
  'outline-positive':
    'rounded-control border border-green/40 bg-surface text-green hover:bg-green-soft focus-visible:border-green disabled:border-line disabled:text-ink-muted disabled:hover:bg-surface',
  'outline-danger':
    'rounded-control border border-danger/40 bg-surface text-danger hover:bg-danger-soft focus-visible:border-danger disabled:border-line disabled:text-ink-muted disabled:hover:bg-surface',
  ghost:
    'rounded-control border border-transparent text-ink-muted hover:bg-surface-muted hover:text-ink focus-visible:border-accent',
  pill:
    'rounded-full shadow-control border border-line-strong bg-surface text-ink hover:border-line-strong hover:bg-surface-muted hover:text-ink focus-visible:border-accent disabled:hover:border-line disabled:hover:bg-surface disabled:hover:text-ink-muted',
}

const sizes: Record<Size, string> = {
  sm: 'px-3 py-1.5 text-compact',
  md: 'px-4 py-2 text-secondary font-bold',
}

function Button({ variant = 'secondary', size = 'sm', className = '', type, ...props }: ButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      className={`${base} ${variants[variant]} ${sizes[size]} ${className}`}
      {...props}
    />
  )
}

export default Button
