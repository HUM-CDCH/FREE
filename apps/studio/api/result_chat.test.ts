import { describe, expect, it, vi } from 'vitest'
import { DurableNotFound } from 'extraction/durable'
import type { ModelOperationClient } from './_model_operation.js'
import { createPostResultChat } from './result_chat.js'

const ACCOUNT = '51000000-0000-4000-8009-000000000001'
const PROJECT = '51000000-0000-4000-8000-000000000001'
const EXTRACTION = '51000000-0000-4000-8006-000000000001'
const OPERATION = '51000000-0000-4000-8009-0000000000f4'
const PROPOSAL = { extractionId: EXTRACTION, snapshotVersion: 4, corrections: [], reply: 'Which record?', dropped: [] }
const store = { researcherAccountId: ACCOUNT, getTemplateRecoveryScope: async () => ({ templateRecoveryId: null }) }
const head = { projectId: PROJECT, sourceDocumentId: '51000000-0000-4000-8000-000000000003', sourceRevisionId: '51000000-0000-4000-8000-000000000004', snapshotVersion: 4, feedbackVersion: 9 }

function operations(output: unknown = { ok: true, proposal: PROPOSAL }) {
  const enqueued: { options: Record<string, unknown>; input: unknown }[] = []
  const client = {
    enqueue: vi.fn(async (options: Record<string, unknown>, input: unknown) => {
      if (!enqueued.some(row => row.options.workflowID === options.workflowID)) enqueued.push({ options, input })
      return {} as never
    }),
    getWorkflow: vi.fn(async () => {
      const last = enqueued.at(-1)
      return last ? { ...last.options, createdAt: 1, input: [last.input] } : undefined
    }),
    listWorkflows: vi.fn(async () => enqueued.slice(-1).map(({ options }) => ({ ...options, createdAt: 1, status: 'SUCCESS', output }))),
    cancelWorkflow: vi.fn(async () => {}),
    deleteWorkflows: vi.fn(async () => {}),
  }
  return { enqueued, client: client as unknown as ModelOperationClient & typeof client }
}

function form(fields: Record<string, string>): Request {
  const body = new FormData()
  for (const [name, value] of Object.entries(fields)) body.append(name, value)
  return new Request('http://local.test/api/result_chat', { method: 'POST', body })
}
const base = { extraction_id: EXTRACTION, operation_id: OPERATION, message: ' The year of record 3 should be 1854 ' }

describe('POST /api/result_chat', () => {
  it('starts correct:<operation_id> on the latest snapshot and decision version, and answers with the proposal', async () => {
    const { enqueued, client } = operations()
    const readHead = vi.fn(async () => head)
    const response = await createPostResultChat(store, readHead, () => client)(form({ ...base, history: JSON.stringify([{ role: 'user', text: 'Run it' }]) }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(PROPOSAL)
    expect(readHead.mock.calls).toEqual([[EXTRACTION], [EXTRACTION]])
    expect(enqueued).toEqual([{
      options: {
        queueName: 'studio', workflowName: 'proposeResultCorrections', workflowID: `correct:${OPERATION}`, authenticatedUser: ACCOUNT,
        attributes: { projectContextId: PROJECT, extractionId: EXTRACTION, sourceDocumentId: head.sourceDocumentId, sourceRepresentationRevisionId: head.sourceRevisionId },
      },
      input: {
        operationId: OPERATION, owner: ACCOUNT, extractionId: EXTRACTION, snapshotVersion: 4, feedbackVersion: 9,
        message: 'The year of record 3 should be 1854', history: [{ role: 'user', text: 'Run it' }], temperature: null, view: null,
      },
    }])
  })

  it('withholds a late reply if the Extraction was deleted while the model ran', async () => {
    const { client } = operations()
    const readHead = vi.fn(async () => head).mockResolvedValueOnce(head).mockRejectedValueOnce(new DurableNotFound('gone'))
    const response = await createPostResultChat(store, readHead, () => client)(form(base))
    expect(response.status).toBe(404)
    expect(client.enqueue).toHaveBeenCalledOnce()
  })

  it('withholds a late reply and a replay from a cleared conversation', async () => {
    const { client } = operations()
    const getTemplateRecoveryScope = vi.fn().mockResolvedValueOnce({ templateRecoveryId: null })
      .mockResolvedValue({ templateRecoveryId: EXTRACTION })
    const post = createPostResultChat({ ...store, getTemplateRecoveryScope }, async () => head, () => client)
    const late = await post(form(base))
    expect(late.status).toBe(409)
    await expect(late.json()).resolves.toMatchObject({ error: { code: 'conversation_cleared' } })
    // DBOS keeps the recorded attributes on replay, in this case without a recovery ID.
    const replay = await post(form(base))
    expect(replay.status).toBe(409)
    await expect(replay.json()).resolves.toMatchObject({ error: { code: 'operation_conflict' } })
    expect(client.listWorkflows).toHaveBeenCalledOnce()
  })

  it('takes where the message was said, and refuses a view that is none (ADR 0043)', async () => {
    const said = operations()
    expect((await createPostResultChat(store, async () => head, () => said.client)(form({ ...base, view: 'template' }))).status).toBe(200)
    expect(said.enqueued[0]!.input).toMatchObject({ view: 'template' })
    const refused = operations()
    expect((await createPostResultChat(store, async () => head, () => refused.client)(form({ ...base, view: 'sidebar' }))).status).toBe(422)
    expect(refused.enqueued).toEqual([])
  })

  it('pins a snapshot named, and refuses one that is not saved', async () => {
    const named = operations()
    expect((await createPostResultChat(store, async () => head, () => named.client)(form({ ...base, snapshot_version: '2' }))).status).toBe(200)
    expect(named.enqueued[0]!.input).toMatchObject({ snapshotVersion: 2 })
    for (const version of ['0', '5', 'x']) {
      const refused = operations()
      expect((await createPostResultChat(store, async () => head, () => refused.client)(form({ ...base, snapshot_version: version }))).status).toBe(422)
      expect(refused.enqueued).toEqual([])
    }
  })

  it('refuses an Extraction with no saved values yet, and one the researcher does not own', async () => {
    const empty = operations()
    const none = await createPostResultChat(store, async () => ({ ...head, snapshotVersion: 0 }), () => empty.client)(form(base))
    expect(none.status).toBe(409)
    expect(empty.enqueued).toEqual([])
    const missing = await createPostResultChat(store, async () => { throw new DurableNotFound('gone') }, () => empty.client)(form(base))
    expect(missing.status).toBe(404)
  })

  it('answers the operation\'s failure with its status', async () => {
    const failed = operations({ ok: false, status: 409, code: 'invalid_model_config', message: 'No Assistant model is configured to change results.' })
    const response = await createPostResultChat(store, async () => head, () => failed.client)(form(base))
    expect(response.status).toBe(409)
  })
})
