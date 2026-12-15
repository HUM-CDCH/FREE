import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { Queue } from '../src/queue.ts'
import { Connections } from '../src/connections.ts'
import { fixture } from './archive.mts'
import { parseSavedSchemaDefinition } from 'extraction/schema'
import { Advice } from '../src/advice.ts'
const key = 'token-' + randomUUID()
const answer = 'Considera questi due campi.'
const field = { name: 'id', type: 'string', description: 'Codice della scheda' }
const draft = { answer, description: 'Scheda', fields: [field, { name: 'year', type: 'integer', description: '' }] }
async function setup(t, respond = (request) => JSON.stringify(request.stage === 'chat' ? { answer } : draft)) {
  const f = fixture(t)
  const { lib, q, db } = f
  const projectId = lib.create('hidden').id
  const other = lib.create('other-project').id
  const c = new Connections(q, 'profile')
  const target = await c.add({ provider: 'openai', model: 'suggest', apiKey: key })
  const chatTarget = await c.add({
    provider: 'openai-compatible',
    model: 'talk',
    baseUrl: 'https://chat.example.invalid/v1',
  })
  const extract = await c.add({ provider: 'codex-cli', model: 'read' })
  c.assign({ chat: chatTarget.id, schema: target.id, extract: extract.id })
  const proposal = {
    projectId,
    role: 'schema',
    scope: 'records',
    target,
    question: 'Crea schema per questa collezione',
  }
  const chat = { ...proposal, role: 'chat', target: chatTarget, question: 'Quali campi?' }
  const sent = []
  const service = new Advice(q, c, async (config, request) => {
    sent.push({ config, request, transaction: db.isTransaction })
    return { text: await respond(request), inputTokens: 100, outputTokens: 20 }
  })
  return { ...f, projectId, other, c, target, chatTarget, extract, chat, proposal, sent, service }
}
test('only the authorized message and role, no automatic changes, persistence across restart and project deletion', async (t) => {
  const { db, lib, root, other, projectId, chat, proposal, sent, service } = await setup(t)
  const first = await service.ask({ ...chat, question: '  ' + chat.question + '  ' })
  const second = await service.ask(proposal)
  const third = await service.ask({ ...proposal, scope: 'document', projectId: other })
  assert.equal(sent.length, 3)
  for (const [i, { config, request, transaction }] of sent.entries()) {
    assert.equal(transaction, false)
    assert.equal(config.id, i === 0 ? 'talk' : 'suggest')
    assert.equal(config.apiKey, i === 0 ? undefined : key)
    assert.equal(request.user, i === 0 ? chat.question : proposal.question)
    const serialized = JSON.stringify(request)
    for (const token of [key, projectId, other, answer, i === 0 ? proposal.question : chat.question, 'other-project'])
      assert(!serialized.includes(token))
    assert.equal(request.schema.type, 'object')
    assert.equal(request.schema.additionalProperties, false)
    assert.deepEqual([...request.schema.required].sort(), Object.keys(request.schema.properties).sort())
    if (i !== 0) assert.equal(request.schema.properties.fields.items.additionalProperties, false)
  }
  assert.equal(first.answer, answer)
  assert.equal(first.definition, undefined)
  assert.equal(first.question, chat.question)
  const schema = parseSavedSchemaDefinition(second.definition)
  assert.equal(schema.recordScope, 'records')
  assert.deepEqual(
    schema.schemaNodes.map((n) => [n.name, n.type]),
    [
      ['id', 'string'],
      ['year', 'integer'],
    ],
  )
  assert.equal(third.definition.recordScope, 'document')
  assert.equal(new Set([...schema.schemaNodes, ...third.definition.schemaNodes].map((n) => n.id)).size, 4)
  assert.deepEqual(service.list(projectId), [first, second])
  assert.deepEqual(service.list(other), [third])
  assert.deepEqual(lib.schemas(projectId), [])
  assert.equal(db.prepare('SELECT count(*) n FROM job').get().n, 0)
  const fresh = new DatabaseSync(join(root, 'archive.sqlite'))
  try {
    const freshQ = new Queue(fresh)
    assert.deepEqual(new Advice(freshQ, new Connections(freshQ, 'profile')).list(projectId), [first, second])
  } finally {
    fresh.close()
  }
  for (const file of readdirSync(root))
    if (lstatSync(join(root, file)).isFile()) assert(!readFileSync(join(root, file)).includes(key))
  lib.delete(projectId)
  assert.deepEqual(service.list(projectId), [])
  assert.deepEqual(service.list(other), [third])
})
test('reject invalid request, unassigned target, cross-role injection and pasted key before sending', async (t) => {
  const { proposal, chatTarget, service, projectId, sent } = await setup(t)
  for (const change of [
    { target: chatTarget },
    { role: 'extract' },
    { scope: null },
    { projectId: randomUUID() },
    { url: 'http://example.invalid' },
    { question: '' },
    { question: key },
    { question: 'x'.repeat(12001) },
    { target: { ...proposal.target, apiKey: key } },
    JSON.parse('{"__proto__":{}}'),
  ]) {
    await assert.rejects(service.ask({ ...proposal, ...change }), (e) =>
      ['invalid_request', 'connection_changed', 'unknown_project'].includes(e.message),
    )
  }
  assert.equal(sent.length, 0)
  assert.deepEqual(service.list(projectId), [])
})
const invalid = [
  null,
  [],
  {},
  { answer },
  { ...draft, answer: ' ' },
  { ...draft, description: '' },
  { ...draft, description: 'x'.repeat(1001) },
  { ...draft, fields: [] },
  { ...draft, fields: [field, field] },
  { ...draft, fields: [field, { ...field, name: ' id ' }] },
  { ...draft, role: 'chat' },
  ...[
    { name: '__proto__' },
    { name: 'constructor' },
    { name: 'prototype' },
    { name: ' ' },
    { name: 'a'.repeat(121) },
    { type: 'object' },
    { type: 'booleanish' },
    { id: randomUUID() },
    { description: 'x'.repeat(1001) },
  ].map((v) => ({ ...draft, fields: [{ ...field, ...v }] })),
  { ...draft, fields: Array.from({ length: 101 }, (_, i) => ({ ...field, name: String(i) })) },
]
for (const [i, result] of invalid.entries())
  test('invalid output ' + i, async (t) => {
    const { service, proposal, projectId, sent } = await setup(t, () => JSON.stringify(result))
    await assert.rejects(service.ask(proposal), /incompatible_schema/)
    assert.equal(sent.length, 1)
    assert.deepEqual(service.list(projectId), [])
  })
test('reject secret echoes, prototype properties and exceptions before saving', async (t) => {
  let raw
  const { service, proposal, projectId, chat } = await setup(t, () => raw)
  for (raw of [
    JSON.stringify({ ...draft, answer: key }).replace('token-', '\\u0074oken-'),
    JSON.stringify({ ...draft, fields: [{ ...field, name: key }] }),
    JSON.stringify(draft).replace('{"name"', '{"__proto__":{},"name"'),
    'NOT JSON',
  ]) {
    await assert.rejects(service.ask(proposal), /incompatible_schema/)
  }
  raw = JSON.stringify(draft)
  await assert.rejects(service.ask(chat), /incompatible_schema/)
  assert.deepEqual(service.list(projectId), [])
})
for (const mode of ['role', 'deleted', 'abort', 'forgotten', 'ignored', 'readonly', 'exception'])
  test('no partial message if ' + mode, async (t) => {
    const control = new AbortController()
    const { service, c, target, proposal, projectId, db, lib, extract } = await setup(t, async () => {
      if (mode === 'role') c.assign({ schema: extract.id })
      if (mode === 'deleted') lib.delete(projectId)
      if (mode === 'abort') control.abort()
      if (mode === 'forgotten') await c.forget(target.id)
      if (mode === 'ignored')
        db.exec('CREATE TRIGGER ignore_advice BEFORE INSERT ON advice BEGIN SELECT RAISE(IGNORE); END;')
      if (mode === 'readonly') db.exec('PRAGMA query_only=ON')
      if (mode === 'exception') throw Error('Bad request ' + key)
      return JSON.stringify(draft)
    })
    const expected = {
      role: 'connection_changed',
      deleted: 'unknown_project',
      abort: 'cancelled',
      forgotten: 'connection_changed',
      ignored: 'save_failed',
      readonly: 'save_failed',
      exception: 'provider_unavailable',
    }
    await assert.rejects(service.ask(proposal, control.signal), (e) => e.message === expected[mode])
    assert.deepEqual(service.list(projectId), [])
  })
