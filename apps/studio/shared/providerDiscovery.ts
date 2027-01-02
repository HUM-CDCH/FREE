import type { ModelDescriptor, ProbeResult, ProbeStatus } from './modelConfig.contract.js'
import type { HttpProviderKind } from './providerCatalog.js'
import { appendProviderResource, isGoogleCredentialError, providerAuthHeaders, readBoundedBody } from './providerTransport.js'

export type DiscoveryObservation = Omit<ProbeResult, 'checkedAt'>

const MAX_DISCOVERY_BYTES = 1024 * 1024
const MAX_DISCOVERY_PAGES = 20
const MAX_MODELS = 10_000
const MAX_MODEL_TEXT = 512
const MAX_MESSAGE_TEXT = 512

/** Truncate to `limit` code points, so a surrogate pair is never split. */
const boundText = (value: string, limit: number) => [...value].slice(0, limit).join('')

export const PROBE_TIMEOUT_MS = 15_000

export function observation(
  status: Exclude<ProbeStatus, 'connected' | 'timed_out'>,
  message: string,
): DiscoveryObservation {
  return {
    status,
    message: boundText(message, MAX_MESSAGE_TEXT),
    catalog: [],
  }
}

function addModel(catalog: Map<string, ModelDescriptor>, model: ModelDescriptor) {
  const { id, label } = model
  if (
    typeof id !== 'string' || typeof label !== 'string' || !id || !label ||
    [...id].length > MAX_MODEL_TEXT || [...label].length > MAX_MODEL_TEXT
  ) throw new Error('invalid model')
  const existing = catalog.get(id)
  if (existing) {
    // Repeated entries, even on later pages, can only add a declaration or veto images.
    if (model.images !== undefined && existing.images !== false) existing.images = model.images
    return
  }
  if (catalog.size >= MAX_MODELS) throw new Error('too many models')
  catalog.set(id, { id, label, ...(model.images !== undefined ? { images: model.images } : {}) })
}

function connected(catalog: ModelDescriptor[]): DiscoveryObservation {
  return {
    status: 'connected',
    message: `Connected. ${catalog.length} model${catalog.length === 1 ? '' : 's'} available.`,
    catalog,
  }
}

export function connectedCatalog(models: readonly ModelDescriptor[]): DiscoveryObservation {
  const catalog = new Map<string, ModelDescriptor>()
  for (const model of models) addModel(catalog, model)
  return connected([...catalog.values()])
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object')
  return value as Record<string, unknown>
}

/** An explicit refusal wins across declarations. Missing metadata is inconclusive. */
function imageSupport(data: Record<string, unknown>) {
  let supported: boolean | undefined
  for (const source of [data, data.architecture, data.capabilities]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue
    const metadata = record(source)
    for (const key of ['input_modalities', 'inputModalities']) {
      const list = metadata[key]
      if (Array.isArray(list) && list.length && list.every(v => typeof v === 'string' && v.trim())) {
        if (!list.some(v => ['image', 'images', 'vision'].includes(v.trim().toLowerCase()))) return false
        supported = true
      }
    }
    for (const key of ['supports_vision', 'supportsVision', 'vision']) {
      const flag = metadata[key]
      if (flag === false) return false
      if (flag === true) supported = true
    }
  }
  return supported
}

function catalogEntry(provider: HttpProviderKind, item: unknown): ModelDescriptor {
  const data = item && typeof item === 'object' && !Array.isArray(item) ? record(item) : {}
  const name = provider === 'ollama'
    ? typeof data.name === 'string' ? data.name : data.model
    : provider === 'google' ? data.name : data.id
  let id = typeof name === 'string' ? name : ''
  if (provider === 'google' && id.startsWith('models/')) id = id.slice('models/'.length)
  const label = provider === 'google' ? data.displayName : provider === 'ollama' ? id : data.display_name
  const images = imageSupport(data)
  return { id, label: typeof label === 'string' && label ? label : id, ...(images !== undefined ? { images } : {}) }
}

function nextPage(provider: HttpProviderKind, page: Record<string, unknown>): Record<string, string> | null {
  if (provider === 'anthropic' && page.has_more === true) {
    if (typeof page.last_id !== 'string' || !page.last_id) throw new Error('expected last ID')
    return { after_id: page.last_id }
  }
  if (provider === 'google') {
    const token = page.nextPageToken
    if (token !== undefined && typeof token !== 'string') throw new Error('expected page token')
    if (token) return { pageToken: token }
  }
  return null
}

type DiscoveryContext = {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  signal: AbortSignal
  beforePage?: () => void
  checkBody?: (raw: string) => void
  selectModel?: (model: ModelDescriptor) => ModelDescriptor | null
}

/** One deadline, byte and model budget for the entire catalog. No partial catalog on failure. */
export async function discoverHttpModels(
  provider: HttpProviderKind,
  baseUrl: string,
  credential: string | null,
  context: DiscoveryContext,
): Promise<DiscoveryObservation> {
  const catalog = new Map<string, ModelDescriptor>()
  const resource = appendProviderResource(baseUrl, provider === 'ollama' ? 'api/tags' : 'models')
  let remaining = MAX_DISCOVERY_BYTES
  let next: Record<string, string> | null = null
  for (let page = 0; page === 0 || next; page++) {
    if (page === MAX_DISCOVERY_PAGES) {
      return observation('invalid_response', `The provider listed more than ${MAX_DISCOVERY_PAGES} pages of models.`)
    }
    let url = resource
    if (next) {
      const paged = new URL(url)
      for (const [name, value] of Object.entries(next)) paged.searchParams.set(name, value)
      url = paged.href
    }
    const headers = { accept: 'application/json', ...providerAuthHeaders(provider, credential) }
    let response: Response
    // Do not yield between Desktop's synchronous credential guard and dispatch, even on a later page.
    context.beforePage?.()
    try {
      response = await context.fetch(url, { method: 'GET', headers, signal: context.signal })
    } catch (error) {
      if (context.signal.aborted) throw error
      return observation('unreachable', 'The provider could not be reached.')
    }
    if (!response.ok) {
      const denied = response.status === 401 || response.status === 403
      if (provider === 'google' && response.status === 400) {
        const error = await readBoundedBody(response, Math.min(remaining, 512 * 1024))
        if (!error.exceeded && isGoogleCredentialError(new TextDecoder().decode(error.bytes))) {
          return observation('authentication_failed', 'The provider rejected authentication.')
        }
      } else {
        await response.body?.cancel().catch(() => undefined)
      }
      return denied
        ? observation('authentication_failed', 'The provider rejected authentication.')
        : observation('discovery_failed', 'The provider could not list models.')
    }

    const body = await readBoundedBody(response, remaining)
    if (body.exceeded) return observation('invalid_response', 'The provider response exceeded the 1 MiB limit.')
    remaining -= body.bytes.byteLength
    let raw: string
    let value: unknown
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(body.bytes)
      value = JSON.parse(raw)
    } catch {
      return observation('invalid_response', 'The provider returned invalid JSON.')
    }
    context.checkBody?.(raw)
    try {
      const data = record(value)
      const items = provider === 'ollama' || provider === 'google' ? data.models : data.data
      if (!Array.isArray(items)) throw new Error('expected array')
      for (const item of items) {
        const model = catalogEntry(provider, item)
        const selected = context.selectModel ? context.selectModel(model) : model
        if (selected) addModel(catalog, selected)
      }
      next = nextPage(provider, data)
    } catch {
      return observation('invalid_response', 'The provider returned an invalid model catalog.')
    }
  }
  return connected([...catalog.values()])
}
