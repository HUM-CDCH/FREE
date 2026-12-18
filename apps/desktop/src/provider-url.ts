/**
 * Shared, 100% browser-safe provider URL canonicalizer (zero Node builtins).
 *
 * Used by both the Desktop backend (`connections.ts`, `transport.ts`) and the
 * renderer (`ui/desktopProviderConfigApi.ts`) so destination confirmation,
 * SQLite storage, credential binding, and actual HTTP dispatch agree on every
 * byte of the canonical endpoint.
 */

import { providerDescriptors } from '../../studio/shared/providerCatalog.ts'

// Desktop binds hosted credentials to these exact HTTPS destinations.
export const PROVIDER_FIXED_BASE_URLS: Readonly<Record<string, string>> = {
  openai: providerDescriptors.openai.defaultBaseUrl,
  anthropic: providerDescriptors.anthropic.defaultBaseUrl,
  google: providerDescriptors.google.defaultBaseUrl,
}

export const PROVIDER_CLI_BASE_URLS: Readonly<Record<string, string>> = {
  'codex-cli': 'codex://local',
  'claude-code': 'claude://local',
}

export const PROVIDER_OLLAMA_DEFAULT_BASE_URL = providerDescriptors.ollama.defaultBaseUrl

const UTF8_ENCODER = new TextEncoder()

function isRfc3986UnreservedByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  )
}

/**
 * Returns true if `raw` contains malformed `%` sequences, invalid UTF-8 escapes,
 * control/whitespace bytes, or disallowed delimiter escapes (`%00..%20`, `%23` `#`,
 * `%2F` `/`, `%3F` `?`, `%40` `@`, `%5C` `\`, `%7F`).
 */
export function hasDisallowedPercentEncoding(raw: string): boolean {
  if (!raw.includes('%')) return false
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) return true
  const matches = raw.match(/%[0-9A-Fa-f]{2}/g) ?? []
  for (const m of matches) {
    const byte = Number.parseInt(m.slice(1), 16)
    if (
      byte <= 0x20 ||
      byte === 0x23 ||
      byte === 0x2f ||
      byte === 0x3f ||
      byte === 0x40 ||
      byte === 0x5c ||
      byte === 0x7f
    ) {
      return true
    }
  }
  try {
    const decoded = decodeURIComponent(raw)
    if (/[\s\p{Cc}\\?#@]/u.test(decoded)) return true
  } catch {
    return true
  }
  return false
}

/**
 * Idempotently normalizes percent-encoding in a URL pathname:
 * - Rejects malformed `%`, control/whitespace chars, `%00..%20`, `%23`, `%2F`, `%3F`, `%40`, `%5C`, `%7F`, and invalid UTF-8.
 * - Decodes ONLY RFC 3986 unreserved bytes (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`).
 * - Preserves ALL other valid percent-encoded bytes (including reserved delimiters like `%3B`, `%3A`, `%26`, `%3D`, `%2C`
 *   and non-ASCII UTF-8 bytes like `%C3%A9`) in UPPERCASE hex.
 * - Encodes any raw non-ASCII characters as UPPERCASE UTF-8 percent-escapes.
 * - Rejects dot-segments (`.` / `..`) produced by decoding `%2E` so URL resolution remains strictly idempotent.
 */
export function canonicalizeProviderPathPercent(
  pathname: string,
): { ok: true; pathname: string } | { ok: false; reason: string } {
  if (/[\s\p{Cc}\\?#@]/u.test(pathname)) {
    return { ok: false, reason: 'disallowed_path_character' }
  }
  if (hasDisallowedPercentEncoding(pathname)) {
    return { ok: false, reason: 'disallowed_percent_encoding' }
  }

  let asciiEncoded = ''
  for (const ch of pathname) {
    const code = ch.charCodeAt(0)
    if (code <= 0x7f) {
      asciiEncoded += ch
    } else {
      for (const byte of UTF8_ENCODER.encode(ch)) {
        asciiEncoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0')
      }
    }
  }

  const normalized = asciiEncoded.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
    const byte = Number.parseInt(hex, 16)
    if (isRfc3986UnreservedByte(byte)) {
      return String.fromCharCode(byte)
    }
    return `%${hex.toUpperCase()}`
  })

  if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
    return { ok: false, reason: 'invalid_dot_segment' }
  }
  return { ok: true, pathname: normalized }
}

/** Strips provider-specific trailing API path suffixes after percent-normalization. */
export function stripProviderApiSuffix(provider: string, pathname: string): string {
  const withoutTrailingSlash = pathname.replace(/\/+$/, '')
  if (provider === 'ollama') {
    return withoutTrailingSlash.replace(/(?:\/+api\/(?:chat|tags))+$/i, '')
  }
  if (provider === 'openai-compatible' || provider === 'vllm') {
    return withoutTrailingSlash.replace(/(?:\/+chat\/completions)+$/i, '')
  }
  return withoutTrailingSlash
}

/** True when `url` points strictly to local loopback (`localhost`, `127.0.0.0/8`, `[::1]`). */
export function isLoopbackHttpUrl(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d+){3}$/.test(host)
  } catch {
    return false
  }
}

function parseUrlSafe(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * Canonicalizes a provider Base URL using identical host, scheme, percent-encoding,
 * and suffix-stripping rules across renderer and backend for all 8 providers:
 * - `codex-cli` / `claude-code`: fixed CLI pseudo-URL (`codex://local` / `claude://local`)
 * - `openai` / `anthropic` / `google`: fixed official HTTPS endpoint
 * - `ollama`: defaults to `http://127.0.0.1:11434` when empty; strips `/api/chat` and `/api/tags`
 * - `openai-compatible` / `vllm`: strips `/chat/completions`
 *
 * Strictly idempotent: calling `canonicalizeProviderBaseUrl` on its own `baseUrl` output yields the exact same string.
 */
export function canonicalizeProviderBaseUrl(
  provider: string,
  rawUrl: string | null | undefined,
): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  const cliBase = PROVIDER_CLI_BASE_URLS[provider]
  if (cliBase) {
    if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '' && rawUrl !== cliBase) {
      return { ok: false, reason: 'cli_base_url_not_allowed' }
    }
    return { ok: true, baseUrl: cliBase }
  }

  const fixed = PROVIDER_FIXED_BASE_URLS[provider]
  if (fixed) {
    if (
      rawUrl !== undefined &&
      rawUrl !== null &&
      rawUrl !== '' &&
      rawUrl !== fixed &&
      rawUrl !== `${fixed}/`
    ) {
      return { ok: false, reason: 'fixed_base_url_mismatch' }
    }
    return { ok: true, baseUrl: fixed }
  }

  const effectiveBase =
    provider === 'ollama' && (rawUrl === undefined || rawUrl === null || !rawUrl.trim())
      ? PROVIDER_OLLAMA_DEFAULT_BASE_URL
      : rawUrl ?? ''

  if (!effectiveBase) {
    return { ok: false, reason: 'missing_base_url' }
  }
  if (!/^https?:\/\/[^/]/i.test(effectiveBase)) {
    return { ok: false, reason: 'invalid_scheme' }
  }
  if (/[\s\p{Cc}\\?#@]/u.test(effectiveBase) || hasDisallowedPercentEncoding(effectiveBase)) {
    return { ok: false, reason: 'disallowed_url_character' }
  }

  const parsed = parseUrlSafe(effectiveBase)
  if (!parsed || parsed.port === '0' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, reason: 'invalid_url' }
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  if (normalizedHost === 'auth.openai.com') {
    return { ok: false, reason: 'disallowed_auth_host' }
  }

  const pathRes = canonicalizeProviderPathPercent(parsed.pathname)
  if (!pathRes.ok) {
    return pathRes
  }
  const strippedPath = stripProviderApiSuffix(provider, pathRes.pathname)
  const canonical = `${parsed.origin}${strippedPath}`
  return { ok: true, baseUrl: canonical }
}

/**
 * Compatibility normalizer for legacy persisted SQLite `connection.baseUrl` rows
 * whose stored endpoint differs from the current canonical URL only because of
 * previously unnormalized percent-encoding (e.g. `%c3%a9`, `%2D`, or escaped API
 * suffixes like `/gateway/%63hat/completions` or Ollama `/gateway/%61pi/chat`).
 *
 * Returns the canonical URL when `storedUrl` is already canonical or is a safe
 * percent-encoding legacy variant; returns `null` for tampered or invalid rows.
 */
export function canonicalizeStoredBaseUrlForCompat(provider: string, storedUrl: string): string | null {
  const canonRes = canonicalizeProviderBaseUrl(provider, storedUrl)
  if (!canonRes.ok) return null
  if (canonRes.baseUrl === storedUrl) return storedUrl
  // Legacy rows could only differ from the current canonical URL if they contained
  // percent-encoding that was not normalized prior to suffix stripping.
  if (!storedUrl.includes('%')) return null
  const rawParsed = parseUrlSafe(storedUrl)
  const canonParsed = parseUrlSafe(canonRes.baseUrl)
  if (!rawParsed || !canonParsed) return null
  if (rawParsed.origin !== canonParsed.origin || rawParsed.search !== '' || rawParsed.hash !== '') {
    return null
  }
  const pathRes = canonicalizeProviderPathPercent(rawParsed.pathname)
  if (!pathRes.ok) return null
  const strippedPath = stripProviderApiSuffix(provider, pathRes.pathname)
  return `${rawParsed.origin}${strippedPath}` === canonRes.baseUrl ? canonRes.baseUrl : null
}

/**
 * Compatibility-aware provider endpoint equality shared by Desktop backend (`connections.ts`,
 * `batch.ts`, `engine.ts`, `workspace.ts`, `server.ts`) and UI (`ui/session.ts`, `ui/App.tsx`).
 * Matches exact strings or approved RFC 3986 percent-encoding legacy variants (e.g. `%3b` vs `%3B`)
 * while strictly distinguishing semantically different endpoints (e.g. literal `;` vs `%3B`).
 */
export function sameCompatBaseUrl(
  provider: string,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (a === b) return true
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ca = canonicalizeStoredBaseUrlForCompat(provider, a)
  const cb = canonicalizeStoredBaseUrlForCompat(provider, b)
  return ca !== null && cb !== null && ca === cb
}
