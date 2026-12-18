export type SelectionTargetMeta = {
  id?: string
  name?: string
  model?: string
  provider?: string
  baseUrl?: string
  credential?: string
  contextTokens?: number
  maxTokens?: number
}

export const TARGET_KEY_SEP = '::'

/**
 * Encodes a complete non-secret target descriptor key so historical destinations
 * differing in endpoint, credential mode, or token limits never collide with modified live connections.
 */
export function selectionTargetKey(target: SelectionTargetMeta | null | undefined): string {
  if (!target?.id) return ''
  const base = modelTargetKey(target.id, target.model ?? '')
  if (
    typeof target.provider === 'string' &&
    typeof target.baseUrl === 'string' &&
    typeof target.credential === 'string' &&
    typeof target.contextTokens === 'number' &&
    typeof target.maxTokens === 'number'
  ) {
    return [
      target.id,
      target.model ?? '',
      target.provider,
      target.baseUrl,
      target.credential,
      String(target.contextTokens),
      String(target.maxTokens),
    ].join(TARGET_KEY_SEP)
  }
  return base
}

/** Encodes a model-specific Desktop target key (`<connectionId>::<modelId>`). */
export function modelTargetKey(connectionId: string, modelId: string): string {
  return modelId ? `${connectionId}${TARGET_KEY_SEP}${modelId}` : connectionId
}

/** Only the local archive also accepts historical double-colon route keys. */
export function decodeExtractionRouteKey(raw: string | undefined, legacyDoubleColon = false) {
  if (!raw) return null
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i.exec(raw)
  if (!match) return null
  const model = match[2]!
  return {
    connectionId: match[1]!.toLowerCase(),
    modelId: legacyDoubleColon && model.startsWith(':') && model.length > 1 ? model.slice(1) : model,
  }
}
