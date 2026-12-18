import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { LiveProgress, PlannedUnitProgress } from './durable.ts'
import type { Job, Packet, Queue } from './queue.ts'
import type { Source } from './library.ts'

import { isUnbilledFailure, type Request } from './transport.ts'
type PendingCall = Request & {
  key: string
  role?: 'fields' | 'reasoning'
  entryOrdinal?: number
  record?: number
  promptDigest?: string
  guidanceExamples?: unknown[]
  guidanceOmissions?: unknown[]
  budget?: Record<string, unknown>
}
type Ask = (request: PendingCall, signal: AbortSignal) => Promise<Packet['answers'][string]>
type Frame = {
  snapshot: Packet['snapshot']
  pending: PendingCall[]
  done: boolean
  rejected: string[]
  truncated: string[]
  progress?: LiveProgress
}
export type GuidanceItem = { id: string; candidate: Record<string, unknown>; included?: boolean }

function collectGuidanceStrings(value: unknown, out: string[], seen = new Set<object>()): void {
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectGuidanceStrings(item, out, seen)
    return
  }
  for (const entry of Object.values(value)) collectGuidanceStrings(entry, out, seen)
}

/** Drop any guidance item whose candidate contains a secret or auth URL before sending to a model. */
export async function screenGuidance(
  items: readonly GuidanceItem[],
  containsSensitiveIn: (texts: readonly string[]) => Promise<boolean>,
): Promise<GuidanceItem[]> {
  if (!items.length) return []
  const perItem = items.map(item => {
    const texts: string[] = []
    collectGuidanceStrings(item.candidate, texts)
    return { item, texts }
  })
  const allTexts = perItem.flatMap(entry => entry.texts)
  if (!allTexts.length || !(await containsSensitiveIn(allTexts))) return [...items]
  const safe: GuidanceItem[] = []
  for (const entry of perItem) {
    if (!entry.texts.length || !(await containsSensitiveIn(entry.texts))) {
      safe.push(entry.item)
    }
  }
  return safe
}
const failures = new Set([
  'credential_missing', 'connection_changed', 'connection_missing', 'keyring_unavailable',
  'provider_unavailable', 'model_not_found', 'credential_rejected', 'incompatible_schema',
  'invalid_answer', 'invalid_budget', 'context_exceeded', 'stale_source', 'reader_failed',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target',
  'codex_unsafe_path', 'codex_platform_blocked', 'claude_not_installed',
])

function frame(line: Buffer, answers: Packet['answers'], generation: string): Frame {
  const {
    snapshot, pending, done, error, rejected = [], truncated = [],
    discovery, reading, recordsFinal, plannedUnits,
  } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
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
        !Number.isSafeInteger(p.max_tokens) || p.max_tokens < 1 ||
        (p.role !== undefined && p.role !== 'fields' && p.role !== 'reasoning') ||
        (p.entryOrdinal !== undefined && (!Number.isSafeInteger(p.entryOrdinal) || p.entryOrdinal < 0)) ||
        (p.record !== undefined && (!Number.isSafeInteger(p.record) || p.record < 0)) ||
        (p.promptDigest !== undefined && (typeof p.promptDigest !== 'string' || !/^[a-f0-9]{64}$/.test(p.promptDigest))) ||
        (p.guidanceExamples !== undefined && !Array.isArray(p.guidanceExamples)) ||
        (p.guidanceOmissions !== undefined && !Array.isArray(p.guidanceOmissions)) ||
        (p.budget !== undefined && (!p.budget || typeof p.budget !== 'object' || Array.isArray(p.budget)))) throw Error('reader_failed')
    keys.add(p.key)
  }
  if (rejected.some(key => !keys.has(key))) throw Error('reader_failed')
  if (truncated.some(key => typeof key !== 'string' || !Object.hasOwn(answers, key) || answers[key]?.finish !== 'length'))
    throw Error('reader_failed')
  const progress: LiveProgress = {}
  let hasProgress = false
  if (discovery !== undefined) {
    if (discovery !== null && (!discovery || typeof discovery !== 'object' || Array.isArray(discovery) || !Array.isArray(discovery.found))) {
      throw Error('reader_failed')
    }
    progress.discovery = discovery
    hasProgress = true
  }
  if (reading !== undefined) {
    if (!Array.isArray(reading) || !reading.every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw Error('reader_failed')
    }
    progress.reading = reading
    hasProgress = true
  }
  if (recordsFinal !== undefined) {
    if (typeof recordsFinal !== 'boolean') throw Error('reader_failed')
    progress.recordsFinal = recordsFinal
    hasProgress = true
  }
  if (plannedUnits !== undefined) {
    if (
      !Array.isArray(plannedUnits) ||
      !plannedUnits.every(
        (u: unknown): u is PlannedUnitProgress =>
          Boolean(u) &&
          typeof u === 'object' &&
          !Array.isArray(u) &&
          Number.isSafeInteger((u as PlannedUnitProgress).ordinal) &&
          (u as PlannedUnitProgress).ordinal >= 0 &&
          ((u as PlannedUnitProgress).entryOrdinal === undefined ||
            (Number.isSafeInteger((u as PlannedUnitProgress).entryOrdinal) &&
              (u as PlannedUnitProgress).entryOrdinal! >= 0)),
      )
    ) {
      throw Error('reader_failed')
    }
    progress.plannedUnits = plannedUnits
    hasProgress = true
  }
  return { snapshot, pending, done, rejected, truncated, ...(hasProgress ? { progress } : {}) }
}

export const EXTRACT_INFERENCE_TIMEOUT_MS = 300_000
export type StartOptions = {
  inferenceTimeoutMs?: number
  guidance?: readonly GuidanceItem[]
  loadGuidance?: () => Promise<readonly GuidanceItem[]>
  onProgress?: (progress: LiveProgress) => void
}

export function start(q: Queue, job: Job, source: Source, authorize: (role?: 'fields' | 'reasoning') => Promise<Ask>, child: ChildProcessWithoutNullStreams,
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
    const isCleanRestart = inputs.cleanRestart === true
    const inputsCleanFloor =
      typeof inputs.cleanRestartAfterVersion === 'number' &&
      Number.isSafeInteger(inputs.cleanRestartAfterVersion) &&
      inputs.cleanRestartAfterVersion > 0
        ? inputs.cleanRestartAfterVersion
        : 0
    const restoredFloor = q.restoredCleanFloor(id)
    const maxFloor = Math.max(inputsCleanFloor, restoredFloor)
    const cleanFloor = maxFloor > 0 ? maxFloor : undefined
    let answers =
      job.version > (cleanFloor ?? 0) && q.selectionAt(id, job.version) === inputs.selectionId
        ? q.latest(id, job.version)!.answers
        : {}
    const selectionRow = q.selection(id, inputs.selectionId)
    let adoptedSnapshot: Record<string, unknown> | undefined
    let reprocessValueIds: string[] | undefined
    let priorAnswers: Packet['answers'] | undefined
    let postAdoptionAnswers: Packet['answers'] | undefined
    // P4R5-3: Independently enforce cleanRestartAfterVersion on BOTH historical snapshot adoption
    // AND prior-answer retrieval so pre-restart checkpoints can never be resurrected by the worker.
    if (
      !isCleanRestart &&
      selectionRow &&
      selectionRow.historicalSnapshot !== null &&
      selectionRow.historicalSnapshot > (cleanFloor ?? 0)
    ) {
      const histPacket = q.latest(id, selectionRow.historicalSnapshot)
      if (histPacket) {
        adoptedSnapshot = {
          id: `${id}:v${selectionRow.historicalSnapshot}`,
          version: selectionRow.historicalSnapshot,
          ...histPacket.snapshot,
        }
        reprocessValueIds = selectionRow.reprocessValueIds
        // P4R3-12: Split answers across the adoption boundary:
        // - `priorAnswers`: committed up to `historicalSnapshot` (subject to selective reprocess exclusions)
        // - `post_adoption_answers`: committed strictly AFTER `historicalSnapshot` (already freshly regenerated
        //   post-adoption, so switching an unrelated role preserves them without re-charging!).
        priorAnswers = q.allPriorAnswers(id, selectionRow.historicalSnapshot, inputs.selectionId, cleanFloor)
        if (job.version > selectionRow.historicalSnapshot) {
          postAdoptionAnswers = q.allPriorAnswers(
            id,
            job.version,
            inputs.selectionId,
            selectionRow.historicalSnapshot,
          )
        }
      }
    } else if (
      !isCleanRestart &&
      selectionRow &&
      selectionRow.ordinal > 1 &&
      job.version > 0 &&
      inputs.replayKeyVersion === 3
    ) {
      // Preserve committed answers from prior selections on replayKeyVersion 3 role switches
      // (e.g. Engine.resume() switching only target or only reasoningTarget without adopting a snapshot),
      // while never resurrecting checkpoints from before a clean replacement restart (P4R4-13).
      priorAnswers = q.allPriorAnswers(id, job.version, inputs.selectionId, cleanFloor)
    }
    const initialGuidance = options?.loadGuidance ? await options.loadGuidance() : options?.guidance
    let message: unknown = {
      inputs,
      directory: source.runDir,
      pdf: source.pdf,
      answers,
      ...(adoptedSnapshot ? { adoptedSnapshot, reprocessValueIds } : {}),
      ...(priorAnswers && Object.keys(priorAnswers).length ? { priorAnswers } : {}),
      ...(postAdoptionAnswers && Object.keys(postAdoptionAnswers).length
        ? { post_adoption_answers: postAdoptionAnswers }
        : {}),
      ...(initialGuidance?.length ? { guidance: initialGuidance } : {}),
    }
    const answered = new Map<string, string>()
    let failure: string | undefined
    let guidanceFailure: string | undefined
    const compactGuidanceExample = (ex: unknown) => {
      if (!ex || typeof ex !== 'object' || Array.isArray(ex)) return ex
      const rec = ex as Record<string, unknown>
      return {
        ...(rec.id !== undefined ? { id: rec.id } : {}),
        ...(rec.fieldId !== undefined ? { fieldId: rec.fieldId } : {}),
        ...(rec.meaning !== undefined ? { meaning: rec.meaning } : {}),
        ...(Object.hasOwn(rec, 'value') ? { value: rec.value } : {}),
        ...(rec.grounded !== undefined ? { grounded: rec.grounded } : {}),
      }
    }
    const entryOrdinalOf = (call: PendingCall): number | undefined =>
      typeof call.entryOrdinal === 'number'
        ? call.entryOrdinal
        : typeof call.record === 'number'
          ? call.record
          : undefined
    for (;;) {
      const { snapshot, pending, done, rejected, truncated, progress } = await exchange(message, answers)
      const batch = pending.slice(0, concurrency)
      if (progress) {
        // Report only the entries actively dispatched in this round (capped to concurrency),
        // never every queued entry waiting behind the concurrency limit (#18).
        const batchEntries = batch.flatMap(call => {
          const ord = entryOrdinalOf(call)
          return ord !== undefined ? [ord] : []
        })
        const activeReading = done || !batch.length
          ? []
          : batchEntries.length > 0
            ? [...new Set(batchEntries)].sort((a, b) => a - b)
            : (progress.reading ?? []).slice(0, concurrency)
        options?.onProgress?.({ ...progress, reading: activeReading })
      }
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
      // Fail cleanly ONLY after committing already-paid replies and BEFORE dispatching new calls (#10).
      if (guidanceFailure) return guidanceFailure

      // Independent requests share one publication. A failing peer must not discard a valid reply.
      draining = true
      const replies: Packet['answers'] = Object.create(null)
      answered.clear()
      const activeEntries = new Map<string, number>()
      const emitLiveReading = () => {
        if (!progress || !options?.onProgress) return
        const reading = [...new Set(activeEntries.values())].sort((a, b) => a - b)
        options.onProgress({ ...progress, reading })
      }
      await Promise.all(batch.map(async request => {
        const call = randomUUID()
        const entryOrd = entryOrdinalOf(request)
        let called = false
        let timedOut = false
        try {
          if (unsaved || abort.signal.aborted || intent() !== 'RUN') return
          const ask = await authorize(request.role ?? 'fields')
          if (unsaved || abort.signal.aborted || intent() !== 'RUN') return
          save(() => q.calling(cursor, call))
          called = true
          if (entryOrd !== undefined) {
            activeEntries.set(call, entryOrd)
            emitLiveReading()
          }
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
          const auditMeta = request.promptDigest
            ? {
                promptDigest: request.promptDigest,
                stage: request.stage,
                ...(request.guidanceExamples !== undefined ||
                request.guidanceOmissions !== undefined ||
                request.budget !== undefined
                  ? {
                      request: {
                        examples: (request.guidanceExamples ?? []).map(compactGuidanceExample),
                        omissions: request.guidanceOmissions ?? [],
                        budget: request.budget ?? null,
                      },
                    }
                  : {}),
              }
            : undefined
          if (finish === 'length') {
            if (text !== '') throw Error('invalid_answer')
            replies[request.key] = { text: '', inputTokens, outputTokens, finish: 'length', ...auditMeta }
          } else if (finish === undefined) {
            const parsed = typeof text === 'string' && JSON.parse(text)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
              throw Error('invalid_answer')
            replies[request.key] = { text, inputTokens, outputTokens, ...auditMeta }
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
        } finally {
          if (activeEntries.delete(call)) emitLiveReading()
        }
      }))
      const active = intent()
      if (abort.signal.aborted || !answered.size || !active || active === 'STOP') return failure
      answers = { ...answers, ...replies }
      // Never let a guidance refresh error (e.g. keyring_unavailable) abort before checkpointing already-paid
      // provider replies (#10). Skip refresh while draining a PAUSE or exiting on a peer failure; during RUN,
      // catch refresh failures, publish the paid replies first, and fail only if another round would dispatch.
      if (options?.loadGuidance && active === 'RUN' && !failure) {
        try {
          const freshGuidance = await options.loadGuidance()
          message = { answered: replies, guidance: freshGuidance }
        } catch (error) {
          guidanceFailure =
            error instanceof Error && failures.has(error.message) ? error.message : 'keyring_unavailable'
          message = replies
        }
      } else {
        message = replies
      }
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
