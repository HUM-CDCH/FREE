import type { ReactNode } from 'react'
import { BatchApiContext, type BatchApi } from './batchApi'

export function BatchApiProvider({
  api,
  children,
}: {
  api: BatchApi
  children: ReactNode
}) {
  return <BatchApiContext.Provider value={api}>{children}</BatchApiContext.Provider>
}

export default BatchApiProvider
