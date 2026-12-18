import { expect, it } from 'vitest'
import { decodeExtractionRouteKey, selectionTargetKey } from './modelTargetKey'

const id = '12345678-1234-1234-1234-123456789abc'

it('retains the complete model ID for both route formats and an explicit leading colon', () => {
  const route = { connectionId: id, modelId: 'registry/model:v2:latest' }
  expect(decodeExtractionRouteKey(id.toUpperCase() + ':' + route.modelId)).toEqual(route)
  expect(decodeExtractionRouteKey(id + '::' + route.modelId, true)).toEqual(route)
  expect(decodeExtractionRouteKey(id + '::' + route.modelId)?.modelId).toBe(':' + route.modelId)
  expect(decodeExtractionRouteKey(id + ':')).toBeNull()
})

it('preserves the empty model slot and differentiates changed historical limits', () => {
  const target = { id, provider: 'ollama', credential: 'none', baseUrl: 'local', contextTokens: 4096, maxTokens: 256 }
  expect(selectionTargetKey(target)).toBe(id + '::::ollama::local::none::4096::256')
  expect(selectionTargetKey(target)).not.toBe(selectionTargetKey({ ...target, maxTokens: 128 }))
  expect(selectionTargetKey({ id, model: 'model:v1' })).toBe(id + '::model:v1')
})
