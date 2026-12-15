import { describe, expect, it } from 'vitest'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import {
  batchLiveRemainingMs,
  formatWait,
  liveBatchEstimateFragment,
  liveIngestionLabel,
  parsingSummary,
  preStartEstimateLabel,
  runningBatchEtaFragment,
  runningBatchRemainingMs,
} from './ingestionEstimate'

const NOW = Date.parse('2026-10-19T12:00:00.000Z')
const at = (ms: number) => new Date(NOW + ms).toISOString()
const live = (status: 'queued' | 'parsing', extra: { pageCount?: number; estimatedCompletionAt?: string } = {}) =>
  ({ workflowId: 'w', name: 'a.pdf', createdAt: at(-60_000), status, ...extra })

describe('formatWait', () => {
  it('rounds up to whole minutes and hours', () => {
    expect(formatWait(30_000)).toBe('less than a minute')
    expect(formatWait(60_001)).toBe('about 2 min')
    expect(formatWait(60 * 60_000)).toBe('about 1 h')
    expect(formatWait(80 * 60_000)).toBe('about 1 h 20 min')
  })
})

describe('liveIngestionLabel', () => {
  it('keeps the bare status when Studio has no estimate', () => {
    expect(liveIngestionLabel(live('parsing'), NOW)).toBe('Parsing…')
    expect(liveIngestionLabel(live('queued'), NOW)).toBe('Queued')
  })

  it('shows the pages and the remaining wait', () => {
    expect(liveIngestionLabel(live('parsing', { pageCount: 42, estimatedCompletionAt: at(5.5 * 60_000) }), NOW))
      .toBe('Parsing · 42 pages · about 6 min left')
    expect(liveIngestionLabel(live('queued', { pageCount: 1, estimatedCompletionAt: at(9 * 60_000) }), NOW))
      .toBe('Queued · 1 page · done in about 9 min')
  })

  it('never counts below zero', () => {
    expect(liveIngestionLabel(live('parsing', { pageCount: 3, estimatedCompletionAt: at(-1) }), NOW))
      .toBe('Parsing · 3 pages · taking longer than estimated')
  })
})

describe('parsingSummary', () => {
  const done = { workflowId: 'd', name: 'd.pdf', createdAt: at(-1), status: 'succeeded' as const, completedAt: at(0), sourceDocumentId: 'x' }

  it('says nothing without a parsing document that has an estimate', () => {
    expect(parsingSummary([done], NOW)).toBeNull()
    expect(parsingSummary([live('queued')], NOW)).toBeNull()
  })

  it('is done at the latest estimate, not their sum', () => {
    expect(parsingSummary([
      live('parsing', { pageCount: 10, estimatedCompletionAt: at(3 * 60_000) }),
      live('queued', { pageCount: 90, estimatedCompletionAt: at(12 * 60_000) }),
      done,
    ], NOW)).toBe('About 12 min left')
    expect(parsingSummary([live('parsing', { estimatedCompletionAt: at(30_000) })], NOW)).toBe('Less than a minute left')
  })

  it('makes the wait a lower bound while a document has no estimate', () => {
    expect(parsingSummary([live('parsing', { estimatedCompletionAt: at(2 * 60_000) }), live('queued')], NOW))
      .toBe('At least 2 min left')
  })

  it('admits an overdue set instead of counting down past zero', () => {
    expect(parsingSummary([live('parsing', { estimatedCompletionAt: at(-1) })], NOW)).toBe('Taking longer than estimated')
  })
})

describe('preStartEstimateLabel', () => {
  const base = {
    available: true,
    estimatedMs: 12 * 60_000,
    estimatedQueueWaitMs: 0,
    calibrationSource: 'project' as const,
    sampleCount: 4,
    documentCount: 3,
    totalPages: 12,
  }

  it('formats clear and queued estimates, adding rough estimate only on fallback', () => {
    expect(preStartEstimateLabel(base)).toBe('Takes about 12 min')
    expect(preStartEstimateLabel({ ...base, calibrationSource: 'trial' })).toBe('Takes about 12 min')
    expect(preStartEstimateLabel({ ...base, calibrationSource: 'global' })).toBe('Takes about 12 min')
    expect(preStartEstimateLabel({ ...base, calibrationSource: 'fallback' })).toBe('Takes about 12 min · rough estimate')
    expect(preStartEstimateLabel({ ...base, estimatedQueueWaitMs: 59_999 })).toBe('Takes about 12 min')
    expect(preStartEstimateLabel({ ...base, estimatedMs: 17 * 60_000, estimatedQueueWaitMs: 60_000 })).toBe(
      'Done in about 17 min, after work already queued',
    )
    expect(
      preStartEstimateLabel({
        ...base,
        estimatedMs: 17 * 60_000,
        estimatedQueueWaitMs: 90_000,
        calibrationSource: 'fallback',
      }),
    ).toBe('Done in about 17 min, after work already queued · rough estimate')
  })

  it('returns null for unavailable, null, or replay estimates', () => {
    expect(preStartEstimateLabel(null)).toBeNull()
    expect(preStartEstimateLabel({ ...base, available: false, estimatedMs: null })).toBeNull()
    expect(preStartEstimateLabel({ ...base, isReplay: true, estimatedMs: 0 })).toBeNull()
  })
})

describe('batch live ETA helpers', () => {
  const batchTemplate: BatchExtraction = {
    batchExtractionId: '51000000-0000-4000-8007-000000000001',
    projectContextId: '51000000-0000-4000-8000-000000000001',
    schemaRevisionId: '51000000-0000-4000-8004-000000000001',
    extractionSchemaId: '51000000-0000-4000-8003-000000000001',
    extractionSchemaName: 'Places',
    schemaRevisionNumber: 1,
    strategy: 'ARTICLE',
    executionStatus: 'RUNNING',
    createdAt: at(-60_000),
    trial: false,
    members: [
      {
        extractionId: '51000000-0000-4000-8006-000000000001',
        sourceDocumentId: '51000000-0000-4000-8001-000000000001',
        sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000001',
        executionStatus: 'RUNNING',
        completed: false,
        reviewable: false,
        missingCount: 0,
        currentReview: null,
      },
    ],
  }

  it('computes live remaining ms from computedAt and clamps at 0', () => {
    const estimate = {
      remainingMs: 6 * 60_000,
      estimatedTotalMs: 7 * 60_000,
      queueAheadCount: 0,
      basis: 'calibration' as const,
      computedAt: at(0),
    }
    expect(batchLiveRemainingMs(estimate, NOW + 60_000)).toBe(5 * 60_000)
    expect(batchLiveRemainingMs(estimate, NOW + 10 * 60_000)).toBe(0)
    expect(batchLiveRemainingMs({ ...estimate, basis: 'paused', remainingMs: null }, NOW)).toBeNull()
  })

  it('formats running, all-queued, fallback, overdue, and paused live batch fragments', () => {
    expect(
      liveBatchEstimateFragment(
        {
          ...batchTemplate,
          estimate: {
            remainingMs: 6 * 60_000,
            estimatedTotalMs: 7 * 60_000,
            queueAheadCount: 0,
            basis: 'calibration',
            computedAt: at(0),
          },
        },
        NOW,
      ),
    ).toBe('about 6 min left')

    expect(
      liveBatchEstimateFragment(
        {
          ...batchTemplate,
          executionStatus: 'QUEUED',
          members: [{ ...batchTemplate.members[0]!, executionStatus: 'QUEUED' }],
          estimate: {
            remainingMs: 17 * 60_000,
            estimatedTotalMs: 17 * 60_000,
            queueAheadCount: 2,
            basis: 'fallback',
            computedAt: at(0),
          },
        },
        NOW,
      ),
    ).toBe('done in about 17 min · rough estimate')

    expect(
      liveBatchEstimateFragment(
        {
          ...batchTemplate,
          estimate: {
            remainingMs: 30_000,
            estimatedTotalMs: 60_000,
            queueAheadCount: 0,
            basis: 'fallback',
            computedAt: at(-60_000),
          },
        },
        NOW,
      ),
    ).toBe('taking longer than estimated')

    expect(
      liveBatchEstimateFragment(
        {
          ...batchTemplate,
          members: [{ ...batchTemplate.members[0]!, executionStatus: 'PAUSED' }],
          estimate: {
            remainingMs: null,
            estimatedTotalMs: null,
            queueAheadCount: 0,
            basis: 'paused',
            computedAt: at(0),
          },
        },
        NOW,
      ),
    ).toBeNull()
  })

  it('formats project runningBatch remaining ms and hides paused/absent estimates', () => {
    expect(
      runningBatchRemainingMs(
        { completedMemberCount: 1, memberCount: 4, estimatedCompletionAt: at(6 * 60_000), estimateBasis: 'calibration' },
        NOW,
      ),
    ).toBe(6 * 60_000)
    expect(
      runningBatchEtaFragment(
        { completedMemberCount: 1, memberCount: 4, estimatedCompletionAt: at(6 * 60_000), estimateBasis: 'fallback' },
        NOW,
      ),
    ).toBe('about 6 min left')
    expect(
      runningBatchEtaFragment(
        { completedMemberCount: 1, memberCount: 4, estimatedCompletionAt: at(-5_000), estimateBasis: 'progress' },
        NOW,
      ),
    ).toBe('taking longer than estimated')
    expect(
      runningBatchEtaFragment(
        { completedMemberCount: 1, memberCount: 4, estimatedCompletionAt: at(6 * 60_000), estimateBasis: 'paused' },
        NOW,
      ),
    ).toBeNull()
  })
})
