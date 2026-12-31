import { testSchemaPersistence } from './test/schemaPersistence'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RecordScope, SchemaDefinition, SchemaNode } from 'extraction/schema'
import type {
  SchemaRevision,
  SchemaRevisionSummary,
} from '../shared/schemaRevision.contract'
import type { SourceCoverage } from '../shared/schemaSuggestionSource.contract'
import { SchemaRevisionConflictError } from './schemaRevisions'
import type { AcknowledgedSchemaRevision, SchemaSaveState } from './schemaSaveCoordinator'
import {
  createSchemaEditorController,
  durableSchemaPersistence,
  templateRunBlocker,
} from './currentSchemaRevision'

const node = (name: string): SchemaNode => ({
  id: `id-${name}`,
  name,
  type: 'string',
})

const definition = (name: string): SchemaDefinition => ({
  recordDescription: `One ${name} record.`,
  schemaNodes: [node(name)],
})

const revision = (
  revisionNumber: number,
  name: string,
): SchemaRevision => ({
  schemaRevisionId: `rev-${revisionNumber}`,
  extractionSchemaId: 'schema-1',
  revisionNumber,
  origin: 'researcher-edit',
  createdAt: '2026-08-01T12:00:00.000Z',
  stabilisedAt: null,
  recordDescription: `One ${name} record.`,
  recordScope: 'document',
  schemaNodes: [node(name)],
})

const summaryOf = (
  revisionNumber: number,
  name: string,
): SchemaRevisionSummary => ({
  schemaRevisionId: `rev-${revisionNumber}`,
  extractionSchemaId: 'schema-1',
  revisionNumber,
  origin: 'researcher-edit' as const,
  createdAt: '2026-08-01T12:00:00.000Z',
  recordScope: 'document',
  stabilisedAt: null,
  summary: name,
})

/** Durable persistence wired to in-memory fakes with an observation harness. */
function setupDurable(options: {
  initial?: AcknowledgedSchemaRevision | null
  debounceMs?: number
  normalizeAcknowledgement?: (definition: SchemaDefinition) => SchemaDefinition
  historical?: SchemaRevision
} = {}) {
  const edits: SchemaDefinition[] = []
  const events: string[] = []
  const messages: string[] = []
  const appends: Array<{ expected: number; definition: SchemaDefinition; recordScope?: RecordScope }> = []
  const initialized: Array<RecordScope | undefined> = []
  // The server's head scope: an append that names none inherits it.
  let headScope = options.initial?.recordScope ?? null
  const historyName = (sent: AcknowledgedSchemaRevision): string =>
    sent.recordDescription.replace(/^One | record\.$/g, '')
  const history: SchemaRevisionSummary[] = options.initial
    ? [summaryOf(options.initial.revisionNumber, historyName(options.initial))]
    : []
  let appendResult: SchemaRevision | SchemaRevisionConflictError | Error | null =
    null
  let hold: PromiseWithResolvers<void> | null = null

  const persistence = durableSchemaPersistence({
    projectContextId: 'project-1',
    initial: options.initial ?? null,
    debounceMs: options.debounceMs,
    append: async (_extractionSchemaId, expectedRevisionNumber, sent, _sourceCoverage, recordScope) => {
      events.push('append')
      appends.push({ expected: expectedRevisionNumber, definition: sent, ...(recordScope ? { recordScope } : {}) })
      if (hold) {
        await hold.promise
        hold = null
      }
      if (appendResult instanceof SchemaRevisionConflictError) throw appendResult
      if (appendResult instanceof Error) throw appendResult
      const next =
        appendResult ??
        {
          ...revision(expectedRevisionNumber + 1, sent.schemaNodes[0]!.name),
          ...(options.normalizeAcknowledgement?.(sent) ?? sent),
          recordScope: recordScope ?? headScope,
        }
      headScope = next.recordScope
      history.unshift(summaryOf(next.revisionNumber, historyName(next)))
      return next
    },
    initialize: async (sent, _signal, _sourceCoverage, recordScope) => {
      events.push('initialize')
      initialized.push(recordScope)
      headScope = recordScope ?? null
      return {
        ...revision(1, sent.schemaNodes[0]!.name),
        ...sent,
        recordScope: headScope,
      }
    },
    listRevisions: async () => [...history],
    getRevision: async () => options.historical ?? revision(1, 'historical'),
  })


  // Instrument the adapter's surface so tests observe what the core does.
  const rawEdit = persistence.edit.bind(persistence)
  persistence.edit = (sent, sourceCoverage, recordScope) => {
    events.push('edit')
    edits.push(sent)
    rawEdit(sent, sourceCoverage, recordScope)
  }
  const rawFlush = persistence.flush.bind(persistence)
  persistence.flush = async () => {
    events.push('flush')
    return rawFlush()
  }

  const controller = createSchemaEditorController(persistence, {
    initialDraft: options.initial
      ? {
          recordDescription: options.initial.recordDescription,
          schemaNodes: options.initial.schemaNodes,
        }
      : null,
    initialRevisionNumber: options.initial?.revisionNumber,
    initialExtractableRevisionId: options.initial?.schemaRevisionId ?? null,
    onCommitMessage: (message) => messages.push(message),
  })
  return {
    controller,
    persistence,
    edits,
    events,
    messages,
    appends,
    initialized,
    saveState: (): SchemaSaveState['status'] | null =>
      controller.snapshot().save?.status ?? null,
    failNextAppendWith: (error: SchemaRevisionConflictError | Error) => {
      appendResult = error
    },
    /** Later appends succeed again. */
    restoreAppends: () => {
      appendResult = null
    },
    /** The next append waits until the returned function is called. */
    holdNextAppend: () => {
      hold = Promise.withResolvers<void>()
      return () => hold?.resolve()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('editor gate', () => {
  it('rejects duplicate sibling names and reports the offender', () => {
    const { controller } = setupDurable({ initial: revision(1, 'site') })

    const result = controller.commit(
      (current) => [...current, { ...node('site'), id: 'id-other' }],
      '✎ Template updated',
    )

    expect(result).toEqual({
      ok: false,
      reason: 'duplicate-name',
      duplicateName: 'site',
    })
    expect(controller.snapshot().draft!.schemaNodes).toHaveLength(1)
  })

  it('an empty commit label is not announced: the caller shows its own notice', () => {
    const setup = setupDurable({ initial: revision(1, 'site') })
    expect(setup.controller.commit((current) => [...current, node('year')], '')).toEqual({ ok: true })
    expect(setup.messages).toHaveLength(0)
    expect(setup.edits).toHaveLength(1)
  })

  it('drops the extractable revision after a valid mutation', () => {
    const setup = setupDurable({ initial: revision(1, 'site') })
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-1')

    const result = setup.controller.commit(
      (current) => [...current, node('year')],
      '✎ Template updated',
    )

    expect(result).toEqual({ ok: true })
    expect(setup.messages).toEqual(['✎ Template updated'])
    // The extractable revision drops because the draft has not been acknowledged.
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBeNull()
    expect(setup.saveState()).toBe('dirty')
  })

  it('debounces commits and restores the extractable revision on acknowledgement', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 1500 })
    const commitYear = () =>
      setup.controller.commit((current) => [...current, node('year')], 'edit')

    commitYear()
    await vi.advanceTimersByTimeAsync(100)
    commitYear()
    await vi.advanceTimersByTimeAsync(1500)

    expect(setup.events.filter((event) => event === 'append')).toHaveLength(1)
    expect(setup.appends[0]).toEqual({
      expected: 1,
      definition: {
        recordDescription: 'One site record.',
        schemaNodes: [node('site'), node('year')],
      },
    })
    expect(setup.saveState()).toBe('saved')
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-2')
    expect(setup.controller.snapshot().history[0]?.revisionNumber).toBe(2)
  })

  it('adopts a normalized acknowledgement and restores its extractable revision', async () => {
    const setup = setupDurable({
      initial: revision(1, 'site'),
      debounceMs: 0,
      normalizeAcknowledgement: (sent) => ({
        ...sent,
        recordDescription: sent.recordDescription.trim(),
      }),
    })

    setup.controller.beginInput('description', 'One site record. ', recordDescription => ({ ...setup.controller.snapshot().draft!, recordDescription })).save()
    await vi.advanceTimersByTimeAsync(0)

    expect(setup.saveState()).toBe('saved')
    expect(setup.controller.snapshot().draft?.recordDescription).toBe(
      'One site record.',
    )
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe(
      'rev-2',
    )
  })

  it('reloads the winning revision after a conflict', async () => {
    const setup = setupDurable({
      initial: revision(3, 'latest'),
      debounceMs: 0,
    })
    setup.failNextAppendWith(
      new SchemaRevisionConflictError(revision(7, 'elsewhere')),
    )

    setup.controller.commit((current) => [...current, node('year')], 'edit')
    await vi.advanceTimersByTimeAsync(0)

    expect(setup.saveState()).toBe('conflict')
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBeNull()

    expect(setup.controller.reloadCurrent()?.schemaRevisionId).toBe('rev-7')
    expect(setup.saveState()).toBe('saved')
    expect(setup.controller.snapshot().draft).toEqual(
      definition('elsewhere'),
    )
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe(
      'rev-7',
    )
  })

  it('replaceDraft adopts trusted definitions without the duplicate gate', () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    setup.controller.replaceDraft(definition('replaced'), 'via JSON')

    expect(setup.controller.snapshot().draft).toEqual({
      ...definition('replaced'),
      schemaNodes: [node('replaced')],
    })
  })

  it('description editing saves through the authoritative input', () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    setup.controller.beginInput('description', 'One site record.', recordDescription => ({ ...setup.controller.snapshot().draft!, recordDescription })).save()

    expect(setup.edits).toHaveLength(1)
    expect(setup.messages).toHaveLength(1)
  })

  it('distinguishes a missing draft from a duplicate-name rejection', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    await setup.controller.reset()

    expect(
      setup.controller.commit((current) => current, 'unreachable edit'),
    ).toEqual({ ok: false, reason: 'no-draft' })
    expect(setup.controller.clearDraft('unreachable clear')).toEqual({
      ok: false,
      reason: 'no-draft',
    })
  })
})

describe('record scope', () => {
  it('saves an Article/Catalog choice as an append that names it, and later edits inherit it', async () => {
    const setup = setupDurable({ initial: revision(1, 'site') })
    expect(setup.controller.snapshot().recordScope).toBe('document')

    setup.controller.setRecordScope('document')
    expect(setup.events).not.toContain('edit')
    setup.controller.setRecordScope('records')
    expect(setup.controller.snapshot()).toMatchObject({ recordScope: 'records', extractableSchemaRevisionId: null })
    expect(setup.messages).toEqual(['✎ Changed to many records per document'])
    await setup.controller.flush()
    expect(setup.appends).toEqual([{ expected: 1, definition: definition('site'), recordScope: 'records' }])
    expect(setup.controller.snapshot()).toMatchObject({ recordScope: 'records', extractableSchemaRevisionId: 'rev-2' })

    setup.controller.beginInput('description', 'One renamed record.', recordDescription => ({ ...setup.controller.snapshot().draft!, recordDescription })).save()
    await setup.controller.flush()
    expect(setup.appends[1]).not.toHaveProperty('recordScope')
    expect(setup.controller.snapshot()).toMatchObject({ recordScope: 'records', extractableSchemaRevisionId: 'rev-3' })
  })

  it('declares a choice made before the first revision when generation initializes it, and none otherwise', async () => {
    const chosen = setupDurable()
    expect(chosen.controller.snapshot().recordScope).toBeNull()
    chosen.controller.setRecordScope('records')
    expect(chosen.controller.snapshot().recordScope).toBe('records')
    await chosen.controller.generate(async () => ({ _description: 'One generated record.', place: 'string' }))
    expect(chosen.initialized).toEqual(['records'])
    expect(chosen.controller.snapshot().recordScope).toBe('records')

    const unchosen = setupDurable()
    await unchosen.controller.generate(async () => ({ _description: 'One generated record.', place: 'string' }))
    expect(unchosen.initialized).toEqual([undefined])
    expect(unchosen.controller.snapshot().recordScope).toBeNull()
  })

  it('saves a scope change without waiting for the edit debounce, carrying the pending edit in the same revision', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 1500 })
    setup.controller.commit((current) => [...current, node('year')], 'edit')
    await vi.advanceTimersByTimeAsync(500)
    expect(setup.appends).toHaveLength(0)

    setup.controller.setRecordScope('records')
    await vi.advanceTimersByTimeAsync(0)

    expect(setup.appends).toEqual([{
      expected: 1,
      definition: { recordDescription: 'One site record.', schemaNodes: [node('site'), node('year')] },
      recordScope: 'records',
    }])
    expect(setup.controller.snapshot()).toMatchObject({
      recordScope: 'records',
      extractableSchemaRevisionId: 'rev-2',
      save: { status: 'saved' },
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(setup.appends).toHaveLength(1)
  })

  it('keeps a failed scope save visible and unextractable until a retry flush saves it', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 1500 })
    setup.failNextAppendWith(new Error('Could not save the Current Template Revision.'))
    setup.controller.setRecordScope('records')
    await vi.advanceTimersByTimeAsync(0)

    expect(setup.controller.snapshot()).toMatchObject({
      recordScope: 'records',
      extractableSchemaRevisionId: null,
      save: { status: 'error', error: new Error('Could not save the Current Template Revision.') },
    })
    // Choosing the same scope again changes nothing; the retry is a flush.
    setup.controller.setRecordScope('records')
    expect(setup.appends).toHaveLength(1)

    setup.restoreAppends()
    await expect(setup.controller.flush()).resolves.toMatchObject({ revisionNumber: 2, recordScope: 'records' })
    expect(setup.appends[1]).toEqual({ expected: 1, definition: definition('site'), recordScope: 'records' })
    expect(setup.controller.snapshot()).toMatchObject({
      recordScope: 'records',
      extractableSchemaRevisionId: 'rev-2',
      save: { status: 'saved' },
    })
  })

  it('restores a historical revision without its scope: the restored content inherits the current one', async () => {
    const setup = setupDurable({ initial: { ...revision(2, 'site'), recordScope: 'records' } })
    await setup.controller.createCurrentRevisionFromHistory('rev-1')
    expect(setup.appends).toHaveLength(1)
    expect(setup.appends[0]).not.toHaveProperty('recordScope')
    expect(setup.controller.snapshot().recordScope).toBe('records')
  })
})

describe('flush-before-extract', () => {
  it('resolves flush only after the pending append acknowledges', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 60_000 })

    setup.controller.commit((current) => [...current, node('year')], 'edit')
    const flushed = setup.controller.flush()
    let settled = false
    void flushed.then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(setup.events).toEqual(['edit', 'flush', 'append'])

    expect(settled).toBe(true)
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-2')
  })

  it('propagates save failures to the flush caller and keeps the editor open', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    setup.failNextAppendWith(new Error('Could not save the Current Template Revision.'))

    setup.controller.commit((current) => [...current, node('year')], 'edit')
    await expect(setup.controller.flush()).rejects.toThrow(
      'Could not save the Current Template Revision.',
    )
    expect(setup.controller.snapshot().draft!.schemaNodes).toHaveLength(2)
  })
})

const EXCERPTED = { complete: false as const, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }

describe('generation lifecycle', () => {
  it('confirms imported IDs through the ordinary expected-head append', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    const imported = definition('imported')
    await setup.controller.confirmDefinition(imported)
    expect(setup.appends).toEqual([{ expected: 4, definition: imported }])
    expect(setup.events).not.toContain('initialize')
    expect(setup.controller.snapshot().draft?.schemaNodes).toEqual(imported.schemaNodes)
  })

  it.each([true, false])('reads the head before retrying an uncertain initialization (same tree: %s)', async (matches) => {
    const imported = definition('imported'), existing = revision(1, matches ? 'imported' : 'concurrent')
    const initialize = vi.fn().mockRejectedValue(new TypeError('Response lost'))
    const reconcileInitialization = vi.fn(async () => existing)
    const persistence = durableSchemaPersistence({ projectContextId: 'project-1', initial: null, initialize, reconcileInitialization,
      append: vi.fn(), listRevisions: async () => [], getRevision: async () => existing })
    const controller = createSchemaEditorController(persistence)
    await expect(controller.confirmDefinition(imported)).rejects.toThrow('Response lost')
    if (matches) {
      await controller.confirmDefinition(imported)
      expect(controller.snapshot().extractableSchemaRevisionId).toBe(existing.schemaRevisionId)
      expect(controller.snapshot().draft?.schemaNodes).toEqual(imported.schemaNodes)
    } else {
      await expect(controller.confirmDefinition(imported)).rejects.toBeInstanceOf(SchemaRevisionConflictError)
      expect(controller.snapshot().draft).toBeNull()
    }
    expect(initialize).toHaveBeenCalledOnce()
    expect(reconcileInitialization).toHaveBeenCalledOnce()
    expect(initialize).toHaveBeenCalledWith(imported, undefined, null, undefined)
    controller.dispose()
  })
  it('initializes a fresh Extraction Template on first generation', async () => {
    const setup = setupDurable()

    const done = setup.controller.generate(async () => ({
      _description: 'One generated record.',
      place: 'string',
    }))
    expect(setup.controller.snapshot().view).toBe('generating')
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBeNull()
    await done

    expect(setup.events).toContain('initialize')
    expect(setup.controller.snapshot().view).toBe('editing')
    expect(setup.controller.snapshot().extractionSchemaId).toBe('schema-1')
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-1')
    expect(setup.controller.snapshot().draft!.recordDescription).toBe(
      'One generated record.',
    )
  })

  it('saves a first generation with the Record Scope chosen before it, or restored with the one it was made for', async () => {
    const chosen = setupDurable()
    chosen.controller.setRecordScope('records')
    await chosen.controller.generate(async () => ({ _description: 'One entry.', place: 'string' }))
    expect(chosen.controller.snapshot().recordScope).toBe('records')

    const restored = setupDurable()
    expect(await restored.controller.restoreGeneration({ _description: 'One entry.', place: 'string' }, null, null, [], 'document')).toBe(true)
    expect(restored.controller.snapshot().recordScope).toBe('document')
  })

  it('joins the existing revision chain on later generations', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })

    await setup.controller.generate(async () => ({
      _description: 'One regenerated record.',
      place: 'string',
    }))

    expect(setup.events).not.toContain('initialize')
    expect(setup.edits).toHaveLength(1)
    expect(setup.controller.snapshot().draft!.recordDescription).toBe(
      'One regenerated record.',
    )
  })

  it('keeps the acknowledged template mounted and extractable until regeneration is saved', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    let resolveRequest!: (value: unknown) => void
    const request = new Promise<unknown>((resolve) => {
      resolveRequest = resolve
    })

    const generation = setup.controller.generate(() => request)

    expect(setup.controller.snapshot()).toMatchObject({
      view: 'editing',
      generating: true,
      extractableSchemaRevisionId: 'rev-4',
    })
    expect(setup.controller.snapshot().draft).toEqual(definition('site'))

    resolveRequest({
      _description: 'One regenerated record.',
      place: 'string',
    })
    await generation

    expect(setup.controller.snapshot()).toMatchObject({
      view: 'editing',
      generating: false,
      extractableSchemaRevisionId: 'rev-5',
    })
    expect(setup.controller.snapshot().draft?.recordDescription).toBe(
      'One regenerated record.',
    )
  })

  it('reports failures without discarding the previous template', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })

    await setup.controller.generate(async () => {
      throw new Error('The model refused.')
    })

    expect(setup.controller.snapshot().view).toBe('editing')
    expect(setup.controller.snapshot().generating).toBe(false)
    expect(setup.controller.snapshot().generationError).toBe('The model refused.')
    expect(setup.controller.snapshot().draft!.recordDescription).toBe(
      'One site record.',
    )
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-4')
  })

  it('cancelGeneration returns to the previous view with the draft intact', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    const never = new Promise<unknown>(() => {})
    void setup.controller.generate(() => never)

    setup.controller.cancelGeneration()

    expect(setup.controller.snapshot().view).toBe('editing')
    expect(setup.controller.snapshot().draft!.recordDescription).toBe(
      'One site record.',
    )
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-4')
  })

  it('ignores a late model response after stopping regeneration', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    let resolveRequest!: (value: unknown) => void
    const request = new Promise<unknown>((resolve) => {
      resolveRequest = resolve
    })
    const generation = setup.controller.generate(() => request)

    setup.controller.cancelGeneration()
    resolveRequest({
      _description: 'One late record.',
      late: 'string',
    })
    await generation

    expect(setup.edits).toHaveLength(0)
    expect(setup.controller.snapshot()).toMatchObject({
      view: 'editing',
      generating: false,
      extractableSchemaRevisionId: 'rev-4',
      draft: definition('site'),
    })
  })

  it('Stop cancels the running generation on the server; unmounting only detaches', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    const cancel = vi.fn(async () => {})
    let first: AbortSignal | undefined
    void setup.controller.generate((signal) => {
      first = signal
      return new Promise<unknown>(() => {})
    }, { cancel })

    setup.controller.cancelGeneration()

    expect(cancel).toHaveBeenCalledOnce()
    expect(first!.aborted).toBe(true)
    expect(setup.controller.snapshot().view).toBe('editing')

    const later = vi.fn(async () => {})
    let second: AbortSignal | undefined
    void setup.controller.generate((signal) => {
      second = signal
      return new Promise<unknown>(() => {})
    }, { cancel: later })

    setup.controller.dispose()

    expect(second!.aborted).toBe(true)
    expect(later).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('a Stop whose server cancel fails says so, and the next generation clears it', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    const cancel = vi.fn(async () => { throw new Error('503') })
    void setup.controller.generate(() => new Promise<unknown>(() => {}), { cancel })

    setup.controller.cancelGeneration()
    await vi.advanceTimersByTimeAsync(0)

    expect(cancel).toHaveBeenCalledOnce()
    expect(setup.controller.snapshot()).toMatchObject({
      view: 'editing', generating: false, generationError: null,
      cancellationError: 'The generation could not be stopped on the server; it may still be running and will show as an earlier request after a reload.',
    })

    void setup.controller.generate(() => new Promise<unknown>(() => {}))
    expect(setup.controller.snapshot().cancellationError).toBeNull()
  })

  it('declares what an excerpted generation did not read until the generated draft is replaced', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    expect(setup.controller.snapshot().sourceCoverage).toBeNull()

    await setup.controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage(EXCERPTED)
      return { _description: 'One regenerated record.', place: 'string' }
    })
    expect(setup.controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    // A failed regeneration leaves the excerpted schema, and its declaration, in place.
    await setup.controller.generate(async () => {
      throw new Error('The model refused.')
    })
    expect(setup.controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    await setup.controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage({ complete: true })
      return { _description: 'One whole-source record.', place: 'string' }
    })
    expect(setup.controller.snapshot().sourceCoverage).toBeNull()

    await setup.controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage(EXCERPTED)
      return { _description: 'One regenerated record.', place: 'string' }
    })
    await setup.controller.reset()
    expect(setup.controller.snapshot().sourceCoverage).toBeNull()
  })

  it('keeps the draft on a regeneration conflict until explicit reload', async () => {
    const setup = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    await setup.controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage(EXCERPTED)
      return { _description: 'One regenerated record.', place: 'string' }
    })
    expect(setup.controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    // A model failure leaves the excerpt-generated draft in place, with its declaration.
    await setup.controller.generate(async () => {
      throw new Error('The model refused.')
    })
    expect(setup.controller.snapshot().draft!.recordDescription).toBe('One regenerated record.')
    expect(setup.controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    // Another tab saved a revision; this tab's next regeneration conflicts, and recovery adopts that revision.
    setup.failNextAppendWith(new SchemaRevisionConflictError(revision(7, 'elsewhere')))
    await setup.controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage(EXCERPTED)
      return { _description: 'One late record.', late: 'string' }
    })
    expect(setup.controller.snapshot().generationError).not.toBeNull()
    expect(setup.controller.snapshot().draft!.recordDescription).toBe('One regenerated record.')
    setup.controller.reloadCurrent()
    expect(setup.controller.snapshot().draft).toEqual(definition('elsewhere'))
    expect(setup.controller.snapshot().sourceCoverage).toBeNull()
  })

  it('restoreGeneration carries the declaration of the generation it saves', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    await setup.controller.restoreGeneration({ _description: 'One restored record.', restored: 'string' }, 'rev-1', EXCERPTED)

    expect(setup.controller.snapshot().sourceCoverage).toEqual(EXCERPTED)
  })

  it.each(['generate', 'restoreGeneration'] as const)('%s keeps researcher notes by exact path and offers a rewrite separately', async (method) => {
    const initial = revision(1, 'entry')
    initial.schemaNodes = [
      { id: 'group', name: 'items', type: 'array', description: ' One item. ', children: [
        { ...node('name'), description: 'Printed name.' },
        { ...node('place'), description: 'Place as printed.', descriptionSource: 'suggested' },
        { ...node('year'), description: 'Printed year.' },
      ] },
    ]
    const setup = setupDurable({ initial, debounceMs: 0 })
    const template = { _description: 'One entry.', items: [{ _description: 'One item.', name: 'string', place: 'string', year: 'integer' }], 'items.name': 'string' }
    const notes = [
      { path: ['items', 'name'], description: ' Printed name. ' },
      { path: ['items', 'place'], description: 'Place as printed.' },
      { path: ['items', 'year'], description: 'Year of publication.' },
      { path: ['items.name'], description: 'Printed name.' },
    ]
    if (method === 'generate') {
      await setup.controller.generate(async (_signal, _coverage, declareNotes) => {
        declareNotes(notes)
        return template
      })
    } else {
      expect(await setup.controller.restoreGeneration(template, 'rev-1', null, notes)).toBe(true)
    }
    const [group, dotted] = setup.appends[0].definition.schemaNodes
    expect([group, ...group.children!, dotted].map(({ description, descriptionSource }) => [description, descriptionSource])).toEqual([
      [' One item. ', undefined],
      ['Printed name.', undefined],
      ['Place as printed.', 'suggested'],
      ['Printed year.', undefined],
      ['Printed name.', 'suggested'],
    ])
    const { noteRewrites } = setup.controller.snapshot()
    expect(noteRewrites).toEqual([{ id: 'id-year', path: ['items', 'year'], original: 'Printed year.', proposed: 'Year of publication.' }])
    setup.controller.resolveNoteRewrite(noteRewrites[0]!, 'accept')
    await setup.controller.flush()
    const saved = setup.controller.snapshot().draft!.schemaNodes[0]!.children![2]!
    expect(saved.description).toBe('Year of publication.')
    expect(saved.descriptionSource).toBeUndefined()
    expect(setup.controller.snapshot().noteRewrites).toEqual([])
    expect(group.children![2]!.description).toBe('Printed year.')
  })

  it.each(['discard', 'accept', 'conflict'] as const)('handles two rewritten notes when the first decision is %s', async decision => {
    const initial = revision(1, 'title')
    initial.schemaNodes = [
      { ...node('title'), description: 'Original' },
      { ...node('year'), description: 'Date rule' },
    ]
    const setup = setupDurable({ initial })
    const { controller } = setup
    const discardRewrites = vi.fn(async () => {})
    await controller.generate(async (_signal, _coverage, declareNotes) => {
      declareNotes([{ path: ['title'], description: 'Rewrite' }, { path: ['year'], description: 'New date' }])
      return { _description: initial.recordDescription, title: 'string', year: 'string' }
    }, { discardRewrites })
    const [title, year] = controller.snapshot().noteRewrites
    expect(title?.proposed).toBe('Rewrite')
    expect(year?.proposed).toBe('New date')
    expect(setup.appends).toHaveLength(0)
    if (decision === 'conflict') setup.failNextAppendWith(new SchemaRevisionConflictError(revision(2, 'other')))
    controller.resolveNoteRewrite(title!, decision === 'discard' ? 'discard' : 'accept')
    expect(discardRewrites).not.toHaveBeenCalled()
    controller.resolveNoteRewrite(year!, 'discard')
    if (decision === 'discard') {
      expect(discardRewrites).toHaveBeenCalledExactlyOnceWith('rev-1')
      expect(setup.appends).toHaveLength(0)
    } else {
      if (decision === 'conflict') await expect(controller.flush()).rejects.toThrow()
      else await controller.flush()
      expect(controller.snapshot().draft!.schemaNodes.map(n => n.description)).toEqual(['Rewrite', 'Date rule'])
      expect(discardRewrites).not.toHaveBeenCalled()
    }
  })

  it('does not remove a generation after a revision change and reports failure on an unchanged base', async () => {
    const initial = revision(1, 'title')
    initial.schemaNodes[0]!.description = 'Original'
    const { controller } = setupDurable({ initial })
    const discard = vi.fn(async () => { throw new Error('offline') })
    const notes = [{ path: ['title'], description: 'Rewrite' }]
    for (const description of [initial.recordDescription, 'Another record.']) {
      const current = controller.snapshot().extractableSchemaRevisionId
      await controller.restoreGeneration({ _description: description, title: 'string' }, current, null, notes, 'document', discard)
      controller.resolveNoteRewrite(controller.snapshot().noteRewrites[0]!, 'discard')
      await vi.advanceTimersByTimeAsync(0)
      if (description === initial.recordDescription) expect(controller.snapshot().cancellationError).toContain('may return')
      expect(discard).toHaveBeenCalledTimes(1)
      expect(controller.snapshot().draft!.schemaNodes[0]!.description).toBe('Original')
    }
  })

  it('recovers only undecided notes in the same tab, without storing any note or field name', async () => {
    const local = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => local.get(key), setItem: (key: string, value: string) => local.set(key, value),
      removeItem: (key: string) => local.delete(key),
    })
    try {
      const initial = revision(1, 'title')
      initial.schemaNodes = [{ ...node('title'), description: 'Original' }, { ...node('year'), description: 'Date rule' }]
      const template = { _description: initial.recordDescription, title: 'string', year: 'string' }
      const notes = [{ path: ['title'], description: 'Rewrite' }, { path: ['year'], description: 'New date' }]
      const discardRewrites = vi.fn(async () => {})
      const workflowId = 'suggestion:one'
      const first = setupDurable({ initial }).controller
      await first.generate(async (_signal, _coverage, declareNotes) => {
        declareNotes(notes)
        return template
      }, { discardRewrites, workflowId })
      first.resolveNoteRewrite(first.snapshot().noteRewrites[0]!, 'discard')
      expect([...local.values()]).toEqual(['[0]'])
      expect(discardRewrites).not.toHaveBeenCalled()
      first.dispose()
      const next = setupDurable({ initial }).controller
      await next.restoreGeneration(template, 'rev-1', null, notes, null, discardRewrites, workflowId)
      expect(next.snapshot().noteRewrites.map(note => note.path)).toEqual([['year']])
      next.resolveNoteRewrite(next.snapshot().noteRewrites[0]!, 'discard')
      await Promise.resolve()
      expect(discardRewrites).toHaveBeenCalledExactlyOnceWith('rev-1')
      expect(local.size).toBe(0)
      expect(next.snapshot().draft!.schemaNodes.map(node => node.description)).toEqual(['Original', 'Date rule'])
      next.dispose()
    } finally { vi.unstubAllGlobals() }
  })

  it('does not replace an omitted note or apply a stale rewrite after manual editing', async () => {
    const initial = revision(1, 'title')
    initial.schemaNodes = [
      { ...node('title'), description: 'Original' },
      { ...node('year'), description: 'Keep my date rule' },
    ]
    const { controller } = setupDurable({ initial, debounceMs: 0 })
    await controller.generate(async (_signal, _coverage, declareNotes) => {
      declareNotes([{ path: ['title'], description: 'Rewrite' }])
      return { _description: 'An entry.', title: 'string', year: 'integer' }
    })
    const [rewrite] = controller.snapshot().noteRewrites
    expect(rewrite?.proposed).toBe('Rewrite')
    controller.commit(nodes => nodes.map(n => n.name === 'title' ? { ...n, description: 'Manual' } : n), '')
    controller.resolveNoteRewrite(rewrite!, 'accept')
    await controller.flush()
    expect(controller.snapshot().noteRewrites).toEqual([])
    expect(controller.snapshot().draft!.schemaNodes.map(n => n.description)).toEqual(['Manual', 'Keep my date rule'])
  })

  it('a generation and a restored generation save their declared field notes as the fields\' notes', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    await setup.controller.generate(async (_signal, _declareCoverage, declareFieldDescriptions) => {
      declareFieldDescriptions([{ path: ['place'], description: 'The find place as printed.' }])
      return { _description: 'One generated record.', place: 'string' }
    })
    expect(setup.controller.snapshot().draft!.schemaNodes[0]).toMatchObject({ name: 'place', description: 'The find place as printed.', descriptionSource: 'suggested' })

    await setup.controller.restoreGeneration({ _description: 'One restored record.', restored: 'string' }, 'rev-2', null,
      [{ path: ['restored'], description: 'The restored value.' }])
    expect(setup.controller.snapshot().draft!.schemaNodes[0]).toMatchObject({ name: 'restored', description: 'The restored value.', descriptionSource: 'suggested' })
  })

  it('preserves existing field node IDs across regenerate and confirmDefinition at matching paths', async () => {
    const initial = revision(1, 'title')
    const existingTitleId = initial.schemaNodes[0]!.id
    const setup = setupDurable({ initial, debounceMs: 0 })

    await setup.controller.generate(async () => ({
      _description: 'One generated record.',
      title: 'string',
      subtitle: 'string',
    }))
    const afterGen = setup.controller.snapshot().draft!.schemaNodes
    expect(afterGen[0]).toMatchObject({ id: existingTitleId, name: 'title' })
    expect(afterGen[1]!.id).not.toBe(existingTitleId)

    await setup.controller.confirmDefinition({
      recordDescription: 'Imported record.',
      schemaNodes: [
        { id: 'brand-new-import-id', name: 'title', type: 'string' },
        { id: 'brand-new-added-id', name: 'author', type: 'string' },
      ],
    })
    const afterImport = setup.controller.snapshot().draft!.schemaNodes
    expect(afterImport[0]).toMatchObject({ id: existingTitleId, name: 'title' })
    expect(afterImport[1]).toMatchObject({ id: 'brand-new-added-id', name: 'author' })
  })

  it('restoreGeneration saves onto a clean base and drops on a conflict without an error', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    await expect(setup.controller.restoreGeneration({ _description: 'One restored record.', restored: 'string' }, 'rev-1')).resolves.toBe(true)

    expect(setup.appends.map((append) => append.expected)).toEqual([1])
    expect(setup.controller.snapshot()).toMatchObject({ view: 'editing', generating: false, generationError: null, extractableSchemaRevisionId: 'rev-2' })
    expect(setup.controller.snapshot().draft!.recordDescription).toBe('One restored record.')

    setup.failNextAppendWith(new SchemaRevisionConflictError(revision(7, 'elsewhere')))
    await expect(setup.controller.restoreGeneration({ _description: 'One late record.', late: 'string' }, 'rev-2')).resolves.toBe(false)

    expect(setup.controller.snapshot().generationError).toBeNull()
    expect(setup.controller.snapshot().draft).toEqual(definition('elsewhere'))
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-7')
    expect(setup.saveState()).toBe('saved')
  })

  it('keeps a note saved during recovery visible for conflict resolution', async () => {
    const initial = revision(1, 'title')
    const setup = setupDurable({ initial, debounceMs: 0 })
    const { controller } = setup
    const release = setup.holdNextAppend()
    const restoring = controller.restoreGeneration({ _description: initial.recordDescription, title: 'string', year: 'string' }, 'rev-1')
    expect(setup.saveState()).toBe('saving')
    const edit = controller.beginInput('field', '', description => ({
      ...definition('title'), schemaNodes: [{ ...node('title'), description }],
    }))
    edit.update('My rule')
    expect(edit.save()).toBe(true)
    const winner = revision(2, 'other')
    setup.failNextAppendWith(new SchemaRevisionConflictError(winner))
    release()

    await expect(restoring).resolves.toBe(false)
    expect(controller.snapshot().draft?.schemaNodes).toEqual([{ ...node('title'), description: 'My rule' }])
    expect(controller.snapshot().save).toMatchObject({ status: 'conflict', currentRevision: winner })
    expect(controller.snapshot().extractableSchemaRevisionId).toBeNull()
    expect(controller.reloadCurrent()).toEqual(winner)
    expect(setup.saveState()).toBe('saved')
  })

  it('restoreGeneration keeps edits made meanwhile when the append fails for another reason than a conflict', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    const release = setup.holdNextAppend()
    const restore = setup.controller.restoreGeneration({ _description: 'One restored record.', restored: 'string' }, 'rev-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(setup.appends).toHaveLength(1)

    setup.controller.commit((current) => [...current, node('year')], 'edit')
    setup.failNextAppendWith(new Error('network'))
    release()

    await expect(restore).resolves.toBe(false)
    expect(setup.controller.snapshot().draft!.schemaNodes.map((n) => n.name)).toEqual(['site', 'year'])
    expect(setup.controller.snapshot().generationError).toBeNull()
    expect(setup.saveState()).not.toBe('saved')
  })

  it('restoreGeneration refuses a dirty draft, a moved base and a running generation', async () => {
    const dirty = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000 })
    dirty.controller.commit((current) => [...current, node('year')], 'edit')
    await expect(dirty.controller.restoreGeneration({ _description: 'One record.', a: 'string' }, 'rev-1')).resolves.toBe(false)
    expect(dirty.appends).toHaveLength(0)

    const moved = setupDurable({ initial: revision(4, 'site'), debounceMs: 0 })
    await expect(moved.controller.restoreGeneration({ _description: 'One record.', a: 'string' }, 'rev-3')).resolves.toBe(false)
    expect(moved.appends).toHaveLength(0)
    expect(moved.controller.snapshot().draft).toEqual(definition('site'))

    const running = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    void running.controller.generate(() => new Promise<unknown>(() => {}))
    await expect(running.controller.restoreGeneration({ _description: 'One record.', a: 'string' }, 'rev-1')).resolves.toBe(false)
    expect(running.appends).toHaveLength(0)
  })

  it('restoreGeneration initializes the first template only while none exists', async () => {
    const setup = setupDurable()

    await expect(setup.controller.restoreGeneration({ _description: 'One first record.', place: 'string' }, null)).resolves.toBe(true)

    expect(setup.events).toContain('initialize')
    expect(setup.controller.snapshot()).toMatchObject({ view: 'editing', extractionSchemaId: 'schema-1', extractableSchemaRevisionId: 'rev-1' })
    expect(setup.controller.snapshot().draft!.recordDescription).toBe('One first record.')
    await expect(setup.controller.restoreGeneration({ _description: 'One second record.', place: 'string' }, null)).resolves.toBe(false)
    expect(setup.events.filter((event) => event === 'initialize')).toHaveLength(1)
  })

  it('a surviving tab keeps saving through its acknowledged head, including edits during generation', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    const held = Promise.withResolvers<unknown>()
    const generation = setup.controller.generate(() => held.promise)

    setup.controller.commit((current) => [...current, node('year')], 'edit')
    await vi.advanceTimersByTimeAsync(0)
    expect(setup.saveState()).toBe('saved')
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBe('rev-2')

    held.resolve({ _description: 'One generated record.', place: 'string' })
    await generation

    expect(setup.appends.map((append) => append.expected)).toEqual([1])
    expect(setup.saveState()).toBe('saved')
    expect(setup.controller.snapshot().generationError).toContain('changed during generation')
    expect(setup.controller.snapshot()).toMatchObject({ generating: false, extractableSchemaRevisionId: 'rev-2' })
  })

  it('operationScope names the durable project and template, including before its first revision', () => {
    const durable = setupDurable({ initial: revision(1, 'site') })
    expect(durable.controller.operationScope()).toEqual({ projectContextId: 'project-1', extractionSchemaId: 'schema-1' })
    const fresh = setupDurable()
    expect(fresh.controller.operationScope()).toEqual({ projectContextId: 'project-1', extractionSchemaId: null })
  })

  it('keeps durable identity when cancelled initialization still acknowledges', async () => {
    let resolveInitialize!: (value: SchemaRevision) => void
    const initialize = vi.fn(
      () =>
        new Promise<SchemaRevision>((resolve) => {
          resolveInitialize = resolve
        }),
    )
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      debounceMs: 0,
      append: async (_schemaId, expected, sent) =>
        revision(expected + 1, sent.schemaNodes[0]!.name),
      initialize,
      listRevisions: async () => [],
      getRevision: async () => revision(1, 'site'),
    })
    const controller = createSchemaEditorController(persistence)
    const generation = controller.generate(async () => ({
      _description: 'One generated record.',
      place: 'string',
    }))
    await Promise.resolve()
    await Promise.resolve()
    expect(initialize).toHaveBeenCalledTimes(1)
    expect(controller.snapshot().committingGeneration).toBe(true)

    // Once initialize commit has begun, cancelGeneration() is a no-op so no orphaned invisible
    // template is left in SQLite while the editor stays empty (Round 9 MEDIUM #3).
    controller.cancelGeneration()
    expect(controller.snapshot().generating).toBe(true)
    expect(controller.snapshot().committingGeneration).toBe(true)
    resolveInitialize(revision(1, 'generated'))
    await generation

    expect(controller.snapshot().view).toBe('editing')
    expect(controller.snapshot().committingGeneration).toBe(false)
    expect(controller.snapshot().extractionSchemaId).toBe('schema-1')
    expect(initialize).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('reset returns to the ungenerated view after flushing', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })

    await setup.controller.reset()

    expect(setup.controller.snapshot().view).toBe('empty')
    expect(setup.controller.snapshot().draft).toBeNull()
    expect(setup.controller.snapshot().extractableSchemaRevisionId).toBeNull()
    // The durable schema stays as the save target for the next generation.
    expect(setup.controller.snapshot().extractionSchemaId).toBe('schema-1')
  })

  it('reset refuses to discard the draft when flushing fails', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 0 })
    setup.failNextAppendWith(new Error('Save failed'))
    setup.controller.commit((current) => [...current, node('year')], 'edit')

    await expect(setup.controller.reset()).rejects.toThrow('Save failed')
    expect(setup.controller.snapshot().view).toBe('editing')
  })
})

describe('create Current Template Revision from history', () => {
  it('previews a historical revision without editing or flushing', async () => {
    const setup = setupDurable({
      initial: revision(2, 'current'),
      debounceMs: 0,
    })

    const preview = await setup.controller.previewHistoricalRevision('rev-1')

    expect(preview.recordDescription).toBe('One historical record.')
    expect(setup.events).toEqual([])
    expect(setup.edits).toEqual([])
    expect(setup.controller.snapshot().draft).toEqual(definition('current'))
    expect(setup.controller.snapshot().historicalPreview).toEqual(preview)

    setup.controller.closeHistoricalPreview()
    expect(setup.controller.snapshot().historicalPreview).toBeNull()
    expect(setup.controller.snapshot().draft).toEqual(definition('current'))
  })

  it('loads, flushes before and after, then adopts the historical tree', async () => {
    const setup = setupDurable({
      initial: revision(2, 'current'),
      debounceMs: 0,
    })

    const created =
      await setup.controller.createCurrentRevisionFromHistory('rev-1')

    expect(created.recordDescription).toBe('One historical record.')
    expect(setup.events).toEqual(['flush', 'edit', 'append', 'flush'])
    expect(setup.messages).toEqual(['Created from Template Revision 1'])
    expect(setup.controller.snapshot().draft!.schemaNodes[0]!.name).toBe(
      'historical',
    )
  })
})

it('creates a revision from history that differs from the current one only in a note\'s provenance', async () => {
  const noted = (revisionNumber: number, source?: 'suggested'): SchemaRevision => ({
    ...revision(revisionNumber, 'historical'),
    schemaNodes: [{ ...node('historical'), description: 'Note.', ...(source && { descriptionSource: source }) }],
  })
  const setup = setupDurable({ initial: noted(2), historical: noted(1, 'suggested'), debounceMs: 0 })

  await setup.controller.createCurrentRevisionFromHistory('rev-1')

  expect(setup.appends.map(({ definition }) => definition.schemaNodes[0])).toEqual([
    { ...node('historical'), description: 'Note.', descriptionSource: 'suggested' },
  ])
})

describe('durable persistence adapter', () => {
  it('stays dormant until the first initialize creates the coordinator', async () => {
    const setup = setupDurable()

    expect(setup.controller.snapshot().save).toBeNull()
    expect(await setup.persistence.listRevisions(20)).toEqual([])

    await setup.controller.generate(async () => ({
      _description: 'One generated record.',
      place: 'string',
    }))
    expect(setup.controller.snapshot().save?.status).toBe('saved')
  })

  it('normalizes externally supplied node ids on adoption and historical use', async () => {
    const setup = setupDurable()

    await setup.controller.generate(async () => ({
      _description: 'One duplicated record.',
      place: 'string',
    }))
    setup.controller.replaceDraft(
      {
        recordDescription: 'One duplicated record.',
        schemaNodes: [
          { id: 'same', name: 'a', type: 'string' },
          { id: 'same', name: 'b', type: 'string' },
        ],
      },
      'json',
    )

    const ids = setup.controller.snapshot().draft!.schemaNodes.map(({ id }) => id)
    expect(new Set(ids)).toHaveLength(2)
  })
})

type StoredRevision = SchemaRevision & { sourceCoverage: SourceCoverage | null }

/**
 * A revision chain kept as the store keeps it: each revision holds its source declaration, an append without one
 * inherits its head's, and null records none. `open()` is a page load: a controller over the head revision, seeded
 * with that revision's declaration as the workspace seeds it from the reopened document.
 */
function revisionChain(first?: string) {
  const chain: StoredRevision[] = first ? [{ ...revision(1, first), sourceCoverage: null }] : []
  const save = (sent: SchemaDefinition, sourceCoverage: SourceCoverage | null): StoredRevision => {
    const saved = { ...revision(chain.length + 1, sent.schemaNodes[0]!.name), ...sent, sourceCoverage }
    chain.push(saved)
    return saved
  }
  const open = () => {
    const head = chain.at(-1) ?? null
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: head,
      debounceMs: 0,
      initialize: async (sent, _signal, sourceCoverage) => save(sent, sourceCoverage ?? null),
      append: async (_schema, expected, sent, sourceCoverage) => {
        const current = chain.at(-1)!
        if (current.revisionNumber !== expected) throw new SchemaRevisionConflictError(current)
        return save(sent, sourceCoverage === undefined ? current.sourceCoverage : sourceCoverage)
      },
      listRevisions: async () => [],
      getRevision: async (_schema, schemaRevisionId) => chain.find((saved) => saved.schemaRevisionId === schemaRevisionId)!,
    })
    return createSchemaEditorController(persistence, {
      initialDraft: head && { recordDescription: head.recordDescription, schemaNodes: head.schemaNodes },
      initialRevisionNumber: head?.revisionNumber,
      initialExtractableRevisionId: head?.schemaRevisionId ?? null,
      initialSourceCoverage: head?.sourceCoverage ?? null,
    })
  }
  return { chain, open }
}

const generated = (name: string, coverage: SourceCoverage) =>
  async (_signal: AbortSignal, declareSourceCoverage: (coverage: SourceCoverage | null) => void) => {
    declareSourceCoverage(coverage)
    return { _description: `One ${name} record.`, [name]: 'string' }
  }

describe('the source declaration across a reopen', () => {
  it('an initial generation saves its declaration, and the reopened template shows it', async () => {
    const server = revisionChain()
    await server.open().generate(generated('site', EXCERPTED))

    expect(server.chain.map((saved) => saved.sourceCoverage)).toEqual([EXCERPTED])
    expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)
  })

  it('a regeneration saves its declaration and the reopened template shows it; a whole-source one clears it', async () => {
    const server = revisionChain('site')
    await server.open().generate(generated('place', EXCERPTED))
    expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)

    await server.open().generate(generated('year', { complete: true }))
    expect(server.chain.map((saved) => saved.sourceCoverage)).toEqual([null, EXCERPTED, { complete: true }])
    expect(server.open().snapshot().sourceCoverage).toBeNull()
  })

  it('a restored generation saves its declaration with the revision it creates', async () => {
    const server = revisionChain('site')
    await server.open().restoreGeneration({ _description: 'One restored record.', restored: 'string' }, 'rev-1', EXCERPTED)

    expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)
  })

  it('edits keep the declaration through a reopen; a revision created from history does not', async () => {
    const server = revisionChain('site')
    const tab = server.open()
    await tab.generate(generated('place', EXCERPTED))
    tab.commit((nodes) => [...nodes, node('year')], '✎ Template updated')
    await tab.flush()
    expect(server.chain).toHaveLength(3)
    expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)

    const reopened = server.open()
    await reopened.createCurrentRevisionFromHistory('rev-1')
    expect(reopened.snapshot().sourceCoverage).toBeNull()
    expect(server.chain.at(-1)!.sourceCoverage).toBeNull()
    expect(server.open().snapshot().sourceCoverage).toBeNull()
  })

  it('a conflict adopting another tab’s revision drops this tab’s notice; the chain keeps that revision’s own declaration', async () => {
    const server = revisionChain('site')
    const tab = server.open()
    await server.open().generate(generated('place', EXCERPTED))

    await tab.generate(generated('late', { complete: true }))
    expect(tab.snapshot().generationError).not.toBeNull()
    expect(tab.snapshot().sourceCoverage).toBeNull()
    tab.reloadCurrent()
    tab.commit((nodes) => [...nodes, node('year')], '✎ Template updated')
    await tab.flush()

    expect(server.chain.map((saved) => saved.sourceCoverage)).toEqual([null, EXCERPTED, EXCERPTED])
    expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)
  })
})

it('drops the prior source notice when recovered generation loses to a different revision', async () => {
  const server = revisionChain()
  await server.open().generate(generated('excerpted', EXCERPTED))
  const tab = server.open()
  await server.open().generate(generated('complete', { complete: true }))

  await expect(tab.restoreGeneration({ _description: 'Late generation.', late: 'string' }, 'rev-1', EXCERPTED)).resolves.toBe(false)

  expect(tab.snapshot().draft?.schemaNodes[0]?.name).toBe('complete')
  expect(tab.snapshot().sourceCoverage).toBeNull()
  expect(server.open().snapshot().sourceCoverage).toBeNull()
})

describe('exclusive authoring and acknowledged use', () => {
  it.each(['field', 'description', 'json'] as const)('retains %s input and blocks writes and use until Save or Cancel', async kind => {
    const { controller, appends } = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000 })
    const handle = controller.beginInput(kind, 'unfinished', value => ({ ...definition('site'), recordDescription: value }))
    expect(() => controller.beginInput('json', '{}', () => definition('other'))).toThrow('Save or Cancel')
    expect(controller.commit(() => [], 'delete').ok).toBe(false)
    expect(() => controller.setRecordScope('records')).toThrow('Save or Cancel')
    await expect(controller.prepareUse()).rejects.toThrow('Save or Cancel')
    expect(appends).toHaveLength(0)
    handle.update('One saved record.')
    expect(handle.save()).toBe(true)
    const used = await controller.prepareUse()
    expect(controller.snapshot().draft?.recordDescription).toBe('One saved record.')
    expect(Object.keys(used).sort()).toEqual(['extractionSchemaId', 'recordScope', 'schemaRevisionId'])
    expect(used.schemaRevisionId).toBe('rev-2')
    expect(Object.isFrozen(used)).toBe(true)
    handle.update('late')
    expect(handle.save()).toBe(false)
    expect(controller.snapshot().input).toBeNull()
  })



  it('a normal acknowledgement keeps input valid, canonicalization preserves it as stale', async () => {
    for (const normalize of [false, true]) {
      const { controller } = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000,
        normalizeAcknowledgement: sent => normalize ? { ...sent, recordDescription: 'Canonical record.' } : sent })
      controller.commit(nodes => [...nodes, node('year')], 'edit')
      const base = controller.snapshot().draft!
      const handle = controller.beginInput('description', 'My text', value => ({ ...base, recordDescription: value }))
      await controller.flush()
      expect(controller.snapshot().input?.stale).toBe(normalize)
      expect(controller.snapshot().input?.value).toBe('My text')
      expect(handle.save()).toBe(!normalize)
      handle.cancel()
    }
  })

  it('reserves use synchronously, refuses concurrent use and releases after failure or disposal', async () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000 })
    setup.controller.commit(nodes => [...nodes, node('year')], 'edit')
    const release = setup.holdNextAppend()
    const use = setup.controller.prepareUse()
    await expect(setup.controller.prepareUse()).rejects.toThrow('being prepared')
    expect(setup.controller.commit(() => [], 'delete').ok).toBe(false)
    setup.controller.dispose()
    release()
    await expect(use).rejects.toThrow('could not be prepared')
    expect(setup.controller.snapshot().useBlockedReason).toBe('This editor is closed.')
  })

  it('proposal ownership cannot be released by an older token and preserves input on arrival', async () => {
    const { controller } = setupDurable({ initial: revision(1, 'site') })
    const handle = controller.beginInput('description', 'unfinished', () => definition('changed'))
    const old = controller.markProposal()
    const current = controller.markProposal()
    old.release()
    expect(current.apply(() => [], 'proposal').ok).toBe(false)
    expect(controller.snapshot().input?.value).toBe('unfinished')
    handle.cancel()
    await expect(controller.prepareUse()).rejects.toThrow('pending proposal')
    expect(controller.commit(() => [], 'manual').ok).toBe(false)
    expect(current.apply(() => [], 'proposal').ok).toBe(true)
    expect(controller.snapshot().useBlockedReason).toBeNull()
  })

  it('keeps invalid input without a commit', () => {
    const { controller, appends } = setupDurable({ initial: revision(1, 'site') })
    const handle = controller.beginInput('json', 'broken', () => { throw new Error('Invalid JSON') })
    expect(handle.save()).toBe(false)
    expect(controller.snapshot().input).toMatchObject({ value: 'broken', error: 'Invalid JSON' })
    expect(appends).toHaveLength(0)
  })
})





it('an acknowledgement that changes evidence policy invalidates the open input', async () => {
  const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000,
    normalizeAcknowledgement: sent => ({ ...sent, schemaNodes: sent.schemaNodes.map(node => ({ ...node, evidencePolicy: 'derived' })) }) })
  setup.controller.commit(nodes => [...nodes, node('year')], 'edit')
  const base = setup.controller.snapshot().draft!
  const handle = setup.controller.beginInput('description', 'my text', value => ({ ...base, recordDescription: value }))
  await setup.controller.flush()
  expect(setup.controller.snapshot().input).toMatchObject({ stale: true, value: 'my text' })
  expect(handle.save()).toBe(false)
})

it('concurrent historical previews keep the latest request even when older responses arrive last', async () => {
  const older = Promise.withResolvers<SchemaRevision>()
  const newer = Promise.withResolvers<SchemaRevision>()
  const controller = createSchemaEditorController(testSchemaPersistence({ getRevision: id => id === 'older' ? older.promise : newer.promise }), { initialDraft: definition('site') })
  const a = controller.previewHistoricalRevision('older')
  const b = controller.previewHistoricalRevision('newer')
  newer.resolve(revision(3, 'newer'))
  await b
  older.resolve(revision(2, 'older'))
  await a
  expect(controller.snapshot().historicalPreview?.schemaRevisionId).toBe('rev-3')
  expect(controller.snapshot().draft).toEqual(definition('site'))
})

it.each(['network', 'conflict'])('prepareUse preserves work and releases its reservation on %s failure', async failure => {
  const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 10_000 })
  setup.controller.commit(nodes => [...nodes, node('year')], 'edit')
  setup.failNextAppendWith(failure === 'conflict' ? new SchemaRevisionConflictError(revision(3, 'elsewhere')) : new Error('network'))
  await expect(setup.controller.prepareUse()).rejects.toThrow()
  expect(setup.controller.snapshot().draft?.schemaNodes.map(node => node.name)).toEqual(['site', 'year'])
  expect(setup.controller.snapshot().useBlockedReason).toBeNull()
  expect(setup.controller.snapshot().extractableSchemaRevisionId).toBeNull()
})

it('replacement invalidates authority even when it keeps the same content, and an old handle cannot touch the next input', () => {
  const setup = setupDurable({ initial: revision(1, 'site') })
  const old = setup.controller.beginInput('description', 'copyable', () => definition('changed'))
  setup.controller.reloadCurrent()
  expect(setup.controller.snapshot().input).toMatchObject({ value: 'copyable', stale: true })
  expect(old.save()).toBe(false)
  old.cancel()
  const next = setup.controller.beginInput('description', 'next', () => definition('next'))
  old.cancel(); old.update('late')
  expect(old.save()).toBe(false)
  expect(setup.controller.snapshot().input?.value).toBe('next')
  next.cancel()
})

it('recovered edits retain source provenance through save and a real revision-chain reopen', async () => {
  const server = revisionChain('site')
  await server.open().generate(generated('place', EXCERPTED))
  const recovered = server.open()
  const base = recovered.snapshot().draft!
  recovered.replaceDraft({ ...base, recordDescription: 'Recovered description.' }, 'Recovered unsaved draft')
  expect(recovered.snapshot().sourceCoverage).toEqual(EXCERPTED)
  await recovered.flush()
  expect(recovered.snapshot().sourceCoverage).toEqual(EXCERPTED)
  expect(server.chain.at(-1)?.sourceCoverage).toEqual(EXCERPTED)
  expect(server.open().snapshot().sourceCoverage).toEqual(EXCERPTED)
  recovered.reloadCurrent()
  expect(recovered.snapshot().sourceCoverage).toEqual(EXCERPTED)
})

it('proposal validity distinguishes temporary History blocking, stale authority and validation failures', async () => {
  const setup = setupDurable({ initial: revision(2, 'site'), debounceMs: 10_000 })
  const release = setup.holdNextAppend()
  const creating = setup.controller.createCurrentRevisionFromHistory('rev-1')
  const marker = setup.controller.markProposal()
  expect(marker.validity()).toMatchObject({ ok: false, reason: 'blocked', message: 'A historical revision is being applied.' })
  expect(marker.apply(() => [], 'proposal')).toMatchObject({ ok: false, reason: 'blocked' })
  await vi.advanceTimersByTimeAsync(0)
  release()
  await creating
  expect(marker.validity()).toMatchObject({ ok: false, reason: 'stale' })
  expect(marker.apply(() => [], 'proposal')).toMatchObject({ ok: false, reason: 'stale' })
  marker.release()
  const valid = setup.controller.markProposal()
  expect(valid.validity()).toEqual({ ok: true })
  expect(valid.apply(nodes => [...nodes, { ...nodes[0]!, id: 'duplicate' }], 'proposal')).toMatchObject({ ok: false, reason: 'duplicate-name' })
  expect(valid.validity()).toEqual({ ok: true })
  expect(valid.apply(() => [{ id: 'g', name: 'group', type: 'object', children: [{ ...node('nested'), valueSource: 'source-filename' }] }], 'proposal')).toMatchObject({ ok: false, reason: 'validation', message: 'valueSource is allowed only on top-level fields.' })
  expect(valid.validity()).toEqual({ ok: true })
  valid.release()
})

describe('Issue #491 sync, pre-init conflict, and templateRunBlocker', () => {
  it('surfaces recoverable conflict state on direct or reconciled first-schema conflict while keeping draft null', async () => {
    const rival = revision(1, 'rival')
    const directPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      initialize: async () => {
        throw new SchemaRevisionConflictError(rival)
      },
      append: async () => rival,
      listRevisions: async () => [],
      getRevision: async () => rival,
    })
    const directController = createSchemaEditorController(directPersistence)
    directController.setRecordScope('records')
    await expect(
      directController.confirmDefinition(definition('mine')),
    ).rejects.toBeInstanceOf(SchemaRevisionConflictError)

    expect(directController.snapshot().draft).toBeNull()
    expect(directController.snapshot().save).toMatchObject({
      status: 'conflict',
      acknowledged: rival,
      draft: definition('mine'),
      recordScope: 'records',
      currentRevision: rival,
    })
    expect(templateRunBlocker(directController.snapshot())).toEqual({
      kind: 'conflict',
      message: 'The template changed elsewhere. Reload it first.',
    })

    expect(directController.reloadCurrent()).toEqual(rival)
    expect(directController.snapshot().draft).toEqual(definition('rival'))
    expect(directController.snapshot().save?.status).toBe('saved')
    expect(directController.snapshot().extractableSchemaRevisionId).toBe(
      rival.schemaRevisionId,
    )
    directController.dispose()

    // Uncertain init followed by reconcileInitialization conflict also sets pendingConflict.
    const uncertainPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      initialize: vi.fn().mockRejectedValueOnce(new TypeError('network lost')),
      reconcileInitialization: vi.fn().mockResolvedValueOnce(rival),
      append: async () => rival,
      listRevisions: async () => [],
      getRevision: async () => rival,
    })
    const uncertainController = createSchemaEditorController(uncertainPersistence)
    await expect(
      uncertainController.confirmDefinition(definition('mine')),
    ).rejects.toThrow('network lost')
    await expect(
      uncertainController.confirmDefinition(definition('mine')),
    ).rejects.toBeInstanceOf(SchemaRevisionConflictError)
    expect(uncertainController.snapshot().draft).toBeNull()
    expect(uncertainController.snapshot().save?.status).toBe('conflict')
    expect(uncertainController.reloadCurrent()).toEqual(rival)
    expect(uncertainController.snapshot().draft).toEqual(definition('rival'))
    uncertainController.dispose()

    // reloadFromServer recovers from pre-init conflict when server has rival, and resets cleanly if server returns null.
    const fetchCurrent = vi
      .fn<() => Promise<{ revision: SchemaRevision; name: string } | null>>()
      .mockResolvedValueOnce({ revision: rival, name: 'Rival Template' })
      .mockResolvedValueOnce(null)
    const serverConflictPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      initialize: async () => {
        throw new SchemaRevisionConflictError(rival)
      },
      append: async () => rival,
      listRevisions: async () => [],
      getRevision: async () => rival,
      fetchCurrent,
    })
    const serverCtrl = createSchemaEditorController(serverConflictPersistence)
    await expect(
      serverCtrl.confirmDefinition(definition('mine')),
    ).rejects.toBeInstanceOf(SchemaRevisionConflictError)
    expect(serverCtrl.snapshot().save?.status).toBe('conflict')

    await expect(serverCtrl.reloadFromServer()).resolves.toEqual(rival)
    expect(serverCtrl.snapshot().draft).toEqual(definition('rival'))
    expect(serverCtrl.snapshot().schemaName).toBe('Rival Template')
    expect(serverCtrl.snapshot().save?.status).toBe('saved')
    serverCtrl.dispose()

    const deletedConflictCtrl = createSchemaEditorController(
      durableSchemaPersistence({
        projectContextId: 'project-1',
        initial: null,
        initialize: async () => {
          throw new SchemaRevisionConflictError(rival)
        },
        append: async () => rival,
        listRevisions: async () => [],
        getRevision: async () => rival,
        fetchCurrent: async () => null,
      }),
    )
    await expect(
      deletedConflictCtrl.confirmDefinition(definition('mine')),
    ).rejects.toBeInstanceOf(SchemaRevisionConflictError)
    await expect(deletedConflictCtrl.reloadFromServer()).resolves.toBeNull()
    expect(deletedConflictCtrl.snapshot().save).toBeNull()
    expect(deletedConflictCtrl.snapshot().draft).toBeNull()
    deletedConflictCtrl.dispose()
  })

  it('reconcileServerState adopts pre-init heads, guards regressions/proposals, and handles null resets', () => {
    const freshPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      initialize: async () => revision(1, 'init'),
      append: async () => revision(2, 'append'),
      listRevisions: async () => [],
      getRevision: async () => revision(1, 'init'),
    })
    const controller = createSchemaEditorController(freshPersistence)

    // Null -> null when nothing exists is a noop.
    expect(controller.reconcileServerState(null)).toBe('noop')

    // Pre-init scope clears once server head is adopted cleanly.
    controller.setRecordScope('records')
    const serverRev2: SchemaRevision = {
      ...revision(2, 'server'),
      recordScope: 'document',
      stabilisedAt: '2026-08-02T12:00:00.000Z',
    }
    expect(
      controller.reconcileServerState({ ...serverRev2, name: 'Remote Template' }),
    ).toBe('adopted')
    expect(controller.snapshot()).toMatchObject({
      draft: definition('server'),
      recordScope: 'document',
      schemaName: 'Remote Template',
      extractableSchemaRevisionId: serverRev2.schemaRevisionId,
    })

    // Backwards regression and omitted stabilisedAt are noops.
    expect(controller.reconcileServerState(revision(1, 'older'))).toBe('noop')
    expect(
      controller.reconcileServerState({
        schemaRevisionId: serverRev2.schemaRevisionId,
        extractionSchemaId: serverRev2.extractionSchemaId,
        revisionNumber: serverRev2.revisionNumber,
        recordDescription: serverRev2.recordDescription,
        recordScope: serverRev2.recordScope,
        schemaNodes: serverRev2.schemaNodes,
      }),
    ).toBe('noop')
    expect(controller.snapshot().save?.acknowledged.stabilisedAt).toBe(
      '2026-08-02T12:00:00.000Z',
    )

    // Active proposal blocks adoption and surfaces conflict without clobbering proposal/draft.
    const proposal = controller.markProposal()
    expect(controller.reconcileServerState(revision(3, 'ahead'))).toBe('conflict')
    expect(controller.snapshot().save?.status).toBe('conflict')
    expect(controller.snapshot().draft).toEqual(definition('server'))
    proposal.release()
    controller.reloadCurrent()
    expect(controller.snapshot().draft).toEqual(definition('ahead'))

    // Clean external deletion resets controller; dirty deletion marks error.
    expect(controller.reconcileServerState(null)).toBe('reset')
    expect(controller.snapshot()).toMatchObject({
      draft: null,
      schemaName: null,
      extractionSchemaId: null,
      extractableSchemaRevisionId: null,
    })
    controller.dispose()
  })

  it('sync() coalesces a trailing re-fetch and waits for in-flight saves; reloadFromServer handles null and errors', async () => {
    const rev1 = revision(1, 'site')
    const rev2 = revision(2, 'saved')
    const rev2Approved: SchemaRevision = {
      ...rev2,
      stabilisedAt: '2026-08-03T12:00:00.000Z',
    }
    const saveGate = Promise.withResolvers<SchemaRevision>()
    const firstFetch = Promise.withResolvers<{ revision: SchemaRevision; name: string } | null>()
    let fetchCalls = 0
    const fetchCurrent = vi.fn(() => {
      fetchCalls += 1
      if (fetchCalls === 1) return firstFetch.promise
      return Promise.resolve({ revision: rev2Approved, name: 'Approved Template' })
    })

    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async () => saveGate.promise,
      listRevisions: async () => [],
      getRevision: async () => rev1,
      fetchCurrent,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('site'),
      initialRevisionNumber: 1,
    })

    // Start an in-flight save, then call sync() twice while fetchCurrent is pending.
    controller.commit((nodes) => [...nodes, node('year')], 'edit')
    const firstSync = controller.sync()
    await Promise.resolve()
    expect(fetchCurrent).not.toHaveBeenCalled()

    saveGate.resolve(rev2)
    await vi.waitFor(() => expect(fetchCurrent).toHaveBeenCalledTimes(1))

    // A second sync arrives mid-fetch -> queues 1 trailing re-sync.
    const secondSync = controller.sync()
    expect(secondSync).toBe(firstSync)

    firstFetch.resolve({ revision: rev2, name: 'Site Template' })
    await expect(firstSync).resolves.toBe('adopted')
    expect(fetchCurrent).toHaveBeenCalledTimes(2)
    expect(controller.snapshot().save?.acknowledged.stabilisedAt).toBe(
      '2026-08-03T12:00:00.000Z',
    )
    expect(controller.snapshot().schemaName).toBe('Approved Template')

    // reloadFromServer clears open input/conflict and adopts server head; handles null cleanly.
    controller.beginInput('description', 'unfinished', () => definition('x'))
    fetchCurrent.mockResolvedValueOnce({ revision: revision(3, 'fresh'), name: 'Fresh' })
    await expect(controller.reloadFromServer()).resolves.toMatchObject({
      revisionNumber: 3,
    })
    expect(controller.snapshot().input).toBeNull()
    expect(controller.snapshot().draft).toEqual(definition('fresh'))
    expect(controller.snapshot().schemaName).toBe('Fresh')

    fetchCurrent.mockResolvedValueOnce(null)
    await expect(controller.reloadFromServer()).resolves.toBeNull()
    expect(controller.snapshot().draft).toBeNull()
    controller.dispose()
  })

  it('templateRunBlocker blocks conflict/error/missing/preview/input but never dirty or saving', async () => {
    const held = Promise.withResolvers<SchemaRevision>()
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 1500 })

    expect(templateRunBlocker(setup.controller.snapshot())).toBeNull()

    // Dirty and saving are never blocked.
    setup.controller.commit((nodes) => [...nodes, node('year')], 'edit')
    expect(setup.saveState()).toBe('dirty')
    expect(templateRunBlocker(setup.controller.snapshot())).toBeNull()

    const persistenceSaving = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: revision(1, 'site'),
      debounceMs: 0,
      initialize: async () => revision(1, 'site'),
      append: () => held.promise,
      listRevisions: async () => [],
      getRevision: async () => revision(1, 'site'),
    })
    const savingCtrl = createSchemaEditorController(persistenceSaving, {
      initialDraft: definition('site'),
    })
    savingCtrl.commit((nodes) => [...nodes, node('year')], 'edit')
    expect(savingCtrl.snapshot().save?.status).toBe('saving')
    expect(templateRunBlocker(savingCtrl.snapshot())).toBeNull()
    held.resolve(revision(2, 'year'))
    await persistenceSaving.waitForInFlight?.()
    savingCtrl.dispose()

    // Open input & historical preview & conflict & error are blocked.
    const handle = setup.controller.beginInput('description', 'x', () => definition('x'))
    expect(templateRunBlocker(setup.controller.snapshot())).toEqual({
      kind: 'open-input',
      message: 'Save or Cancel the open edit first.',
    })
    handle.cancel()

    setup.failNextAppendWith(new SchemaRevisionConflictError(revision(5, 'rival')))
    await expect(setup.controller.flush()).rejects.toBeInstanceOf(SchemaRevisionConflictError)
    expect(templateRunBlocker(setup.controller.snapshot())).toEqual({
      kind: 'conflict',
      message: 'The template changed elsewhere. Reload it first.',
    })

    setup.controller.reloadCurrent()
    setup.failNextAppendWith(new Error('Save broke'))
    setup.controller.commit((nodes) => [...nodes, node('year')], 'edit')
    await expect(setup.controller.flush()).rejects.toThrow('Save broke')
    expect(templateRunBlocker(setup.controller.snapshot())).toEqual({
      kind: 'save-error',
      message: 'Save broke',
    })
  })

  it('ignores cross-schema reconcileServerState unless allowSchemaSwitch is clean, and updates extractionSchemaId consistently on switch', () => {
    const setup = setupDurable({ initial: revision(1, 'site'), debounceMs: 1500 })
    const otherSchemaRev: SchemaRevision = {
      ...revision(1, 'other'),
      extractionSchemaId: 'schema-2',
      schemaRevisionId: 'other-rev-1',
    }

    // Without allowSchemaSwitch, a foreign schema never overwrites or conflicts with the open schema.
    expect(setup.controller.reconcileServerState(otherSchemaRev)).toBe('noop')
    expect(setup.controller.snapshot()).toMatchObject({
      extractionSchemaId: 'schema-1',
      extractableSchemaRevisionId: 'rev-1',
      save: { status: 'saved' },
    })

    // With allowSchemaSwitch on a dirty editor, foreign schema is still ignored.
    setup.controller.commit((nodes) => [...nodes, node('year')], 'edit')
    expect(
      setup.controller.reconcileServerState(otherSchemaRev, { allowSchemaSwitch: true }),
    ).toBe('noop')
    expect(setup.controller.snapshot().extractionSchemaId).toBe('schema-1')
    expect(setup.saveState()).toBe('dirty')

    // When clean with allowSchemaSwitch, both controller and persistence extractionSchemaId switch together.
    setup.controller.reloadCurrent()
    expect(
      setup.controller.reconcileServerState(
        { ...otherSchemaRev, name: 'Second Template' },
        { allowSchemaSwitch: true },
      ),
    ).toBe('adopted')
    expect(setup.persistence.extractionSchemaId()).toBe('schema-2')
    expect(setup.controller.snapshot()).toMatchObject({
      extractionSchemaId: 'schema-2',
      extractableSchemaRevisionId: 'other-rev-1',
      schemaName: 'Second Template',
      draft: definition('other'),
    })
  })

  it('invokes onServerHeadApplied only when reloadFromServer or sync applies or resets a server head', async () => {
    const rev1 = revision(1, 'site')
    const rev2 = revision(2, 'updated')
    let serverHead: { revision: SchemaRevision; name?: string | null } | null = {
      revision: rev1,
      name: 'Sites',
    }
    const onServerHeadApplied = vi.fn()
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 1500,
      initialize: async () => rev1,
      append: async () => rev2,
      listRevisions: async () => [],
      getRevision: async () => rev1,
      fetchCurrent: async () => serverHead,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('site'),
      initialRevisionNumber: 1,
      initialSchemaName: 'Sites',
      onServerHeadApplied,
    })

    // Unchanged head -> sync() is 'noop', no broadcast.
    expect(await controller.sync()).toBe('noop')
    expect(onServerHeadApplied).not.toHaveBeenCalled()

    // New head while clean -> sync() adopts and broadcasts.
    serverHead = { revision: rev2, name: 'Sites v2' }
    expect(await controller.sync()).toBe('adopted')
    expect(onServerHeadApplied).toHaveBeenLastCalledWith(
      { revision: rev2, name: 'Sites v2' },
      'schema-1',
    )

    // Dirty edit + newer head -> sync() surfaces conflict without broadcasting.
    const rev3 = revision(3, 'conflict')
    onServerHeadApplied.mockClear()
    controller.commit((nodes) => [...nodes, node('year')], 'edit')
    serverHead = { revision: rev3, name: 'Sites v3' }
    expect(await controller.sync()).toBe('conflict')
    expect(onServerHeadApplied).not.toHaveBeenCalled()

    // reloadFromServer() adopts rev3 and broadcasts.
    await controller.reloadFromServer()
    expect(onServerHeadApplied).toHaveBeenLastCalledWith(
      { revision: rev3, name: 'Sites v3' },
      'schema-1',
    )

    // Deleted schema on server -> sync() resets and broadcasts null with previous schemaId.
    onServerHeadApplied.mockClear()
    serverHead = null
    expect(await controller.sync()).toBe('reset')
    expect(onServerHeadApplied).toHaveBeenLastCalledWith(null, 'schema-1')

    // Subsequent reloadFromServer() when already null does not re-broadcast delete.
    onServerHeadApplied.mockClear()
    await controller.reloadFromServer()
    expect(onServerHeadApplied).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('after reset() (Clear template), changing recordScope holds pending scope without persisting cleared fields and carries it into a later generation (MEDIUM #6)', async () => {
    const rev1: SchemaRevision = { ...revision(1, 'old_field'), recordScope: 'document' }
    const appended: Array<{ definition: SchemaDefinition; recordScope: string | null | undefined }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async (_schema, expected, def, _coverage, recordScope) => {
        appended.push({ definition: def, recordScope })
        return {
          ...revision(expected + 1, 'new_field'),
          ...def,
          recordScope: recordScope ?? null,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('old_field'),
      initialRevisionNumber: 1,
    })

    // 1. Clear template -> view becomes 'empty', draft becomes null.
    await controller.reset()
    expect(controller.snapshot().view).toBe('empty')
    expect(controller.snapshot().draft).toBeNull()
    expect(controller.snapshot().recordScope).toBe('document')

    // 2. Switch to Catalog while cleared -> MUST NOT persist the old cleared fields!
    controller.setRecordScope('records')
    await Promise.resolve()
    expect(controller.snapshot().recordScope).toBe('records')
    expect(appended).toHaveLength(0)

    // 3. When a new template is generated afterwards, it saves the NEW fields together with the newly chosen 'records' scope.
    await controller.generate(async () => ({ _description: 'Catalog entries', entry_title: 'string' }))
    expect(appended).toHaveLength(1)
    expect(appended[0]!.recordScope).toBe('records')
    expect(appended[0]!.definition.schemaNodes.map((n) => n.name)).toEqual(['entry_title'])
    expect(controller.snapshot().recordScope).toBe('records')
    controller.dispose()
  })

  it('regeneration preserves a later durable recordScope change instead of restoring stale pre-init pendingRecordScope (Round 5 HIGH #1)', async () => {
    let nextRev = 1
    const appended: Array<{ definition: SchemaDefinition; recordScope: string | null | undefined }> = []
    let currentScope: 'document' | 'records' | null = null
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      debounceMs: 0,
      initialize: async (def, _signal, _coverage, recordScope) => {
        currentScope = recordScope ?? null
        return {
          ...revision(nextRev++, 'initial_field'),
          ...def,
          recordScope: currentScope,
        }
      },
      append: async (_schema, _expected, def, _coverage, recordScope) => {
        appended.push({ definition: def, recordScope })
        if (recordScope !== undefined) currentScope = recordScope
        return {
          ...revision(nextRev++, 'updated_field'),
          ...def,
          recordScope: currentScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => revision(1, 'initial_field'),
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: null,
    })

    // 1. Choose Article ('document') before first generation.
    controller.setRecordScope('document')
    expect(controller.snapshot().recordScope).toBe('document')

    // 2. Generate the first template -> saved with 'document', pendingRecordScope cleared.
    await controller.generate(async () => ({ _description: 'Article', title: 'string' }))
    expect(controller.snapshot().recordScope).toBe('document')

    // 3. Switch to Catalog ('records') and flush save.
    controller.setRecordScope('records')
    await controller.flush()
    expect(controller.snapshot().recordScope).toBe('records')
    expect(appended.at(-1)?.recordScope).toBe('records')

    // 4. Regenerate the existing template -> MUST keep 'records' (never override with stale 'document').
    await controller.generate(async () => ({ _description: 'Catalog entries', entry_name: 'string' }))
    expect(appended.at(-1)?.recordScope).toBeUndefined()
    expect(controller.snapshot().recordScope).toBe('records')
    expect(controller.snapshot().draft?.schemaNodes.map((n) => n.name)).toEqual(['entry_name'])
    controller.dispose()
  })

  it('applying a pending proposal queues persistence.edit on schema A before subscribers observe idle state so deferred switches cannot overwrite schema B (Round 6 HIGH #1)', async () => {
    const revA: SchemaRevision = {
      ...revision(1, 'alpha'),
      extractionSchemaId: 'schema-A',
      schemaRevisionId: 'rev-A1',
      recordDescription: 'Schema A description',
    }
    const revB: SchemaRevision = {
      ...revision(1, 'beta'),
      extractionSchemaId: 'schema-B',
      schemaRevisionId: 'rev-B1',
      recordDescription: 'Schema B description',
    }
    const appendTargets: Array<{ schemaId: string; fieldNames: string[] }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: revA,
      debounceMs: 60_000,
      initialize: async () => revA,
      append: async (schemaId, expected, def) => {
        appendTargets.push({ schemaId, fieldNames: def.schemaNodes.map((n) => n.name) })
        return {
          ...revA,
          ...def,
          extractionSchemaId: schemaId,
          schemaRevisionId: `${schemaId}-rev-${expected + 1}`,
          revisionNumber: expected + 1,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => revA,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: revA.recordDescription, schemaNodes: revA.schemaNodes },
      initialRevisionNumber: 1,
    })

    // Hold a pending proposal on A, then try to reconcile a switch to B (must be refused).
    const proposal = controller.markProposal()
    expect(controller.reconcileServerState(revB, { allowSchemaSwitch: true })).toBe('noop')
    expect(controller.snapshot().extractionSchemaId).toBe('schema-A')

    // Simulate a subscriber that aggressively attempts to adopt B whenever controller looks saved/idle.
    const unsubscribe = controller.subscribe(() => {
      const snap = controller.snapshot()
      if (snap.save?.status === 'saved' && snap.editingBlockedReason === null && snap.extractionSchemaId !== revB.extractionSchemaId) {
        controller.reconcileServerState(revB, { allowSchemaSwitch: true })
      }
    })

    // Apply the proposal on A -> persistence.edit MUST mark A dirty BEFORE any subscriber runs,
    // so B is NOT adopted mid-apply and flush appends A's definition strictly to schema-A.
    const applied = proposal.apply((nodes) => [...nodes, node('added_on_a')], 'Apply proposal')
    expect(applied.ok).toBe(true)
    expect(controller.snapshot().extractionSchemaId).toBe('schema-A')
    expect(controller.snapshot().save?.status).toBe('dirty')

    await controller.flush()
    expect(appendTargets).toEqual([{ schemaId: 'schema-A', fieldNames: ['alpha', 'added_on_a'] }])
    unsubscribe()
    controller.dispose()
  })

  it('rolls back a failed replacement save (Excel import or Regenerate) in the save coordinator so a later flush cannot commit it (Round 7 MEDIUM #8)', async () => {
    let failNext = true
    const appends: SchemaDefinition[] = []
    const rev1 = revision(1, 'original')
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async (_schema, expected, def) => {
        if (failNext) {
          failNext = false
          throw new Error('keyring_unavailable')
        }
        appends.push(def)
        return { ...revision(expected + 1, 'saved'), ...def }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('original'),
      initialRevisionNumber: 1,
    })

    // 1. Failed Excel import replacement -> rejects, visible draft stays 'original', coordinator resets to 'saved'.
    await expect(controller.confirmDefinition(definition('canceled_import'))).rejects.toThrow('keyring_unavailable')
    expect(controller.snapshot().draft).toEqual(definition('original'))
    expect(controller.snapshot().save?.status).toBe('saved')

    // Subsequent blur/navigation/quit flush after keychain recovers MUST be a no-op (never commits canceled_import).
    await controller.flush()
    expect(appends).toHaveLength(0)
    expect(controller.snapshot().draft).toEqual(definition('original'))

    // 2. Failed regeneration append -> generationError set, visible draft stays 'original', later flush is a no-op.
    failNext = true
    await controller.generate(async () => ({ _description: 'Failed regen', failed_field: 'string' }))
    expect(controller.snapshot().generationError).toMatch(/keyring_unavailable/)
    expect(controller.snapshot().draft).toEqual(definition('original'))
    expect(controller.snapshot().save?.status).toBe('saved')
    await controller.flush()
    expect(appends).toHaveLength(0)
    controller.dispose()
  })

  it('preserves prior sourceCoverage (omitted, never explicit null) when rolling back a failed Excel import over an unsaved edit (Round 8 MEDIUM #8)', async () => {
    let failCount = 2
    const appendedCoverages: Array<{ fieldNames: string[]; sourceCoverage: unknown }> = []
    const rev1 = { ...revision(1, 'generated_field'), sourceCoverage: EXCERPTED }
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 10_000,
      initialize: async () => rev1,
      append: async (_schema, expected, def, coverage) => {
        if (failCount > 0) {
          failCount -= 1
          throw new Error('transient_save_error')
        }
        appendedCoverages.push({
          fieldNames: def.schemaNodes.map(n => n.name),
          sourceCoverage: coverage,
        })
        return { ...revision(expected + 1, 'saved'), ...def }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('generated_field'),
      initialRevisionNumber: 1,
      initialSourceCoverage: EXCERPTED,
    })

    // 1. Ordinary edit to a generated template fails to autosave (leaving prevSave in error status).
    expect(controller.commit(nodes => [...nodes, node('user_note')], 'Add field').ok).toBe(true)
    await expect(controller.flush()).rejects.toThrow('transient_save_error')
    expect(controller.snapshot().save?.status).toBe('error')

    // 2. Excel import fails without conflict -> MUST roll back coordinator to the user's unsaved edit
    //    WITHOUT injecting an explicit `null` sourceCoverage that would wipe EXCERPTED on retry!
    await expect(controller.confirmDefinition(definition('imported_field'))).rejects.toThrow('transient_save_error')
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['generated_field', 'user_note'])
    expect(controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    // 3. Retrying the original edit commits with `sourceCoverage === undefined` (preserving EXCERPTED on server).
    await controller.flush()
    expect(appendedCoverages).toEqual([
      { fieldNames: ['generated_field', 'user_note'], sourceCoverage: undefined },
    ])
    expect(controller.snapshot().sourceCoverage).toEqual(EXCERPTED)
    controller.dispose()
  })

  it('aborts cleanly before persistence during model generation and disables Stop once commit starts so approved A1 is never invalidated and no orphaned template is created (Round 9 MEDIUM #3 & #4)', async () => {
    // 1. First-time generation: Stop during model generation aborts BEFORE initialize() ever runs.
    const modelGate = Promise.withResolvers<{ _description: string; place: string }>()
    const initializeSpy = vi.fn(async () => revision(1, 'orphaned'))
    const freshController = createSchemaEditorController(durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: null,
      debounceMs: 0,
      initialize: initializeSpy,
      append: async () => revision(2, 'x'),
      listRevisions: async () => [],
      getRevision: async () => revision(1, 'x'),
    }))
    const freshGen = freshController.generate(async () => modelGate.promise)
    expect(freshController.snapshot().generating).toBe(true)
    expect(freshController.snapshot().committingGeneration).toBe(false)
    freshController.cancelGeneration()
    expect(freshController.snapshot().generating).toBe(false)
    modelGate.resolve({ _description: 'Late model output', place: 'string' })
    await freshGen
    expect(initializeSpy).not.toHaveBeenCalled()
    expect(freshController.snapshot().extractionSchemaId).toBeNull()
    expect(freshController.snapshot().view).toBe('empty')
    freshController.dispose()

    // 2. Regeneration of approved A1:
    //    (a) Stop during model generation prevents append from ever running and keeps approved A1 untouched.
    //    (b) Once commit starts (`committingGeneration === true`), Stop is a no-op so no spurious unapproved A3
    //        re-append invalidates the chain.
    const approvedA1 = { ...revision(1, 'keep_me'), stabilisedAt: '2026-12-01T00:00:00.000Z' }
    const regenModelGate = Promise.withResolvers<{ _description: string; field_b: string }>()
    const firstAppendGate = Promise.withResolvers<void>()
    const appended: Array<{ expected: number; fieldNames: string[] }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: approvedA1,
      debounceMs: 0,
      initialize: async () => approvedA1,
      append: async (_schema, expected, def) => {
        await firstAppendGate.promise
        appended.push({ expected, fieldNames: def.schemaNodes.map(n => n.name) })
        return { ...revision(expected + 1, 'saved'), ...def }
      },
      listRevisions: async () => [],
      getRevision: async () => approvedA1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: definition('keep_me'),
      initialRevisionNumber: 1,
      initialSourceCoverage: EXCERPTED,
    })

    // (a) Cancel while model is still running -> zero appends, approved A1 completely intact.
    const canceledRegen = controller.generate(async () => regenModelGate.promise)
    expect(controller.snapshot().committingGeneration).toBe(false)
    controller.cancelGeneration()
    regenModelGate.resolve({ _description: 'Canceled', field_b: 'string' })
    await canceledRegen
    expect(appended).toEqual([])
    expect(controller.snapshot().save?.acknowledged.stabilisedAt).toBe('2026-12-01T00:00:00.000Z')
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['keep_me'])

    // (b) Model finishes and enters commit -> committingGeneration flips true, cancelGeneration is a no-op,
    //     so exactly ONE revision (B2) commits without creating a spurious unapproved A3!
    const committingRegen = controller.generate(async () => ({ _description: 'Committed regen', field_b: 'string' }))
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.snapshot().generating).toBe(true)
    expect(controller.snapshot().committingGeneration).toBe(true)

    controller.cancelGeneration()
    expect(controller.snapshot().generating).toBe(true)
    expect(controller.snapshot().committingGeneration).toBe(true)

    firstAppendGate.resolve()
    await committingRegen
    expect(controller.snapshot().generating).toBe(false)
    expect(controller.snapshot().committingGeneration).toBe(false)
    expect(appended).toEqual([{ expected: 1, fieldNames: ['field_b'] }])
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['field_b'])
    controller.dispose()
  })

  it('restoreGeneration preserves explicit Catalog recordScope after Clear + reload onto an Article base revision (Round 14 #9)', async () => {
    const articleRev1: SchemaRevision = {
      ...revision(1, 'title'),
      recordScope: 'document',
    }
    const appends: Array<{ expected: number; recordScope?: RecordScope }> = []
    let headScope: RecordScope | null = articleRev1.recordScope
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: articleRev1,
      debounceMs: 0,
      initialize: async () => articleRev1,
      append: async (_schemaId, expected, def, _coverage, recordScope) => {
        appends.push({ expected, ...(recordScope ? { recordScope } : {}) })
        headScope = recordScope ?? headScope
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: headScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => articleRev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: articleRev1.recordDescription, schemaNodes: articleRev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: articleRev1.schemaRevisionId,
    })
    // Simulate reload while a post-Clear generation requested Catalog ('records') scope onto base rev-1.
    expect(controller.snapshot().recordScope).toBe('document')
    expect(controller.snapshot().draft).not.toBeNull()

    const saved = await controller.restoreGeneration(
      { _description: 'Catalog records.', entry: 'string' },
      articleRev1.schemaRevisionId,
      EXCERPTED,
      [],
      'records',
    )
    expect(saved).toBe(true)
    expect(appends).toEqual([{ expected: 1, recordScope: 'records' }])
    expect(controller.snapshot().recordScope).toBe('records')

    // A subsequent recovery whose recordScope matches the base scope does not emit a redundant scope change.
    const sameScopeSaved = await controller.restoreGeneration(
      { _description: 'Catalog records v2.', entry: 'string', year: 'integer' },
      'rev-2',
      EXCERPTED,
      [],
      'records',
    )
    expect(sameScopeSaved).toBe(true)
    expect(appends).toEqual([{ expected: 1, recordScope: 'records' }, { expected: 2 }])
    expect(controller.snapshot().recordScope).toBe('records')
    controller.dispose()
  })

  it('clears staged generation sourceCoverage after an unchanged no-op regeneration so the next manual edit is not misattributed (Round 14 #16)', async () => {
    const appendedCoverages: Array<{ fieldNames: string[]; sourceCoverage: unknown }> = []
    const rev1: SchemaRevision = {
      ...revision(1, 'title'),
      recordDescription: 'One title record.',
      recordScope: 'document',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Main title' }],
    }
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def, coverage) => {
        appendedCoverages.push({
          fieldNames: def.schemaNodes.map(n => n.name),
          sourceCoverage: coverage,
        })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: rev1.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
      initialSourceCoverage: null,
    })

    // Regenerate returns an identical definition with preserved ID, scope, and description -> flush short-circuits.
    await controller.generate(async (_signal, declareSourceCoverage, declareFieldDescriptions) => {
      declareSourceCoverage(EXCERPTED)
      declareFieldDescriptions([{ path: ['title'], description: 'Main title' }])
      return { _description: 'One title record.', title: 'string' }
    })
    expect(appendedCoverages).toEqual([])
    expect(persistence.pendingSourceCoverage?.()).toBeNull()
    // Round 15 #14: Visible sourceCoverage must still match the saved revision (complete -> null), NOT EXCERPTED!
    expect(controller.snapshot().sourceCoverage).toBeNull()

    // Reverse direction (Round 15 #14): saved EXCERPTED revision + unchanged complete regeneration keeps EXCERPTED visible.
    const excerptedPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async () => { throw new Error('no-op regeneration must not append') },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const excerptedCtrl = createSchemaEditorController(excerptedPersistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })
    await excerptedCtrl.generate(async (_signal, declareSourceCoverage, declareFieldDescriptions) => {
      declareSourceCoverage({ complete: true })
      declareFieldDescriptions([{ path: ['title'], description: 'Main title' }])
      return { _description: 'One title record.', title: 'string' }
    })
    expect(excerptedCtrl.snapshot().sourceCoverage).toEqual(EXCERPTED)
    excerptedCtrl.dispose()

    // Next manual edit MUST append with sourceCoverage === undefined (never the stale regeneration EXCERPTED!).
    controller.commit(
      nodes => [...nodes, { id: 'f-notes', name: 'notes', type: 'string' }],
      'Add notes field',
    )
    await controller.flush()
    expect(appendedCoverages).toEqual([
      { fieldNames: ['title', 'notes'], sourceCoverage: undefined },
    ])
    controller.dispose()
  })

  it('increments draftVersion on setRecordScope and never rolls back durable R2 when a concurrent scope change fails (Round 17 #9)', async () => {
    const rev1: SchemaRevision = {
      ...revision(1, 'title'),
      recordDescription: 'One letter.',
      recordScope: 'document',
    }
    const r2Gate = Promise.withResolvers<void>()
    let appendCalls = 0
    let failScopeAppend = true
    const committed: Array<{ expected: number; fields: string[]; recordScope?: RecordScope }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def, _coverage, recordScope) => {
        appendCalls += 1
        if (appendCalls === 1) {
          // R2 durable commit waits so researcher can toggle Record Scope mid-commit during background restore.
          await r2Gate.promise
          committed.push({ expected, fields: def.schemaNodes.map(n => n.name), recordScope })
          return {
            ...revision(2, def.schemaNodes[0]?.name ?? 'saved'),
            ...def,
            recordScope: recordScope ?? 'document',
          }
        }
        if (failScopeAppend) {
          failScopeAppend = false
          throw new Error('network_blip')
        }
        committed.push({ expected, fields: def.schemaNodes.map(n => n.name), recordScope })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: recordScope ?? 'document',
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
    })

    // 1. Start background restoreGeneration -> enters durable R2 commit.
    const restore = controller.restoreGeneration({ _description: 'Letters v2.', sender: 'string' }, rev1.schemaRevisionId)
    await Promise.resolve()
    await Promise.resolve()

    // 2. While R2 is committing, researcher changes Record Scope -> draftVersion MUST increment.
    const versionBeforeScope = controller.snapshot().draftVersion
    controller.setRecordScope('records')
    expect(controller.snapshot().draftVersion).toBe(versionBeforeScope + 1)

    // 3. R2 commits durably, then the chained R3 scope-change append fails with 'network_blip'.
    r2Gate.resolve()
    await expect(restore).resolves.toBe(true)

    // Controller MUST NOT roll back to R1! It must reflect durable R2 fields, keep 'records' scope,
    // show save status 'error' (never falsely showing R1 as 'saved'), AND leave generationError null
    // (Round 18 #11: never falsely claiming "The current saved template is unchanged.")!
    const afterFailure = controller.snapshot()
    expect(afterFailure.generationError).toBeNull()
    expect(afterFailure.save?.status).toBe('error')
    expect(afterFailure.save?.acknowledged.schemaRevisionId).toBe('rev-2')
    expect(afterFailure.save?.acknowledged.revisionNumber).toBe(2)
    expect(afterFailure.draft?.schemaNodes.map(n => n.name)).toEqual(['sender'])
    expect(afterFailure.recordScope).toBe('records')
    expect(afterFailure.extractableSchemaRevisionId).toBeNull()

    // 4. Retrying the failed scope save commits R3 on top of R2 with 'records' scope cleanly.
    await controller.flush()
    expect(committed).toEqual([
      { expected: 1, fields: ['sender'], recordScope: undefined },
      { expected: 2, fields: ['sender'], recordScope: 'records' },
    ])
    expect(controller.snapshot().save?.status).toBe('saved')
    expect(controller.snapshot().save?.acknowledged.revisionNumber).toBe(3)
    expect(controller.snapshot().recordScope).toBe('records')
    controller.dispose()

    // 5. Contrast: if R2 itself fails (acknowledged stays R1) while researcher changes Record Scope,
    //    keep the researcher's Record Scope choice on R1 without leaking failed R2 fields into persistence!
    const r2FailGate = Promise.withResolvers<void>()
    let failFirst = true
    const r1Appends: Array<{ fields: string[]; recordScope?: RecordScope }> = []
    const ctrl2 = createSchemaEditorController(durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 60_000,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def, _coverage, recordScope) => {
        if (failFirst) {
          failFirst = false
          await r2FailGate.promise
          throw new Error('r2_failed')
        }
        r1Appends.push({ fields: def.schemaNodes.map(n => n.name), recordScope })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: recordScope ?? 'document',
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    }), {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
    })
    const failedRestore = ctrl2.restoreGeneration({ _description: 'Failed R2', hidden_r2_field: 'string' }, rev1.schemaRevisionId)
    await Promise.resolve()
    await Promise.resolve()
    ctrl2.setRecordScope('records')
    r2FailGate.resolve()
    await expect(failedRestore).resolves.toBe(false)
    expect(ctrl2.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['title'])
    expect(ctrl2.snapshot().recordScope).toBe('records')
    await ctrl2.flush()
    expect(r1Appends).toEqual([{ fields: ['title'], recordScope: 'records' }])
    ctrl2.dispose()
  })

  it('rolls back a failed Excel import R3 to newly-committed R2 instead of retaining R3 draft when ordinary autosave R2 was in flight (Round 18 #6)', async () => {
    const rev1: SchemaRevision = {
      ...revision(1, 'original'),
      recordDescription: 'Initial',
      recordScope: 'document',
    }
    const r2Gate = Promise.withResolvers<void>()
    let appendCalls = 0
    const committed: Array<{ expected: number; fields: string[] }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 0,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def) => {
        appendCalls += 1
        if (appendCalls === 1) {
          // Ordinary autosave R2 waits in flight while researcher confirms Excel import R3.
          await r2Gate.promise
          committed.push({ expected, fields: def.schemaNodes.map(n => n.name) })
          return {
            ...revision(2, def.schemaNodes[0]?.name ?? 'saved'),
            ...def,
            recordScope: rev1.recordScope,
          }
        }
        if (appendCalls === 2) {
          // Queued Excel import R3 fails.
          throw new Error('import_save_failed')
        }
        committed.push({ expected, fields: def.schemaNodes.map(n => n.name) })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: rev1.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
    })

    // 1. Start an ordinary R2 autosave (in flight on persistence).
    expect(controller.commit(nodes => [...nodes, node('user_edit')], 'Edit field').ok).toBe(true)
    expect(controller.snapshot().save?.status).toBe('saving')

    // 2. Before R2 finishes, researcher confirms Excel import (R3).
    const draftVersionBeforeImport = controller.snapshot().draftVersion
    const importPromise = controller.confirmDefinition(definition('canceled_import_field'))
    r2Gate.resolve()
    await expect(importPromise).rejects.toThrow('import_save_failed')

    // 3. R2 succeeded while R3 failed: controller MUST roll back to newly-committed R2
    //    and completely discard canceled_import_field so canceling the dialog & flushing saves NOTHING!
    //    Round 19 #9: since visible draft and scope already match R2, draftVersion MUST NOT increment
    //    (so retrying Confirm in the still-open Excel import dialog does not falsely report an editor change).
    expect(controller.snapshot().save?.status).toBe('saved')
    expect(controller.snapshot().save?.acknowledged.revisionNumber).toBe(2)
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['original', 'user_edit'])
    expect(controller.snapshot().draftVersion).toBe(draftVersionBeforeImport)
    await controller.flush()
    expect(committed).toEqual([{ expected: 1, fields: ['original', 'user_edit'] }])

    // 4. Retrying Confirm in the still-open Excel import dialog succeeds cleanly on top of R2.
    await controller.confirmDefinition(definition('retried_import_field'))
    expect(controller.snapshot().save?.status).toBe('saved')
    expect(controller.snapshot().save?.acknowledged.revisionNumber).toBe(3)
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['retried_import_field'])
    controller.dispose()
  })

  it('clears failed adoption staged sourceCoverage when a manual edit or scope change happens mid-commit so Retry never attaches complete coverage (Round 19 #8)', async () => {
    const rev1: SchemaRevision = {
      ...revision(1, 'title'),
      recordDescription: 'Entries.',
      recordScope: 'records',
      schemaNodes: [node('title'), node('author')],
    }
    const r2FailGate = Promise.withResolvers<void>()
    let failFirst = true
    const appended: Array<{
      expected: number
      fields: string[]
      sourceCoverage: SourceCoverage | null | undefined
      recordScope: RecordScope | undefined
    }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 60_000,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def, coverage, recordScope) => {
        if (failFirst) {
          failFirst = false
          await r2FailGate.promise
          throw new Error('regen_append_failed')
        }
        appended.push({
          expected,
          fields: def.schemaNodes.map(n => n.name),
          sourceCoverage: coverage,
          recordScope,
        })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: recordScope ?? rev1.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })

    // 1. Start restoreGeneration declaring complete coverage; holds R2 append.
    const restore = controller.restoreGeneration(
      { _description: 'Regenerated entries.', regenerated: 'string' },
      rev1.schemaRevisionId,
      { complete: true },
    )
    await Promise.resolve()
    await Promise.resolve()

    // 2. While R2 is committing, researcher deletes 'author' from the still-visible original draft.
    expect(controller.commit(nodes => nodes.filter(n => n.name !== 'author'), 'Delete author').ok).toBe(true)
    expect(persistence.pendingSourceCoverage?.()).toBeNull()

    // 3. R2 append fails -> manual edit remains in error state, staged complete coverage MUST be gone,
    //    and original EXCERPTED provenance stays visible.
    r2FailGate.resolve()
    await expect(restore).resolves.toBe(false)
    expect(persistence.pendingSourceCoverage?.()).toBeNull()
    expect(controller.snapshot().save?.status).toBe('error')
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['title'])
    expect(controller.snapshot().sourceCoverage).toEqual(EXCERPTED)

    // 4. Retry (flush) saves the manual edit WITHOUT sourceCoverage (never { complete: true }!).
    await controller.flush()
    expect(appended).toEqual([
      { expected: 1, fields: ['title'], sourceCoverage: undefined, recordScope: undefined },
    ])
    expect(controller.snapshot().save?.status).toBe('saved')
    expect(controller.snapshot().sourceCoverage).toEqual(EXCERPTED)
    controller.dispose()

    // 5. Same invariant when researcher changes Record Scope (instead of fields) while R2 append fails.
    const scopeGate = Promise.withResolvers<void>()
    let failScopeFirst = true
    const scopeAppends: Array<{ fields: string[]; sourceCoverage: SourceCoverage | null | undefined; recordScope: RecordScope | undefined }> = []
    const scopePersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev1,
      debounceMs: 60_000,
      initialize: async () => rev1,
      append: async (_schemaId, expected, def, coverage, recordScope) => {
        if (failScopeFirst) {
          failScopeFirst = false
          await scopeGate.promise
          throw new Error('regen_scope_failed')
        }
        scopeAppends.push({
          fields: def.schemaNodes.map(n => n.name),
          sourceCoverage: coverage,
          recordScope,
        })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: recordScope ?? rev1.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const scopeCtrl = createSchemaEditorController(scopePersistence, {
      initialDraft: { recordDescription: rev1.recordDescription, schemaNodes: rev1.schemaNodes },
      initialRevisionNumber: 1,
      initialExtractableRevisionId: rev1.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })
    const scopeRestore = scopeCtrl.restoreGeneration(
      { _description: 'Regenerated entries.', regenerated: 'string' },
      rev1.schemaRevisionId,
      { complete: true },
    )
    await Promise.resolve()
    await Promise.resolve()
    scopeCtrl.setRecordScope('document')
    scopeGate.resolve()
    await expect(scopeRestore).resolves.toBe(false)
    expect(scopePersistence.pendingSourceCoverage?.()).toBeNull()
    await scopeCtrl.flush()
    expect(scopeAppends).toEqual([
      { fields: ['title', 'author'], sourceCoverage: undefined, recordScope: 'document' },
    ])
    expect(scopeCtrl.snapshot().sourceCoverage).toEqual(EXCERPTED)
    scopeCtrl.dispose()
  })

  it('blocks manual edits during regeneration commit and clears R3 coverage if a background restore is superseded by a manual edit (Round 20 #6)', async () => {
    const rev2: SchemaRevision = {
      ...revision(2, 'title'),
      recordDescription: 'Entries.',
      recordScope: 'records',
      schemaNodes: [node('title'), node('author')],
    }
    const r3Gate = Promise.withResolvers<void>()
    const committed: Array<{ expected: number; fields: string[]; sourceCoverage: SourceCoverage | null | undefined }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev2,
      debounceMs: 0,
      initialize: async () => rev2,
      append: async (_schemaId, expected, def, coverage) => {
        if (expected === 2) await r3Gate.promise
        committed.push({ expected, fields: def.schemaNodes.map(n => n.name), sourceCoverage: coverage })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: rev2.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev2,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev2.recordDescription, schemaNodes: rev2.schemaNodes },
      initialRevisionNumber: 2,
      initialExtractableRevisionId: rev2.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })

    // 1. During generate() durable commit, editing is blocked upfront (matching editingBlockedReason).
    const regen = controller.generate(async (_signal, declareSourceCoverage) => {
      declareSourceCoverage({ complete: true })
      return { _description: 'Generated entries.', date: 'string' }
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.snapshot().committingGeneration).toBe(true)
    expect(controller.snapshot().editingBlockedReason).toBe('Saving the generated template.')
    expect(controller.commit(nodes => nodes.filter(n => n.name !== 'author'), 'Delete author').ok).toBe(false)
    expect(() => controller.setRecordScope('document')).toThrow('Saving the generated template.')
    r3Gate.resolve()
    await regen
    expect(committed).toEqual([
      { expected: 2, fields: ['date'], sourceCoverage: { complete: true } },
    ])
    expect(controller.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['date'])
    expect(controller.snapshot().sourceCoverage).toBeNull()
    controller.dispose()

    // 2. Defense-in-depth: if a concurrent manual edit supersedes a background restoreGeneration R3
    //    that succeeds, R4 explicitly clears R3's generated coverage with sourceCoverage: null!
    const bgGate = Promise.withResolvers<void>()
    const bgCommitted: Array<{ expected: number; fields: string[]; sourceCoverage: SourceCoverage | null | undefined }> = []
    const bgPersistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev2,
      debounceMs: 0,
      initialize: async () => rev2,
      append: async (_schemaId, expected, def, coverage) => {
        if (expected === 2) await bgGate.promise
        bgCommitted.push({ expected, fields: def.schemaNodes.map(n => n.name), sourceCoverage: coverage })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: rev2.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev2,
    })
    const bgCtrl = createSchemaEditorController(bgPersistence, {
      initialDraft: { recordDescription: rev2.recordDescription, schemaNodes: rev2.schemaNodes },
      initialRevisionNumber: 2,
      initialExtractableRevisionId: rev2.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })
    const bgRestore = bgCtrl.restoreGeneration(
      { _description: 'Restored entries.', date: 'string' },
      rev2.schemaRevisionId,
      { complete: true },
    )
    await Promise.resolve()
    await Promise.resolve()
    // Researcher deletes 'author' from still-visible R2 while R3 is pending.
    expect(bgCtrl.commit(nodes => nodes.filter(n => n.name !== 'author'), 'Delete author').ok).toBe(true)
    bgGate.resolve()
    await expect(bgRestore).resolves.toBe(false)
    expect(bgCommitted).toEqual([
      { expected: 2, fields: ['date'], sourceCoverage: { complete: true } },
      { expected: 3, fields: ['title'], sourceCoverage: null },
    ])
    expect(bgCtrl.snapshot().draft?.schemaNodes.map(n => n.name)).toEqual(['title'])
    expect(bgCtrl.snapshot().sourceCoverage).toBeNull()
    bgCtrl.dispose()
  })

  it('preserves explicit sourceCoverage: null staged by a failed historical restore across manual edits in error state (Round 20 #7)', async () => {
    const rev1: SchemaRevision = {
      ...revision(1, 'historical'),
      recordDescription: 'Historical.',
      recordScope: 'document',
    }
    const rev2: SchemaRevision = {
      ...revision(2, 'excerpted'),
      recordDescription: 'Excerpted.',
      recordScope: 'document',
    }
    let failFirst = true
    const appended: Array<{ expected: number; fields: string[]; sourceCoverage: SourceCoverage | null | undefined }> = []
    const persistence = durableSchemaPersistence({
      projectContextId: 'project-1',
      initial: rev2,
      debounceMs: 60_000,
      initialize: async () => rev2,
      append: async (_schemaId, expected, def, coverage) => {
        if (failFirst) {
          failFirst = false
          throw new Error('history_save_failed')
        }
        appended.push({ expected, fields: def.schemaNodes.map(n => n.name), sourceCoverage: coverage })
        return {
          ...revision(expected + 1, def.schemaNodes[0]?.name ?? 'saved'),
          ...def,
          recordScope: rev2.recordScope,
        }
      },
      listRevisions: async () => [],
      getRevision: async () => rev1,
    })
    const controller = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: rev2.recordDescription, schemaNodes: rev2.schemaNodes },
      initialRevisionNumber: 2,
      initialExtractableRevisionId: rev2.schemaRevisionId,
      initialSourceCoverage: EXCERPTED,
    })

    // 1. Historical restore stages sourceCoverage: null and fails on first save -> error state.
    await expect(controller.createCurrentRevisionFromHistory('rev-1')).rejects.toThrow('history_save_failed')
    expect(controller.snapshot().save?.status).toBe('error')
    expect(persistence.pendingSourceCoverage?.()).toEqual({ sourceCoverage: null })

    // 2. Manual edit in error state MUST preserve explicit sourceCoverage: null (never revert to undefined!).
    expect(controller.commit(nodes => [...nodes, node('extra')], 'Add extra field').ok).toBe(true)
    expect(persistence.pendingSourceCoverage?.()).toEqual({ sourceCoverage: null })

    // 3. Retry saves the edited historical restore with explicit sourceCoverage: null (NOT inheriting rev2's EXCERPTED!).
    await controller.flush()
    expect(appended).toEqual([
      { expected: 2, fields: ['historical', 'extra'], sourceCoverage: null },
    ])
    expect(controller.snapshot().save?.status).toBe('saved')
    expect(controller.snapshot().sourceCoverage).toBeNull()
    controller.dispose()
  })
})
