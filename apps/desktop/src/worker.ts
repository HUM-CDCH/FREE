import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Job, Packet, Queue } from './queue.ts'
import type { Source } from './library.ts'

import { isUnbilledFailure, type Request } from './transport.ts'
type Ask = (request: Request & {key:string}, signal: AbortSignal) => Promise<Packet['answers'][string]>
type Frame = { snapshot: Packet['snapshot']; pending: (Request & {key:string})[]; done: boolean; rejected: string[]; truncated: string[] }
const failures = new Set([
  'credential_missing', 'connection_changed', 'connection_missing', 'keyring_unavailable',
  'provider_unavailable', 'model_not_found', 'credential_rejected', 'incompatible_schema',
  'invalid_answer', 'invalid_budget', 'context_exceeded', 'stale_source', 'reader_failed',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target',
  'codex_unsafe_path', 'codex_platform_blocked',
])

function frame(line: Buffer, answers: Packet['answers'], generation: string): Frame {
  const { snapshot, pending, done, error, rejected = [], truncated = [] } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
  if (error) throw Error(error)
  if (!Array.isArray(rejected) || rejected.length > 4 || !Array.isArray(truncated) || !Array.isArray(pending) || done !== !pending.length ||
      !Array.isArray(snapshot?.values) || !Array.isArray(snapshot.records) || snapshot.coverage?.sourceGeneration !== generation ||
      typeof snapshot.coverage.processingComplete !== 'boolean' ||
      !done && snapshot.coverage.processingComplete ||
      (!done || snapshot.coverage.processingComplete) && truncated.length > 0) throw Error('reader_failed')
  const keys = new Set<string>()
  for (const p of pending) {
    if (!p || typeof p.key !== 'string' || !/^[a-f0-9]{64}$/.test(p.key) || keys.has(p.key) ||
        Object.hasOwn(answers, p.key) !== rejected.includes(p.key) ||
        typeof p.stage !== 'string' || typeof p.system !== 'string' || typeof p.user !== 'string' ||
        !p.schema || typeof p.schema !== 'object' || Array.isArray(p.schema) ||
        !Number.isSafeInteger(p.max_tokens) || p.max_tokens < 1) throw Error('reader_failed')
    keys.add(p.key)
  }
  if (rejected.some(key => !keys.has(key))) throw Error('reader_failed')
  if (truncated.some(key => typeof key !== 'string' || !Object.hasOwn(answers, key) || answers[key]?.finish !== 'length'))
    throw Error('reader_failed')
  return { snapshot, pending, done, rejected, truncated }
}

export const EXTRACT_INFERENCE_TIMEOUT_MS = 300_000
export type StartOptions = { inferenceTimeoutMs?: number }

export function start(q: Queue, job: Job, source: Source, authorize: () => Promise<Ask>, child: ChildProcessWithoutNullStreams,
  validate: (job: Job, packet: Packet) => void, options?: StartOptions) {
  const inferenceTimeoutMs = options?.inferenceTimeoutMs ?? EXTRACT_INFERENCE_TIMEOUT_MS
  const abort = new AbortController()
  const closed = new Promise<void>(resolve => child.once('close', () => { abort.abort(); resolve() }))
  const output = child.stdout[Symbol.asyncIterator]()
  const { id, inputs } = job
  const concurrency = inputs.strategy === 'CATALOG' ? Math.min(4, Math.max(1, Number(inputs.catalogConcurrency) || 1)) : 1
  const missing = Array.isArray(inputs.incompletePages) && inputs.incompletePages.length > 0
  let cursor = job, sequence = 0, draining = false, unsaved = false

  function kill() {
    abort.abort()
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }
  child.once('error', kill)
  child.stdin.on('error', kill)
  child.stdout.on('error', kill)
  child.stderr.on('error', kill).resume()

  function intent() {
    const head = q.get(id)
    if (head.state === 'running' && head.attempt === job.attempt && head.epoch === job.epoch &&
        head.version === cursor.version && head.inputs.selectionId === inputs.selectionId) return head.intent
  }

  function save<T>(operation: () => T) {
    try { return operation() }
    catch {
      unsaved = true
      throw Error('save_failed')
    }
  }

  async function exchange(message: unknown, answers: Packet['answers']) {
    const chunks: Buffer[] = []
    let bytes = 0
    // This watchdog covers only the local reader, never model inference.
    const timeout = setTimeout(kill, 120_000)
    try {
      if (child.stdout.readableLength) throw Error('reader_failed')
      child.stdin.write(JSON.stringify(message) + '\n')
      for (;;) {
        const { done, value } = await output.next()
        if (done || (bytes += value.length) > 128 * 1024 * 1024) throw Error('reader_failed')
        timeout.refresh()
        chunks.push(value)
        const newline = value.indexOf(10)
        if (newline < 0) continue
        if (newline !== value.length - 1) throw Error('reader_failed')
        return frame(Buffer.concat(chunks, bytes), answers, inputs.generation)
      }
    } finally { clearTimeout(timeout) }
  }

  async function run() {
    if (intent() !== 'RUN') return
    let answers = job.version && q.selectionAt(id, job.version) === inputs.selectionId
      ? q.latest(id, job.version)!.answers : {}
    let message: unknown = { inputs, directory: source.runDir, pdf: source.pdf, answers }
    const answered = new Map<string, string>()
    let failure: string | undefined
    for (;;) {
      const { snapshot, pending, done, rejected, truncated } = await exchange(message, answers)
      const command = intent()
      if (!command || command === 'STOP') return
      for (const key of rejected) {
        if (!answered.delete(key) || !answered.size) throw Error('reader_failed')
        delete answers[key]
        failure ??= 'invalid_answer'
      }
      const readerComplete = snapshot.coverage.processingComplete
      const complete = done && !missing && readerComplete && command === 'RUN' && !failure
      if (done || answered.size) {
        if (!complete) {
          snapshot.coverage.processingComplete = false
          snapshot.coverage.incomplete = true
          delete snapshot.coverage.finalizedAttempt
          if (done && !readerComplete && command === 'RUN' && !missing) {
            // Drop only reader-identified unrecovered truncated leaves so Retry re-asks them
            // without wiping subdivided parents or anything on Pause / incomplete-source stops.
            for (const key of truncated) delete answers[key]
          }
        }
        const packet = { snapshot, answers }
        validate(cursor, packet)
        const ack = save(() => q.publish(cursor, ++sequence, packet, complete, [...answered.values()]))
        cursor = { ...cursor, version: ack.version }
      }
      draining = false
      if (complete || command === 'PAUSE') return
      if (failure) return failure
      if (done) return missing ? 'source_incomplete' : 'incomplete'

      // Independent requests share one publication. A failing peer must not discard a valid reply.
      draining = true
      const replies: Packet['answers'] = Object.create(null)
      answered.clear()
      await Promise.all(pending.slice(0, concurrency).map(async request => {
        const call = randomUUID()
        let called = false
        let timedOut = false
        try {
          if (unsaved || abort.signal.aborted || intent() !== 'RUN') return
          const ask = await authorize()
          if (unsaved || abort.signal.aborted || intent() !== 'RUN') return
          save(() => q.calling(cursor, call))
          called = true
          const timeout = new AbortController()
          const timer = setTimeout(() => timeout.abort(), inferenceTimeoutMs)
          timer.unref()
          let response: Packet['answers'][string]
          try {
            response = await ask(request, AbortSignal.any([abort.signal, timeout.signal]))
          } catch (error) {
            timedOut = timeout.signal.aborted && !abort.signal.aborted
            throw error
          } finally {
            clearTimeout(timer)
          }
          const { text, inputTokens, outputTokens, finish } = response
          if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
              !Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > request.max_tokens)
            throw Error('invalid_answer')
          if (finish === 'length') {
            if (text !== '') throw Error('invalid_answer')
            replies[request.key] = { text: '', inputTokens, outputTokens, finish: 'length' }
          } else if (finish === undefined) {
            const parsed = typeof text === 'string' && JSON.parse(text)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
              throw Error('invalid_answer')
            replies[request.key] = { text, inputTokens, outputTokens }
          } else {
            throw Error('invalid_answer')
          }
          answered.set(request.key, call)
        } catch (error) {
          if (called && !timedOut && isUnbilledFailure(error) && !unsaved) {
            try {
              const active = intent()
              if (active && active !== 'STOP') q.answered(cursor, call)
            } catch { /* Attempt lost its lease or became inactive. */ }
          }
          failure ??= timedOut ? 'provider_unavailable' :
            error instanceof SyntaxError ? 'invalid_answer' :
            error instanceof Error && failures.has(error.message) ? error.message : 'provider_unavailable'
        }
      }))
      const active = intent()
      if (abort.signal.aborted || !answered.size || !active || active === 'STOP') return failure
      answers = { ...answers, ...replies }
      message = replies
    }
  }

  const finished = (async () => {
    let reason
    try { reason = await run() }
    catch (error) {
      reason = error instanceof Error && failures.has(error.message) ? error.message : 'reader_failed'
    } finally {
      child.stdin.end()
      const timeout = setTimeout(kill, 500)
      await closed
      clearTimeout(timeout)
    }
    try {
      const active = intent()
      if (active) q.finish(cursor, unsaved ? 'save_failed' : active === 'RUN' ? reason : undefined)
    } catch { unsaved = true }
    if (unsaved) throw Error('save_failed')
  })()

  return { finished, control(command: 'PAUSE' | 'STOP') {
    if (command === 'STOP' || !draining) kill()
  } }
}
