import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { Agent } from 'undici'
import { isRecord } from 'extraction/schema'
import { usesNuextractProtocol, type ProbeResult, type ProbeStatus } from '../../studio/shared/modelConfig.contract.ts'
import {
  connectedCatalog,
  discoverHttpModels,
  PROBE_TIMEOUT_MS,
  type DiscoveryObservation,
} from '../../studio/shared/providerDiscovery.ts'
import { CLAUDE_STATIC_MODELS, providerDescriptors, supportsPageInstructions, type HttpProviderKind } from '../../studio/shared/providerCatalog.ts'
import {
  appendProviderResource,
  cacheCapability,
  diagnosticForModel,
  isGoogleCredentialError,
  providerJsonRequest,
  readBoundedBody,
  rejectsOutputModeDiagnostic,
  templateGenerationRequest,
  THINKING_OFF,
} from '../../studio/shared/providerTransport.ts'
import { FieldStream, JsonWhitespace, parseExtractionJson, repeatedCatalogItems } from './field-stream.ts'
import { format, nuextractTemplate } from './format.ts'
import {
  containsAuthUrl,
  httpBaseUrl,
  isValidModelId,
  nativeFieldProtocol,
  validateConfig,
  type ClaudeAccountPin,
  type ModelConfig,
  type ProviderKind,
} from './connections.ts'
import { sliceUtf16Safe } from './rpc-frame.ts'
import type { CodexAcquireResult, CodexExecutableLease } from './codex-runtime.ts'

export type ResponseFormat = 'json_schema' | 'json_object' | 'text'
export type RequestImage = { mimeType: 'image/png' | 'image/jpeg'; base64: string }
export type Request = {
  stage: string
  system: string
  user: string
  schema?: Record<string, unknown>
  responseFormat?: ResponseFormat
  max_tokens: number
  nuextractMode?: boolean
  timeoutMs?: number
  /** Extend the worker's independent inactivity clock even before a complete field is available. */
  onProviderData?: () => void
  /** Reader-only, after a checkpointed vLLM decoding loop. */
  whitespaceGrammar?: string
  /** Pre-preview selections keep the buffered field transport. */
  bufferedFields?: boolean
  onFieldText?: (delta: string) => void
  /** Multimodal page images attached strictly on the wire (never persisted to SQLite). */
  images?: readonly RequestImage[]
  /** When true (or `stage.startsWith('vision:')`), preserve truncated text on `finish_reason: 'length'`. */
  preserveTruncatedText?: boolean
}
export type Reply = {
  text: string; inputTokens: number; outputTokens: number; finish?: 'length'
  reviewTokens?: [number, number | null][]
  whitespaceLoop?: 'length'
  /** A length cutoff dominated by whitespace, with no eligible recovery left. */
  terminalWhitespace?: true
}
export type BeforeRetry = () => Promise<void> | void
export type HttpModelInfo = { id: string; label?: string }
export type { HttpProviderKind }
export type ListHttpModelsInput = { providerId: HttpProviderKind; baseUrl?: string | null; apiKey?: string }

class Failure extends Error {
  readonly unbilled: boolean
  constructor(code: string, unbilled = false) {
    super(code)
    this.unbilled = unbilled
  }
}
function reject(code = 'incompatible_schema', unbilled = false): never { throw new Failure(code, unbilled) }
export function isWhitespaceLoop(error: unknown): boolean {
  return error instanceof Failure && error.message === 'whitespace_loop'
}
export function isUnbilledFailure(error: unknown): boolean {
  return error instanceof Failure && error.unbilled
}

function unknownContainsSecretOrAuthUrl(value: unknown, key?: string, seen = new Set<object>()): boolean {
  if (typeof value === 'string') {
    return containsAuthUrl(value) || Boolean(key && value.includes(key))
  }
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => unknownContainsSecretOrAuthUrl(item, key, seen))
  for (const [k, v] of Object.entries(value)) {
    if (containsAuthUrl(k) || (key && k.includes(key)) || unknownContainsSecretOrAuthUrl(v, key, seen)) return true
  }
  return false
}

// Scan JSON strings, including field names, overwritten duplicate fields, and truncated strings.
export function rejectEcho(text: string, key?: string, decodedStrings?: string[]) {
  if (!text) return
  if (key && text.includes(key)) reject()
  const trimmed = text.trim()
  let parsedOk = false
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(text)
      parsedOk = true
      if (unknownContainsSecretOrAuthUrl(parsed, key)) reject()
    } catch { /* truncated or non-JSON text: fall through to raw/token scan */ }
  }
  if (!parsedOk && containsAuthUrl(text)) reject()
  if (text.includes('"')) {
    for (const [, content] of text.matchAll(/"((?:[^"\\]|\\.)*)(?:"|\\?$)/gs)) {
      let decoded = content
      if (content.includes('\\')) {
        try { decoded = JSON.parse('"' + content + '"') }
        catch {
          decoded = content.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, hex, esc) =>
            hex ? String.fromCharCode(parseInt(hex, 16))
              : esc === 'b' ? '\b' : esc === 'f' ? '\f' : esc === 'n' ? '\n'
                : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc)
        }
      }
      if (containsAuthUrl(decoded) || (key && decoded.includes(key))) reject()
      if (decoded !== content) decodedStrings?.push(decoded)
    }
  }
}

function object(text: string, reader = false) {
  if (typeof text !== 'string') reject()
  let value
  try { value = reader ? parseExtractionJson(text) : JSON.parse(text) } catch { reject() }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject()
  return value
}

// JSON.parse has already checked the syntax. Walk complete string tokens so
// braces in quoted text cannot change the nesting, and compare decoded names
// before trusting an object whose duplicate members JSON.parse would hide.
// Keep the original Claude Code result slice for exact numeric validation.
function checkJsonKeys(text: string): string | undefined {
  const objects: Set<string>[] = []
  let start: number | undefined
  let structured: string | undefined
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:\s*)?|[{}]/g)) {
    const [token, quoted, separator] = match
    if (token === '{') objects.push(new Set())
    else if (token === '}') {
      objects.pop()
      if (start !== undefined && objects.length === 1) {
        structured = text.slice(start, match.index + 1)
        start = undefined
      }
    } else if (separator) {
      const key = JSON.parse(quoted)
      const keys = objects.at(-1)!
      if (keys.has(key)) reject()
      keys.add(key)
      const value = match.index + token.length
      if (objects.length === 1 && key === 'structured_output' && text[value] === '{') start = value
    }
  }
  return structured
}

const noExtraKwargsCache = new Set<string>()
const noLogprobsCache = new Set<string>()
const noFieldStreamCache = new Set<string>()
const promptOnlyCache = new Set<string>()
const textOnlyModels = new Set<string>()

/**
 * P4R5-15: Isolate capability cache entries by credential identity (SHA-256 hash of apiKey,
 * or 'anonymous' when keyless) so a refusal observed for credential A never causes credential B
 * on the same gateway + model to skip native structured output on its first probe.
 */
function capabilityCacheKey(
  providerId: string,
  baseUrl: string,
  modelId: string,
  apiKey: string | undefined,
  extra?: string,
): string {
  const credScope = apiKey ? createHash('sha256').update(apiKey).digest('hex') : 'anonymous'
  return extra !== undefined
    ? `${providerId}\0${baseUrl}\0${modelId}\0${credScope}\0${extra}`
    : `${providerId}\0${baseUrl}\0${modelId}\0${credScope}`
}

const CONTEXT_LENGTH_RE =
  /(?:context[_ ]length(?:_exceeded)?|maximum\s+context|max(?:imum)?\s+(?:context|input|prompt|sequence)\s+(?:length|size|tokens?)|too\s+many\s+(?:input\s+|prompt\s+)?tokens|exceeds?\s+(?:the\s+)?(?:model'?s\s+)?(?:max(?:imum)?\s+)?(?:context|token)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|token\s+limit\s+exceeded)/i
const TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE =
  /^(?:body\.)?(?:response_format(?:\.type)?|guided_json|grammar)$/i
const TOP_LEVEL_EXTRA_FORBIDDEN_PATH_RE =
  /^(?:body\.)?(?:response_format|guided_json|grammar)$/i
const NESTED_SCHEMA_PATH_RE =
  /\bresponse_format\s*\[|\bresponse_format\.(?!type(?![A-Za-z0-9_$\[]|\.[A-Za-z0-9_$-]))[A-Za-z0-9_$-]+|\bjson_schema(?:\s*\[|\.[A-Za-z0-9_$-]+)|\.(?:schema|properties|items|prefixItems|\$defs|definitions|pattern|oneOf|anyOf|allOf|additionalProperties|enum|const|nullable|format|default|minimum|maximum|minLength|maxLength|minItems|maxItems|required)(?![A-Za-z0-9_$-])|(?<![A-Za-z0-9_$-])(?:properties|items|prefixItems|\$defs|definitions)\./i
const MECHANISM_NAME_ALT =
  '(?:response_format(?:\\.type(?![A-Za-z0-9_$\\[]|\\.[A-Za-z0-9_$-]))?|json_schema|json_object|structured[_\\s]outputs?|guided_json|grammar)\\b'
const PARAM_STOPWORD_ALT =
  '(?:for|with|on|in|by|of|to|from|at|it|is|are|was|were|be|been|has|have|had|cannot|cant|does|doesnt|do|dont|not|the|a|an|this|that|these|those|following|same|such|specified|provided|given|supplied|requested|passed|sent|type|format|mode|field|parameter|param|property|option|argument|setting|feature|keyword)\\b'
const KNOWN_SCHEMA_SUBPARAM_ALT =
  '(?:strict|schemas?|additionalProperties|patternProperties|minLength|maxLength|minimum|maximum|minItems|maxItems|uniqueItems|oneOf|anyOf|allOf|\\$ref|\\$defs|definitions|nullable|recursion|recursive|unions?|tuples?|enums?|const|patterns?|required|properties|items|prefixItems|default)\\b'
const PAREN_SCHEMA_TERM_ALT =
  '(?:strict|(?<!json\\s+)schemas?|additionalProperties|patternProperties|minLength|maxLength|minimum|maximum|minItems|maxItems|uniqueItems|oneOf|anyOf|allOf|\\$ref|\\$defs|definitions|nullable|recursion|recursive|unions?|tuples?|enums?|const|patterns?|required|properties|items|prefixItems|defaults?(?!\\s+(?:model|endpoint|provider|backend|server|deployment|engine|route)\\b))\\b'
const SCHEMA_CONDITIONAL_TERM_ALT =
  '(?:strict|(?<!json\\s+)schemas?|additionalProperties|patternProperties|minLength|maxLength|minimum|maximum|minItems|maxItems|uniqueItems|oneOf|anyOf|allOf|\\$ref|\\$defs|definitions|nullable|recursion|recursive|unions?|tuples?|enums?|const|patterns?|required|properties|items|prefixItems|(?<!json_schema\\s+|json_object\\s+|response_format\\s+|response\\s+|output\\s+)formats?(?!\\s+(?:json_schema|json_object)\\b)|defaults?(?!\\s+(?:model|endpoint|provider|backend|server|deployment|engine|route)\\b))\\b'
const SCHEMA_FEATURE_NOUN_ALT =
  '(?:enums?|const|anyOf|oneOf|allOf|\\$ref|\\$defs|patternProperties|additionalProperties|minLength|maxLength|minimum|maximum|minItems|maxItems|uniqueItems|prefixItems|nullable|recursion|recursive|unions?|tuples?)\\b'
const KNOWN_MODEL_FAMILY_ALT =
  '(?:gpt|o\\d|claude|gemini|llama|mistral|mixtral|qwen|deepseek|gemma|phi|command|grok|sonar|nova|jamba|granite|cohere|titan|palm|bison|nemotron|wizardlm|vicuna|falcon|mpt|starcoder|codellama|kimi|moonshot|minimax|glm|baichuan|ernie|doubao|internlm|olmo|smollm|nuextract)'
const SCOPE_ID_TOKEN = '[A-Za-z0-9_/@-](?:[A-Za-z0-9_.:/@-]{0,78}[A-Za-z0-9_/@-])?'
const BARE_MODEL_ID_ALT =
  `(?:${KNOWN_MODEL_FAMILY_ALT}(?:[A-Za-z0-9._:/@-]*[A-Za-z0-9_-])?|ft:[A-Za-z0-9_.:/@-]*[A-Za-z0-9_-]|[A-Za-z][A-Za-z0-9._-]{0,30}[/:][A-Za-z0-9._:/@-]*[A-Za-z0-9_-]|[A-Za-z][A-Za-z0-9._-]{0,30}[-.][A-Za-z0-9._-]*\\d(?:[A-Za-z0-9._:/@-]*[A-Za-z0-9_-])?)`

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function configuredModelIdVariants(modelId: unknown): string[] {
  if (typeof modelId !== 'string') return []
  const trimmed = modelId.trim()
  if (!trimmed || trimmed.length > 160) return []
  const variants = new Set<string>([trimmed])
  if (trimmed.startsWith('models/') && trimmed.length > 'models/'.length) {
    variants.add(trimmed.slice('models/'.length))
  } else if (!trimmed.includes('/')) {
    variants.add(`models/${trimmed}`)
  }
  return [...variants].sort((a, b) => b.length - a.length)
}

function makeNamedNonMechanismParamRe(extraMechanismAlt?: string, modelId?: string): RegExp {
  const mech = extraMechanismAlt ? `(?:${MECHANISM_NAME_ALT}|(?:${extraMechanismAlt})\\b)` : MECHANISM_NAME_ALT
  const modelVariants = configuredModelIdVariants(modelId)
  // P4R8-10: Match complete configured model IDs followed by terminal punctuation (`.`, `!`, `?`,
  // `,`, `;`, whitespace, or EOS) — NEVER treating a trailing period as an identifier continuation!
  const modelSkipAlt = modelVariants.length
    ? `|(?:${modelVariants.map(escapeRegExp).join('|')})(?!\\.[A-Za-z0-9_])(?![A-Za-z0-9_:/@-])`
    : ''
  return new RegExp(
    [
      `\\b(?:unsupported|unknown|unrecognized|invalid|unexpected|disallowed|forbidden)\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|format)\\b(?:\\s*[:=\\-]\\s*|\\s+)(?:(?:the|a|an)\\s+)?(?:value\\b(?:\\s*[:=\\-]\\s*|\\s+))?(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*`,
      `\\b(?:field|property)\\s+(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:in|inside|within|under|of|for)\\s+(?:the\\s+)?${mech}`,
      `\\b(?:parameter|param|field|property|option|argument|setting)\\s+(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:is|are|not\\s+supported|unsupported|disallowed|forbidden|unknown|unrecognized)\\b`,
      `\\b(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:parameter|param|field|property|option|argument|setting)\\s+(?:is|are|not\\s+supported|unsupported|disallowed|forbidden|unknown|unrecognized)\\b`,
      `\\b(?:does\\s+not\\s+support|doesnt\\s+support|cannot\\s+use|cant\\s+use|unsupported|not\\s+supported|not\\s+allowed|not\\s+permitted|unrecognized|unknown|unexpected|invalid|disallows?|disallowed|forbids?|forbidden|rejects?)\\s+(?:(?:the|a|an)\\s+)?(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|keyword)\\b`,
      `\\b(?:does\\s+not\\s+support|doesnt\\s+support|unsupported|disallows?|forbids?|rejects?)\\s+(?:(?:the|a|an)\\s+)?(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:in|inside|within)\\s+(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\b`,
      `\\b(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|invalid|unknown|unrecognized|disallowed|forbidden|not\\s+allowed|not\\s+permitted|cannot\\s+be\\s+used|cant\\s+be\\s+used)\\s+(?:in|inside|for|on|under|within|by)\\s+(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\b`,
      `\\b(?:(?:in|inside|for|under|within)\\s+)?(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\s*[:,]\\s*(?:(?:the|a|an)\\s+)?(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|invalid|unknown|unrecognized|disallowed|forbidden|not\\s+allowed|not\\s+permitted|cannot\\s+be\\s+used|cant\\s+be\\s+used)\\b`,
      `\\b(?:response_format|json_schema)\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|keyword)\\s*[:=\\-]\\s*(?:(?:the|a|an)\\s+)?(?!${mech}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*`,
      `\\b(?:response_format|json_schema)(?:\\s+value)?\\s*[:=]\\s*(?:(?:the|a|an)\\s+)?(?:(?<![A-Za-z0-9_$])${KNOWN_SCHEMA_SUBPARAM_ALT}|(?!${mech}|type\\b|format\\b)[A-Za-z_$][A-Za-z0-9_$.-]*\\s*=\\s*[^\\s,.;)]+)`,
      `\\b(?:with|without|when|where|if|unless|while|for|in|under)\\s+(?:(?:the|a|an)\\s+)?(?!${mech}|models?\\b|streaming\\b|stream\\b|tools?\\b|functions?\\b|${KNOWN_MODEL_FAMILY_ALT}[A-Za-z0-9._-]*:[A-Za-z0-9._-]*[A-Za-z0-9_-](?!\\.[A-Za-z0-9_])(?![A-Za-z0-9_:/@-])|ft:${modelSkipAlt})[A-Za-z_$][A-Za-z0-9_$.-]*\\s*[:=]\\s*[^\\s,.;)]+`,
      `\\b(?:with|without|when|where|if|unless|while|for|in|under)\\b(?:[^.;!?\\n]|\\.(?=\\S)){0,80}(?<![A-Za-z0-9_$])${SCHEMA_CONDITIONAL_TERM_ALT}`,
      `\\(\\s*(?:(?:the|a|an)\\s+)?(?!${mech}|type\\b|formats?\\b|models?\\b|streaming\\b|stream\\b|tools?\\b|functions?\\b)[A-Za-z_$][A-Za-z0-9_$.-]*\\s*=\\s*[^\\s,.;)]+`,
      `\\([^()]{0,60}(?<![A-Za-z0-9_$])${PAREN_SCHEMA_TERM_ALT}`,
    ].join('|'),
    'i',
  )
}
const NAMED_NON_MECHANISM_PARAM_RE = makeNamedNonMechanismParamRe()
const ANTHROPIC_EXTRA_MECHANISM_ALT = 'tool_choice|tools|tool\\s+use|function\\s+calling'
const GOOGLE_EXTRA_MECHANISM_ALT =
  'responseJsonSchema|responseSchema|response_schema|response_json_schema|responseMimeType|response_mime_type|JSON\\s+mode|controlled\\s+generation'
const OLLAMA_EXTRA_MECHANISM_ALT = 'format|json\\s+schema'
const ANTHROPIC_NON_MECHANISM_PARAM_RE = makeNamedNonMechanismParamRe(ANTHROPIC_EXTRA_MECHANISM_ALT)
const GOOGLE_NON_MECHANISM_PARAM_RE = makeNamedNonMechanismParamRe(GOOGLE_EXTRA_MECHANISM_ALT)
const OLLAMA_NON_MECHANISM_PARAM_RE = makeNamedNonMechanismParamRe(OLLAMA_EXTRA_MECHANISM_ALT)
const SCHEMA_INNER_NOUN_ALT =
  '(?:keywords?(?!\\s+arguments?\\b)|propert(?:y|ies)|features?|constraints?|fields?|enums?|patterns?|refs?|combinators?|attributes?|clauses?|directives?|syntax|options?|rules?|schemas?|definitions?|unions?|nullables?|items?|validators?|constructs?|expressions?|annotations?|references?|limits?|depths?|lengths?|counts?)'
const SCHEMA_CONTENT_COMPLAINT_RE = new RegExp(
  [
    '\\binvalid_json_schema\\b',
    '\\binvalid\\s+(?:json\\s+)?schema\\b',
    `\\bjson_schema\\s+${SCHEMA_INNER_NOUN_ALT}\\b`,
    '\\bjson_schema\\s+types?\\s*(?:[:=\\-]\\s*\\w+|(?!is\\b|are\\b|not\\b|unsupported\\b|for\\b|on\\b|with\\b|in\\b|by\\b)\\w+)',
    '\\bjson_schema\\s+(?:does\\s+not\\s+support|doesnt\\s+support|cannot|cant|must|requires?|disallows?|forbids?|rejects?|only\\s+supports?|lacks?\\s+support)\\b',
    '\\b(?:unsupported|unknown|unrecognized|invalid|disallowed|forbidden)\\s+(?:the\\s+following\\s+)?(?:(?:json\\s+)?schema\\s+)?(?:keywords?(?!\\s+arguments?\\b)|constraints?|combinators?|clauses?|directives?|constructs?)\\b',
    '\\b(?:json\\s+)?schema\\s+(?:keywords?(?!\\s+arguments?\\b)|combinators?|constraints?|directives?|constructs?)\\b',
    '\\bschema\\s+(?:validation|is\\s+invalid|too\\s+(?:complex|large|deep)|error|rejected|contains\\s+unsupported)\\b',
    `(?<![A-Za-z0-9_$])${SCHEMA_FEATURE_NOUN_ALT}\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+allowed|not\\s+permitted|disallowed|forbidden|invalid)\\b`,
    `\\b(?:does\\s+not\\s+support|doesnt\\s+support|unsupported|disallows?|forbids?|rejects?)\\s+(?:(?:the|a|an|string|numeric|nested|recursive|optional|nullable|union|tuple|object|array|regex)\\s+)*(?<![A-Za-z0-9_$])${SCHEMA_FEATURE_NOUN_ALT}`,
    '\\bgrammar\\s+compil',
    '\\bin\\s+context\\s*=\\s*\\(',
  ].join('|'),
  'i',
)
const TOP_PARAM_CORE =
  '(?:response_format(?:\\.type(?![A-Za-z0-9_$\\[]|\\.[A-Za-z0-9_$-]))?(?:\\s+(?:type|format|mode))?(?:\\s+(?:json_schema|json_object))?|guided_json|grammar)'
const FORMAT_CORE = '(?:json_schema|json_object|structured[_\\s]outputs?)'
const MECHANISM_WITH_SUFFIX =
  `(?:${TOP_PARAM_CORE}(?:\\s+(?:field|parameter|param|option|argument|setting|mode|format|type))?|${FORMAT_CORE}(?:\\s+(?:format|type|mode|parameter|param|argument))?)`
const MECHANISM_OBJECT =
  `(?:(?:the|a|an)\\s+)?(?:(?:parameter|param|field|property|option|argument|keyword\\s+argument|key|type|format|mode|feature|value)\\s*[:=]?\\s*)?${MECHANISM_WITH_SUFFIX}\\b`
const MECHANISM_SUBJECT =
  `(?:(?:the|a|an)\\s+)?(?:(?:parameter|param|field|property|option|argument|type|format|mode|feature|value)\\s+)?${MECHANISM_WITH_SUFFIX}\\b`
const SCHEMA_VALIDATION_COMPLAINT_RE = new RegExp(
  [
    '\\b(?:missing\\s+required|required\\s+(?:property|field|parameter|key|attribute|value)|missing\\s+(?:property|field|key|name|schema|type|value|properties|items|description|parameters|input_schema|json_schema))\\b',
    '\\b[A-Za-z_][A-Za-z0-9_$.]*\\s+(?:is|are)\\s+(?:required|missing|empty|malformed|duplicated?)\\b',
    '\\b(?:schema|name|type|property|field|input_schema)\\s+(?:is|are)\\s+(?:invalid|too\\s+(?:long|short|deep|large))\\b',
    '\\b(?:cannot|cant|must\\s+not|should\\s+not|may\\s+not)\\s+(?:be\\s+(?:empty|blank|null|missing|negative|zero|greater|less|longer|shorter|larger|smaller|more|fewer)|exceed|contain|have|include|start|end|match)\\b',
    '\\b(?:exceeds?|below|above|outside|out\\s+of)\\s+(?:the\\s+)?(?:max(?:imum)?|min(?:imum)?|allowed|valid|permitted|limit|range|length|depth|size|count)\\b',
    '\\b(?:array|string|object|number|integer|boolean|property|field|name|key|value|schema|enum|pattern|regex|items|properties)\\s+(?:length|size|depth|count|items|properties|keys|names|range|limit|constraint)\\b',
    '\\btoo\\s+(?:long|short|deep|large|small|many|few)\\b',
    '\\bduplicate\\s+(?:names?|keys?|properties|fields|tools?|items?|values?)\\b',
    '\\b(?:top[-\\s]?level|nested|deeply\\s+nested|recursive|cyclic|circular)\\s+(?:arrays?|objects?|schemas?|properties|fields|names?|keys?|tools?|types?|unions?|refs?)\\b',
    '\\b(?:expected\\s+(?:an?\\s+)?(?:array|object|string|boolean|number|integer|schema|list|map|dict)|must\\s+be\\s+(?:an?\\s+)?(?:array|object|string|boolean|number|integer|valid|required|present|specified|defined|provided|unique|non-empty|set)|(?:must|should)\\s+(?:have|contain|include|specify|provide|define|match|follow|conform|comply|satisfy|start\\s+with|end\\s+with|consist\\s+of|only\\s+contain))\\b',
    '\\b(?:does\\s+not|doesn\'t|doesnt|failed\\s+to)\\s+(?:match|conform|comply|satisfy|validate)\\b',
    '\\b(?:invalid|malformed|illegal|disallowed)\\s+(?:name|regex|pattern|identifier|characters?|syntax|schema)\\b',
    '\\b(?:failed\\s+to\\s+parse|cannot\\s+parse|malformed|syntax\\s+error)\\b',
    '\\b(?:json[\\s_]schema|responseJsonSchema|responseSchema|response_schema|response_json_schema|response_format|tools|tool_choice)\\s+(?:type\\s*[:=]|type\\s+(?!is\\b|are\\b|not\\b|unsupported\\b|json_schema\\b|json_object\\b|for\\b|on\\b|with\\b|in\\b|by\\b)[A-Za-z_]|format\\s*[:=]|format\\s+(?!is\\b|are\\b|not\\b|unsupported\\b|for\\b|on\\b|with\\b|in\\b|by\\b)[A-Za-z_]|name\\s+(?:must|should|cannot|is|are|too|invalid|cannot)\\b|syntax|definition|validation|schema\\s+error)\\b',
  ].join('|'),
  'i',
)
const BENIGN_REFUSAL_FOLLOWUP_RE =
  /^(?:only\s+(?:supports?\s+)?(?:(?:the\s+)?(?:types?|formats?|modes?|values?)\s+)?(?:text|json_object|json)\b|(?:allowed|supported|valid)\s+(?:values?|formats?|modes?|types?)\b|(?:please\s+)?(?:use|try|remove|omit|disable|switch\s+to)\s+(?:text|json_object|json|plain|without|another|a\s+different|the\s+parameter|response_format|format|tools)\b|see\s+(?:docs|documentation|https?:))/i

function splitDiagnosticSentences(normalized: string): string[] {
  // P4R6-12: Split strictly on real sentence/clause boundaries (`;`, newlines, or `[.!?]` followed by
  // whitespace + next word), NEVER splitting on periods embedded inside model IDs (`gemini-2.0-flash`,
  // `gpt-4.1`) or parameter paths (`generationConfig.responseJsonSchema`).
  const trimmed = normalized.trim().replace(/[.!?]+$/, '')
  if (!trimmed) return []
  return trimmed
    .split(/\s*(?:;+|\r?\n+|[.!?]+(?=\s+\S))\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * P4R7-10: Verifies that a matched refusal clause consumes the rest of its sentence cleanly —
 * permitting only terminal punctuation or a benign refusal follow-up after `,` / `:` and NEVER
 * ignoring trailing schema validation constraints (such as `: all fields must be required`).
 */
function matchesCompleteRefusalClause(sentence: string, refusalRe: RegExp): boolean {
  const match = refusalRe.exec(sentence)
  if (!match) return false
  const trailing = sentence
    .slice(match.index + match[0].length)
    .trim()
    .replace(/^[.!?)}\]]+\s*/, '')
    .trim()
  if (!trailing) return true
  const afterDelim = trailing.replace(/^[,:]\s*/, '')
  if (afterDelim !== trailing && BENIGN_REFUSAL_FOLLOWUP_RE.test(afterDelim)) {
    return true
  }
  return false
}

function matchesAllDiagnosticSentences(
  normalized: string,
  matchesPrimaryRefusal: (sentence: string) => boolean,
  matchesAllowedFollowup?: (sentence: string) => boolean,
): boolean {
  const sentences = splitDiagnosticSentences(normalized)
  if (sentences.length === 0) return false
  let matchedAnyPrimary = false
  for (const s of sentences) {
    if (matchesPrimaryRefusal(s)) {
      matchedAnyPrimary = true
    } else if (!BENIGN_REFUSAL_FOLLOWUP_RE.test(s) && !matchesAllowedFollowup?.(s)) {
      return false
    }
  }
  return matchedAnyPrimary
}

const SCHEMA_SHAPE_RESTRICTION_RE = new RegExp(
  [
    '\\b(?:for|with|without|when|where|containing|having|using|on|in|under)\\b(?:[^.;!?\\n]|\\.(?=\\S)){0,80}\\b(?:' +
      'top[-\\s]?level|nested|nesting|recursive|recursion|cyclic|circular|duplicate[sd]?|empty|' +
      'arrays?|(?<!json\\s+)objects?\\b|' +
      'tuples?|unions?|enums?|const|nullable|additionalProperties|patternProperties|prefixItems|oneOf|anyOf|allOf|\\$ref|\\$defs|definitions|' +
      'minLength|maxLength|minimum|maximum|minItems|maxItems|uniqueItems|patterns?|regex(?:es)?|properties|items|' +
      'primitive(?:s|\\s+types?)?|root\\s+(?:type|array|scalar|string|number|boolean)|scalar\\s+(?:root|types?)|' +
      'strict(?:\\s*=|\\s+mode)' +
    ')\\b',
  ].join('|'),
  'i',
)
const DEPLOYMENT_SCOPE_NOUN_ALT =
  '(?:models?(?:\\/[A-Za-z0-9._:-]+)?|endpoints?|servers?|providers?|backends?|apis?|routes?|deployments?|engines?|versions?|tiers?|plans?|accounts?|regions?|clients?|runtimes?|gateways?|proxies|hosts?|services?|instances?|chat(?:\\s+completions?)?|completions?|generateContent|response_format|json_schema|json_object|structured[_\\s]outputs?|formats?|modes?|ollama|vllm|openai|anthropic|gemini|claude|llama|mistral|qwen|deepseek|gemma|phi|gpt|o\\d)'
// P4R7-10: Never treat a period embedded inside a dotted model ID (`gpt-4.1`, `gemini-2.0-flash`)
// as a sentence boundary! Only end-of-string, `;!?)]`, or `.` followed by end/whitespace terminates a clause.
const CLAUSE_END_STRICT = '(?=$|[;!?)]|\\.(?=$|\\s))'
const CLAUSE_END_WITH_COMMA = '(?=$|[;!?,)]|\\.(?=$|\\s))'

function makeScopeTargetAlt(modelId?: string): string {
  const variants = configuredModelIdVariants(modelId)
  const configuredAlt = variants.length ? `${variants.map(escapeRegExp).join('|')}|` : ''
  return `(?:(?:this|the|your|selected|current|that|all|any|our|local)\\s+)?(?:${configuredAlt}${DEPLOYMENT_SCOPE_NOUN_ALT}(?:\\s+${SCOPE_ID_TOKEN})?|${BARE_MODEL_ID_ALT})(?!\\.[A-Za-z0-9_])(?![A-Za-z0-9_:/@-])`
}

const SCOPE_PREPOSITION = '(?:for|by|on|with|in|inside|under|at|to)'

function makeRefusalScopeTail(modelId?: string): string {
  const scopeTarget = makeScopeTargetAlt(modelId)
  return `(?:\\s+${SCOPE_PREPOSITION}\\s+${scopeTarget}){1,3}${CLAUSE_END_WITH_COMMA}`
}

// Schema checks must not read "default" or "properties" inside an exact, scoped model ID.
// Keep bare schema keywords and all surrounding constraints visible. The refusal matcher
// still checks the original message, including the complete model ID and punctuation.
function maskScopedModelId(message: string, modelId?: string): string {
  if (!modelId || !/[:/-]/.test(modelId) || !/^[\w.:/+-]{1,160}$/.test(modelId)) return message
  const scoped = new RegExp(
    `(\\b${SCOPE_PREPOSITION}\\s+(?:model\\s+)?)${escapeRegExp(modelId)}${CLAUSE_END_WITH_COMMA}`,
    'gi',
  )
  return message.replace(scoped, '$1model')
}

function makeColonRefusalTail(scopeTail: string): string {
  // P4R6-11 + P4R7-10: Every colon-delimited refusal tail MUST terminate cleanly at a real clause
  // boundary or explicit deployment scope — never matching `: json_schema <arbitrary constraint>`.
  return `\\s*:\\s*(?:(?:json_schema|json_object|structured[_\\s]outputs?)(?:\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+allowed|not\\s+permitted))?(?:${CLAUSE_END_STRICT}|${scopeTail})|(?:(?:allowed|supported|valid)\\s+(?:values?|formats?|modes?|types?)\\s*(?:are\\b|is\\b|:)?\\s*(?:text|json_object|json)(?:\\s*(?:,|or|and)\\s*(?:text|json_object|json))*(?:${CLAUSE_END_STRICT}|${scopeTail}))|(?:only\\s+(?:supports?\\s+)?(?:text|json_object|json)(?:\\s*(?:,|or|and)\\s*(?:text|json_object|json))*(?:${CLAUSE_END_STRICT}|${scopeTail}))|(?:(?:expected|must\\s+be)\\s+(?:text|json_object|json)(?:\\s*(?:,|or)\\s*(?:text|json_object|json))*(?:${CLAUSE_END_STRICT}|${scopeTail}))|(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+allowed|not\\s+permitted)(?:${CLAUSE_END_STRICT}|${scopeTail}))`
}

function makeExplicitMechanismRefusalRe(modelId?: string): RegExp {
  const scopeTail = makeRefusalScopeTail(modelId)
  const colonTail = makeColonRefusalTail(scopeTail)
  const refusalTail = `(?:${CLAUSE_END_STRICT}|${scopeTail}(?:${colonTail})?|${colonTail}|\\s*\\(\\s*(?:allowed|supported|valid)?\\s*(?:values?|formats?|modes?|types?)\\s*:\\s*(?:text|json_object|json)(?:\\s*(?:,|or|and)\\s*(?:text|json_object|json))*\\s*\\)${CLAUSE_END_STRICT})`
  return new RegExp(
    [
      // Explicit refusal verb with the structured-output mechanism itself as the object, terminated by a real clause boundary or deployment scope (P4R3-17, P4R4-16, P4R7-10, P4R7-11).
      `(?:does\\s+not\\s+support|doesnt\\s+support|cannot\\s+use|cant\\s+use|unsupported|not\\s+supported|not\\s+allowed|not\\s+permitted|not\\s+available|not\\s+implemented|not\\s+enabled|unrecognized|unknown\\s+(?:field|parameter|param|property|argument|type|format|value|option|key)|unexpected\\s+(?:field|parameter|param|keyword\\s+argument|argument)|invalid\\s+(?:field|parameter|param|property|argument|type|format|value|option)|extra_forbidden|disallows?|rejects?)\\s*[:=\\-]?\\s*${MECHANISM_OBJECT}${refusalTail}`,
      // Structured-output mechanism itself as the subject of a passive/copula-optional refusal ("response_format [is] not supported").
      `${MECHANISM_SUBJECT}\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+allowed|not\\s+permitted|not\\s+available|not\\s+implemented|not\\s+enabled|unrecognized|unknown|disallowed|forbidden)(?:${CLAUSE_END_STRICT}|${scopeTail})`,
    ].join('|'),
    'i',
  )
}

const REFUSAL_SCOPE_TAIL = makeRefusalScopeTail()
const EXPLICIT_MECHANISM_REFUSAL_RE = makeExplicitMechanismRefusalRe()
const TOP_LEVEL_CODE_UNSUPPORTED_RE =
  /\b(?:unsupported_parameter|unknown_parameter|unrecognized_parameter)\b/i
function makeTopLevelParamUnsupportedRe(modelId?: string): RegExp {
  const scopeTail = modelId ? makeRefusalScopeTail(modelId) : REFUSAL_SCOPE_TAIL
  return new RegExp(
    `\\b(?:unsupported_parameter|unknown_parameter|unrecognized_parameter|(?:this\\s+|the\\s+)?(?:parameter|field)\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|unknown|unrecognized|not\\s+allowed|not\\s+permitted)|(?:unsupported|unknown|unrecognized)\\s+(?:parameter|field)(?!\\s*[:=]?\\s*(?!response_format\\b|json_schema\\b|json_object\\b|structured[_\\s]outputs?\\b|guided_json\\b|grammar\\b|for\\b|with\\b|on\\b|in\\b|by\\b)[A-Za-z_]))(?:${CLAUSE_END_STRICT}|${scopeTail})`,
    'i',
  )
}
const TOP_LEVEL_PARAM_UNSUPPORTED_RE = makeTopLevelParamUnsupportedRe()
// A mode list must start the clause or qualify the mechanism or deployment itself.
// Matching a suffix would turn a property's allowed values into a capability refusal.
function makeOnlyNonSchemaModesRe(modelId?: string): RegExp {
  const scopeTail = modelId ? makeRefusalScopeTail(modelId) : REFUSAL_SCOPE_TAIL
  const deployment = `(?!${MECHANISM_NAME_ALT})${makeScopeTargetAlt(modelId)}`
  const subject = `(?:(?:(?:for|in)\\s+)?(?:${MECHANISM_SUBJECT}|${deployment})(?:\\s*[:,]\\s*|\\s+))?`
  const modeList = '(?:text|json_object)(?:\\s*(?:,|or|and)\\s*(?:text|json_object))*'
  const kind = '(?:types?|formats?|modes?|values?)'
  const modes = [
    `only\\s+(?:supports?|allows?)\\s+(?:(?:the\\s+)?${kind}\\s+)?${modeList}`,
    `(?:allowed|supported|valid)\\s+${kind}\\s*(?:are|is|:)\\s*(?:only\\s+)?${modeList}`,
    `(?:only\\s+(?:(?:the\\s+)?${kind}\\s+)?)?${modeList}\\s+(?:is|are)\\s+(?:supported|allowed|valid)`,
    `input\\s+should\\s+be\\s+(?:only\\s+)?${modeList}`,
  ]
  return new RegExp(`^${subject}(?:${modes.join('|')})(?:${CLAUSE_END_STRICT}|${scopeTail})`, 'i')
}
const ONLY_NON_SCHEMA_MODES_RE = makeOnlyNonSchemaModesRe()
const EXTRA_FORBIDDEN_RE = /\b(?:extra_forbidden|extra\s+inputs?\s+are\s+not\s+permitted)\b/i
const EXTRA_KWARGS_NAME_RE = /\b(?:truncate|chat_template_kwargs|enable_thinking)\b/i
const EXTRA_KWARGS_PARAM_RE = /\b(?:truncate|chat_template_kwargs|enable_thinking)\b(?!["']?\s*:)/i
const EXTRA_KWARGS_REFUSAL_RE =
  /(?:extra_forbidden|extra\s+inputs?\s+are\s+not\s+permitted|additional\s+properties|unrecognized|unknown\s+(?:field|parameter|property|argument|key|option)|unsupported\s+(?:field|parameter|property|argument|key|option|value)|not\s+(?:permitted|allowed|supported|recognized)|unexpected\s+(?:field|parameter|keyword|argument)|invalid\s+(?:field|parameter|property|argument))/i
const STRUCTURED_OUTPUT_PARAM_RE =
  /\b(?:response_format|json_schema|json_object|structured[_\s]outputs?|grammar|guided_json)\b(?!["']\s*:)/i

function isExplicitStructuredOutputRefusal(
  messageText: string,
  paramOrLoc = '',
  codeText = '',
  modelId?: string,
): boolean {
  const normalizedMsg = messageText.replace(/['"`]/g, '')
  const normalizedCode = codeText.replace(/['"`]/g, '')
  const validModelId = typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : undefined
  const nonMechRe = validModelId ? makeNamedNonMechanismParamRe(undefined, validModelId) : NAMED_NON_MECHANISM_PARAM_RE
  const diagnostic = maskScopedModelId(normalizedMsg, validModelId)
  if (NESTED_SCHEMA_PATH_RE.test(paramOrLoc) || NESTED_SCHEMA_PATH_RE.test(diagnostic)) return false
  if (paramOrLoc && !TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc)) return false
  if (nonMechRe.test(diagnostic)) return false
  if (
    SCHEMA_CONTENT_COMPLAINT_RE.test(diagnostic) ||
    SCHEMA_CONTENT_COMPLAINT_RE.test(normalizedCode) ||
    SCHEMA_VALIDATION_COMPLAINT_RE.test(diagnostic) ||
    SCHEMA_SHAPE_RESTRICTION_RE.test(diagnostic)
  ) {
    return false
  }
  // Raw chat completions never send the SDK-only output_config or output_format fields.
  const scoped = diagnosticForModel(messageText, validModelId)
  if (scoped === null) return false
  if (STRUCTURED_OUTPUT_PARAM_RE.test(scoped) && rejectsOutputModeDiagnostic(scoped, paramOrLoc)) return true
  const refusalRe = validModelId ? makeExplicitMechanismRefusalRe(validModelId) : EXPLICIT_MECHANISM_REFUSAL_RE
  const onlyModesRe = validModelId ? makeOnlyNonSchemaModesRe(validModelId) : ONLY_NON_SCHEMA_MODES_RE
  // P4R8-9: Primary branch ALWAYS requires at least one complete refusal explicitly naming the
  // structured-output mechanism; `onlyModesRe` is allowed only as an explanatory follow-up sentence
  // here (NEVER authorizing fallback standalone without explicit structured-output context!).
  if (
    matchesAllDiagnosticSentences(
      normalizedMsg,
      (s) => matchesCompleteRefusalClause(s, refusalRe),
      (s) => matchesCompleteRefusalClause(s, onlyModesRe),
    )
  ) {
    return true
  }
  if (TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc)) {
    const paramUnsupportedRe = validModelId ? makeTopLevelParamUnsupportedRe(validModelId) : TOP_LEVEL_PARAM_UNSUPPORTED_RE
    if (
      matchesAllDiagnosticSentences(
        normalizedMsg,
        (s) => matchesCompleteRefusalClause(s, paramUnsupportedRe),
        (s) => matchesCompleteRefusalClause(s, onlyModesRe),
      )
    ) {
      return true
    }
    if (
      TOP_LEVEL_CODE_UNSUPPORTED_RE.test(normalizedCode) &&
      (!normalizedMsg.trim() ||
        matchesAllDiagnosticSentences(
          normalizedMsg,
          (s) => matchesCompleteRefusalClause(s, paramUnsupportedRe) || matchesCompleteRefusalClause(s, onlyModesRe),
        ))
    ) {
      return true
    }
  }
  if (
    (TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc) || STRUCTURED_OUTPUT_PARAM_RE.test(messageText)) &&
    matchesAllDiagnosticSentences(
      normalizedMsg,
      (s) => matchesCompleteRefusalClause(s, onlyModesRe),
    )
  ) {
    return true
  }
  if (
    TOP_LEVEL_EXTRA_FORBIDDEN_PATH_RE.test(paramOrLoc) &&
    ((!normalizedMsg.trim() && EXTRA_FORBIDDEN_RE.test(normalizedCode)) ||
      matchesAllDiagnosticSentences(normalizedMsg, (s) => matchesCompleteRefusalClause(s, EXTRA_FORBIDDEN_RE)))
  ) {
    return true
  }
  return false
}

function stripEchoedRequestPayload(text: string): string {
  // Remove embedded JSON chat-completion request blobs echoed inside error messages.
  return text.replace(/\{[\s\S]*?"messages"\s*:[\s\S]*\}/i, '')
}

export function classifyHttp4xxError(
  errBody: string,
  modelId?: string,
): 'context_exceeded' | 'extra_kwargs' | 'structured_output' | null {
  const effectiveModelId = typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : undefined
  let parsed: unknown
  try { parsed = JSON.parse(errBody) } catch { parsed = undefined }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>

    // FastAPI / Pydantic validation error list: inspect loc/type/msg only and ignore echoed `input`.
    if (Array.isArray(obj.detail)) {
      const items = obj.detail
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .map(item => ({
          type: typeof item.type === 'string' ? item.type : '',
          msg: typeof item.msg === 'string' ? item.msg : '',
          loc: Array.isArray(item.loc) ? item.loc.map(String).join('.') : '',
        }))
      if (items.some(i => CONTEXT_LENGTH_RE.test(`${i.type} ${i.msg}`))) {
        return 'context_exceeded'
      }
      if (items.some(i =>
        (EXTRA_KWARGS_NAME_RE.test(i.loc) || EXTRA_KWARGS_PARAM_RE.test(stripEchoedRequestPayload(i.msg))) &&
        EXTRA_KWARGS_REFUSAL_RE.test(`${i.type} ${i.msg}`),
      )) {
        return 'extra_kwargs'
      }
      // A top-level refusal cannot cancel a second diagnostic about a schema property.
      if (items.length > 0 && items.every(i =>
        isExplicitStructuredOutputRefusal(stripEchoedRequestPayload(i.msg), i.loc, i.type, effectiveModelId),
      )) {
        return 'structured_output'
      }
      return null
    }

    // Standard JSON error payloads (OpenAI, vLLM, llama.cpp, Ollama, LiteLLM): inspect error metadata only,
    // never echoed `request` / `input` / `body` / `payload` fields. Keep `message`, `param`, and `code`/`type`
    // separate so `code: "unsupported_parameter"` cannot masquerade as an unrelated parameter name after
    // `message: "Unsupported parameter"` and nested paths cannot spoof top-level refusals.
    const msgParts: string[] = []
    const codeParts: string[] = []
    let param = ''
    if (typeof obj.error === 'string') {
      msgParts.push(obj.error)
    } else if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const err = obj.error as Record<string, unknown>
      if (typeof err.message === 'string') msgParts.push(err.message)
      for (const field of ['type', 'code'] as const) {
        if (typeof err[field] === 'string') codeParts.push(err[field])
      }
      if (typeof err.param === 'string') {
        param = err.param
      }
    }
    if (typeof obj.message === 'string') msgParts.push(obj.message)
    if (typeof obj.detail === 'string') msgParts.push(obj.detail)
    if (typeof obj.code === 'string') codeParts.push(obj.code)

    const rawMsg = msgParts.join(' ')
    const rawCode = codeParts.join(' ')
    const combinedRaw = [rawMsg, rawCode].filter(Boolean).join(' ')
    if (!combinedRaw && !param) return null
    if (CONTEXT_LENGTH_RE.test(combinedRaw)) return 'context_exceeded'
    const sanitizedMsg = stripEchoedRequestPayload(rawMsg)
    const sanitizedAll = [sanitizedMsg, rawCode].filter(Boolean).join(' ')
    if (
      ((param && EXTRA_KWARGS_NAME_RE.test(param)) || EXTRA_KWARGS_PARAM_RE.test(sanitizedMsg)) &&
      EXTRA_KWARGS_REFUSAL_RE.test(sanitizedAll)
    ) {
      return 'extra_kwargs'
    }
    if (isExplicitStructuredOutputRefusal(sanitizedMsg, param, rawCode, effectiveModelId)) {
      return 'structured_output'
    }
    return null
  }

  // Plain-text 400/422 error body.
  const bounded = sliceUtf16Safe(errBody, 8192)
  if (CONTEXT_LENGTH_RE.test(bounded)) return 'context_exceeded'
  const sanitized = stripEchoedRequestPayload(bounded)
  if (EXTRA_KWARGS_PARAM_RE.test(sanitized) && EXTRA_KWARGS_REFUSAL_RE.test(sanitized)) {
    return 'extra_kwargs'
  }
  if (isExplicitStructuredOutputRefusal(sanitized, '', '', effectiveModelId)) {
    return 'structured_output'
  }
  return null
}

const HTTP_COMPLETION_MAX_BYTES = 16 * 1024 * 1024
const HTTP_ERROR_MAX_BYTES = 512 * 1024
export const DEFAULT_HTTP_CALL_TIMEOUT_MS = 300_000
export { CLAUDE_STATIC_MODELS }

const LEADING_REASONING_RE = /^\s*<think>[\s\S]*?<\/think>\s*/
const OUTER_JSON_FENCE_RE = /^```(?:json)?\s*([\s\S]*?)\s*```$/

export function resetTransportCapabilityCaches() {
  noExtraKwargsCache.clear()
  noLogprobsCache.clear()
  noFieldStreamCache.clear()
  promptOnlyCache.clear()
  textOnlyModels.clear()
}

function stripOuterJsonFraming(text: string): string {
  const withoutThink = text.replace(LEADING_REASONING_RE, '').trim()
  return OUTER_JSON_FENCE_RE.exec(withoutThink)?.[1]?.trim() ?? withoutThink
}

const SCHEMA_TYPE_OR_FIELD_ERROR_RE =
  /\b(?:invalid\s+value\s+at|unsupported\s+type|invalid\s+type|invalid\s+format\s+(?:at|in|for|on)|unsupported\s+format\s+(?:at|in|for|on)|properties|items|prefixItems|\$defs|definitions|additionalProperties|patternProperties|oneOf|anyOf|allOf|format\s+validation)\b/i

function makeProviderRefusalPair(
  mechanismAlt: string,
  verbPrefixAlt: string,
  subjectSuffixAlt: string,
  modelId?: string,
): { verb: RegExp; subject: RegExp } {
  const scopeTail = modelId ? makeRefusalScopeTail(modelId) : REFUSAL_SCOPE_TAIL
  const providerTail = `(?:${CLAUSE_END_STRICT}|${scopeTail})`
  return {
    verb: new RegExp(`\\b(?:${verbPrefixAlt})\\s+(?:the\\s+)?(?:${mechanismAlt})\\b${providerTail}`, 'i'),
    subject: new RegExp(
      `\\b(?:${mechanismAlt})\\s+${subjectSuffixAlt}${providerTail}`,
      'i',
    ),
  }
}

const ANTHROPIC_MECH_ALT = 'tool_choice|tools|tool\\s+use|function\\s+calling'
const ANTHROPIC_VERB_ALT = "does\\s+not\\s+support|doesn't\\s+support|doesnt\\s+support|unsupported|unrecognized|unknown(?:\\s+(?:field|parameter))?"
const ANTHROPIC_SUBJ_ALT = '(?:(?:parameter|field|feature|mode)\\s+)?(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+available|not\\s+enabled|disallowed|unrecognized|unknown\\s+(?:field|parameter))'
const ANTHROPIC_REFUSAL = makeProviderRefusalPair(ANTHROPIC_MECH_ALT, ANTHROPIC_VERB_ALT, ANTHROPIC_SUBJ_ALT)

const GOOGLE_MECH_ALT =
  'responseJsonSchema|responseSchema|response_schema|response_json_schema|responseMimeType|response_mime_type|JSON\\s+mode|controlled\\s+generation'
const GOOGLE_VERB_ALT = "unknown\\s+name|cannot\\s+find\\s+field|does\\s+not\\s+support|doesn't\\s+support|doesnt\\s+support|unsupported|unrecognized"
const GOOGLE_SUBJ_ALT = '(?:(?:parameter|field|feature|mode)\\s+)?(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+enabled|not\\s+available|unrecognized)'
const GOOGLE_REFUSAL = makeProviderRefusalPair(GOOGLE_MECH_ALT, GOOGLE_VERB_ALT, GOOGLE_SUBJ_ALT)

const OLLAMA_MECH_ALT = 'format\\s+(?:parameter|field|option|schema)|structured\\s+outputs?|json\\s+schema'
const OLLAMA_VERB_ALT = "does\\s+not\\s+support|doesn't\\s+support|doesnt\\s+support|unsupported|unrecognized|unknown\\s+(?:field|parameter)"
const OLLAMA_SUBJ_ALT = '(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|not\\s+available|not\\s+enabled|unrecognized|unknown)'
const OLLAMA_REFUSAL = makeProviderRefusalPair(OLLAMA_MECH_ALT, OLLAMA_VERB_ALT, OLLAMA_SUBJ_ALT)

/**
 * Extracts provider error message strings from JSON error envelopes (e.g.
 * `{"error":"Unsupported JSON schema"}`, `{"error":{"message":"..."}}`, FastAPI `detail`)
 * before refusal classification so enclosing JSON punctuation (`}`) never breaks
 * complete-clause matching (P4R4-17) and echoed request payloads are excluded.
 */
function extractProviderErrorMessages(errBody: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(errBody)
  } catch {
    parsed = undefined
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    const out: string[] = []
    if (Array.isArray(obj.detail)) {
      for (const item of obj.detail) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const msg = (item as Record<string, unknown>).msg
          if (typeof msg === 'string' && msg.trim()) out.push(stripEchoedRequestPayload(msg).trim())
        }
      }
    }
    if (typeof obj.error === 'string' && obj.error.trim()) {
      out.push(stripEchoedRequestPayload(obj.error).trim())
    } else if (obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const err = obj.error as Record<string, unknown>
      if (typeof err.message === 'string' && err.message.trim()) {
        out.push(stripEchoedRequestPayload(err.message).trim())
      }
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      out.push(stripEchoedRequestPayload(obj.message).trim())
    }
    if (typeof obj.detail === 'string' && obj.detail.trim()) {
      out.push(stripEchoedRequestPayload(obj.detail).trim())
    }
    return out
  }
  const plain = stripEchoedRequestPayload(sliceUtf16Safe(errBody, 8192)).trim()
  return plain ? [plain] : []
}

function providerDiagnostics(errBody: string, modelId?: string): string[] {
  const messages = extractProviderErrorMessages(errBody)
  if (messages.some(message => diagnosticForModel(message, modelId) === null)) return []
  return messages.map(message => message.replace(/['"\x60]/g, '').trim())
}

function hasSchemaRejectionBlocker(
  normalized: string,
  nonMechanismParamRe: RegExp = NAMED_NON_MECHANISM_PARAM_RE,
): boolean {
  return (
    NESTED_SCHEMA_PATH_RE.test(normalized) ||
    nonMechanismParamRe.test(normalized) ||
    SCHEMA_CONTENT_COMPLAINT_RE.test(normalized) ||
    SCHEMA_VALIDATION_COMPLAINT_RE.test(normalized) ||
    SCHEMA_SHAPE_RESTRICTION_RE.test(normalized) ||
    SCHEMA_TYPE_OR_FIELD_ERROR_RE.test(normalized)
  )
}

export function isExplicitAnthropicToolUnsupported(errBody: string, modelId?: string): boolean {
  if (!errBody) return false
  const effectiveModelId = typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : undefined
  const normalizedMessages = providerDiagnostics(errBody, effectiveModelId)
  if (!normalizedMessages.length) return false
  const nonMechRe = effectiveModelId
    ? makeNamedNonMechanismParamRe(ANTHROPIC_EXTRA_MECHANISM_ALT, effectiveModelId)
    : ANTHROPIC_NON_MECHANISM_PARAM_RE
  if (
    normalizedMessages.some(
      (n) =>
        /\binput_schema\b|\btools\s*(?:\[\d+\]|\.\d+)/i.test(n) ||
        hasSchemaRejectionBlocker(n, nonMechRe),
    )
  ) {
    return false
  }
  if (classifyHttp4xxError(errBody, effectiveModelId) === 'structured_output') return true
  const pair = effectiveModelId
    ? makeProviderRefusalPair(ANTHROPIC_MECH_ALT, ANTHROPIC_VERB_ALT, ANTHROPIC_SUBJ_ALT, effectiveModelId)
    : ANTHROPIC_REFUSAL
  const matchesAnthropic = (s: string) =>
    matchesCompleteRefusalClause(s, pair.subject) || matchesCompleteRefusalClause(s, pair.verb)
  return matchesAllDiagnosticSentences(normalizedMessages.join('\n'), matchesAnthropic)
}

export function isExplicitGoogleStructuredUnsupported(errBody: string, modelId?: string): boolean {
  if (!errBody) return false
  const effectiveModelId = typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : undefined
  const normalizedMessages = providerDiagnostics(errBody, effectiveModelId)
  if (!normalizedMessages.length) return false
  const nonMechRe = effectiveModelId
    ? makeNamedNonMechanismParamRe(GOOGLE_EXTRA_MECHANISM_ALT, effectiveModelId)
    : GOOGLE_NON_MECHANISM_PARAM_RE
  if (
    normalizedMessages.some(
      (n) =>
        // P4R5-16: Require an actual nested path component after `.` or `[` so terminal
        // punctuation (`Unsupported responseJsonSchema.`) is NOT treated as a property separator.
        /\b(?:responseJsonSchema|responseSchema|response_schema|response_json_schema)\s*(?:\.[A-Za-z0-9_$]|\[)/i.test(
          n,
        ) || hasSchemaRejectionBlocker(n, nonMechRe),
    )
  ) {
    return false
  }
  if (classifyHttp4xxError(errBody, effectiveModelId) === 'structured_output') return true
  const pair = effectiveModelId
    ? makeProviderRefusalPair(GOOGLE_MECH_ALT, GOOGLE_VERB_ALT, GOOGLE_SUBJ_ALT, effectiveModelId)
    : GOOGLE_REFUSAL
  const matchesGoogle = (s: string) =>
    matchesCompleteRefusalClause(s, pair.subject) || matchesCompleteRefusalClause(s, pair.verb)
  return matchesAllDiagnosticSentences(normalizedMessages.join('\n'), matchesGoogle)
}

export function isExplicitOllamaStructuredUnsupported(errBody: string, modelId?: string): boolean {
  if (!errBody) return false
  const effectiveModelId = typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : undefined
  const normalizedMessages = providerDiagnostics(errBody, effectiveModelId)
  if (!normalizedMessages.length) return false
  const nonMechRe = effectiveModelId
    ? makeNamedNonMechanismParamRe(OLLAMA_EXTRA_MECHANISM_ALT, effectiveModelId)
    : OLLAMA_NON_MECHANISM_PARAM_RE
  if (normalizedMessages.some((n) => hasSchemaRejectionBlocker(maskScopedModelId(n, effectiveModelId), nonMechRe))) {
    return false
  }
  if (classifyHttp4xxError(errBody, effectiveModelId) === 'structured_output') return true
  const pair = effectiveModelId
    ? makeProviderRefusalPair(OLLAMA_MECH_ALT, OLLAMA_VERB_ALT, OLLAMA_SUBJ_ALT, effectiveModelId)
    : OLLAMA_REFUSAL
  const matchesOllama = (s: string) =>
    matchesCompleteRefusalClause(s, pair.subject) ||
    matchesCompleteRefusalClause(s, pair.verb) ||
    /^(?:invalid|unsupported)\s+format(?:\s+parameter|\s+option|\s+field)?(?:\s*[:.]?\s*(?:must\s+be\s+json|expected\s+json))?$/i.test(
      s,
    )
  return matchesAllDiagnosticSentences(normalizedMessages.join('\n'), matchesOllama)
}

export async function readBoundedText(
  response: Response,
  maxBytes: number,
  unbilled = false,
  onOversized?: () => void,
  consume?: (bytes: Uint8Array) => void,
): Promise<string> {
  const { bytes, exceeded } = await readBoundedBody(response, maxBytes, { consume, onOversized })
  if (exceeded) reject('provider_unavailable', unbilled)
  return consume ? '' : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

async function discoverDesktopModels(
  input: ListHttpModelsInput,
  signal?: AbortSignal,
  beforePage?: () => void,
): Promise<DiscoveryObservation> {
  if (!input || typeof input !== 'object') throw Error('invalid_connection')
  const providerId = input.providerId
  const baseUrl = httpBaseUrl(input)
  const apiKey = input.apiKey
  if (signal?.aborted) reject('cancelled', true)
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const result = await discoverHttpModels(providerId, baseUrl, apiKey ?? null, {
      signal: combined,
      fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
      beforePage: () => {
        try {
          beforePage?.()
        } catch (error) {
          if (error instanceof Failure) throw error
          reject('connection_changed', true)
        }
      },
      checkBody: raw => rejectEcho(raw, apiKey),
      selectModel: ({ id, label, images }) => {
        if (!isValidModelId(providerId, id) || (apiKey && id.includes(apiKey))) return null
        return { id, label: label.trim() && !containsAuthUrl(label) ? label.trim() : id, images }
      },
    })
    // Use only completed observations of this exact endpoint, model and credential.
    // A refresh replaces the previous declaration. No extra probes or PDF bytes.
    if (result.status === 'connected') {
      for (const { id, images } of result.catalog) {
        const scope = capabilityCacheKey(providerId, baseUrl, id, apiKey)
        if (images === false) cacheCapability(textOnlyModels, scope)
        else textOnlyModels.delete(scope)
      }
    }
    result.catalog.sort(({ id: a }, { id: b }) => (a < b ? -1 : a > b ? 1 : 0))
    return result
  } catch (error) {
    if (signal?.aborted) reject('cancelled', true)
    if (timeout.aborted) reject('timed_out', true)
    if (error instanceof Failure) throw error
    reject('provider_unavailable', true)
  }
}

export async function listHttpModels(
  input: ListHttpModelsInput,
  signal?: AbortSignal,
  beforePage?: () => void,
): Promise<HttpModelInfo[]> {
  const result = await discoverDesktopModels(input, signal, beforePage)
  if (result.status === 'authentication_failed') reject('credential_rejected', true)
  if (result.status !== 'connected') reject('provider_unavailable', true)
  return result.catalog.map(({ id, label }) => (label !== id ? { id, label } : { id }))
}

export async function probeProviderConnection(
  input: {
    provider: ProviderKind
    baseUrl?: string | null
    apiKey?: string
    codexModels?: (signal?: AbortSignal) => Promise<CodexCatalogResult>
    claudeExecutable?: ClaudeExecutableInput
    /** Optional synchronous revalidation hook invoked immediately before every HTTP pagination request (P4R6-7, P4R7-2). */
    beforePage?: () => void
  },
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const checkedAt = new Date().toISOString()
  const fail = (status: Exclude<ProbeStatus, 'connected'>, message: string): ProbeResult => ({
    checkedAt,
    status,
    message,
    catalog: [],
  })
  if (input.provider === 'codex-cli') {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const cat = input.codexModels ? await input.codexModels(combined) : await listCodexModels(combined)
      if (cat.status === 'ready') {
        const catalog = cat.models.map(m => ({ id: m.id, label: m.label || m.id }))
        return { checkedAt, ...connectedCatalog(catalog) }
      }
      if (cat.status === 'not_installed') return fail('not_installed', 'Codex CLI is not installed.')
      if (cat.status === 'unauthenticated') return fail('authentication_failed', 'Codex CLI is not authenticated.')
      return fail('discovery_failed', 'Codex CLI could not list models.')
    } catch {
      if (signal?.aborted) reject('cancelled', true)
      if (timeout.aborted) return fail('timed_out', 'The provider check timed out.')
      return fail('discovery_failed', 'Codex CLI could not list models.')
    }
  }
  if (input.provider === 'claude-code') {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const status = await checkClaudeAuthStatus(combined, input.claudeExecutable)
      if (status.state === 'authenticated') {
        const catalog = CLAUDE_STATIC_MODELS.map(id => ({ id, label: id }))
        return { checkedAt, ...connectedCatalog(catalog) }
      }
      if (status.state === 'not_installed') return fail('not_installed', 'Claude Code CLI is not installed.')
      if (status.state === 'unauthenticated') return fail('authentication_failed', 'Claude Code CLI is not authenticated.')
      return fail('discovery_failed', 'Claude Code CLI could not verify authentication.')
    } catch {
      if (signal?.aborted) reject('cancelled', true)
      if (timeout.aborted) return fail('timed_out', 'The provider check timed out.')
      return fail('discovery_failed', 'Claude Code CLI could not verify authentication.')
    }
  }
  try {
    const result = await discoverDesktopModels(
      { providerId: input.provider, baseUrl: input.baseUrl, apiKey: input.apiKey },
      signal,
      input.beforePage,
    )
    return { checkedAt, ...result }
  } catch (error) {
    if (signal?.aborted) reject('cancelled', true)
    const code = error instanceof Error ? error.message : ''
    if (code === 'connection_changed') {
      throw Error('connection_changed')
    }
    if (code === 'credential_rejected' || code === 'credential_missing') {
      return fail('authentication_failed', 'The provider rejected authentication.')
    }
    if (code === 'timed_out') {
      return fail('timed_out', 'The provider check timed out.')
    }
    if (code === 'invalid_connection') {
      return fail('discovery_failed', 'The connection configuration is invalid.')
    }
    return fail('unreachable', 'The provider could not be reached.')
  }
}

type HttpReply = Reply & { promptOnly?: boolean }

// The default HTTP client can otherwise time out before the extraction's own inactivity limit.
// Scope this dispatcher to extraction requests. Connection, probe and sign-in limits stay unchanged.
const extractionAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

async function fetchWithCallTimeout(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onProviderData?: () => void,
): Promise<{ response: Response; clear: () => void; abort: () => void; wasTimeout: () => boolean }> {
  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort()
  }, timeoutMs)
  timer.unref()
  const combined = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal
  const clear = () => clearTimeout(timer)
  const abort = () => {
    clearTimeout(timer)
    timeoutController.abort()
  }
  const wasTimeout = () => timedOut && !signal?.aborted
  try {
    const response = await fetch(url, {
      ...init, redirect: 'error', signal: combined,
      ...(onProviderData ? { dispatcher: extractionAgent } : {}),
    })
    if (!response.body || !onProviderData) return { response, clear, abort, wasTimeout }
    // A format refusal can precede an authorized fallback under the same worker timer.
    // Count its bytes too. The bounded reader still enforces each response's size limit.
    const progress = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.byteLength && !combined.aborted) {
          timer.refresh()
          onProviderData()
        }
        controller.enqueue(chunk)
      },
    })
    const tracked = new Response(response.body.pipeThrough(progress), { status: response.status, headers: response.headers })
    return { response: tracked, clear, abort, wasTimeout }
  } catch (error) {
    clear()
    if (signal?.aborted) reject('cancelled')
    // Post-submission timeout is unknown-outcome (NOT unbilled!).
    if (wasTimeout()) reject(onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
    throw error
  }
}

function promptOnlySystem(
  system: string,
  responseFormat: ResponseFormat,
  hiddenPromptSchema?: Record<string, unknown>,
): string {
  return (
    system +
    (responseFormat === 'json_schema' && hiddenPromptSchema
      ? '\nReply JSON schema:\n' + JSON.stringify(hiddenPromptSchema)
      : '') +
    (responseFormat === 'json_schema'
      ? '\nReturn ONLY a single valid JSON object matching the schema above, with no Markdown fences or commentary.'
      : '\nReturn ONLY a single valid JSON object, with no Markdown fences or commentary.')
  )
}

async function runVerifyRetry(beforeRetry: BeforeRetry | undefined, signal: AbortSignal | undefined) {
  if (!beforeRetry) return
  try {
    await beforeRetry()
  } catch (error) {
    if (error instanceof Failure) throw error
    if (error instanceof Error && error.message) throw new Failure(error.message, true)
    throw new Failure('connection_changed', true)
  }
  signal?.throwIfAborted()
}

/**
 * P4R7-2: Synchronous pre-dispatch verification invoked with ZERO intervening awaits immediately
 * before `fetch(...)` (on both initial dispatch and retries) so a queued Forget or credential
 * rotation can never commit after an async keychain read and before the HTTP request leaves.
 */
function runVerifyDispatchSync(config: ModelConfig, signal: AbortSignal | undefined): void {
  signal?.throwIfAborted()
  if (!config.verifyBeforeDispatchSync) return
  try {
    config.verifyBeforeDispatchSync()
  } catch (error) {
    if (error instanceof Failure) throw error
    if (error instanceof Error && error.message) throw new Failure(error.message, true)
    throw new Failure('connection_changed', true)
  }
  signal?.throwIfAborted()
}

export type TokenizeRequest = Pick<Request, 'system' | 'user' | 'schema'> & { probe: boolean }
export type TokenCount = { count: number; context: number; fingerprint?: string }

function schemaSystem(system: string, schema?: Record<string, unknown>) {
  return schema ? system + '\nReply JSON schema:\n' + JSON.stringify(schema) : system
}

/** Native vLLM chat templates must see the same inputs during budgeting and dispatch. */
function nuextractPrompt(request: Pick<Request, 'system' | 'user' | 'schema'>) {
  let template: string
  try { template = JSON.stringify(nuextractTemplate(request.schema)) }
  catch { reject('incompatible_schema', true) }
  return {
    messages: [{ role: 'user', content: request.user }],
    chat_template_kwargs: {
      template,
      instructions: request.system,
      ...THINKING_OFF,
    },
  }
}

/** Only the writer knows the selected destination and credential. The counter sees numbers and a probe digest. */
export async function tokenize(
  config: ModelConfig,
  request: TokenizeRequest,
  signal: AbortSignal,
): Promise<TokenCount | null> {
  config = { ...config }
  validateConfig(config)
  const { id, providerId, baseUrl, apiKey } = config
  if (providerId !== 'vllm') reject('invalid_budget', true)
  const schema = request.schema && format(request.schema)
  const hidden = Boolean(request.schema?.['x-free-hidden'])
  const responseFormat = schema ? 'json_schema' : 'json_object'
  const system = schemaSystem(request.system, hidden ? undefined : schema)
  const promptOnly = promptOnlyCache.has(capabilityCacheKey(providerId, baseUrl, id, apiKey, responseFormat))
  const extra = !noExtraKwargsCache.has(capabilityCacheKey(providerId, baseUrl, id, apiKey))
  const native = nativeFieldProtocol(config)
  const init = providerJsonRequest(providerId, apiKey, native ? {
    model: id, add_generation_prompt: true, ...nuextractPrompt(request),
  } : {
    model: id,
    add_generation_prompt: true,
    messages: [
      { role: 'system', content: promptOnly ? promptOnlySystem(system, responseFormat, hidden ? schema : undefined) : system },
      { role: 'user', content: request.user },
    ],
    ...(extra ? { chat_template_kwargs: THINKING_OFF } : {}),
  })
  // Preserve any routing prefix before the OpenAI API suffix, including behind a reverse proxy.
  const endpoint = appendProviderResource(baseUrl.replace(/\/v1\/*$/, ''), 'tokenize')
  runVerifyDispatchSync(config, signal)
  const { response, clear, abort } = await fetchWithCallTimeout(endpoint, init, signal, 60_000)
  try {
    if (!response.ok) {
      abort()
      if (request.probe && [404, 405, 501].includes(response.status)) return null
      if ([401, 403].includes(response.status)) reject('credential_rejected', true)
      reject(response.status === 429 || response.status >= 500 ? 'provider_unavailable' : 'invalid_budget', true)
    }
    const raw = await readBoundedText(response, HTTP_COMPLETION_MAX_BYTES, false, abort)
    const { count, max_model_len: context, tokens } = object(raw)
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(context) || context < 2 ||
        (tokens !== undefined && (!Array.isArray(tokens) || tokens.length !== count ||
          tokens.some((id: unknown) => typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0)))) {
      reject('invalid_budget', true)
    }
    if (!request.probe) return { count, context }
    // A server without probe IDs cannot establish a stable template for a later replay.
    if (!tokens) return null
    const fingerprint = createHash('sha256').update(JSON.stringify([context, tokens, extra, promptOnly])).digest('hex')
    return { count, context, fingerprint }
  } finally { clear() }
}

// Calibrated by kei_exp.kie.extract.token_lineage. A different served model,
// prompt-only rewrite or partial byte stream has no calibrated token signal.
const REVIEW_MODEL = 'nvidia/Qwen3.8-27B-NVFP4'

function chosenTokens(text: unknown, content: unknown, limit: number): Reply['reviewTokens'] {
  if (typeof text !== 'string' || !text || !Array.isArray(content)) return
  const payload = Buffer.from(text)
  const result: NonNullable<Reply['reviewTokens']> = []
  let offset = 0
  for (const token of content) {
    if (offset === payload.length) break // trailing stop token
    const bytes = token?.bytes, probability = token?.logprob
    if (result.length >= limit ||
        !Array.isArray(bytes) || !bytes.length || offset + bytes.length > payload.length ||
        !bytes.every((byte, i) => byte === payload[offset + i])) return
    offset += bytes.length
    // Keep a gap local to the scalars overlapping that token. The shared
    // scorer abstains for them while preserving other, exactly bound readings.
    result.push([bytes.length, Number.isFinite(probability) && probability <= 0 ? probability : null])
  }
  if (offset === payload.length && result.some(([, p]) => p !== null)) return result
}

function fieldListener(request: Request, nativeFields = false) {
  if (request.onFieldText && request.schema && ['entry', 'document', 'record'].includes(request.stage)) {
    return request.onFieldText
  }
  // Discovery and native Catalog entries still need provider progress when no preview is mounted.
  if (request.onProviderData && (request.stage === 'discovery' || (nativeFields && request.stage === 'entry'))) {
    return () => {}
  }
}

async function completionBody(
  response: Response, abort: () => void, config: ModelConfig, listener?: Request['onFieldText'],
  repeats?: (text: string) => boolean, whitespace?: JsonWhitespace,
) {
  const { providerId, apiKey } = config
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (listener && (type === 'text/event-stream' ||
      (providerId === 'ollama' && (type === 'application/x-ndjson' || type === 'application/ndjson')))) {
    const kind = providerId === 'ollama' || providerId === 'anthropic' || providerId === 'google' ? providerId : 'openai'
    const stream = new FieldStream(kind, listener, raw => rejectEcho(raw, apiKey), delta => {
      if (repeats?.(delta)) reject('invalid_answer')
      if (whitespace?.feed(delta).loop) reject('whitespace_loop')
    })
    try {
      await readBoundedText(response, HTTP_COMPLETION_MAX_BYTES, false, abort, bytes => stream.feed(bytes))
      return stream.result()
    } catch (error) {
      abort()
      if (error instanceof Failure) throw error
      reject('invalid_answer')
    }
  }
  // An endpoint can ignore stream=true and answer in one ordinary response.
  const raw = await readBoundedText(response, HTTP_COMPLETION_MAX_BYTES, false, abort)
  rejectEcho(raw, apiKey)
  const body = object(raw)
  const text = body.choices?.[0]?.message?.content
  if (typeof text === 'string' && repeats?.(text)) reject('invalid_answer')
  return body
}

function rejectsOption(body: string, option: 'logprobs' | 'stream'): boolean {
  const parameter = option === 'logprobs' ? /^(?:top_)?logprobs$/ : /^stream(?:_options)?$/
  let message: unknown
  try {
    const data = JSON.parse(body)
    if (Array.isArray(data?.detail)) {
      return !!data.detail.length && data.detail.every((item: any) =>
        item?.type === 'extra_forbidden' && Array.isArray(item.loc) && item.loc.length === 2 &&
        item.loc[0] === 'body' && typeof item.loc[1] === 'string' && parameter.test(item.loc[1]))
    }
    const error = data?.error ?? data
    if (error?.param != null) {
      if (typeof error.param !== 'string' || !parameter.test(error.param)) return false
      if (error.code === 'unsupported_parameter' || error.code === 'unknown_parameter') return true
    }
    message = typeof error === 'string' ? error : error?.message
  } catch { message = body }
  if (option === 'stream') return typeof message === 'string' &&
    /^(?:(?:unsupported|unknown|unrecognized) (?:field|parameter|argument):? ['"]?stream(?:_options)?['"]?|['"]?stream(?:_options)?['"]? (?:is )?not supported)\.?$/i.test(message.trim())
  return typeof message === 'string' &&
    /^(?:(?:(?:unsupported|unknown|unrecognized) (?:field|parameter|argument):?|(?:this |the )?model does not support) ['"]?(?:top_)?logprobs['"]?|['"]?(?:top_)?logprobs['"]? (?:is |are )?not supported)\.?$/i.test(message.trim())
}

async function http(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  hiddenPromptSchema?: Record<string, unknown>,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
  nativeFields?: ReturnType<typeof nuextractPrompt>,
): Promise<HttpReply> {
  const { id, apiKey, baseUrl, providerId } = config
  const { system, user, schema, max_tokens, responseFormat } = request
  const timeoutMs = request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS
  const extraKey = capabilityCacheKey(providerId, baseUrl, id, apiKey)
  const promptKey = capabilityCacheKey(providerId, baseUrl, id, apiKey, responseFormat)

  // P4R5-1: Verify live credential/pin state BEFORE initial HTTP dispatch (not only on retries).
  await runVerifyRetry(beforeRetry, signal)

  // Native fields and template generation use a single user message. A pre-inference
  // stream refusal may remove streaming, never the required native protocol.
  const native = nativeFields
    ? { model: id, temperature: 0, max_tokens, ...nativeFields }
    : request.nuextractMode && usesNuextractProtocol(providerDescriptors[providerId], id)
      ? templateGenerationRequest(id, system.trim() ? `${system.trim()}\n\n${user}` : user, { maxTokens: max_tokens })
      : null
  let capture = !native && (providerId === 'vllm' || providerId === 'openai-compatible') &&
    id === REVIEW_MODEL && ['entry', 'record', 'document'].includes(request.stage) &&
    responseFormat === 'json_schema' && !request.nuextractMode && !noLogprobsCache.has(extraKey)
  const grammar = request.whitespaceGrammar
  const canRecover = !native && !config.legacyNuExtract && providerId === 'vllm' && request.onProviderData &&
    (request.stage === 'record' || request.stage === 'entry') && responseFormat === 'json_schema'
  let listener = noFieldStreamCache.has(extraKey) || (native && !nativeFields)
    ? undefined : fieldListener(request, !!nativeFields) ?? (canRecover && !request.bufferedFields ? () => {} : undefined)
  let sendExtraKwargs = !native &&
    (providerId === 'openai-compatible' || providerId === 'vllm') && !noExtraKwargsCache.has(extraKey)
  let useStructuredFormat = !native && !grammar && responseFormat !== 'text' && !promptOnlyCache.has(promptKey)

  for (;;) {
    const promptOnly = !!native || (!grammar && responseFormat !== 'text' && !useStructuredFormat)
    const effectiveSystem = !native && promptOnly ? promptOnlySystem(system, responseFormat, hiddenPromptSchema) : system
    const streaming = listener ? { stream: true, stream_options: { include_usage: true } } : {}
    const userContent = request.images?.length
      ? [
          { type: 'text', text: user },
          ...request.images.map(img => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ]
      : user
    const payload: Record<string, unknown> = native ? { ...native, ...streaming } : {
      model: id,
      messages: [{ role: 'system', content: effectiveSystem }, { role: 'user', content: userContent }],
      ...streaming,
      ...(capture && !promptOnly ? { logprobs: true, top_logprobs: 5 } : {}),
      ...(providerId === 'openai'
        ? { max_completion_tokens: max_tokens, store: false }
        : providerId === 'vllm'
          ? {
              max_tokens,
              temperature: 0,
              ...(sendExtraKwargs ? { chat_template_kwargs: THINKING_OFF } : {}),
            }
          : {
              max_tokens,
              temperature: 0,
              ...(sendExtraKwargs
                ? { truncate: false, chat_template_kwargs: THINKING_OFF }
                : {}),
            }),
    }
    if (grammar) {
      payload.structured_outputs = { grammar }
    } else if (useStructuredFormat) {
      if (responseFormat === 'json_schema') {
        payload.response_format = { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } }
      } else if (responseFormat === 'json_object') {
        payload.response_format = { type: 'json_object' }
      }
    }

    const endpoint = appendProviderResource(baseUrl, 'chat/completions')
    const init = providerJsonRequest(providerId, apiKey, payload)
    runVerifyDispatchSync(config, signal)
    const { response, clear, abort, wasTimeout } = await fetchWithCallTimeout(
      endpoint,
      init,
      signal,
      timeoutMs,
      request.onProviderData,
    )
    try {
      if (!response.ok) {
        const errBody = await readBoundedText(response, HTTP_ERROR_MAX_BYTES, false, abort).catch(() => '')
        if ([401, 403].includes(response.status)) reject('credential_rejected', true)
        if (response.status === 429) reject('provider_unavailable', true)
        if (response.status >= 500) reject('provider_unavailable')
        if (response.status === 404) reject('model_not_found', true)
        if (/model.{0,64}(not[_ ]found|does not exist)/i.test(errBody)) reject('model_not_found')

        if (response.status === 400 || response.status === 422) {
          const kind = classifyHttp4xxError(errBody, id)
          if (kind === 'context_exceeded') reject('context_exceeded', true)
          // Only an explicit pre-inference parameter refusal is safe to retry.
          if (listener && rejectsOption(errBody, 'stream')) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(noFieldStreamCache, extraKey)
            listener = undefined
            continue
          }
          if (capture && !promptOnly && rejectsOption(errBody, 'logprobs')) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(noLogprobsCache, extraKey)
            capture = false
            continue
          }
          // Strictly retry extra-kwargs rejection before structured-output fallback so an error body
          // echoing the request's `response_format` never drops structured output or leaks hidden probes.
          if (kind === 'extra_kwargs' && sendExtraKwargs) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(noExtraKwargsCache, extraKey)
            sendExtraKwargs = false
            continue
          }
          if (kind === 'structured_output' && useStructuredFormat) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(promptOnlyCache, promptKey)
            useStructuredFormat = false
            continue
          }
        }
        reject()
      }
      const repeats = nativeFields && request.stage === 'entry' ? repeatedCatalogItems(user) : undefined
      const guarded = canRecover && useStructuredFormat
      const body = await completionBody(response, abort, config, listener, repeats, guarded ? new JsonWhitespace() : undefined)
      const choice = body.choices?.[0]
      const finish = choice?.finish_reason
      if (
        body.choices?.length !== 1 ||
        (finish !== 'stop' && finish !== 'length') ||
        choice.message?.refusal ||
        choice.message?.tool_calls?.length ||
        choice.message?.function_call
      ) {
        reject()
      }
      const inputTokens = body.usage?.prompt_tokens
      const outputTokens = body.usage?.completion_tokens
      if (finish === 'length') {
        const text = typeof choice.message?.content === 'string' ? choice.message.content : ''
        // Distinguish the nature of the cutoff from eligibility for a recovery.
        // A second loop must not look like a short budget and trigger Article subdivision.
        const loop = providerId === 'vllm' && request.onProviderData && ['entry', 'record'].includes(request.stage)
          && new JsonWhitespace().feed(text).dominated
        return {
          text,
          ...(loop && (guarded ? { whitespaceLoop: 'length' as const } : { terminalWhitespace: true as const })),
          inputTokens,
          outputTokens,
          finish: 'length',
          promptOnly,
        }
      }
      const text = choice.message?.content
      const reviewTokens = capture && !promptOnly && body.model === REVIEW_MODEL
        ? chosenTokens(text, choice.logprobs?.content, max_tokens) : undefined
      return { text, inputTokens, outputTokens, promptOnly, ...(reviewTokens ? { reviewTokens } : {}) }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (wasTimeout()) reject(request.onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
      throw error
    } finally {
      clear()
    }
  }
}

async function httpOllama(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  hiddenPromptSchema?: Record<string, unknown>,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
): Promise<HttpReply> {
  const { id, apiKey, baseUrl, providerId } = config
  const { system, user, schema, max_tokens, responseFormat } = request
  const timeoutMs = request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS
  const promptKey = capabilityCacheKey(providerId, baseUrl, id, apiKey, responseFormat)
  let useStructuredFormat = responseFormat !== 'text' && !promptOnlyCache.has(promptKey)

  await runVerifyRetry(beforeRetry, signal)

  for (;;) {
    const promptOnly = responseFormat !== 'text' && !useStructuredFormat
    const effectiveSystem = promptOnly ? promptOnlySystem(system, responseFormat, hiddenPromptSchema) : system
    const payload: Record<string, unknown> = {
      model: id,
      stream: Boolean(fieldListener(request)),
      truncate: false,
      messages: [
        { role: 'system', content: effectiveSystem },
        {
          role: 'user',
          content: user,
          ...(request.images?.length ? { images: request.images.map(img => img.base64) } : {}),
        },
      ],
      options: { temperature: 0, num_predict: max_tokens },
      ...(useStructuredFormat
        ? { format: responseFormat === 'json_schema' && schema ? schema : 'json' }
        : {}),
    }

    // Never read OLLAMA_API_KEY from env; keyless connections remain strictly anonymous.
    const endpoint = appendProviderResource(baseUrl, 'api/chat')
    const init = providerJsonRequest(providerId, apiKey, payload)
    runVerifyDispatchSync(config, signal)
    const { response, clear, abort, wasTimeout } = await fetchWithCallTimeout(
      endpoint,
      init,
      signal,
      timeoutMs,
      request.onProviderData,
    )
    try {
      if (!response.ok) {
        const errBody = await readBoundedText(response, HTTP_ERROR_MAX_BYTES, false, abort).catch(() => '')
        if ([401, 403].includes(response.status)) reject('credential_rejected', true)
        if (response.status === 429) reject('provider_unavailable', true)
        if (response.status >= 500) reject('provider_unavailable')
        if (response.status === 404) reject('model_not_found', true)
        if (/model.{0,64}(not[_ ]found|does not exist)/i.test(errBody)) reject('model_not_found')
        if (response.status === 400 || response.status === 422) {
          const kind = classifyHttp4xxError(errBody, id)
          if (kind === 'context_exceeded') reject('context_exceeded', true)
          if (useStructuredFormat && isExplicitOllamaStructuredUnsupported(errBody, id)) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(promptOnlyCache, promptKey)
            useStructuredFormat = false
            continue
          }
        }
        reject()
      }
      const body = await completionBody(response, abort, config, fieldListener(request))
      if (body.done !== true || !body.message || typeof body.message !== 'object') reject()
      const msg = body.message as Record<string, unknown>
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) reject()
      const doneReason = body.done_reason
      if (doneReason !== undefined && doneReason !== 'stop' && doneReason !== 'length') reject()
      const rawIn = body.prompt_eval_count
      const rawOut = body.eval_count
      if (!Number.isSafeInteger(rawIn) || rawIn < 0 || !Number.isSafeInteger(rawOut) || rawOut < 0) reject()
      // Ollama can report prompt_eval_count: 0 on full KV cache hit; normalize >= 1.
      const inputTokens = Math.max(1, rawIn)
      const outputTokens = rawOut
      if (doneReason === 'length') {
        return {
          text: typeof msg.content === 'string' ? msg.content : '',
          inputTokens,
          outputTokens,
          finish: 'length',
          promptOnly,
        }
      }
      return { text: msg.content as string, inputTokens, outputTokens, promptOnly }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (wasTimeout()) reject(request.onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
      throw error
    } finally {
      clear()
    }
  }
}

function tokenCount(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) reject()
  return value
}

function checkedUsage(inputTokens: number, outputTokens: number, total: unknown) {
  const sum = inputTokens + outputTokens
  if (!Number.isSafeInteger(sum) || (total !== undefined && total !== sum)) reject()
  return { inputTokens, outputTokens }
}

function anthropicUsage(usage: unknown) {
  if (!isRecord(usage)) reject()
  const input = tokenCount(usage.input_tokens) + tokenCount(usage.cache_creation_input_tokens, 0) +
    tokenCount(usage.cache_read_input_tokens, 0)
  return checkedUsage(input, tokenCount(usage.output_tokens), usage.total_tokens)
}

function googleUsage(usage: unknown) {
  if (!isRecord(usage)) reject()
  const prompt = tokenCount(usage.promptTokenCount)
  // Cached tokens are already part of the prompt. Thoughts are additional
  // generated tokens and share the output reservation with the candidates.
  if (!prompt || tokenCount(usage.cachedContentTokenCount, 0) > prompt) reject()
  const input = prompt + tokenCount(usage.toolUsePromptTokenCount, 0)
  const thoughts = tokenCount(usage.thoughtsTokenCount, 0)
  const output = usage.candidatesTokenCount === undefined
    ? tokenCount(usage.totalTokenCount) - input
    : tokenCount(usage.candidatesTokenCount) + thoughts
  if (output < thoughts) reject()
  return checkedUsage(input, output, usage.totalTokenCount)
}

function anthropicContent(text: string, images: readonly RequestImage[]) {
  return [
    { type: 'text', text },
    ...images.map(({ mimeType, base64 }) => ({
      type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 },
    })),
  ]
}

async function httpAnthropic(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  hiddenPromptSchema?: Record<string, unknown>,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
): Promise<HttpReply> {
  const { id, apiKey, baseUrl, providerId } = config
  const { system, user, schema, max_tokens, responseFormat } = request
  const timeoutMs = request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS
  if (!apiKey) reject('credential_missing', true)
  const promptKey = capabilityCacheKey(providerId, baseUrl, id, apiKey, responseFormat)
  // Structured tool inputs arrive as JS objects. Vision needs the original
  // number spellings and any partial JSON for the Python envelope parser.
  let useStructuredTool = !request.images?.length && responseFormat === 'json_schema' && Boolean(schema) && !promptOnlyCache.has(promptKey)

  await runVerifyRetry(beforeRetry, signal)

  for (;;) {
    const promptOnly = responseFormat !== 'text' && !useStructuredTool
    const effectiveSystem = promptOnly ? promptOnlySystem(system, responseFormat, hiddenPromptSchema) : system
    const payload: Record<string, unknown> = {
      model: id,
      max_tokens,
      ...(fieldListener(request) ? { stream: true } : {}),
      temperature: 0,
      system: effectiveSystem,
      messages: [{ role: 'user', content: request.images?.length ? anthropicContent(user, request.images) : user }],
      ...(useStructuredTool && schema
        ? {
            tools: [
              {
                name: 'structured_reply',
                description: 'Return the structured JSON reply matching the required schema.',
                input_schema: schema,
              },
            ],
            tool_choice: { type: 'tool', name: 'structured_reply' },
          }
        : {}),
    }

    const endpoint = appendProviderResource(baseUrl, 'messages')
    const init = providerJsonRequest(providerId, apiKey, payload)
    runVerifyDispatchSync(config, signal)
    const { response, clear, abort, wasTimeout } = await fetchWithCallTimeout(
      endpoint,
      init,
      signal,
      timeoutMs,
      request.onProviderData,
    )
    try {
      if (!response.ok) {
        const errBody = await readBoundedText(response, HTTP_ERROR_MAX_BYTES, false, abort).catch(() => '')
        if ([401, 403].includes(response.status)) reject('credential_rejected', true)
        if (response.status === 429) reject('provider_unavailable', true)
        if (response.status >= 500) reject('provider_unavailable')
        if (response.status === 404) reject('model_not_found', true)
        if (/model.{0,64}(not[_ ]found|does not exist)/i.test(errBody)) reject('model_not_found')
        if (response.status === 400 || response.status === 422) {
          const kind = classifyHttp4xxError(errBody, id)
          if (kind === 'context_exceeded') reject('context_exceeded', true)
          if (useStructuredTool && isExplicitAnthropicToolUnsupported(errBody, id)) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(promptOnlyCache, promptKey)
            useStructuredTool = false
            continue
          }
        }
        reject()
      }
      const body = await completionBody(response, abort, config, fieldListener(request))
      if (!Array.isArray(body.content)) reject()
      const stopReason = body.stop_reason
      const { inputTokens, outputTokens } = anthropicUsage(body.usage)

      if (stopReason === 'max_tokens' && !request.images?.length) {
        return { text: '', inputTokens, outputTokens, finish: 'length', promptOnly }
      }
      if (useStructuredTool) {
        if (stopReason !== 'tool_use' && stopReason !== 'end_turn') reject()
        const toolBlocks = (body.content as unknown[]).filter(
          (b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_use',
        )
        if (toolBlocks.length !== 1 || toolBlocks[0]!.name !== 'structured_reply') reject()
        const inputObj = toolBlocks[0]!.input
        if (!inputObj || typeof inputObj !== 'object' || Array.isArray(inputObj)) reject()
        return { text: JSON.stringify(inputObj), inputTokens, outputTokens, promptOnly: false }
      }
      if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') reject()
      const blocks = body.content as Record<string, unknown>[]
      if (blocks.some(b => b?.type === 'tool_use')) reject()
      const text = blocks
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text as string)
        .join('')
      if (stopReason === 'max_tokens') return { text, inputTokens, outputTokens, finish: 'length', promptOnly }
      return { text, inputTokens, outputTokens, promptOnly }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (wasTimeout()) reject(request.onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
      throw error
    } finally {
      clear()
    }
  }
}

async function httpGoogle(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  hiddenPromptSchema?: Record<string, unknown>,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
): Promise<HttpReply> {
  const { id, apiKey, baseUrl, providerId } = config
  const { system, user, schema, max_tokens, responseFormat } = request
  const timeoutMs = request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS
  if (!apiKey) reject('credential_missing', true)
  if (!isValidModelId('google', id)) reject('invalid_connection', true)
  const promptKey = capabilityCacheKey(providerId, baseUrl, id, apiKey, responseFormat)
  let useStructuredFormat = responseFormat !== 'text' && !promptOnlyCache.has(promptKey)

  await runVerifyRetry(beforeRetry, signal)

  for (;;) {
    const promptOnly = responseFormat !== 'text' && !useStructuredFormat
    const effectiveSystem = promptOnly ? promptOnlySystem(system, responseFormat, hiddenPromptSchema) : system
    const generationConfig: Record<string, unknown> = {
      temperature: 0,
      maxOutputTokens: max_tokens,
    }
    if (useStructuredFormat) {
      generationConfig.responseMimeType = 'application/json'
      if (responseFormat === 'json_schema' && schema) {
        generationConfig.responseJsonSchema = schema
      }
    }
    const payload = {
      systemInstruction: { parts: [{ text: effectiveSystem }] },
      contents: [{ role: 'user', parts: [
        { text: user },
        ...(request.images ?? []).map(image => ({ inlineData: { mimeType: image.mimeType, data: image.base64 } })),
      ] }],
      generationConfig,
    }
    const method = fieldListener(request) ? 'streamGenerateContent?alt=sse' : 'generateContent'
    const endpoint = appendProviderResource(baseUrl, `models/${encodeURIComponent(id)}:${method}`)
    const init = providerJsonRequest(providerId, apiKey, payload)
    runVerifyDispatchSync(config, signal)
    const { response, clear, abort, wasTimeout } = await fetchWithCallTimeout(
      endpoint,
      init,
      signal,
      timeoutMs,
      request.onProviderData,
    )
    try {
      if (!response.ok) {
        const errBody = await readBoundedText(response, HTTP_ERROR_MAX_BYTES, false, abort).catch(() => '')
        if ([401, 403].includes(response.status)) reject('credential_rejected', true)
        if (response.status === 400 && isGoogleCredentialError(errBody)) {
          reject('credential_rejected', true)
        }
        if (response.status === 429) reject('provider_unavailable', true)
        if (response.status >= 500) reject('provider_unavailable')
        if (response.status === 404) reject('model_not_found', true)
        if (/model.{0,64}(not[_ ]found|does not exist)/i.test(errBody)) reject('model_not_found')
        if (response.status === 400 || response.status === 422) {
          const kind = classifyHttp4xxError(errBody, id)
          if (kind === 'context_exceeded') reject('context_exceeded', true)
          if (useStructuredFormat && isExplicitGoogleStructuredUnsupported(errBody, id)) {
            await runVerifyRetry(beforeRetry, signal)
            cacheCapability(promptOnlyCache, promptKey)
            useStructuredFormat = false
            continue
          }
        }
        reject()
      }
      const body = await completionBody(response, abort, config, fieldListener(request))
      if (!Array.isArray(body.candidates) || body.candidates.length !== 1) reject()
      const candidate = body.candidates[0] as Record<string, unknown>
      const finishReason = candidate.finishReason
      if (finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS') reject()
      const content = candidate.content as Record<string, unknown> | undefined
      const parts = Array.isArray(content?.parts) ? (content.parts as Record<string, unknown>[]) : []
      if (parts.some(p => p?.functionCall !== undefined || p?.executableCode !== undefined)) reject()
      const text = parts
        .filter(p => p?.thought !== true && typeof p.text === 'string')
        .map(p => p.text as string)
        .join('')
      const { inputTokens, outputTokens } = googleUsage(body.usageMetadata)
      if (finishReason === 'MAX_TOKENS') {
        return { text, inputTokens, outputTokens, finish: 'length', promptOnly }
      }
      return { text, inputTokens, outputTokens, promptOnly }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (wasTimeout()) reject(request.onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
      throw error
    } finally {
      clear()
    }
  }
}

const disabled = [
  'apps', 'browser_use', 'browser_use_external', 'code_mode', 'code_mode_host', 'computer_use', 'context_management',
  'hooks', 'image_generation', 'in_app_local_automation', 'memories', 'multi_agent', 'multi_agent_v2', 'plugins',
  'remote_plugin', 'remote_control', 'shell_snapshot', 'shell_tool', 'skill_mcp_dependency_install', 'tool_suggest', 'unified_exec',
]
const restrictions = {
  model_provider: 'openai', model_providers: {}, cli_auth_credentials_store: 'keyring',
  web_search: 'disabled', 'tools.web_search': false, mcp_servers: {}, notify: [],
  'features.skip_host_skill_discovery': true, project_doc_max_bytes: 0, model_auto_compact_token_limit: 1_000_000_000,
  'analytics.enabled': false, 'otel.exporter': 'none', 'otel.trace_exporter': 'none', 'otel.log_user_prompt': false,
  'history.persistence': 'none', ...Object.fromEntries(disabled.map(k => ['features.' + k, false])),
}
const configFlags = Object.entries(restrictions).flatMap(([k, v]) => ['-c', k + '=' + JSON.stringify(v)])
const inherited = ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LANG', 'LC_ALL']

export type CodexExecutable = string[] | { command: string[]; direct: boolean; env?: Record<string, string> }
export type CodexExecutableResolver = (signal?: AbortSignal) => Promise<CodexAcquireResult>
export type CodexExecutableInput = CodexExecutable | CodexExecutableResolver | null
export type CodexPackageOptions = { required?: boolean; devFallback?: boolean }

const reservedWindowsName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

function resolveContained(pkgReal: string, relPath: string, kind: 'file' | 'dir'): string | null {
  if (!relPath || typeof relPath !== 'string' || isAbsolute(relPath) || relPath.includes('\0') || relPath.includes('\\')) {
    return null
  }
  const parts = relPath.split('/')
  if (!parts.length || parts.some(p => !p || p === '.' || p === '..' || /[\x00-\x1f\x7f:]/.test(p) || reservedWindowsName.test(p))) {
    return null
  }
  let cur = pkgReal
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i])
    const st = lstatSync(cur, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink()) return null
    const isLast = i === parts.length - 1
    if (!isLast || kind === 'dir') {
      if (!st.isDirectory()) return null
    } else {
      if (!st.isFile() || st.nlink !== 1) return null
    }
  }
  try {
    const resolved = realpathSync.native(cur)
    return resolved.startsWith(pkgReal + sep) ? resolved : null
  } catch {
    return null
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function resolveCodexExecutable(
  pkgDir = process.env.FREE_CODEX_PACKAGE,
  options?: CodexPackageOptions,
): { command: string[]; direct: boolean; env?: Record<string, string> } | null {
  const required = options?.required ?? process.env.FREE_CODEX_REQUIRED === '1'
  const devFallback = options?.devFallback ?? process.env.FREE_CODEX_DEV_FALLBACK === '1'
  const fallback = () => (devFallback && !required ? { command: ['codex'], direct: false } : null)

  if (!pkgDir || !pkgDir.trim()) return fallback()
  const pkgStat = lstatSync(pkgDir, { throwIfNoEntry: false })
  if (!pkgStat) return fallback()
  if (pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) return null

  let pkgReal: string
  try {
    pkgReal = realpathSync.native(pkgDir)
    const realStat = lstatSync(pkgReal)
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) return null
  } catch {
    return null
  }

  const manifestPath = join(pkgReal, 'codex-package.json')
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!manifestStat) return fallback()
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.nlink !== 1 || manifestStat.size > 1024 * 1024) {
    return null
  }

  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) return null
  const m = rawManifest as Record<string, unknown>
  if (
    m.layoutVersion !== 1 ||
    typeof m.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(m.version) ||
    typeof m.target !== 'string' || !/^[\w.-]+$/.test(m.target) ||
    m.variant !== 'codex-app-server' ||
    typeof m.entrypoint !== 'string' ||
    typeof m.execServer !== 'string' ||
    typeof m.pathDir !== 'string' ||
    (m.resourcesDir != null && typeof m.resourcesDir !== 'string') ||
    (m.target.includes('windows') && typeof m.resourcesDir !== 'string')
  ) {
    return null
  }

  const entrypointPath = resolveContained(pkgReal, m.entrypoint, 'file')
  const execServerPath = resolveContained(pkgReal, m.execServer, 'file')
  const pathDirPath = resolveContained(pkgReal, m.pathDir, 'dir')
  const resourcesDirPath = typeof m.resourcesDir === 'string' ? resolveContained(pkgReal, m.resourcesDir, 'dir') : undefined
  if (!entrypointPath || !execServerPath || !pathDirPath || (m.resourcesDir != null && !resourcesDirPath)) return null

  if (process.platform !== 'win32') {
    try {
      accessSync(entrypointPath, fsConstants.X_OK)
      accessSync(execServerPath, fsConstants.X_OK)
    } catch {
      return null
    }
  }

  const versionsPath = join(dirname(pkgReal), 'versions.json')
  const versionsStat = lstatSync(versionsPath, { throwIfNoEntry: false })
  if (versionsStat) {
    if (versionsStat.isSymbolicLink() || !versionsStat.isFile() || versionsStat.nlink !== 1 || versionsStat.size > 16 * 1024 * 1024) {
      return null
    }
    let parsedVersions: unknown
    try {
      parsedVersions = JSON.parse(readFileSync(versionsPath, 'utf8'))
    } catch {
      return null
    }
    if (!parsedVersions || typeof parsedVersions !== 'object' || Array.isArray(parsedVersions)) return null
    const codexMeta = (parsedVersions as Record<string, unknown>).codex
    if (codexMeta !== undefined) {
      if (!codexMeta || typeof codexMeta !== 'object' || Array.isArray(codexMeta)) return null
      const meta = codexMeta as Record<string, unknown>
      if (meta.version !== m.version || meta.target !== m.target) return null
      if (meta.entrypoint !== undefined && meta.entrypoint !== m.entrypoint) return null
      if (meta.files !== undefined) {
        if (!meta.files || typeof meta.files !== 'object' || Array.isArray(meta.files)) return null
        const files = meta.files as Record<string, unknown>
        if (typeof files[m.entrypoint] !== 'string' || typeof files[m.execServer] !== 'string') return null
        for (const [rel, expected] of Object.entries(files)) {
          if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return null
          const contained = resolveContained(pkgReal, rel, 'file')
          if (!contained || sha256File(contained) !== expected) return null
        }
      }
    }
  }

  const pathEntries = [pathDirPath, process.env.PATH].filter((v): v is string => !!v)
  return {
    command: [entrypointPath, '--listen', 'stdio://'],
    direct: true,
    env: { PATH: pathEntries.join(delimiter) },
  }
}

function buildCodexLaunch(executable?: CodexExecutable | null) {
  const resolved = executable === undefined ? resolveCodexExecutable() : executable
  if (!resolved) return null
  const descriptor = Array.isArray(resolved) ? { command: resolved, direct: false } : resolved
  if (!descriptor.command.length || !descriptor.command[0]) return null
  const launchArgs = descriptor.direct
    ? [...descriptor.command.slice(1), ...configFlags]
    : [...descriptor.command.slice(1), 'app-server', '--stdio', ...configFlags]
  return {
    bin: descriptor.command[0],
    args: launchArgs,
    envOverrides: descriptor.env,
  }
}

function buildCodexEnv(envOverrides?: Record<string, string>): Record<string, string> | null {
  let codexHome = process.env.CODEX_HOME?.trim() ? process.env.CODEX_HOME : undefined
  if (codexHome && process.platform === 'win32' && /^\\\\\?\\[a-z]:[\\/]/i.test(codexHome)) {
    codexHome = codexHome.slice(4)
  }
  if ((process.env.FREE_CODEX_REQUIRED === '1' || process.env.FREE_CODEX_RUNTIME_ROOT?.trim()) && !codexHome) return null
  const env: Record<string, string> = {}
  for (const k of inherited) {
    if (k === 'CODEX_HOME') {
      if (codexHome) env.CODEX_HOME = codexHome
      continue
    }
    const value = process.env[k]
    if (value !== undefined) env[k] = value
  }
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (k === 'CODEX_HOME') continue
      if (v !== undefined) env[k] = v
    }
  }
  return env
}

async function acquireCodexLaunch(
  executable?: CodexExecutableInput,
  signal?: AbortSignal,
): Promise<
  | { ok: true; launch: { bin: string; args: string[]; envOverrides?: Record<string, string> }; lease?: CodexExecutableLease }
  | { ok: false; code: string }
> {
  if (typeof executable === 'function') {
    const acquired = await executable(signal)
    if (!acquired.ok) return { ok: false, code: acquired.code }
    const launch = buildCodexLaunch(acquired.lease.executable)
    if (!launch) {
      acquired.lease.release()
      return { ok: false, code: 'provider_unavailable' }
    }
    return { ok: true, launch, lease: acquired.lease }
  }
  const launch = buildCodexLaunch(executable)
  if (!launch) return { ok: false, code: 'provider_unavailable' }
  return { ok: true, launch }
}

function isPlatformBlockedError(error?: NodeJS.ErrnoException): boolean {
  return error?.code === 'EACCES' || error?.code === 'ENOEXEC' || error?.code === 'EPERM'
}

// Keep discovery and the per-turn image capability check on the same catalog rules.
function codexCatalogId(entry: any): string | undefined {
  if (!entry || typeof entry !== 'object' || entry.hidden === true) return
  const id = typeof entry.model === 'string' ? entry.model : entry.id
  if (typeof id !== 'string' || !/^[\w][\w.:-]{0,121}$/.test(id)) return
  if (Array.isArray(entry.supportedReasoningEfforts) &&
      !entry.supportedReasoningEfforts.some((o: any) => o?.reasoningEffort === 'low')) return
  return id
}

function allowedCodexItem(item: { type?: string } | null) {
  return ['userMessage', 'agentMessage', 'reasoning'].includes(item?.type ?? '')
}

async function codex(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  cwd: string,
  executable?: CodexExecutableInput,
  signal?: AbortSignal,
  beforeDispatch?: BeforeRetry,
): Promise<Reply> {
  const { id: model, codexAccountPin: accountPin } = config
  if (signal?.aborted) reject('cancelled', true)
  const verifyPreDispatch = () => runVerifyRetry(beforeDispatch, signal)
  let acquired: Awaited<ReturnType<typeof acquireCodexLaunch>>
  try {
    acquired = await acquireCodexLaunch(executable, signal)
  } catch {
    if (signal?.aborted) reject('cancelled', true)
    reject('provider_unavailable', true)
  }
  if (!acquired.ok) reject(acquired.code, true)
  const { launch, lease } = acquired
  if (signal?.aborted) {
    lease?.release()
    reject('cancelled', true)
  }
  try {
    await verifyPreDispatch()
  } catch (error) {
    lease?.release()
    throw error
  }
  const env = buildCodexEnv(launch.envOverrides)
  if (!env) {
    lease?.release()
    reject('provider_unavailable', true)
  }
  let child: ChildProcess
  try {
    child = spawn(launch.bin, launch.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  } catch (error) {
    lease?.release()
    const err = error as NodeJS.ErrnoException
    if (isPlatformBlockedError(err)) reject('codex_platform_blocked', true)
    if (err?.code === 'ENOENT') reject('codex_not_installed', true)
    reject('provider_unavailable', true)
  }
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let spawnError: NodeJS.ErrnoException | undefined
  const kill = () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') }
  signal?.addEventListener('abort', kill, { once: true })
  child.once('error', error => {
    spawnError = error as NodeJS.ErrnoException
    lines.close()
  })
  child.stdin!.on('error', kill)
  const send = (method: string, id?: number, params?: unknown) =>
    child.stdin!.write(JSON.stringify({ method, id, params }) + '\n')
  let mcp_servers = {}
  let waiting = 1, thread = '', turn = '', text = '', inputTokens = -1, outputTokens = -1
  let submitted = false
  let catalogCursors: Set<string> | undefined
  let modelFound = false
  const startThread = async () => {
    await verifyPreDispatch()
    runVerifyDispatchSync(config, signal)
    send('thread/start', waiting, {
      model, modelProvider: 'openai', allowProviderModelFallback: false, cwd, ephemeral: true, config: { ...restrictions, mcp_servers },
      approvalPolicy: 'never', sandbox: 'read-only', environments: [], selectedCapabilityRoots: [], dynamicTools: [],
      baseInstructions: request.system,
      developerInstructions: request.responseFormat === 'text'
        ? 'Do not use tools or compact the source.'
        : 'Return only the requested JSON. Do not use tools or compact the source.',
    })
  }
  try {
    send('initialize', 1, { clientInfo: { name: 'free-desktop', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false } })
    for await (const line of lines) {
      signal?.throwIfAborted()
      const { id, method, params: p, result, error } = object(line)
      const issue = error ?? p?.error ?? p?.turn?.error
      if (issue) {
        const info = issue.codexErrorInfo ?? issue.data?.codexErrorInfo
        if (info === 'unauthorized' || id === 3) reject('credential_rejected', !submitted)
        if (info === 'modelNotFound' || /model.{0,64}(not found|does not exist)/i.test(issue.message)) reject('model_not_found', !submitted)
        if (info === 'badRequest' || /schema|format/i.test(issue.message)) reject()
        reject('provider_unavailable')
      }
      // A completed turn can include items even without separate item events.
      const items = (result?.turn ?? p?.turn)?.items
      if (items !== undefined && (!Array.isArray(items) || !items.every(allowedCodexItem))) reject()
      if (id != null) {
        if (method != null || id !== waiting++) reject()
        if (id === 1) {
          send('initialized')
          send('config/read', 2, { cwd, includeLayers: false })
        } else if (id === 2) {
          // Check the CLI's effective destination before sending any extraction content.
          const c = result?.config
          if (!c || (c.model_provider ?? 'openai') !== 'openai' || c.openai_base_url || c.model_providers?.openai ||
              c.cli_auth_credentials_store !== 'keyring' ||
              (c.chatgpt_base_url && !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(c.chatgpt_base_url))) reject('provider_unavailable')
          mcp_servers = Object.fromEntries(Object.keys(c.mcp_servers ?? {}).map(id => [id, {enabled: false}]))
          send('account/read', 3, { refreshToken: false })
        } else if (id === 3) {
          if (result?.account?.type !== 'chatgpt') reject('credential_rejected', true)
          const accountFp = codexAccountFingerprint(result?.account)
          if (accountPin) {
            if (accountPin.fingerprint !== undefined && accountPin.fingerprint !== accountFp) {
              reject('connection_changed', true)
            }
            accountPin.fingerprint = accountFp
          }
          if (request.images?.length) {
            // A text-only model can silently drop images. Check in this same
            // verified session before sending either instructions or page data.
            catalogCursors = new Set()
            send('model/list', waiting, { includeHidden: false, limit: 100, cursor: null })
          } else await startThread()
        } else if (catalogCursors) {
          if (!Array.isArray(result?.data)) reject('provider_unavailable', true)
          // A later catalog page can contradict an earlier declaration for the same ID.
          for (const entry of result.data) {
            if (codexCatalogId(entry) !== model) continue
            modelFound = true
            // ModelListResponse v2 defaults an omitted inputModalities to text and image.
            if (entry.inputModalities !== undefined &&
                (!Array.isArray(entry.inputModalities) || !entry.inputModalities.includes('image')))
              reject('vision_unsupported', true)
          }
          const cursor = result.nextCursor
          if (cursor != null) {
            if (typeof cursor !== 'string' || !cursor || catalogCursors.has(cursor) || catalogCursors.size >= 99)
              reject('provider_unavailable', true)
            catalogCursors.add(cursor)
            send('model/list', waiting, { includeHidden: false, limit: 100, cursor })
            continue
          }
          if (!modelFound) reject('model_not_found', true)
          catalogCursors = undefined
          await startThread()
        } else if (!thread) {
          if (result?.model !== model || result.modelProvider !== 'openai' || result.thread?.modelProvider !== 'openai')
            reject('model_not_found', true)
          if (!result.thread.id || result.thread.ephemeral !== true || result.instructionSources?.length ||
              result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false ||
              (request.images?.length && (result.thread.path != null || result.thread.turns?.length))) reject('incompatible_schema', true)
          thread = result.thread.id
          await verifyPreDispatch()
          runVerifyDispatchSync(config, signal)
          submitted = true
          send('turn/start', waiting, {
            threadId: thread,
            model,
            effort: 'low',
            environments: [],
            ...(request.responseFormat === 'json_schema' && request.schema ? { outputSchema: request.schema } : {}),
            input: [
              { type: 'text', text: request.user, text_elements: [] },
              ...(request.images ?? []).map(image => ({
                type: 'image', url: `data:${image.mimeType};base64,${image.base64}`,
              })),
            ],
          })
        } else if (!turn && result?.turn?.id) turn = result.turn.id
        else reject()
        continue
      }
      if ((thread && p?.threadId && p.threadId !== thread) || (turn && p?.turnId && p.turnId !== turn)) reject()
      if (method === 'model/rerouted') reject('model_not_found', !submitted)
      if (typeof method !== 'string' || method === 'thread/compacted' ||
          /^(?:hook|mcpServer|command|process|autoApprovalReview|serverRequest)\//.test(method) ||
          /^item\/(?:commandExecution|fileChange|mcpToolCall|autoApprovalReview|permissions|tool)\//.test(method) ||
          (method === 'thread/status/changed' && p?.status?.activeFlags?.length)) reject()
      // Only output from this turn is progress. A CLI can keep publishing
      // account or token statistics even when no new answer is arriving.
      if (turn && p?.threadId === thread && p?.turnId === turn &&
          (method === 'item/agentMessage/delta' || method === 'item/reasoning/textDelta'
            || method === 'item/reasoning/summaryTextDelta') && typeof p.delta === 'string' && p.delta.length) {
        request.onProviderData?.()
      }
      if (method === 'item/started' || method === 'item/completed') {
        if (!allowedCodexItem(p?.item)) reject()
        if (method === 'item/completed' && p.item.type === 'agentMessage' && (!p.item.phase || p.item.phase === 'final_answer')) {
          text = p.item.text
          if (turn && p.threadId === thread && p.turnId === turn && text) request.onProviderData?.()
        }
      } else if (method === 'thread/tokenUsage/updated') {
        inputTokens = p.tokenUsage?.total?.inputTokens
        outputTokens = p.tokenUsage?.total?.outputTokens
      } else if (method === 'turn/completed') {
        if (!turn || p.threadId !== thread || p.turn?.id !== turn || p.turn.status !== 'completed') reject()
        return { text, inputTokens, outputTokens }
      }
    }
    if (isPlatformBlockedError(spawnError)) reject('codex_platform_blocked', true)
    if (spawnError?.code === 'ENOENT') reject('codex_not_installed', true)
    return child.pid ? reject('provider_unavailable') : reject('credential_rejected', true)
  } finally {
    signal?.removeEventListener('abort', kill)
    lines.close()
    child.stdin!.destroy()
    kill()
    await closed
    lease?.release()
  }
}

export type CodexModelInfo = {
  id: string
  label: string
  isDefault: boolean
}
export type CodexCatalogStatus = 'ready' | 'not_installed' | 'unauthenticated' | 'error'
export type CodexCatalogResult = {
  status: CodexCatalogStatus
  models: CodexModelInfo[]
}

export type CodexAuthErrorCode =
  | 'codex_login_failed'
  | 'keyring_unavailable'
  | 'provider_unavailable'
  | 'credential_rejected'
  | 'codex_platform_blocked'
  | 'cancelled'

export type CodexAuthStatus = {
  state: 'not_installed' | 'unauthenticated' | 'pending' | 'authenticated' | 'error'
  loginId?: string
  authUrl?: string
  errorCode?: CodexAuthErrorCode
}

export type CodexLoginStartResult = {
  loginId: string
  authUrl: string
}

export type CodexAuthController = {
  status(): Promise<CodexAuthStatus>
  startLogin(): Promise<CodexLoginStartResult>
  cancelLogin(): Promise<{ cancelled: true }>
  logout(): Promise<{ state: 'unauthenticated' }>
  hasActiveLogin(): boolean
  containsAuthUrl?(text: string): boolean
  dispose(): Promise<void>
}

export function isAllowedCodexLoginUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw || /[\s\x00-\x1f\x7f\\#]/.test(raw)) return false
  const url = URL.parse(raw)
  if (!url) return false
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'auth.openai.com' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    return false
  }
  const rest = raw.slice('https://'.length)
  const boundary = rest.search(/[/?]/)
  const authority = boundary === -1 ? rest : rest.slice(0, boundary)
  if (authority.toLowerCase() !== 'auth.openai.com') return false
  const rawPath = (boundary === -1 ? '' : rest.slice(boundary)).split('?', 1)[0] ?? ''
  if (rawPath !== url.pathname) return false
  return url.pathname === '/oauth/authorize' || url.pathname === '/oauth/authorize/' || url.pathname === '/codex/device'
}

function validateCodexConfig(c: any): CodexAuthErrorCode | null {
  if (
    !c ||
    (c.model_provider ?? 'openai') !== 'openai' ||
    c.openai_base_url ||
    c.model_providers?.openai ||
    (c.chatgpt_base_url && !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(c.chatgpt_base_url))
  ) {
    return 'provider_unavailable'
  }
  if (c.cli_auth_credentials_store !== 'keyring') return 'keyring_unavailable'
  return null
}

function mapCodexAuthError(issue: unknown, fallback: CodexAuthErrorCode): CodexAuthErrorCode {
  const obj = issue && typeof issue === 'object' ? (issue as Record<string, any>) : undefined
  const info = obj?.codexErrorInfo ?? obj?.data?.codexErrorInfo
  const msg = typeof obj?.message === 'string' ? obj.message : typeof issue === 'string' ? issue : ''
  if (info === 'unauthorized') return 'credential_rejected'
  if (info === 'keyringUnavailable' || /keyring|keychain|secret.?service|credential.?store/i.test(msg)) {
    return 'keyring_unavailable'
  }
  if (info === 'cancelled' || /\bcancel(?:led|ed)?\b/i.test(msg)) return 'cancelled'
  return fallback
}

const CODEX_AUTH_ERROR_CODES: ReadonlySet<CodexAuthErrorCode> = new Set([
  'codex_login_failed',
  'keyring_unavailable',
  'provider_unavailable',
  'credential_rejected',
  'codex_platform_blocked',
  'cancelled',
])

function asCodexAuthErrorCode(code: string): CodexAuthErrorCode {
  return CODEX_AUTH_ERROR_CODES.has(code as CodexAuthErrorCode)
    ? (code as CodexAuthErrorCode)
    : 'provider_unavailable'
}

const AUTH_HANDSHAKE_TIMEOUT_MS = 15_000
const AUTH_LOGIN_TIMEOUT_MS = 5 * 60_000
const AUTH_CANCEL_GRACE_MS = 500

function codexAccountFingerprint(account: unknown): string {
  if (!account || typeof account !== 'object' || Array.isArray(account)) return ''
  const entries = Object.entries(account as Record<string, unknown>)
    .filter(([k, v]) => v !== undefined && !/(?:expir|refresh|timestamp|issued|nonce|token)/i.test(k))
    .sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

export function createCodexAuthController(
  resolveExec: () => CodexExecutable | null | Promise<CodexAcquireResult> = () => resolveCodexExecutable(),
  shutdown?: AbortSignal,
  options?: { loginTimeoutMs?: number; onAuthChange?: () => void },
): CodexAuthController {
  type ActiveLogin = {
    loginId: string
    child: ChildProcess
    send: (method: string, id?: number, params?: unknown) => void
    kill: () => void
    closed: Promise<void>
    cleanup: () => Promise<void>
    markCancelled: () => void
    nextId: () => number
  }

  const loginTimeoutMs = options?.loginTimeoutMs ?? AUTH_LOGIN_TIMEOUT_MS
  const onAuthChange = options?.onAuthChange
  let disposed = false
  let inMemoryStatus: CodexAuthStatus | null = null
  const issuedAuthUrls = new Set<string>()
  let activeLogin: ActiveLogin | null = null
  let cancelPendingCount = 0
  const retiringCleanups = new Set<Promise<void>>()
  let startupAbort: AbortController | null = null
  let opQueue: Promise<unknown> = Promise.resolve()

  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = opQueue.then(fn, fn)
    opQueue = run.then(() => {}, () => {})
    return run
  }

  const trackCleanup = (promise: Promise<void>) => {
    retiringCleanups.add(promise)
    void promise.finally(() => {
      retiringCleanups.delete(promise)
    })
    return promise
  }

  const cancelActiveLogin = async (sendRpc: boolean) => {
    const current = activeLogin
    if (current) {
      activeLogin = null
      current.markCancelled()
      if (sendRpc) {
        try {
          current.send('account/login/cancel', current.nextId(), { loginId: current.loginId })
          await Promise.race([
            current.closed,
            new Promise<void>(resolve => setTimeout(resolve, AUTH_CANCEL_GRACE_MS)),
          ])
        } catch {
          // Proceed to unconditional SIGKILL below.
        }
      }
      current.kill()
      await current.cleanup()
    }
    if (retiringCleanups.size > 0) {
      await Promise.allSettled([...retiringCleanups])
    }
  }

  const dispose = async () => {
    disposed = true
    startupAbort?.abort()
    await enqueueOp(async () => {
      await cancelActiveLogin(false)
      inMemoryStatus = null
      issuedAuthUrls.clear()
    })
  }

  if (shutdown) {
    if (shutdown.aborted) {
      disposed = true
    } else {
      shutdown.addEventListener('abort', () => { void dispose() }, { once: true })
    }
  }

  const spawnSession = async () => {
    const raw = await resolveExec()
    let launch: { bin: string; args: string[]; envOverrides?: Record<string, string> } | null
    let lease: CodexExecutableLease | undefined
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'ok' in raw) {
      if (!raw.ok) {
        return raw.code === 'codex_not_installed'
          ? { kind: 'not_installed' as const }
          : { kind: 'env_error' as const, code: raw.code }
      }
      lease = raw.lease
      launch = buildCodexLaunch(lease.executable)
    } else {
      launch = buildCodexLaunch(raw)
    }
    if (!launch) {
      lease?.release()
      return { kind: 'not_installed' as const }
    }
    const env = buildCodexEnv(launch.envOverrides)
    if (!env) {
      lease?.release()
      return { kind: 'env_error' as const, code: 'provider_unavailable' as const }
    }
    let cwd: string
    try {
      cwd = await mkdtemp(join(tmpdir(), 'free-codex-auth-'))
    } catch (error) {
      lease?.release()
      throw error
    }
    let child: ChildProcess
    try {
      child = spawn(launch.bin, launch.args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch (error) {
      await rm(cwd, { force: true, recursive: true, maxRetries: 3 }).catch(() => {})
      lease?.release()
      const err = error as NodeJS.ErrnoException
      if (isPlatformBlockedError(err)) return { kind: 'env_error' as const, code: 'codex_platform_blocked' as const }
      if (err?.code === 'ENOENT') return { kind: 'not_installed' as const }
      return { kind: 'env_error' as const, code: 'provider_unavailable' as const }
    }
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    let spawnError: NodeJS.ErrnoException | undefined
    const kill = () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') }
    child.once('error', error => {
      spawnError = error as NodeJS.ErrnoException
      lines.close()
    })
    child.stdin!.on('error', kill)
    const send = (method: string, id?: number, params?: unknown) =>
      child.stdin!.write(JSON.stringify({ method, id, params }) + '\n')
    const cleanup = async () => {
      try {
        lines.close()
        child.stdin!.destroy()
        kill()
        await closed
        await rm(cwd, { force: true, recursive: true, maxRetries: 3 }).catch(() => {})
      } finally {
        lease?.release()
      }
    }
    return {
      kind: 'ok' as const,
      cwd,
      child,
      lines,
      closed,
      kill,
      send,
      cleanup,
      getSpawnError: () => spawnError,
    }
  }

  const status = async (): Promise<CodexAuthStatus> => {
    if (disposed || shutdown?.aborted) return { state: 'unauthenticated' }
    const awaitedCancel = cancelPendingCount > 0
    if (!awaitedCancel && inMemoryStatus) return { ...inMemoryStatus }
    return enqueueOp(async () => {
      if (disposed || shutdown?.aborted) return { state: 'unauthenticated' }
      if (inMemoryStatus) return { ...inMemoryStatus }
      if (awaitedCancel) return { state: 'unauthenticated' }
      const session = await spawnSession()
      if (session.kind === 'not_installed') return { state: 'not_installed' }
      if (session.kind === 'env_error') return { state: 'error', errorCode: asCodexAuthErrorCode(session.code) }
      const { cwd, lines, kill, send, cleanup, getSpawnError } = session
      const timeout = AbortSignal.timeout(AUTH_HANDSHAKE_TIMEOUT_MS)
      const combined = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout
      const onAbort = () => {
        kill()
        lines.close()
      }
      combined.addEventListener('abort', onAbort, { once: true })
      let waiting = 1
      try {
        send('initialize', 1, {
          clientInfo: { name: 'free-desktop', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
        for await (const line of lines) {
          if (combined.aborted) break
          let msg: Record<string, any>
          try { msg = object(line) }
          catch { return { state: 'error', errorCode: 'provider_unavailable' } }
          const { id, method, result, error } = msg
          if (error) {
            const info = error.codexErrorInfo ?? error.data?.codexErrorInfo
            if (id === 3 && info === 'unauthorized') return { state: 'unauthenticated' }
            return { state: 'error', errorCode: mapCodexAuthError(error, 'provider_unavailable') }
          }
          if (id == null) {
            if (typeof method !== 'string') return { state: 'error', errorCode: 'provider_unavailable' }
            continue
          }
          if (method != null || id !== waiting++) return { state: 'error', errorCode: 'provider_unavailable' }
          if (id === 1) {
            send('initialized')
            send('config/read', 2, { cwd, includeLayers: false })
          } else if (id === 2) {
            const cfgErr = validateCodexConfig(result?.config)
            if (cfgErr) return { state: 'error', errorCode: cfgErr }
            send('account/read', 3, { refreshToken: false })
          } else if (id === 3) {
            return result?.account?.type === 'chatgpt' ? { state: 'authenticated' } : { state: 'unauthenticated' }
          } else {
            return { state: 'error', errorCode: 'provider_unavailable' }
          }
        }
        if (getSpawnError()?.code === 'ENOENT') return { state: 'not_installed' }
        if (isPlatformBlockedError(getSpawnError())) return { state: 'error', errorCode: 'codex_platform_blocked' }
        return { state: 'error', errorCode: 'provider_unavailable' }
      } catch {
        if (getSpawnError()?.code === 'ENOENT') return { state: 'not_installed' }
        if (isPlatformBlockedError(getSpawnError())) return { state: 'error', errorCode: 'codex_platform_blocked' }
        return { state: 'error', errorCode: 'provider_unavailable' }
      } finally {
        combined.removeEventListener('abort', onAbort)
        await cleanup()
      }
    })
  }

  const startLogin = async (): Promise<CodexLoginStartResult> => {
    if (disposed || shutdown?.aborted) reject('cancelled')
    onAuthChange?.()
    startupAbort?.abort()
    return enqueueOp(async () => {
      if (disposed || shutdown?.aborted) reject('cancelled')
      await cancelActiveLogin(true)
      inMemoryStatus = null

      const session = await spawnSession()
      if (session.kind === 'env_error') reject(asCodexAuthErrorCode(session.code))
      if (session.kind !== 'ok') reject('provider_unavailable')
      const { cwd, child, lines, closed, kill, send, cleanup, getSpawnError } = session

      const localAbort = new AbortController()
      startupAbort = localAbort
      const timeout = AbortSignal.timeout(AUTH_HANDSHAKE_TIMEOUT_MS)
      const combined = shutdown
        ? AbortSignal.any([localAbort.signal, shutdown, timeout])
        : AbortSignal.any([localAbort.signal, timeout])
      const onStartupAbort = () => {
        kill()
        lines.close()
      }
      combined.addEventListener('abort', onStartupAbort, { once: true })

      const iter = lines[Symbol.asyncIterator]()
      let waiting = 1
      let loginResult: CodexLoginStartResult | null = null
      let startupClean = false

      try {
        send('initialize', 1, {
          clientInfo: { name: 'free-desktop', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
        while (true) {
          const step = await iter.next()
          if (step.done || combined.aborted) break
          let msg: Record<string, any>
          try { msg = object(step.value) }
          catch { reject('codex_login_failed') }
          const { id, method, result, error } = msg
          if (error) {
            if (id === 2) reject(mapCodexAuthError(error, 'provider_unavailable'))
            reject(mapCodexAuthError(error, 'codex_login_failed'))
          }
          if (id == null) {
            if (typeof method !== 'string') reject('codex_login_failed')
            continue
          }
          if (method != null || id !== waiting++) reject('codex_login_failed')
          if (id === 1) {
            send('initialized')
            send('config/read', 2, { cwd, includeLayers: false })
          } else if (id === 2) {
            const cfgErr = validateCodexConfig(result?.config)
            if (cfgErr) reject(cfgErr)
            send('account/login/start', 3, { type: 'chatgpt' })
          } else if (id === 3) {
            if (
              !result ||
              (result.type !== undefined && result.type !== 'chatgpt') ||
              typeof result.loginId !== 'string' ||
              !result.loginId ||
              typeof result.authUrl !== 'string' ||
              !isAllowedCodexLoginUrl(result.authUrl)
            ) {
              reject('codex_login_failed')
            }
            loginResult = { loginId: result.loginId, authUrl: result.authUrl }
            startupClean = true
            break
          } else {
            reject('codex_login_failed')
          }
        }
        if (!startupClean || !loginResult) {
          if (localAbort.signal.aborted || shutdown?.aborted || disposed) reject('cancelled')
          if (isPlatformBlockedError(getSpawnError())) reject('codex_platform_blocked')
          if (getSpawnError()?.code === 'ENOENT') reject('provider_unavailable')
          reject('codex_login_failed')
        }
      } catch (err) {
        combined.removeEventListener('abort', onStartupAbort)
        if (startupAbort === localAbort) startupAbort = null
        await cleanup()
        if (localAbort.signal.aborted || shutdown?.aborted || disposed) reject('cancelled')
        if (err instanceof Failure) throw err
        reject('codex_login_failed')
      }

      combined.removeEventListener('abort', onStartupAbort)
      if (startupAbort === localAbort) startupAbort = null

      const { loginId, authUrl } = loginResult!
      let cancelledByUs = false
      let nextRpcId = waiting
      let cleanupPromise: Promise<void> | null = null
      let loginTimer: ReturnType<typeof setTimeout> | undefined

      const finalizeCleanup = (): Promise<void> => {
        if (loginTimer !== undefined) {
          clearTimeout(loginTimer)
          loginTimer = undefined
        }
        return (cleanupPromise ??= cleanup())
      }

      const sessionHandle: ActiveLogin = {
        loginId,
        child,
        send,
        kill,
        closed,
        cleanup: finalizeCleanup,
        markCancelled: () => {
          cancelledByUs = true
          if (loginTimer !== undefined) {
            clearTimeout(loginTimer)
            loginTimer = undefined
          }
        },
        nextId: () => nextRpcId++,
      }
      activeLogin = sessionHandle
      if (issuedAuthUrls.size >= 32) {
        const oldest = issuedAuthUrls.values().next().value
        if (oldest !== undefined) issuedAuthUrls.delete(oldest)
      }
      issuedAuthUrls.add(authUrl)
      inMemoryStatus = { state: 'pending', loginId, authUrl }

      loginTimer = setTimeout(() => {
        if (activeLogin !== sessionHandle) return
        if (!cancelledByUs && !disposed && inMemoryStatus?.state === 'pending') {
          inMemoryStatus = { state: 'error', errorCode: 'codex_login_failed' }
        }
        cancelledByUs = true
        const timeoutCleanup = trackCleanup(
          (async () => {
            try {
              send('account/login/cancel', sessionHandle.nextId(), { loginId })
              await Promise.race([
                closed,
                new Promise<void>(resolve => setTimeout(resolve, AUTH_CANCEL_GRACE_MS)),
              ])
            } catch {
              // Proceed to unconditional SIGKILL via finalizeCleanup.
            }
            await finalizeCleanup()
          })().finally(() => {
            if (activeLogin === sessionHandle) activeLogin = null
          }),
        )
        void timeoutCleanup
      }, loginTimeoutMs)
      loginTimer.unref()

      void (async () => {
        let completed = false
        try {
          while (true) {
            const step = await iter.next()
            if (step.done) break
            let msg: Record<string, any>
            try { msg = object(step.value) }
            catch {
              if (!cancelledByUs && !disposed) {
                inMemoryStatus = { state: 'error', errorCode: 'codex_login_failed' }
              }
              break
            }
            const { id, method, params: p, error } = msg
            if (error && id == null) {
              if (!cancelledByUs && !disposed) {
                inMemoryStatus = { state: 'error', errorCode: mapCodexAuthError(error, 'codex_login_failed') }
              }
              break
            }
            if (method === 'account/login/completed') {
              if (p?.loginId != null && p.loginId !== loginId) continue
              completed = true
              if (!cancelledByUs && !disposed) {
                if (p?.success === true) {
                  inMemoryStatus = { state: 'authenticated' }
                  onAuthChange?.()
                } else {
                  inMemoryStatus = {
                    state: 'error',
                    errorCode: mapCodexAuthError({ message: p?.error }, 'codex_login_failed'),
                  }
                }
              }
              break
            }
          }
        } catch {
          if (!cancelledByUs && !disposed && inMemoryStatus?.state === 'pending') {
            inMemoryStatus = { state: 'error', errorCode: 'codex_login_failed' }
          }
        } finally {
          if (!completed && !cancelledByUs && !disposed && inMemoryStatus?.state === 'pending') {
            inMemoryStatus = { state: 'error', errorCode: 'codex_login_failed' }
          }
          const cleanupTask = trackCleanup(finalizeCleanup())
          try {
            await cleanupTask
          } finally {
            if (activeLogin === sessionHandle) activeLogin = null
          }
        }
      })()

      return loginResult!
    })
  }

  const cancelLogin = async (): Promise<{ cancelled: true }> => {
    cancelPendingCount += 1
    if (inMemoryStatus?.state === 'pending' || inMemoryStatus?.state === 'error') {
      inMemoryStatus = null
    }
    startupAbort?.abort()
    try {
      return await enqueueOp(async () => {
        await cancelActiveLogin(true)
        if (inMemoryStatus?.state === 'pending' || inMemoryStatus?.state === 'error') inMemoryStatus = null
        return { cancelled: true as const }
      })
    } finally {
      cancelPendingCount -= 1
    }
  }

  const logout = async (): Promise<{ state: 'unauthenticated' }> => {
    if (disposed || shutdown?.aborted) reject('cancelled')
    onAuthChange?.()
    startupAbort?.abort()
    return enqueueOp(async () => {
      if (disposed || shutdown?.aborted) reject('cancelled')
      await cancelActiveLogin(true)
      inMemoryStatus = null

      const session = await spawnSession()
      if (session.kind === 'env_error') reject(asCodexAuthErrorCode(session.code))
      if (session.kind !== 'ok') reject('provider_unavailable')
      const { cwd, lines, kill, send, cleanup, getSpawnError } = session
      const timeout = AbortSignal.timeout(AUTH_HANDSHAKE_TIMEOUT_MS)
      const combined = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout
      const onAbort = () => {
        kill()
        lines.close()
      }
      combined.addEventListener('abort', onAbort, { once: true })
      let waiting = 1
      try {
        send('initialize', 1, {
          clientInfo: { name: 'free-desktop', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
        for await (const line of lines) {
          if (combined.aborted) break
          let msg: Record<string, any>
          try { msg = object(line) }
          catch { reject('provider_unavailable') }
          const { id, method, result, error } = msg
          if (error) {
            const info = error.codexErrorInfo ?? error.data?.codexErrorInfo
            if (id === 4 && info === 'unauthorized') {
              inMemoryStatus = null
              onAuthChange?.()
              return { state: 'unauthenticated' }
            }
            if (id === 2) reject(mapCodexAuthError(error, 'provider_unavailable'))
            reject(mapCodexAuthError(error, 'provider_unavailable'))
          }
          if (id == null) {
            if (typeof method !== 'string') reject('provider_unavailable')
            continue
          }
          if (method != null || id !== waiting++) reject('provider_unavailable')
          if (id === 1) {
            send('initialized')
            send('config/read', 2, { cwd, includeLayers: false })
          } else if (id === 2) {
            const cfgErr = validateCodexConfig(result?.config)
            if (cfgErr) reject(cfgErr)
            send('account/logout', 3, {})
          } else if (id === 3) {
            send('account/read', 4, { refreshToken: false })
          } else if (id === 4) {
            if (result?.account?.type === 'chatgpt') reject('codex_login_failed')
            inMemoryStatus = null
            onAuthChange?.()
            return { state: 'unauthenticated' }
          } else {
            reject('provider_unavailable')
          }
        }
        if (shutdown?.aborted || disposed) reject('cancelled')
        if (isPlatformBlockedError(getSpawnError())) reject('codex_platform_blocked')
        reject('provider_unavailable')
      } finally {
        combined.removeEventListener('abort', onAbort)
        await cleanup()
      }
    })
  }

  const hasActiveLogin = () => !!activeLogin
  const containsAuthUrl = (text: string) => {
    if (!text) return false
    if (inMemoryStatus?.authUrl && text.includes(inMemoryStatus.authUrl)) return true
    for (const url of issuedAuthUrls) {
      if (text.includes(url)) return true
    }
    return false
  }

  return { status, startLogin, cancelLogin, logout, hasActiveLogin, containsAuthUrl, dispose }
}

export async function listCodexModels(signal?: AbortSignal, executable?: CodexExecutableInput): Promise<CodexCatalogResult> {
  if (signal?.aborted) reject('cancelled')
  const acquired = await acquireCodexLaunch(executable, signal)
  if (!acquired.ok) {
    return { status: acquired.code === 'codex_not_installed' || acquired.code === 'provider_unavailable' ? 'not_installed' : 'error', models: [] }
  }
  const { launch, lease } = acquired
  const env = buildCodexEnv(launch.envOverrides)
  if (!env) {
    lease?.release()
    return { status: 'error', models: [] }
  }
  let cwd: string
  try {
    cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
  } catch (error) {
    lease?.release()
    throw error
  }
  try {
    if (signal?.aborted) reject('cancelled')
    const timeout = AbortSignal.timeout(15_000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let child: ChildProcess
    try {
      child = spawn(launch.bin, launch.args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err?.code === 'ENOENT') return { status: 'not_installed', models: [] }
      return { status: 'error', models: [] }
    }
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    let spawnError: NodeJS.ErrnoException | undefined
    const kill = () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') }
    const onAbort = () => {
      kill()
      lines.close()
    }
    combined.addEventListener('abort', onAbort, { once: true })
    child.once('error', error => {
      spawnError = error as NodeJS.ErrnoException
      lines.close()
    })
    child.stdin!.on('error', kill)
    const send = (method: string, id?: number, params?: unknown) =>
      child.stdin!.write(JSON.stringify({ method, id, params }) + '\n')
    let waiting = 1
    let pages = 0
    const models: CodexModelInfo[] = []
    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    try {
      send('initialize', 1, {
        clientInfo: { name: 'free-desktop', version: '1' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      for await (const line of lines) {
        if (signal?.aborted) reject('cancelled')
        if (timeout.aborted) return { status: 'error', models: [] }
        let msg: Record<string, any>
        try { msg = object(line) }
        catch { return { status: 'error', models: [] } }
        const { id, method, result, error } = msg
        if (error) {
          const info = error.codexErrorInfo ?? error.data?.codexErrorInfo
          if (info === 'unauthorized' || (id === 3 && waiting === 3)) {
            return { status: 'unauthenticated', models: [] }
          }
          return { status: 'error', models: [] }
        }
        if (id == null) {
          if (typeof method !== 'string') return { status: 'error', models: [] }
          continue
        }
        if (method != null || id !== waiting++) return { status: 'error', models: [] }
        if (id === 1) {
          send('initialized')
          send('config/read', 2, { cwd, includeLayers: false })
        } else if (id === 2) {
          const c = result?.config
          if (
            !c ||
            (c.model_provider ?? 'openai') !== 'openai' ||
            c.openai_base_url ||
            c.model_providers?.openai ||
            c.cli_auth_credentials_store !== 'keyring' ||
            (c.chatgpt_base_url && !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(c.chatgpt_base_url))
          ) {
            return { status: 'error', models: [] }
          }
          send('account/read', 3, { refreshToken: false })
        } else if (id === 3) {
          if (result?.account?.type !== 'chatgpt') return { status: 'unauthenticated', models: [] }
          pages = 1
          send('model/list', 4, { includeHidden: false, limit: 100, cursor: null })
        } else {
          if (!Array.isArray(result?.data)) return { status: 'error', models: [] }
          for (const entry of result.data) {
            const modelId = codexCatalogId(entry)
            if (!modelId || seenIds.has(modelId)) continue
            seenIds.add(modelId)
            const label =
              (typeof entry.displayName === 'string' && entry.displayName.trim()) ||
              (typeof entry.name === 'string' && entry.name.trim()) ||
              modelId
            models.push({ id: modelId, label, isDefault: entry.isDefault === true })
          }
          const cursor = result.nextCursor
          if (cursor == null) return { status: 'ready', models }
          if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor) || pages >= 100) {
            return { status: 'error', models: [] }
          }
          seenCursors.add(cursor)
          pages += 1
          send('model/list', waiting, { includeHidden: false, limit: 100, cursor })
        }
      }
      child.stdin!.destroy()
      kill()
      await closed
      if (signal?.aborted) reject('cancelled')
      if (timeout.aborted) return { status: 'error', models: [] }
      if (spawnError?.code === 'ENOENT') return { status: 'not_installed', models: [] }
      return { status: 'error', models: [] }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (error instanceof Failure && error.message === 'cancelled') throw error
      child.stdin!.destroy()
      kill()
      await closed
      if (spawnError?.code === 'ENOENT') return { status: 'not_installed', models: [] }
      return { status: 'error', models: [] }
    } finally {
      combined.removeEventListener('abort', onAbort)
      lines.close()
      child.stdin!.destroy()
      kill()
      await closed
    }
  } finally {
    try {
      await rm(cwd, { force: true, recursive: true, maxRetries: 3 }).catch(() => {})
    } finally {
      lease?.release()
    }
  }
}

export type ClaudeExecutableInput = string[] | null
export type ClaudeAuthStatus = {
  state: 'authenticated' | 'unauthenticated' | 'not_installed' | 'error'
  accountFingerprint?: string
}

const CLAUDE_INHERITED = [
  'PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LANG', 'LC_ALL',
] as const

export function buildClaudeEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of CLAUDE_INHERITED) {
    const v = process.env[k]
    if (v !== undefined) env[k] = v
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) env[k] = v
    }
  }
  return env
}

function isRunnableFile(candidate: string): string | null {
  try {
    const real = realpathSync.native(candidate)
    const st = lstatSync(real)
    if (!st.isFile()) return null
    if (process.platform !== 'win32') accessSync(real, fsConstants.X_OK)
    return real
  } catch {
    return null
  }
}

export function resolveClaudeExecutable(explicit?: ClaudeExecutableInput): { bin: string; prefixArgs: string[] } | null {
  if (explicit === null) return null
  if (Array.isArray(explicit)) {
    if (!explicit.length || !explicit[0] || !isAbsolute(explicit[0])) return null
    const bin = isRunnableFile(explicit[0])
    return bin ? { bin, prefixArgs: explicit.slice(1) } : null
  }
  const envBin = process.env.FREE_CLAUDE_BIN?.trim()
  if (envBin) {
    if (!isAbsolute(envBin)) return null
    const bin = isRunnableFile(envBin)
    return bin ? { bin, prefixArgs: [] } : null
  }
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude']
  const dirs = [
    join(homedir(), '.local', 'bin'),
    ...(process.env.PATH ? process.env.PATH.split(delimiter).filter(Boolean) : []),
  ]
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue
    for (const name of names) {
      const resolved = isRunnableFile(join(dir, name))
      if (resolved) return { bin: resolved, prefixArgs: [] }
    }
  }
  return null
}

// Extraction runs in prompt-only mode. Protocol chatter, empty deltas and echoed
// assistant messages must not keep the call alive or become the final answer.
function claudeExtractionEvent(line: string): 'result' | 'delta' | null {
  const event = object(line)
  if (event.type === 'result') return 'result'
  if (event.type === 'system') {
    if (event.subtype === 'compact_boundary' || (event.subtype === 'init' &&
        (event.tools?.length || event.mcp_servers?.length))) reject()
    return null
  }
  const allowedBlock = (block: { type?: string }) =>
    block?.type === 'text' || block?.type === 'thinking' || block?.type === 'redacted_thinking'
  if (event.type === 'assistant') {
    const content = event.message?.content
    if (!Array.isArray(content) || !content.every(allowedBlock)) reject()
    return null
  }
  if (event.type !== 'stream_event') return null
  const part = event.event
  if (part?.type === 'content_block_start' && !allowedBlock(part.content_block)) reject()
  const delta = part?.delta
  const value = delta?.type === 'text_delta' ? delta.text
    : delta?.type === 'thinking_delta' ? delta.thinking
      : delta?.type === 'input_json_delta' ? delta.partial_json : null
  return typeof value === 'string' && value.length ? 'delta' : null
}

async function runBoundedProcess(
  bin: string,
  args: string[],
  options: {
    cwd: string
    env: Record<string, string>
    stdinText?: string
    onLine?: (line: string) => void
    signal?: AbortSignal
    timeoutMs: number
    onProviderData?: () => void
    maxStdoutBytes: number
    maxStderrBytes: number
  },
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: NodeJS.ErrnoException }> {
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), options.timeoutMs)
  timer.unref()
  const combined = options.signal ? AbortSignal.any([options.signal, timeoutController.signal]) : timeoutController.signal

  let child: ChildProcess
  try {
    child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    clearTimeout(timer)
    return { stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: error as NodeJS.ErrnoException }
  }

  const outChunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let outBytes = 0
  let errBytes = 0
  let outOverflow = false
  let spawnError: NodeJS.ErrnoException | undefined
  const kill = () => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
  }
  const onAbort = () => kill()
  combined.addEventListener('abort', onAbort, { once: true })

  child.once('error', err => {
    spawnError = err as NodeJS.ErrnoException
  })
  child.stdin!.on('error', () => kill())
  const progress = options.onProviderData
  let invalidStream = false
  child.stdout!.on('data', (chunk: Buffer) => {
    outBytes += chunk.byteLength
    if (outBytes > options.maxStdoutBytes) {
      outOverflow = true
      kill()
      return
    }
    if (!options.onLine && !progress) outChunks.push(chunk)
  })
  // Inspect stream-json as it arrives. A control request can wait for an
  // answer indefinitely. Never acknowledge it or buffer the whole transcript.
  let lineFailure: Failure | undefined
  const lines = options.onLine ? createInterface({ input: child.stdout!, crlfDelay: Infinity }) : undefined
  lines?.on('error', () => {
    lineFailure ??= new Failure('provider_unavailable')
    kill()
  })
  lines?.on('line', line => {
    if (outOverflow || lineFailure || !line.trim()) return
    try { options.onLine!(line) }
    catch (error) {
      lineFailure = error instanceof Failure ? error : new Failure('incompatible_schema')
      kill()
    }
  })
  if (progress) {
    // Count all wire bytes above, but retain only one validated result line.
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    const invalid = () => { invalidStream = true; kill() }
    lines.on('error', invalid)
    lines.on('line', line => {
      if (combined.aborted || invalidStream || outOverflow || !line.trim()) return
      try {
        const output = claudeExtractionEvent(line)
        if (!output) return
        if (outChunks.length) return invalid()
        if (output === 'result') outChunks.push(Buffer.from(line))
        timer.refresh()
        progress()
      } catch {
        invalid()
      }
    })
  }
  child.stderr!.on('data', (chunk: Buffer) => {
    if (errBytes >= options.maxStderrBytes) return
    const keep = chunk.subarray(0, Math.max(0, options.maxStderrBytes - errBytes))
    errBytes += keep.byteLength
    errChunks.push(keep)
  })

  if (options.stdinText !== undefined) {
    child.stdin!.end(options.stdinText, 'utf8')
  } else {
    child.stdin!.end()
  }

  const exitCode = await new Promise<number | null>(resolve => {
    child.once('close', code => resolve(code))
  })
  clearTimeout(timer)
  combined.removeEventListener('abort', onAbort)
  lines?.close()
  if (lineFailure) throw lineFailure
  if (invalidStream && !combined.aborted) reject()
  if (outOverflow) {
    return {
      stdout: '',
      stderr: 'output_limit_exceeded',
      exitCode: -1,
      timedOut: false,
    }
  }
  return {
    stdout: Buffer.concat(outChunks).toString('utf8'),
    stderr: Buffer.concat(errChunks).toString('utf8'),
    exitCode,
    timedOut: timeoutController.signal.aborted && !options.signal?.aborted,
    spawnError,
  }
}

function nonEmptyIdentityField(obj: Record<string, unknown>, field: string): string {
  const value = obj[field]
  return typeof value === 'string' ? value.trim() : ''
}

function claudeAccountFingerprint(parsed: Record<string, unknown>): string | null {
  const nestedAccount =
    parsed.account && typeof parsed.account === 'object' && !Array.isArray(parsed.account)
      ? (parsed.account as Record<string, unknown>)
      : null
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const top = nonEmptyIdentityField(parsed, k)
      if (top) return top
      if (nestedAccount) {
        const sub = nonEmptyIdentityField(nestedAccount, k)
        if (sub) return sub
      }
    }
    return ''
  }
  const accountId = pick(
    'accountId',
    'account_id',
    'accountUuid',
    'account_uuid',
    'userId',
    'user_id',
    'userUuid',
    'user_uuid',
    'uuid',
    'sub',
  )
  const email = pick('email')
  const orgId = pick('orgId', 'org_id', 'organizationId', 'organization_id')
  const storedOrgUuid = pick('storedLoginOrganizationUuid')
  // P4R2-5 + P4R3-2: Require an INDIVIDUAL account identifier or email — org identifiers alone cannot
  // distinguish two researchers in the same organization and are retained as additional components only.
  if (!accountId && !email) return null
  const authMethod = nonEmptyIdentityField(parsed, 'authMethod')
  const parts = ['claude-code', authMethod, accountId, email, orgId, storedOrgUuid]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export async function checkClaudeAuthStatus(
  signal?: AbortSignal,
  executable?: ClaudeExecutableInput,
  existingCwd?: string,
): Promise<ClaudeAuthStatus> {
  if (signal?.aborted) reject('cancelled', true)
  const resolved = resolveClaudeExecutable(executable)
  if (!resolved) return { state: 'not_installed' }
  const ownsCwd = !existingCwd
  const cwd = existingCwd ?? (await mkdtemp(join(tmpdir(), 'free-claude-')))
  try {
    const res = await runBoundedProcess(
      resolved.bin,
      [...resolved.prefixArgs, 'auth', 'status', '--json'],
      {
        cwd,
        env: buildClaudeEnv(),
        signal,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 256 * 1024,
        maxStderrBytes: 64 * 1024,
      },
    )
    if (signal?.aborted) reject('cancelled', true)
    if (res.spawnError?.code === 'ENOENT') return { state: 'not_installed' }
    if (res.spawnError || res.timedOut) return { state: 'error' }
    let parsed: Record<string, unknown> | null = null
    try {
      const candidate = JSON.parse(res.stdout.trim())
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>
      }
    } catch { /* non-JSON output */ }
    if (parsed && parsed.loggedIn === true && res.exitCode === 0) {
      const fp = claudeAccountFingerprint(parsed)
      if (!fp) return { state: 'error' }
      return { state: 'authenticated', accountFingerprint: fp }
    }
    if (
      (parsed && parsed.loggedIn === false) ||
      /\b(not logged in|unauthori[sz]ed|auth(?:entication)?|login|sign in)\b/i.test(`${res.stdout} ${res.stderr}`)
    ) {
      return { state: 'unauthenticated' }
    }
    return res.exitCode === 0 ? { state: 'unauthenticated' } : { state: 'error' }
  } finally {
    // P4R4-1: Only remove the temp dir when checkClaudeAuthStatus created it itself.
    // When called from claudeCode(), the caller owns the isolated temp dir and cleans it
    // strictly AFTER completion dispatch so zero awaits occur between auth exit and spawn().
    if (ownsCwd) {
      await rm(cwd, { force: true, recursive: true, maxRetries: 3 }).catch(() => {})
    }
  }
}

const CLAUDE_STATIC_SYSTEM_PROMPT =
  'Follow the instructions and output format provided on stdin. Return only the requested output and do not invoke any tools.'

// Streamed input requires streamed output. Only a single, tool-free SDK
// turn may produce a PDF answer. Keep events and diagnostics off the saved reply.
function claudeVisionStream(model: string) {
  let result: Record<string, any> | undefined
  let initialized = false
  let selected: string | undefined
  const verifyModel = (value: unknown) => {
    if (typeof value !== 'string' || !value) reject()
    // Claude expands the desktop's aliases and can append a context suffix.
    const name = value.replace(/\[1m\]$/i, '')
    const alias = CLAUDE_STATIC_MODELS.some(id => model === id)
    if (alias && name === model) return
    if (name !== model && !(alias && name.startsWith(`claude-${model}-`))) reject('model_not_found')
    if (selected && name !== selected) reject('model_not_found')
    selected = name
  }
  const onLine = (line: string) => {
    const event = object(line)
    checkJsonKeys(line)
    if (event.parent_tool_use_id != null || event.tool_use_id != null ||
        event.tool_use_result != null || event.prevent_continuation) reject()
    if (event.type === 'system') {
      if (event.subtype === 'init') {
        if (initialized || result || !Array.isArray(event.tools) || event.tools.length ||
            !Array.isArray(event.mcp_servers) || event.mcp_servers.length || event.plugins?.length ||
            (event.permissionMode !== undefined && event.permissionMode !== 'dontAsk')) reject()
        verifyModel(event.model)
        initialized = true
      } else if (event.subtype === 'status') {
        if ((event.status != null && event.status !== 'requesting') || event.compact_result != null || event.compact_error != null ||
            (event.permissionMode !== undefined && event.permissionMode !== 'dontAsk')) reject()
      } else if (event.subtype === 'session_state_changed') {
        if (event.state !== 'running' && event.state !== 'idle') reject()
      } else if (!['thinking_tokens', 'notification', 'informational'].includes(event.subtype)) reject()
    } else if (event.type === 'assistant') {
      const message = event.message
      if (result || event.aborted || event.subagent_type != null || !Array.isArray(message?.content) ||
          message.content.some((block: any) => !['text', 'thinking', 'redacted_thinking'].includes(block?.type)) ||
          (message.stop_reason != null && !['end_turn', 'max_tokens'].includes(message.stop_reason))) reject()
      if (message.model && !event.error) verifyModel(message.model)
    } else if (event.type === 'result') {
      if (result || event.deferred_tool_use != null || event.queued_turn_count > 0) reject()
      result = event
    } else if (event.type !== 'rate_limit_event') {
      // No tool progress, permission/control requests, subagents or user replays.
      reject()
    }
  }
  const readResult = (): Record<string, unknown> => {
    if (!result) reject('provider_unavailable')
    if (result.subtype !== 'success' || result.is_error === true) return result
    if (!initialized || result.is_error !== false || result.num_turns !== 1 ||
        !Array.isArray(result.permission_denials) || result.permission_denials.length ||
        (result.terminal_reason != null && result.terminal_reason !== 'completed') ||
        result.structured_output != null || !['end_turn', 'max_tokens'].includes(result.stop_reason)) reject()
    const models = Object.keys(result.modelUsage ?? {})
    if (models.length !== 1) reject()
    verifyModel(models[0])
    const usage = result.modelUsage[models[0]!]
    const server = result.usage?.server_tool_use
    if (!usage || typeof usage !== 'object' || Array.isArray(usage) || usage.webSearchRequests ||
        (usage.provider != null && usage.provider !== 'firstParty') ||
        (server != null && (typeof server !== 'object' || Array.isArray(server) ||
          Object.values(server).some(n => n !== 0)))) reject()
    // The per-model totals include auxiliary calls. A single isolated turn
    // must account for the entire query when the CLI reports those totals.
    for (const [modelField, turnField] of [
      ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
      ['cacheReadInputTokens', 'cache_read_input_tokens'], ['cacheCreationInputTokens', 'cache_creation_input_tokens'],
    ] as const) {
      if (usage[modelField] !== undefined && usage[modelField] !== (result.usage?.[turnField] ?? 0)) reject()
    }
    return result
  }
  return { onLine, readResult }
}

async function claudeCode(
  model: string,
  request: Request & { responseFormat: ResponseFormat },
  cwd: string,
  executable?: ClaudeExecutableInput,
  signal?: AbortSignal,
  beforeDispatch?: BeforeRetry,
  accountPin?: ClaudeAccountPin,
  hiddenPromptSchema?: Record<string, unknown>,
): Promise<HttpReply> {
  if (signal?.aborted) reject('cancelled', true)
  const resolved = resolveClaudeExecutable(executable)
  if (!resolved) reject('claude_not_installed', true)

  // P4R3-1 + P4R4-1: Complete ALL async config/keychain verification BEFORE the final live Claude
  // account check, reuse our isolated completion temp dir so ZERO awaits (not even temp-dir rm)
  // occur between auth status exit and spawning `claude`.
  await runVerifyRetry(beforeDispatch, signal)

  const auth = await checkClaudeAuthStatus(signal, executable, cwd)
  if (auth.state === 'not_installed') reject('claude_not_installed', true)
  if (auth.state === 'unauthenticated') reject('credential_rejected', true)
  if (auth.state !== 'authenticated' || !auth.accountFingerprint) reject('provider_unavailable', true)
  if (accountPin) {
    if (accountPin.fingerprint && accountPin.fingerprint !== auth.accountFingerprint) {
      reject('connection_changed', true)
    }
    accountPin.fingerprint = auth.accountFingerprint
  }

  // Synchronous-only final check (zero awaits) immediately before spawning `claude`.
  if (signal?.aborted) reject('cancelled', true)
  if (accountPin?.verifySync) {
    try {
      accountPin.verifySync()
    } catch (error) {
      if (error instanceof Error && error.message === 'cancelled') reject('cancelled', true)
      reject('connection_changed', true)
    }
  }

  // Keep argv strictly limited to static controls and validated model IDs (P4-4):
  // ALL dynamic system prompts, researcher correction guidance, schemas, and user text travel over stdin only.
  const effectiveSystem =
    request.responseFormat === 'text'
      ? request.system
      : promptOnlySystem(request.system, request.responseFormat, hiddenPromptSchema)
  const stdinPrompt = `${effectiveSystem}\n\n${request.user}`
  const vision = request.images?.length ? claudeVisionStream(model) : undefined
  const stdinText = request.images?.length ? JSON.stringify({
    type: 'user', session_id: '', parent_tool_use_id: null,
    message: { role: 'user', content: anthropicContent(stdinPrompt, request.images) },
  }) + '\n' : stdinPrompt
  const args = [
    ...resolved.prefixArgs,
    '-p',
    ...(vision
      ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--max-turns', '1']
      : ['--output-format', ...(request.onProviderData ? ['stream-json', '--verbose', '--include-partial-messages'] : ['json'])]),
    '--model', model,
    '--tools', '',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--no-session-persistence',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
    '--system-prompt', CLAUDE_STATIC_SYSTEM_PROMPT,
  ]
  const res = await runBoundedProcess(resolved.bin, args, {
    cwd,
    env: buildClaudeEnv(vision ? {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
      CLAUDE_CODE_MAX_RETRIES: '0',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(request.max_tokens),
      DISABLE_AUTO_COMPACT: '1',
    } : undefined),
    stdinText,
    onLine: vision?.onLine,
    signal,
    timeoutMs: request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS,
    onProviderData: request.onProviderData,
    maxStdoutBytes: HTTP_COMPLETION_MAX_BYTES,
    maxStderrBytes: 256 * 1024,
  })
  if (signal?.aborted) reject('cancelled')
  if (res.spawnError?.code === 'ENOENT') reject('claude_not_installed', true)
  if (res.spawnError) reject('provider_unavailable', true)
  if (res.timedOut) reject(request.onProviderData ? 'inference_timeout' : 'provider_unavailable', false)
  if (res.stderr === 'output_limit_exceeded') reject('provider_unavailable', false)

  let parsed: Record<string, unknown>
  try {
    parsed = vision ? vision.readResult() : object(res.stdout.trim())
  } catch (error) {
    if (vision && error instanceof Failure && error.message !== 'provider_unavailable') throw error
    if (/\b(not logged in|unauthori[sz]ed|auth(?:entication)?)\b/i.test(res.stderr)) {
      reject('credential_rejected', true)
    }
    if (CONTEXT_LENGTH_RE.test(res.stderr)) reject('context_exceeded', true)
    reject('provider_unavailable', false)
  }

  const structured = vision ? undefined : checkJsonKeys(res.stdout)
  // Hard failure on ANY tool invocation, multi-turn loop, or permission denial!
  if (Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0) {
    reject('incompatible_schema', false)
  }
  if (typeof parsed.num_turns === 'number' && parsed.num_turns > 1) {
    reject('incompatible_schema', false)
  }
  if (parsed.is_error === true || res.exitCode !== 0 || parsed.subtype !== 'success') {
    const errText = `${typeof parsed.result === 'string' ? parsed.result : ''} ${res.stderr}`
    if (/\b(not logged in|unauthori[sz]ed|auth(?:entication)?|oauth|login)\b/i.test(errText)) {
      reject('credential_rejected', true)
    }
    if (CONTEXT_LENGTH_RE.test(errText)) reject('context_exceeded', true)
    if (parsed.subtype === 'error_max_turns') reject('incompatible_schema', false)
    reject('provider_unavailable', false)
  }

  const { inputTokens: used, outputTokens } = anthropicUsage(parsed.usage)
  // Keep the historical text reader's minimum. PDF calls require positive reported input.
  const inputTokens = vision ? used : Math.max(1, used)
  if (vision) {
    if (typeof parsed.result !== 'string') reject()
    return { text: parsed.result, inputTokens, outputTokens, promptOnly: true,
      ...(parsed.stop_reason === 'max_tokens' ? { finish: 'length' } : {}) }
  }

  if (
    request.responseFormat === 'json_schema' &&
    parsed.structured_output &&
    typeof parsed.structured_output === 'object' &&
    !Array.isArray(parsed.structured_output)
  ) {
    if (!structured) reject()
    return { text: structured, inputTokens, outputTokens, promptOnly: false }
  }
  if (typeof parsed.result !== 'string') reject('incompatible_schema', false)
  return { text: parsed.result, inputTokens, outputTokens, promptOnly: true }
}

// The wire schema stays closed. The PDF reader also accepts answers that
// omit envelope metadata. Check the data shape before applying that exception.
// Python checks exact decimals and continuation state from the original text.
function validPageData(value: unknown, spec: unknown, partial = false): boolean {
  if (!isRecord(spec)) return false
  const types = Array.isArray(spec.type) ? spec.type : [spec.type]
  if (value === null) return types.includes('null')
  switch (types[0]) {
    case 'object': {
      const fields = spec.properties
      return isRecord(value) && isRecord(fields) &&
        (partial || Object.keys(fields).every(key => Object.hasOwn(value, key))) &&
        Object.entries(value).every(([key, child]) => Object.hasOwn(fields, key) && validPageData(child, fields[key], partial))
    }
    case 'array':
      // Continuations may omit fields, but a returned array item must be complete.
      return Array.isArray(value) && (typeof spec.maxItems !== 'number' || value.length <= spec.maxItems) &&
        value.every(item => validPageData(item, spec.items))
    case 'string':
      return typeof value === 'string' && !value.includes('\0') && (!Array.isArray(spec.enum) || spec.enum.includes(value))
    case 'number': return Number.isFinite(value)
    case 'integer': return Number.isSafeInteger(value)
    case 'boolean': return typeof value === 'boolean'
    default: return false
  }
}

function hasPageValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasPageValue)
  if (isRecord(value)) return Object.values(value).some(hasPageValue)
  return value !== null && (typeof value !== 'string' || value.trim() !== '')
}

function pageEnvelope(stage: string, schema: Record<string, unknown>, reply: Record<string, unknown>) {
  const fields = schema.properties
  if (!isRecord(fields) || !isRecord(fields.data) || fields.data.type !== 'object' ||
      !isRecord(fields.refs) || fields.refs.type !== 'array' ||
      !isRecord(fields.more) || fields.more.type !== 'boolean' ||
      !isRecord(fields.cursor) || !Array.isArray(fields.cursor.type) ||
      !fields.cursor.type.includes('string') || !fields.cursor.type.includes('null') ||
      Object.keys(fields).some(key => !['data', 'refs', 'more', 'cursor', 'continues_prev'].includes(key))) return false
  const catalog = Object.hasOwn(fields, 'continues_prev')
  if (catalog && (!isRecord(fields.continues_prev) || fields.continues_prev.type !== 'boolean')) return false
  const { data, refs, more, cursor, continues_prev } = reply
  const continuing = stage === 'vision:continue'
  if ((refs != null && !Array.isArray(refs)) || (more != null && typeof more !== 'boolean') ||
      (cursor != null && typeof cursor !== 'string') || (continues_prev !== undefined && typeof continues_prev !== 'boolean') ||
      (stage === 'vision:verification' && more) || !isRecord(data) ||
      !validPageData(data, fields.data, continuing || more === true)) reject()
  if (catalog) {
    if (!Array.isArray(data.records) || !data.records.every(hasPageValue) || (more && !hasPageValue(data))) reject()
  } else if (!Object.keys(data).length && (!continuing || more)) reject()
  return true
}

export async function complete(
  config: ModelConfig,
  request: Request,
  signal?: AbortSignal,
  executable?: CodexExecutableInput,
  beforeRetry?: BeforeRetry,
  claudeExecutable?: ClaudeExecutableInput,
): Promise<Reply> {
  config = { ...config }
  validateConfig(config)
  const responseFormat: ResponseFormat = request.responseFormat ?? (request.schema ? 'json_schema' : 'json_object')
  if (request.whitespaceGrammar !== undefined && (
    !request.whitespaceGrammar || config.providerId !== 'vllm' || !request.onProviderData ||
    responseFormat !== 'json_schema' || !['entry', 'record'].includes(request.stage) || request.nuextractMode ||
    usesNuextractProtocol(providerDescriptors.vllm, config.id)
  )) reject('incompatible_schema', true)
  const hiddenSchema = Boolean(request.schema?.['x-free-hidden'])
  let schema: Record<string, unknown> | undefined
  let decoding: Record<string, unknown> | undefined
  if (responseFormat === 'json_schema') {
    if (!request.schema) reject()
    // Keep the exact native constraints in the prompt and the Python validator.
    schema = format(request.schema)
    decoding = format(schema, true)
  }
  try {
    signal?.throwIfAborted()
    const { max_tokens } = request
    if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > config.maxTokens || max_tokens >= config.contextTokens) reject()
    const system = schemaSystem(request.system, responseFormat === 'json_schema' && !hiddenSchema ? schema : undefined)
    const body: Request & { responseFormat: ResponseFormat } = {
      ...request,
      responseFormat,
      schema: decoding,
      system,
    }
    let reply: HttpReply
    if (request.stage.startsWith('vision:') || request.images?.length) {
      if (!supportsPageInstructions(config.providerId, config.id) ||
          textOnlyModels.has(capabilityCacheKey(config.providerId, config.baseUrl, config.id, config.apiKey)) ||
          !/^vision:(extract|continue|verification)$/.test(request.stage) || request.nuextractMode ||
          responseFormat !== 'json_schema' || !Array.isArray(request.images) || !request.images.length ||
          request.images.some(image => (image?.mimeType !== 'image/png' && image?.mimeType !== 'image/jpeg') ||
            typeof image.base64 !== 'string' || image.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64))) {
        reject('vision_unsupported', true)
      }
    }
    if (config.providerId === 'codex-cli') {
      const cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
      try {
        const deadline = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_HTTP_CALL_TIMEOUT_MS)
        reply = await codex(config, body, cwd, executable, signal ? AbortSignal.any([signal, deadline]) : deadline, beforeRetry)
      } finally { await rm(cwd, { force: true, recursive: true, maxRetries: 3 }) }
    } else if (config.providerId === 'claude-code') {
      const cwd = await mkdtemp(join(tmpdir(), 'free-claude-'))
      try {
        reply = await claudeCode(
          config.id,
          body,
          cwd,
          claudeExecutable,
          signal,
          beforeRetry,
          config.claudeAccountPin,
          hiddenSchema ? schema : undefined,
        )
      }
      finally { await rm(cwd, { force: true, recursive: true, maxRetries: 3 }) }
    } else if (config.providerId === 'ollama') {
      reply = await httpOllama(config, body, hiddenSchema ? schema : undefined, signal, beforeRetry)
    } else if (config.providerId === 'anthropic') {
      reply = await httpAnthropic(config, body, hiddenSchema ? schema : undefined, signal, beforeRetry)
    } else if (config.providerId === 'google') {
      reply = await httpGoogle(config, body, hiddenSchema ? schema : undefined, signal, beforeRetry)
    } else {
      const nativeFields = responseFormat === 'json_schema' && ['probe', 'document', 'record', 'entry'].includes(request.stage)
        && nativeFieldProtocol(config)
        ? nuextractPrompt(request)
        : undefined
      reply = await http(config, body, hiddenSchema ? schema : undefined, signal, beforeRetry, nativeFields)
    }
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(reply.inputTokens) || reply.inputTokens < 1 || reply.inputTokens + max_tokens > config.contextTokens ||
        !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0 || reply.outputTokens > max_tokens) reject()
    if (typeof reply.text !== 'string') reject()
    const decoded = request.images?.length ? [] as string[] : undefined
    rejectEcho(reply.text, config.apiKey, decoded)
    if (decoded) {
      // A server can echo image parts even in a partial JSON string. Never
      // let the wire payload become part of a saved answer.
      for (const part of [reply.text, ...decoded]) {
        const compact = part.replace(/\s+|\\[rntf]/g, '')
        if (/data:image\/(?:png|jpeg);base64,/i.test(compact) ||
            request.images?.some(image => compact.includes(image.base64.slice(0, 64)))) reject()
      }
    }
    if (reply.finish === 'length') {
      if (request.stage === 'probe') reject()
      if (request.stage === 'chat' || request.stage === 'schema' || request.stage === 'schema-edit' || request.stage === 'result-correction') {
        reject('model_output_truncated')
      }
      const keepText = request.preserveTruncatedText === true || request.stage.startsWith('vision:')
      return { text: keepText ? reply.text : '', inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, finish: 'length',
        ...(reply.whitespaceLoop && { whitespaceLoop: reply.whitespaceLoop }),
        ...(reply.terminalWhitespace && { terminalWhitespace: true }) }
    }
    if (responseFormat === 'json_schema' && schema) {
      let text = reply.text
      let result: Record<string, unknown>
      const reader = !!request.onProviderData &&
        ['document', 'record', 'entry', 'discovery', 'grounding', 'arbitration', 'verification'].includes(request.stage)
      try {
        result = object(text, reader)
      } catch (err) {
        if (!reply.promptOnly) throw err
        text = stripOuterJsonFraming(text)
        result = object(text, reader)
      }
      if (request.images?.length || config.providerId === 'claude-code') checkJsonKeys(text)
      if (schema.additionalProperties === false && Object.keys(result).some(k => !Object.hasOwn((schema.properties ?? {}) as Record<string, unknown>, k))) reject()
      const envelope = request.images?.length && pageEnvelope(request.stage, schema, result)
      if (!envelope && Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(result, k))) reject()
      return { text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens,
        ...(reply.reviewTokens && text === reply.text ? { reviewTokens: reply.reviewTokens } : {}) }
    }
    return { text: reply.text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens }
  } catch (error) {
    if (signal?.aborted) reject('cancelled')
    if (error instanceof Failure) throw error
    reject('provider_unavailable')
  }
}
