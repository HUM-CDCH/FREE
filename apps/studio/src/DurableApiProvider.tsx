import type { ReactNode } from 'react'
import { DurableApiContext, type DurableApi } from './durableApi'

export function DurableApiProvider({
  api,
  children,
}: {
  api: DurableApi
  children: ReactNode
}) {
  return <DurableApiContext.Provider value={api}>{children}</DurableApiContext.Provider>
}

export default DurableApiProvider
