// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setModelKeyAccount } from '../modelKeys/modelKeyHandoff'
import { saveModelKey } from '../modelKeys/modelKeyStore'
import {
  applyBatchSchemaSuggestion,
  createBatchSchemaSuggestion,
  estimateBatchExtraction,
  retryBatchSchemaSuggestion,
} from './batchExtractions'

const ACCOUNT = '10000000-0000-4000-8000-000000000001'
const projectContextId = '51000000-0000-4000-8000-000000000001'
const sourceDocumentId = '51000000-0000-4000-8001-000000000001'
const batchSchemaSuggestionId = '51000000-0000-4000-8008-000000000001'
const definition = {
  recordDescription: 'One record.',
  schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
}
const suggestion = {
  batchSchemaSuggestionId,
  projectContextId,
  selectionKey: 'a'.repeat(64),
  attempt: 2,
  executionStatus: 'QUEUED',
  phase: 'READY',
  sourceKind: 'DOCUMENTS',
  columnFieldMapping: null,
  projectSpreadsheetVersionId: null,
  proposal: definition,
  sourceCoverage: null,
  failure: null,
  savedSchema: null,
  createdAt: '2026-08-15T10:00:00.000Z',
  sources: [
    {
      sourceDocumentId,
      sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000001',
    },
  ],
}

let requests: string[]
let bodies: unknown[]

beforeEach(() => {
  requests = []
  bodies = []
  saveModelKey(
    ACCOUNT,
    { id: '11111111-1111-4111-8111-111111111111', provider: 'openai-compatible', baseUrl: 'https://a.example/v1' },
    'sk-test-batch',
  )
  setModelKeyAccount(ACCOUNT)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      requests.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
      if (init?.body) bodies.push(JSON.parse(String(init.body)))
      if (url === '/api/model-keys') return Response.json({ accepted: [] })
      return Response.json({ batchSchemaSuggestion: suggestion })
    }),
  )
})

afterEach(() => {
  setModelKeyAccount(null)
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('Batch Template Suggestion requests', () => {
  it('creating and retrying a batch suggestion send the keys first', async () => {
    await createBatchSchemaSuggestion(projectContextId, [sourceDocumentId], 'first routes')
    await retryBatchSchemaSuggestion(projectContextId, batchSchemaSuggestionId, 1, 'refreshed routes')

    expect(requests).toEqual([
      'PUT /api/model-keys',
      'POST /api/batch-schema-suggestions',
      'PUT /api/model-keys',
      `POST /api/batch-schema-suggestions/${batchSchemaSuggestionId}/retry`,
    ])
    // The retry names the attempt it follows, so a repeated POST replays the successor instead of starting another.
    expect(bodies[1]).toEqual({ projectContextId, sourceDocumentIds: [sourceDocumentId], expectedModels: 'first routes' })
    expect(bodies.at(-1)).toEqual({ expectedAttempt: 1, expectedModels: 'refreshed routes' })
  })

  it('applying a suggestion starts no model work and sends no keys: it only saves the settled result', async () => {
    await applyBatchSchemaSuggestion(projectContextId, batchSchemaSuggestionId)

    expect(requests).toEqual([`POST /api/batch-schema-suggestions/${batchSchemaSuggestionId}/apply`])
  })

  it('posts pre-start estimate requests and parses the response', async () => {
    const schemaRevisionId = '51000000-0000-4000-8004-000000000001'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${String(input)}`)
        if (init?.body) bodies.push(JSON.parse(String(init.body)))
        return Response.json({
          available: true,
          estimatedMs: 12 * 60_000,
          estimatedQueueWaitMs: 0,
          calibrationSource: 'project',
          sampleCount: 4,
          documentCount: 1,
          totalPages: 8,
        })
      }),
    )

    const estimate = await estimateBatchExtraction({
      projectContextId,
      schemaRevisionId,
      sourceDocumentIds: [sourceDocumentId],
      strategy: 'ARTICLE',
    })

    expect(requests).toEqual(['POST /api/batch-extractions/estimate'])
    expect(bodies).toEqual([
      {
        projectContextId,
        schemaRevisionId,
        sourceDocumentIds: [sourceDocumentId],
        strategy: 'ARTICLE',
      },
    ])
    expect(estimate).toEqual({
      available: true,
      estimatedMs: 720_000,
      estimatedQueueWaitMs: 0,
      calibrationSource: 'project',
      sampleCount: 4,
      documentCount: 1,
      totalPages: 8,
    })
  })
})
