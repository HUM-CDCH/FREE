import { randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { durableValueSchema } from 'extraction/durable-contract'
import { nativeFieldProtocol, validateConfig, type ModelConfig } from './connections.ts'
import { fingerprint, Queue } from './queue.ts'
import { complete, type BeforeRetry } from './transport.ts'

export async function probe(
  config: ModelConfig,
  signal?: AbortSignal,
  send: typeof complete = complete,
  beforeRetry?: BeforeRetry,
): Promise<void> {
  validateConfig(config)
  const model = config.id
  const check = randomBytes(16).toString('hex')
  // NuExtract reads literal strings from its only user message. A one-choice
  // enum is not a valid native template, so use a fresh synthetic source.
  const native = nativeFieldProtocol(config)
  const { text } = await send(config, {
    stage: 'probe',
    user: native ? `Title: Atlante\nCheck: ${check}` : 'Title: Atlante',
    system: native ? 'Copy the title and check from the source exactly.'
      : 'Return one JSON object with two double-quoted string fields. ' +
        'Copy the text after the colon and space exactly into "title", then supply "check" as required by the schema.',
    max_tokens: Math.min(config.maxTokens, 1024),
    schema: {
      // Other providers still receive the challenge through structured output.
      'x-free-hidden': true, type: 'object', additionalProperties: false, required: ['title', 'check'],
      properties: { title: { type: 'string' }, check: native ? { type: 'string' } : { type: 'string', enum: [check] } },
    },
  }, signal, undefined, beforeRetry)

  // complete already rejects invalid JSON. Neither key nor expected string contains a colon,
  // so a third colon also rules out duplicate properties silently discarded by JSON.parse.
  const reply = JSON.parse(text)
  if (text.split(':', 4).length !== 3 || !isDeepStrictEqual(reply, { title: 'Atlante', check }))
    throw Error('incompatible_schema')
  if (signal?.aborted) throw Error('cancelled')

  try {
    using db = new DatabaseSync(':memory:')
    const q = new Queue(db)
    const selectionId = randomUUID(), schemaRevisionId = randomUUID(), sourceRevisionId = randomUUID()
    const node = { id: 'title', name: 'title', type: 'string' }
    q.admit('probe', {
      projectId: randomUUID(), sourceRevisionId, schemaRevisionId, selectionId,
      generation: 'probe', strategy: 'ARTICLE', model,
      schema: { recordScope: 'document', recordDescription: 'Title', schemaNodes: [node] },
    })
    const job = q.claim()
    if (!job) throw Error()
    const recordId = fingerprint(['record', sourceRevisionId, 'document'])
    const value = durableValueSchema.parse({
      id: fingerprint([recordId, node.id]), recordId, fieldId: node.id, node,
      path: ['records', 0, 'title'], selectionId, schemaRevisionId, modelValue: reply.title,
      processing: 'saved', grounding: 'ungrounded', evidence: [], lineage: [],
    })
    const packet = {
      answers: {},
      snapshot: {
        records: [{ title: reply.title }], recordScopes: { 0: 'document' }, values: [value],
        coverage: { recordScope: 'document', sourceGeneration: 'probe', incompletePages: [], processingComplete: true },
      },
    }
    q.publish(job, 1, structuredClone(packet), true)
    if (q.get(job.id).state !== 'complete' || !isDeepStrictEqual(q.latest(job.id), packet)) throw Error()
  } catch { throw Error('save_failed') }
}
