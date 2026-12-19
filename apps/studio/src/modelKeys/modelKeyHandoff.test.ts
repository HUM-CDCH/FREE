// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createModelKeyCache, type ModelKeyCache } from '../../api/_model_keys'
import { modelKeysRequestSchema } from '../../shared/modelKeys.contract'

const request = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>())
vi.mock('../auth/authenticatedFetch', () => ({
  authenticatedFetch: (input: string, init?: RequestInit) => request(input, init),
}))
vi.mock('@dbos-inc/dbos-sdk', () => ({ DBOS: {} }))

const ACCOUNT = '10000000-0000-4000-8000-000000000001'
const ID = '11111111-1111-4111-8111-111111111111'
const SECOND_ID = '22222222-2222-4222-8222-222222222222'
const REMOVED_ID = '33333333-3333-4333-8333-333333333333'
const connection = { id: ID, provider: 'openai-compatible', baseUrl: 'https://a.example/v1' } as const

let sendModelKeys: typeof import('./modelKeyHandoff').sendModelKeys
let setModelKeyAccount: typeof import('./modelKeyHandoff').setModelKeyAccount
let ensureModelKeysSent: typeof import('./modelKeyHandoff').ensureModelKeysSent
let saveModelKey: typeof import('./modelKeyStore').saveModelKey
let removeModelKey: typeof import('./modelKeyStore').removeModelKey
let clearModelKeys: typeof import('./modelKeyStore').clearModelKeys
let modelKeyStorageSlot: typeof import('./modelKeyStore').modelKeyStorageSlot

beforeEach(async () => {
  // The handoff keeps its pending removals and in-flight request in module state; each test gets a fresh module pair.
  vi.resetModules()
  ;({ saveModelKey, removeModelKey, clearModelKeys, modelKeyStorageSlot } = await import('./modelKeyStore'))
  ;({ sendModelKeys, setModelKeyAccount, ensureModelKeysSent } = await import('./modelKeyHandoff'))
  request.mockReset()
  request.mockImplementation(async () => Response.json({ accepted: [] }))
})

afterEach(() => {
  vi.restoreAllMocks()
  clearModelKeys(ACCOUNT)
  localStorage.clear()
})

function sentBody(call: number) {
  const [input, init] = request.mock.calls[call]!
  expect(input).toBe('/api/model-keys')
  expect(init).toMatchObject({ method: 'PUT', headers: { 'content-type': 'application/json' } })
  return modelKeysRequestSchema.parse(JSON.parse(String(init!.body)))
}

describe('sendModelKeys', () => {
  it('sends every stored key with its address, and null for each removed ID', async () => {
    saveModelKey(ACCOUNT, connection, 'sk-test-first')
    saveModelKey(ACCOUNT, { ...connection, id: SECOND_ID, provider: 'vllm', baseUrl: 'http://vllm:8000/v1' }, 'sk-test-second')

    await sendModelKeys(ACCOUNT, [REMOVED_ID])

    expect(request).toHaveBeenCalledOnce()
    expect(sentBody(0)).toEqual({
      account: ACCOUNT,
      keys: {
        [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-test-first' },
        [SECOND_ID]: { provider: 'vllm', baseUrl: 'http://vllm:8000/v1', key: 'sk-test-second' },
        [REMOVED_ID]: null,
      },
      revisions: {
        [ID]: expect.stringMatching(/^\d+:\d+:/),
        [SECOND_ID]: expect.stringMatching(/^\d+:\d+:/),
      },
    })
  })

  it('sends nothing when the account has no keys and nothing was removed', async () => {
    await sendModelKeys(ACCOUNT)

    expect(request).not.toHaveBeenCalled()
  })

  it('concurrent calls share one request and a call during it sends once more afterwards', async () => {
    saveModelKey(ACCOUNT, connection, 'sk-test-first')
    const first = Promise.withResolvers<Response>()
    request.mockImplementationOnce(() => first.promise)

    const running = sendModelKeys(ACCOUNT)
    saveModelKey(ACCOUNT, { ...connection, id: SECOND_ID }, 'sk-test-second')
    const during = sendModelKeys(ACCOUNT, [REMOVED_ID])
    const alsoDuring = sendModelKeys(ACCOUNT)
    expect(request).toHaveBeenCalledOnce()
    expect(alsoDuring).toBe(during)

    first.resolve(Response.json({ accepted: [ID] }))
    await Promise.all([running, during, alsoDuring])

    expect(request).toHaveBeenCalledTimes(2)
    expect(Object.keys(sentBody(0).keys)).toEqual([ID])
    expect(sentBody(1).keys).toEqual({
      [REMOVED_ID]: null,
      [ID]: expect.objectContaining({ key: 'sk-test-first' }),
      [SECOND_ID]: expect.objectContaining({ key: 'sk-test-second' }),
    })
  })

  it('a failed request resolves, and its removals are sent with the next call', async () => {
    request.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(sendModelKeys(ACCOUNT, [REMOVED_ID])).resolves.toBeUndefined()

    request.mockResolvedValueOnce(Response.json({ error: { code: 'unexpected_failure' } }, { status: 500 }))
    await expect(sendModelKeys(ACCOUNT)).resolves.toBeUndefined()

    await sendModelKeys(ACCOUNT)
    await sendModelKeys(ACCOUNT)

    expect(request).toHaveBeenCalledTimes(3)
    for (const call of [0, 1, 2]) expect(sentBody(call).keys).toEqual({ [REMOVED_ID]: null })
  })

  it('P4R4-8: failed browser removal never lets stale localStorage overwrite the null removal instruction', async () => {
    saveModelKey(ACCOUNT, connection, 'sk-key-A')
    saveModelKey(ACCOUNT, { ...connection, id: SECOND_ID, provider: 'vllm', baseUrl: 'http://vllm:8000/v1' }, 'sk-key-B')
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      await sendModelKeys(ACCOUNT, [ID])
      expect(request).toHaveBeenCalledOnce()
      expect(sentBody(0).keys).toEqual({
        [ID]: null,
        [SECOND_ID]: { provider: 'vllm', baseUrl: 'http://vllm:8000/v1', key: 'sk-key-B' },
      })
    } finally {
      noopSet.mockRestore()
    }
  })

  it('P4R5-5: removing a key while storage throws on reads & writes never resurrects the key on later handoffs after storage recovers', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-key-A')).toBe(true)

    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage temporarily blocked.', 'SecurityError')
    })
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      await sendModelKeys(ACCOUNT, [ID])
      expect(request).toHaveBeenCalledOnce()
      expect(sentBody(0).keys).toEqual({ [ID]: null })
    } finally {
      storageSpy.mockRestore()
    }

    // Storage access recovers with sk-key-A still present on disk; subsequent model operations reconcile to a
    // tombstone and propagate that null tombstone revision (P4R8-6), NEVER resending sk-key-A!
    expect(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))).toContain('sk-key-A')
    setModelKeyAccount(ACCOUNT)
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({ [ID]: null })
    expect(sentBody(1).revisions?.[ID]).toMatch(/^\d+:\d+:/)
    // Once reconciled and propagated, subsequent calls send nothing further.
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('P4R5-14: an older failed removal handoff never requeues over a newer verified replacement credential', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-original')).toBe(true)

    // 1. Remove A while its server handoff request is held in flight.
    expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    const removalDeferred = Promise.withResolvers<Response>()
    request.mockImplementationOnce(() => removalDeferred.promise)
    const pendingRemovalHandoff = sendModelKeys(ACCOUNT, [ID])
    expect(request).toHaveBeenCalledOnce()
    expect(sentBody(0).keys).toEqual({ [ID]: null })

    // 2. While the removal handoff is still pending, save a verified replacement key and start Chat.
    expect(saveModelKey(ACCOUNT, connection, 'sk-replacement')).toBe(true)
    const replacementHandoff = sendModelKeys(ACCOUNT, [])
    setModelKeyAccount(ACCOUNT)
    const chatHandoff = ensureModelKeysSent()
    expect(chatHandoff).toBe(replacementHandoff)

    // 3. Fail the original removal request!
    removalDeferred.resolve(Response.json({ error: { code: 'unexpected_failure' } }, { status: 500 }))
    await Promise.all([pendingRemovalHandoff, replacementHandoff, chatHandoff])

    // 4. Follow-up handoff MUST send the verified replacement key, NEVER null again!
    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-replacement' },
    })
  })

  it('P4R5-14: a previously failed queued removal is dropped once a verified replacement key is saved', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-original')).toBe(true)
    expect(removeModelKey(ACCOUNT, ID)).toBe(true)

    // Removal handoff fails and remains queued in pendingRemovals.
    request.mockRejectedValueOnce(new TypeError('Offline'))
    await sendModelKeys(ACCOUNT, [ID])
    expect(sentBody(0).keys).toEqual({ [ID]: null })

    // User replaces the key with a verified save before the next handoff.
    expect(saveModelKey(ACCOUNT, connection, 'sk-replaced-after-offline')).toBe(true)
    await sendModelKeys(ACCOUNT)

    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-replaced-after-offline' },
    })
  })

  it('P4R6-10: an older failed removal in Tab A never erases a newer verified replacement saved in Tab B', async () => {
    // Tab A uses this test's fresh module pair (`saveModelKey`, `removeModelKey`, `sendModelKeys`, `ensureModelKeysSent`).
    expect(saveModelKey(ACCOUNT, connection, 'sk-original-A')).toBe(true)

    // 1. Tab A removes X and its PUT /api/model-keys { X: null } fails (remains queued in Tab A).
    expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    request.mockResolvedValueOnce(Response.json({ error: { code: 'unexpected_failure' } }, { status: 500 }))
    await sendModelKeys(ACCOUNT, [ID])
    expect(request).toHaveBeenCalledTimes(1)
    expect(sentBody(0).keys).toEqual({ [ID]: null })

    // 2. Tab B (separate module instance sharing window.localStorage) saves a verified replacement for X and hands it off.
    vi.resetModules()
    const tabBStore = await import('./modelKeyStore')
    const tabBHandoff = await import('./modelKeyHandoff')
    expect(tabBStore.saveModelKey(ACCOUNT, connection, 'sk-tab-b-replacement')).toBe(true)
    await tabBHandoff.sendModelKeys(ACCOUNT)
    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-tab-b-replacement' },
    })

    // 3. Tab A starts Chat -> Tab A MUST discard its obsolete removal and hand off Tab B's replacement (NEVER null!).
    setModelKeyAccount(ACCOUNT)
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(3)
    expect(sentBody(2).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-tab-b-replacement' },
    })
  })

  it('P4R6-10: failed local removal + failed handoff in Tab A yields to Tab B re-saving even the identical key string', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-same-key')).toBe(true)

    // 1. Tab A fails local removal (read-only storage) AND fails handoff.
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    const noopRemove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {})
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      request.mockRejectedValueOnce(new TypeError('Offline'))
      await sendModelKeys(ACCOUNT, [ID])
      expect(sentBody(0).keys).toEqual({ [ID]: null })
    } finally {
      noopSet.mockRestore()
      noopRemove.mockRestore()
    }

    // 2. Tab B saves a verified replacement (same key string, new cross-tab meta token!) and hands it off.
    vi.resetModules()
    const tabBStore = await import('./modelKeyStore')
    const tabBHandoff = await import('./modelKeyHandoff')
    expect(tabBStore.saveModelKey(ACCOUNT, connection, 'sk-same-key')).toBe(true)
    await tabBHandoff.sendModelKeys(ACCOUNT)
    expect(sentBody(1).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-same-key' },
    })

    // 3. Tab A starts Chat -> sees Tab B's newer verified token, clears suppression & pending removal, sends key (NOT null)!
    setModelKeyAccount(ACCOUNT)
    await ensureModelKeysSent()
    expect(sentBody(2).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-same-key' },
    })
  })

  it('P4R7-8 (client): defers retrying a failed removal while storage is unreadable, then discards it once recovery shows Tab B replacement', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-original')).toBe(true)

    // 1. Tab A physically deletes X (writes tombstone), but server removal handoff fails.
    expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    request.mockResolvedValueOnce(Response.json({ error: { code: 'unexpected_failure' } }, { status: 500 }))
    await sendModelKeys(ACCOUNT, [ID])
    expect(request).toHaveBeenCalledTimes(1)
    expect(sentBody(0).keys).toEqual({ [ID]: null })
    expect(sentBody(0).revisions?.[ID]).toMatch(/^\d+:\d+:/)

    // 2. Tab B saves replacement X and hands it off to Studio cleanly.
    vi.resetModules()
    const tabBStore = await import('./modelKeyStore')
    const tabBHandoff = await import('./modelKeyHandoff')
    expect(tabBStore.saveModelKey(ACCOUNT, connection, 'sk-tab-b-replacement')).toBe(true)
    await tabBHandoff.sendModelKeys(ACCOUNT)
    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-tab-b-replacement' },
    })

    // 3. Browser storage becomes unreadable to Tab A; Tab A starts Chat -> MUST defer stale removal retry (NO X: null)!
    const storageSpy = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage temporarily inaccessible.', 'SecurityError')
    })
    try {
      setModelKeyAccount(ACCOUNT)
      await ensureModelKeysSent()
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      storageSpy.mockRestore()
    }

    // 4. Storage recovers -> Tab A checks revision, drops superseded removal permanently, and sends Tab B's replacement!
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(3)
    expect(sentBody(2).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-tab-b-replacement' },
    })
  })

  it('P4R8-6 (client): failed local removal allocates a strictly newer removalRev and propagates reconciled tombstone revision on recovery', async () => {
    expect(saveModelKey(ACCOUNT, connection, 'sk-original-r8')).toBe(true)
    const originalRev = (JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!) as { rev: string }).rev

    // 1. Local removal fails (setItem noop) -> handoff MUST carry a strictly newer removalRev > originalRev!
    const noopSet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {})
    try {
      expect(removeModelKey(ACCOUNT, ID)).toBe(false)
      await sendModelKeys(ACCOUNT, [ID])
    } finally {
      noopSet.mockRestore()
    }
    expect(request).toHaveBeenCalledTimes(1)
    expect(sentBody(0).keys).toEqual({ [ID]: null })
    const failedRemovalRev = sentBody(0).revisions?.[ID]
    expect(failedRemovalRev).toMatch(/^\d+:\d+:/)
    expect(failedRemovalRev).not.toBe(originalRev)
    expect(failedRemovalRev! > originalRev).toBe(true)

    // 2. Storage recovers -> next ensureModelKeysSent() reconciles storage to a newer tombstone AND propagates that tombstone revision to Studio!
    setModelKeyAccount(ACCOUNT)
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(2)
    expect(sentBody(1).keys).toEqual({ [ID]: null })
    const reconciledRev = sentBody(1).revisions?.[ID]
    expect(reconciledRev).toMatch(/^\d+:\d+:/)
    expect(reconciledRev! > failedRemovalRev!).toBe(true)
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)).toMatchObject({
      kind: 'tombstone',
      rev: reconciledRev,
    })
  })
})

/** Answers `PUT /api/model-keys` from Studio's own key cache, as `api/model_keys.ts` does for the account's connections. */
function answerFrom(cache: ModelKeyCache, gate: Promise<void> = Promise.resolve()) {
  return async (_input: string, init?: RequestInit) => {
    await gate
    const body = modelKeysRequestSchema.parse(JSON.parse(String(init!.body)))
    const handoff = cache.handoff(body.account)
    const accepted = Object.entries(body.keys).flatMap(([id, entry]) => {
      const revision = body.revisions?.[id]
      return (entry === null ? handoff.remove(id, revision) : handoff.put(id, entry, entry.key, revision)) ? [id] : []
    })
    return Response.json({ accepted })
  }
}

/** A page load: a fresh store and handoff that have read nothing yet, sharing this window's storage. */
async function openPage() {
  vi.resetModules()
  return { store: await import('./modelKeyStore'), handoff: await import('./modelKeyHandoff') }
}

function blockStorage() {
  return vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new DOMException('Storage blocked.', 'SecurityError')
  })
}

describe('removal handoffs against the revisions Studio holds', () => {
  // Revisions order by the browser clock: each step below happens a second after the one before.
  const at = (second: number) => vi.setSystemTime(Date.UTC(2026, 11, 18, 12, 0, second))
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    at(0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['a key removal', (page: Awaited<ReturnType<typeof openPage>>) => page.store.removeModelKey(ACCOUNT, ID)],
    [
      'a failed key replacement',
      (page: Awaited<ReturnType<typeof openPage>>) =>
        page.store.saveModelKeyDetailed(ACCOUNT, connection, 'sk-typed-replacement') === 'saved',
    ],
  ])("%s made while storage has been unreadable since the page loaded takes the key an earlier page handed over out of Studio's memory", async (_name, change) => {
    const studio = createModelKeyCache()
    request.mockImplementation(answerFrom(studio))
    expect(saveModelKey(ACCOUNT, connection, 'sk-earlier-page')).toBe(true)
    await sendModelKeys(ACCOUNT)
    expect(studio.read(ACCOUNT, connection)).toBe('sk-earlier-page')

    const page = await openPage()
    const storageSpy = blockStorage()
    at(1)
    try {
      expect(change(page)).toBe(false)
      await page.handoff.sendModelKeys(ACCOUNT, [ID])
      // A versioned removal: Studio refuses an unversioned one once it holds a versioned key (P4R8-8).
      expect(sentBody(1).keys).toEqual({ [ID]: null })
      expect(sentBody(1).revisions?.[ID]).toMatch(/^\d+:\d+:/)
      expect(studio.read(ACCOUNT, connection)).toBeNull()

      // The unverifiable removal is not retried while storage stays unreadable (P4R8-8).
      page.handoff.setModelKeyAccount(ACCOUNT)
      await page.handoff.ensureModelKeysSent()
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      storageSpy.mockRestore()
    }

    // The earlier page's request, still in flight, cannot put the removed key back.
    expect(studio.handoff(ACCOUNT).put(ID, connection, 'sk-earlier-page', sentBody(0).revisions![ID])).toBe(false)
    // Storage recovers: the store writes a newer tombstone over the old key and hands it over; Studio stays empty.
    at(2)
    await page.handoff.ensureModelKeysSent()
    expect(sentBody(2).keys).toEqual({ [ID]: null })
    expect(studio.read(ACCOUNT, connection)).toBeNull()
    expect(JSON.parse(localStorage.getItem(modelKeyStorageSlot(ACCOUNT, ID))!)).toMatchObject({ kind: 'tombstone' })
  })

  it('a removal made while storage was unreadable never erases a key saved after it in another tab, whichever request reaches Studio first', async () => {
    const studio = createModelKeyCache()
    request.mockImplementation(answerFrom(studio))
    expect(saveModelKey(ACCOUNT, connection, 'sk-earlier-page')).toBe(true)
    await sendModelKeys(ACCOUNT)

    // 1. Tab A, unable to read storage since it loaded, removes the key; its request is held in flight.
    const tabA = await openPage()
    const storageSpy = blockStorage()
    const held = Promise.withResolvers<void>()
    request.mockImplementationOnce(answerFrom(studio, held.promise))
    let tabARemoval: Promise<void>
    at(1)
    try {
      expect(tabA.store.removeModelKey(ACCOUNT, ID)).toBe(false)
      tabARemoval = tabA.handoff.sendModelKeys(ACCOUNT, [ID])
    } finally {
      storageSpy.mockRestore()
    }

    // 2. A second later Tab B saves a replacement and hands it over first.
    at(2)
    const tabB = await openPage()
    expect(tabB.store.saveModelKey(ACCOUNT, connection, 'sk-tab-b-replacement')).toBe(true)
    await tabB.handoff.sendModelKeys(ACCOUNT)
    expect(studio.read(ACCOUNT, connection)).toBe('sk-tab-b-replacement')

    // 3. Tab A's older removal arrives afterwards: Studio refuses it and keeps Tab B's key.
    held.resolve()
    await tabARemoval
    expect(sentBody(1).keys).toEqual({ [ID]: null })
    expect(studio.read(ACCOUNT, connection)).toBe('sk-tab-b-replacement')

    // 4. Tab A's storage is readable again: its removal is superseded, and it hands over Tab B's key, never null.
    tabA.handoff.setModelKeyAccount(ACCOUNT)
    await tabA.handoff.ensureModelKeysSent()
    expect(request).toHaveBeenCalledTimes(4)
    expect(sentBody(3).keys).toEqual({
      [ID]: { provider: 'openai-compatible', baseUrl: 'https://a.example/v1', key: 'sk-tab-b-replacement' },
    })
    expect(studio.read(ACCOUNT, connection)).toBe('sk-tab-b-replacement')
  })

  it('a removal for a connection this browser holds no key for stays unversioned and leaves a versioned key in Studio', async () => {
    const studio = createModelKeyCache()
    request.mockImplementation(answerFrom(studio))
    expect(studio.handoff(ACCOUNT).put(ID, connection, 'sk-other-browser', '001797600000000:000000000000:other')).toBe(true)

    expect(removeModelKey(ACCOUNT, ID)).toBe(true)
    await sendModelKeys(ACCOUNT, [ID])
    expect(sentBody(0)).toEqual({ account: ACCOUNT, keys: { [ID]: null } })
    expect(studio.read(ACCOUNT, connection)).toBe('sk-other-browser')
  })

  it('M4: sendModelKeysDetailed reports rejected updates and rebases behind-clock updates above authoritative server revision', async () => {
    const { sendModelKeysDetailed, lastModelKeyHandoffReport } = await import('./modelKeyHandoff')
    const futureServerRev = '009999999999999:000000000000:device1'
    expect(saveModelKey(ACCOUNT, connection, 'sk-device-2-behind-clock')).toBe(true)

    // 1. Passive resend without rebase surfaces the unaccepted / rejected conflict instead of reporting ok.
    request.mockResolvedValueOnce(Response.json({ accepted: [], rejected: { [ID]: futureServerRev } }))
    const passive = await sendModelKeysDetailed(ACCOUNT)
    expect(passive.ok).toBe(false)
    expect(passive.unaccepted).toContain(ID)
    expect(passive.rejected).toEqual({ [ID]: futureServerRev })
    expect(lastModelKeyHandoffReport(ACCOUNT)?.ok).toBe(false)

    // 2. Explicit Apply handoff with rebaseIds automatically rebases above serverRev and retries once!
    request
      .mockResolvedValueOnce(Response.json({ accepted: [], rejected: { [ID]: futureServerRev } }))
      .mockResolvedValueOnce(Response.json({ accepted: [ID] }))
    const rebased = await sendModelKeysDetailed(ACCOUNT, [], { rebaseIds: [ID] })
    expect(rebased.ok).toBe(true)
    expect(rebased.accepted).toEqual([ID])
    expect(rebased.rejected).toEqual({})
    expect(request).toHaveBeenCalledTimes(3)
    const retriedRev = sentBody(2).revisions?.[ID]
    expect(retriedRev).toBeDefined()
    expect(retriedRev! > futureServerRev).toBe(true)
  })
})

describe('ensureModelKeysSent', () => {
  it('ensureModelKeysSent does nothing before an account is set', async () => {
    saveModelKey(ACCOUNT, connection, 'sk-test-ensure')

    await expect(ensureModelKeysSent()).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()

    setModelKeyAccount(ACCOUNT)
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledOnce()
    expect(sentBody(0).account).toBe(ACCOUNT)

    setModelKeyAccount(null)
    await ensureModelKeysSent()
    expect(request).toHaveBeenCalledOnce()
  })

  it('resolves only once the handoff has answered', async () => {
    saveModelKey(ACCOUNT, connection, 'sk-test-ensure')
    setModelKeyAccount(ACCOUNT)
    const answer = Promise.withResolvers<Response>()
    request.mockImplementationOnce(() => answer.promise)
    let settled = false

    const sent = ensureModelKeysSent().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    answer.resolve(Response.json({ accepted: [ID] }))
    await sent
    expect(settled).toBe(true)
  })
})
