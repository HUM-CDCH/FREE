import { describe, expect, it } from 'vitest'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { DEPLOYMENT_CONNECTION_IDS } from '../shared/modelConfig.contract'
import { methodLines, modelsLine, settingsHeadline, unifiedLines } from './methodSummary'

describe('method summaries', () => {
  it('say what was requested, marking the service defaults', () => {
    expect(settingsHeadline({ article: REFERENCE_ARTICLE })).toBe('Service defaults · Full source · Plain text · Source-label verification · Large checks in windows')
    expect(settingsHeadline({ article: { ...REFERENCE_ARTICLE, context: 'bounded', grounding: 'spans' } }))
      .toBe('Bounded source units (12,288 tokens) · Plain text · Source-span verification · Large checks in windows')
  })

  it('discloses a possible second call for vLLM instruction fields before starting', () => {
    const deployment = { connections: [{ id: DEPLOYMENT_CONNECTION_IDS.instruct, name: 'Test',
      provider: 'vllm' as const, baseUrl: 'https://example.invalid/v1', hasKey: false }], defaultRoute: null }
    expect(modelsLine({ fields: 'instruct' }, deployment)).toContain('Both calls may incur charges')
    expect(modelsLine({ fields: 'nuextract' }, deployment)).not.toContain('Both calls')
  })

  it('list every Article control, leaving the unused ceiling out', () => {
    expect(methodLines({ article: REFERENCE_ARTICLE })).toContainEqual({ label: 'Large checks', value: 'Check in windows' })
    const lines = methodLines({ article: REFERENCE_ARTICLE })
    expect(lines.map((line) => line.label)).not.toContain('Context ceiling')
    expect(lines).toContainEqual({ label: 'Verification', value: 'Source labels' })
    expect(modelsLine(null)).toBe('Field values: deployment default · Reasoning: deployment default')
    expect(modelsLine({ fields: 'instruct' })).toBe('Field values: instruct · Reasoning: deployment default')
  })
})


it('shows the heading candidate ceiling as the service default and with saved overrides', () => {
  expect(unifiedLines({ defaults: 12 })).toContainEqual({ label: 'Heading excerpts measured', value: 'service default (32 excerpts)' })
  expect(unifiedLines({ defaults: 12, candidates: 1 })).toContainEqual({ label: 'Heading excerpts measured', value: '1 excerpt' })
  expect(settingsHeadline({ unified: { defaults: 12 } })).toBe('Many records per document, defaults version 12')
})

it('names both PDF destinations and uses the right role default on each host', () => {
  const listing = {
    defaults: { fields: 'instruct', reasoning: 'instruct' },
    models: [{ key: 'instruct', repo: 'PDF reader', roles: ['fields' as const, 'reasoning' as const], serving: true, reachable: true }],
  }
  expect(modelsLine({ fields: 'other' }, undefined, listing)).toBe('Field values: other · Reasoning: PDF reader')
  const host = { reasoningFollowsFields: true, labelForKey: (key?: string) => key === 'opaque-a' ? 'Local reader' : 'Checker' }
  expect(modelsLine({ fields: 'opaque-a' }, undefined, null, host)).toBe('Field values: Local reader · Reasoning: Local reader')
  expect(modelsLine({ fields: 'opaque-a', reasoning: 'opaque-b' }, undefined, null, host)).toBe('Field values: Local reader · Reasoning: Checker')
})
