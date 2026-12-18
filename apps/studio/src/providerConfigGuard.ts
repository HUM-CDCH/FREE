import { DESKTOP_HTTP_FORBIDDEN_ERROR } from './durableApi'

let defaultProviderConfigHttpForbidden = false

/**
 * Seals the default Web HTTP + browser-localStorage ProviderConfigApi. Desktop calls
 * `setDefaultProviderConfigApiForbidden(true)` at startup so any component mounted outside
 * `<ProviderConfigApiProvider>` or calling `providerConfig.data` / `modelKeyStore` directly
 * throws `DESKTOP_HTTP_FORBIDDEN_ERROR` immediately instead of issuing Web `/api/*` requests
 * or touching `window.localStorage`.
 */
export function setDefaultProviderConfigApiForbidden(forbidden: boolean): void {
  defaultProviderConfigHttpForbidden = forbidden
}

export function isDefaultProviderConfigApiForbidden(): boolean {
  return defaultProviderConfigHttpForbidden
}

export function assertDefaultProviderConfigApiAllowed(): void {
  if (defaultProviderConfigHttpForbidden) {
    throw new Error(DESKTOP_HTTP_FORBIDDEN_ERROR)
  }
}
