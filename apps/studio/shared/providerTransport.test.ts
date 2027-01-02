import { expect, it } from 'vitest'
import { PROVIDER_KINDS, providerDescriptorSchema, usesNuextractProtocol } from './modelConfig.contract.js'
import { isCliProvider, PROVIDERS } from './providerCatalog.js'
import { discoverHttpModels } from './providerDiscovery.js'
import {
  cacheCapability,
  providerJsonRequest,
  readBoundedBody,
  rejectsOutputModeDiagnostic,
  templateGenerationRequest,
} from './providerTransport.js'

it('publishes one serializable descriptor for each supported provider and confines NuExtract to vLLM', () => {
  expect(PROVIDERS.map(({ kind }) => kind)).toEqual(PROVIDER_KINDS)
  for (const descriptor of PROVIDERS) {
    expect(providerDescriptorSchema.parse(descriptor)).toEqual(descriptor)
    expect(usesNuextractProtocol(descriptor, 'numind/NuExtract3')).toBe(descriptor.kind === 'vllm')
    expect(isCliProvider(descriptor.kind)).toBe(descriptor.transport === 'cli')
    if (descriptor.transport === 'cli') {
      expect(() => providerJsonRequest(descriptor.kind, 'example', {})).toThrow('invalid_connection')
    }
  }
})

it('preserves the host’s content and token limits in the shared template generation protocol', () => {
  const parts = [{ type: 'text', text: 'Describe a record.' }, { type: 'text', text: 'Title' }] as const
  const studio = templateGenerationRequest('NuExtract3', parts)
  const desktop = templateGenerationRequest('NuExtract3', 'Describe a record.\n\nTitle', { maxTokens: 1024 })
  expect(studio.messages).toEqual([{ role: 'user', content: parts }])
  expect(desktop.messages).toEqual([{ role: 'user', content: 'Describe a record.\n\nTitle' }])
  expect(studio.max_tokens).toBe(8192)
  expect(desktop.max_tokens).toBe(1024)
  for (const request of [studio, desktop]) {
    expect(request.temperature).toBe(0.2)
    expect(request.chat_template_kwargs).toEqual({ mode: 'template-generation', enable_thinking: false })
  }
})

it('limits learned capabilities to 256 routes without evicting an unrelated route on a duplicate refusal', () => {
  const routes = new Set<string>()
  for (let i = 0; i < 256; i++) cacheCapability(routes, String(i))
  cacheCapability(routes, '0')
  expect(routes.size).toBe(256)
  cacheCapability(routes, 'new')
  expect(routes.size).toBe(256)
  expect(routes.has('0')).toBe(true)
  expect(routes.has('1')).toBe(false)
})

it('scopes an output refusal to the exact tagged model and rejects additional diagnostics', () => {
  const model = 'team/default.properties:8b'
  const diagnostic = 'response_format is not supported for model ' + model + '.'
  expect(rejectsOutputModeDiagnostic(diagnostic, 'response_format', model)).toBe(true)
  expect(rejectsOutputModeDiagnostic(diagnostic, 'response_format', 'other')).toBe(false)
  expect(rejectsOutputModeDiagnostic(diagnostic, 'response_format.json_schema', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic(diagnostic + ' Invalid field.', undefined, model)).toBe(false)
})

it('recognizes OpenAI’s explicit output-format refusals for Chat Completions and the Responses API', () => {
  const model = 'gpt-4-0613'
  for (const [diagnostic, param] of [
    ['Invalid parameter: \'response_format\' of type \'json_schema\' is not supported with this model.', 'response_format'],
    ['Invalid parameter: \'text.format\' of type \'json_schema\' is not supported with this model.', 'text.format'],
    ['Unsupported parameter: \'response_format\' is not supported with this model.', 'response_format'],
    ['Invalid parameter: \'response_format\' of type \'json_object\' is not supported with this model.', null],
  ] as const) {
    expect(rejectsOutputModeDiagnostic(diagnostic, param, model)).toBe(true)
  }
  const refusal = 'Invalid parameter: \'response_format\' of type \'json_schema\' is not supported with this model.'
  // A nested schema path, another parameter, an added complaint or another model's refusal still fails the call.
  expect(rejectsOutputModeDiagnostic(refusal, 'response_format.json_schema', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic(refusal, 'tools', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic(refusal + ' Invalid schema.', 'response_format', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic('Invalid parameter: \'response_format\' of type \'json_schema\' is not supported with model team/other:8b.', 'response_format', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic('Invalid parameter: \'temperature\' is not supported with this model.', 'temperature', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic('Invalid schema for response_format \'record\': In context=(), \'additionalProperties\' is required.', 'response_format', model)).toBe(false)
  expect(rejectsOutputModeDiagnostic('Unknown parameter: \'text.format\'.', 'text.format', model)).toBe(true)
  expect(rejectsOutputModeDiagnostic('\'text.format\' is not supported.', 'text.format', model)).toBe(true)
  // M9: Generic explicit model refusals ("for this model" / "with this model") still trigger fallback.
  expect(rejectsOutputModeDiagnostic('response_format is not supported for this model', 'response_format', model)).toBe(true)
  expect(rejectsOutputModeDiagnostic('response_format is not supported with this model.', 'response_format', model)).toBe(true)
  expect(rejectsOutputModeDiagnostic('structured outputs are unsupported for this model', null, model)).toBe(true)
  expect(rejectsOutputModeDiagnostic('response_format is not supported for this model. Invalid schema.', 'response_format', model)).toBe(false)
})

it('stops a streaming consumer before handing it any chunk beyond the limit', async () => {
  const calls: string[] = []
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]))
      controller.enqueue(new Uint8Array([3]))
    },
    cancel() { calls.push('cancel') },
  }))
  const result = await readBoundedBody(response, 2, {
    consume(chunk) { calls.push(String(chunk.byteLength)) },
    onOversized() { calls.push('oversized') },
  })
  expect(calls).toEqual(['2', 'oversized', 'cancel'])
  expect(result).toEqual({ bytes: new Uint8Array(), exceeded: true })
  expect(response.body?.locked).toBe(false)
})

it('keeps text-only models for chat and gives an explicit image refusal precedence across metadata', async () => {
  const entries = [
    { id: 'mixed', input_modalities: ['text', 'image'], capabilities: { vision: false } },
    { id: 'nested', input_modalities: ['vision'], architecture: { inputModalities: ['text'] } },
    { id: 'alias', supports_vision: true, supportsVision: false },
    { id: 'flags', vision: true, capabilities: { supportsVision: false } },
    { id: 'modalities', supportsVision: true, capabilities: { input_modalities: ['text'] } },
    { id: 'architecture', architecture: { vision: false }, capabilities: { supports_vision: true } },
    { id: 'camera', architecture: { inputModalities: [' VISION '] }, vision: 'false' },
    { id: 'unknown', input_modalities: [], capabilities: ['chat'] },
    { id: 'omitted' },
  ]
  let requests = 0
  const result = await discoverHttpModels('openai-compatible', 'https://models.example/v1', null, {
    signal: new AbortController().signal,
    fetch: async () => { requests++; return Response.json({ data: entries }) },
  })
  expect(requests).toBe(1)
  expect(result.status).toBe('connected')
  expect(result.catalog).toEqual([
    ...['mixed', 'nested', 'alias', 'flags', 'modalities', 'architecture'].map(id => ({ id, label: id, images: false })),
    { id: 'camera', label: 'camera', images: true },
    { id: 'unknown', label: 'unknown' },
    { id: 'omitted', label: 'omitted' },
  ])
})

it('merges repeated model declarations across catalog pages and keeps the first label', async () => {
  const pages = [
    { models: [
      { name: 'models/a', displayName: 'First', inputModalities: ['image'] },
      { name: 'models/b', vision: false },
      { name: 'models/c' },
    ], nextPageToken: 'next' },
    { models: [
      { name: 'models/a', displayName: 'Second', capabilities: { vision: false } },
      { name: 'models/b', supportsVision: true },
      { name: 'models/c', input_modalities: ['images'] },
    ] },
  ]
  const result = await discoverHttpModels('google', 'https://models.example/v1', null, {
    signal: new AbortController().signal,
    fetch: async () => Response.json(pages.shift()),
  })
  expect(result.catalog).toEqual([
    { id: 'a', label: 'First', images: false },
    { id: 'b', label: 'b', images: false },
    { id: 'c', label: 'c', images: true },
  ])
})

it('uses the same provider-specific credential headers for discovery and JSON requests', async () => {
  for (const { kind } of PROVIDERS) {
    if (isCliProvider(kind)) continue
    const request = providerJsonRequest(kind, 'test-key', {})
    const { 'content-type': type, ...headers } = request.headers
    expect(type).toBe('application/json')
    let received: HeadersInit | undefined
    const result = await discoverHttpModels(kind, 'https://models.example/v1', 'test-key', {
      signal: new AbortController().signal,
      fetch: async (_url, init) => {
        received = init.headers
        return Response.json({ data: [], models: [] })
      },
    })
    expect(result.status).toBe('connected')
    expect(received).toEqual({ accept: 'application/json', ...headers })
    expect(request.body).not.toContain('test-key')
  }
})
