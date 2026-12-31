import { workflowBoot } from '../server/workflowQuiescence.js'
import type { CanonicalPackageDescriptor, ScopeSnapshot } from 'db'
import { keiDeleteRunsInputSchema } from 'extraction/kei-handoff'
import { describe, expect, it } from 'vitest'
import {
  GC_POLICY,
  keiParentOf,
  planCancellationRepair,
  planKeiCleanup,
  planPackages,
  planStagedSources,
  planStudioHistory,
  quiescent,
  scopeIdsOf,
  type WorkflowRow,
} from './_garbage_plan'
import type { StagedSource } from './_source_inbox'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const BOOT = 1_000_000_000_000
const NOW = BOOT + 40 * DAY

/** A canonical lowercase UUID made of one repeated hex digit. */
const uuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`
const PROJECT = uuid('1')
const DOCUMENT = uuid('2')
const REVISION = uuid('3')
const SCHEMA = uuid('4')
const SCOPE = {
  projectContextId: PROJECT,
  sourceDocumentId: DOCUMENT,
  sourceRepresentationRevisionId: REVISION,
  extractionSchemaId: SCHEMA,
}

function row(
  workflowID: string,
  status: string,
  extra: Partial<Pick<WorkflowRow, 'updatedAt' | 'completedAt' | 'attributes' | 'output'>> = {},
): WorkflowRow {
  return { workflowID, status, ...extra }
}

function scopes(
  input: {
    projects?: readonly string[]
    documents?: readonly string[]
    revisions?: readonly string[]
    schemas?: readonly string[]
    extractions?: readonly string[]
    suggestions?: Readonly<Record<string, { attempt: number; settled: boolean }>>
  } = {},
): ScopeSnapshot {
  return {
    projectContexts: new Set(input.projects ?? []),
    sourceDocuments: new Set(input.documents ?? []),
    sourceRepresentationRevisions: new Set(input.revisions ?? []),
    extractionSchemas: new Set(input.schemas ?? []),
    extractions: new Set(input.extractions ?? []),
    suggestions: new Map(Object.entries(input.suggestions ?? {})),
  }
}

const EVERY_SCOPE = { projects: [PROJECT], documents: [DOCUMENT], revisions: [REVISION], schemas: [SCHEMA] }

const byId = (...rows: WorkflowRow[]) => new Map(rows.map((entry) => [entry.workflowID, entry]))

describe('rules shared by every plan', () => {
  it('a workflow is quiescent when absent, ended, or stopped before this boot', () => {
    const boot = workflowBoot(BOOT, [])
    expect(quiescent(undefined, boot)).toBe(true)
    expect(quiescent(row('suggest:x:1', 'SUCCESS'), boot)).toBe(true)
    expect(quiescent(row('suggest:x:1', 'ERROR'), boot)).toBe(true)
    for (const status of ['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']) {
      const prior = row('suggest:x:1', status, { updatedAt: BOOT - 1 })
      expect(quiescent(prior, boot)).toBe(false)
      expect(quiescent(prior, workflowBoot(BOOT, [prior]))).toBe(true)
      expect(quiescent(row('suggest:x:1', status, { updatedAt: BOOT }), boot)).toBe(false)
      expect(quiescent(row('suggest:x:1', status, { updatedAt: BOOT + 1 }), boot)).toBe(false)
      expect(quiescent(row('suggest:x:1', status), boot)).toBe(false)
    }
    for (const status of ['ENQUEUED', 'DELAYED', 'PENDING', 'SOMETHING_NEW'])
      expect(quiescent(row('suggest:x:1', status, { updatedAt: BOOT - 1 }), boot)).toBe(false)
  })

  it('maps kei-convert IDs to their Studio parents; durable Extraction and any other kei workflow has none', () => {
    expect(keiParentOf('kei-durable:h:a')).toBeNull()
    expect(keiParentOf('kei-call:a:c')).toBeNull()
    expect(keiParentOf('kei-extract:x')).toBeNull()
    expect(keiParentOf('kei-convert:ingest:p:a')).toBe('ingest:p:a')
    expect(keiParentOf('kei-convert:reprocess:d:k')).toBe('reprocess:d:k')
    expect(keiParentOf('kei-convert:')).toBeNull()
    expect(keiParentOf('kei-gc:t')).toBeNull()
    expect(keiParentOf('other')).toBeNull()
  })

  it('collects every scope an attribute or a suggestion workflow ID names; an extract: ID names no row', () => {
    expect(
      scopeIdsOf([
        row('extract:e1', 'PENDING'),
        row('suggest:s1:3', 'PENDING'),
        row('edit:o1', 'SUCCESS'),
        row('correct:c1', 'PENDING', { attributes: { extractionId: 'e2' } }),
        row('ingest:p1:a', 'SUCCESS', {
          attributes: {
            projectContextId: 'p1',
            sourceDocumentId: 'd1',
            sourceRepresentationRevisionId: 'r1',
            extractionSchemaId: 'x1',
            batchSchemaSuggestionId: 's2',
          },
        }),
        row('suggestion:q', 'SUCCESS', { attributes: { projectContextId: 'p1', extractionSchemaId: null } }),
      ]),
    ).toEqual({
      projectContextIds: ['p1'],
      sourceDocumentIds: ['d1'],
      sourceRepresentationRevisionIds: ['r1'],
      extractionSchemaIds: ['x1'],
      extractionIds: ['e2'],
      batchSchemaSuggestionIds: ['s1', 's2'],
    })
  })
})

describe('cancellation repair', () => {
  const repair = (liveStudio: WorkflowRow[], snapshot: ScopeSnapshot, liveKei: WorkflowRow[] = [],
    parents: ReadonlyMap<string, WorkflowRow> = new Map()) =>
    planCancellationRepair({ liveStudio, liveKei, parents, scopes: snapshot })

  it('repairs only the orphaned correction after deleting a template and keeping its PDF', () => {
    const gone = row(`correct:${uuid('a')}`, 'PENDING', { attributes: { projectContextId: PROJECT, extractionId: uuid('d') } })
    const kept = row(`correct:${uuid('b')}`, 'PENDING', { attributes: { ...SCOPE, extractionId: uuid('e') } })
    const snapshot = scopes({ ...EVERY_SCOPE, extractions: [uuid('e')] })
    expect(repair([gone, kept], snapshot)).toEqual({ studio: [gone.workflowID], kei: [] })
    const old = [gone, kept].map(status => ({ ...status, status: 'SUCCESS', completedAt: NOW - HOUR }))
    const due = planStudioHistory({ rows: old, scopes: snapshot, nowMs: NOW, boot: workflowBoot(BOOT, old), policy: GC_POLICY })
    expect(due).toEqual([gone.workflowID])
  })

  it('never cancels an extract: workflow on domain grounds: Studio owns no such Extraction workflow', () => {
    const id = uuid('a')
    expect(repair([row(`extract:${id}`, 'PENDING', { attributes: SCOPE })], scopes(EVERY_SCOPE))).toEqual({ studio: [], kei: [] })
  })

  it('cancels a live suggestion attempt that is settled, superseded by a later attempt, or deleted', () => {
    const [superseded, settled, deleted, current] = [uuid('a'), uuid('b'), uuid('c'), uuid('d')]
    const plan = repair(
      [superseded, settled, deleted, current].map((id) => row(`suggest:${id}:2`, 'ENQUEUED', { attributes: SCOPE })),
      scopes({
        ...EVERY_SCOPE,
        suggestions: {
          [superseded]: { attempt: 3, settled: false },
          [settled]: { attempt: 2, settled: true },
          [current]: { attempt: 2, settled: false },
        },
      }),
    )
    expect(plan.studio).toEqual([`suggest:${superseded}:2`, `suggest:${settled}:2`, `suggest:${deleted}:2`].sort())
  })

  it("cancels live workflow-first work only when its scope is gone; a first generation's null schema names no scope", () => {
    const live = [
      row(`ingest:${PROJECT}:${uuid('a')}`, 'PENDING', { attributes: SCOPE }),
      row(`reprocess:${DOCUMENT}:${uuid('b')}`, 'PENDING', { attributes: SCOPE }),
      row(`suggestion:${uuid('c')}`, 'PENDING', { attributes: SCOPE }),
      row(`edit:${uuid('d')}`, 'DELAYED', { attributes: SCOPE }),
    ]
    const firstGeneration = row(`suggestion:${uuid('e')}`, 'PENDING', { attributes: { ...SCOPE, extractionSchemaId: null } })
    const rows = [...live, firstGeneration]
    const ids = (entries: WorkflowRow[]) => entries.map((entry) => entry.workflowID).sort()

    expect(repair(rows, scopes(EVERY_SCOPE)).studio).toEqual([])
    expect(repair(rows, scopes({ ...EVERY_SCOPE, projects: [] })).studio).toEqual(ids(rows))
    expect(repair(rows, scopes({ ...EVERY_SCOPE, documents: [] })).studio).toEqual(ids(rows))
    expect(repair(rows, scopes({ ...EVERY_SCOPE, revisions: [] })).studio).toEqual(ids(rows))
    expect(repair(rows, scopes({ ...EVERY_SCOPE, schemas: [] })).studio).toEqual(ids(live))
  })

  it('cancels a live kei child whose parent is terminal, absent, or cancelled in this sweep', () => {
    const [stopping, open] = [uuid('a'), uuid('b')]
    const [ended, absent, cancelled, running] = [uuid('c'), uuid('d'), uuid('e'), uuid('f')]
    const plan = repair(
      [row(`reprocess:${DOCUMENT}:${stopping}`, 'PENDING', { attributes: { ...SCOPE, sourceDocumentId: uuid('9') } }),
        row(`reprocess:${DOCUMENT}:${open}`, 'PENDING', { attributes: SCOPE })],
      scopes(EVERY_SCOPE),
      [
        row(`kei-convert:reprocess:${DOCUMENT}:${stopping}`, 'PENDING'),
        row(`kei-convert:reprocess:${DOCUMENT}:${open}`, 'PENDING'),
        row(`kei-durable:${uuid('7')}:${uuid('8')}`, 'PENDING'),
        row(`kei-convert:ingest:${PROJECT}:${ended}`, 'ENQUEUED'),
        row(`kei-convert:ingest:${PROJECT}:${absent}`, 'PENDING'),
        row(`kei-convert:ingest:${PROJECT}:${cancelled}`, 'PENDING'),
        row(`kei-convert:reprocess:${DOCUMENT}:${running}`, 'PENDING'),
        row('kei-gc:2026-09-26T10:00:00.000Z', 'PENDING'),
      ],
      byId(
        row(`ingest:${PROJECT}:${ended}`, 'ERROR'),
        row(`ingest:${PROJECT}:${cancelled}`, 'CANCELLED', { updatedAt: BOOT + 1 }),
        row(`reprocess:${DOCUMENT}:${running}`, 'PENDING'),
      ),
    )
    expect(plan).toEqual({
      studio: [`reprocess:${DOCUMENT}:${stopping}`],
      kei: [
        `kei-convert:ingest:${PROJECT}:${absent}`,
        `kei-convert:ingest:${PROJECT}:${cancelled}`,
        `kei-convert:ingest:${PROJECT}:${ended}`,
        `kei-convert:reprocess:${DOCUMENT}:${stopping}`,
      ].sort(),
    })
  })

  it('leaves live work alone while its domain row is open and its scope exists', () => {
    const [suggestion, attempt] = [uuid('b'), uuid('c')]
    const studio = [
      row(`suggest:${suggestion}:1`, 'PENDING', { attributes: SCOPE }),
      row(`ingest:${PROJECT}:${attempt}`, 'ENQUEUED', { attributes: { projectContextId: PROJECT } }),
    ]
    expect(
      repair(
        studio,
        scopes({
          ...EVERY_SCOPE,
          suggestions: { [suggestion]: { attempt: 1, settled: false } },
        }),
        [row(`kei-convert:ingest:${PROJECT}:${attempt}`, 'PENDING')],
      ),
    ).toEqual({ studio: [], kei: [] })
  })
})

describe('a malformed or missing scope ID never condemns a workflow', () => {
  // The scope read treats any non-canonical ID as absent without querying it, so absence proves nothing about it.
  const upper = PROJECT.replace(/1/g, 'A').toUpperCase()
  const badVersion = `${'1'.repeat(8)}-${'1'.repeat(4)}-9${'1'.repeat(3)}-8${'1'.repeat(3)}-${'1'.repeat(12)}`
  const rows = (status: string, extra: Partial<WorkflowRow>) => [
    row('suggest:not-a-uuid:2', status, extra),
    row(`suggest:${uuid('a').toUpperCase()}:2`, status, extra),
    row(`ingest:${upper}:${uuid('b')}`, status, { ...extra, attributes: { projectContextId: upper } }),
    row(`reprocess:x:${uuid('c')}`, status, { ...extra, attributes: { sourceDocumentId: badVersion } }),
    row(`edit:${uuid('d')}`, status, { ...extra, attributes: { projectContextId: 42, extractionSchemaId: 'schema' } }),
    row(`suggestion:${uuid('e')}`, status, extra),
  ]

  it('neither cancels the live workflow nor its kei child', () => {
    const plan = planCancellationRepair({
      liveStudio: rows('PENDING', {}),
      liveKei: [row('kei-convert:ingest:not-a-uuid:x', 'PENDING')],
      parents: byId(row('ingest:not-a-uuid:x', 'PENDING')),
      scopes: scopes(),
    })
    expect(plan).toEqual({ studio: [], kei: [] })
  })

  it('deletes its history only once its age allows', () => {
    const plan = (completedAt: number) =>
      planStudioHistory({ rows: rows('SUCCESS', { completedAt }), scopes: scopes(), nowMs: NOW, boot: workflowBoot(BOOT, []), policy: GC_POLICY })
    expect(plan(NOW - HOUR)).toEqual([])
    expect(plan(NOW - 31 * DAY)).toHaveLength(6)
  })
})

describe('Studio history', () => {
  const history = (rows: WorkflowRow[], snapshot: ScopeSnapshot, options: { bootTimestampMs?: number; policy?: typeof GC_POLICY } = {}) =>
    planStudioHistory({
      rows,
      scopes: snapshot,
      nowMs: NOW,
      boot: workflowBoot(options.bootTimestampMs ?? BOOT, rows),
      policy: options.policy ?? GC_POLICY,
    })

  it('keeps corrections for the same 24 hours as questions, including legacy corrections with only a project', () => {
    const expired = row(`correct:${uuid('a')}`, 'SUCCESS', { completedAt: NOW - 25 * HOUR, attributes: SCOPE })
    const legacy = row(`correct:${uuid('b')}`, 'ERROR', { completedAt: NOW - DAY, attributes: { projectContextId: PROJECT } })
    const fresh = row(`correct:${uuid('c')}`, 'SUCCESS', { completedAt: NOW - DAY + 1, attributes: SCOPE })
    expect(history([expired, legacy, fresh], scopes(EVERY_SCOPE)).sort()).toEqual([expired.workflowID, legacy.workflowID].sort())
  })

  it('deletes settled interactive history after 24 h and background history after 30 days', () => {
    const [young, old] = [uuid('a'), uuid('b')]
    const suggestion = row(`suggestion:${uuid('c')}`, 'SUCCESS', { completedAt: NOW - 25 * HOUR, attributes: SCOPE })
    const edit = row(`edit:${uuid('d')}`, 'ERROR', { completedAt: NOW - 25 * HOUR, attributes: SCOPE })
    const fresh = row(`edit:${uuid('e')}`, 'SUCCESS', { completedAt: NOW - 23 * HOUR, attributes: SCOPE })
    const oldAttempt = row(`suggest:${old}:1`, 'SUCCESS', { completedAt: NOW - 31 * DAY, attributes: SCOPE })
    const youngAttempt = row(`suggest:${young}:1`, 'SUCCESS', { completedAt: NOW - 25 * HOUR, attributes: SCOPE })
    const deleted = history(
      [suggestion, edit, fresh, oldAttempt, youngAttempt],
      scopes({ ...EVERY_SCOPE, suggestions: { [young]: { attempt: 1, settled: true }, [old]: { attempt: 1, settled: true } } }),
    )
    expect(deleted.sort()).toEqual([suggestion, edit, oldAttempt].map((entry) => entry.workflowID).sort())
  })

  it("deletes a deleted scope's settled history at any age", () => {
    const rows = [
      row(`ingest:${PROJECT}:${uuid('a')}`, 'SUCCESS', { completedAt: NOW - HOUR, attributes: { projectContextId: PROJECT } }),
      row(`suggest:${uuid('b')}:2`, 'ERROR', { completedAt: NOW - HOUR, attributes: SCOPE }),
      row(`suggest:${uuid('c')}:1`, 'SUCCESS', { completedAt: NOW - HOUR, attributes: SCOPE }),
    ]
    expect(history(rows, scopes({ ...EVERY_SCOPE, projects: [] })).sort()).toEqual(rows.map((entry) => entry.workflowID).sort())
    expect(history(rows.slice(1), scopes(EVERY_SCOPE)).sort()).toEqual(rows.slice(1).map((entry) => entry.workflowID).sort())
    expect(history(rows.slice(0, 1), scopes(EVERY_SCOPE))).toEqual([])
  })

  it('keeps history cancelled in this process at any age, even for a deleted scope', () => {
    const cancelled = row(`reprocess:${DOCUMENT}:${uuid('a')}`, 'CANCELLED', {
      updatedAt: BOOT + 1,
      completedAt: NOW - 60 * DAY,
      attributes: SCOPE,
    })
    expect(history([cancelled], scopes())).toEqual([])
    const rolledBack = { ...cancelled, updatedAt: BOOT - 1 }
    expect(planStudioHistory({
      rows: [rolledBack], scopes: scopes(), nowMs: NOW, boot: workflowBoot(BOOT, []), policy: GC_POLICY,
    })).toEqual([])
  })

  it('deletes history cancelled before this boot once its age or deleted scope allows', () => {
    const old = row(`reprocess:${DOCUMENT}:${uuid('a')}`, 'CANCELLED', {
      updatedAt: BOOT - HOUR,
      completedAt: BOOT - HOUR,
      attributes: SCOPE,
    })
    expect(history([old], scopes(EVERY_SCOPE))).toEqual([old.workflowID])

    const boot = NOW - 2 * HOUR
    const recent = row(`ingest:${PROJECT}:${uuid('b')}`, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', {
      updatedAt: NOW - 3 * HOUR,
      completedAt: NOW - 3 * HOUR,
      attributes: SCOPE,
    })
    expect(history([recent], scopes(EVERY_SCOPE), { bootTimestampMs: boot })).toEqual([])
    expect(history([recent], scopes({ ...EVERY_SCOPE, projects: [] }), { bootTimestampMs: boot })).toEqual([recent.workflowID])
  })

  it("keeps a sweep's own runs for 24 h", () => {
    const old = row('sched-collectGarbage-2026-09-25T09:00:00.000Z', 'SUCCESS', { completedAt: NOW - 25 * HOUR })
    const young = row('sched-collectGarbage-2026-09-26T09:00:00.000Z', 'ERROR', { completedAt: NOW - 23 * HOUR })
    expect(history([old, young], scopes())).toEqual([old.workflowID])
  })

  it('bounds durable reconciliation history without deleting live or same-boot cancelled steps', () => {
    const rows = [
      row('studio:durable-reconcile:old:1', 'SUCCESS', { completedAt: NOW - 25 * HOUR }),
      row('sched-reconcileDurableExtractions-old', 'ERROR', { completedAt: NOW - 25 * HOUR }),
      row(`durable-dispatch:${uuid('a')}`, 'SUCCESS', { completedAt: NOW - 25 * HOUR }),
      row('studio:durable-reconcile:recent:2', 'SUCCESS', { completedAt: NOW - 23 * HOUR }),
      row('studio:durable-reconcile:live:3', 'PENDING', { completedAt: NOW - 25 * HOUR }),
      row('studio:durable-reconcile:cancelled:4', 'CANCELLED', { completedAt: NOW - 25 * HOUR, updatedAt: BOOT + 1 }),
      row('other:durable-reconcile:old', 'SUCCESS', { completedAt: NOW - 25 * HOUR }),
    ]
    expect(history(rows, scopes())).toEqual(rows.slice(0, 3).map(entry => entry.workflowID))
  })

  it('never deletes live history or a workflow it does not own, extract: IDs included', () => {
    expect(
      history(
        [
          row(`suggest:${uuid('a')}:1`, 'PENDING', { completedAt: NOW - 60 * DAY }),
          row(`extract:${uuid('b')}`, 'SUCCESS', { completedAt: NOW - 60 * DAY, attributes: SCOPE }),
          row('other:x', 'SUCCESS', { completedAt: NOW - 60 * DAY }),
          row('kei-gc:2026-01-01T00:00:00.000Z', 'SUCCESS', { completedAt: NOW - 60 * DAY }),
        ],
        scopes(),
      ),
    ).toEqual([])
  })

  it('deletes at most the batch size, oldest first', () => {
    const rows = [5, 2, 9, 3].map((days, index) =>
      row(`edit:${uuid(String(index + 5))}`, 'SUCCESS', { completedAt: NOW - days * DAY, attributes: SCOPE }),
    )
    expect(history(rows, scopes(EVERY_SCOPE), { policy: { ...GC_POLICY, historyBatch: 2 } })).toEqual([
      rows[2]!.workflowID,
      rows[0]!.workflowID,
    ])
  })
})

describe('kei runs and history', () => {
  const CONVERSION = `kei-convert:ingest:${PROJECT}:${uuid('a')}`
  const PARENT = `ingest:${PROJECT}:${uuid('a')}`
  const ok = (runId: string) => ({
    ok: true,
    run_id: runId,
    generation: 'g1',
    page_count: 3,
    source_sha256: 'a'.repeat(64),
    page_source: 'pdf',
  })
  const converted = (runId = 'run-1') => row(CONVERSION, 'SUCCESS', { completedAt: NOW - HOUR, output: ok(runId) })
  const cleanup = (input: Partial<Parameters<typeof planKeiCleanup>[0]>) =>
    planKeiCleanup({
      kei: [],
      parents: new Map(),
      referencedPreprocessIds: new Set(),
      nowMs: NOW,
      boot: workflowBoot(BOOT, input.parents ? [...input.parents.values()] : []),
      policy: GC_POLICY,
      ...input,
    })

  it("names a quiescent parent's conversion whose run no revision references", () => {
    expect(cleanup({ kei: [converted()], referencedPreprocessIds: new Set(['kei-exp:run-2:g1', 'other']) })).toEqual({
      conversions: [CONVERSION],
      history: [],
    })
  })

  it('names a failed or cancelled conversion, whose run no revision can reference', () => {
    const failed = row(CONVERSION, 'SUCCESS', {
      completedAt: NOW - HOUR,
      output: { ok: false, code: 'conversion_failed', message: 'The conversion failed.' },
    })
    const cancelled = row(`kei-convert:reprocess:${DOCUMENT}:${uuid('b')}`, 'CANCELLED', { updatedAt: NOW - HOUR })
    expect(cleanup({ kei: [failed, cancelled] })).toEqual({
      conversions: [failed.workflowID, cancelled.workflowID].sort(),
      history: [],
    })
  })

  it('never names a conversion whose run a surviving revision references', () => {
    expect(cleanup({ kei: [converted()], referencedPreprocessIds: new Set(['kei-exp:run-1:g1']) })).toBeNull()
  })

  it("never names a live or unquiesced parent's conversion, even when its run is unreferenced", () => {
    expect(cleanup({ kei: [converted()], parents: byId(row(PARENT, 'PENDING')) })).toBeNull()
    expect(cleanup({ kei: [converted()], parents: byId(row(PARENT, 'CANCELLED', { updatedAt: BOOT + 1 })) })).toBeNull()
    const parent = row(PARENT, 'CANCELLED', { updatedAt: BOOT - 1 })
    expect(cleanup({ kei: [converted()], parents: byId(parent), boot: workflowBoot(BOOT, []) })).toBeNull()
    expect(cleanup({ kei: [converted()], parents: byId(parent) })).toEqual({
      conversions: [CONVERSION],
      history: [],
    })
  })

  it('never names a conversion whose run a durable Extraction head pins, a tombstoned head included', () => {
    // garbage-references reports every head's sourcePin as kei-exp:<run>:<generation> until the graph collector
    // deletes the head after its native calls are quiescent.
    expect(cleanup({ kei: [converted()], referencedPreprocessIds: new Set(['kei-exp:run-1:g1']) })).toBeNull()
    expect(cleanup({ kei: [converted('run-2')], referencedPreprocessIds: new Set(['kei-exp:run-1:g1']) })).toEqual({
      conversions: [CONVERSION],
      history: [],
    })
  })

  it("names a conversion that ended MAX_RECOVERY_ATTEMPTS_EXCEEDED, for kei's own boot boundary to decide", () => {
    expect(cleanup({ kei: [row(CONVERSION, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', { updatedAt: NOW - HOUR })] })).toEqual({
      conversions: [CONVERSION],
      history: [],
    })
  })

  it("leaves durable Extraction history to its graph collector and sweeps that collector's kei-gc runs after 24 h", () => {
    const [head, attempt, capture] = [uuid('b'), uuid('c'), uuid('d')]
    expect(
      cleanup({
        kei: [
          row(`kei-durable:${head}:${attempt}`, 'SUCCESS', { completedAt: NOW - 60 * DAY }),
          row(`kei-call:${attempt}:${capture}`, 'ERROR', { completedAt: NOW - 60 * DAY }),
          row(`kei-extract:${head}`, 'SUCCESS', { completedAt: NOW - 60 * DAY }),
          row(`kei-gc:durable:${head}:2:1`, 'SUCCESS', { completedAt: NOW - 25 * HOUR }),
          row(`kei-gc:durable:${head}:3:2`, 'SUCCESS', { completedAt: NOW - 23 * HOUR }),
        ],
      }),
    ).toEqual({ conversions: [], history: [`kei-gc:durable:${head}:2:1`] })
  })

  it('names kei-gc history after 24 h; never names a conversion under history', () => {
    expect(
      cleanup({
        kei: [
          row('kei-gc:2026-09-25T09:00:00.000Z', 'SUCCESS', { completedAt: NOW - 25 * HOUR }),
          row('kei-gc:2026-09-26T09:00:00.000Z', 'SUCCESS', { completedAt: NOW - 23 * HOUR }),
          row('kei-gc:2026-09-26T09:10:00.000Z', 'PENDING'),
        ],
      }),
    ).toEqual({ conversions: [], history: ['kei-gc:2026-09-25T09:00:00.000Z'] })

    // A seeded mix: whatever the plan names, conversions go under conversions, and history is never a conversion.
    let seed = 0x5eed
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31
      return seed / 2 ** 31
    }
    const pick = <T,>(values: readonly T[]) => values[Math.floor(random() * values.length)]!
    const statuses = ['ENQUEUED', 'PENDING', 'SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']
    const kei: WorkflowRow[] = []
    const parents = new Map<string, WorkflowRow>()
    for (let index = 0; index < 50; index += 1) {
      const suffix = uuid(pick(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f']))
      const id = pick([`kei-convert:ingest:${PROJECT}:${suffix}`, `kei-convert:reprocess:${DOCUMENT}:${suffix}`,
        `kei-durable:${suffix}:${index}`, `kei-gc:${index}`])
      kei.push(row(id, pick(statuses), {
        completedAt: NOW - Math.floor(random() * 60) * DAY,
        output: random() < 0.5 ? ok(`run-${index % 5}`) : { ok: false },
      }))
      const parent = keiParentOf(id)
      if (parent && random() < 0.5) parents.set(parent, row(parent, pick(statuses), { updatedAt: BOOT - 1 }))
    }
    const plan = cleanup({ kei, parents, referencedPreprocessIds: new Set(['kei-exp:run-0:g1']) })
    expect(plan).not.toBeNull()
    expect(plan!.history.length).toBeGreaterThan(0)
    expect(plan!.conversions.length).toBeGreaterThan(0)
    for (const id of plan!.history) expect(id.startsWith('kei-gc:')).toBe(true)
    for (const id of plan!.conversions) expect(id.startsWith('kei-convert:')).toBe(true)
    expect(keiDeleteRunsInputSchema.safeParse(plan).success).toBe(true)
  })

  it('asks for nothing when nothing is due', () => {
    expect(cleanup({})).toBeNull()
    expect(cleanup({ kei: [row(CONVERSION, 'PENDING'), row('kei-gc:x', 'SUCCESS', { completedAt: NOW - HOUR })] })).toBeNull()
  })
})

describe('files', () => {
  const OLD = NOW - 25 * HOUR
  const file = (name: string, modifiedMs: number, workflowId: string | null, temporary = false): StagedSource => ({
    relative: `${PROJECT}/${name}`,
    modifiedMs,
    workflowId,
    temporary,
  })
  const staged = (files: StagedSource[], parents: WorkflowRow[] = [], children: WorkflowRow[] = []) =>
    planStagedSources({ files, parents: byId(...parents), children: byId(...children), nowMs: NOW, policy: GC_POLICY })

  it('removes an old file whose workflow is absent or terminal and whose kei child is not live', () => {
    const [absent, done] = [uuid('a'), uuid('b')]
    const files = [file(`${absent}.pdf`, OLD, `ingest:${PROJECT}:${absent}`), file(`${done}.pdf`, OLD, `ingest:${PROJECT}:${done}`)]
    expect(
      staged(files, [row(`ingest:${PROJECT}:${done}`, 'SUCCESS')], [row(`kei-convert:ingest:${PROJECT}:${done}`, 'SUCCESS')]),
    ).toEqual(files.map((entry) => entry.relative).sort())
  })

  it("keeps a failed upload's file for Retry while its history lasts, and removes it once that history is gone", () => {
    const [refused, crashed, published, dismissed] = [uuid('a'), uuid('b'), uuid('c'), uuid('d')]
    const id = (attempt: string) => `ingest:${PROJECT}:${attempt}`
    const files = [refused, crashed, published, dismissed].map((attempt) => file(`${attempt}.pdf`, OLD, id(attempt)))
    expect(staged(files, [
      row(id(refused), 'SUCCESS', { output: { ok: false, code: 'source_ingestion_failed', message: 'x' } }),
      row(id(crashed), 'ERROR'),
      row(id(published), 'SUCCESS', { output: { ok: true } }),
    ])).toEqual([`${PROJECT}/${dismissed}.pdf`, `${PROJECT}/${published}.pdf`].sort())
  })

  it('keeps a file whose attempt is live, whose kei child is live, or that is younger than 24 h', () => {
    const [recovered, reading, young] = [uuid('a'), uuid('b'), uuid('c')]
    expect(
      staged(
        [
          file(`${recovered}.pdf`, OLD, `ingest:${PROJECT}:${recovered}`),
          file(`${reading}.pdf`, OLD, `ingest:${PROJECT}:${reading}`),
          file(`${young}.pdf`, NOW - 23 * HOUR, `ingest:${PROJECT}:${young}`),
        ],
        [
          row(`ingest:${PROJECT}:${recovered}`, 'PENDING'),
          row(`ingest:${PROJECT}:${reading}`, 'CANCELLED', { updatedAt: BOOT - 1 }),
        ],
        [row(`kei-convert:ingest:${PROJECT}:${reading}`, 'PENDING')],
      ),
    ).toEqual([])
  })

  it('removes an old temporary; keeps a file whose name maps to no workflow', () => {
    const temporary = file(`${uuid('a')}.pdf.${uuid('b')}.tmp`, OLD, null, true)
    expect(
      staged([temporary, file(`${uuid('c')}.pdf.${uuid('d')}.tmp`, NOW - HOUR, null, true), file('notes.txt', OLD, null)]),
    ).toEqual([temporary.relative])
  })

  it('removes old unreferenced packages and old leftovers only, and passes the cutoff for the recheck', () => {
    const descriptor = (name: string): CanonicalPackageDescriptor => ({ artifactReference: name, artifactSha256: 'b'.repeat(64) })
    expect(
      planPackages({
        packages: [
          { descriptor: descriptor('old'), modifiedMs: OLD },
          { descriptor: descriptor('pinned'), modifiedMs: OLD },
          { descriptor: descriptor('recent'), modifiedMs: NOW - 23 * HOUR },
        ],
        leftovers: [
          { name: 'old.tmp', modifiedMs: OLD },
          { name: 'recent.tmp', modifiedMs: NOW - 23 * HOUR },
        ],
        referenced: new Set(['pinned']),
        nowMs: NOW,
        policy: GC_POLICY,
      }),
    ).toEqual({ packages: [descriptor('old')], leftovers: ['old.tmp'], modifiedBeforeMs: NOW - 24 * HOUR })
  })
})
