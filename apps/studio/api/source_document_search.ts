import type { ResearcherProjectStore } from 'db'
import { searchDocumentNames } from '../../../packages/db/src/document-search.js'
import { documentSearchPageSize } from '../shared/projectContext.contract.js'
import { ApiError, json, noStore, noStoreError, persistenceUnavailable } from './_http.js'

export function createResearcherApiHandlers(store: Pick<ResearcherProjectStore, 'researcherAccountId'>) {
  return {
    async GET(request: Request) {
      try {
        const params = new URL(request.url).searchParams
        const query = params.get('q')?.trim()
        const page = params.get('page') ?? '0'
        if (!query || !/^\d+$/.test(page) || !Number.isSafeInteger(Number(page)))
          throw new ApiError(422, 'invalid_request', 'Provide a document name and a valid page number.')
        const result = await searchDocumentNames(store.researcherAccountId, query, Number(page), documentSearchPageSize)
          .catch((cause) => { throw persistenceUnavailable(cause) })
        return json(result, { headers: noStore })
      } catch (error) {
        return noStoreError(error)
      }
    },
  }
}
