import { afterEach, expect, it, vi } from 'vitest'
import { durableRequest, readDurable, readDurableHistory } from './durableExtractionApi'
import type { DurablePage } from 'extraction/durable-types'

vi.mock('./auth/authenticatedFetch', () => ({
  authenticatedFetch: (...args: Parameters<typeof fetch>) => fetch(...args),
}))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('rereads an assessed page at the same results and decision versions and pins its next page', async () => {
  const head = {status:'COMPLETED',controlVersion:0,snapshotVersion:1,feedbackVersion:2,assessmentVersion:3}
  const previous = {...head, assessmentVersion:0, values:[], next:null} as unknown as DurablePage
  const next = {snapshotVersion:1,feedbackVersion:2,assessmentVersion:3,offset:500,limit:500}
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json({...head, values:[{id:'one'}], next}))
    .mockResolvedValueOnce(Response.json({...head, values:[{id:'two'}], next:null}))
  vi.stubGlobal('fetch', fetcher)
  const {page} = await readDurable('extraction', undefined, previous)
  expect(page?.values.map(value => value.id)).toEqual(['one','two'])
  expect(fetcher.mock.calls.slice(1).every(([url]) => new URL(url, 'http://localhost').searchParams.get('assessmentVersion') === '3')).toBe(true)
})

it('rereads when latestFinalization changes at identical versions or forcePage is requested', async () => {
  const head = { status: 'COMPLETED', controlVersion: 0, snapshotVersion: 3, feedbackVersion: 11, assessmentVersion: 0, latestFinalization: { id: 'final-1', feedbackVersion: 11 } }
  const previous = { snapshotVersion: 3, feedbackVersion: 11, assessmentVersion: 0, finalization: null, review: null, values: [], next: null } as unknown as DurablePage
  const finalized = { ...previous, finalization: { id: 'final-1', snapshotVersion: 3, feedbackVersion: 11, createdAt: '2026-11-30T15:00:00.000Z' } }
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json(finalized))
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json({ status: 'COMPLETED', controlVersion: 0, snapshotVersion: 3, feedbackVersion: 11 }))
    .mockResolvedValueOnce(Response.json(finalized))
  vi.stubGlobal('fetch', fetcher)

  const changed = await readDurable('extraction', undefined, previous)
  expect(changed.page?.finalization?.id).toBe('final-1')
  expect(fetcher).toHaveBeenCalledTimes(2)

  const cached = await readDurable('extraction', undefined, changed.page)
  expect(cached.page).toBe(changed.page)
  expect(fetcher).toHaveBeenCalledTimes(3)

  const forced = await readDurable('extraction', undefined, previous, true, undefined, true)
  expect(forced.page?.finalization?.id).toBe('final-1')
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('retries a history download interrupted after HTTP 200 and returns only the complete response', async () => {
  vi.useFakeTimers()
  const interrupted = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{"snapshots":'))
    controller.error(new TypeError('Failed to fetch'))
  } }), { status: 200 })
  const fetcher = vi.fn().mockResolvedValueOnce(interrupted).mockResolvedValueOnce(Response.json({ snapshots: [] }))
  vi.stubGlobal('fetch', fetcher)
  const reading = readDurableHistory('extraction').then(value => ({ value }), error => ({ error }))
  await vi.runAllTimersAsync()
  expect(await reading).toEqual({ value: { snapshots: [] } })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher.mock.calls[0]).toEqual(fetcher.mock.calls[1])
})

it('does not replay writes when the connection fails', async () => {
  const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
  vi.stubGlobal('fetch', fetcher)
  await expect(durableRequest('/api/extractions/extraction/durable/finalize', { snapshotVersion: 1 })).rejects.toThrow('Failed to fetch')
  expect(fetcher).toHaveBeenCalledOnce()
})

it('limits failed reads to three attempts with increasing delays', async () => {
  vi.useFakeTimers()
  const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
  vi.stubGlobal('fetch', fetcher)
  const reading = readDurableHistory('extraction').catch(error => error)
  await vi.advanceTimersByTimeAsync(999)
  expect(fetcher).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetcher).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1999)
  expect(fetcher).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(await reading).toBeInstanceOf(TypeError)
})

it.each([401, 403, 500])('does not retry an HTTP %s error', async (status) => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ error: { message: 'Request refused' } }, { status }))
  vi.stubGlobal('fetch', fetcher)
  await expect(readDurableHistory('extraction')).rejects.toThrow('Request refused')
  expect(fetcher).toHaveBeenCalledOnce()
})

it('does not retry malformed JSON', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response('{'))
  vi.stubGlobal('fetch', fetcher)
  await expect(readDurableHistory('extraction')).rejects.toThrow(SyntaxError)
  expect(fetcher).toHaveBeenCalledOnce()
})

it('cancels backoff when a read is aborted', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
  vi.stubGlobal('fetch', fetcher)
  const reading = readDurableHistory('extraction', controller.signal).catch(error => error)
  await vi.advanceTimersByTimeAsync(0)
  controller.abort()
  await vi.runAllTimersAsync()
  expect((await reading).name).toBe('AbortError')
  expect(fetcher).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
