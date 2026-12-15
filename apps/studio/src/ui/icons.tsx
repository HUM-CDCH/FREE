import type { ReactNode } from 'react'

export function PencilIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="currentColor">
      <path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zM11.379 5.793L3 14.172V17h2.828l8.38-8.379-2.83-2.828z" />
    </svg>
  )
}

export function CheckIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="4,10.5 8,15 16,5" />
    </svg>
  )
}

export function XIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
      <line x1="5" y1="5" x2="15" y2="15" />
      <line x1="15" y1="5" x2="5" y2="15" />
    </svg>
  )
}

export function UndoIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 8.5a6 6 0 1 1 1.3 6.2" />
      <polyline points="4.5,4.5 4.5,8.5 8.5,8.5" />
    </svg>
  )
}

/** A 16px stroke glyph in the current colour (the rail's glyphs). */
function Glyph({ children, className = '', strokeWidth = 1.6 }: { children: ReactNode; className?: string; strokeWidth?: number }) {
  return (
    <svg aria-hidden="true" className={`size-4 shrink-0 ${className}`} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">{children}</svg>
  )
}

export const ToCheckGlyph = ({ className = 'text-ink-faint' }: { className?: string }) => <Glyph className={className}><circle cx="8" cy="8" r="5" /></Glyph>
export const ApprovedGlyph = ({ className = 'text-green' }: { className?: string }) => <Glyph className={className} strokeWidth={2}><path d="M3 8.5l3.2 3L13 4.5" /></Glyph>
export const EditedGlyph = ({ className = 'text-ink' }: { className?: string }) => <Glyph className={className}><path d="M10.5 3.5l2 2L6 12H4v-2z" /></Glyph>
export const RejectedGlyph = ({ className = 'text-danger' }: { className?: string }) => <Glyph className={className} strokeWidth={2}><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></Glyph>
export const NotReviewableGlyph = () => <Glyph className="text-ink-faint"><circle cx="8" cy="8" r="5" strokeDasharray="2 2" /></Glyph>
export const MissingGlyph = () => <Glyph className="text-ink-faint" strokeWidth={2}><path d="M4.5 8h7" /></Glyph>
export const ContestedGlyph = () => <Glyph className="text-ink-faint"><path d="M3.5 6h9M3.5 10h9M10 3.5l-4 9" /></Glyph>
/** Spins only where motion is allowed; still, it keeps its text equivalent beside it. */
export const SpinnerGlyph = ({ className = 'text-ink' }: { className?: string }) => <Glyph className={`motion-safe:animate-spin ${className}`} strokeWidth={2}><path d="M8 2a6 6 0 016 6" /></Glyph>
export const EvidenceGlyph = ({ className = 'text-ev' }: { className?: string }) => <Glyph className={`size-3 ${className}`}><path d="M4 2.5h5l3 3v8H4z" /></Glyph>
export const DoubtGlyph = ({ className = 'text-stale-ink' }: { className?: string }) => <Glyph className={className}><path d="M2.5 13h11" /><path d="M2.5 9.5h3M7 9.5h3M11.5 9.5h2" /></Glyph>
export const InfoGlyph = () => <Glyph><circle cx="8" cy="8" r="6" /><path d="M8 7.2v4M8 5v.01" /></Glyph>
/** A pushpin; filled when the project is pinned. */
export const PinGlyph = ({ filled = false, className = '' }: { filled?: boolean; className?: string }) => (
  <Glyph className={className} strokeWidth={1.4}>
    <path d="M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2z" fill={filled ? 'currentColor' : 'none'} />
    <path d="M8 9.5v4" />
  </Glyph>
)
export const MoreGlyph =() => <svg aria-hidden="true" className="size-4" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
export const OneByOneGlyph = () => <Glyph><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><path d="M7 6.5l2.5 1.5L7 9.5z" fill="currentColor" /></Glyph>
/** Two page thumbnails beside the page they lead to. */
export const ThumbnailsGlyph = () => <Glyph strokeWidth={1.4}><rect x="1.5" y="2" width="4.5" height="5" rx="1" /><rect x="1.5" y="9" width="4.5" height="5" rx="1" /><rect x="8.5" y="2" width="6" height="12" rx="1.2" /></Glyph>
export const DocumentGlyph = () => <Glyph><path d="M3 1.5h6l4 4v9H3z M9 1.5v4h4" /></Glyph>
export const FitWidthGlyph = () => <Glyph><path d="M1.5 3v10M14.5 3v10M3.5 8h9M5.5 6l-2 2 2 2M10.5 6l2 2-2 2" /></Glyph>
export const ClearGlyph = () => <Glyph><path d="m8 7 3.5-5a1 1 0 0 1 1.7 1l-2.7 5M3 9l2-3 6 3-2 5H3l2-4" /></Glyph>
/** A box with an arrow leaving its corner, drawn on the again ring's 11px box so the two sit as a pair. */
export const OpenGlyph = () => <Glyph><path d="M7 2.5H4.5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2V9M9.5 2.5h4v4M13.5 2.5 7.5 8.5" /></Glyph>
export const SendGlyph = () => <Glyph><path d="m1.5 7 13-5-4.5 12-2.4-4.5L1.5 7ZM7.6 9.5 14 2.5" /></Glyph>
export const ListGlyph = () => <Glyph strokeWidth={1.5}><path d="M3 4h10M3 8h10M3 12h10" /></Glyph>
export const MinusGlyph = () => <Glyph><path d="M3.5 8h9" /></Glyph>
export const PlusGlyph = () => <Glyph><path d="M8 3.5v9M3.5 8h9" /></Glyph>
export const PreviousGlyph = () => <Glyph><path d="M9.5 4.5 6 8l3.5 3.5" /></Glyph>
export const NextGlyph = () => <Glyph><path d="M6.5 4.5 10 8l-3.5 3.5" /></Glyph>
export const UndoGlyph =() => <Glyph><path d="M5.5 4L3 6.5 5.5 9M3 6.5h6.5a3.5 3.5 0 010 7H7" /></Glyph>
/** The "again" ring both re-do actions share; what it holds says which: the template's fields, or the run's ▶. */
const AgainRing = () => <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" />
export const RegenerateTemplateGlyph = () => <Glyph><AgainRing /><path d="M5.75 6.75h4.5M5.75 9.25h3" /></Glyph>
export const RerunExtractionGlyph = () => <Glyph><AgainRing /><path d="M6.75 5.9v4.2L10.1 8z" fill="currentColor" strokeWidth={1} /></Glyph>
/** Run, pause and stop: filled, on the same 11px box as the ring, so a control row reads as one set. */
export const PlayGlyph = () => <Glyph strokeWidth={1.2}><path d="M4.5 3v10l9-5z" fill="currentColor" /></Glyph>
export const PauseGlyph = () => <Glyph strokeWidth={1.2}><path d="M4 3h2.6v10H4zM9.4 3H12v10H9.4z" fill="currentColor" /></Glyph>
export const StopGlyph = () => <Glyph strokeWidth={1.2}><rect x="3.25" y="3.25" width="9.5" height="9.5" rx="1.5" fill="currentColor" /></Glyph>
export const ExpandGlyph = () => <Glyph><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" /></Glyph>
export const DockToRailGlyph = () => <Glyph><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><path d="M10 3.5v9M4.5 8h3M6 6.5 7.5 8 6 9.5" /></Glyph>
export const DownloadGlyph = () => <Glyph><path d="M8 2.5v7.5M5 7l3 3 3-3M2.5 11.5v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1.5" /></Glyph>
export const DisclosureGlyph = ({ open }: { open: boolean }) => <Glyph className={`transition-transform motion-reduce:transition-none ${open ? '' : '-rotate-90'}`}><path d="M4.5 6.5l3.5 3.5 3.5-3.5" /></Glyph>
