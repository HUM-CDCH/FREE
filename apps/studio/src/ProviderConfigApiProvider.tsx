import type { ReactNode } from 'react'
import { ProviderConfigApiContext, type ProviderConfigApi } from './providerConfigApi'

export function ProviderConfigApiProvider({
  api,
  children,
}: {
  api: ProviderConfigApi
  children: ReactNode
}) {
  return <ProviderConfigApiContext.Provider value={api}>{children}</ProviderConfigApiContext.Provider>
}
