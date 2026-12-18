import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { format } from './format.ts'
import { containsAuthUrl, httpBaseUrl, validateConfig, type CodexAccountPin, type ModelConfig } from './connections.ts'
import { sliceUtf16Safe } from './rpc-frame.ts'
import type { CodexAcquireResult, CodexExecutableLease } from './codex-runtime.ts'

export type ResponseFormat = 'json_schema' | 'json_object' | 'text'
export type Request = {
  stage: string
  system: string
  user: string
  schema?: Record<string, unknown>
  responseFormat?: ResponseFormat
  max_tokens: number
}
export type Reply = { text: string; inputTokens: number; outputTokens: number; finish?: 'length' }
export type BeforeRetry = () => Promise<void> | void
export type HttpModelInfo = { id: string }
export type ListHttpModelsInput = { providerId: 'openai' | 'openai-compatible'; baseUrl?: string; apiKey?: string }

class Failure extends Error {
  readonly unbilled: boolean
  constructor(code: string, unbilled = false) {
    super(code)
    this.unbilled = unbilled
  }
}
function reject(code = 'incompatible_schema', unbilled = false): never { throw new Failure(code, unbilled) }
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
export function rejectEcho(text: string, key?: string) {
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
    }
  }
}

function object(text: string) {
  if (typeof text !== 'string') reject()
  let value
  try { value = JSON.parse(text) } catch { reject() }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject()
  return value
}

const CAPABILITY_CACHE_MAX = 256
const noExtraKwargsCache = new Set<string>()
const promptOnlyCache = new Set<string>()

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
const NAMED_NON_MECHANISM_PARAM_RE = new RegExp(
  [
    `\\b(?:unsupported|unknown|unrecognized|invalid|unexpected|disallowed|forbidden)\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|format)\\b(?:\\s*[:=\\-]\\s*|\\s+)(?:(?:the|a|an)\\s+)?(?:value\\b(?:\\s*[:=\\-]\\s*|\\s+))?(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*`,
    `\\b(?:parameter|param|field|property|option|argument|setting)\\s+(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:is|are|not\\s+supported|unsupported|disallowed|forbidden|unknown|unrecognized)\\b`,
    `\\b(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:parameter|param|field|property|option|argument|setting)\\s+(?:is|are|not\\s+supported|unsupported|disallowed|forbidden|unknown|unrecognized)\\b`,
    `\\b(?:does\\s+not\\s+support|doesnt\\s+support|cannot\\s+use|cant\\s+use|unsupported|not\\s+supported|not\\s+allowed|not\\s+permitted|unrecognized|unknown|unexpected|invalid|disallows?|disallowed|forbids?|forbidden|rejects?)\\s+(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|keyword)\\b`,
    `\\b(?:does\\s+not\\s+support|doesnt\\s+support|unsupported|disallows?|forbids?|rejects?)\\s+(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:in|inside|within)\\s+(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\b`,
    `\\b(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|invalid|unknown|unrecognized|disallowed|forbidden|not\\s+allowed|not\\s+permitted|cannot\\s+be\\s+used|cant\\s+be\\s+used)\\s+(?:in|inside|for|on|under|within|by)\\s+(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\b`,
    `\\b(?:(?:in|inside|for|under|within)\\s+)?(?:(?:the|a|an)\\s+)?(?:response_format|json_schema)\\s*[:,]\\s*(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*\\s+(?:(?:is|are)\\s+)?(?:not\\s+supported|unsupported|invalid|unknown|unrecognized|disallowed|forbidden|not\\s+allowed|not\\s+permitted|cannot\\s+be\\s+used|cant\\s+be\\s+used)\\b`,
    `\\b(?:response_format|json_schema)\\s+(?:parameter|param|field|property|option|keyword\\s+argument|argument|setting|keyword)\\s*[:=\\-]\\s*(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|${PARAM_STOPWORD_ALT})[A-Za-z_$][A-Za-z0-9_$.-]*`,
    `\\b(?:response_format|json_schema)(?:\\s+value)?\\s*[:=]\\s*(?:(?:the|a|an)\\s+)?(?:(?<![A-Za-z0-9_$])${KNOWN_SCHEMA_SUBPARAM_ALT}|(?!${MECHANISM_NAME_ALT}|type\\b|format\\b)[A-Za-z_$][A-Za-z0-9_$.-]*\\s*=\\s*[^\\s,.;)]+)`,
    `\\b(?:with|without|when|where|if|unless|while|for|in|under)\\s+(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|models?\\b|streaming\\b|stream\\b|tools?\\b|functions?\\b)[A-Za-z_$][A-Za-z0-9_$.-]*\\s*[:=]\\s*[^\\s,.;)]+`,
    `\\b(?:with|without|when|where|if|unless|while|for|in|under)\\b[^.;!?\\n]{0,80}(?<![A-Za-z0-9_$])${SCHEMA_CONDITIONAL_TERM_ALT}`,
    `\\(\\s*(?:(?:the|a|an)\\s+)?(?!${MECHANISM_NAME_ALT}|type\\b|formats?\\b|models?\\b|streaming\\b|stream\\b|tools?\\b|functions?\\b)[A-Za-z_$][A-Za-z0-9_$.-]*\\s*=\\s*[^\\s,.;)]+`,
    `\\([^()]{0,60}(?<![A-Za-z0-9_$])${PAREN_SCHEMA_TERM_ALT}`,
  ].join('|'),
  'i',
)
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
const EXPLICIT_MECHANISM_REFUSAL_RE = new RegExp(
  [
    // Explicit refusal verb with the structured-output mechanism itself as the object.
    `(?:does\\s+not\\s+support|doesnt\\s+support|cannot\\s+use|cant\\s+use|unsupported|not\\s+supported|not\\s+allowed|not\\s+permitted|not\\s+available|not\\s+implemented|not\\s+enabled|unrecognized|unknown\\s+(?:field|parameter|param|property|argument|type|format|value|option|key)|unexpected\\s+(?:field|parameter|param|keyword\\s+argument|argument)|invalid\\s+(?:field|parameter|param|property|argument|type|format|value|option)|extra_forbidden|disallows?|rejects?)\\s*[:=\\-]?\\s*${MECHANISM_OBJECT}`,
    // Structured-output mechanism itself as the subject of a passive/copula-optional refusal ("response_format [is] not supported").
    `${MECHANISM_SUBJECT}\\s+(?:(?:is|are)\\s+(?:not\\s+supported|unsupported|not\\s+allowed|not\\s+permitted|not\\s+available|not\\s+implemented|not\\s+enabled|unrecognized|unknown|disallowed|forbidden)|(?:not\\s+supported|not\\s+allowed|not\\s+permitted|not\\s+available|not\\s+implemented|not\\s+enabled|disallowed|forbidden)\\b|unsupported(?:$|[,.;!)]|\\s+(?:by|for|on|with|in)\\b))`,
  ].join('|'),
  'i',
)
const TOP_LEVEL_CODE_UNSUPPORTED_RE =
  /\b(?:unsupported_parameter|unknown_parameter|unrecognized_parameter)\b/i
const TOP_LEVEL_PARAM_UNSUPPORTED_RE =
  /\b(?:unsupported_parameter|unknown_parameter|unrecognized_parameter|(?:this\s+|the\s+)?(?:parameter|field)\s+(?:(?:is|are)\s+)?(?:not\s+supported|unsupported|unknown|unrecognized|not\s+allowed|not\s+permitted)|(?:unsupported|unknown|unrecognized)\s+(?:parameter|field)(?!\s*[:=]?\s*(?!response_format\b|json_schema\b|json_object\b|structured[_\s]outputs?\b|guided_json\b|grammar\b|for\b|with\b|on\b|in\b|by\b)[A-Za-z_]))\b/i
const ONLY_NON_SCHEMA_MODES_RE =
  /(?:only\s+(?:supports?\s+)?(?:(?:the\s+)?(?:types?|formats?|modes?|values?)\s+)?(?:text|json_object)(?:\s*(?:,|or|and)\s*(?:text|json_object))*|input\s+should\s+be\s+(?:text|json_object)(?:\s*(?:,|or)\s*(?:text|json_object))*)\b/i
const EXTRA_FORBIDDEN_RE = /\b(?:extra_forbidden|extra\s+inputs?\s+are\s+not\s+permitted)\b/i
const EXTRA_KWARGS_NAME_RE = /\b(?:truncate|chat_template_kwargs|enable_thinking)\b/i
const EXTRA_KWARGS_PARAM_RE = /\b(?:truncate|chat_template_kwargs|enable_thinking)\b(?!["']?\s*:)/i
const EXTRA_KWARGS_REFUSAL_RE =
  /(?:extra_forbidden|extra\s+inputs?\s+are\s+not\s+permitted|additional\s+properties|unrecognized|unknown\s+(?:field|parameter|property|argument|key|option)|unsupported\s+(?:field|parameter|property|argument|key|option|value)|not\s+(?:permitted|allowed|supported|recognized)|unexpected\s+(?:field|parameter|keyword|argument)|invalid\s+(?:field|parameter|property|argument))/i
const STRUCTURED_OUTPUT_PARAM_RE =
  /\b(?:response_format|json_schema|json_object|structured[_\s]outputs?|grammar|guided_json)\b(?!["']?\s*:)/i

function isExplicitStructuredOutputRefusal(messageText: string, paramOrLoc = '', codeText = ''): boolean {
  const normalizedMsg = messageText.replace(/['"`]/g, '')
  const normalizedCode = codeText.replace(/['"`]/g, '')
  if (NESTED_SCHEMA_PATH_RE.test(paramOrLoc) || NESTED_SCHEMA_PATH_RE.test(normalizedMsg)) return false
  if (paramOrLoc && !TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc)) return false
  if (NAMED_NON_MECHANISM_PARAM_RE.test(normalizedMsg)) return false
  if (SCHEMA_CONTENT_COMPLAINT_RE.test(normalizedMsg) || SCHEMA_CONTENT_COMPLAINT_RE.test(normalizedCode)) return false
  if (EXPLICIT_MECHANISM_REFUSAL_RE.test(normalizedMsg)) return true
  if (
    TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc) &&
    (TOP_LEVEL_PARAM_UNSUPPORTED_RE.test(normalizedMsg) || TOP_LEVEL_CODE_UNSUPPORTED_RE.test(normalizedCode))
  ) {
    return true
  }
  if (
    ONLY_NON_SCHEMA_MODES_RE.test(normalizedMsg) &&
    (TOP_LEVEL_STRUCTURED_OUTPUT_PATH_RE.test(paramOrLoc) || STRUCTURED_OUTPUT_PARAM_RE.test(messageText))
  ) {
    return true
  }
  if (
    TOP_LEVEL_EXTRA_FORBIDDEN_PATH_RE.test(paramOrLoc) &&
    (EXTRA_FORBIDDEN_RE.test(normalizedMsg) || EXTRA_FORBIDDEN_RE.test(normalizedCode))
  ) {
    return true
  }
  return false
}

function stripEchoedRequestPayload(text: string): string {
  // Remove embedded JSON chat-completion request blobs echoed inside error messages.
  return text.replace(/\{[\s\S]*?"messages"\s*:[\s\S]*\}/i, '')
}

export function classifyHttp4xxError(errBody: string): 'context_exceeded' | 'extra_kwargs' | 'structured_output' | null {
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
      if (items.some(i => {
        return isExplicitStructuredOutputRefusal(stripEchoedRequestPayload(i.msg), i.loc, i.type)
      })) {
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
    if (isExplicitStructuredOutputRefusal(sanitizedMsg, param, rawCode)) {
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
  if (isExplicitStructuredOutputRefusal(sanitized)) {
    return 'structured_output'
  }
  return null
}

const HTTP_MODELS_TIMEOUT_MS = 15_000
const HTTP_MODELS_MAX_BYTES = 1024 * 1024
const HTTP_MODEL_ID_RE = /^[\w][\w.:/+\-]{0,255}$/

const LEADING_REASONING_RE = /^\s*<think>[\s\S]*?<\/think>\s*/
const OUTER_JSON_FENCE_RE = /^```(?:json)?\s*([\s\S]*?)\s*```$/

function cacheCapability(cache: Set<string>, entryKey: string) {
  if (cache.has(entryKey)) {
    cache.delete(entryKey)
  } else if (cache.size >= CAPABILITY_CACHE_MAX) {
    const oldest = cache.values().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.add(entryKey)
}

export function resetTransportCapabilityCaches() {
  noExtraKwargsCache.clear()
  promptOnlyCache.clear()
}

function stripOuterJsonFraming(text: string): string {
  const withoutThink = text.replace(LEADING_REASONING_RE, '').trim()
  return OUTER_JSON_FENCE_RE.exec(withoutThink)?.[1]?.trim() ?? withoutThink
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const headerLength = response.headers.get('content-length')
  if (headerLength !== null) {
    const declared = Number(headerLength)
    if (Number.isFinite(declared) && declared > maxBytes) reject('provider_unavailable', true)
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) reject('provider_unavailable', true)
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        reject('provider_unavailable', true)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(merged)
}

export async function listHttpModels(
  input: ListHttpModelsInput,
  signal?: AbortSignal,
): Promise<HttpModelInfo[]> {
  if (!input || typeof input !== 'object') throw Error('invalid_connection')
  const baseUrl = httpBaseUrl(input)
  const apiKey = input.apiKey
  if (signal?.aborted) reject('cancelled', true)
  const timeout = AbortSignal.timeout(HTTP_MODELS_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetch(baseUrl + '/models', {
      method: 'GET',
      redirect: 'error',
      signal: combined,
      headers: {
        Accept: 'application/json',
        ...(apiKey && { Authorization: 'Bearer ' + apiKey }),
      },
    })
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) reject('credential_rejected', true)
      reject('provider_unavailable', true)
    }
    const raw = await readBoundedText(response, HTTP_MODELS_MAX_BYTES)
    rejectEcho(raw, apiKey)
    let parsed: Record<string, unknown>
    try { parsed = object(raw) } catch { reject('provider_unavailable', true) }
    if (!Array.isArray(parsed.data)) reject('provider_unavailable', true)
    const seen = new Set<string>()
    for (const item of parsed.data) {
      const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : undefined
      if (typeof id !== 'string') continue
      if (!HTTP_MODEL_ID_RE.test(id) || id.includes('://') || (apiKey && id.includes(apiKey))) continue
      seen.add(id)
    }
    return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(id => ({ id }))
  } catch (error) {
    if (signal?.aborted) reject('cancelled', true)
    if (error instanceof Failure) throw error
    reject('provider_unavailable', true)
  }
}

type HttpReply = Reply & { promptOnly?: boolean }

async function http(
  config: ModelConfig,
  request: Request & { responseFormat: ResponseFormat },
  hiddenPromptSchema?: Record<string, unknown>,
  signal?: AbortSignal,
  beforeRetry?: BeforeRetry,
): Promise<HttpReply> {
  const { id, apiKey, baseUrl, providerId } = config
  const { system, user, schema, max_tokens, responseFormat } = request
  const extraKey = `${providerId}\0${baseUrl}\0${id}`
  const promptKey = `${providerId}\0${baseUrl}\0${id}\0${responseFormat}`

  const verifyRetry = async () => {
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

  let sendExtraKwargs = providerId === 'openai-compatible' && !noExtraKwargsCache.has(extraKey)
  let useStructuredFormat = responseFormat !== 'text' && !promptOnlyCache.has(promptKey)

  for (;;) {
    const promptOnly = responseFormat !== 'text' && !useStructuredFormat
    const effectiveSystem = promptOnly
      ? system +
        (responseFormat === 'json_schema' && hiddenPromptSchema
          ? '\nReply JSON schema:\n' + JSON.stringify(hiddenPromptSchema)
          : '') +
        (responseFormat === 'json_schema'
          ? '\nReturn ONLY a single valid JSON object matching the schema above, with no Markdown fences or commentary.'
          : '\nReturn ONLY a single valid JSON object, with no Markdown fences or commentary.')
      : system

    const payload: Record<string, unknown> = {
      model: id,
      messages: [{ role: 'system', content: effectiveSystem }, { role: 'user', content: user }],
      ...(providerId === 'openai'
        ? { max_completion_tokens: max_tokens, store: false }
        : {
            max_tokens,
            temperature: 0,
            ...(sendExtraKwargs
              ? { truncate: false, chat_template_kwargs: { enable_thinking: false } }
              : {}),
          }),
    }
    if (useStructuredFormat) {
      if (responseFormat === 'json_schema') {
        payload.response_format = { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } }
      } else if (responseFormat === 'json_object') {
        payload.response_format = { type: 'json_object' }
      }
    }

    const response = await fetch(baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: 'Bearer ' + apiKey }) },
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      const errBody = await response.text()
      if ([401, 403].includes(response.status)) reject('credential_rejected', true)
      if (response.status === 429) reject('provider_unavailable', true)
      if (response.status >= 500) reject('provider_unavailable')
      if (response.status === 404) reject('model_not_found', true)
      if (/model.{0,64}(not[_ ]found|does not exist)/i.test(errBody)) reject('model_not_found')

      if (response.status === 400 || response.status === 422) {
        const kind = classifyHttp4xxError(errBody)
        if (kind === 'context_exceeded') reject('context_exceeded', true)
        // Strictly retry extra-kwargs rejection before structured-output fallback so an error body
        // echoing the request's `response_format` never drops structured output or leaks hidden probes.
        if (kind === 'extra_kwargs' && sendExtraKwargs) {
          await verifyRetry()
          cacheCapability(noExtraKwargsCache, extraKey)
          sendExtraKwargs = false
          continue
        }
        if (kind === 'structured_output' && useStructuredFormat) {
          await verifyRetry()
          cacheCapability(promptOnlyCache, promptKey)
          useStructuredFormat = false
          continue
        }
      }
      reject()
    }
    const body = object(await response.text())
    const choice = body.choices?.[0]
    const finish = choice?.finish_reason
    if (body.choices?.length !== 1 || (finish !== 'stop' && finish !== 'length') || choice.message?.refusal ||
        choice.message?.tool_calls?.length || choice.message?.function_call) reject()
    const inputTokens = body.usage?.prompt_tokens, outputTokens = body.usage?.completion_tokens
    if (finish === 'length')
      return { text: typeof choice.message?.content === 'string' ? choice.message.content : '', inputTokens, outputTokens, finish: 'length', promptOnly }
    return { text: choice.message?.content, inputTokens, outputTokens, promptOnly }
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

async function codex(
  model: string,
  request: Request & { responseFormat: ResponseFormat },
  cwd: string,
  executable?: CodexExecutableInput,
  signal?: AbortSignal,
  beforeDispatch?: BeforeRetry,
  accountPin?: CodexAccountPin,
): Promise<Reply> {
  if (signal?.aborted) reject('cancelled', true)
  const verifyPreDispatch = async () => {
    if (!beforeDispatch) return
    try {
      await beforeDispatch()
    } catch (error) {
      if (error instanceof Failure) throw error
      if (error instanceof Error && error.message) throw new Failure(error.message, true)
      throw new Failure('connection_changed', true)
    }
    signal?.throwIfAborted()
  }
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
      if (id != null) {
        if (method || id !== waiting++) reject()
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
          await verifyPreDispatch()
          send('thread/start', 4, {
            model, modelProvider: 'openai', allowProviderModelFallback: false, cwd, ephemeral: true, config: { ...restrictions, mcp_servers },
            approvalPolicy: 'never', sandbox: 'read-only', environments: [], selectedCapabilityRoots: [], dynamicTools: [],
            baseInstructions: request.system,
            developerInstructions: request.responseFormat === 'text'
              ? 'Do not use tools or compact the source.'
              : 'Return only the requested JSON. Do not use tools or compact the source.',
          })
        } else if (id === 4) {
          if (result?.model !== model || result.modelProvider !== 'openai' || result.thread?.modelProvider !== 'openai')
            reject('model_not_found', true)
          if (!result.thread.id || !result.thread.ephemeral || result.instructionSources?.length ||
              result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false) reject()
          thread = result.thread.id
          await verifyPreDispatch()
          submitted = true
          send('turn/start', 5, {
            threadId: thread,
            model,
            effort: 'low',
            environments: [],
            ...(request.responseFormat === 'json_schema' && request.schema ? { outputSchema: request.schema } : {}),
            input: [{ type: 'text', text: request.user, text_elements: [] }],
          })
        } else if (id === 5 && result?.turn?.id) turn = result.turn.id
        else reject()
        continue
      }
      if ((thread && p?.threadId && p.threadId !== thread) || (turn && p?.turnId && p.turnId !== turn)) reject()
      if (method === 'model/rerouted') reject('model_not_found', !submitted)
      if (method === 'thread/compacted' || method === 'hook/started' || method === 'mcpServer/startupStatus/updated') reject()
      if (method === 'item/started' || method === 'item/completed') {
        if (!['userMessage', 'agentMessage', 'reasoning'].includes(p?.item?.type)) reject()
        if (method === 'item/completed' && p.item.type === 'agentMessage' && (!p.item.phase || p.item.phase === 'final_answer')) text = p.item.text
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
            if (!entry || typeof entry !== 'object') continue
            if (entry.hidden === true) continue
            const modelId = typeof entry.model === 'string' ? entry.model : entry.id
            if (typeof modelId !== 'string' || !/^[\w][\w.:-]{0,121}$/.test(modelId)) continue
            if (Array.isArray(entry.supportedReasoningEfforts) &&
                !entry.supportedReasoningEfforts.some((o: any) => o?.reasoningEffort === 'low')) continue
            if (seenIds.has(modelId)) continue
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

export async function complete(
  config: ModelConfig,
  request: Request,
  signal?: AbortSignal,
  executable?: CodexExecutableInput,
  beforeRetry?: BeforeRetry,
): Promise<Reply> {
  config = { ...config }
  validateConfig(config)
  const responseFormat: ResponseFormat = request.responseFormat ?? (request.schema ? 'json_schema' : 'json_object')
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
    const system = responseFormat === 'json_schema' && schema && !hiddenSchema
      ? request.system + '\nReply JSON schema:\n' + JSON.stringify(schema)
      : request.system
    const body: Request & { responseFormat: ResponseFormat } = {
      ...request,
      responseFormat,
      schema: decoding,
      system,
    }
    let reply: HttpReply
    if (config.providerId === 'codex-cli') {
      const cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
      try { reply = await codex(config.id, body, cwd, executable, signal, beforeRetry, config.codexAccountPin) }
      finally { await rm(cwd, { force: true, recursive: true, maxRetries: 3 }) }
    } else reply = await http(config, body, hiddenSchema ? schema : undefined, signal, beforeRetry)
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(reply.inputTokens) || reply.inputTokens < 1 || reply.inputTokens + max_tokens > config.contextTokens ||
        !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0 || reply.outputTokens > max_tokens) reject()
    if (reply.finish === 'length') {
      rejectEcho(reply.text, config.apiKey)
      if (request.stage === 'probe') reject()
      if (request.stage === 'chat' || request.stage === 'schema' || request.stage === 'schema-edit' || request.stage === 'result-correction') {
        reject('model_output_truncated')
      }
      return { text: '', inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, finish: 'length' }
    }
    if (typeof reply.text !== 'string') reject()
    rejectEcho(reply.text, config.apiKey)
    if (responseFormat === 'json_schema' && schema) {
      let text = reply.text
      let result: Record<string, unknown>
      try {
        result = object(text)
      } catch (err) {
        if (!reply.promptOnly) throw err
        text = stripOuterJsonFraming(text)
        result = object(text)
      }
      if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(result, k))) reject()
      if (schema.additionalProperties === false && Object.keys(result).some(k => !Object.hasOwn((schema.properties ?? {}) as Record<string, unknown>, k))) reject()
      return { text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens }
    }
    return { text: reply.text, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens }
  } catch (error) {
    if (signal?.aborted) reject('cancelled')
    if (error instanceof Failure) throw error
    reject('provider_unavailable')
  }
}
