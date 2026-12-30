import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { SavedSchemaDefinition, SchemaNode } from 'extraction/schema'
import { schemaChatReplySchema } from '../../studio/shared/schemaChat.contract.ts'
import { schemaEditResponseSchema } from '../../studio/shared/schemaEdit.contract.ts'
import { resultCorrectionProposalSchema } from '../../studio/shared/resultCorrection.contract.ts'
import { sourceCoverageSchema } from '../../studio/shared/schemaSuggestionSource.contract.ts'
import { deriveSchemaProposal } from '../../studio/shared/schemaChanges.ts'
import type { ModelConfig, Role, Target } from '../src/connections.ts'
import type { Reply, Request } from '../src/transport.ts'
import {
  SchemaAssistant,
  boundChatHistory,
  type CorrectableValue,
  type DocumentMarkdown,
  type LoadedExtraction,
} from '../src/schema-assistant.ts'

const PROJECT_ID = randomUUID()
const SOURCE_A = randomUUID()
const SOURCE_B = randomUUID()
const SCHEMA_ID = randomUUID()
const BASE_REV_ID = randomUUID()
const EXTRACTION_ID = randomUUID()

const makeTarget = (model: string): Target => ({
  id: randomUUID(),
  provider: 'openai',
  model,
  baseUrl: 'https://api.openai.com/v1',
  contextTokens: 128_000,
  maxTokens: 8_192,
  credential: 'session',
})

const makeConfig = (target: Target, apiKey = 'sk-test-secret-key'): ModelConfig => ({
  providerId: target.provider,
  id: target.model,
  baseUrl: target.baseUrl,
  contextTokens: target.contextTokens,
  maxTokens: target.maxTokens,
  apiKey,
})

function harness(options: {
  roles?: Partial<Record<Role, Target>>
  docs?: Record<string, DocumentMarkdown>
  revisions?: Record<string, SavedSchemaDefinition>
  extractions?: Record<string, LoadedExtraction>
  replies: (string | ((req: Request, signal?: AbortSignal) => Promise<string> | string))[]
}) {
  const extractTarget = makeTarget('extract-model')
  const roles: Partial<Record<Role, Target>> = options.roles ?? { chat: extractTarget, extract: extractTarget }
  const seen: { config: ModelConfig; request: Request }[] = []
  let idx = 0
  const assistant = new SchemaAssistant({
    documentMarkdown: (id) => {
      const doc = options.docs?.[id]
      if (!doc) throw Error('invalid_source')
      return doc
    },
    loadExtraction: (id) => {
      const ext = options.extractions?.[id]
      if (!ext) throw Error('invalid_request')
      return ext
    },
    loadSchemaRevision: (id) => options.revisions?.[id] ?? null,
    resolveTarget: (role) => roles[role],
    loadConnection: async (target) => makeConfig(target),
    complete: async (config, request, signal): Promise<Reply> => {
      if (signal?.aborted) throw Error('cancelled')
      seen.push({ config, request })
      const next = options.replies[idx++]
      if (next === undefined) throw Error('unexpected_model_call')
      const text = typeof next === 'function' ? await next(request, signal) : next
      return { text, inputTokens: 100, outputTokens: 50 }
    },
  })
  return { assistant, seen, roles, extractTarget }
}

test('generateSchema builds rich PDF-grounded nested schema with 0 instructions and strict sourceCoverage', async () => {
  const modelReply = JSON.stringify({
    template: {
      _description: 'One numbered burial entry in the register.',
      entry_no: 'integer',
      status: ['confirmed', 'uncertain'],
      tags: ['string'],
      location: {
        _description: 'Where the grave sits in the churchyard.',
        section: 'string',
        plot: 'integer',
      },
      mourners: [
        {
          _description: 'One person named at the burial.',
          name: 'verbatim-string',
        },
      ],
    },
    fieldDescriptions: [
      { path: ['entry_no'], description: 'Entry number printed at the left margin.' },
      { path: ['status'], description: 'Whether the record is confirmed or uncertain.' },
      { path: ['tags'], description: 'Keywords listed for the entry.' },
      { path: ['location', 'section'], description: 'Churchyard section letter.' },
      { path: ['mourners', 'name'], description: 'Full name as printed.' },
    ],
  })

  const { assistant, seen, extractTarget } = harness({
    docs: { [SOURCE_A]: { markdown: '# Register\n\n1. Anna Hansen, section B, plot 12.' } },
    replies: [modelReply],
  })

  const result = await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A],
    recordScope: 'records',
    operationId: randomUUID(),
  })

  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.request.responseFormat, 'json_object')
  assert.equal(seen[0]!.request.schema, undefined)
  assert.equal(seen[0]!.config.id, extractTarget.model)
  assert.ok(seen[0]!.request.user.includes('Anna Hansen'))
  assert.ok(seen[0]!.request.user.includes('MANY records'))

  assert.equal(result.definition.recordScope, 'records')
  assert.equal(result.definition.recordDescription, 'One numbered burial entry in the register.')
  assert.deepEqual(sourceCoverageSchema.parse(result.sourceCoverage), { complete: true })
  assert.equal(result.target.id, extractTarget.id)
  assert.equal(result.summary, 'Initial schema')

  const nodes = result.definition.schemaNodes
  assert.deepEqual(nodes.map((n) => [n.name, n.type]), [
    ['entry_no', 'integer'],
    ['status', 'string'],
    ['tags', 'array'],
    ['location', 'object'],
    ['mourners', 'array'],
  ])
  assert.equal(nodes[0]!.description, 'Entry number printed at the left margin.')
  assert.equal(nodes[0]!.descriptionSource, 'suggested')
  assert.deepEqual(nodes[1]!.type === 'string' && nodes[1]!.allowedValues, ['confirmed', 'uncertain'])
  assert.equal(nodes[2]!.type === 'array' && nodes[2]!.itemType, 'string')
  assert.equal(nodes[3]!.description, 'Where the grave sits in the churchyard.')
  assert.equal(nodes[3]!.descriptionSource, 'suggested')
  assert.equal(nodes[4]!.children?.[0]!.name, 'name')
  assert.equal(nodes[4]!.children?.[0]!.description, 'Full name as printed.')
})

test('generateSchema windows >48k documents, merges level-by-level, and guards merge_input_too_large', async () => {
  const paragraphs = Array.from({ length: 24 }, (_, i) => `Paragraph ${i}: ${'x'.repeat(2500)}`)
  const longMarkdown = paragraphs.join('\n\n')
  assert.ok(longMarkdown.length > 48_000)

  const win1 = JSON.stringify({
    template: { _description: 'One entry.', title: 'string' },
    fieldDescriptions: [{ path: ['title'], description: 'Entry title.' }],
  })
  const win2 = JSON.stringify({
    template: { _description: 'One entry.', year: 'integer' },
    fieldDescriptions: [{ path: ['year'], description: 'Entry year.' }],
  })
  const merged = JSON.stringify({
    template: { _description: 'One entry across the register.', title: 'string', year: 'integer' },
    fieldDescriptions: [
      { path: ['title'], description: 'Entry title.' },
      { path: ['year'], description: 'Entry year.' },
    ],
  })

  const { assistant, seen } = harness({
    docs: { [SOURCE_A]: { markdown: longMarkdown } },
    replies: [win1, win2, merged],
  })

  const result = await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A],
    recordScope: 'document',
    operationId: randomUUID(),
  })

  assert.equal(seen.length, 3)
  assert.ok(seen[2]!.request.user.includes('WINDOW 1 SCHEMA:'))
  assert.ok(seen[2]!.request.user.includes('WINDOW 2 SCHEMA:'))
  assert.deepEqual(result.definition.schemaNodes.map((n) => n.name), ['title', 'year'])

  // Oversized single-window schema triggers merge_input_too_large
  const hugeSchema = JSON.stringify({
    template: { _description: 'Huge', big: 'string' },
    fieldDescriptions: [{ path: ['big'], description: 'd'.repeat(50_000) }],
  })
  const tooLargeHarness = harness({
    docs: { [SOURCE_A]: { markdown: longMarkdown } },
    replies: [hugeSchema, win2],
  })
  await assert.rejects(
    tooLargeHarness.assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      operationId: randomUUID(),
    }),
    /merge_input_too_large/,
  )
})

test('generateSchema supports up to 5 sources, rejects >5, and preserves IDs and researcher notes on regenerate', async () => {
  const baseDef: SavedSchemaDefinition = {
    recordScope: 'records',
    recordDescription: 'One burial entry.',
    schemaNodes: [
      { id: 'keep-title-id', name: 'title', type: 'string', description: 'Researcher custom title note.' },
      { id: 'keep-year-id', name: 'year', type: 'integer', description: 'Old suggested note.', descriptionSource: 'suggested' },
      {
        id: 'keep-group-id',
        name: 'grave',
        type: 'object',
        description: 'Researcher custom group note.',
        children: [{ id: 'keep-plot-id', name: 'plot', type: 'string', description: 'Researcher custom plot note.' }],
      },
    ],
  }

  const regenReply = JSON.stringify({
    template: {
      _description: 'One burial entry.',
      title: 'string',
      year: 'integer',
      grave: { _description: 'Model suggested group note.', plot: 'string' },
      parish: 'string',
    },
    fieldDescriptions: [
      { path: ['title'], description: 'Model suggested title note.' },
      { path: ['year'], description: 'Fresh suggested year note.' },
      { path: ['grave', 'plot'], description: 'Model suggested plot note.' },
      { path: ['parish'], description: 'Parish name.' },
    ],
  })

  const schemaTarget = makeTarget('schema-specialist')
  const chatTarget = makeTarget('chat-model')
  const { assistant, seen } = harness({
    roles: { schema: schemaTarget, chat: chatTarget },
    docs: {
      [SOURCE_A]: { markdown: 'Doc A content' },
      [SOURCE_B]: { markdown: 'Doc B content' },
    },
    revisions: { [BASE_REV_ID]: baseDef },
    replies: [regenReply, regenReply, regenReply],
  })

  const res = await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A, SOURCE_B],
    extractionSchemaId: SCHEMA_ID,
    baseRevisionId: BASE_REV_ID,
    operationId: randomUUID(),
  })

  assert.equal(seen.length, 3)
  assert.equal(seen[0]!.config.id, 'schema-specialist')
  assert.equal(res.definition.recordScope, 'records')
  const byName = new Map(res.definition.schemaNodes.map((n) => [n.name, n]))
  assert.deepEqual(res.noteRewrites?.map(note => [note.path, note.proposed]), [
    [['title'], 'Model suggested title note.'],
    [['grave'], 'Model suggested group note.'],
    [['grave', 'plot'], 'Model suggested plot note.'],
  ])
  // Preserved IDs + researcher note kept (without descriptionSource)
  assert.equal(byName.get('title')!.id, 'keep-title-id')
  assert.equal(byName.get('title')!.description, 'Researcher custom title note.')
  assert.equal(byName.get('title')!.descriptionSource, undefined)
  // Preserved ID + suggested note updated
  assert.equal(byName.get('year')!.id, 'keep-year-id')
  assert.equal(byName.get('year')!.description, 'Fresh suggested year note.')
  assert.equal(byName.get('year')!.descriptionSource, 'suggested')
  // Nested group & child preserved IDs + researcher notes
  assert.equal(byName.get('grave')!.id, 'keep-group-id')
  assert.equal(byName.get('grave')!.description, 'Researcher custom group note.')
  assert.equal(byName.get('grave')!.descriptionSource, undefined)
  assert.equal(byName.get('grave')!.children?.[0]!.id, 'keep-plot-id')
  assert.equal(byName.get('grave')!.children?.[0]!.description, 'Researcher custom plot note.')
  assert.equal(byName.get('grave')!.children?.[0]!.descriptionSource, undefined)
  // New field gets suggested note
  assert.equal(byName.get('parish')!.description, 'Parish name.')
  assert.equal(byName.get('parish')!.descriptionSource, 'suggested')

  // Rejects >5 sources and 0 sources
  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      operationId: randomUUID(),
    }),
    /invalid_request/,
  )
  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [],
      operationId: randomUUID(),
    }),
    /invalid_request/,
  )
})

test('neither Template nor Fields is an implicit Assistant, and invalid intent cannot trigger an edit', async () => {
  const request = { projectId: PROJECT_ID, message: 'What year?', operationId: randomUUID() }
  const isolated = harness({ roles: { schema: makeTarget('template'), extract: makeTarget('fields') }, replies: [] })
  await assert.rejects(isolated.assistant.schemaChat(request), /connection_missing/)
  assert.equal(isolated.seen.length, 0)
  const invalid = harness({ roles: { schema: makeTarget('template'), chat: makeTarget('assistant') }, replies: ['{"answer":""}'] })
  await assert.rejects(invalid.assistant.schemaChat(request), /invalid_model_output/)
  assert.deepEqual(invalid.seen.map(call => call.config.id), ['assistant'])
})

test('schemaChat accepts 20,000 characters and rejects longer messages before any model call', async () => {
  const { assistant, seen } = harness({ roles: { chat: makeTarget('assistant') }, replies: ['{"intent":"edit","focus":null}'] })
  const message = 'x'.repeat(20_000)
  const request = { projectId: PROJECT_ID, message, operationId: randomUUID() }
  await assert.rejects(assistant.schemaChat({ ...request, message: message + 'x' }), /invalid_request/)
  assert.equal(seen.length, 0)
  assert.deepEqual(await assistant.schemaChat(request), { kind: 'instruction' })
  assert.equal(seen.length, 1)
})

test('schemaChat routes all 7 intents, bounds history, and runs multi-window document Q&A', async () => {
  const chatTarget = makeTarget('chat-model')
  const extractTarget = makeTarget('extract-model')

  // Verify bounded history keeps latest messages within ADR 0028's 24k chars / 200 entries and retains prior document note
  const shortHistory = [
    { role: 'note' as const, text: 'The researcher turned to the Source Document "register.pdf".' },
    ...Array.from({ length: 25 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', text: `msg ${i}` })),
  ]
  assert.deepEqual(boundChatHistory(shortHistory), shortHistory)

  const longHistory = [
    { role: 'note' as const, text: 'The researcher turned to the Source Document "register.pdf".' },
    ...Array.from({ length: 205 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', text: `msg ${i}` })),
  ]
  const bounded = boundChatHistory(longHistory)
  assert.equal(bounded[0]!.role, 'note')
  assert.match(bounded[0]!.text, /Earlier messages are left out/)
  assert.equal(bounded[1]!.text, 'The researcher turned to the Source Document "register.pdf".')
  assert.equal(bounded.length, 202) // omission note + doc note + 200 kept messages

  const charHeavyHistory = Array.from({ length: 15 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `${i}:` + 'x'.repeat(2_000),
  }))
  const charBounded = boundChatHistory(charHeavyHistory)
  assert.match(charBounded[0]!.text, /Earlier messages are left out/)
  // Each entry is 2,002 chars -> 11 entries = 22,022 <= 24,000, 12 entries = 24,024 > 24,000
  assert.equal(charBounded.length, 12) // omission note + 11 kept messages

  // 7 intents check
  const cases = [
    { reply: '{"intent":"edit","focus":null}', hasExtraction: false, expected: { kind: 'instruction' } },
    { reply: '{"intent":"none","focus":null}', hasExtraction: false, expected: { kind: 'none' } },
    { reply: '{"intent":"generate","focus":"dates and places"}', hasExtraction: false, expected: { kind: 'requested', action: 'generate', focus: 'dates and places' } },
    { reply: '{"intent":"extract","focus":null}', hasExtraction: false, expected: { kind: 'requested', action: 'extract', focus: null } },
    { reply: '{"intent":"confirm","focus":null}', hasExtraction: false, expected: { kind: 'requested', action: 'confirm', focus: null } },
    { reply: '{"intent":"correct","focus":null}', hasExtraction: false, expected: { kind: 'instruction' } },
    { reply: '{"intent":"correct","focus":null}', hasExtraction: true, expected: { kind: 'requested', action: 'correct', focus: null } },
  ] as const

  for (const c of cases) {
    const { assistant, seen } = harness({
      roles: { chat: chatTarget, extract: extractTarget },
      replies: [c.reply],
    })
    const out = await assistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'test message',
      hasExtraction: c.hasExtraction,
      operationId: randomUUID(),
    })
    assert.deepEqual(schemaChatReplySchema.parse(out), c.expected)
    assert.equal(seen[0]!.config.id, 'chat-model')
  }

  // Multi-window Q&A over a >48k PDF
  const longDoc = Array.from({ length: 24 }, (_, i) => `Section ${i}: ${'a'.repeat(2500)}`).join('\n\n')
  const qa = harness({
    roles: { chat: chatTarget, extract: extractTarget },
    docs: { [SOURCE_A]: { markdown: longDoc } },
    replies: [
      '{"intent":"question","focus":null}',
      '{"answer":"Part 1 has 12 burials."}',
      '{"answer":"Part 2 has 30 burials."}',
      '{"answer":"42 burials in total."}',
    ],
  })
  const answer = await qa.assistant.schemaChat({
    projectId: PROJECT_ID,
    message: 'How many burials are listed?',
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.deepEqual(schemaChatReplySchema.parse(answer), { kind: 'answer', answer: '42 burials in total.' })
  assert.equal(qa.seen.length, 4)
  assert.ok(qa.seen.every(({ config }) => config.id === chatTarget.model))
  assert.ok(qa.seen[3]!.request.user.includes('PART 1:\nPart 1 has 12 burials.'))
  assert.ok(qa.seen[3]!.request.user.includes('PART 2:\nPart 2 has 30 burials.'))
})

test('editSchema returns diffable proposals, respects direct mode, refuses duplicates, and answers questions', async () => {
  const currentSchema: SavedSchemaDefinition = {
    recordScope: 'records',
    recordDescription: 'One burial entry.',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string', description: 'Entry heading.' },
      { id: 'f-count', name: 'count', type: 'string' },
    ],
  }

  // Conversational edit: intent -> edit -> diffable proposal
  const editHarness = harness({
    docs: { [SOURCE_A]: { markdown: '# Register\n\nCount: 4' } },
    replies: [
      '{"intent":"edit","focus":null}',
      JSON.stringify({
        template: { _description: 'One burial entry.', heading: 'string', count: 'integer', year: 'integer' },
        fieldDescriptions: [{ path: ['year'], description: 'Burial year.' }],
      }),
    ],
  })
  const proposed = await editHarness.assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'Rename title to heading, make count integer, add year',
    currentSchema,
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.equal(schemaEditResponseSchema.parse(proposed).status, 'proposed')
  if (proposed.status !== 'proposed') throw Error('expected proposed')
  const applied = deriveSchemaProposal(currentSchema.schemaNodes, proposed).nodes
  assert.deepEqual(
    applied.map((n) => [n.id, n.name, n.type, n.description]),
    [
      ['f-title', 'heading', 'string', 'Entry heading.'],
      ['f-count', 'count', 'integer', undefined],
      [applied[2]!.id, 'year', 'integer', 'Burial year.'],
    ],
  )

  // Direct mode skips intent classification (1 call only)
  const directHarness = harness({
    replies: [JSON.stringify({ template: { _description: 'One burial entry.', title: 'string', count: 'integer' }, fieldDescriptions: [] })],
  })
  const directRes = await directHarness.assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'Make count an integer',
    currentSchema,
    direct: true,
    operationId: randomUUID(),
  })
  assert.equal(directHarness.seen.length, 1)
  assert.equal(directRes.status, 'proposed')

  // Duplicate keys refused before any model call
  const dupHarness = harness({ replies: [] })
  const refused = await dupHarness.assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'change',
    currentSchema: {
      recordDescription: 'One.',
      schemaNodes: [
        { id: 'a', name: 'same', type: 'string' },
        { id: 'b', name: 'same', type: 'integer' },
      ],
    },
    operationId: randomUUID(),
  })
  assert.equal(refused.status, 'refused')
  assert.equal(dupHarness.seen.length, 0)
})

test('proposeCorrections routes value edits, rejections, source-quoted reads, reruns, and template changes', async () => {
  const yearNode: SchemaNode = { id: 'f-year', name: 'year', type: 'integer', description: 'Burial year' }
  const nameNode: SchemaNode = { id: 'f-name', name: 'name', type: 'string' }
  const values: CorrectableValue[] = [
    {
      id: 'v-year-1',
      path: ['records', 0, 'year'],
      node: yearNode,
      processing: 'saved',
      modelValue: 1845,
      evidence: [],
      correction: null,
      historicalCorrection: null,
    },
    {
      id: 'v-name-1',
      path: ['records', 0, 'name'],
      node: nameNode,
      processing: 'saved',
      modelValue: 'Ane Hansen',
      evidence: [],
      correction: { revision: 2, decision: { action: 'EDITED', value: 'Anne Hansen' } },
      historicalCorrection: null,
    },
  ]

  const { assistant } = harness({
    extractions: {
      [EXTRACTION_ID]: {
        extractionId: EXTRACTION_ID,
        snapshotVersion: 3,
        values,
        markdown: '# Register\n\nRecord 1: Anne Hansen, buried 1854.',
      },
    },
    replies: [
      JSON.stringify({
        items: [
          {
            about: 'year of record 1',
            value: 'v1',
            field: 'year',
            scope: 'value',
            remove: false,
            desired: 1854,
            from: 'source',
            quote: 'buried 1854',
            template: null,
          },
          {
            about: 'remove wrong name',
            value: 'v2',
            field: 'name',
            scope: 'value',
            remove: true,
            desired: null,
            from: null,
            quote: null,
            template: null,
          },
        ],
        reply: 'Updated record 1 year to 1854 and rejected the name.',
      }),
    ],
  })

  const proposal = await assistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Fix record 1 year from source and remove the name',
    operationId: randomUUID(),
  })

  const validated = resultCorrectionProposalSchema.parse(proposal)
  assert.equal(validated.extractionId, EXTRACTION_ID)
  assert.equal(validated.snapshotVersion, 3)
  assert.deepEqual(validated.corrections, [
    {
      valueId: 'v-year-1',
      label: 'Record 1 · year',
      action: 'EDITED',
      current: 1845,
      value: 1854,
      expectedRevision: 0,
      reason: 'year of record 1',
    },
    {
      valueId: 'v-name-1',
      label: 'Record 1 · name',
      action: 'REJECTED',
      current: 'Anne Hansen',
      expectedRevision: 2,
      reason: 'remove wrong name',
    },
  ])
  assert.equal(validated.templateChange, null)
  assert.equal(validated.rerun, null)
})

test('all SchemaAssistant methods honor AbortSignal cancellation immediately and mid-flight', async () => {
  const controller = new AbortController()
  const { assistant } = harness({
    docs: { [SOURCE_A]: { markdown: '# Register\n\nContent.' } },
    extractions: {
      [EXTRACTION_ID]: {
        extractionId: EXTRACTION_ID,
        snapshotVersion: 1,
        values: [],
        markdown: '# Register',
      },
    },
    replies: [
      (_req, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Error('cancelled')))
          controller.abort()
        }),
    ],
  })

  await assert.rejects(
    assistant.generateSchema(
      { projectId: PROJECT_ID, sourceRevisionIds: [SOURCE_A], operationId: randomUUID() },
      controller.signal,
    ),
    /cancelled/,
  )

  await assert.rejects(
    assistant.schemaChat(
      { projectId: PROJECT_ID, message: 'hi', operationId: randomUUID() },
      AbortSignal.abort(),
    ),
    /cancelled/,
  )

  await assert.rejects(
    assistant.editSchema(
      {
        projectId: PROJECT_ID,
        instruction: 'add field',
        currentSchema: { recordDescription: 'One.', schemaNodes: [] },
        operationId: randomUUID(),
      },
      AbortSignal.abort(),
    ),
    /cancelled/,
  )

  await assert.rejects(
    assistant.proposeCorrections(
      { projectId: PROJECT_ID, extractionId: EXTRACTION_ID, instruction: 'fix', operationId: randomUUID() },
      AbortSignal.abort(),
    ),
    /cancelled/,
  )
})

test('ordinary document Q&A and non-edit turns route strictly to chat provider even when a template is open and schema uses a remote provider', async () => {
  const localChatTarget: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'local-llama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const remoteSchemaTarget = makeTarget('remote-schema-model')
  const currentSchema: SavedSchemaDefinition = {
    recordScope: 'records',
    recordDescription: 'One burial entry.',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
  }

  const loadedTargets: string[] = []
  const seen: { model: string; stage: string; user: string }[] = []
  const replies: string[] = [
    // 1. editSchema(direct: false) question -> classify + answer on local-llama ONLY
    '{"intent":"question","focus":null}',
    '{"answer":"The register covers 1840–1890."}',
    // 2. editSchema(direct: false) declined -> classify on local-llama ONLY
    '{"intent":"none","focus":null}',
    // 3. editSchema(direct: false) edit -> classify on local-llama, schema-edit on remote-schema-model
    '{"intent":"edit","focus":null}',
    JSON.stringify({
      template: { _description: 'One burial entry.', title: 'string', parish: 'string' },
      fieldDescriptions: [{ path: ['parish'], description: 'Parish name.' }],
    }),
    // 4. editSchema(direct: true) -> remote-schema-model directly
    JSON.stringify({
      template: { _description: 'One burial entry.', title: 'string', year: 'integer' },
      fieldDescriptions: [],
    }),
    // 5. schemaChat -> local-llama ONLY
    '{"intent":"question","focus":null}',
    '{"answer":"Two pages."}',
    // 6. proposeCorrections -> local-llama ONLY
    JSON.stringify({ items: [], reply: 'Nothing to change.' }),
  ]

  const roles: Partial<Record<Role, Target>> = {
    chat: localChatTarget,
    schema: remoteSchemaTarget,
    extract: remoteSchemaTarget,
  }
  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential Parish Register\n\n1840–1890 entries.' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      values: [],
      markdown: '# Confidential Parish Register',
    }),
    resolveTarget: (role) => roles[role],
    loadConnection: async (target) => {
      loadedTargets.push(target.model)
      return makeConfig(target, target.credential === 'none' ? undefined : 'sk-remote-secret-key')
    },
    complete: async (config, request): Promise<Reply> => {
      seen.push({ model: config.id, stage: request.stage, user: request.user })
      const next = replies.shift()
      if (next === undefined) throw Error('unexpected_model_call')
      return { text: next, inputTokens: 100, outputTokens: 50 }
    },
  })

  // 1. Conversational Q&A with a template open MUST stay on local-llama; remote-schema-model is never loaded or called.
  const qaRes = await assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'What years does this register cover?',
    currentSchema,
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.deepEqual(qaRes, { status: 'answered', answer: 'The register covers 1840–1890.' })
  assert.deepEqual(loadedTargets, ['local-llama', 'local-llama'])
  assert.deepEqual(seen.map((s) => [s.model, s.stage]), [
    ['local-llama', 'chat'],
    ['local-llama', 'chat'],
  ])

  // 2. Non-edit declined turn stays on local-llama.
  const declined = await assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'Never mind',
    currentSchema,
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.deepEqual(declined, { status: 'declined' })
  assert.equal(loadedTargets.includes('remote-schema-model'), false)

  // 3. Conversational edit classifies on local-llama and generates template edit on remote-schema-model.
  const editIdx = seen.length
  const editRes = await assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'Add a parish field',
    currentSchema,
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.equal(editRes.status, 'proposed')
  assert.deepEqual(seen.slice(editIdx).map((s) => [s.model, s.stage]), [
    ['local-llama', 'chat'],
    ['remote-schema-model', 'schema-edit'],
  ])

  // 4. Direct edit goes straight to remote-schema-model without calling local-llama.
  const directIdx = seen.length
  const directRes = await assistant.editSchema({
    projectId: PROJECT_ID,
    instruction: 'Add year',
    currentSchema,
    direct: true,
    operationId: randomUUID(),
  })
  assert.equal(directRes.status, 'proposed')
  assert.deepEqual(seen.slice(directIdx).map((s) => [s.model, s.stage]), [
    ['remote-schema-model', 'schema-edit'],
  ])

  // 5. schemaChat always uses chat role (never schema).
  const chatIdx = seen.length
  const chatRes = await assistant.schemaChat({
    projectId: PROJECT_ID,
    message: 'How many pages?',
    activeSourceRevisionId: SOURCE_A,
    currentSchema,
    operationId: randomUUID(),
  })
  assert.deepEqual(chatRes, { kind: 'answer', answer: 'Two pages.' })
  assert.deepEqual(seen.slice(chatIdx).map((s) => [s.model, s.stage]), [
    ['local-llama', 'chat'],
    ['local-llama', 'chat'],
  ])

  // 6. proposeCorrections uses chat role (never schema).
  const corrIdx = seen.length
  await assistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Check values',
    operationId: randomUUID(),
  })
  assert.deepEqual(seen.slice(corrIdx).map((s) => [s.model, s.stage]), [
    ['local-llama', 'result-correction'],
  ])
})

test('editSchema never falls through to schema provider when a classified question returns empty or malformed answer', async () => {
  const localChatTarget: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'local-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const remoteSchemaTarget = makeTarget('remote-schema')
  const currentSchema: SavedSchemaDefinition = {
    recordScope: 'records',
    recordDescription: 'One burial entry.',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
  }

  for (const badAnswer of ['{"answer":""}', '{"answer":"ok","unexpected":true}']) {
    const loadedTargets: string[] = []
    const calledModels: string[] = []
    const replies = ['{"intent":"question","focus":null}', badAnswer]
    const roles: Partial<Record<Role, Target>> = {
      chat: localChatTarget,
      schema: remoteSchemaTarget,
      extract: remoteSchemaTarget,
    }
    const assistant = new SchemaAssistant({
      documentMarkdown: () => ({ markdown: '# Confidential Source\n\nPrivate archival text.' }),
      loadExtraction: () => {
        throw Error('unused')
      },
      resolveTarget: (role) => roles[role],
      loadConnection: async (target) => {
        loadedTargets.push(target.model)
        return makeConfig(target, target.credential === 'none' ? undefined : 'sk-remote')
      },
      complete: async (config) => {
        calledModels.push(config.id)
        const next = replies.shift()
        if (next === undefined) throw Error('unexpected_model_call')
        return { text: next, inputTokens: 10, outputTokens: 10 }
      },
    })

    await assert.rejects(
      assistant.editSchema({
        projectId: PROJECT_ID,
        instruction: 'What dates are mentioned?',
        currentSchema,
        activeSourceRevisionId: SOURCE_A,
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'invalid_model_output',
    )
    assert.deepEqual(loadedTargets, ['local-chat', 'local-chat'])
    assert.deepEqual(calledModels, ['local-chat', 'local-chat'])
  }
})

test('SchemaAssistant rejects active API keys in messages, history, and instructions with secret_in_message before any model call', async () => {
  const secret = 'sk-test-secret-key'
  const otherActiveSecret = 'sk-other-session-secret-999'
  const seenCalls: Request[] = []
  const target = makeTarget('chat-model')
  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Doc' }),
    loadExtraction: () => ({ extractionId: EXTRACTION_ID, snapshotVersion: 1, values: [], markdown: '# Doc' }),
    resolveTarget: () => target,
    loadConnection: async (t) => makeConfig(t, secret),
    containsActiveSecret: (text) => text.includes(otherActiveSecret),
    complete: async (_config, req) => {
      seenCalls.push(req)
      return { text: '{}', inputTokens: 1, outputTokens: 1 }
    },
  })

  await assert.rejects(
    assistant.schemaChat({ projectId: PROJECT_ID, message: `Here is ${secret}`, operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'normal message',
      history: [{ role: 'user', text: `leaked ${otherActiveSecret}` }],
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.editSchema({
      projectId: PROJECT_ID,
      instruction: `Add field using ${secret}`,
      currentSchema: { recordDescription: 'One.', schemaNodes: [] },
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      instructions: `Use ${otherActiveSecret}`,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.proposeCorrections({
      projectId: PROJECT_ID,
      extractionId: EXTRACTION_ID,
      instruction: `Fix with ${secret}`,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(seenCalls.length, 0)
})

test('schemaChat throws invalid_model_output when a classified question returns empty or malformed answer instead of falling back to instruction', async () => {
  for (const badAnswer of ['{"answer":""}', '{"answer":"ok","extra":1}', 'not-json']) {
    const { assistant, seen } = harness({
      docs: { [SOURCE_A]: { markdown: '# Register\n\nPrivate text.' } },
      replies: ['{"intent":"question","focus":null}', badAnswer],
    })
    await assert.rejects(
      assistant.schemaChat({
        projectId: PROJECT_ID,
        message: 'What dates are listed?',
        activeSourceRevisionId: SOURCE_A,
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'invalid_model_output',
    )
    assert.equal(seen.length, 2)
  }
})

test('SchemaAssistant re-validates connection before every model call so mid-flight revocation never sends document contents to a revoked provider', async () => {
  const chatTarget = makeTarget('chat-provider')
  const extractTarget = makeTarget('remote-extract')
  const activeIds = new Set([chatTarget.id, extractTarget.id])
  let roles: Partial<Record<Role, Target>> = { chat: chatTarget, extract: extractTarget }
  const calledStages: Array<{ model: string; stage: string }> = []

  const makeAssistant = (onClassify: () => void) =>
    new SchemaAssistant({
      documentMarkdown: () => ({ markdown: '# Confidential Source\n\nSensitive archive text.' }),
      loadExtraction: () => ({
        extractionId: EXTRACTION_ID,
        snapshotVersion: 1,
        values: [],
        markdown: '# Confidential Source',
      }),
      resolveTarget: (role) => roles[role],
      loadConnection: async (target) => {
        if (!activeIds.has(target.id)) throw Error('connection_changed')
        return makeConfig(target)
      },
      complete: async (config, req): Promise<Reply> => {
        calledStages.push({ model: config.id, stage: req.stage })
        if (req.stage === 'chat' && req.user.includes('(Not needed to classify the message.)')) {
          onClassify()
          return { text: '{"intent":"question","focus":null}', inputTokens: 10, outputTokens: 10 }
        }
        return { text: '{"answer":"should never run"}', inputTokens: 10, outputTokens: 10 }
      },
    })

  // 1. Revoke/forget chat during schemaChat classify -> answer step fails before touching model with document contents.
  const a1 = makeAssistant(() => {
    activeIds.delete(chatTarget.id)
    roles = {}
  })
  await assert.rejects(
    a1.schemaChat({
      projectId: PROJECT_ID,
      message: 'Summarize this source',
      activeSourceRevisionId: SOURCE_A,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_missing' || err.message === 'connection_changed',
  )
  assert.deepEqual(calledStages, [{ model: 'chat-provider', stage: 'chat' }])

  // 2. Forget chat during editSchema classify while extract still exists -> rejects with connection_changed (no fallback to extract).
  calledStages.length = 0
  activeIds.add(chatTarget.id)
  roles = { chat: chatTarget, extract: extractTarget }
  const a2 = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential Source\n\nSensitive archive text.' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: (role) => roles[role],
    loadConnection: async (target) => {
      if (!activeIds.has(target.id)) throw Error('connection_changed')
      return makeConfig(target)
    },
    complete: async (config, req): Promise<Reply> => {
      calledStages.push({ model: config.id, stage: req.stage })
      if (req.stage === 'chat') {
        activeIds.delete(chatTarget.id)
        roles = { extract: extractTarget }
        return { text: '{"intent":"edit","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      return { text: '{}', inputTokens: 10, outputTokens: 10 }
    },
  })
  await assert.rejects(
    a2.editSchema({
      projectId: PROJECT_ID,
      instruction: 'Add a parish field',
      currentSchema: { recordDescription: 'Entry.', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] },
      activeSourceRevisionId: SOURCE_A,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.deepEqual(calledStages, [{ model: 'chat-provider', stage: 'chat' }])

  // 3. Multi-window generateSchema stops immediately if schema target is revoked after window 1.
  calledStages.length = 0
  const schemaTarget = makeTarget('schema-provider')
  const schemaActive = new Set([schemaTarget.id])
  let schemaRoles: Partial<Record<Role, Target>> = { schema: schemaTarget }
  const longDoc = Array.from({ length: 24 }, (_, i) => `Section ${i}: ${'z'.repeat(2500)}`).join('\n\n')
  const a3 = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: longDoc }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: (role) => schemaRoles[role],
    loadConnection: async (target) => {
      if (!schemaActive.has(target.id)) throw Error('connection_changed')
      return makeConfig(target)
    },
    complete: async (config, req): Promise<Reply> => {
      calledStages.push({ model: config.id, stage: req.stage })
      schemaActive.delete(schemaTarget.id)
      schemaRoles = {}
      return {
        text: JSON.stringify({ template: { _description: 'One.', title: 'string' }, fieldDescriptions: [] }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  })
  await assert.rejects(
    a3.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_missing' || err.message === 'connection_changed',
  )
  assert.equal(calledStages.length, 1)
})

test('SchemaAssistant screens template contents (field notes, recordDescription) and Codex auth URLs before any model call, and maps TimeoutError to provider_unavailable', async () => {
  const secret = 'sk-template-field-note-secret-77'
  const oauthUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&state=secret'
  const deviceUrl = 'https://auth.openai.com/codex/device?user_code=ABCD-EFGH'
  const seenCalls: Request[] = []
  const target = makeTarget('chat-model')
  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Doc' }),
    loadExtraction: () => ({ extractionId: EXTRACTION_ID, snapshotVersion: 1, values: [], markdown: '# Doc' }),
    resolveTarget: () => target,
    loadConnection: async (t) => makeConfig(t, secret),
    complete: async (_config, req, signal) => {
      seenCalls.push(req)
      if (signal) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
        })
      }
      return { text: '{}', inputTokens: 1, outputTokens: 1 }
    },
  })

  // Secret pasted into template field note or recordDescription rejected before any model call.
  await assert.rejects(
    assistant.editSchema({
      projectId: PROJECT_ID,
      instruction: 'Add year field',
      currentSchema: {
        recordDescription: 'One record.',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: `Note with ${secret}` }],
      },
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'What does this template extract?',
      currentSchema: {
        recordDescription: `Desc with ${oauthUrl}`,
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }],
      },
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      baseDefinition: {
        recordDescription: 'Entries',
        schemaNodes: [{ id: 'f1', name: 'title', type: 'string', description: `Key: ${secret}` }],
      },
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    assistant.schemaChat({
      projectId: PROJECT_ID,
      message: `Here is my login link ${deviceUrl}`,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(seenCalls.length, 0)

  // TimeoutError AbortSignal maps to provider_unavailable (not cancelled).
  await assert.rejects(
    assistant.schemaChat(
      { projectId: PROJECT_ID, message: 'Slow request', operationId: randomUUID() },
      AbortSignal.timeout(30),
    ),
    (err: Error) => err.message === 'provider_unavailable',
  )
})

test('multi-window Q&A throws invalid_model_output on malformed window reply while allowing valid empty answer', async () => {
  const longDoc = Array.from({ length: 24 }, (_, i) => `Section ${i}: ${'m'.repeat(2500)}`).join('\n\n')

  // 1. Malformed/truncated JSON, wrong shape, or extra properties on any window MUST reject with invalid_model_output (no jsonrepair / silent drop).
  for (const badWindow of [
    '{"answer":"',
    '<think>checking window</think>\n{"answer":"',
    '```json\n{"answer":"cut',
    '<think>unclosed reasoning {"answer":"ok"}',
    'not-json',
    '{"wrong":1}',
    '{"answer":"ok","extra":1}',
    '{"answer":42}',
  ]) {
    const { assistant, seen } = harness({
      docs: { [SOURCE_A]: { markdown: longDoc } },
      replies: [
        '{"intent":"question","focus":null}',
        badWindow,
        '{"answer":"Part 2 has 5 entries."}',
        '{"answer":"5 entries."}',
      ],
    })
    await assert.rejects(
      assistant.schemaChat({
        projectId: PROJECT_ID,
        message: 'How many entries are listed?',
        activeSourceRevisionId: SOURCE_A,
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'invalid_model_output',
    )
    assert.equal(seen.length, 2, `bad window reply ${badWindow} must abort before window 2 and synthesis`)
  }

  // 2. Explicit {"answer":""} (raw, cleanly fenced, or with leading <think>...</think> reasoning) remains valid.
  const okHarness = harness({
    docs: { [SOURCE_A]: { markdown: longDoc } },
    replies: [
      '{"intent":"question","focus":null}',
      '<think>Checking window 1 for entry counts.</think>\n```json\n{"answer":""}\n```',
      '<think>Found 5 entries in window 2.</think>\n{"answer":"Part 2 has 5 entries."}',
      '{"answer":"5 entries in total."}',
    ],
  })
  const okRes = await okHarness.assistant.schemaChat({
    projectId: PROJECT_ID,
    message: 'How many entries are listed?',
    activeSourceRevisionId: SOURCE_A,
    operationId: randomUUID(),
  })
  assert.deepEqual(okRes, { kind: 'answer', answer: '5 entries in total.' })
  assert.ok(okHarness.seen[3]!.request.user.includes('PART 1:\n(nothing relevant)'))
  assert.ok(okHarness.seen[3]!.request.user.includes('PART 2:\nPart 2 has 5 entries.'))
})

test('SchemaAssistant aborts HTTP 400/422 fallback retry immediately if connection is forgotten or reassigned mid-request', async (t) => {
  const { resetTransportCapabilityCaches } = await import('../src/transport.ts')
  resetTransportCapabilityCaches()

  const chatTarget: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'mid-retry-revoke-model',
    baseUrl: 'http://127.0.0.1:18084/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const activeIds = new Set([chatTarget.id])
  let roles: Partial<Record<Role, Target>> = { chat: chatTarget }
  let fetchCount = 0

  t.mock.method(globalThis, 'fetch', async () => {
    fetchCount++
    // Forget the connection while the first HTTP request is in flight.
    activeIds.delete(chatTarget.id)
    roles = {}
    return new Response(
      JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
      { status: 422 },
    )
  })

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: (role) => roles[role],
    loadConnection: async (target) => {
      if (!activeIds.has(target.id)) throw Error('connection_changed')
      return makeConfig(target, undefined)
    },
    // Uses real transport.complete() by default!
  })

  await assert.rejects(
    assistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'Hello?',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_missing' || err.message === 'connection_changed',
  )
  assert.equal(fetchCount, 1, 'transport MUST NOT send a fallback retry after connection is forgotten')
  resetTransportCapabilityCaches()
})

test('boundChatHistory restores the last document-turn note across intervening workflow-step notes', () => {
  const docNote = { role: 'note' as const, text: 'The researcher turned to the Source Document “parish-1850.pdf”.' }
  const stepNote = { role: 'note' as const, text: 'The researcher chose “Catalog” at the step “Record scope”.' }

  // 1. Step note after doc note before cutoff MUST NOT replace doc note attribution.
  const h1 = [
    docNote,
    stepNote,
    ...Array.from({ length: 205 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `turn-${i}`,
    })),
  ]
  const b1 = boundChatHistory(h1)
  assert.match(b1[0]!.text, /Earlier messages are left out/)
  assert.deepEqual(b1[1], docNote)
  assert.equal(b1[2]!.text, 'turn-5')

  // 2. When the first retained entry is itself a workflow-step note, doc note MUST still be prepended before it.
  const h2 = [
    docNote,
    stepNote,
    ...Array.from({ length: 199 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `msg-${i}`,
    })),
  ]
  const b2 = boundChatHistory(h2)
  assert.match(b2[0]!.text, /Earlier messages are left out/)
  assert.deepEqual(b2[1], docNote)
  assert.deepEqual(b2[2], stepNote)
  assert.equal(b2.length, 202)

  // 3. When the first retained entry is itself a document-turn note, do not duplicate an older document note.
  const docNote2 = { role: 'note' as const, text: 'The researcher turned to the Source Document “parish-1860.pdf”.' }
  const h3 = [
    docNote,
    stepNote,
    docNote2,
    ...Array.from({ length: 199 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `later-${i}`,
    })),
  ]
  const b3 = boundChatHistory(h3)
  assert.match(b3[0]!.text, /Earlier messages are left out/)
  assert.deepEqual(b3[1], docNote2)
  assert.equal(b3.length, 201)
})

test('SchemaAssistant aborts HTTP 400/422 fallback retry with connection_changed when remembered credential rotates mid-request', async (t) => {
  const { resetTransportCapabilityCaches } = await import('../src/transport.ts')
  resetTransportCapabilityCaches()

  const chatTarget: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'mid-retry-rotate-model',
    baseUrl: 'http://127.0.0.1:18085/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'remembered',
  }
  let currentKey = 'sk-original-key-111'
  let fetchCount = 0

  t.mock.method(globalThis, 'fetch', async () => {
    fetchCount++
    // Rotate credential in OS keychain while attempt 1 is in flight (same connection ID!).
    currentKey = 'sk-rotated-key-222'
    return new Response(
      JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
      { status: 422 },
    )
  })

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: () => chatTarget,
    loadConnection: async (target) => makeConfig(target, currentKey),
  })

  await assert.rejects(
    assistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'Hello?',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(fetchCount, 1, 'transport MUST NOT retry with obsolete rotated credential')
  resetTransportCapabilityCaches()
})

test('generateSchema accepts >12,000-char regeneration instructions from 100-field notes while rejecting >200,000 chars', async () => {
  const longFieldNotes = Array.from(
    { length: 100 },
    (_, i) => `- field_${i}: ${'n'.repeat(140)}`,
  ).join('\n')
  assert.ok(longFieldNotes.length > 15_000)

  const { assistant, seen } = harness({
    docs: { [SOURCE_A]: { markdown: '# Registry\nEntry 1' } },
    replies: [JSON.stringify({ _description: 'Registry entry', title: 'string' })],
  })
  const result = await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A],
    instructions: longFieldNotes,
    operationId: randomUUID(),
  })
  assert.equal(result.definition.recordDescription, 'Registry entry')
  assert.ok(seen[0]!.request.user.includes('field_99'))

  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      instructions: 'x'.repeat(200_001),
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'invalid_request',
  )
})

test('proposeCorrections aborts with connection_changed when Chat is reassigned during the final keychain secret scan', async () => {
  const remoteA = makeTarget('remote-provider-a')
  const localB: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'local-provider-b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  let activeChat: Target = remoteA
  let scanCalls = 0
  const sentTo: string[] = []

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Register\nYear: 1850' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      markdown: '# Register\nYear: 1850',
      values: [
        {
          id: 'v-year',
          path: ['records', 0, 'year'],
          node: { id: 'n-year', name: 'year', type: 'number' },
          processing: 'saved',
          modelValue: 1850,
          evidence: [],
          editedCells: [],
          reviewRevision: 0,
          correction: null,
          historicalCorrection: null,
        },
      ],
    }),
    resolveTarget: () => activeChat,
    loadConnection: async (target) => makeConfig(target, target.id === remoteA.id ? 'sk-remote-a' : undefined),
    containsAnySecretIn: async () => {
      scanCalls++
      // During the rendered-guidance scan (2nd scan, after loadExtraction), reassign Chat from remote A to local B!
      if (scanCalls === 2) {
        activeChat = localB
      }
      return false
    },
    complete: async (cfg) => {
      sentTo.push(cfg.id)
      return { text: '{"items":[],"reply":"ok"}', inputTokens: 1, outputTokens: 1 }
    },
  })

  await assert.rejects(
    assistant.proposeCorrections({
      projectId: PROJECT_ID,
      extractionId: EXTRACTION_ID,
      instruction: 'Fix the year to 1851',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(scanCalls, 2)
  assert.deepEqual(sentTo, [], 'reassigned Chat MUST NOT send correction prompt or document excerpts to previous provider A')
})

test('proposeCorrections and chat helpers do not false-positive when an unrelated local connection uses dummy API key "test"', async () => {
  const remoteChat = makeTarget('remote-chat')
  const dummyLocalKey = 'test' // Substring of "latest" in resultCorrectionPrompt static boilerplate!
  const sentPrompts: string[] = []

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Registry\nYear: 1850' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      markdown: '# Registry\nYear: 1850',
      values: [
        {
          id: 'v-year',
          path: ['records', 0, 'year'],
          node: { id: 'n-year', name: 'year', type: 'number', description: 'Calendar year' },
          processing: 'saved',
          modelValue: 1850,
          evidence: [{ producer: { raw: 'Year: 1850' } }],
          editedCells: [],
          reviewRevision: 0,
          correction: null,
          historicalCorrection: null,
        },
      ],
    }),
    resolveTarget: () => remoteChat,
    loadConnection: async (target) => makeConfig(target, 'sk-real-remote-key-123'),
    containsAnySecretIn: async (texts) => texts.some((t) => t.includes(dummyLocalKey)),
    complete: async (_cfg, req) => {
      sentPrompts.push(req.user)
      return {
        text: JSON.stringify({
          items: [
            {
              about: 'Fix year',
              value: 'v1',
              field: 'year',
              scope: 'value',
              remove: false,
              desired: 1851,
              from: 'message',
              quote: null,
              template: null,
            },
          ],
          reply: 'Updated year to 1851.',
        }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  })

  // Rendered prompt DOES contain "latest chat message" (which contains "test"), yet proposeCorrections MUST succeed!
  const proposal = await assistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Fix the year to 1851',
    operationId: randomUUID(),
  })
  assert.equal(proposal.corrections.length, 1)
  assert.equal(proposal.corrections[0]!.action, 'EDITED')
  assert.equal(proposal.corrections[0]!.value, 1851)
  assert.ok(sentPrompts[0]!.includes("latest chat message"))

  // Meanwhile, a real secret inside an extracted field note or edited value IS still blocked with secret_in_message.
  const leakedAssistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Registry' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      markdown: '# Registry',
      values: [
        {
          id: 'v-year',
          path: ['records', 0, 'year'],
          node: { id: 'n-year', name: 'year', type: 'number', description: 'Key sk-real-remote-key-123' },
          processing: 'saved',
          modelValue: 1850,
          evidence: [],
          editedCells: [],
          reviewRevision: 0,
          correction: null,
          historicalCorrection: null,
        },
      ],
    }),
    resolveTarget: () => remoteChat,
    loadConnection: async (target) => makeConfig(target, 'sk-real-remote-key-123'),
    containsAnySecretIn: async (texts) => texts.some((t) => t.includes('sk-real-remote-key-123')),
    complete: async () => { throw Error('should_not_send') },
  })
  await assert.rejects(
    leakedAssistant.proposeCorrections({
      projectId: PROJECT_ID,
      extractionId: EXTRACTION_ID,
      instruction: 'Check year',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
})

test('generateSchema via Codex transport aborts before turn/start if Schema role is reassigned during Codex startup', async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { complete } = await import('../src/transport.ts')

  const dir = mkdtempSync(join(tmpdir(), 'free-assistant-codex-revoke-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const logFile = join(dir, 'codex.log')
  const scriptFile = join(dir, 'fake-codex.mjs')
  writeFileSync(logFile, '')
  writeFileSync(
    scriptFile,
    `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const logPath = process.argv[2]
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  appendFileSync(logPath, msg.method + '\\n')
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'openai', cli_auth_credentials_store: 'keyring', mcp_servers: {} } } })
  else if (msg.method === 'account/read') send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { model: 'gpt-5', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, thread: { id: 'th-1', ephemeral: true, modelProvider: 'openai' } } })
  else if (msg.method === 'turn/start') send({ id: msg.id, result: { turn: { id: 'tu-1' } } })
}
`,
  )

  const codexTarget: Target = {
    id: randomUUID(),
    provider: 'codex-cli',
    model: 'gpt-5',
    baseUrl: 'codex://local',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const localTarget: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'local-llama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  let currentSchemaTarget: Target = codexTarget
  let loads = 0

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential Archive' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: () => currentSchemaTarget,
    loadConnection: async (target) => {
      loads++
      // 1=initial load, 2=suggestWindow load, 3=pre-spawn verify, 4=pre-thread/start verify -> reassign during startup!
      if (loads === 4) {
        currentSchemaTarget = localTarget
      }
      return {
        providerId: target.provider,
        id: target.model,
        baseUrl: target.baseUrl,
        contextTokens: target.contextTokens,
        maxTokens: target.maxTokens,
      }
    },
    complete: (cfg, req, sig, beforeRetry) =>
      complete(cfg, req, sig, [process.execPath, scriptFile, logFile], beforeRetry),
  })

  await assert.rejects(
    assistant.generateSchema({
      projectId: PROJECT_ID,
      sourceRevisionIds: [SOURCE_A],
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  const logged = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert.equal(logged.includes('turn/start'), false, 'reassigned Codex MUST NOT receive document contents via turn/start')
})

test('SchemaAssistant screens source Markdown excerpts and schema allowedValues across all four assistant operations, and drops secret-bearing proposed corrections', async () => {
  const otherSecret = 'sk-other-connection-secret-999'
  const authUrl = 'https://auth.openai.com/codex/device?user_code=ABCD-EFGH'
  const target = makeTarget('chat-model')
  let sends = 0

  const makeAssistant = (docText: string, replies: string[] = []) =>
    new SchemaAssistant({
      documentMarkdown: () => ({ markdown: docText }),
      loadExtraction: () => ({
        extractionId: EXTRACTION_ID,
        snapshotVersion: 1,
        markdown: docText,
        values: [
          {
            id: 'v-status',
            path: ['records', 0, 'status'],
            node: { id: 'n-status', name: 'status', type: 'string', allowedValues: ['open', 'closed'] },
            processing: 'saved',
            modelValue: 'open',
            evidence: [],
            editedCells: [],
            reviewRevision: 0,
            correction: null,
            historicalCorrection: null,
          },
          {
            id: 'v-title',
            path: ['records', 0, 'title'],
            node: { id: 'n-title', name: 'title', type: 'string' },
            processing: 'saved',
            modelValue: 'Original',
            evidence: [],
            editedCells: [],
            reviewRevision: 0,
            correction: null,
            historicalCorrection: null,
          },
        ],
      }),
      resolveTarget: () => target,
      loadConnection: async (t) => makeConfig(t, 'sk-primary-key-111'),
      containsAnySecretIn: async (texts) => texts.some((t) => t.includes(otherSecret)),
      complete: async () => {
        sends++
        const next = replies.shift()
        if (next === undefined) throw Error('should_not_send')
        return { text: next, inputTokens: 10, outputTokens: 10 }
      },
    })

  // 1. Source Markdown containing another connection's API key is blocked in generateSchema, schemaChat Q&A, editSchema, and proposeCorrections.
  const secretDocAssistant = makeAssistant(`# Confidential\nLeaked: ${otherSecret}`, ['{"intent":"question","focus":null}'])
  await assert.rejects(
    secretDocAssistant.generateSchema({ projectId: PROJECT_ID, sourceRevisionIds: [SOURCE_A], operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(sends, 0)

  await assert.rejects(
    secretDocAssistant.editSchema({
      projectId: PROJECT_ID,
      instruction: 'Add date field',
      currentSchema: { recordDescription: 'Entry', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] },
      activeSourceRevisionId: SOURCE_A,
      direct: true,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(sends, 0)

  await assert.rejects(
    secretDocAssistant.proposeCorrections({
      projectId: PROJECT_ID,
      extractionId: EXTRACTION_ID,
      instruction: 'Fix status',
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(sends, 0)

  // schemaChat runs classify (no source), then blocks BEFORE sending source Markdown to answerQuestion.
  await assert.rejects(
    secretDocAssistant.schemaChat({
      projectId: PROJECT_ID,
      message: 'What is in the document?',
      activeSourceRevisionId: SOURCE_A,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(sends, 1, 'classify ran without source, but answerQuestion MUST NOT transmit secret-bearing source Markdown')

  // 2. Schema allowedValues containing another connection's API key is blocked before any send.
  sends = 0
  const enumSchema: SavedSchemaDefinition = {
    recordDescription: 'Entry',
    recordScope: 'document',
    schemaNodes: [{ id: 'f1', name: 'tag', type: 'string', allowedValues: ['safe', `leak-${otherSecret}`] }],
  }
  const cleanDocAssistant = makeAssistant('# Clean document')
  await assert.rejects(
    cleanDocAssistant.generateSchema({ projectId: PROJECT_ID, sourceRevisionIds: [SOURCE_A], baseDefinition: enumSchema, operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    cleanDocAssistant.schemaChat({ projectId: PROJECT_ID, message: 'Explain tags', currentSchema: enumSchema, operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  await assert.rejects(
    cleanDocAssistant.editSchema({ projectId: PROJECT_ID, instruction: 'Refine tags', currentSchema: enumSchema, direct: true, operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  const enumCorrAssistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Clean' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      markdown: '# Clean',
      values: [{
        id: 'v1',
        path: ['records', 0, 'tag'],
        node: { id: 'f1', name: 'tag', type: 'string', allowedValues: ['safe', `leak-${otherSecret}`] },
        processing: 'saved',
        modelValue: 'safe',
        evidence: [],
        editedCells: [],
        reviewRevision: 0,
        correction: null,
        historicalCorrection: null,
      }],
    }),
    resolveTarget: () => target,
    loadConnection: async (t) => makeConfig(t, 'sk-primary-key-111'),
    containsAnySecretIn: async (texts) => texts.some((t) => t.includes(otherSecret)),
    complete: async () => { sends++; throw Error('should_not_send') },
  })
  await assert.rejects(
    enumCorrAssistant.proposeCorrections({ projectId: PROJECT_ID, extractionId: EXTRACTION_ID, instruction: 'Check tag', operationId: randomUUID() }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(sends, 0)

  // 3. Model-proposed EDITED values containing a credential or auth URL are dropped while clean proposals remain.
  const proposalAssistant = makeAssistant('# Clean document', [
    JSON.stringify({
      items: [
        { about: 'Bad edit', value: 'v2', field: 'title', scope: 'value', remove: false, desired: `Use ${otherSecret}`, from: 'message', quote: null, template: null },
        { about: 'Good edit', value: 'v1', field: 'status', scope: 'value', remove: false, desired: 'closed', from: 'message', quote: null, template: null },
      ],
      reply: 'Proposed changes.',
    }),
    JSON.stringify({
      items: [
        { about: 'Auth url edit', value: 'v2', field: 'title', scope: 'value', remove: false, desired: `Visit ${authUrl}`, from: 'message', quote: null, template: null },
      ],
      reply: 'Proposed link.',
    }),
  ])
  const p1 = await proposalAssistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Update status and title',
    operationId: randomUUID(),
  })
  assert.equal(p1.corrections.length, 1)
  assert.equal(p1.corrections[0]!.valueId, 'v-status')
  assert.ok(p1.dropped.some((d) => d.includes('proposed value cannot contain credentials.')))

  const p2 = await proposalAssistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Update title',
    operationId: randomUUID(),
  })
  assert.equal(p2.corrections.length, 0)
  assert.ok(p2.dropped.some((d) => d.includes('proposed value cannot contain credentials.')))
})

test('SchemaAssistant screens editable top-level and nested node.id and rejects credentials crossing 48,000-character source window boundaries', async () => {
  const activeSecret = 'sk-active-key-48k-boundary-111'
  const otherSecret = 'sk-other-key-48k-boundary-999'
  const authUrl = 'https://auth.openai.com/codex/device?user_code=STRAD-DLE1'
  const target = makeTarget('chat-model')

  // 1. Top-level and nested editable node.id containing API key or auth URL are blocked across all assistant ops.
  for (const leak of [activeSecret, otherSecret, authUrl]) {
    let sends = 0
    const makeIdAssistant = (valuesNodeId?: string) =>
      new SchemaAssistant({
        documentMarkdown: () => ({ markdown: '# Clean source' }),
        loadExtraction: () => ({
          extractionId: EXTRACTION_ID,
          snapshotVersion: 1,
          markdown: '# Clean source',
          values: [
            {
              id: 'v1',
              path: ['records', 0, 'title'],
              node: { id: valuesNodeId ?? 'safe-id', name: 'title', type: 'string' },
              processing: 'saved',
              modelValue: 'Clean value',
              evidence: [],
              editedCells: [],
              reviewRevision: 0,
              correction: null,
              historicalCorrection: null,
            },
          ],
        }),
        resolveTarget: () => target,
        loadConnection: async (t) => makeConfig(t, activeSecret),
        containsAnySecretIn: async (texts) => texts.some((t) => t.includes(otherSecret)),
        complete: async () => {
          sends++
          throw Error('should_not_send')
        },
      })

    const topLevelSchema = {
      recordDescription: 'Clean record',
      schemaNodes: [{ id: `fld-${leak}`, name: 'title', type: 'string' as const }],
    }
    const nestedSchema = {
      recordDescription: 'Clean record',
      schemaNodes: [
        {
          id: 'group-1',
          name: 'details',
          type: 'object' as const,
          children: [{ id: `nested-${leak}`, name: 'year', type: 'integer' as const }],
        },
      ],
    }

    const assistant = makeIdAssistant()
    for (const schema of [topLevelSchema, nestedSchema]) {
      await assert.rejects(
        assistant.generateSchema({
          projectId: PROJECT_ID,
          sourceRevisionIds: [SOURCE_A],
          baseDefinition: schema,
          operationId: randomUUID(),
        }),
        (err: Error) => err.message === 'secret_in_message',
      )
      await assert.rejects(
        assistant.schemaChat({
          projectId: PROJECT_ID,
          message: 'Explain this schema',
          currentSchema: schema,
          operationId: randomUUID(),
        }),
        (err: Error) => err.message === 'secret_in_message',
      )
      await assert.rejects(
        assistant.editSchema({
          projectId: PROJECT_ID,
          instruction: 'Add a date field',
          currentSchema: schema,
          direct: true,
          operationId: randomUUID(),
        }),
        (err: Error) => err.message === 'secret_in_message',
      )
    }
    const corrAssistant = makeIdAssistant(`val-${leak}`)
    await assert.rejects(
      corrAssistant.proposeCorrections({
        projectId: PROJECT_ID,
        extractionId: EXTRACTION_ID,
        instruction: 'Check title',
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'secret_in_message',
    )
    assert.equal(sends, 0, `no provider request may be sent when node.id contains ${leak}`)
  }

  // 2. Credential straddling character 48,000 inside a single long paragraph (no \n\n) splits into two clean windows,
  //    yet MUST be rejected BEFORE any window is sent in generateSchema and schemaChat.
  for (const leak of [activeSecret, otherSecret, authUrl]) {
    const half = Math.floor(leak.length / 2)
    const straddlingParagraph = 'A'.repeat(48_000 - half) + leak + 'B'.repeat(2_000)
    assert.equal(straddlingParagraph.slice(0, 48_000).includes(leak), false, 'first window half must be individually clean')
    assert.equal(straddlingParagraph.slice(48_000).includes(leak), false, 'second window half must be individually clean')

    let genSends = 0
    const genAssistant = new SchemaAssistant({
      documentMarkdown: () => ({ markdown: straddlingParagraph }),
      loadExtraction: () => { throw Error('unused') },
      resolveTarget: () => target,
      loadConnection: async (t) => makeConfig(t, activeSecret),
      containsAnySecretIn: async (texts) => texts.some((t) => t.includes(otherSecret)),
      complete: async () => {
        genSends++
        throw Error('should_not_send')
      },
    })
    await assert.rejects(
      genAssistant.generateSchema({
        projectId: PROJECT_ID,
        sourceRevisionIds: [SOURCE_A],
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'secret_in_message',
    )
    assert.equal(genSends, 0, 'generateSchema MUST NOT send window 1 when a credential straddles char 48,000')

    let chatAnswerSends = 0
    const chatAssistant = new SchemaAssistant({
      documentMarkdown: () => ({ markdown: straddlingParagraph }),
      loadExtraction: () => { throw Error('unused') },
      resolveTarget: () => target,
      loadConnection: async (t) => makeConfig(t, activeSecret),
      containsAnySecretIn: async (texts) => texts.some((t) => t.includes(otherSecret)),
      complete: async (_cfg, req) => {
        if (req.user.includes('Source document:')) {
          chatAnswerSends++
          throw Error('should_not_send_window')
        }
        return { text: '{"intent":"question","focus":null}', inputTokens: 10, outputTokens: 10 }
      },
    })
    await assert.rejects(
      chatAssistant.schemaChat({
        projectId: PROJECT_ID,
        message: 'What does the document say?',
        activeSourceRevisionId: SOURCE_A,
        operationId: randomUUID(),
      }),
      (err: Error) => err.message === 'secret_in_message',
    )
    assert.equal(chatAnswerSends, 0, 'schemaChat MUST NOT send window 1 when a credential straddles char 48,000')
  }
})

test('SchemaAssistant snapshots effective targets before async credential screening and aborts with connection_changed if reassigned mid-scan', async () => {
  const targetA = makeTarget('local-model-a')
  const targetB = makeTarget('remote-model-b')
  const schema = {
    recordDescription: 'Clean record',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }],
  }

  for (const op of ['schemaChat', 'generateSchema', 'editSchema', 'proposeCorrections'] as const) {
    let activeTarget: Target = targetA
    const sentModels: string[] = []
    let releaseScan!: () => void
    const scanStarted = new Promise<void>((resolve) => {
      releaseScan = resolve
    })
    let allowScanDone!: () => void
    const scanGate = new Promise<void>((resolve) => {
      allowScanDone = resolve
    })

    const assistant = new SchemaAssistant({
      documentMarkdown: () => ({ markdown: '# Confidential' }),
      loadExtraction: () => ({
        extractionId: EXTRACTION_ID,
        snapshotVersion: 1,
        markdown: '# Confidential',
        values: [],
      }),
      resolveTarget: () => activeTarget,
      loadConnection: async (t) => makeConfig(t, `key-${t.model}`),
      containsAnySecretIn: async () => {
        releaseScan()
        await scanGate
        return false
      },
      complete: async (cfg) => {
        sentModels.push(cfg.id)
        return { text: '{"intent":"question","focus":null}', inputTokens: 1, outputTokens: 1 }
      },
    })

    const pending =
      op === 'schemaChat'
        ? assistant.schemaChat({ projectId: PROJECT_ID, message: 'Summarize', activeSourceRevisionId: SOURCE_A, operationId: randomUUID() })
        : op === 'generateSchema'
          ? assistant.generateSchema({ projectId: PROJECT_ID, sourceRevisionIds: [SOURCE_A], operationId: randomUUID() })
          : op === 'editSchema'
            ? assistant.editSchema({ projectId: PROJECT_ID, instruction: 'Add date', currentSchema: schema, activeSourceRevisionId: SOURCE_A, operationId: randomUUID() })
            : assistant.proposeCorrections({ projectId: PROJECT_ID, extractionId: EXTRACTION_ID, instruction: 'Fix title', operationId: randomUUID() })

    await scanStarted
    // Reassign from local A to remote B while async credential screening is pending!
    activeTarget = targetB
    allowScanDone()

    await assert.rejects(pending, (err: Error) => err.message === 'connection_changed')
    assert.deepEqual(sentModels, [], `${op} MUST NOT dispatch to provider B when reassigned during credential screening`)
  }
})

test('SchemaAssistant detects OS-keychain credential rotation between editSchema classification and source-bearing template edit', async () => {
  const sharedTarget: Target = {
    id: randomUUID(),
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 128_000,
    maxTokens: 16_384,
    credential: 'remembered',
  }
  let currentKey = 'sk-original-remembered-key-111'
  const usedKeys: Array<{ stage: string; apiKey?: string }> = []

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Confidential Register' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: () => sharedTarget,
    loadConnection: async (target) => makeConfig(target, currentKey),
    complete: async (config, request) => {
      usedKeys.push({ stage: request.stage, apiKey: config.apiKey })
      if (request.stage === 'chat') {
        // Rotate OS-keychain credential while intent classification is running!
        currentKey = 'sk-rotated-remembered-key-999'
        return { text: '{"intent":"edit","focus":null}', inputTokens: 10, outputTokens: 10 }
      }
      throw Error('should_not_send_with_rotated_credential')
    },
  })

  await assert.rejects(
    assistant.editSchema({
      projectId: PROJECT_ID,
      instruction: 'Add a burial date field',
      currentSchema: { recordDescription: 'Burial entry', schemaNodes: [{ id: 'f1', name: 'name', type: 'string' }] },
      activeSourceRevisionId: SOURCE_A,
      operationId: randomUUID(),
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.deepEqual(usedKeys, [{ stage: 'chat', apiKey: 'sk-original-remembered-key-111' }])
})

test('generateSchema requests union across single-document windows and shared-fields intersection across multiple documents', async () => {
  const target = makeTarget('schema-model')
  const prompts: string[] = []
  const longSingleDoc = 'A'.repeat(49_000) + '\n\n' + 'B'.repeat(2_000)

  const assistant = new SchemaAssistant({
    documentMarkdown: (id) => ({ markdown: id === SOURCE_A ? longSingleDoc : '# Second Document\nTitle and Author' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: () => target,
    loadConnection: async (t) => makeConfig(t, 'sk-schema-key'),
    complete: async (_cfg, req) => {
      prompts.push(req.user)
      return {
        text: JSON.stringify({
          template: { _description: 'One document record.', title: 'string' },
          fieldDescriptions: [{ path: ['title'], description: 'Document title.' }],
        }),
        inputTokens: 10,
        outputTokens: 10,
      }
    },
  })

  // 1. Single >48k document: window reduction requests union ("keep every field found in any of them").
  await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A],
    recordScope: 'document',
    operationId: randomUUID(),
  })
  const windowReducePrompt = prompts.find(p => p.includes('WINDOW 1') && p.includes('WINDOW 2'))
  assert.ok(windowReducePrompt, 'long single document triggers window reduction')
  assert.ok(windowReducePrompt.includes('keep every field found in any of them'))

  // 2. Multi-document Batch Schema Suggestion: cross-document reduction requests shared fields ONLY.
  prompts.length = 0
  await assistant.generateSchema({
    projectId: PROJECT_ID,
    sourceRevisionIds: [SOURCE_A, SOURCE_B],
    recordScope: 'document',
    operationId: randomUUID(),
  })
  const batchMergePrompt = prompts.find(p => p.includes('DOCUMENT 1') && p.includes('DOCUMENT 2'))
  assert.ok(batchMergePrompt, 'multi-document suggestion triggers cross-document reduction')
  assert.ok(
    batchMergePrompt.includes('only fields present in every supplied Source Document suggestion'),
    'multi-document Batch Schema Suggestion must request shared fields per CONTEXT.md',
  )
  assert.equal(batchMergePrompt.includes('keep every field found in any of them'), false)
})

test('proposeCorrections never emits lone UTF-16 surrogates when truncating templateChange at 2,000 code units', async () => {
  const target = makeTarget('chat-model')
  const emojiAtBoundary = 'a'.repeat(1999) + '📄'
  assert.equal(emojiAtBoundary.length, 2001)

  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: '# Sample\nTitle: Atlante' }),
    loadExtraction: () => ({
      extractionId: EXTRACTION_ID,
      snapshotVersion: 1,
      markdown: '# Sample\nTitle: Atlante',
      values: [
        {
          id: 'v1',
          path: ['records', 0, 'title'],
          node: { id: 'f1', name: 'title', type: 'string' },
          processing: 'saved',
          modelValue: 'Atlante',
          evidence: [],
          correction: null,
          historicalCorrection: null,
        },
      ],
    }),
    resolveTarget: () => target,
    loadConnection: async (t) => makeConfig(t, 'sk-chat-key'),
    complete: async () => ({
      text: JSON.stringify({
        items: [
          {
            about: 'Add page icon field',
            value: null,
            field: 'icon',
            scope: 'field',
            remove: false,
            desired: null,
            from: 'message',
            quote: null,
            template: emojiAtBoundary,
          },
        ],
        reply: 'Template update needed.',
      }),
      inputTokens: 10,
      outputTokens: 10,
    }),
  })

  const proposal = await assistant.proposeCorrections({
    projectId: PROJECT_ID,
    extractionId: EXTRACTION_ID,
    instruction: 'Add an icon field',
    operationId: randomUUID(),
  })
  assert.equal(typeof proposal.templateChange, 'string')
  assert.equal(proposal.templateChange!.length, 1999)
  assert.equal(proposal.templateChange!.isWellFormed(), true, 'truncated templateChange must never end in a lone high surrogate')
  assert.equal(/\\u[dD][89aAbBcCdDeEfF][0-9a-fA-F]{2}/.test(JSON.stringify(proposal)), false)
})

test('SchemaAssistant snapshots Codex auth epoch before pre-screening and rejects with connection_changed across all 4 operations if epoch advances mid-scan (#1)', async () => {
  const codexTarget: Target = {
    id: randomUUID(),
    provider: 'codex-cli',
    model: 'gpt-5',
    baseUrl: 'codex://local',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const schema = {
    recordDescription: 'Clean record',
    schemaNodes: [{ id: 'f1', name: 'title', type: 'string' as const }],
  }

  for (const op of ['generateSchema', 'schemaChat', 'editSchema', 'proposeCorrections'] as const) {
    let codexEpoch = 0
    let dispatches = 0
    let scanStarted!: () => void
    const hitScan = new Promise<void>((resolve) => { scanStarted = resolve })
    let releaseScan!: () => void
    const scanGate = new Promise<void>((resolve) => { releaseScan = resolve })

    const assistant = new SchemaAssistant({
      documentMarkdown: () => ({ markdown: '# Confidential' }),
      loadExtraction: () => ({
        extractionId: EXTRACTION_ID,
        snapshotVersion: 1,
        markdown: '# Confidential',
        values: [],
      }),
      resolveTarget: () => codexTarget,
      getCodexAuthEpoch: () => codexEpoch,
      loadConnection: async (t) => ({
        providerId: t.provider,
        id: t.model,
        baseUrl: t.baseUrl,
        contextTokens: t.contextTokens,
        maxTokens: t.maxTokens,
        codexAuthEpoch: codexEpoch,
      }),
      containsAnySecretIn: async () => {
        scanStarted()
        await scanGate
        return false
      },
      complete: async () => {
        dispatches++
        return { text: '{"intent":"question","focus":null}', inputTokens: 1, outputTokens: 1 }
      },
    })

    const pending =
      op === 'generateSchema'
        ? assistant.generateSchema({ projectId: PROJECT_ID, sourceRevisionIds: [SOURCE_A], operationId: randomUUID() })
        : op === 'schemaChat'
          ? assistant.schemaChat({ projectId: PROJECT_ID, message: 'Summarize', activeSourceRevisionId: SOURCE_A, operationId: randomUUID() })
          : op === 'editSchema'
            ? assistant.editSchema({ projectId: PROJECT_ID, instruction: 'Add date', currentSchema: schema, activeSourceRevisionId: SOURCE_A, operationId: randomUUID() })
            : assistant.proposeCorrections({ projectId: PROJECT_ID, extractionId: EXTRACTION_ID, instruction: 'Fix title', operationId: randomUUID() })

    await hitScan
    // Codex login/logout advances epoch 0 -> 1 BEFORE first loadConnection!
    codexEpoch = 1
    releaseScan()

    await assert.rejects(pending, (err: Error) => err.message === 'connection_changed')
    assert.equal(dispatches, 0, `${op} MUST NOT dispatch at epoch 1 when Codex auth changed during pre-screening`)
  }
})
