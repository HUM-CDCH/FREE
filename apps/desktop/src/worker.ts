import { collectDynamicJsonStrings, collectValueStrings } from './screening-strings.ts'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fieldMeaning } from 'extraction/durable-feedback'
import { PDF_READER } from 'extraction/extraction-method'
import { isRecord, type SchemaNode } from 'extraction/schema'
import { z } from 'zod'
import type { LiveProgress, PlannedUnitProgress } from './durable.ts'
import type { Job, Packet, Queue } from './queue.ts'
import { hasIncompletePages, type Source } from './library.ts'
import { readReviewChecks, type ReviewModels } from './review-signals.ts'
import { parseExtractionJson } from './field-stream.ts'
import { PreviewRound, type PreviewScreen } from './field-preview.ts'
import { DESKTOP_PROVIDERS } from './connections.ts'

import { isUnbilledFailure, isWhitespaceLoop, type Reply, type Request, type TokenCount, type TokenizeRequest } from './transport.ts'


// Only these reproducible descriptors may cross the checkpoint boundary.
const imageRef = z.strictObject({
  page: z.int().positive(),
  dpi: z.int().positive(),
  format: z.enum(['png', 'jpeg']),
  crop_norm: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  width_px: z.int().positive(),
  height_px: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
const visionBudget = z.strictObject({
  source: z.literal('desktop-vision-v1'),
  indexDigest: z.string().regex(/^[a-f0-9]{64}$/),
  windowDigest: z.string().regex(/^[a-f0-9]{64}$/),
  counted: z.int().positive(),
  context: z.int().positive(),
  reserve: z.int().positive(),
})
const visionOmission = z.strictObject({
  id: z.string(),
  reason: z.enum(['stage', 'incompatible', 'budget']),
})
type PendingCall = Request & {
  imageRefs?: z.infer<typeof imageRef>[]
  splitOnLength?: true
  key: string
  role?: 'fields' | 'reasoning'
  entryOrdinal?: number
  record?: number
  promptDigest?: string
  captureDigest?: string
  guidanceExamples?: unknown[]
  guidanceOmissions?: unknown[]
  budget?: Record<string, unknown>
}
type Ask = (request: PendingCall, signal: AbortSignal) => Promise<Reply>
type Frame = {
  snapshot: Packet['snapshot']
  pending: PendingCall[]
  done: boolean
  rejected: string[]
  truncated: string[]
  progress?: LiveProgress
  canPreview: boolean
  reviewKinds?: unknown
}
export type GuidanceItem = { id: string; candidate: Record<string, unknown>; included?: boolean }

/** Drop any guidance item whose candidate contains a secret or auth URL before sending to a model. */
export async function screenGuidance(
  items: readonly GuidanceItem[],
  containsSensitiveIn: (texts: readonly string[]) => Promise<boolean>,
): Promise<GuidanceItem[]> {
  if (!items.length) return []
  const perItem = items.map(item => {
    const texts = [item.id]
    const { value, ...metadata } = item.candidate
    collectValueStrings(metadata, texts)
    collectDynamicJsonStrings(value, texts)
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
  'provider_unavailable', 'inference_timeout', 'model_not_found', 'credential_rejected', 'incompatible_schema', 'vision_unsupported',
  'invalid_answer', 'invalid_budget', 'context_exceeded', 'stale_source', 'reader_failed',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target',
  'codex_unsafe_path', 'codex_platform_blocked', 'claude_not_installed',
])

function compactGuidanceExample(ex: unknown) {
  if (!isRecord(ex)) return ex
  return Object.fromEntries(['id', 'fieldId', 'meaning', 'value', 'grounded']
    .filter(key => Object.hasOwn(ex, key)).map(key => [key, ex[key]]))
}

function validateVisionGuidance(call: PendingCall, guidance: readonly GuidanceItem[]) {
  const verification = call.stage === 'vision:verification'
  const active = new Map(guidance.filter(({ included, candidate }) =>
    included !== false && typeof candidate.fieldId === 'string' && isRecord(candidate.node),
  ).map(item => [item.id, item.candidate]))
  if ((active.size > 0) !== (call.captureDigest !== undefined) ||
      (call.captureDigest !== undefined && (typeof call.captureDigest !== 'string' || !/^[a-f0-9]{64}$/.test(call.captureDigest))))
    throw Error('reader_failed')
  // Only previously screened examples may be written to history. Account for
  // each correction exactly once, including every omission on a blind check.
  for (const entry of call.guidanceOmissions ?? []) {
    const omission = visionOmission.safeParse(entry)
    if (!omission.success || (omission.data.reason === 'stage') !== verification || !active.delete(omission.data.id))
      throw Error('reader_failed')
  }
  const expected = [...active].map(([id, candidate]) => compactGuidanceExample({
    ...candidate, id: candidate.id ?? id, meaning: candidate.meaning ?? fieldMeaning(candidate.node as SchemaNode),
  }))
  if ((verification && expected.length) || !isDeepStrictEqual(call.guidanceExamples ?? [], expected))
    throw Error('reader_failed')
}

function validateVisionCall(call: PendingCall, inputs: Job['inputs'], guidance: readonly GuidanceItem[]) {
  if (inputs.replayKeyVersion !== 4) {
    if (call.images !== undefined || call.imageRefs !== undefined || call.stage.startsWith('vision:') ||
        call.preserveTruncatedText !== undefined || call.splitOnLength !== undefined ||
        call.captureDigest !== undefined) throw Error('reader_failed')
    return
  }
  const refs = z.array(imageRef).safeParse(call.imageRefs)
  const budget = visionBudget.safeParse(call.budget)
  const role = call.stage === 'vision:verification' ? 'reasoning' : 'fields'
  const target = role === 'reasoning' ? inputs.reasoningTarget ?? inputs.target : inputs.target
  if (!refs.success || !Array.isArray(call.images) || refs.data.length !== call.images.length ||
      !/^vision:(extract|continue|verification)$/.test(call.stage) || !call.images.length || !call.promptDigest ||
      call.role !== role ||
      (call.splitOnLength !== undefined &&
        (call.splitOnLength !== true || call.stage !== 'vision:extract' || refs.data.length < 2)) ||
      call.nuextractMode || call.responseFormat !== undefined) throw Error('reader_failed')
  validateVisionGuidance(call, guidance)
  if (!budget.success || !isRecord(target) || budget.data.context !== target.contextTokens ||
      typeof target.maxTokens !== 'number' || call.max_tokens > target.maxTokens ||
      budget.data.reserve !== call.max_tokens || budget.data.counted + call.max_tokens > budget.data.context)
    throw Error('invalid_budget')
  for (const [i, ref] of refs.data.entries()) {
    const image = call.images[i]
    if (image?.mimeType !== 'image/' + ref.format || typeof image.base64 !== 'string' || !image.base64)
      throw Error('reader_failed')
    const bytes = Buffer.from(image.base64, 'base64')
    if (bytes.toString('base64') !== image.base64 || createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
      throw Error('stale_source')
  }
}

function frame(decoded: ReturnType<typeof JSON.parse>, answers: Packet['answers'], inputs: Job['inputs'],
  guidance: readonly GuidanceItem[]): Frame {
  const {
    snapshot, pending, done, error, rejected = [], truncated = [],
    discovery, reading, recordsFinal, plannedUnits,
  } = decoded
  if (error) throw Error(error)
  if (!Array.isArray(rejected) || rejected.length > 4 || !Array.isArray(truncated) || !Array.isArray(pending) || done !== !pending.length ||
      !Array.isArray(snapshot?.values) || !Array.isArray(snapshot.records) || snapshot.coverage?.sourceGeneration !== inputs.generation ||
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
    validateVisionCall(p, inputs, guidance)
    const loop = answers['whitespace:' + p.key]
    if ((p.whitespaceGrammar !== undefined) !== !!loop || loop && (
      !loop.whitespaceLoop || typeof p.whitespaceGrammar !== 'string' || !['entry', 'record'].includes(p.stage) ||
      p.role === 'reasoning' || p.stage !== loop.stage || !loop.promptDigest || loop.promptDigest !== p.promptDigest
    )) throw Error('reader_failed')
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
  return { snapshot, pending, done, rejected, truncated, reviewKinds: decoded.reviewKinds,
    canPreview: decoded.fieldPreviewVersion === 1, ...(hasProgress ? { progress } : {}) }
}

// The durable planner emits only independent requests in a round. Bound the total
// across both roles, including when both use the same local HTTP endpoint.
const ARTICLE_CONCURRENCY = 2

function workerConcurrency(inputs: Job['inputs']): number {
  if (inputs.strategy === 'CATALOG') return Math.min(4, Math.max(1, Number(inputs.catalogConcurrency) || 1))
  if (inputs.strategy !== 'ARTICLE' || inputs.replayKeyVersion !== 3) return 1
  const http = (target: unknown) => target && typeof target === 'object' && 'provider' in target &&
    DESKTOP_PROVIDERS.some(p => p.kind === target.provider && p.transport === 'http')
  return http(inputs.target) && http(inputs.reasoningTarget ?? inputs.target) ? ARTICLE_CONCURRENCY : 1
}

export const EXTRACT_INFERENCE_TIMEOUT_MS = 30 * 60_000
export type StartOptions = {
  reviewModels?: ReviewModels
  tokenize?: (role: 'fields' | 'reasoning', request: TokenizeRequest, signal: AbortSignal,
    running: () => boolean) => Promise<TokenCount | null>
  inferenceTimeoutMs?: number
  guidance?: readonly GuidanceItem[]
  loadGuidance?: () => Promise<readonly GuidanceItem[]>
  screenPreview?: PreviewScreen
  onProgress?: (progress: LiveProgress) => void
}

export function start(q: Queue, job: Job, source: Source, authorize: (role?: 'fields' | 'reasoning') => Promise<Ask>, child: ChildProcessWithoutNullStreams,
  validate: (job: Job, packet: Packet) => void, options?: StartOptions) {
  const inferenceTimeoutMs = options?.inferenceTimeoutMs ?? EXTRACT_INFERENCE_TIMEOUT_MS
  const abort = new AbortController()
  const closed = new Promise<void>(resolve => child.once('close', () => { abort.abort(); resolve() }))
  const output = child.stdout[Symbol.asyncIterator]()
  const { id, inputs } = job
  const concurrency = workerConcurrency(inputs)
  const vision = inputs.replayKeyVersion === 4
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

  const servedContexts = new Map<'fields' | 'reasoning', number>()
  let countingFailure: string | undefined
  async function exchange(message: unknown, preview = false) {
    const chunks: Buffer[] = []
    let bytes = 0
    // The local reader can flush JSON whitespace between pages while indexing a long scan.
    // Every chunk refreshes the idle timer. Provider inference has a separate deadline.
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
        const decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
        if (preview || !decoded?.tokenize) return decoded
        const { role, system, user, schema, probe } = decoded.tokenize
        const target = role === 'reasoning' ? inputs.reasoningTarget : inputs.target
        if (!options?.tokenize || inputs.replayKeyVersion !== 3 || countingFailure ||
            (role !== 'fields' && role !== 'reasoning') ||
            !target || typeof target !== 'object' || !('provider' in target) || target.provider !== 'vllm' ||
            typeof system !== 'string' || typeof user !== 'string' || typeof probe !== 'boolean' ||
            (schema != null && (typeof schema !== 'object' || Array.isArray(schema)))) throw Error('reader_failed')
        chunks.length = 0
        bytes = 0
        try {
          if (intent() !== 'RUN') throw Error('cancelled')
          const result = await options.tokenize(role, { system, user, schema: schema ?? undefined, probe },
            abort.signal, () => intent() === 'RUN')
          if (probe && result) servedContexts.set(role, result.context)
          if (!probe && (!result || result.context !== servedContexts.get(role))) throw Error('invalid_budget')
          child.stdin.write(JSON.stringify(result) + '\n')
        } catch (error) {
          countingFailure = error instanceof Error && failures.has(error.message) ? error.message : 'provider_unavailable'
          if (!draining) throw Error(countingFailure)
          // Finish validating the previous round locally without dispatching more work.
          child.stdin.write('{"interrupted":true}\n')
        }
        timeout.refresh()
      }
    } finally { clearTimeout(timeout) }
  }

  async function run() {
    if (intent() !== 'RUN') return
    if (vision !== (isRecord(inputs.options) && inputs.options.reader === PDF_READER)) throw Error('reader_failed')
    if (!vision && (hasIncompletePages(source.info?.incompletePages) || hasIncompletePages(inputs.incompletePages)))
      return 'source_incomplete'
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
        // Only the original producer values are eligible for adoption.
        delete adoptedSnapshot.reviewChecks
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
      (inputs.replayKeyVersion === 3 || vision)
    ) {
      // Preserve committed answers from prior selections on role-bound replay key switches
      // (e.g. Engine.resume() switching only target or only reasoningTarget without adopting a snapshot),
      // while never resurrecting checkpoints from before a clean replacement restart (P4R4-13).
      priorAnswers = q.allPriorAnswers(id, job.version, inputs.selectionId, cleanFloor)
    }
    let guidance = options?.loadGuidance ? await options.loadGuidance() : options?.guidance ?? []
    let message: unknown = {
      inputs,
      directory: source.runDir,
      ...(options?.onProgress && options.screenPreview && inputs.replayKeyVersion === 3 ? { fieldPreviewVersion: 1 } : {}),
      ...(options?.tokenize && inputs.replayKeyVersion === 3 ? { tokenize: true } : {}),
      // Scheduling is per attempt, outside selection inputs and their replay bindings.
      ...(inputs.strategy === 'ARTICLE' && concurrency > 1 ? { articleConcurrency: concurrency } : {}),
      pdf: source.pdf,
      answers,
      ...(adoptedSnapshot ? { adoptedSnapshot, reprocessValueIds } : {}),
      ...(priorAnswers && Object.keys(priorAnswers).length ? { priorAnswers } : {}),
      ...(postAdoptionAnswers && Object.keys(postAdoptionAnswers).length
        ? { post_adoption_answers: postAdoptionAnswers }
        : {}),
      ...(guidance.length ? { guidance } : {}),
    }
    const answered = new Map<string, string>()
    let failure: string | undefined
    let guidanceFailure: string | undefined
    const entryOrdinalOf = (call: PendingCall): number | undefined =>
      typeof call.entryOrdinal === 'number'
        ? call.entryOrdinal
        : typeof call.record === 'number'
          ? call.record
          : undefined
    for (;;) {
      const { snapshot, pending, done, rejected, truncated, progress, reviewKinds, canPreview } =
        frame(await exchange(message), answers, inputs, guidance)
      failure ??= countingFailure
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
      if (done && snapshot.coverage.processingComplete && !failure && intent() === 'RUN') {
        draining = false
        const checks = await readReviewChecks(snapshot, reviewKinds, options?.reviewModels, child, output, abort.signal, kill)
        if (checks && intent() === 'RUN') snapshot.reviewChecks = checks
      }
      const command = intent()
      if (!command || command === 'STOP') return
      for (const key of rejected) {
        if (!answered.delete(key) || !answered.size) throw Error('reader_failed')
        delete answers[key]
        failure ??= 'invalid_answer'
      }
      const readerComplete = snapshot.coverage.processingComplete
      const complete = done && readerComplete && command === 'RUN' && !failure
      if (done || answered.size) {
        let truncatedLeaves: Packet['truncatedLeaves']
        if (!complete) {
          snapshot.coverage.processingComplete = false
          snapshot.coverage.incomplete = true
          delete snapshot.coverage.finalizedAttempt
          if (done && !readerComplete && command === 'RUN' && truncated.length) {
            // Retry may ask for these leaves again. Retain their usage, never replay them as answers.
            truncatedLeaves = Object.fromEntries(truncated.map(key => [key, answers[key]]))
            for (const key of truncated) delete answers[key]
          }
        }
        const elapsed = complete && job.epoch === 1 && job.version === 0 ? q.runningMs(id) : undefined
        const packet: Packet = { snapshot, answers, ...(truncatedLeaves && { truncatedLeaves }),
          ...(elapsed !== undefined && { workerMs: Math.max(1, Math.round(elapsed)) }) }
        validate(cursor, packet)
        const ack = save(() => q.publish(cursor, ++sequence, packet, complete, [...answered.values()]))
        cursor = { ...cursor, version: ack.version }
      }
      draining = false
      if (complete || command === 'PAUSE') return
      if (failure) return failure
      if (done) return 'incomplete'
      // Fail cleanly ONLY after committing already-paid replies and BEFORE dispatching new calls (#10).
      if (guidanceFailure) return guidanceFailure

      // Independent requests share one publication. A failing peer must not discard a valid reply.
      draining = true
      const replies: Packet['answers'] = Object.create(null)
      answered.clear()
      const activeEntries = new Map<string, number>()
      const previews: PreviewRound | undefined = canPreview && progress && options?.onProgress &&
        options.screenPreview && inputs.replayKeyVersion === 3
        ? new PreviewRound(
          () => !abort.signal.aborted && intent() === 'RUN',
          async (key, delta) => (await exchange({ fieldDelta: [key, delta] }, true))?.fieldPreview,
          options.screenPreview,
          () => emitLiveReading(),
        ) : undefined
      const emitLiveReading = () => {
        if (!progress || !options?.onProgress) return
        const reading = [...new Set(activeEntries.values())].sort((a, b) => a - b)
        const fields = previews?.fields
        options.onProgress({ ...progress, reading, ...(fields?.length ? {
          fieldPreview: fields, previewAttempt: job.attempt, previewSelection: inputs.selectionId,
        } : {}) })
      }
      await Promise.all(batch.map(async request => {
        const call = randomUUID()
        const entryOrd = entryOrdinalOf(request)
        const listener = ['entry', 'record', 'document'].includes(request.stage)
          ? previews?.listen(request.key, entryOrd ?? null) : undefined
        let called = false
        let timedOut = false
        try {
          if (unsaved || abort.signal.aborted || intent() !== 'RUN') return
          // A grammar compilation error is reported only after publishing this round and its peers.
          if (request.whitespaceGrammar === '') throw Error('incompatible_schema')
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
          let response: Reply | 'whitespace_loop'
          try {
            const signal = AbortSignal.any([abort.signal, timeout.signal])
            response = await ask({
              ...request,
              bufferedFields: inputs.replayKeyVersion !== 3,
              timeoutMs: inferenceTimeoutMs,
              onProviderData: () => { if (!signal.aborted) timer.refresh() },
              ...(listener && { onFieldText: listener.onFieldText }),
            }, signal)
            signal.throwIfAborted()
          } catch (error) {
            timedOut = timeout.signal.aborted && !abort.signal.aborted
            if (vision || timedOut || abort.signal.aborted || !isWhitespaceLoop(error)) throw error
            response = 'whitespace_loop'
          } finally {
            clearTimeout(timer)
          }
          const auditMeta = request.promptDigest
            ? {
                promptDigest: request.promptDigest,
                ...(request.captureDigest ? { captureDigest: request.captureDigest } : {}),
                stage: request.stage,
                ...(request.guidanceExamples !== undefined ||
                request.guidanceOmissions !== undefined ||
                request.budget !== undefined
                  ? {
                      request: {
                        examples: (request.guidanceExamples ?? []).map(compactGuidanceExample),
                        omissions: request.guidanceOmissions ?? [],
                        budget: request.budget ?? null,
                        ...(vision ? { imageRefs: request.imageRefs } : {}),
                      },
                    }
                  : {}),
              }
            : undefined
          // The stream guard can close the response before usage arrives. Missing usage is never zero.
          if (response === 'whitespace_loop') {
            if (!auditMeta || request.whitespaceGrammar) throw Error('invalid_answer')
            replies[request.key] = { text: '', inputTokens: null, outputTokens: null, finish: 'length',
              whitespaceLoop: 'stream', ...auditMeta,
              ...(request.guidanceExamples?.length ? { guidedSystem: request.system } : {}) }
            answered.set(request.key, call)
            return
          }
          const { text, inputTokens, outputTokens, finish, whitespaceLoop, terminalWhitespace } = response
          if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
              !Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > request.max_tokens)
            throw Error('invalid_answer')
          if ((request.budget?.source === 'vllm:/tokenize' && inputTokens !== request.budget.counted) ||
              (vision && (inputTokens < 1 || inputTokens > Number(request.budget?.counted)))) {
            // The provider did answer. Its usage cannot verify this plan, so do not publish its values.
            save(() => q.answered(cursor, call))
            throw Error('invalid_budget')
          }
          if (finish === 'length') {
            if (typeof text !== 'string' || (!vision && text !== '') ||
                (whitespaceLoop && (vision || !auditMeta || request.whitespaceGrammar))) throw Error('invalid_answer')
            // Only ordinary multi-page reads split. The reader validates all other cuts.
            replies[request.key] = { text: request.splitOnLength ? '' : text, inputTokens, outputTokens,
              finish: 'length', ...auditMeta,
              ...(whitespaceLoop && { whitespaceLoop }),
              ...(terminalWhitespace && { terminalWhitespace }),
              ...(whitespaceLoop && request.guidanceExamples?.length ? { guidedSystem: request.system } : {}) }
          } else if (finish === undefined) {
            const parsed = typeof text === 'string' && parseExtractionJson(text)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
              throw Error('invalid_answer')
            replies[request.key] = { text, inputTokens, outputTokens, ...auditMeta,
              ...(!vision && response.reviewTokens ? { reviewTokens: response.reviewTokens } : {}) }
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
          failure ??= timedOut ? 'inference_timeout' :
            error instanceof SyntaxError ? 'invalid_answer' :
            error instanceof Error && failures.has(error.message) ? error.message : 'provider_unavailable'
        } finally {
          listener?.close()
          if (activeEntries.delete(call)) emitLiveReading()
        }
      }))
      await previews?.drain()
      const active = intent()
      if (abort.signal.aborted || !answered.size || !active || active === 'STOP') return failure
      // Keep the failed attempt separate from the unit's reusable answer. Mirror reader.py on resume.
      answers = { ...answers }
      for (const [key, reply] of Object.entries(replies)) {
        answers[reply.whitespaceLoop ? 'whitespace:' + key : key] = reply
      }
      // Never let a guidance refresh error (e.g. keyring_unavailable) abort before checkpointing already-paid
      // provider replies (#10). Skip refresh while draining a PAUSE or exiting on a peer failure; during RUN,
      // catch refresh failures, publish the paid replies first, and fail only if another round would dispatch.
      if (options?.loadGuidance && active === 'RUN' && !failure) {
        try {
          guidance = await options.loadGuidance()
          message = { answered: replies, guidance }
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
