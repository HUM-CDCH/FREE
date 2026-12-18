import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture } from './archive.mts'
import {
  PROJECT_CHAT_APPEND_LIMIT,
  PROJECT_CHAT_READ_LIMIT,
  PROJECT_CHAT_TEXT_LIMIT,
  ProjectChatStore,
} from '../src/project-chat.ts'

test('project chat supports all Studio and Desktop entry kinds, ordering, and project cascade', (t) => {
  const { q, lib } = fixture(t)
  const chat = new ProjectChatStore(q)
  const p1 = lib.create('First')
  const p2 = lib.create('Second')
  const docId = randomUUID()
  const extractionId = randomUUID()
  const revId = randomUUID()

  assert.deepEqual(chat.list(p1.id), [])

  const entries = [
    { kind: 'message', role: 'user', text: 'What is in this archive?' },
    { kind: 'message', role: 'assistant', text: 'It contains registry entries.' },
    { kind: 'instruction', text: 'Capture dates as ISO' },
    { kind: 'instruction', text: 'What dates appear?', answer: '1900–1945' },
    { kind: 'step', title: 'Record scope', choice: 'Many records per document' },
    { kind: 'document', sourceDocumentId: docId, name: 'Catalog.pdf' },
    { kind: 'proposal', status: 'pending', summary: 'Add year field', payload: { field: 'year' } },
    { kind: 'extraction-summary', text: 'Extracted 12 records', extractionId },
    { kind: 'edit-result', text: 'Applied template edit', schemaRevisionId: revId, status: 'applied' },
    { kind: 'error', text: 'Provider timed out', code: 'provider_unavailable' },
  ] as const

  const saved = entries.map((entry) => chat.append(p1.id, entry))
  chat.append(p2.id, { kind: 'message', role: 'user', text: 'Isolated project' })

  const listed = chat.list(p1.id)
  assert.equal(listed.length, entries.length)
  assert.deepEqual(listed, saved)
  for (let i = 0; i < listed.length; i++) {
    assert.equal(listed[i].id, listed[i].projectChatEntryId)
    assert.equal(listed[i].projectId, p1.id)
    assert.ok(listed[i].createdAt.endsWith('Z'))
    if (i > 0) assert.ok(listed[i].position > listed[i - 1].position)
  }

  // Deleting p1 cascades its chat rows without affecting p2.
  lib.delete(p1.id)
  assert.deepEqual(chat.list(p1.id), [])
  assert.equal(chat.list(p2.id).length, 1)
})

test('append and appendMany are idempotent by entry ID and reject cross-project ID reuse', (t) => {
  const { q, lib } = fixture(t)
  const chat = new ProjectChatStore(q)
  const p1 = lib.create('One')
  const p2 = lib.create('Two')
  const fixedId = randomUUID()

  const first = chat.append(p1.id, { kind: 'message', role: 'user', text: 'Hello' }, fixedId)
  const repeated = chat.append(p1.id, { kind: 'message', role: 'user', text: 'Hello' }, fixedId)
  assert.deepEqual(repeated, first)
  assert.equal(chat.list(p1.id).length, 1)

  assert.throws(
    () => chat.append(p2.id, { kind: 'message', role: 'user', text: 'Reuse' }, fixedId),
    /invalid_request/,
  )

  const idA = randomUUID()
  const idB = randomUUID()
  const batch = chat.appendMany(p1.id, [
    { projectChatEntryId: fixedId, entry: { kind: 'message', role: 'user', text: 'Skipped duplicate' } },
    { projectChatEntryId: idA, entry: { kind: 'instruction', text: 'Keep dates' } },
    { id: idB, entry: { kind: 'step', title: 'Scope', choice: 'Article' } },
    { id: idA, entry: { kind: 'instruction', text: 'Duplicate inside same batch' } },
  ])
  assert.equal(batch.length, 2)
  assert.deepEqual(batch.map((r) => r.id), [idA, idB])
  assert.equal(chat.list(p1.id).length, 3)

  assert.throws(() => chat.appendMany(p1.id, []), /invalid_request/)
  assert.throws(
    () =>
      chat.appendMany(
        p1.id,
        Array.from({ length: PROJECT_CHAT_APPEND_LIMIT + 1 }, () => ({
          entry: { kind: 'message', role: 'user', text: 'x' },
        })),
      ),
    /invalid_request/,
  )
})

test('updateProposalStatus transitions status and rejects non-proposal entries', (t) => {
  const { q, lib } = fixture(t)
  const chat = new ProjectChatStore(q)
  const p = lib.create('Proposals')
  const other = lib.create('Other')

  const proposal = chat.append(p.id, {
    kind: 'proposal',
    status: 'pending',
    summary: 'Add field',
    payload: { add: ['date'] },
  })
  const msg = chat.append(p.id, { kind: 'message', role: 'user', text: 'Not a proposal' })

  const accepted = chat.updateProposalStatus(p.id, proposal.id, 'accepted')
  assert.equal(accepted.entry.kind, 'proposal')
  assert.equal(accepted.entry.status, 'accepted')

  const discarded = chat.updateProposalStatus(p.id, proposal.id, 'discarded')
  assert.equal(discarded.entry.kind, 'proposal')
  assert.equal(discarded.entry.status, 'discarded')

  assert.throws(() => chat.updateProposalStatus(p.id, msg.id, 'accepted'), /invalid_request/)
  assert.throws(() => chat.updateProposalStatus(other.id, proposal.id, 'accepted'), /invalid_request/)
  assert.throws(() => chat.updateProposalStatus(p.id, randomUUID(), 'accepted'), /invalid_request/)
  assert.throws(() => chat.updateProposalStatus(p.id, proposal.id, 'bad' as never), /invalid_request/)
})

test('remove deletes only instruction entries (ADR 0028) and clear mutates only the targeted project', (t) => {
  const { q, lib } = fixture(t)
  const chat = new ProjectChatStore(q)
  const p1 = lib.create('P1')
  const p2 = lib.create('P2')

  const a = chat.append(p1.id, { kind: 'instruction', text: 'Instruction A' })
  const b = chat.append(p1.id, { kind: 'instruction', text: 'Instruction B' })
  const msg = chat.append(p1.id, { kind: 'message', role: 'user', text: 'Ordinary message' })
  const step = chat.append(p1.id, { kind: 'step', title: 'Scope', choice: 'Article' })
  const doc = chat.append(p1.id, { kind: 'document', sourceDocumentId: randomUUID(), name: 'Source.pdf' })
  const proposal = chat.append(p1.id, { kind: 'proposal', status: 'pending', summary: 'Add field' })
  const c = chat.append(p2.id, { kind: 'message', role: 'user', text: 'Stay' })

  assert.equal(chat.remove(p1.id, a.id), true)
  assert.equal(chat.remove(p1.id, a.id), false)
  // Non-instruction entries MUST be rejected with invalid_request and remain intact in SQLite.
  for (const protectedEntry of [msg, step, doc, proposal]) {
    assert.throws(() => chat.remove(p1.id, protectedEntry.id), /invalid_request/)
  }
  assert.deepEqual(
    chat.list(p1.id).map((r) => r.id),
    [b.id, msg.id, step.id, doc.id, proposal.id],
  )

  chat.clear(p1.id)
  assert.deepEqual(chat.list(p1.id), [])
  assert.deepEqual(chat.list(p2.id).map((r) => r.id), [c.id])
  assert.throws(() => chat.clear(randomUUID()), /unknown_project/)
})

test('enforces 20,000-char text cap, preserves all entries beyond 500 without pruning, and rejects forbidden keys', (t) => {
  const { q, lib } = fixture(t)
  const chat = new ProjectChatStore(q)
  const p = lib.create('Limits')

  // Boundary text lengths
  const maxEntry = chat.append(p.id, { kind: 'message', role: 'assistant', text: 'a'.repeat(PROJECT_CHAT_TEXT_LIMIT) })
  assert.equal(maxEntry.entry.kind === 'message' && maxEntry.entry.text.length, PROJECT_CHAT_TEXT_LIMIT)

  assert.throws(
    () => chat.append(p.id, { kind: 'message', role: 'assistant', text: 'a'.repeat(PROJECT_CHAT_TEXT_LIMIT + 1) }),
    /invalid_request/,
  )
  assert.throws(() => chat.append(p.id, { kind: 'message', role: 'user', text: '' }), /invalid_request/)
  assert.throws(() => chat.append(randomUUID(), { kind: 'message', role: 'user', text: 'ok' }), /unknown_project/)
  assert.throws(() => chat.append('not-a-uuid', { kind: 'message', role: 'user', text: 'ok' }), /invalid_request/)
  assert.throws(
    () =>
      chat.append(
        p.id,
        JSON.parse('{"kind":"proposal","status":"pending","payload":{"__proto__":{"polluted":true}}}'),
      ),
    /invalid_request/,
  )

  // ADR 0028: appending beyond 500 entries NEVER deletes entry 1 from SQLite, and default list returns up to 1,000.
  chat.clear(p.id)
  const total = 512
  for (let i = 1; i <= total; i++) {
    chat.append(p.id, { kind: 'message', role: 'user', text: `msg-${i}` })
  }
  const kept = chat.list(p.id)
  assert.equal(kept.length, total)
  assert.equal(kept[0].entry.kind === 'message' && kept[0].entry.text, 'msg-1')
  assert.equal(kept.at(-1)!.entry.kind === 'message' && kept.at(-1)!.entry.text, `msg-${total}`)

  // Even beyond PROJECT_CHAT_READ_LIMIT (1,000), older rows remain stored in SQLite while list() returns the latest 1,000.
  for (let i = total + 1; i <= PROJECT_CHAT_READ_LIMIT + 5; i++) {
    chat.append(p.id, { kind: 'message', role: 'user', text: `msg-${i}` })
  }
  const latestWindow = chat.list(p.id)
  assert.equal(latestWindow.length, PROJECT_CHAT_READ_LIMIT)
  assert.equal(latestWindow[0].entry.kind === 'message' && latestWindow[0].entry.text, 'msg-6')
  assert.equal(
    latestWindow.at(-1)!.entry.kind === 'message' && latestWindow.at(-1)!.entry.text,
    `msg-${PROJECT_CHAT_READ_LIMIT + 5}`,
  )
  const rowCount = Number(
    (q.db.prepare('SELECT count(*) AS n FROM project_chat WHERE projectId=?').get(p.id) as { n: number }).n,
  )
  assert.equal(rowCount, PROJECT_CHAT_READ_LIMIT + 5)
  const firstRow = q.db
    .prepare('SELECT entry FROM project_chat WHERE projectId=? ORDER BY ordinal ASC LIMIT 1')
    .get(p.id) as { entry: string }
  assert.equal(JSON.parse(firstRow.entry).text, 'msg-1')
})

test('ProjectChatStore rejects active secrets and Codex login URLs with secret_in_message without writing to SQLite', (t) => {
  const { q, lib } = fixture(t)
  const secret = 'sk-never-persist-987654'
  const chat = new ProjectChatStore(q, (text) => text.includes(secret))
  const standaloneChat = new ProjectChatStore(q)
  const p = lib.create('Secret Guard')

  assert.throws(
    () => chat.append(p.id, { kind: 'message', role: 'user', text: `oops ${secret}` }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () => chat.append(p.id, { kind: 'instruction', text: 'safe', answer: `leaked ${secret}` }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () => chat.append(p.id, { kind: 'proposal', status: 'pending', summary: 'safe', payload: { nested: [secret] } }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () =>
      chat.appendMany(p.id, [
        { entry: { kind: 'message', role: 'user', text: 'clean first' } },
        { entry: { kind: 'error', text: `failed with ${secret}` } },
      ]),
    (err: Error) => err.message === 'secret_in_message',
  )
  for (const authUrl of [
    'https://auth.openai.com/oauth/authorize?response_type=code&state=secret',
    'https://auth.openai.com/codex/device?user_code=ABCD-EFGH',
  ]) {
    assert.throws(
      () => standaloneChat.append(p.id, { kind: 'message', role: 'user', text: `Login link: ${authUrl}` }),
      (err: Error) => err.message === 'secret_in_message',
    )
  }
  assert.deepEqual(chat.list(p.id), [])

  // Structural JSON property names ("text", "name", "role", "kind") MUST NOT false-positive when a local dummy key matches them.
  const dummyChat = new ProjectChatStore(q, (s) => s.includes('text') || s.includes('name') || s.includes('user'))
  const msg = dummyChat.append(p.id, { kind: 'message', role: 'user', text: 'Hello world' })
  assert.equal(msg.entry.kind, 'message')
  const doc = dummyChat.append(p.id, { kind: 'document', sourceDocumentId: randomUUID(), name: 'register.pdf' })
  assert.equal(doc.entry.kind, 'document')
  assert.throws(
    () => dummyChat.append(p.id, { kind: 'message', role: 'user', text: 'contains text in value' }),
    (err: Error) => err.message === 'secret_in_message',
  )

  // Dynamic property keys inside proposal.payload and extraction-summary.details MUST be screened for secrets and auth URLs.
  const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&state=key-leak'
  assert.throws(
    () => chat.append(p.id, { kind: 'proposal', status: 'pending', summary: 'safe', payload: { [secret]: 'harmless' } }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () =>
      chat.append(p.id, {
        kind: 'proposal',
        status: 'pending',
        summary: 'safe',
        payload: { nested: [{ [authUrl]: 1 }] },
      }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () =>
      chat.append(p.id, {
        kind: 'extraction-summary',
        text: 'safe summary',
        details: { [secret]: true },
      }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.throws(
    () =>
      standaloneChat.append(p.id, {
        kind: 'extraction-summary',
        text: 'safe summary',
        details: { deep: { [authUrl]: 'ok' } },
      }),
    (err: Error) => err.message === 'secret_in_message',
  )
  assert.equal(chat.list(p.id).length, 2, 'rejected dynamic-key payloads must not write to SQLite')

  // #4: Legitimate instruction pairing a website URL in text and an email address in answer MUST be accepted.
  const legit = standaloneChat.append(p.id, {
    kind: 'instruction',
    text: 'https://example.org',
    answer: 'editor@example.org',
  })
  assert.equal(legit.entry.kind, 'instruction')
  assert.equal(legit.entry.text, 'https://example.org')
  assert.equal(legit.entry.answer, 'editor@example.org')

  // #2: Valid RFC 3986 userinfo containing parentheses or apostrophes MUST still be rejected.
  for (const credUrl of [
    'https://reader:p(ass)@example.org/file',
    "https://O'Neil:example@example.org/doc",
  ]) {
    assert.throws(
      () => standaloneChat.append(p.id, { kind: 'message', role: 'user', text: `See ${credUrl}` }),
      (err: Error) => err.message === 'secret_in_message',
      `expected secret_in_message for: ${credUrl}`,
    )
  }
})
