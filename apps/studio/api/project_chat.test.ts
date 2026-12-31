import { describe, expect, it, vi } from 'vitest'
import type { ProjectChatEntryRecord, ResearcherProjectStore } from 'db'
import { createResearcherApiHandlers } from './project_chat.js'

const projectContextId = '51000000-0000-4000-8000-000000000001'
const entryId = '51000000-0000-4000-8013-000000000001'
const now = new Date('2026-11-03T10:00:00.000Z')
const url = (suffix = '') => `http://test/api/project-contexts/${projectContextId}/chat${suffix}`
const record = (overrides: Partial<ProjectChatEntryRecord> = {}): ProjectChatEntryRecord =>
  ({ projectChatEntryId: entryId, position: 1, entry: { kind: 'message', role: 'user', text: 'Add a recipient' }, createdAt: now, ...overrides })

function handlers(store: Partial<ResearcherProjectStore>, listWorkflows = vi.fn().mockResolvedValue([])) {
  return createResearcherApiHandlers({
    researcherAccountId: 'owner', getTemplateRecoveryScope: async () => ({ templateRecoveryId: null }), ...store,
  } as ResearcherProjectStore, () => ({ listWorkflows }) as never)
}

describe('project chat API', () => {
  it('refuses unreadable historical chat entries', async () => {
    const listProjectChatEntries = vi.fn().mockResolvedValue([record(), record({ position: 2, entry: { kind: 'retired' } })])
    const response = await handlers({ listProjectChatEntries }).GET!(new Request(url()))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'persistence_unavailable' } })
    expect(listProjectChatEntries).toHaveBeenCalledWith(projectContextId, 1000)
  })

  it('appends entries in order and says what it added', async () => {
    const appendProjectChatEntries = vi.fn().mockResolvedValue([record()])
    const entries = [{ projectChatEntryId: entryId, entry: record().entry }]
    const response = await handlers({ appendProjectChatEntries }).POST!(new Request(url(), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries }),
    }))
    expect(response.status).toBe(201)
    expect(appendProjectChatEntries).toHaveBeenCalledWith(projectContextId, entries)
  })

  it('refuses an entry of no known kind, or too long, before the store', async () => {
    const appendProjectChatEntries = vi.fn()
    const post = (entry: unknown) => handlers({ appendProjectChatEntries }).POST!(new Request(url(), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [{ projectChatEntryId: entryId, entry }] }),
    }))
    expect((await post({ kind: 'note', text: 'x' })).status).toBe(422)
    expect((await post({ kind: 'message', role: 'user', text: 'x'.repeat(20_001) })).status).toBe(422)
    expect(appendProjectChatEntries).not.toHaveBeenCalled()
  })

  it('removes one entry, and says not found for another account\'s project or a missing entry', async () => {
    const deleteProjectChatEntry = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(null)
    const remove = () => handlers({ deleteProjectChatEntry }).DELETE!(new Request(url(`/${entryId}`), { method: 'DELETE' }))
    expect((await remove()).status).toBe(204)
    expect((await remove()).status).toBe(404)
    expect((await remove()).status).toBe(404)
    expect(deleteProjectChatEntry).toHaveBeenCalledWith(projectContextId, entryId)
  })

  it('clears the whole chat, and says not found for another account\'s project', async () => {
    const clearProjectChatEntries = vi.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(0).mockResolvedValueOnce(null)
    const clear = () => handlers({ clearProjectChatEntries }).DELETE!(new Request(url(), { method: 'DELETE' }))
    expect((await clear()).status).toBe(204)
    // Already empty is what was asked.
    expect((await clear()).status).toBe(204)
    expect((await clear()).status).toBe(404)
    expect(clearProjectChatEntries).toHaveBeenCalledWith(projectContextId)
  })

  it('requires an owned project with no active chat or template request before clearing', async () => {
    const clearProjectChatEntries = vi.fn().mockResolvedValue(1)
    const list = vi.fn()
    const clear = (owned = true) => handlers({
      clearProjectChatEntries, getTemplateRecoveryScope: async () => owned ? { templateRecoveryId: null } : null,
    }, list).DELETE!(new Request(url(), { method: 'DELETE' }))
    expect((await clear(false)).status).toBe(404)
    expect(list).not.toHaveBeenCalled()
    for (const prefix of ['edit', 'suggestion', 'chat', 'correct']) {
      list.mockResolvedValueOnce([{ workflowID: prefix + ':' + entryId }])
      expect((await clear()).status).toBe(409)
    }
    expect(list).toHaveBeenLastCalledWith({
      authenticatedUser: 'owner', attributes: { projectContextId }, loadInput: false, loadOutput: false,
      workflow_id_prefix: ['edit:', 'suggestion:', 'chat:', 'correct:'], status: ['PENDING', 'ENQUEUED', 'DELAYED'],
    })
    expect(clearProjectChatEntries).not.toHaveBeenCalled()
    list.mockResolvedValueOnce([{ workflowID: 'batch:' + entryId }])
    expect((await clear()).status).toBe(204)
    expect(clearProjectChatEntries).toHaveBeenCalledExactlyOnceWith(projectContextId)
  })

  it('needs canonical IDs, and an entry for neither GET nor POST', async () => {
    const store = { listProjectChatEntries: vi.fn().mockResolvedValue(null) }
    expect((await handlers(store).GET!(new Request(url()))).status).toBe(404)
    expect((await handlers(store).GET!(new Request(url().replace(projectContextId, 'PROJECT')))).status).toBe(422)
    expect((await handlers(store).GET!(new Request(url(`/${entryId}`)))).status).toBe(404)
    expect((await handlers({}).DELETE!(new Request(url().replace(projectContextId, 'PROJECT'), { method: 'DELETE' }))).status).toBe(422)
  })
})
