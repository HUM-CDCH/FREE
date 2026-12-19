// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelConnection } from '../../shared/modelConfig.contract'
import {
  clearModelKeys,
  getPendingKeyRemovals,
  isModelKeySuppressed,
  modelKeyFor,
  modelKeyStorageSlot,
  reconcilePendingKeyRemovals,
  removeModelKey,
  retainModelKeys,
  saveModelKey,
  saveModelKeyDetailed,
  storedModelKeys,
} from './modelKeyStore'

const ACCOUNT = '10000000-0000-4000-8000-000000000001'
const OTHER_ACCOUNT = '10000000-0000-4000-8000-000000000002'
const ID = '11111111-1111-4111-8111-111111111111'
const BASE_A = 'https://a.example/v1'
const BASE_B = 'https://b.example/v1'
const KEY = 'sk-test-store'

const connection: Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'> = {
  id: ID,
  provider: 'openai-compatible',
  baseUrl: BASE_A,
}

afterEach(() => {
  vi.restoreAllMocks()
  clearModelKeys(ACCOUNT)
  clearModelKeys(OTHER_ACCOUNT)
  localStorage.clear()
})

describe('model key store', () => {
  it('keys are kept per account and per connection under free.modelKey.v2:<account>:<connection>', () => {
    saveModelKey(ACCOUNT, connection, KEY)

    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)).toMatchObject({
      kind: 'key',
      provider: 'openai-compatible',
      baseUrl: BASE_A,
      key: KEY,
      rev: expect.stringMatching(/^\d+:\d+:/),
    })
    expect(localStorage.getItem(modelKeyStorageSlot(OTHER_ACCOUNT, ID))).toBeNull()
    expect(storedModelKeys(ACCOUNT)).toEqual({ [ID]: { provider: 'openai-compatible', baseUrl: BASE_A, key: KEY } })
    expect(storedModelKeys(OTHER_ACCOUNT)).toEqual({})

    removeModelKey(ACCOUNT, ID)
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)).toMatchObject({
      kind: 'tombstone',
      rev: expect.stringMatching(/^\d+:\d+:/),
    })
  })

  it("a key is returned only for the connection's current provider and base", () => {
    saveModelKey(ACCOUNT, connection, KEY)

    expect(modelKeyFor(ACCOUNT, connection)).toBe(KEY)
    expect(modelKeyFor(ACCOUNT, { ...connection, baseUrl: BASE_B })).toBeNull()
    expect(modelKeyFor(ACCOUNT, { ...connection, provider: 'vllm' })).toBeNull()
    expect(modelKeyFor(OTHER_ACCOUNT, connection)).toBeNull()
  })

  it('retain drops keys of removed, re-addressed and keyless connections and returns their IDs', () => {
    const ids = {
      kept: '30000000-0000-4000-8000-000000000001',
      removed: '30000000-0000-4000-8000-000000000002',
      rebased: '30000000-0000-4000-8000-000000000003',
      reprovided: '30000000-0000-4000-8000-000000000004',
      keyless: '30000000-0000-4000-8000-000000000005',
    }
    for (const id of Object.values(ids)) saveModelKey(ACCOUNT, { ...connection, id }, `sk-test-${id}`)
    saveModelKey(OTHER_ACCOUNT, { ...connection, id: ids.removed }, 'sk-test-other')

    const dropped = retainModelKeys(ACCOUNT, [
      { ...connection, id: ids.kept, hasKey: true },
      { ...connection, id: ids.rebased, baseUrl: BASE_B, hasKey: true },
      { ...connection, id: ids.reprovided, provider: 'vllm', hasKey: true },
      { ...connection, id: ids.keyless, hasKey: false },
    ])

    expect(dropped.sort()).toEqual([ids.removed, ids.rebased, ids.reprovided, ids.keyless].sort())
    expect(Object.keys(storedModelKeys(ACCOUNT))).toEqual([ids.kept])
    expect(modelKeyFor(OTHER_ACCOUNT, { ...connection, id: ids.removed })).toBe('sk-test-other')
    expect(retainModelKeys(ACCOUNT, [{ ...connection, id: ids.kept, hasKey: true }])).toEqual([])
  })

  it('unreadable storage reads as no keys', () => {
    localStorage.setItem(`free.modelKeys.v1:${ACCOUNT}`, '{not json')
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    localStorage.setItem(`free.modelKeys.v1:${ACCOUNT}`, JSON.stringify({ [ID]: { provider: 'unknown', key: KEY } }))
    expect(storedModelKeys(ACCOUNT)).toEqual({})

    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is disabled.', 'SecurityError')
    })
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(() => saveModelKey(ACCOUNT, connection, KEY)).not.toThrow()
    expect(retainModelKeys(ACCOUNT, [])).toEqual([])
    expect(() => clearModelKeys(ACCOUNT)).not.toThrow()
  })

  it("clearModelKeys removes one account's keys and leaves another's", () => {
    saveModelKey(ACCOUNT, connection, KEY)
    saveModelKey(OTHER_ACCOUNT, connection, 'sk-test-other')

    clearModelKeys(ACCOUNT)

    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))).toBeNull()
    expect(localStorage.getItem(`free.modelKeys.v1:${ACCOUNT}`)).toBeNull()
    expect(modelKeyFor(OTHER_ACCOUNT, connection)).toBe('sk-test-other')
  })

  it('one unreadable entry hides only itself, and the next save keeps the other keys', () => {
    const OTHER_ID = '22222222-2222-4222-8222-222222222222'
    localStorage.setItem(
      `free.modelKeys.v1:${ACCOUNT}`,
      JSON.stringify({
        [ID]: { provider: 'openai-compatible', baseUrl: BASE_A, key: KEY },
        [OTHER_ID]: { provider: 'openai-compatible', baseUrl: BASE_A, key: '' },
        'not-a-connection-id': { provider: 'openai-compatible', baseUrl: BASE_A, key: KEY },
      }),
    )

    expect(storedModelKeys(ACCOUNT)).toEqual({ [ID]: { provider: 'openai-compatible', baseUrl: BASE_A, key: KEY } })

    saveModelKey(ACCOUNT, { ...connection, id: OTHER_ID }, 'sk-test-other')
    expect(Object.keys(storedModelKeys(ACCOUNT)).sort()).toEqual([ID, OTHER_ID].sort())
  })

  it('an empty or over-long key is not saved and leaves the stored keys intact', () => {
    const OTHER_ID = '22222222-2222-4222-8222-222222222222'
    saveModelKey(ACCOUNT, connection, KEY)

    saveModelKey(ACCOUNT, { ...connection, id: OTHER_ID }, '')
    saveModelKey(ACCOUNT, { ...connection, id: OTHER_ID }, 'k'.repeat(8193))

    expect(storedModelKeys(ACCOUNT)).toEqual({ [ID]: { provider: 'openai-compatible', baseUrl: BASE_A, key: KEY } })
    expect(modelKeyFor(ACCOUNT, connection)).toBe(KEY)
  })

  it('P4R3-18: saveModelKey verifies read-back, returns false on quota/read-only failures, and suppresses stale previous keys', () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-old-credential')).toBe(true)
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-old-credential')

    // 1. QuotaExceededError during replacement -> returns false and removes stale previous key so it cannot be reused.
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded.', 'QuotaExceededError')
    })
    expect(saveModelKey(ACCOUNT, connection, 'sk-new-replacement')).toBe(false)
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    setItemSpy.mockRestore()

    // 2. Silent drop / read-only storage (setItem & removeItem do nothing, leaving sk-old readable in storage) -> suppresses stale key!
    expect(saveModelKey(ACCOUNT, connection, 'sk-old-readonly')).toBe(true)
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    const noopRemove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {})
    expect(saveModelKey(ACCOUNT, connection, 'sk-new-readonly')).toBe(false)
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    noopSet.mockRestore()
    noopRemove.mockRestore()

    // Once storage works again, saving a verified key succeeds cleanly.
    expect(saveModelKey(ACCOUNT, connection, 'sk-recovered')).toBe(true)
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-recovered')
  })

  it('P4R4-8: removeModelKey verifies deleted entries are absent even when sibling keys remain, and suppresses undeleted credentials', () => {
    const SECOND_ID = '22222222-2222-4222-8222-222222222222'
    const secondConn = { ...connection, id: SECOND_ID, baseUrl: BASE_B }
    expect(saveModelKey(ACCOUNT, connection, 'sk-key-A')).toBe(true)
    expect(saveModelKey(ACCOUNT, secondConn, 'sk-key-B')).toBe(true)

    // Silent drop on setItem leaves BOTH A and B in localStorage while removing A.
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      // A must be suppressed so reads & handoffs never return stale A, while B stays intact.
      expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
      expect(modelKeyFor(ACCOUNT, secondConn)).toBe('sk-key-B')
      expect(Object.keys(storedModelKeys(ACCOUNT))).toEqual([SECOND_ID])
    } finally {
      noopSet.mockRestore()
    }
  })

  it('P4R5-5: temporarily inaccessible storage (reads & writes throwing) unconditionally suppresses a removed key until deleted or replaced', () => {
    const SECOND_ID = '22222222-2222-4222-8222-222222222222'
    const secondConn = { ...connection, id: SECOND_ID, baseUrl: BASE_B }
    expect(saveModelKey(ACCOUNT, connection, 'sk-key-A')).toBe(true)
    expect(saveModelKey(ACCOUNT, secondConn, 'sk-key-B')).toBe(true)

    // Block BOTH reads and writes on window.localStorage.
    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage is temporarily blocked.', 'SecurityError')
    })
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      expect(isModelKeySuppressed(ACCOUNT, ID)).toBe(true)
    } finally {
      storageSpy.mockRestore()
    }

    // Storage access recovers with sk-key-A STILL present on disk: A must remain suppressed while B remains readable!
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))).toContain('sk-key-A')
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(modelKeyFor(ACCOUNT, secondConn)).toBe('sk-key-B')
    expect(Object.keys(storedModelKeys(ACCOUNT))).toEqual([SECOND_ID])
    expect(isModelKeySuppressed(ACCOUNT, ID)).toBe(true)

    // Retrying removal once storage recovers physically replaces A with a secret-free tombstone and clears suppression.
    expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    expect(isModelKeySuppressed(ACCOUNT, ID)).toBe(false)
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))).not.toContain('sk-key-A')
    expect(modelKeyFor(ACCOUNT, secondConn)).toBe('sk-key-B')

    // A verified replacement save also supersedes suppression cleanly.
    expect(saveModelKey(ACCOUNT, connection, 'sk-key-A2')).toBe(true)
    const storageSpy2 = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage blocked again.', 'SecurityError')
    })
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
    } finally {
      storageSpy2.mockRestore()
    }
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(saveModelKey(ACCOUNT, connection, 'sk-key-A3')).toBe(true)
    expect(isModelKeySuppressed(ACCOUNT, ID)).toBe(false)
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-key-A3')

    // Failed clearModelKeys while storage throws suppresses all prior keys until cleared or superseded by a verified save.
    const storageSpy3 = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage blocked on clear.', 'SecurityError')
    })
    try {
      expect(clearModelKeys(ACCOUNT)).toBe(false)
    } finally {
      storageSpy3.mockRestore()
    }
    expect(storedModelKeys(ACCOUNT)).toEqual({})
    expect(modelKeyFor(ACCOUNT, connection)).toBeNull()
    expect(modelKeyFor(ACCOUNT, secondConn)).toBeNull()
    expect(saveModelKey(ACCOUNT, connection, 'sk-fresh-after-clear')).toBe(true)
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-fresh-after-clear')
    expect(modelKeyFor(ACCOUNT, secondConn)).toBeNull()
  })

  it('P4R6-5: saving an unrelated key in Tab A never erases Tab B replacement for a locally suppressed connection', async () => {
    const ID_X = ID
    const ID_Y = '22222222-2222-4222-8222-222222222222'
    const connX = { id: ID_X, provider: 'openai-compatible' as const, baseUrl: BASE_A }
    const connY = { id: ID_Y, provider: 'vllm' as const, baseUrl: BASE_B }

    // 1. Tab A saves X, then fails to remove X (storage write silently drops), suppressing X in Tab A memory.
    expect(saveModelKey(ACCOUNT, connX, 'sk-old-X')).toBe(true)
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    const noopRemove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {})
    try {
      expect(removeModelKey(ACCOUNT, ID_X)).toBe(false)
      expect(isModelKeySuppressed(ACCOUNT, ID_X)).toBe(true)
      expect(getPendingKeyRemovals(ACCOUNT)).toEqual([ID_X])
    } finally {
      noopSet.mockRestore()
      noopRemove.mockRestore()
    }

    // 2. Tab B (distinct module instance sharing window.localStorage) saves a verified replacement for X!
    vi.resetModules()
    const tabB = await import('./modelKeyStore')
    expect(tabB.saveModelKey(ACCOUNT, connX, 'sk-replacement-X')).toBe(true)
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID_X))!)).toMatchObject({
      kind: 'key',
      key: 'sk-replacement-X',
    })

    // 3. Tab A saves an unrelated credential Y -> touches ONLY Y's per-connection slot, preserving X: replacement!
    expect(saveModelKey(ACCOUNT, connY, 'sk-new-Y')).toBe(true)
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID_X))!)).toMatchObject({
      kind: 'key',
      key: 'sk-replacement-X',
    })
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID_Y))!)).toMatchObject({
      kind: 'key',
      key: 'sk-new-Y',
    })

    // 4. Tab A's stale suppression and pending removal for X auto-clear because Tab B wrote a newer verified revision.
    expect(reconcilePendingKeyRemovals(ACCOUNT)).toEqual({ reconciled: [], remaining: [], superseded: [ID_X] })
    expect(getPendingKeyRemovals(ACCOUNT)).toEqual([])
    expect(isModelKeySuppressed(ACCOUNT, ID_X)).toBe(false)
    expect(modelKeyFor(ACCOUNT, connX)).toBe('sk-replacement-X')
    expect(modelKeyFor(ACCOUNT, connY)).toBe('sk-new-Y')
  })

  it('P4R7-6: per-connection slots isolate concurrent cross-tab writes, deletes, and failed-write cleanup without ever touching sibling slots', async () => {
    const ID_X = ID
    const ID_Y = '22222222-2222-4222-8222-222222222222'
    const connX = { id: ID_X, provider: 'openai-compatible' as const, baseUrl: BASE_A }
    const connY = { id: ID_Y, provider: 'vllm' as const, baseUrl: BASE_B }
    const slotX = modelKeyStorageSlot(ACCOUNT, ID_X)
    const slotY = modelKeyStorageSlot(ACCOUNT, ID_Y)

    expect(saveModelKey(ACCOUNT, connX, 'sk-old-X')).toBe(true)
    expect(saveModelKey(ACCOUNT, connY, 'sk-old-Y')).toBe(true)

    vi.resetModules()
    const tabB = await import('./modelKeyStore')

    // 1. Interleave Tab B replacing X RIGHT INSIDE Tab A's saveModelKey(Y) read phase!
    const origGetItem = Storage.prototype.getItem
    let injectedReplace = false
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      const value = origGetItem.call(this, k)
      if (!injectedReplace && k === slotY) {
        injectedReplace = true
        expect(tabB.saveModelKey(ACCOUNT, connX, 'sk-tab-b-replacement')).toBe(true)
      }
      return value
    })
    const setKeysTouched: string[] = []
    const origSetItem = Storage.prototype.setItem
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      setKeysTouched.push(k)
      return origSetItem.call(this, k, v)
    })
    try {
      expect(saveModelKey(ACCOUNT, connY, 'sk-new-Y')).toBe(true)
    } finally {
      getSpy.mockRestore()
      setSpy.mockRestore()
    }
    expect(injectedReplace).toBe(true)
    expect(setKeysTouched.filter((k) => k === slotY).length).toBeGreaterThanOrEqual(1)
    expect(modelKeyFor(ACCOUNT, connX)).toBe('sk-tab-b-replacement')
    expect(modelKeyFor(ACCOUNT, connY)).toBe('sk-new-Y')

    // 2. Interleave Tab B DELETING X right inside Tab A's saveModelKey(Y) -> Tab A MUST NOT resurrect X!
    let injectedDelete = false
    const getSpy2 = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      const value = origGetItem.call(this, k)
      if (!injectedDelete && k === slotY) {
        injectedDelete = true
        expect(tabB.removeModelKey(ACCOUNT, ID_X)).toBe(true)
      }
      return value
    })
    try {
      expect(saveModelKey(ACCOUNT, connY, 'sk-newer-Y')).toBe(true)
    } finally {
      getSpy2.mockRestore()
    }
    expect(injectedDelete).toBe(true)
    expect(modelKeyFor(ACCOUNT, connX)).toBeNull()
    expect(modelKeyFor(ACCOUNT, connY)).toBe('sk-newer-Y')

    // 3. Failed-write cleanup on Y (QuotaExceededError) touches ONLY slotY, leaving Tab B's fresh X untouched!
    expect(tabB.saveModelKey(ACCOUNT, connX, 'sk-fresh-X')).toBe(true)
    const setThrow = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    const removedKeys: string[] = []
    const origRemoveItem = Storage.prototype.removeItem
    const removeSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
      removedKeys.push(k)
      return origRemoveItem.call(this, k)
    })
    try {
      expect(saveModelKey(ACCOUNT, connY, 'sk-failed-Y')).toBe(false)
    } finally {
      setThrow.mockRestore()
      removeSpy.mockRestore()
    }
    expect(removedKeys).toEqual([slotY])
    expect(removedKeys).not.toContain(slotX)
    expect(modelKeyFor(ACCOUNT, connX)).toBe('sk-fresh-X')
    expect(modelKeyFor(ACCOUNT, connY)).toBeNull()
  })

  it('P4R8-4: failed saveModelKey readback seeing another tab replacement never deletes or tombstones that replacement', async () => {
    const slotX = modelKeyStorageSlot(ACCOUNT, ID)
    expect(saveModelKey(ACCOUNT, connection, 'sk-existing-X')).toBe(true)

    vi.resetModules()
    const tabB = await import('./modelKeyStore')

    const origSetItem = Storage.prototype.setItem
    let raced = false
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      origSetItem.call(this, k, v)
      // Simulate Tab B committing and verifying its own replacement right before Tab A reads back!
      if (!raced && k === slotX && v.includes('sk-tab-a-replacement')) {
        raced = true
        expect(tabB.saveModelKey(ACCOUNT, connection, 'sk-tab-b-winner')).toBe(true)
      }
    })
    try {
      expect(saveModelKeyDetailed(ACCOUNT, connection, 'sk-tab-a-replacement')).toBe('superseded')
    } finally {
      setSpy.mockRestore()
    }
    expect(raced).toBe(true)
    // Tab B's replacement MUST stay intact in storage, unsuppressed, with zero tombstone written!
    expect(localStorage.getItem(slotX)).toContain('sk-tab-b-winner')
    expect(isModelKeySuppressed(ACCOUNT, ID)).toBe(false)
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-tab-b-winner')
    expect(tabB.modelKeyFor(ACCOUNT, connection)).toBe('sk-tab-b-winner')
  })

  it('P4R8-5: saving an unrelated credential Y never migrates or resurrects a legacy v1 credential X deleted by another tab', async () => {
    const ID_X = ID
    const ID_Y = '22222222-2222-4222-8222-222222222222'
    const connX = connection
    const connY = { ...connection, id: ID_Y, baseUrl: BASE_B }
    const slotX = modelKeyStorageSlot(ACCOUNT, ID_X)
    const legacyKey = `free.modelKeys.v1:${ACCOUNT}`

    // Seed legacy v1 blob holding X only.
    localStorage.setItem(
      legacyKey,
      JSON.stringify({
        [ID_X]: { provider: 'openai-compatible', baseUrl: BASE_A, key: 'sk-legacy-X' },
      }),
    )

    vi.resetModules()
    const tabB = await import('./modelKeyStore')

    // Interleave Tab B deleting legacy X (writing v2 tombstone) during Tab A's saveModelKey(Y).
    const origGetItem = Storage.prototype.getItem
    let deletedByTabB = false
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      const value = origGetItem.call(this, k)
      if (!deletedByTabB && k === slotX) {
        deletedByTabB = true
        expect(tabB.removeModelKey(ACCOUNT, ID_X)).toBe(true)
      }
      return value
    })
    try {
      expect(saveModelKey(ACCOUNT, connY, 'sk-new-Y')).toBe(true)
    } finally {
      getSpy.mockRestore()
    }
    // Even if Tab B deletes X right after saveModelKey(Y), saveModelKey(Y) MUST NEVER write to slotX!
    if (!deletedByTabB) expect(tabB.removeModelKey(ACCOUNT, ID_X)).toBe(true)
    expect(localStorage.getItem(slotX)).not.toContain('sk-legacy-X')
    expect(JSON.parse(localStorage.getItem(slotX)!)).toMatchObject({ kind: 'tombstone' })
    expect(modelKeyFor(ACCOUNT, connX)).toBeNull()
    expect(tabB.modelKeyFor(ACCOUNT, connX)).toBeNull()
    expect(modelKeyFor(ACCOUNT, connY)).toBe('sk-new-Y')
  })

  it('unreadable-storage removal reconciliation uses revision order so a same-ms replacement by another tab survives', () => {
    const fixedNow = 1_766_060_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const slot = modelKeyStorageSlot(ACCOUNT, ID)

    // Tab A fails to remove while storage is completely unreadable (observedRev & observedRaw both null).
    const getThrow = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage offline')
    })
    const setThrow = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage offline')
    })
    const remThrow = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage offline')
    })
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
    } finally {
      getThrow.mockRestore()
      setThrow.mockRestore()
      remThrow.mockRestore()
    }

    // In the exact same millisecond, Tab B writes a strictly newer revision (counter 1 > 0) directly to storage.
    const sameMsNewerRev = `${String(fixedNow).padStart(15, '0')}:000000000001:tabb`
    localStorage.setItem(
      slot,
      JSON.stringify({ kind: 'key', provider: 'openai-compatible', baseUrl: BASE_A, key: 'sk-same-ms-winner', rev: sameMsNewerRev }),
    )

    // When storage recovers in Tab A, reconciliation must recognize Tab B's higher revision as superseded and keep it.
    const result = reconcilePendingKeyRemovals(ACCOUNT)
    expect(result.superseded).toEqual([ID])
    expect(result.reconciled).toEqual([])
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-same-ms-winner')
  })

  it('H4: concurrent cross-tab write committed between Tab A read and setItem is NEVER overwritten (write or removal)', async () => {
    const slot = modelKeyStorageSlot(ACCOUNT, ID)
    expect(saveModelKey(ACCOUNT, connection, 'sk-rev-1')).toBe(true)

    vi.resetModules()
    const tabB = await import('./modelKeyStore')

    // Interleave Tab B committing rev 3 between Tab A's initial read (rev 1) and Tab A's writeSingleV2Outcome pre-check.
    const origGetItem = Storage.prototype.getItem
    let tabBCommitted = false
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      const value = origGetItem.call(this, k)
      if (!tabBCommitted && k === slot) {
        tabBCommitted = true
        expect(tabB.saveModelKey(ACCOUNT, connection, 'sk-rev-3-winner')).toBe(true)
      }
      return value
    })
    try {
      expect(saveModelKeyDetailed(ACCOUNT, connection, 'sk-rev-2-stale')).toBe('superseded')
    } finally {
      spy.mockRestore()
    }
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-rev-3-winner')
    expect(tabB.modelKeyFor(ACCOUNT, connection)).toBe('sk-rev-3-winner')

    // Same interleaving on a stale removal: Tab B saves rev 4 between Tab A's read and removeModelKey's write.
    let tabBReplacedAgain = false
    const removeSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      const value = origGetItem.call(this, k)
      if (!tabBReplacedAgain && k === slot) {
        tabBReplacedAgain = true
        expect(tabB.saveModelKey(ACCOUNT, connection, 'sk-rev-4-winner')).toBe(true)
      }
      return value
    })
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    } finally {
      removeSpy.mockRestore()
    }
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-rev-4-winner')
  })

  it('H4: withModelKeyLock serializes same-millisecond writers so both observe strictly increasing revisions', async () => {
    const fixedNow = 1_766_070_000_000
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    const { saveModelKeyDetailedLocked } = await import('./modelKeyStore')
    const [r1, r2] = await Promise.all([
      saveModelKeyDetailedLocked(ACCOUNT, connection, 'sk-first'),
      saveModelKeyDetailedLocked(ACCOUNT, connection, 'sk-second'),
    ])
    expect(r1).toBe('saved')
    expect(r2).toBe('saved')
    expect(modelKeyFor(ACCOUNT, connection)).toBe('sk-second')
    const stored = JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)
    expect(stored.rev).toMatch(new RegExp(`^0*${fixedNow}:0*1:`))
  })

  it('H5: replacing and removing X from a legacy v1 blob with X+Y removes X from v1 while preserving Y', () => {
    const ID_X = ID
    const ID_Y = '22222222-2222-4222-8222-222222222222'
    const connX = connection
    const connY = { ...connection, id: ID_Y, baseUrl: BASE_B }
    const legacyKey = `free.modelKeys.v1:${ACCOUNT}`
    localStorage.setItem(
      legacyKey,
      JSON.stringify({
        [ID_X]: { provider: 'openai-compatible', baseUrl: BASE_A, key: 'sk-old-X' },
        [ID_Y]: { provider: 'openai-compatible', baseUrl: BASE_B, key: 'sk-old-Y' },
      }),
    )

    // Replace X -> creates v2 slot for X AND removes X from v1 blob while leaving Y intact!
    expect(saveModelKey(ACCOUNT, connX, 'sk-new-X')).toBe(true)
    const afterReplace = JSON.parse(localStorage.getItem(legacyKey)!)
    expect(afterReplace).toEqual({
      [ID_Y]: { provider: 'openai-compatible', baseUrl: BASE_B, key: 'sk-old-Y' },
    })
    expect(localStorage.getItem(legacyKey)).not.toContain('sk-old-X')

    // Even if X's legacy entry somehow still existed alongside a v2 record (e.g. from older client),
    // removing X MUST scrub X from the legacy v1 blob too while keeping Y intact!
    localStorage.setItem(
      legacyKey,
      JSON.stringify({
        [ID_X]: { provider: 'openai-compatible', baseUrl: BASE_A, key: 'sk-old-X-residual' },
        [ID_Y]: { provider: 'openai-compatible', baseUrl: BASE_B, key: 'sk-old-Y' },
      }),
    )
    expect(removeModelKey(ACCOUNT, ID_X)).toBe(true)
    const afterRemove = JSON.parse(localStorage.getItem(legacyKey)!)
    expect(afterRemove).toEqual({
      [ID_Y]: { provider: 'openai-compatible', baseUrl: BASE_B, key: 'sk-old-Y' },
    })
    expect(localStorage.getItem(legacyKey)).not.toContain('sk-old-X-residual')
    expect(modelKeyFor(ACCOUNT, connX)).toBeNull()
    expect(modelKeyFor(ACCOUNT, connY)).toBe('sk-old-Y')
  })

  it('M5: failed clearModelKeys persists a clear-pending marker that suppresses surviving keys after module reload', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-pre-signout')).toBe(true)
    const remThrow = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage locked')
    })
    try {
      expect(clearModelKeys(ACCOUNT)).toBe(false)
    } finally {
      remThrow.mockRestore()
    }
    // Simulate full-page sign-out navigation destroying in-memory module state!
    vi.resetModules()
    const reloaded = await import('./modelKeyStore')
    // Surviving key in localStorage MUST be suppressed (not automatically resubmitted on next login).
    expect(reloaded.storedModelKeys(ACCOUNT)).toEqual({})
    // Once reconciled after storage recovers, the surviving key is tombstoned and the marker is cleared.
    const rec = reloaded.reconcilePendingKeyRemovals(ACCOUNT)
    expect(rec.reconciled).toEqual([ID])
    expect(reloaded.storedModelKeys(ACCOUNT)).toEqual({})
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)).toMatchObject({ kind: 'tombstone' })
  })
})
