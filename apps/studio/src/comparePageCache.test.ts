import { describe, expect, it, beforeEach } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import {
  cacheImmutableCut,
  clearComparePageCache,
  getCachedImmutableCut,
  immutableCutCacheKey,
} from './comparePageCache'

function makePage(
  extractionId: string,
  snapshotVersion = 1,
  feedbackVersion = 0,
  status: DurablePage['status'] = 'COMPLETED',
): DurablePage {
  return {
    extractionId,
    snapshotVersion,
    feedbackVersion,
    finalization: null,
    review: null,
    status,
    reviewCounts: { required: 0, toCheck: 0, approved: 0, edited: 0, rejected: 0 },
    values: [],
    total: 0,
    next: null,
    coverage: null,
    schemaRevisionId: 'rev-1',
    schemaRevisions: [],
  } as unknown as DurablePage
}

describe('comparePageCache', () => {
  beforeEach(() => {
    clearComparePageCache()
  })

  it('stores and retrieves immutable cuts by extractionId, snapshotVersion, and feedbackVersion', () => {
    const page1 = makePage('ext-1', 1, 0)
    const page2 = makePage('ext-1', 1, 2)

    cacheImmutableCut(page1)
    cacheImmutableCut(page2)

    expect(immutableCutCacheKey('ext-1', 1, 2)).toBe('ext-1@s1:f2')
    expect(getCachedImmutableCut('ext-1', 1, 0)).toBe(page1)
    expect(getCachedImmutableCut('ext-1', 1, 2)).toBe(page2)
    expect(getCachedImmutableCut('ext-1', 2, 0)).toBeNull()
  })

  it('evicts the least recently used cut past 200 entries', () => {
    const first = makePage('ext-0', 1, 0)
    cacheImmutableCut(first)

    for (let i = 1; i <= 205; i += 1) {
      cacheImmutableCut(makePage(`ext-${i}`, 1, 0))
    }

    expect(getCachedImmutableCut('ext-0', 1, 0)).toBeNull()
    expect(getCachedImmutableCut('ext-205', 1, 0)).not.toBeNull()
  })

  it('clears the immutable cut cache', () => {
    cacheImmutableCut(makePage('ext-1', 1, 0))
    clearComparePageCache()
    expect(getCachedImmutableCut('ext-1', 1, 0)).toBeNull()
  })
})
