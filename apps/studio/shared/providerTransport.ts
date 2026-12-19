import type { ProviderKind } from './modelConfig.contract.js'
import { isCliProvider } from './providerCatalog.js'

export function providerAuthHeaders(provider: ProviderKind, credential: string | null | undefined): Record<string, string> {
  if (isCliProvider(provider)) throw new Error('invalid_connection')
  const headers: Record<string, string> = {}
  if (provider === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (credential) headers['x-api-key'] = credential
  } else if (provider === 'google') {
    if (credential) headers['x-goog-api-key'] = credential
  } else if (credential) {
    headers.authorization = `Bearer ${credential}`
  }
  return headers
}

export function providerJsonRequest(provider: ProviderKind, credential: string | null | undefined, payload: object) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...providerAuthHeaders(provider, credential) },
    body: JSON.stringify(payload),
  }
}

export function isGoogleCredentialError(body: string): boolean {
  return /api[_ ]key.*(?:invalid|not valid|expired)|API_KEY_INVALID/i.test(body)
}

/** A provider base already includes every researcher-supplied path prefix. */
export function appendProviderResource(baseUrl: string, resource: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${resource.replace(/^\/+/, '')}`
}

export const THINKING_OFF = { enable_thinking: false } as const

export function withThinkingOff(body: Record<string, unknown>): Record<string, unknown> {
  const kwargs = body.chat_template_kwargs
  return {
    ...body,
    chat_template_kwargs: { ...THINKING_OFF, ...(kwargs && typeof kwargs === 'object' ? kwargs : {}) },
  }
}

export type DocumentContentPart = { readonly type: 'text'; readonly text: string }

/** vLLM passes NuExtract the document with any guidance at its start, as one user turn. */
export function templateGenerationRequest(
  model: string,
  content: string | readonly DocumentContentPart[],
  { maxTokens = 8192, temperature = 0.2 }: { maxTokens?: number; temperature?: number } = {},
) {
  return {
    model,
    messages: [{ role: 'user', content }],
    chat_template_kwargs: { mode: 'template-generation', ...THINKING_OFF },
    temperature,
    max_tokens: maxTokens,
  }
}

const CAPABILITY_CACHE_MAX = 256

export function cacheCapability(cache: Set<string>, entryKey: string) {
  if (cache.has(entryKey)) {
    cache.delete(entryKey)
  } else if (cache.size >= CAPABILITY_CACHE_MAX) {
    const oldest = cache.values().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.add(entryKey)
}

export function diagnosticForModel(diagnostic: string, modelId?: string): string | null {
  const message = diagnostic.trim().replace(/['"\x60]/g, '').replace(/\.$/, '').trim()
  // Compare a scoped suffix literally, so tags and slashes in Ollama IDs are data.
  if (modelId) {
    for (const prefix of [' for model ', ' with model ', ' for ', ' with ']) {
      const suffix = prefix + modelId
      if (message.endsWith(suffix)) {
        return message.slice(0, -suffix.length)
      }
    }
    // The raw adapters also recognize broader provider-specific refusals. Do not let
    // them remember a refusal explicitly scoped to a different model or Ollama tag.
    if (/\b(?:for|with) (?:model [\w./:+@-]+|[\w.+-]+[/:][\w./:+@-]+)$/i.test(message)) return null
  }
  return message
}

// Match the entire diagnostic. A nested property, schema error or unrelated
// parameter must not disable validation on later calls to this route.
// `text.format` is the Responses API's top-level counterpart of `response_format`.
export function rejectsOutputModeDiagnostic(
  diagnostic: string,
  param?: string | null,
  modelId?: string,
): boolean {
  if (param && !/^(?:response_format|text\.format|output_config|output_format|json_schema)$/i.test(param)) return false
  const message = diagnosticForModel(diagnostic, modelId)
  if (message === null) return false
  return /^(?:the )?(?:response_format|text\.format|output_config|output_format|json_schema|structured outputs?) (?:is |are )?(?:not supported|unsupported)(?: (?:for|with) this model)?$/i.test(message) ||
    /^(?:unsupported|unknown|unrecognized) (?:parameter|field|argument):? (?:response_format|text\.format|output_config|output_format)(?: (?:for|with) this model)?$/i.test(message) ||
    // OpenAI's wording, e.g. "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model."
    /^(?:invalid|unsupported) parameter: (?:response_format|text\.format)(?: of type json_(?:schema|object))? is not supported(?: (?:for|with) this model)?$/i.test(message)
}

/** Bound bytes before decoding. A stream consumer handles complete chunks without retaining a second copy. */
export async function readBoundedBody(
  response: Response,
  limit: number,
  { consume, onOversized }: { consume?: (chunk: Uint8Array) => void; onOversized?: () => void } = {},
): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    onOversized?.()
    await response.body?.cancel().catch(() => undefined)
    return { bytes: new Uint8Array(), exceeded: true }
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > limit) {
      onOversized?.()
      return { bytes: new Uint8Array(), exceeded: true }
    }
    consume?.(bytes)
    return { bytes, exceeded: false }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        onOversized?.()
        await reader.cancel().catch(() => undefined)
        return { bytes: new Uint8Array(), exceeded: true }
      }
      if (consume) consume(value)
      else chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(consume ? 0 : size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, exceeded: false }
}
