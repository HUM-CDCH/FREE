import type { ParsedDocument } from 'extraction/parsed-document'
import { reviewLinkDoubt, type ValuePart } from './durableRailModel'

export type PartState = 'to-check' | 'approved' | 'edited' | 'unread' | 'unrecorded'
export const PART_STATE_WORD: Record<PartState, string> = {
  'to-check': 'To check', approved: 'Approved', edited: 'Edited', unread: 'Not read', unrecorded: 'No individual approval recorded',
}

/** Why a populated part asks to be checked. */
export function partFlag(part: ValuePart, document: ParsedDocument | null = null): string | null {
  if (part.value === null || part.value === undefined || part.value === '') return null
  return part.link ? reviewLinkDoubt(part.link, part.value, document) : 'Source not found'
}

export const partState = (part: ValuePart, wholeApproved = false, document: ParsedDocument | null = null): PartState => {
  if (part.edited) return 'edited'
  if (part.approved) return 'approved'
  if (wholeApproved) return 'unrecorded'
  return partFlag(part, document) ? 'to-check' : 'unread'
}

/** A cell that can be edited on its own: an edited one again, one only approved (another view may have) once undone. */
export const editable = (part: ValuePart) => Boolean(part.reviewable && (!part.approved || part.edited))

export type PartsReview = {
  document?: ParsedDocument | null
  open: boolean
  wholeApproved?: boolean
  advance?: boolean
  /** Stores that accept only one named cell per decision offer no batch controls. */
  single?: boolean
  saveLabel?: string
  undoLabel?: string
  /** One cell, a row's or every open cell: one correction either way. */
  onApproval: (parts: readonly ValuePart[], approved: boolean) => void
  /** The picked cell's own edit: `active` while its editor is shown; `save` decides the cell with the researcher's value. */
  edit?: { active: boolean; draft?: unknown; typed?: (text: string) => void; start: () => void; cancel: () => void; save: (part: ValuePart, value: unknown) => void }
}
