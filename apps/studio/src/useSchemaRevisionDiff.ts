import { useEffect, useMemo, useRef, useState } from 'react'
import type { RecordScope, SchemaDefinition } from 'extraction/schema'
import { diffSchemaRevisions, type SchemaRevisionDiff } from '../shared/schemaChanges'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { getSchemaRevision } from './schemaRevisions'

const revisionCache = new Map<string, SchemaRevision>()

export function cacheSchemaRevision(projectContextId: string, revision: SchemaRevision): void {
  revisionCache.set(`${projectContextId}:${revision.extractionSchemaId}:${revision.schemaRevisionId}`, revision)
}

export function getCachedSchemaRevision(
  projectContextId: string,
  extractionSchemaId: string,
  schemaRevisionId: string,
): SchemaRevision | null {
  return revisionCache.get(`${projectContextId}:${extractionSchemaId}:${schemaRevisionId}`) ?? null
}

export type InlineCurrentSchema = {
  schemaRevisionId: string
  extractionSchemaId?: string
  revisionNumber: number
  recordScope?: RecordScope | null
  definition?: SchemaDefinition | null
}

function asInlineRevision(
  current: InlineCurrentSchema | null | undefined,
  extractionSchemaId: string,
  allowCrossFamily = false,
): SchemaRevision | null {
  if (!current?.definition) return null
  if (!allowCrossFamily && current.extractionSchemaId && current.extractionSchemaId !== extractionSchemaId) return null
  return {
    schemaRevisionId: current.schemaRevisionId,
    extractionSchemaId: current.extractionSchemaId ?? extractionSchemaId,
    revisionNumber: current.revisionNumber,
    origin: 'researcher-edit',
    createdAt: '1970-01-01T00:00:00Z',
    stabilisedAt: null,
    recordDescription: current.definition.recordDescription,
    recordScope: current.recordScope ?? null,
    schemaNodes: current.definition.schemaNodes,
  }
}

export function useSchemaRevisionDiff(options: {
  projectContextId: string | null | undefined
  extractionSchemaId: string | null | undefined
  fromRevisionId: string | null | undefined
  toRevisionId: string | null | undefined
  currentRevision?: InlineCurrentSchema | null
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision> | null
  loadRevision?: (schemaRevisionId: string, signal?: AbortSignal) => Promise<SchemaRevision>
}): {
  loading: boolean
  error: string | null
  diff: SchemaRevisionDiff | null
  fromRevision: SchemaRevision | null
  toRevision: SchemaRevision | null
} {
  const {
    projectContextId,
    extractionSchemaId,
    fromRevisionId,
    toRevisionId,
    currentRevision,
    preloadedRevisions,
    loadRevision,
  } = options
  const loadRevisionRef = useRef(loadRevision)
  useEffect(() => {
    loadRevisionRef.current = loadRevision
  })

  const lookup = (revisionId: string | null | undefined): SchemaRevision | null => {
    if (!revisionId) return null
    const preloaded = preloadedRevisions?.get(revisionId)
    if (preloaded) return preloaded
    if (currentRevision?.schemaRevisionId === revisionId && extractionSchemaId) {
      const inline = asInlineRevision(currentRevision, extractionSchemaId, Boolean(loadRevision))
      if (inline) return inline
    }
    if (projectContextId && extractionSchemaId) {
      return getCachedSchemaRevision(projectContextId, extractionSchemaId, revisionId)
    }
    return null
  }

  const cachedFrom = lookup(fromRevisionId)
  const cachedTo = lookup(toRevisionId)
  const needsFetch = Boolean(
    projectContextId &&
    extractionSchemaId &&
    fromRevisionId &&
    toRevisionId &&
    (!cachedFrom || !cachedTo),
  )
  const requestKey = needsFetch
    ? `${projectContextId}:${extractionSchemaId}:${fromRevisionId}:${toRevisionId}`
    : null

  const [fetched, setFetched] = useState<{
    key: string
    from: SchemaRevision | null
    to: SchemaRevision | null
    error: string | null
  } | null>(null)

  useEffect(() => {
    if (!requestKey || !projectContextId || !extractionSchemaId || !fromRevisionId || !toRevisionId) return
    const controller = new AbortController()
    const loadOne = async (revisionId: string): Promise<SchemaRevision> => {
      const existing = lookup(revisionId)
      if (existing) return existing
      const reader = loadRevisionRef.current
      const rev = reader
        ? await reader(revisionId, controller.signal)
        : await getSchemaRevision(projectContextId, extractionSchemaId, revisionId, controller.signal)
      cacheSchemaRevision(projectContextId, rev)
      return rev
    }
    void Promise.all([loadOne(fromRevisionId), loadOne(toRevisionId)]).then(
      ([from, to]) => {
        if (!controller.signal.aborted) {
          setFetched({ key: requestKey, from, to, error: null })
        }
      },
      (cause) => {
        if (!controller.signal.aborted) {
          setFetched({
            key: requestKey,
            from: null,
            to: null,
            error: cause instanceof Error ? cause.message : 'Could not load template revisions.',
          })
        }
      },
    )
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey])

  const activeFetched = requestKey && fetched?.key === requestKey ? fetched : null
  const fromRevision = cachedFrom ?? activeFetched?.from ?? null
  const toRevision = cachedTo ?? activeFetched?.to ?? null
  const loading = Boolean(requestKey && !activeFetched)
  const error = activeFetched?.error ?? null

  const diff = useMemo(() => {
    if (!fromRevision || !toRevision) return null
    return diffSchemaRevisions(fromRevision, toRevision)
  }, [fromRevision, toRevision])

  return { loading, error, diff, fromRevision, toRevision }
}
