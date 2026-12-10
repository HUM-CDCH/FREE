import type { DurablePage } from 'extraction/durable-types'
import type { BatchCompareProjectionResponse } from '../shared/batchCompare.contract'

const MAX_CACHED_PAGES = 200
const MAX_PROJECTION_CACHE = 30

const pageCache = new Map<string, DurablePage>()
const projectionCache = new Map<string, BatchCompareProjectionResponse>()

export function immutableCutCacheKey(
  extractionId: string,
  snapshotVersion: number,
  feedbackVersion: number,
): string {
  return `${extractionId}@s${snapshotVersion}:f${feedbackVersion}`
}

function touch<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
}

function evictOldestIfNeeded<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    map.delete(oldestKey)
  }
}

export function getCachedImmutableCut(
  extractionId: string,
  snapshotVersion: number,
  feedbackVersion: number,
): DurablePage | null {
  const key = immutableCutCacheKey(extractionId, snapshotVersion, feedbackVersion)
  const hit = pageCache.get(key)
  if (!hit) return null
  touch(pageCache, key, hit)
  return hit
}

export function cacheImmutableCut(page: DurablePage): void {
  const key = immutableCutCacheKey(page.extractionId, page.snapshotVersion, page.feedbackVersion)
  touch(pageCache, key, page)
  evictOldestIfNeeded(pageCache, MAX_CACHED_PAGES)
}

export function clearComparePageCache(): void {
  pageCache.clear()
}

export function getCachedBatchCompareProjection(
  key: string,
): BatchCompareProjectionResponse | null {
  const hit = projectionCache.get(key)
  if (!hit) return null
  touch(projectionCache, key, hit)
  return hit
}

export function cacheBatchCompareProjection(
  key: string,
  value: BatchCompareProjectionResponse,
): void {
  touch(projectionCache, key, value)
  evictOldestIfNeeded(projectionCache, MAX_PROJECTION_CACHE)
}

export function clearBatchCompareProjectionCache(): void {
  projectionCache.clear()
}
