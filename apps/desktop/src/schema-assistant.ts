import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BATCH_EXTRACTION_SELECTION_LIMIT } from 'extraction/batch'
import { z } from 'zod'
import {
  duplicateFieldKeys,
  enumerateFieldPaths,
  mkId,
  parseBatchSuggestionDefinition,
  parseSchemaDefinition,
  recordScopeSchema,
  templateToSchemaDefinition,
  type FieldNote,
  type RecordScope,
  type SavedSchemaDefinition,
  type SchemaDefinition,
  type SchemaNode,
} from 'extraction/schema'
import { ApiError } from '../../studio/api/_http.ts'
import {
  EXCERPT_THRESHOLD,
  schemaPrompt,
  schemaSourceExcerpts,
  schemaSourceWindows,
  type SourcePageSpan,
} from '../../studio/api/_schema.ts'
import { reduceSchemas } from '../../studio/api/_schema_reduction.ts'
import {
  parseSchemaEditOutput,
  schemaEditPrompt,
  suggestedFieldNotes,
} from '../../studio/api/_schema_edit_output.ts'
import {
  CHAT_INTENT_FALLBACK,
  CHAT_INTENT_INSTRUCTIONS,
  chatIntentOf,
  chatIntentPrompt,
} from '../../studio/api/_chat_intent_core.ts'
import {
  buildSchemaEditProposal,
  NO_EDIT_SOURCE,
  SCHEMA_EDIT_FAILED,
  schemaChatContext,
  schemaRevisionInstruction,
} from '../../studio/api/_schema_edit_core.ts'
import {
  ANSWER_INSTRUCTIONS,
  NO_SOURCE,
  answerOf,
  answerPrompt,
  combineWindowAnswersPrompt,
  formatWindowAnswers,
  windowAnswerPrompt,
  type SchemaChatQuestion,
} from '../../studio/api/_schema_chat_core.ts'
import {
  RESULT_CORRECTION_INSTRUCTIONS,
  correctionProposalOf,
  resultCorrectionPrompt,
  valueTable,
  type CorrectableValue,
} from '../../studio/api/_result_correction_core.ts'
import {
  CHAT_OFFER_LIMIT,
  chatHistorySchema,
  chatViewSchema,
  type ChatHistory,
  type ChatView,
  type ChatWhere,
  type SchemaChatReply,
} from '../../studio/shared/schemaChat.contract.ts'
import type { SchemaEditResponse as StudioSchemaEditResponse } from '../../studio/shared/schemaEdit.contract.ts'
import type { ResultCorrectionProposal } from '../../studio/shared/resultCorrection.contract.ts'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract.ts'
import { preserveNodeIdsFromBase, summarizeSchemaRevision } from '../../studio/shared/schemaChanges.ts'
import { containsAuthUrl, sameModelConfig, type ModelConfig, type Role, type Target } from './connections.ts'
import { complete, type BeforeRetry, type Reply, type Request } from './transport.ts'

export type SchemaSourceCoverage = SourceCoverage
export type SchemaChatResponse = SchemaChatReply & {
  readonly correctionToken?: string
  readonly generateToken?: string
  readonly extractToken?: string
}
export type SchemaEditResponse = StudioSchemaEditResponse & {
  readonly correctionToken?: string
  readonly generateToken?: string
  readonly extractToken?: string
}
export type ResultCorrectionResponse = ResultCorrectionProposal
export type CorrectionPin = {
  readonly target: Target
  readonly config: ModelConfig
  readonly schemaTarget?: Target
  readonly schemaConfig?: ModelConfig
  readonly codexAuthEpoch?: number
  readonly codexAccountFingerprint?: string
  readonly claudeAuthEpoch?: number
  readonly claudeAccountFingerprint?: string
}
export type EditPin = {
  readonly schemaTarget?: Target
  readonly schemaConfig?: ModelConfig
  readonly codexAuthEpoch?: number
  readonly codexAccountFingerprint?: string
  readonly claudeAuthEpoch?: number
  readonly claudeAccountFingerprint?: string
}
export type GeneratePin = {
  readonly schemaTarget?: Target
  readonly schemaConfig?: ModelConfig
  readonly codexAuthEpoch?: number
  readonly codexAccountFingerprint?: string
  readonly claudeAuthEpoch?: number
  readonly claudeAccountFingerprint?: string
}
export type ExtractPin = {
  readonly extractTarget?: Target
  readonly extractConfig?: ModelConfig
  readonly reasoningTarget?: Target
  readonly reasoningConfig?: ModelConfig
  readonly codexAuthEpoch?: number
  readonly codexAccountFingerprint?: string
  readonly claudeAuthEpoch?: number
  readonly claudeAccountFingerprint?: string
}
export type { CorrectableValue, SourcePageSpan }

export type DocumentMarkdown = {
  readonly markdown: string
  readonly pageSpans?: readonly SourcePageSpan[]
  readonly pageCount?: number | null
}

export type LoadedCorrectableValue = CorrectableValue & {
  readonly hasCellDecisions?: boolean
}

export type LoadedExtraction = {
  readonly extractionId: string
  readonly snapshotVersion: number
  readonly values: readonly LoadedCorrectableValue[]
  readonly markdown: string
}

export type CompleteFn = (
  config: ModelConfig,
  request: Request,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
) => Promise<Reply>

export type SchemaAssistantDeps = {
  documentMarkdown(sourceRevisionId: string): Promise<DocumentMarkdown> | DocumentMarkdown
  loadExtraction(extractionId: string, snapshotVersion?: number | null): Promise<LoadedExtraction> | LoadedExtraction
  loadSchemaRevision?: (schemaRevisionId: string) => Promise<SavedSchemaDefinition | SchemaDefinition | null> | SavedSchemaDefinition | SchemaDefinition | null
  resolveTarget(role: Role): Target | undefined
  loadConnection(target: Target): Promise<ModelConfig>
  snapshotConnection?: (target: Target) => ModelConfig | undefined
  getCredentialGeneration?: (connectionId: string) => number
  getCodexAuthEpoch?: () => number
  getClaudeAuthEpoch?: () => number
  resolveClaudeAccountFingerprint?: (signal?: AbortSignal) => Promise<string>
  containsActiveSecret?: (text: string) => boolean | Promise<boolean>
  containsAnySecretIn?: (texts: readonly string[]) => boolean | Promise<boolean>
  mintCorrectionToken?: (pin: CorrectionPin) => string
  mintEditToken?: (pin: EditPin) => string
  mintGenerateToken?: (pin: GeneratePin) => string
  mintExtractToken?: (pin: ExtractPin) => string
  complete?: CompleteFn
}

export type ExpectedAssistantTargets = {
  readonly chat?: Target | undefined
  readonly schema?: Target | undefined
  readonly extract?: Target | undefined
  readonly reasoning?: Target | undefined
}

export type GenerateSchemaInput = {
  /** Internal batch workflow only. Never accepted by the interactive RPC. */
  batch?: { merging: () => void }
  projectId: string
  sourceRevisionIds: readonly string[]
  instructions?: string | readonly string[] | null
  extractionSchemaId?: string | null
  baseRevisionId?: string | null
  baseDefinition?: SavedSchemaDefinition | SchemaDefinition | null
  recordScope?: RecordScope | null
  expectedTargets?: ExpectedAssistantTargets
  expectedCredentialGenerations?: Readonly<Record<string, number>>
  expectedSchemaConfig?: ModelConfig
  expectedCodexAuthEpoch?: number
  expectedCodexAccountFingerprint?: string
  expectedClaudeAuthEpoch?: number
  expectedClaudeAccountFingerprint?: string
  operationId: string
}

export type GenerateSchemaResult = {
  definition: SavedSchemaDefinition
  summary: string
  sourceCoverage: SchemaSourceCoverage
  target: Target
}

export type SchemaChatInput = {
  projectId: string
  message: string
  history?: ChatHistory
  activeSourceRevisionId?: string | null
  currentSchema?: SchemaDefinition | SavedSchemaDefinition | null
  hasExtraction?: boolean
  offer?: string | null
  where?: ChatWhere | null
  expectedTargets?: ExpectedAssistantTargets
  expectedCredentialGenerations?: Readonly<Record<string, number>>
  expectedChatConfig?: ModelConfig
  expectedSchemaConfig?: ModelConfig
  expectedExtractConfig?: ModelConfig
  expectedReasoningConfig?: ModelConfig
  expectedCodexAuthEpoch?: number
  expectedClaudeAuthEpoch?: number
  expectedClaudeAccountFingerprint?: string
  expectedClaudePreAuthFailed?: boolean
  expectedClaudePreAuthError?: string
  operationId: string
}

export type EditSchemaInput = {
  projectId: string
  instruction: string
  currentSchema: SchemaDefinition | SavedSchemaDefinition
  history?: ChatHistory
  activeSourceRevisionId?: string | null
  offer?: string | null
  where?: ChatWhere | null
  direct?: boolean
  expectedTargets?: ExpectedAssistantTargets
  expectedCredentialGenerations?: Readonly<Record<string, number>>
  expectedChatConfig?: ModelConfig
  expectedSchemaConfig?: ModelConfig
  expectedExtractConfig?: ModelConfig
  expectedReasoningConfig?: ModelConfig
  expectedCodexAuthEpoch?: number
  expectedCodexAccountFingerprint?: string
  expectedClaudeAuthEpoch?: number
  expectedClaudeAccountFingerprint?: string
  expectedClaudePreAuthFailed?: boolean
  expectedClaudePreAuthError?: string
  operationId: string
}

export type ProposeCorrectionsInput = {
  projectId: string
  extractionId: string
  snapshotVersion?: number | null
  instruction: string
  history?: ChatHistory
  view?: ChatView | null
  expectedTargets?: ExpectedAssistantTargets
  expectedCredentialGenerations?: Readonly<Record<string, number>>
  expectedChatConfig?: ModelConfig
  expectedSchemaConfig?: ModelConfig
  expectedCodexAuthEpoch?: number
  expectedCodexAccountFingerprint?: string
  expectedClaudeAuthEpoch?: number
  expectedClaudeAccountFingerprint?: string
  expectedClaudePreAuthFailed?: boolean
  expectedClaudePreAuthError?: string
  operationId: string
}

const MAX_SUGGESTION_SOURCES = 5
const MAX_INSTRUCTION_CHARS = 12_000
const MAX_GENERATE_INSTRUCTION_CHARS = 200_000
const MAX_CHAT_HISTORY_CHARS = 24_000
const MAX_CHAT_HISTORY_MESSAGES = 200
const OMITTED_HISTORY_NOTE: ChatHistory[number] = { role: 'note', text: 'Earlier messages are left out.' }
const STEP_NOTE_PREFIX = 'The researcher chose '
const DOCUMENT_NOTE_PREFIX = 'The researcher turned to the Source Document '

function isExplicitDocumentNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(entry && entry.role === 'note' && entry.text.startsWith(DOCUMENT_NOTE_PREFIX))
}

function isDocumentAttributionNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(
    entry &&
    entry.role === 'note' &&
    entry.text !== OMITTED_HISTORY_NOTE.text &&
    !entry.text.startsWith(STEP_NOTE_PREFIX),
  )
}

const uuidSchema = z.uuid()
const whereSchema = z.strictObject({ view: chatViewSchema, results: z.boolean() })

const SUGGEST_SYSTEM_INSTRUCTIONS =
  'Propose a compact extraction schema grounded in the supplied source document. ' +
  'Return only one JSON object containing schema fields and type tokens, with no extracted values, Markdown, or commentary.'

const EDIT_SYSTEM_INSTRUCTIONS =
  'Revise the researcher\'s extraction schema. Return only one JSON object, with no Markdown or commentary: ' +
  'the complete compact schema in "template" and field note edits in "fieldDescriptions", with no extracted values.'

const DEFINITIONS_GUIDANCE =
  ' Give every kept field one definition, taken or combined from the supplied ones, in its group\'s "_description" or in "fieldDescriptions".'

const SOURCE_SUGGESTION_INSTRUCTION =
  'Suggest reusable extraction fields for this Source Document. FREE records Evidence and its locations itself, so suggest only fields that describe the content of the researcher\'s records.'

const BATCH_MERGE_INSTRUCTION =
  'Return one compact Extraction Schema containing only fields present in every supplied Source Document suggestion. ' +
  'Do not include extracted values, alternatives or merge notes; FREE records Evidence and its locations itself, so keep only fields that describe the content of the researcher\'s records.' +
  DEFINITIONS_GUIDANCE

function windowUnionInstruction(recordScope: RecordScope | null | undefined): string {
  const scopeDesc = recordScope === 'records'
    ? 'one of the many records the document holds, and how to tell where each begins'
    : 'a complete root record of the whole document'
  return (
    `Return one compact Extraction Schema for one Source Document from the supplied schemas, each suggested from one part of it: keep every field found in any of them, ` +
    `folding fields that name the same thing into one field of one supported shape, and write one _description that defines ${scopeDesc}. ` +
    'Do not include extracted values, alternatives or merge notes; FREE records Evidence and its locations itself, so keep only fields that describe the content of the researcher\'s records.' +
    DEFINITIONS_GUIDANCE
  )
}

type SuggestedSchema = {
  readonly template: Record<string, unknown>
  readonly fieldDescriptions: readonly FieldNote[]
}

const KNOWN_ERROR_CODES = new Set([
  'connection_changed', 'connection_missing', 'credential_missing', 'keyring_unavailable',
  'credential_rejected', 'model_not_found', 'incompatible_schema', 'provider_unavailable',
  'context_exceeded',
  'invalid_request', 'secret_in_message', 'invalid_source', 'unknown_project', 'cancelled',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted',
  'codex_unsupported_target', 'codex_unsafe_path', 'codex_platform_blocked',
  'claude_not_installed',
  'merge_input_too_large', 'model_output_truncated', 'invalid_model_output',
])

function isTimeoutAbort(signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false
  const reason = signal.reason
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

function checkAborted(signal?: AbortSignal) {
  if (!signal?.aborted) return
  if (isTimeoutAbort(signal)) throw Error('provider_unavailable')
  throw Error('cancelled')
}

function mapError(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) {
    if (isTimeoutAbort(signal)) throw Error('provider_unavailable')
    throw Error('cancelled')
  }
  if (error instanceof ApiError) {
    if (KNOWN_ERROR_CODES.has(error.code)) throw Error(error.code)
    throw Error('invalid_model_output')
  }
  if (error instanceof Error && KNOWN_ERROR_CODES.has(error.message)) throw error
  throw Error('provider_unavailable')
}

function assertUuid(value: unknown): string {
  if (typeof value !== 'string' || !uuidSchema.safeParse(value).success) throw Error('invalid_request')
  return value
}

function normalizeOptionalInstruction(raw: string | readonly string[] | null | undefined): string {
  if (raw == null) return ''
  let text: string
  if (typeof raw === 'string') {
    text = raw.trim()
  } else if (Array.isArray(raw) && raw.every((part) => typeof part === 'string')) {
    text = raw.map((part) => part.trim()).filter(Boolean).join('\n')
  } else {
    throw Error('invalid_request')
  }
  if (text.length > MAX_GENERATE_INSTRUCTION_CHARS) throw Error('invalid_request')
  return text
}

function normalizeRequiredMessage(raw: unknown): string {
  if (typeof raw !== 'string') throw Error('invalid_request')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_INSTRUCTION_CHARS) throw Error('invalid_request')
  return trimmed
}

function normalizeOffer(raw: unknown): string | null {
  if (raw == null) return null
  if (typeof raw !== 'string' || raw.length > CHAT_OFFER_LIMIT) throw Error('invalid_request')
  return raw.trim() || null
}

function normalizeWhere(raw: unknown): ChatWhere | null {
  if (raw == null) return null
  const parsed = whereSchema.safeParse(raw)
  if (!parsed.success) throw Error('invalid_request')
  return parsed.data
}

function normalizeHistory(raw: unknown): ChatHistory {
  if (raw == null) return []
  const parsed = chatHistorySchema.safeParse(raw)
  if (!parsed.success) throw Error('invalid_request')
  return boundChatHistory(parsed.data)
}

export function boundChatHistory(
  history: ChatHistory,
  maxChars = MAX_CHAT_HISTORY_CHARS,
  maxMessages = MAX_CHAT_HISTORY_MESSAGES,
): ChatHistory {
  let used = 0
  let start = history.length
  while (start > 0 && history.length - start < maxMessages) {
    const size = history[start - 1]!.text.length
    if (used + size > maxChars) break
    used += size
    start -= 1
  }
  if (start === 0) return history
  const kept = history.slice(start)
  const before = history.slice(0, start)
  const hasExplicitDocumentNote =
    isExplicitDocumentNote(kept[0]) || before.some(isExplicitDocumentNote)
  const docNote = hasExplicitDocumentNote
    ? (isExplicitDocumentNote(kept[0]) ? undefined : before.findLast(isExplicitDocumentNote))
    : (isDocumentAttributionNote(kept[0]) ? undefined : before.findLast(isDocumentAttributionNote))
  return [OMITTED_HISTORY_NOTE, ...(docNote ? [docNote] : []), ...kept]
}

function withUniqueNodeIds(nodes: readonly SchemaNode[]): SchemaNode[] {
  const seen = new Set<string>()
  const visit = (node: SchemaNode): SchemaNode => {
    const id = seen.has(node.id) ? mkId() : node.id
    seen.add(id)
    return node.children === undefined ? { ...node, id } : { ...node, id, children: node.children.map(visit) }
  }
  return nodes.map(visit)
}

function preserveFromBase(generated: SchemaDefinition, base: SchemaDefinition): SchemaDefinition {
  const withIds = withUniqueNodeIds(preserveNodeIdsFromBase(generated.schemaNodes, base.schemaNodes))
  const researcherNoteById = new Map<string, string>()
  const researcherNoteByPath = new Map<string, string>()
  for (const { id, path, node } of enumerateFieldPaths(base.schemaNodes)) {
    if (node.description && !node.descriptionSource) {
      researcherNoteById.set(id, node.description)
      researcherNoteByPath.set(JSON.stringify(path), node.description)
    }
  }
  const applyNotes = (nodes: readonly SchemaNode[], parentPath: readonly string[]): SchemaNode[] =>
    nodes.map((node) => {
      const path = [...parentPath, node.name]
      const researcherNote = researcherNoteById.get(node.id) ?? researcherNoteByPath.get(JSON.stringify(path))
      const next: SchemaNode = node.children
        ? { ...node, children: applyNotes(node.children, path) }
        : { ...node }
      if (researcherNote) {
        next.description = researcherNote
        delete next.descriptionSource
      }
      return next
    })
  return {
    recordDescription: generated.recordDescription,
    schemaNodes: applyNotes(withIds, []),
  }
}

function collectValueStrings(value: unknown, out: string[], seen = new Set<object>()): void {
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectValueStrings(item, out, seen)
    return
  }
  for (const v of Object.values(value)) {
    collectValueStrings(v, out, seen)
  }
}

function assertNoInlineKeyLeak(value: unknown, apiKey?: string): void {
  const strings: string[] = []
  collectValueStrings(value, strings)
  for (const text of strings) {
    if (containsAuthUrl(text) || (apiKey && text.includes(apiKey))) {
      throw Error('secret_in_message')
    }
  }
}

async function hasKeyLeakInStrings(
  texts: readonly string[],
  apiKey?: string,
  containsActiveSecret?: (text: string) => boolean | Promise<boolean>,
  containsAnySecretIn?: (texts: readonly string[]) => boolean | Promise<boolean>,
): Promise<boolean> {
  const nonEmpty = texts.filter(Boolean)
  if (!nonEmpty.length) return false
  for (const text of nonEmpty) {
    if (containsAuthUrl(text) || (apiKey && text.includes(apiKey))) {
      return true
    }
  }
  if (containsAnySecretIn) {
    return Boolean(await containsAnySecretIn(nonEmpty))
  }
  if (containsActiveSecret) {
    for (const text of nonEmpty) {
      if (await containsActiveSecret(text)) return true
    }
  }
  return false
}

async function checkStringsNoKeyLeak(
  texts: readonly string[],
  apiKey?: string,
  containsActiveSecret?: (text: string) => boolean | Promise<boolean>,
  containsAnySecretIn?: (texts: readonly string[]) => boolean | Promise<boolean>,
) {
  if (await hasKeyLeakInStrings(texts, apiKey, containsActiveSecret, containsAnySecretIn)) {
    throw Error('secret_in_message')
  }
}

function collectNodeUserStrings(node: SchemaNode, out: string[]): void {
  if (node.id) out.push(node.id)
  if (node.name) out.push(node.name)
  if (node.description) out.push(node.description)
  if (node.allowedValues) {
    for (const v of node.allowedValues) {
      if (typeof v === 'string' && v) out.push(v)
    }
  }
  if (node.children) {
    for (const child of node.children) collectNodeUserStrings(child, out)
  }
}

function collectSchemaUserStrings(schema: SchemaDefinition | null | undefined, out: string[]): void {
  if (!schema) return
  if (schema.recordDescription) out.push(schema.recordDescription)
  for (const node of schema.schemaNodes) collectNodeUserStrings(node, out)
}

function collectChatInputStrings(
  text: string,
  history: ChatHistory,
  offer: string | null,
  schema: SchemaDefinition | null | undefined,
): string[] {
  const out: string[] = []
  if (text) out.push(text)
  for (const entry of history) {
    if (entry.text) out.push(entry.text)
  }
  if (offer) out.push(offer)
  collectSchemaUserStrings(schema, out)
  return out
}

function collectCorrectionUserStrings(
  instruction: string,
  history: ChatHistory,
  loaded: LoadedExtraction,
): string[] {
  const out: string[] = []
  if (instruction) out.push(instruction)
  for (const entry of history) {
    if (entry.text) out.push(entry.text)
  }
  for (const value of loaded.values) {
    collectNodeUserStrings(value.node, out)
    collectValueStrings(value.modelValue, out)
    if (value.editedCells) {
      for (const cell of value.editedCells) collectValueStrings(cell.value, out)
    }
    if (value.correction?.decision && 'value' in value.correction.decision) {
      collectValueStrings(value.correction.decision.value, out)
    }
    if (value.historicalCorrection?.decision && 'value' in value.historicalCorrection.decision) {
      collectValueStrings(value.historicalCorrection.decision.value, out)
    }
    for (const ev of value.evidence) {
      const raw = ev.producer?.raw ?? ev.producer?.location?.raw
      if (typeof raw === 'string' && raw) out.push(raw)
    }
  }
  return out
}

function maxOutputTokens(config: ModelConfig, cap: number): number {
  return Math.max(1, Math.min(config.maxTokens, config.contextTokens - 1, cap))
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
 * ("nothing relevant" per `windowAnswerPrompt`), and returns `null` for truncated/malformed JSON
 * or any wrong shape so callers fail with `invalid_model_output`.
 */
function windowAnswerOf(response: string): string | null {
  const parsed = parseStrictJsonObject(response)
  if (!parsed) return null
  const reply = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== null))
  if (Object.keys(reply).length !== 1 || typeof reply.answer !== 'string') return null
  return reply.answer.trim()
}

export class SchemaAssistant {
  private readonly send: CompleteFn

  constructor(private readonly deps: SchemaAssistantDeps) {
    this.send = deps.complete ?? ((cfg, req, sig, beforeRetry) => complete(cfg, req, sig, undefined, beforeRetry))
  }

  private tryResolveEffectiveTarget(role: Role): Target | undefined {
    const chain: readonly Role[] = role === 'schema' ? ['schema', 'chat', 'extract'] : role === 'chat' ? ['chat', 'extract'] : ['extract']
    for (const candidate of chain) {
      const target = this.deps.resolveTarget(candidate)
      if (target) return target
    }
    return undefined
  }

  private assertExpectedTarget(role: 'schema' | 'chat', expectedTarget: Target | undefined): Target {
    const live = this.tryResolveEffectiveTarget(role)
    if (!live) {
      throw Error(expectedTarget ? 'connection_changed' : 'connection_missing')
    }
    if (!expectedTarget || !isDeepStrictEqual(live, expectedTarget)) {
      throw Error('connection_changed')
    }
    return live
  }

  private assertProviderEpochs(
    provider: string | undefined,
    expectedCodexAuthEpoch: number | undefined,
    expectedClaudeAuthEpoch?: number | undefined,
  ): void {
    if (
      provider === 'codex-cli' &&
      expectedCodexAuthEpoch !== undefined &&
      this.deps.getCodexAuthEpoch &&
      this.deps.getCodexAuthEpoch() !== expectedCodexAuthEpoch
    ) {
      throw Error('connection_changed')
    }
    if (
      provider === 'claude-code' &&
      expectedClaudeAuthEpoch !== undefined &&
      this.deps.getClaudeAuthEpoch &&
      this.deps.getClaudeAuthEpoch() !== expectedClaudeAuthEpoch
    ) {
      throw Error('connection_changed')
    }
  }

  private assertCredentialGenerations(expected?: Readonly<Record<string, number>>): void {
    if (!expected || !this.deps.getCredentialGeneration) return
    for (const [id, gen] of Object.entries(expected)) {
      if (this.deps.getCredentialGeneration(id) !== gen) {
        throw Error('connection_changed')
      }
    }
  }

  private async loadVerifiedConfig(
    role: 'schema' | 'chat',
    expectedTarget: Target | undefined,
    signal?: AbortSignal,
    expectedCodexAuthEpoch?: number,
    expectedClaudeAuthEpoch?: number,
    expectedCredentialGenerations?: Readonly<Record<string, number>>,
  ): Promise<{ target: Target; config: ModelConfig }> {
    checkAborted(signal)
    this.assertCredentialGenerations(expectedCredentialGenerations)
    const target = this.assertExpectedTarget(role, expectedTarget)
    const claudeEpoch = expectedClaudeAuthEpoch ?? (target.provider === 'claude-code' ? this.deps.getClaudeAuthEpoch?.() : undefined)
    this.assertProviderEpochs(target.provider, expectedCodexAuthEpoch, claudeEpoch)
    const config = await this.deps.loadConnection(target)
    checkAborted(signal)
    this.assertCredentialGenerations(expectedCredentialGenerations)
    this.assertExpectedTarget(role, expectedTarget)
    this.assertProviderEpochs(config.providerId, expectedCodexAuthEpoch, claudeEpoch)
    if (
      config.providerId === 'codex-cli' &&
      expectedCodexAuthEpoch !== undefined &&
      config.codexAuthEpoch !== undefined &&
      config.codexAuthEpoch !== expectedCodexAuthEpoch
    ) {
      throw Error('connection_changed')
    }
    if (
      config.providerId === 'claude-code' &&
      claudeEpoch !== undefined &&
      config.claudeAuthEpoch !== undefined &&
      config.claudeAuthEpoch !== claudeEpoch
    ) {
      throw Error('connection_changed')
    }
    return { target, config }
  }

  private verifySameConfigForRetry(
    role: 'schema' | 'chat',
    expectedTarget: Target | undefined,
    original: ModelConfig,
    signal?: AbortSignal,
    expectedCodexAuthEpoch?: number,
    expectedClaudeAuthEpoch?: number,
    expectedCredentialGenerations?: Readonly<Record<string, number>>,
  ): BeforeRetry {
    return async () => {
      const { config: fresh } = await this.loadVerifiedConfig(
        role,
        expectedTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        expectedCredentialGenerations,
      )
      if (!sameModelConfig(fresh, original)) {
        throw Error('connection_changed')
      }
    }
  }

  private assertTargetAssigned(
    role: 'schema' | 'chat',
    expectedTarget: Target | undefined,
    expectedCodexAuthEpoch?: number,
    expectedClaudeAuthEpoch?: number,
    expectedConfig?: ModelConfig,
    expectedCredentialGenerations?: Readonly<Record<string, number>>,
  ): void {
    this.assertCredentialGenerations(expectedCredentialGenerations)
    const live = this.assertExpectedTarget(role, expectedTarget)
    this.assertProviderEpochs(live.provider, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
    if (expectedConfig && this.deps.snapshotConnection) {
      const snap = this.deps.snapshotConnection(live)
      if (!snap || !sameModelConfig(snap, expectedConfig)) {
        throw Error('connection_changed')
      }
    }
  }

  private async pinClaudeAccount(
    required: boolean,
    expectedFingerprint?: string,
    signal?: AbortSignal,
  ): Promise<{ fingerprint?: string } | undefined> {
    if (!required) return undefined
    if (this.deps.resolveClaudeAccountFingerprint) {
      const liveFp = await this.deps.resolveClaudeAccountFingerprint(signal)
      checkAborted(signal)
      if (expectedFingerprint && liveFp !== expectedFingerprint) {
        throw Error('connection_changed')
      }
      return { fingerprint: liveFp }
    }
    return expectedFingerprint ? { fingerprint: expectedFingerprint } : {}
  }

  private async tryPinClaudeAccount(
    needed: boolean,
    expectedFingerprint?: string,
    signal?: AbortSignal,
    preAuthFailed?: boolean,
    preAuthError?: string,
  ): Promise<{ pin?: { fingerprint?: string }; error?: unknown }> {
    if (!needed) return {}
    if (expectedFingerprint) return { pin: { fingerprint: expectedFingerprint } }
    if (preAuthFailed) {
      return { error: Error(preAuthError ?? 'provider_unavailable') }
    }
    if (!this.deps.resolveClaudeAccountFingerprint) return { pin: {} }
    try {
      const liveFp = await this.deps.resolveClaudeAccountFingerprint(signal)
      checkAborted(signal)
      return { pin: { fingerprint: liveFp } }
    } catch (error) {
      if (signal?.aborted) throw error
      return { error }
    }
  }

  private withAccountPins(
    config: ModelConfig,
    codexAccountPin?: { fingerprint?: string },
    claudeAccountPin?: { fingerprint?: string },
  ): ModelConfig {
    if (config.providerId === 'codex-cli' && codexAccountPin) {
      return { ...config, codexAccountPin }
    }
    if (config.providerId === 'claude-code' && claudeAccountPin) {
      return { ...config, claudeAccountPin }
    }
    return config
  }

  private async callJson(
    config: ModelConfig,
    stage: string,
    system: string,
    user: string,
    maxTokensCap: number,
    signal?: AbortSignal,
    beforeRetry?: BeforeRetry,
    verifyAssigned?: () => void,
    nuextractMode = false,
  ): Promise<string> {
    checkAborted(signal)
    verifyAssigned?.()
    // P4R4-2 + P4R7-2: Attach synchronous assignment, live config, generation, and auth-epoch
    // verification onto BOTH HTTP transports (`verifyBeforeDispatchSync`, zero awaits before `fetch`)
    // AND Claude CLI dispatch pins (`claudeAccountPin.verifySync`) so revocation/rotation during
    // async keychain reads or `claude auth status` aborts immediately before outbound dispatch.
    const basePin = config.claudeAccountPin
    const baseVerifyDispatch = config.verifyBeforeDispatchSync
    const verifySync = () => {
      checkAborted(signal)
      verifyAssigned?.()
      baseVerifyDispatch?.()
      basePin?.verifySync?.()
    }
    const dispatchConfig: ModelConfig = {
      ...config,
      verifyBeforeDispatchSync: verifySync,
      ...(config.providerId === 'claude-code'
        ? {
            claudeAccountPin: {
              get fingerprint() {
                return basePin?.fingerprint
              },
              set fingerprint(v: string | undefined) {
                if (basePin) basePin.fingerprint = v
              },
              verifySync,
            },
          }
        : {}),
    }
    const reply = await this.send(
      dispatchConfig,
      {
        stage,
        system,
        user,
        responseFormat: 'json_object',
        max_tokens: maxOutputTokens(config, maxTokensCap),
        ...(nuextractMode ? { nuextractMode: true } : {}),
      },
      signal,
      beforeRetry,
    )
    checkAborted(signal)
    return reply.text
  }

  private async suggestWindow(
    resolveConfig: () => Promise<ModelConfig>,
    windowText: string,
    instruction: string,
    recordScope: RecordScope | null,
    signal?: AbortSignal,
    verifyAssigned?: () => void,
  ): Promise<SuggestedSchema> {
    const config = await resolveConfig()
    assertNoInlineKeyLeak(windowText, config.apiKey)
    const guidance = schemaPrompt(instruction, recordScope)
    const isNuextract = config.providerId === 'vllm' && /nuextract/i.test(config.id)
    const raw = await this.callJson(
      config,
      'schema',
      isNuextract ? '' : SUGGEST_SYSTEM_INSTRUCTIONS,
      isNuextract ? `${guidance}\n\n${windowText}` : `${guidance}\n\nSource document:\n${windowText}`,
      4096,
      signal,
      async () => {
        const fresh = await resolveConfig()
        if (!sameModelConfig(fresh, config)) throw Error('connection_changed')
      },
      verifyAssigned,
      isNuextract,
    )
    const output = await parseSchemaEditOutput(raw)
    if (typeof output.template._description !== 'string' || output.template._description.trim().length === 0) {
      throw Error('invalid_model_output')
    }
    return {
      template: output.template,
      fieldDescriptions: suggestedFieldNotes(output.fieldDescriptions),
    }
  }

  private async classify(
    config: ModelConfig,
    question: { message: string; history: ChatHistory; offer?: string | null; where?: ChatWhere | null },
    signal?: AbortSignal,
    beforeRetry?: BeforeRetry,
    verifyAssigned?: () => void,
  ) {
    const raw = await this.callJson(
      config,
      'chat',
      CHAT_INTENT_INSTRUCTIONS,
      `${chatIntentPrompt(question)}\n\n(Not needed to classify the message.)`,
      512,
      signal,
      beforeRetry,
      verifyAssigned,
    )
    return (await chatIntentOf(raw)) ?? CHAT_INTENT_FALLBACK
  }

  private async answerQuestion(
    resolveConfig: () => Promise<ModelConfig>,
    source: DocumentMarkdown | null,
    question: SchemaChatQuestion,
    signal?: AbortSignal,
    verifyAssigned?: () => void,
  ): Promise<string | null> {
    const verifyRetry = (original: ModelConfig): BeforeRetry => async () => {
      const fresh = await resolveConfig()
      if (!sameModelConfig(fresh, original)) throw Error('connection_changed')
    }
    if (!source) {
      const config = await resolveConfig()
      const raw = await this.callJson(
        config,
        'chat',
        ANSWER_INSTRUCTIONS,
        `${answerPrompt(question)}\n\nSource document:\n${NO_SOURCE}`,
        4096,
        signal,
        verifyRetry(config),
        verifyAssigned,
      )
      return answerOf(raw)
    }

    if (source.markdown.length <= EXCERPT_THRESHOLD) {
      await checkStringsNoKeyLeak([source.markdown], undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
      const config = await resolveConfig()
      assertNoInlineKeyLeak(source.markdown, config.apiKey)
      const raw = await this.callJson(
        config,
        'chat',
        ANSWER_INSTRUCTIONS,
        `${answerPrompt(question)}\n\nSource document:\n${source.markdown}`,
        4096,
        signal,
        verifyRetry(config),
        verifyAssigned,
      )
      return answerOf(raw)
    }

    // Long source: answer each consecutive window and combine in order.
    // Screen the full un-windowed source together with every window so credentials
    // straddling a 48,000-character cut cannot slip past per-window screening.
    const windows = schemaSourceWindows(source.markdown)
    await checkStringsNoKeyLeak([source.markdown, ...windows], undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
    const partials: string[] = []
    for (let i = 0; i < windows.length; i++) {
      checkAborted(signal)
      const config = await resolveConfig()
      assertNoInlineKeyLeak([source.markdown, windows[i]!], config.apiKey)
      const prompt = windowAnswerPrompt(question, { index: i + 1, count: windows.length })
      const raw = await this.callJson(
        config,
        'chat',
        ANSWER_INSTRUCTIONS,
        `${prompt}\n\nSource document:\n${windows[i]!}`,
        2048,
        signal,
        verifyRetry(config),
        verifyAssigned,
      )
      const partial = windowAnswerOf(raw)
      if (partial === null) throw Error('invalid_model_output')
      partials.push(partial)
    }
    checkAborted(signal)
    const combineConfig = await resolveConfig()
    const combinedRaw = await this.callJson(
      combineConfig,
      'chat',
      ANSWER_INSTRUCTIONS,
      `${combineWindowAnswersPrompt(question)}\n\nWindow answers:\n${formatWindowAnswers(partials)}`,
      4096,
      signal,
      verifyRetry(combineConfig),
      verifyAssigned,
    )
    const combined = await answerOf(combinedRaw)
    if (combined === null) throw Error('invalid_model_output')
    return combined
  }

  async generateSchema(input: GenerateSchemaInput, signal?: AbortSignal): Promise<GenerateSchemaResult> {
    try {
      checkAborted(signal)
      const expectedSchemaTarget = input.expectedTargets && 'schema' in input.expectedTargets
        ? input.expectedTargets.schema
        : this.tryResolveEffectiveTarget('schema')
      const expectedCodexAuthEpoch = input.expectedCodexAuthEpoch ?? this.deps.getCodexAuthEpoch?.()
      const expectedClaudeAuthEpoch = input.expectedClaudeAuthEpoch ?? this.deps.getClaudeAuthEpoch?.()
      assertUuid(input.projectId)
      assertUuid(input.operationId)
      if (input.extractionSchemaId != null) assertUuid(input.extractionSchemaId)
      if (input.baseRevisionId != null) assertUuid(input.baseRevisionId)

      if (!Array.isArray(input.sourceRevisionIds) || input.sourceRevisionIds.length === 0) {
        throw Error('invalid_request')
      }
      const uniqueSources = [...new Set(input.sourceRevisionIds.map(assertUuid))]
      if (uniqueSources.length > (input.batch ? BATCH_EXTRACTION_SELECTION_LIMIT : MAX_SUGGESTION_SOURCES)) throw Error('invalid_request')

      const instruction = normalizeOptionalInstruction(input.instructions)
      let requestedScope: RecordScope | null | undefined = undefined
      if (input.recordScope !== undefined) {
        if (input.recordScope === null) requestedScope = null
        else {
          const parsed = recordScopeSchema.safeParse(input.recordScope)
          if (!parsed.success) throw Error('invalid_request')
          requestedScope = parsed.data
        }
      }

      let baseRaw: SavedSchemaDefinition | SchemaDefinition | null = input.baseDefinition ?? null
      if (!baseRaw && input.baseRevisionId && this.deps.loadSchemaRevision) {
        baseRaw = await this.deps.loadSchemaRevision(input.baseRevisionId)
      }
      const baseDefinition = baseRaw
        ? parseSchemaDefinition({ recordDescription: baseRaw.recordDescription, schemaNodes: baseRaw.schemaNodes })
        : null
      const baseRecordScope: RecordScope | null =
        baseRaw && 'recordScope' in baseRaw ? baseRaw.recordScope : null
      const effectiveRecordScope: RecordScope | null =
        requestedScope !== undefined ? requestedScope : baseRecordScope

      const genUserStrings = collectChatInputStrings(instruction, [], null, baseDefinition)
      await checkStringsNoKeyLeak(genUserStrings, undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
      const { target, config: initialConfig } = await this.loadVerifiedConfig(
        'schema',
        expectedSchemaTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        input.expectedCredentialGenerations,
      )
      if (input.expectedSchemaConfig && !sameModelConfig(initialConfig, input.expectedSchemaConfig)) {
        throw Error('connection_changed')
      }
      assertNoInlineKeyLeak(genUserStrings, initialConfig.apiKey)
      const codexAccountPin: { fingerprint?: string } | undefined = initialConfig.providerId === 'codex-cli'
        ? { ...(input.expectedCodexAccountFingerprint ? { fingerprint: input.expectedCodexAccountFingerprint } : {}) }
        : undefined
      const claudeAccountPin = await this.pinClaudeAccount(
        initialConfig.providerId === 'claude-code',
        input.expectedClaudeAccountFingerprint,
        signal,
      )
      this.assertCredentialGenerations(input.expectedCredentialGenerations)
      this.assertProviderEpochs(initialConfig.providerId, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
      const verifySchemaAssigned = () =>
        this.assertTargetAssigned(
          'schema',
          expectedSchemaTarget,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          initialConfig,
          input.expectedCredentialGenerations,
        )
      const resolveSchemaConfig = async (): Promise<ModelConfig> => {
        const { config } = await this.loadVerifiedConfig(
          'schema',
          expectedSchemaTarget,
          signal,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          input.expectedCredentialGenerations,
        )
        if (!sameModelConfig(config, initialConfig)) throw Error('connection_changed')
        assertNoInlineKeyLeak(genUserStrings, config.apiKey)
        return this.withAccountPins(config, codexAccountPin, claudeAccountPin)
      }

      const load = async (id: string) => {
        checkAborted(signal)
        const doc = await this.deps.documentMarkdown(id)
        if (!doc || typeof doc.markdown !== 'string' || !doc.markdown.trim()) throw Error('invalid_source')
        return { markdown: doc.markdown, windows: schemaSourceWindows(doc.markdown) }
      }
      // Screen the entire selection, including secrets spanning window boundaries,
      // before dispatch. Keep only a digest per document for large batch selections.
      const loaded: Array<Awaited<ReturnType<typeof load>> | { id: string; hash: string }> = []
      const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex')
      for (const id of uniqueSources) {
        const doc = await load(id)
        const texts = [doc.markdown, ...doc.windows]
        await checkStringsNoKeyLeak(texts, initialConfig.apiKey, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
        loaded.push(input.batch ? { id, hash: digest(doc.markdown) } : doc)
      }

      const convert = (suggested: SuggestedSchema) => {
        try {
          return templateToSchemaDefinition(suggested.template, suggested.fieldDescriptions)
        } catch {
          throw Error('invalid_model_output')
        }
      }
      const batchDefinition = async (suggested: SuggestedSchema) => {
        let schema: SchemaDefinition
        try { schema = parseBatchSuggestionDefinition(convert(suggested)) }
        catch { throw Error('invalid_model_output') }
        const strings: string[] = []
        collectSchemaUserStrings(schema, strings)
        await checkStringsNoKeyLeak(strings, initialConfig.apiKey, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
        return schema
      }
      // Studio reduces validated definitions for batches. Interactive generation
      // uses the compact template representation until the final suggestion.
      const combine = async <T>(normalize: (raw: SuggestedSchema) => Promise<T>, empty?: (s: T) => boolean) => {
        const suggest = async (text: string, guidance: string) => normalize(
          await this.suggestWindow(resolveSchemaConfig, text, guidance, effectiveRecordScope, signal, verifySchemaAssigned),
        )
        const perDocument: T[] = []
        for (const entry of loaded) {
          checkAborted(signal)
          const doc = 'id' in entry ? await load(entry.id) : entry
          if ('hash' in entry && digest(doc.markdown) !== entry.hash) throw Error('invalid_source')
          const windowSuggestions: T[] = []
          for (const text of doc.windows) {
            windowSuggestions.push(await suggest(text, input.batch ? SOURCE_SUGGESTION_INSTRUCTION : instruction))
          }
          perDocument.push(await reduceSchemas(
            windowSuggestions.map((schema, idx) => ({ label: `WINDOW ${idx + 1}`, schema })),
            text => suggest(text, windowUnionInstruction(effectiveRecordScope)),
          ))
        }
        if (perDocument.length > 1) input.batch?.merging()
        return reduceSchemas(
          perDocument.map((schema, idx) => ({ label: `DOCUMENT ${idx + 1}`, schema })),
          async (text, _step, group) => (empty && group.find(empty)) ?? suggest(text, BATCH_MERGE_INSTRUCTION),
        )
      }
      const definition = input.batch
        ? await combine(batchDefinition, schema => schema.schemaNodes.length === 0)
        : convert(await combine(async raw => raw))

      const finalDefinition = baseDefinition
        ? preserveFromBase(definition, baseDefinition)
        : { ...definition, schemaNodes: withUniqueNodeIds(definition.schemaNodes) }

      const saved: SavedSchemaDefinition = {
        ...finalDefinition,
        recordScope: effectiveRecordScope,
      }
      const summary = summarizeSchemaRevision(
        baseDefinition ? { ...baseDefinition, recordScope: baseRecordScope } : null,
        saved,
      )
      return {
        definition: saved,
        summary,
        sourceCoverage: { complete: true },
        target,
      }
    } catch (error) {
      mapError(error, signal)
    }
  }

  async schemaChat(input: SchemaChatInput, signal?: AbortSignal): Promise<SchemaChatResponse> {
    try {
      checkAborted(signal)
      const expectedChatTarget = input.expectedTargets && 'chat' in input.expectedTargets
        ? input.expectedTargets.chat
        : this.tryResolveEffectiveTarget('chat')
      const expectedSchemaTarget = input.expectedTargets && 'schema' in input.expectedTargets
        ? input.expectedTargets.schema
        : this.tryResolveEffectiveTarget('schema')
      const expectedExtractTarget = input.expectedTargets && 'extract' in input.expectedTargets
        ? input.expectedTargets.extract
        : this.tryResolveEffectiveTarget('extract')
      const expectedReasoningTarget = input.expectedTargets && 'reasoning' in input.expectedTargets
        ? input.expectedTargets.reasoning
        : expectedExtractTarget
      const expectedCodexAuthEpoch = input.expectedCodexAuthEpoch ?? this.deps.getCodexAuthEpoch?.()
      const expectedClaudeAuthEpoch = input.expectedClaudeAuthEpoch ?? this.deps.getClaudeAuthEpoch?.()
      assertUuid(input.projectId)
      assertUuid(input.operationId)
      if (input.activeSourceRevisionId != null) assertUuid(input.activeSourceRevisionId)
      const message = normalizeRequiredMessage(input.message)
      const history = normalizeHistory(input.history)
      const offer = normalizeOffer(input.offer)
      const where = input.where !== undefined
        ? normalizeWhere(input.where)
        : input.hasExtraction !== undefined
          ? { view: input.hasExtraction ? 'results' as const : (input.currentSchema ? 'template' as const : 'chat' as const), results: Boolean(input.hasExtraction) }
          : null

      const currentSchema = input.currentSchema
        ? parseSchemaDefinition({
            recordDescription: input.currentSchema.recordDescription,
            schemaNodes: input.currentSchema.schemaNodes,
          })
        : null

      const chatUserStrings = collectChatInputStrings(message, history, offer, currentSchema)
      await checkStringsNoKeyLeak(chatUserStrings, undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)

      const { target, config } = await this.loadVerifiedConfig(
        'chat',
        expectedChatTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        input.expectedCredentialGenerations,
      )
      if (input.expectedChatConfig && !sameModelConfig(config, input.expectedChatConfig)) {
        throw Error('connection_changed')
      }
      assertNoInlineKeyLeak(chatUserStrings, config.apiKey)
      const initialSchemaConfig = input.expectedSchemaConfig
        ?? (expectedSchemaTarget ? this.deps.snapshotConnection?.(expectedSchemaTarget) : undefined)
        ?? (expectedSchemaTarget && expectedSchemaTarget.id === target.id ? config : undefined)
      const initialExtractConfig = input.expectedExtractConfig
        ?? (expectedExtractTarget ? this.deps.snapshotConnection?.(expectedExtractTarget) : undefined)
        ?? (expectedExtractTarget && expectedExtractTarget.id === target.id ? config : undefined)
      const initialReasoningConfig = input.expectedReasoningConfig
        ?? (expectedReasoningTarget ? this.deps.snapshotConnection?.(expectedReasoningTarget) : undefined)
        ?? (expectedReasoningTarget && expectedReasoningTarget.id === target.id ? config : undefined)
      const codexAccountPin: { fingerprint?: string } | undefined = config.providerId === 'codex-cli' ? {} : undefined
      let claudeAccountPin: { fingerprint?: string } | undefined
      let preClaudeAuthError: unknown
      if (config.providerId === 'claude-code') {
        claudeAccountPin = await this.pinClaudeAccount(true, input.expectedClaudeAccountFingerprint, signal)
      } else {
        const preClaude = await this.tryPinClaudeAccount(
          expectedSchemaTarget?.provider === 'claude-code' ||
            expectedExtractTarget?.provider === 'claude-code' ||
            expectedReasoningTarget?.provider === 'claude-code',
          input.expectedClaudeAccountFingerprint,
          signal,
          input.expectedClaudePreAuthFailed,
          input.expectedClaudePreAuthError,
        )
        claudeAccountPin = preClaude.pin
        preClaudeAuthError = preClaude.error
      }
      this.assertCredentialGenerations(input.expectedCredentialGenerations)
      this.assertProviderEpochs(config.providerId, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
      const pinnedChatConfig = this.withAccountPins(config, codexAccountPin, claudeAccountPin)
      const verifyChatAssigned = () =>
        this.assertTargetAssigned(
          'chat',
          expectedChatTarget,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          config,
          input.expectedCredentialGenerations,
        )

      const { intent, focus } = await this.classify(
        pinnedChatConfig,
        { message, history, offer, where },
        signal,
        this.verifySameConfigForRetry(
          'chat',
          expectedChatTarget,
          config,
          signal,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          input.expectedCredentialGenerations,
        ),
        verifyChatAssigned,
      )
      if (intent === 'edit' || (intent === 'correct' && !where?.results)) {
        return { kind: 'instruction' }
      }
      if (intent === 'none') {
        return { kind: 'none' }
      }
      if (intent !== 'question') {
        this.assertCredentialGenerations(input.expectedCredentialGenerations)
        const mintsExtract = (intent === 'confirm' || intent === 'extract') && Boolean(this.deps.mintExtractToken)
        const mintsGenerate = (intent === 'confirm' || intent === 'generate') && Boolean(this.deps.mintGenerateToken)
        const mintsCorrect = intent === 'correct' && Boolean(this.deps.mintCorrectionToken)
        const tokenNeedsClaude =
          (mintsExtract && (expectedExtractTarget?.provider === 'claude-code' || expectedReasoningTarget?.provider === 'claude-code')) ||
          (mintsGenerate && expectedSchemaTarget?.provider === 'claude-code') ||
          (mintsCorrect && (target.provider === 'claude-code' || expectedSchemaTarget?.provider === 'claude-code'))
        if (tokenNeedsClaude && this.deps.resolveClaudeAccountFingerprint && !claudeAccountPin?.fingerprint) {
          // P4R3-3: Refuse Claude-dependent continuation tokens when eager pre-classification auth did not
          // establish a verified fingerprint (never late-pin an account that only appeared after classify).
          throw preClaudeAuthError ?? Error('provider_unavailable')
        }
        return {
          kind: 'requested',
          action: intent,
          focus,
          ...(mintsCorrect && this.deps.mintCorrectionToken
            ? {
                correctionToken: this.deps.mintCorrectionToken({
                  target,
                  config,
                  ...(expectedSchemaTarget !== undefined ? { schemaTarget: expectedSchemaTarget } : {}),
                  ...(initialSchemaConfig ? { schemaConfig: initialSchemaConfig } : {}),
                  ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                  ...(codexAccountPin?.fingerprint ? { codexAccountFingerprint: codexAccountPin.fingerprint } : {}),
                  ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                  ...(claudeAccountPin?.fingerprint ? { claudeAccountFingerprint: claudeAccountPin.fingerprint } : {}),
                }),
              }
            : {}),
          ...(mintsGenerate && this.deps.mintGenerateToken
            ? {
                generateToken: this.deps.mintGenerateToken({
                  ...(expectedSchemaTarget !== undefined ? { schemaTarget: expectedSchemaTarget } : {}),
                  ...(initialSchemaConfig ? { schemaConfig: initialSchemaConfig } : {}),
                  ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                  ...(codexAccountPin?.fingerprint ? { codexAccountFingerprint: codexAccountPin.fingerprint } : {}),
                  ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                  ...(claudeAccountPin?.fingerprint ? { claudeAccountFingerprint: claudeAccountPin.fingerprint } : {}),
                }),
              }
            : {}),
          ...(mintsExtract && this.deps.mintExtractToken
            ? {
                extractToken: this.deps.mintExtractToken({
                  ...(expectedExtractTarget !== undefined ? { extractTarget: expectedExtractTarget } : {}),
                  ...(initialExtractConfig ? { extractConfig: initialExtractConfig } : {}),
                  ...(expectedReasoningTarget !== undefined ? { reasoningTarget: expectedReasoningTarget } : {}),
                  ...(initialReasoningConfig ? { reasoningConfig: initialReasoningConfig } : {}),
                  ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                  ...(codexAccountPin?.fingerprint ? { codexAccountFingerprint: codexAccountPin.fingerprint } : {}),
                  ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                  ...(claudeAccountPin?.fingerprint ? { claudeAccountFingerprint: claudeAccountPin.fingerprint } : {}),
                }),
              }
            : {}),
        }
      }

      let source: DocumentMarkdown | null = null
      if (input.activeSourceRevisionId) {
        checkAborted(signal)
        source = await this.deps.documentMarkdown(input.activeSourceRevisionId)
      }
      const question: SchemaChatQuestion = {
        message,
        context: currentSchema ? schemaChatContext(currentSchema) : null,
        history,
        offer,
        where,
      }
      const answer = await this.answerQuestion(
        async () => {
          const { config: fresh } = await this.loadVerifiedConfig(
            'chat',
            expectedChatTarget,
            signal,
            expectedCodexAuthEpoch,
            expectedClaudeAuthEpoch,
            input.expectedCredentialGenerations,
          )
          if (!sameModelConfig(fresh, config)) throw Error('connection_changed')
          assertNoInlineKeyLeak(chatUserStrings, fresh.apiKey)
          return this.withAccountPins(fresh, codexAccountPin, claudeAccountPin)
        },
        source,
        question,
        signal,
        verifyChatAssigned,
      )
      if (answer === null) throw Error('invalid_model_output')
      return { kind: 'answer', answer }
    } catch (error) {
      mapError(error, signal)
    }
  }

  async editSchema(input: EditSchemaInput, signal?: AbortSignal): Promise<SchemaEditResponse> {
    try {
      checkAborted(signal)
      const expectedChatTarget = !input.direct
        ? (input.expectedTargets && 'chat' in input.expectedTargets
          ? input.expectedTargets.chat
          : this.tryResolveEffectiveTarget('chat'))
        : undefined
      const expectedSchemaTarget = input.expectedTargets && 'schema' in input.expectedTargets
        ? input.expectedTargets.schema
        : this.tryResolveEffectiveTarget('schema')
      const expectedExtractTarget = !input.direct
        ? (input.expectedTargets && 'extract' in input.expectedTargets
          ? input.expectedTargets.extract
          : this.tryResolveEffectiveTarget('extract'))
        : undefined
      const expectedReasoningTarget = !input.direct
        ? (input.expectedTargets && 'reasoning' in input.expectedTargets
          ? input.expectedTargets.reasoning
          : expectedExtractTarget)
        : undefined
      const expectedCodexAuthEpoch = input.expectedCodexAuthEpoch ?? this.deps.getCodexAuthEpoch?.()
      const expectedClaudeAuthEpoch = input.expectedClaudeAuthEpoch ?? this.deps.getClaudeAuthEpoch?.()
      assertUuid(input.projectId)
      assertUuid(input.operationId)
      if (input.activeSourceRevisionId != null) assertUuid(input.activeSourceRevisionId)
      const instruction = normalizeRequiredMessage(input.instruction)
      const history = normalizeHistory(input.history)
      const offer = normalizeOffer(input.offer)
      const where = normalizeWhere(input.where)

      let definition: SchemaDefinition
      try {
        definition = parseSchemaDefinition({
          recordDescription: input.currentSchema.recordDescription,
          schemaNodes: input.currentSchema.schemaNodes,
        })
      } catch {
        throw Error('invalid_request')
      }

      const duplicates = duplicateFieldKeys(enumerateFieldPaths(definition.schemaNodes))
      if (duplicates.length) {
        return { status: 'refused', message: `Duplicate field paths: ${duplicates.join(', ')}` }
      }

      const editUserStrings = collectChatInputStrings(instruction, history, offer, definition)
      await checkStringsNoKeyLeak(editUserStrings, undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)

      let sourceLoaded = false
      let source: DocumentMarkdown | null = null
      const loadSource = async (): Promise<DocumentMarkdown | null> => {
        if (!sourceLoaded) {
          sourceLoaded = true
          if (input.activeSourceRevisionId) {
            checkAborted(signal)
            source = await this.deps.documentMarkdown(input.activeSourceRevisionId)
          }
        }
        return source
      }

      let initialSchemaConfig: ModelConfig | undefined = input.expectedSchemaConfig
        ?? (expectedSchemaTarget ? this.deps.snapshotConnection?.(expectedSchemaTarget) : undefined)
      let initialExtractConfig: ModelConfig | undefined = input.expectedExtractConfig
        ?? (expectedExtractTarget ? this.deps.snapshotConnection?.(expectedExtractTarget) : undefined)
      let initialReasoningConfig: ModelConfig | undefined = input.expectedReasoningConfig
        ?? (expectedReasoningTarget ? this.deps.snapshotConnection?.(expectedReasoningTarget) : undefined)
      let sharedCodexPin: { fingerprint?: string } | undefined = input.expectedCodexAccountFingerprint
        ? { fingerprint: input.expectedCodexAccountFingerprint }
        : undefined
      let sharedClaudePin: { fingerprint?: string } | undefined = input.expectedClaudeAccountFingerprint
        ? { fingerprint: input.expectedClaudeAccountFingerprint }
        : undefined
      let preClaudeAuthError: unknown
      if (!input.direct) {
        const { target: chatTarget, config: chatConfig } = await this.loadVerifiedConfig(
          'chat',
          expectedChatTarget,
          signal,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          input.expectedCredentialGenerations,
        )
        if (input.expectedChatConfig && !sameModelConfig(chatConfig, input.expectedChatConfig)) {
          throw Error('connection_changed')
        }
        const chatCodexPin: { fingerprint?: string } | undefined = chatConfig.providerId === 'codex-cli'
          ? (sharedCodexPin ?? {})
          : undefined
        let chatClaudePin: { fingerprint?: string } | undefined
        if (chatConfig.providerId === 'claude-code') {
          chatClaudePin = await this.pinClaudeAccount(true, sharedClaudePin?.fingerprint, signal)
        } else {
          const preClaude = await this.tryPinClaudeAccount(
            expectedSchemaTarget?.provider === 'claude-code' ||
              expectedExtractTarget?.provider === 'claude-code' ||
              expectedReasoningTarget?.provider === 'claude-code',
            sharedClaudePin?.fingerprint,
            signal,
            input.expectedClaudePreAuthFailed,
            input.expectedClaudePreAuthError,
          )
          chatClaudePin = preClaude.pin
          preClaudeAuthError = preClaude.error
        }
        if (chatClaudePin) sharedClaudePin = chatClaudePin
        this.assertCredentialGenerations(input.expectedCredentialGenerations)
        this.assertProviderEpochs(chatConfig.providerId, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
        // Pin pre-classification Schema & Extract configs (including distinct-provider keychain snapshots and CLI
        // account pins) so rotation or account switches during classification abort before dispatching edit/extract.
        if (expectedSchemaTarget && expectedSchemaTarget.id === chatTarget.id && !initialSchemaConfig) {
          initialSchemaConfig = chatConfig
        }
        if (expectedExtractTarget && expectedExtractTarget.id === chatTarget.id && !initialExtractConfig) {
          initialExtractConfig = chatConfig
        }
        if (expectedReasoningTarget && expectedReasoningTarget.id === chatTarget.id && !initialReasoningConfig) {
          initialReasoningConfig = chatConfig
        }
        if (expectedSchemaTarget?.provider === 'codex-cli' && chatCodexPin) {
          sharedCodexPin = chatCodexPin
        }
        assertNoInlineKeyLeak(editUserStrings, chatConfig.apiKey)
        const verifyChatAssigned = () =>
          this.assertTargetAssigned(
            'chat',
            expectedChatTarget,
            expectedCodexAuthEpoch,
            expectedClaudeAuthEpoch,
            chatConfig,
            input.expectedCredentialGenerations,
          )

        const question: SchemaChatQuestion = {
          message: instruction,
          context: schemaChatContext(definition),
          history,
          offer,
          where,
        }
        const { intent, focus } = await this.classify(
          this.withAccountPins(chatConfig, chatCodexPin, chatClaudePin),
          question,
          signal,
          this.verifySameConfigForRetry(
            'chat',
            expectedChatTarget,
            chatConfig,
            signal,
            expectedCodexAuthEpoch,
            expectedClaudeAuthEpoch,
            input.expectedCredentialGenerations,
          ),
          verifyChatAssigned,
        )
        if (intent === 'none') return { status: 'declined' }
        if (intent === 'generate' || intent === 'extract' || intent === 'confirm') {
          this.assertCredentialGenerations(input.expectedCredentialGenerations)
          const mintsGenerate = (intent === 'confirm' || intent === 'generate') && Boolean(this.deps.mintGenerateToken)
          const mintsExtract = (intent === 'confirm' || intent === 'extract') && Boolean(this.deps.mintExtractToken)
          const tokenNeedsClaude =
            (mintsGenerate && expectedSchemaTarget?.provider === 'claude-code') ||
            (mintsExtract && (expectedExtractTarget?.provider === 'claude-code' || expectedReasoningTarget?.provider === 'claude-code'))
          if (tokenNeedsClaude && this.deps.resolveClaudeAccountFingerprint && !sharedClaudePin?.fingerprint) {
            // P4R3-3: Refuse Claude-dependent continuation tokens when eager pre-classification auth failed.
            throw preClaudeAuthError ?? Error('provider_unavailable')
          }
          return {
            status: 'requested',
            action: intent,
            focus,
            ...(mintsGenerate && this.deps.mintGenerateToken
              ? {
                  generateToken: this.deps.mintGenerateToken({
                    ...(expectedSchemaTarget !== undefined ? { schemaTarget: expectedSchemaTarget } : {}),
                    ...(initialSchemaConfig ? { schemaConfig: initialSchemaConfig } : {}),
                    ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                    ...(chatCodexPin?.fingerprint ? { codexAccountFingerprint: chatCodexPin.fingerprint } : {}),
                    ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                    ...(sharedClaudePin?.fingerprint ? { claudeAccountFingerprint: sharedClaudePin.fingerprint } : {}),
                  }),
                }
              : {}),
            ...(mintsExtract && this.deps.mintExtractToken
              ? {
                  extractToken: this.deps.mintExtractToken({
                    ...(expectedExtractTarget !== undefined ? { extractTarget: expectedExtractTarget } : {}),
                    ...(initialExtractConfig ? { extractConfig: initialExtractConfig } : {}),
                    ...(expectedReasoningTarget !== undefined ? { reasoningTarget: expectedReasoningTarget } : {}),
                    ...(initialReasoningConfig ? { reasoningConfig: initialReasoningConfig } : {}),
                    ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                    ...(chatCodexPin?.fingerprint ? { codexAccountFingerprint: chatCodexPin.fingerprint } : {}),
                    ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                    ...(sharedClaudePin?.fingerprint ? { claudeAccountFingerprint: sharedClaudePin.fingerprint } : {}),
                  }),
                }
              : {}),
          }
        }
        if (intent === 'correct' && where?.results) {
          this.assertCredentialGenerations(input.expectedCredentialGenerations)
          if (
            this.deps.mintCorrectionToken &&
            (chatTarget.provider === 'claude-code' || expectedSchemaTarget?.provider === 'claude-code') &&
            this.deps.resolveClaudeAccountFingerprint &&
            !sharedClaudePin?.fingerprint
          ) {
            // P4R3-3: Refuse Claude-dependent continuation token when eager pre-classification auth failed.
            throw preClaudeAuthError ?? Error('provider_unavailable')
          }
          return {
            status: 'requested',
            action: 'correct',
            focus: null,
            ...(this.deps.mintCorrectionToken
              ? {
                  correctionToken: this.deps.mintCorrectionToken({
                    target: chatTarget,
                    config: chatConfig,
                    ...(expectedSchemaTarget !== undefined ? { schemaTarget: expectedSchemaTarget } : {}),
                    ...(initialSchemaConfig ? { schemaConfig: initialSchemaConfig } : {}),
                    ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
                    ...(chatCodexPin?.fingerprint ? { codexAccountFingerprint: chatCodexPin.fingerprint } : {}),
                    ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
                    ...(sharedClaudePin?.fingerprint ? { claudeAccountFingerprint: sharedClaudePin.fingerprint } : {}),
                  }),
                }
              : {}),
          }
        }
        if (intent === 'question') {
          const answer = await this.answerQuestion(
            async () => {
              const { config: fresh } = await this.loadVerifiedConfig(
                'chat',
                expectedChatTarget,
                signal,
                expectedCodexAuthEpoch,
                expectedClaudeAuthEpoch,
                input.expectedCredentialGenerations,
              )
              if (!sameModelConfig(fresh, chatConfig)) throw Error('connection_changed')
              assertNoInlineKeyLeak(editUserStrings, fresh.apiKey)
              return this.withAccountPins(fresh, chatCodexPin, chatClaudePin)
            },
            await loadSource(),
            question,
            signal,
            verifyChatAssigned,
          )
          if (answer === null) throw Error('invalid_model_output')
          return { status: 'answered', answer }
        }
        if (intent !== 'edit' && intent !== 'correct') {
          throw Error('invalid_model_output')
        }
      }

      // Always verify that the schema target and CLI auth epochs pinned at invocation are still current before schema-edit.
      this.assertCredentialGenerations(input.expectedCredentialGenerations)
      this.assertExpectedTarget('schema', expectedSchemaTarget)
      this.assertProviderEpochs(expectedSchemaTarget?.provider, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
      const editSource = await loadSource()
      const sourceText = editSource
        ? schemaSourceExcerpts(editSource.markdown, editSource.pageSpans).text
        : NO_EDIT_SOURCE
      if (editSource) {
        await checkStringsNoKeyLeak([editSource.markdown, sourceText], undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
      }
      const { config: schemaConfig } = await this.loadVerifiedConfig(
        'schema',
        expectedSchemaTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        input.expectedCredentialGenerations,
      )
      if (initialSchemaConfig && !sameModelConfig(schemaConfig, initialSchemaConfig)) {
        throw Error('connection_changed')
      }
      assertNoInlineKeyLeak(editSource ? [...editUserStrings, editSource.markdown, sourceText] : editUserStrings, schemaConfig.apiKey)
      const schemaCodexPin: { fingerprint?: string } | undefined = schemaConfig.providerId === 'codex-cli'
        ? (sharedCodexPin ?? (input.expectedCodexAccountFingerprint ? { fingerprint: input.expectedCodexAccountFingerprint } : {}))
        : undefined
      if (
        !input.direct &&
        schemaConfig.providerId === 'claude-code' &&
        this.deps.resolveClaudeAccountFingerprint &&
        !sharedClaudePin?.fingerprint
      ) {
        // P4R3-3: Refuse late-pinning Claude Schema edit when eager pre-classification auth failed.
        throw preClaudeAuthError ?? Error('provider_unavailable')
      }
      const schemaClaudePin = await this.pinClaudeAccount(
        schemaConfig.providerId === 'claude-code',
        sharedClaudePin?.fingerprint ?? input.expectedClaudeAccountFingerprint,
        signal,
      )
      this.assertCredentialGenerations(input.expectedCredentialGenerations)
      this.assertProviderEpochs(schemaConfig.providerId, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
      const guidance = schemaEditPrompt(schemaRevisionInstruction(definition, instruction, history))
      let raw: string
      try {
        raw = await this.callJson(
          this.withAccountPins(schemaConfig, schemaCodexPin, schemaClaudePin),
          'schema-edit',
          EDIT_SYSTEM_INSTRUCTIONS,
          `${guidance}\n\nSource document:\n${sourceText}`,
          4096,
          signal,
          this.verifySameConfigForRetry(
            'schema',
            expectedSchemaTarget,
            schemaConfig,
            signal,
            expectedCodexAuthEpoch,
            expectedClaudeAuthEpoch,
            input.expectedCredentialGenerations,
          ),
          () =>
            this.assertTargetAssigned(
              'schema',
              expectedSchemaTarget,
              expectedCodexAuthEpoch,
              expectedClaudeAuthEpoch,
              schemaConfig,
              input.expectedCredentialGenerations,
            ),
        )
      } catch (error) {
        if (!signal?.aborted && error instanceof Error && error.message === 'incompatible_schema') {
          return SCHEMA_EDIT_FAILED
        }
        throw error
      }

      let output: { template: Record<string, unknown>; fieldDescriptions?: unknown }
      try {
        output = await parseSchemaEditOutput(raw)
        if (typeof output.template._description !== 'string' || output.template._description.trim().length === 0) {
          return SCHEMA_EDIT_FAILED
        }
      } catch {
        return SCHEMA_EDIT_FAILED
      }

      return buildSchemaEditProposal(definition, output.template, output.fieldDescriptions)
    } catch (error) {
      mapError(error, signal)
    }
  }

  async proposeCorrections(input: ProposeCorrectionsInput, signal?: AbortSignal): Promise<ResultCorrectionResponse> {
    try {
      checkAborted(signal)
      const expectedChatTarget = input.expectedTargets && 'chat' in input.expectedTargets
        ? input.expectedTargets.chat
        : this.tryResolveEffectiveTarget('chat')
      const expectedSchemaTarget = input.expectedTargets && 'schema' in input.expectedTargets
        ? input.expectedTargets.schema
        : this.tryResolveEffectiveTarget('schema')
      const expectedCodexAuthEpoch = input.expectedCodexAuthEpoch ?? this.deps.getCodexAuthEpoch?.()
      const expectedClaudeAuthEpoch = input.expectedClaudeAuthEpoch ?? this.deps.getClaudeAuthEpoch?.()
      assertUuid(input.projectId)
      assertUuid(input.operationId)
      if (typeof input.extractionId !== 'string' || !input.extractionId.trim()) throw Error('invalid_request')
      const instruction = normalizeRequiredMessage(input.instruction)
      const history = normalizeHistory(input.history)
      let view: ChatView | null = null
      if (input.view != null) {
        const parsed = chatViewSchema.safeParse(input.view)
        if (!parsed.success) throw Error('invalid_request')
        view = parsed.data
      }

      const initialUserStrings = collectChatInputStrings(instruction, history, null, null)
      await checkStringsNoKeyLeak(initialUserStrings, undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)

      const { target: chatTarget, config: initialConfig } = await this.loadVerifiedConfig(
        'chat',
        expectedChatTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        input.expectedCredentialGenerations,
      )
      if (input.expectedChatConfig && !sameModelConfig(initialConfig, input.expectedChatConfig)) {
        throw Error('connection_changed')
      }
      const pinnedSchemaConfig = input.expectedSchemaConfig
        ?? (expectedSchemaTarget ? this.deps.snapshotConnection?.(expectedSchemaTarget) : undefined)
        ?? (expectedSchemaTarget && expectedSchemaTarget.id === chatTarget.id ? initialConfig : undefined)
      const codexAccountPin: { fingerprint?: string } | undefined = initialConfig.providerId === 'codex-cli'
        ? { ...(input.expectedCodexAccountFingerprint ? { fingerprint: input.expectedCodexAccountFingerprint } : {}) }
        : undefined
      let claudeAccountPin: { fingerprint?: string } | undefined
      let preClaudeAuthError: unknown
      if (initialConfig.providerId === 'claude-code') {
        claudeAccountPin = await this.pinClaudeAccount(true, input.expectedClaudeAccountFingerprint, signal)
      } else {
        const preClaude = await this.tryPinClaudeAccount(
          expectedSchemaTarget?.provider === 'claude-code',
          input.expectedClaudeAccountFingerprint,
          signal,
          input.expectedClaudePreAuthFailed,
          input.expectedClaudePreAuthError,
        )
        claudeAccountPin = preClaude.pin
        preClaudeAuthError = preClaude.error
      }
      this.assertCredentialGenerations(input.expectedCredentialGenerations)
      this.assertProviderEpochs(initialConfig.providerId, expectedCodexAuthEpoch, expectedClaudeAuthEpoch)
      assertNoInlineKeyLeak(initialUserStrings, initialConfig.apiKey)

      checkAborted(signal)
      const loaded = await this.deps.loadExtraction(input.extractionId, input.snapshotVersion)
      const table = valueTable(loaded.values)
      const guidance = resultCorrectionPrompt(table, { message: instruction, history, view })
      const sourceText = schemaSourceExcerpts(loaded.markdown).text

      // Screen ONLY user/extracted inputs + full source & excerpt (never static prompt boilerplate) BEFORE
      // verifying/loading the final Chat connection so dummy local API keys like "test" never
      // false-positive on prompt prose and no async keychain scan runs between loadVerifiedConfig and sending.
      const correctionUserStrings = [...collectCorrectionUserStrings(instruction, history, loaded), loaded.markdown, sourceText]
      await checkStringsNoKeyLeak(correctionUserStrings, undefined, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)
      const { config } = await this.loadVerifiedConfig(
        'chat',
        expectedChatTarget,
        signal,
        expectedCodexAuthEpoch,
        expectedClaudeAuthEpoch,
        input.expectedCredentialGenerations,
      )
      if (!sameModelConfig(config, initialConfig)) throw Error('connection_changed')
      assertNoInlineKeyLeak(correctionUserStrings, config.apiKey)
      const raw = await this.callJson(
        this.withAccountPins(config, codexAccountPin, claudeAccountPin),
        'result-correction',
        RESULT_CORRECTION_INSTRUCTIONS,
        `${guidance}\n\nSource document:\n${sourceText}`,
        4096,
        signal,
        this.verifySameConfigForRetry(
          'chat',
          expectedChatTarget,
          config,
          signal,
          expectedCodexAuthEpoch,
          expectedClaudeAuthEpoch,
          input.expectedCredentialGenerations,
        ),
        () =>
          this.assertTargetAssigned(
            'chat',
            expectedChatTarget,
            expectedCodexAuthEpoch,
            expectedClaudeAuthEpoch,
            initialConfig,
            input.expectedCredentialGenerations,
          ),
      )
      const proposal = await correctionProposalOf(raw, loaded, table, instruction)
      const effectiveAccountFp = codexAccountPin?.fingerprint ?? input.expectedCodexAccountFingerprint
      const effectiveClaudeFp = claudeAccountPin?.fingerprint ?? input.expectedClaudeAccountFingerprint
      const finalizeProposal = (res: ResultCorrectionProposal): ResultCorrectionResponse => {
        const sanitized: ResultCorrectionProposal = {
          ...res,
          reply: typeof res.reply === 'string' ? res.reply.toWellFormed() : res.reply,
          ...(typeof res.templateChange === 'string' ? { templateChange: res.templateChange.toWellFormed() } : {}),
          ...(typeof res.rerun === 'string' ? { rerun: res.rerun.toWellFormed() } : {}),
        }
        const hasTemplateChange = typeof sanitized.templateChange === 'string' && sanitized.templateChange.trim().length > 0
        if (!hasTemplateChange || !this.deps.mintEditToken) return sanitized
        this.assertCredentialGenerations(input.expectedCredentialGenerations)
        if (
          expectedSchemaTarget?.provider === 'claude-code' &&
          this.deps.resolveClaudeAccountFingerprint &&
          !effectiveClaudeFp
        ) {
          // P4R3-3: Refuse Claude editToken when eager pre-call auth failed.
          throw preClaudeAuthError ?? Error('provider_unavailable')
        }
        return {
          ...sanitized,
          editToken: this.deps.mintEditToken({
            ...(expectedSchemaTarget !== undefined ? { schemaTarget: expectedSchemaTarget } : {}),
            ...(pinnedSchemaConfig ? { schemaConfig: pinnedSchemaConfig } : {}),
            ...(expectedCodexAuthEpoch !== undefined ? { codexAuthEpoch: expectedCodexAuthEpoch } : {}),
            ...(effectiveAccountFp ? { codexAccountFingerprint: effectiveAccountFp } : {}),
            ...(expectedClaudeAuthEpoch !== undefined ? { claudeAuthEpoch: expectedClaudeAuthEpoch } : {}),
            ...(effectiveClaudeFp ? { claudeAccountFingerprint: effectiveClaudeFp } : {}),
          }),
        }
      }
      const cellLockedIds = new Set(
        loaded.values
          .filter((value) => Boolean(value.hasCellDecisions || value.editedCells?.length))
          .map((value) => value.id),
      )
      if (!proposal.corrections.length) return finalizeProposal(proposal)

      // Screen model-proposed EDITED values so credentials or auth URLs cannot enter SQLite via Save.
      const allProposedValueStrings: string[] = []
      const proposedStringsByIndex = new Map<number, string[]>()
      for (let i = 0; i < proposal.corrections.length; i++) {
        const c = proposal.corrections[i]!
        if (c.action === 'EDITED') {
          const vals: string[] = []
          collectValueStrings(c.value, vals)
          if (vals.length) {
            proposedStringsByIndex.set(i, vals)
            allProposedValueStrings.push(...vals)
          }
        }
      }
      const anyProposedSecret = allProposedValueStrings.length > 0 && await hasKeyLeakInStrings(
        allProposedValueStrings,
        config.apiKey,
        this.deps.containsActiveSecret,
        this.deps.containsAnySecretIn,
      )

      const kept = []
      const extraDropped: string[] = []
      for (let i = 0; i < proposal.corrections.length; i++) {
        const correction = proposal.corrections[i]!
        if (cellLockedIds.has(correction.valueId)) {
          extraDropped.push(`${correction.label}: undo its cell decisions first.`)
          continue
        }
        if (anyProposedSecret) {
          const vals = proposedStringsByIndex.get(i)
          if (vals && await hasKeyLeakInStrings(vals, config.apiKey, this.deps.containsActiveSecret, this.deps.containsAnySecretIn)) {
            extraDropped.push(`${correction.label}: proposed value cannot contain credentials.`)
            continue
          }
        }
        kept.push(correction)
      }
      if (!extraDropped.length) return finalizeProposal(proposal)
      return finalizeProposal({
        ...proposal,
        corrections: kept,
        dropped: [...proposal.dropped, ...extraDropped],
      })
    } catch (error) {
      mapError(error, signal)
    }
  }
}
