import { useCallback } from 'react'
import { useProjectApi } from '../projectApi'
import { StudioHomeView, type StudioHomeProps } from './StudioHomeView'
import { useProjectContexts } from './useProjectContexts'

export function StudioHome(props: StudioHomeProps) {
  const projectApi = useProjectApi()
  const search = useCallback(
    (query: string, page: number, signal: AbortSignal) =>
      projectApi.searchSourceDocuments(query, page, signal),
    [projectApi],
  )
  return <StudioHomeView {...props} list={useProjectContexts()} search={search} />
}
