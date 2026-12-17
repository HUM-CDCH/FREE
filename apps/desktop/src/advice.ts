import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { SCALAR_FIELD_TYPES } from 'extraction/allowed-values'
import {
  isRecord, parseBatchSuggestionDefinition, recordScopeSchema, savedSchemaDefinitionSchema, type SavedSchemaDefinition,
} from 'extraction/schema'
import { z } from 'zod'
import { pinnedTarget, type Connections, type Target } from './connections.ts'
import type { Queue } from './queue.ts'
import { complete, rejectEcho } from './transport.ts'

export const tables = `
CREATE TABLE IF NOT EXISTS advice(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE INDEX IF NOT EXISTS project_advice ON advice(projectId,ordinal);`

// Keep limits local so every provider receives the same small, strict JSON schema.
const message = z.string().trim().refine(s => s.length > 0 && s.length <= 12_000)
const input = z.strictObject({
  projectId: z.uuid(), role: z.enum(['chat', 'schema']), scope: recordScopeSchema,
  question: message, target: pinnedTarget,
})
const chat = z.strictObject({ answer: message })
const proposal = chat.extend({
  description: z.string().trim(),
  fields: z.array(z.strictObject({
    name: z.string().trim().refine(s => s.length <= 120 && !['__proto__', 'constructor', 'prototype'].includes(s)),
    type: z.enum(SCALAR_FIELD_TYPES),
    description: z.string().trim().refine(s => s.length <= 1000),
  })).refine(fields => fields.length > 0 && fields.length <= 100),
})
const stored = input.omit({ projectId: true }).extend({ answer: message, definition: savedSchemaDefinitionSchema.optional() })
  .refine(turn => turn.role === 'chat' ? !turn.definition : turn.definition?.recordScope === turn.scope)
type TurnInput = z.infer<typeof input>
export type Turn = Omit<TurnInput, 'target'> & {
  id: string; target: Target; answer: string; definition?: SavedSchemaDefinition
}

function decode({ role, scope }: TurnInput, text: string, key?: string) {
  try {
    if (typeof text !== 'string') throw Error()
    const value = JSON.parse(text, (name, v) => {
      if (name === '__proto__') throw Error()
      return v
    })
    rejectEcho(text, key)
    if (role === 'chat') return chat.parse(value)
    const { answer, description, fields } = proposal.parse(value)
    const schema = parseBatchSuggestionDefinition({
      recordDescription: description,
      schemaNodes: fields.map(({ name, type, description }) => ({
        id: randomUUID(), name, type, ...(description && { description, descriptionSource: 'suggested' }),
      })),
    })
    return { answer, definition: { ...schema, recordScope: scope } }
  } catch { throw Error('incompatible_schema') }
}

const failures = new Set([
  'connection_changed', 'connection_missing', 'credential_missing', 'keyring_unavailable', 'credential_rejected',
  'model_not_found', 'incompatible_schema', 'provider_unavailable', 'invalid_request', 'unknown_project', 'cancelled',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target',
  'codex_unsafe_path', 'codex_platform_blocked',
])

export class Advice {
  private readonly q: Queue
  private readonly connections: Connections
  private readonly send: typeof complete

  constructor(q: Queue, connections: Connections, send: typeof complete = complete) {
    this.q = q
    this.connections = connections
    this.send = send
    q.write(() => q.db.exec(tables))
  }

  list(projectId: string): Turn[] {
    if (!z.uuid().safeParse(projectId).success) throw Error('invalid_request')
    try {
      return this.q.db.prepare('SELECT id,body FROM advice WHERE projectId=? ORDER BY ordinal').all(projectId)
        .map(row => ({ id: String(row.id), projectId, ...stored.parse(JSON.parse(String(row.body))) }))
    } catch { throw Error('save_failed') }
  }

  async ask(raw: unknown, signal?: AbortSignal): Promise<Turn> {
    // Zod silently removes an own __proto__ key even in strict objects.
    if (!isRecord(raw) || !isRecord(raw.target) || Object.hasOwn(raw, '__proto__') || Object.hasOwn(raw.target, '__proto__'))
      throw Error('invalid_request')
    const parsed = input.safeParse(raw)
    if (!parsed.success) throw Error('invalid_request')
    const { projectId, ...request } = parsed.data
    const { role, scope, target, question } = request
    const check = () => {
      if (signal?.aborted) throw Error('cancelled')
      if (this.q.db.isTransaction) throw Error('save_failed')
      if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) throw Error('unknown_project')
      if (!isDeepStrictEqual(this.connections.current(role), target)) throw Error('connection_changed')
    }
    let failure = 'save_failed'
    try {
      check()
      const config = await this.connections.load(target)
      check()
      if (config.apiKey && question.includes(config.apiKey)) throw Error('invalid_request')
      const context = scope === 'document' ? 'one object per document (Article)' : 'multiple records (Catalog)'
      const action = role === 'chat' ? 'Answer the question.' :
        'Explain your proposal. Describe one record and propose 1-100 uniquely named scalar fields with short extraction instructions.'
      failure = 'provider_unavailable'
      const reply = await this.send(config, {
        stage: role, user: question, max_tokens: config.maxTokens,
        system: 'Help design an extraction schema for ' + context + '. ' + action +
          ' Use only the supplied message. Answer in its language. Return only JSON.',
        schema: z.toJSONSchema(role === 'chat' ? chat : proposal, { target: 'openapi-3.0' }),
      }, signal)
      failure = 'save_failed'
      check()
      const body = { ...request, ...decode(parsed.data, reply?.text, config.apiKey) }
      const id = randomUUID()
      this.q.write(() => {
        const insert = this.q.db.prepare('INSERT INTO advice(id,projectId,body) VALUES(?,?,?)')
        if (!insert.run(id, projectId, JSON.stringify(body)).changes) throw Error('save_failed')
      })
      return { id, projectId, ...body }
    } catch (error) {
      if (signal?.aborted) throw Error('cancelled')
      throw Error(error instanceof Error && failures.has(error.message) ? error.message : failure)
    }
  }
}
