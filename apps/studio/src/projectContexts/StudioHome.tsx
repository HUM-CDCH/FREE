import { StudioHomeView, type StudioHomeProps } from './StudioHomeView'
import { searchSourceDocuments } from './transport'
import { useProjectContexts } from './useProjectContexts'

export function StudioHome(props: StudioHomeProps) {
  return <StudioHomeView {...props} list={useProjectContexts()} search={searchSourceDocuments} />
}
