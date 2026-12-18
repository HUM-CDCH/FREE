import { ApiError } from './_http.js'
import { parseJsonObject } from './_model_output.js'
import { chatHistoryText, type SourcePageSpan } from './_schema.js'
import type { ChatHistory, ChatRequestAction, ChatWhere } from '../shared/schemaChat.contract.js'

/** A schema chat message: the researcher's text, the chat before it, after the first schema that schema as the model
 *  reads it, what the chat offers beside the message (its step's title and question), and where it was said (ADR 0040). */
export type SchemaChatQuestion = Readonly<{ message: string; context: string | null; history: ChatHistory; offer?: string | null; where?: ChatWhere | null }>
/** What a chat message asks Studio to do instead of an answer or a change: nothing (`none`), or a request with what a
 *  template asked for should hold (ADR 0034). */
export type ChatRequest = { readonly action: 'none' } | { readonly action: ChatRequestAction; readonly focus: string | null }
export type SchemaChatCall = Readonly<{ temperature?: number; signal?: AbortSignal }>
export type ChatSource = Readonly<{ markdown: string; pageSpans?: readonly SourcePageSpan[] }>

export const ANSWER_INSTRUCTIONS =
  'Answer the researcher from the supplied source document. Return only one JSON object, with no Markdown fences or commentary.'
export const NO_SOURCE = 'No source document accompanies this message.'

export function questionText({ message, context, history }: SchemaChatQuestion): string {
  const conversation = chatHistoryText(history)
  return `${context ? `${context}\n\n` : ''}${conversation ? `${conversation}\n\n` : ''}The researcher's latest chat message:\n${message.trim()}`
}

export function answerPrompt(question: SchemaChatQuestion): string {
  return `${questionText(question)}

Answer that message from the source document and return only {"answer":"<your answer>"}. Answer in the language of the message, concisely, and say so when the document does not contain the answer.`
}

export function windowAnswerPrompt(question: SchemaChatQuestion, window: { index: number; count: number }): string {
  return `${questionText(question)}

The supplied text is part ${window.index} of ${window.count} of the source document. Answer the message from this part only: give every fact, item or count in it that the answer needs, so the answers of all parts can be combined into one. Answer in the language of the question and return only {"answer":"<your answer>"}; return {"answer":""} when this part has nothing relevant.`
}

export function combineWindowAnswersPrompt(question: SchemaChatQuestion): string {
  return `${questionText(question)}

The supplied text holds the answers to that message from each consecutive part of one source document, in order. Combine them into one answer for the whole document: add up counts, keep every item once, and say so when no part answers it. Answer in the language of the question, concisely, and return only {"answer":"<your answer>"}.`
}

export function formatWindowAnswers(answers: readonly string[]): string {
  return answers.map((answer, index) => `PART ${index + 1}:\n${answer || '(nothing relevant)'}`).join('\n\n')
}

/** The answer of a reply that is only `{"answer": "<text>"}`, its null members aside (models often name the replies they
 *  did not give as null); null for any other reply. */
export async function answerOf(response: string): Promise<string | null> {
  const parsed = await parseJsonObject(response, 'Model returned invalid JSON.').catch(() => null)
  return answerText(parsed) || null
}

function answerText(parsed: Record<string, unknown> | null) {
  if (!parsed) return null
  const reply = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== null))
  if (Object.keys(reply).length !== 1 || typeof reply.answer !== 'string') return null
  return reply.answer.trim()
}

const LEADING_REASONING_RE = /^(?:\s*<think>[\s\S]*?<\/think>\s*)+/i
const STRICT_JSON_FENCE_RE = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/i

function parseStrictJsonObject(response: string): Record<string, unknown> | null {
  const trimmed = response.trim()
  if (!trimmed) return null
  const parseObject = (candidate: string): Record<string, unknown> | null => {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  }
  const direct = parseObject(trimmed)
  if (direct) return direct
  const unthought = trimmed.replace(LEADING_REASONING_RE, '').trim()
  if (!unthought) return null
  const body = STRICT_JSON_FENCE_RE.exec(unthought)?.[1]?.trim() ?? unthought
  return parseObject(body)
}

/**
 * Parses a single-window Q&A reply strictly with JSON.parse (no jsonrepair) after stripping only
 * outer `<think>...</think>` framing and cleanly closed Markdown code fences: requires strictly
 * `{"answer":"<text>"}` (ignoring null members). Returns `""` only for a valid `{"answer":""}`
 * ("nothing relevant" per `windowAnswerPrompt`), and throws for truncated/malformed JSON
 * or any wrong shape so callers fail with `invalid_model_output`.
 */
export function windowAnswerOf(response: string): string {
  const answer = answerText(parseStrictJsonObject(response))
  if (answer === null) throw new ApiError(502, 'invalid_model_output', 'The model returned an invalid answer for a source window.')
  return answer
}

/** Preserve source order and the one-based step identifiers of the durable workflow. */
export async function collectWindowAnswers(
  windows: readonly string[],
  answer: (window: { text: string; index: number; count: number }) => Promise<string>,
): Promise<string[]> {
  const answers: string[] = []
  for (const [index, text] of windows.entries()) {
    answers.push(await answer({ text, index: index + 1, count: windows.length }))
  }
  return answers
}
