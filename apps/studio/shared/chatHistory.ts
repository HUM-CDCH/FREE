import type { ChatHistory } from './schemaChat.contract.js'

/** Maximum length of a single chat entry in the composer, on the wire and in storage. */
export const PROJECT_CHAT_TEXT_LIMIT = 20_000

/** The conversation a request's model reads: at most this many characters of the latest messages… */
export const HISTORY_CHARACTER_BUDGET = 24_000
/** …and at most this many messages, well under the server's cap. */
export const HISTORY_MESSAGE_LIMIT = 200
const OMITTED: ChatHistory[number] = { role: 'note', text: 'Earlier messages are left out.' }
const STEP_NOTE_PREFIX = 'The researcher chose '
const DOCUMENT_NOTE_PREFIX = 'The researcher turned to the Source Document '

function isExplicitDocumentNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(entry && entry.role === 'note' && entry.text.startsWith(DOCUMENT_NOTE_PREFIX))
}

function isDocumentAttributionNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(
    entry &&
    entry.role === 'note' &&
    entry.text !== OMITTED.text &&
    !entry.text.startsWith(STEP_NOTE_PREFIX),
  )
}

/**
 * The latest messages that fit the budget, oldest first. What is left out is said, and the Source Document the first
 * kept message was about stays named: the last document-turn note before the cut goes first, even when a workflow step
 * note sits between the document turn and the cut or starts the kept slice (ADR 0028).
 */
export function boundedHistory(history: ChatHistory, characters = HISTORY_CHARACTER_BUDGET, messages = HISTORY_MESSAGE_LIMIT): ChatHistory {
  let used = 0
  let start = history.length
  while (start > 0 && history.length - start < messages) {
    const size = history[start - 1]!.text.length
    if (used + size > characters) break
    used += size
    start -= 1
  }
  if (start === 0) return history
  const kept = history.slice(start)
  const before = history.slice(0, start)
  const hasExplicitDocumentNote =
    isExplicitDocumentNote(kept[0]) || before.some(isExplicitDocumentNote)
  const document = hasExplicitDocumentNote
    ? (isExplicitDocumentNote(kept[0]) ? undefined : before.findLast(isExplicitDocumentNote))
    : (isDocumentAttributionNote(kept[0]) ? undefined : before.findLast(isDocumentAttributionNote))
  return [OMITTED, ...(document ? [document] : []), ...kept]
}
