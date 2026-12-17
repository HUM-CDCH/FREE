import { randomUUID } from 'node:crypto'
import { isRecord } from 'extraction/schema'
import { z } from 'zod'
import type { ProjectChatEntry as StudioProjectChatEntry } from '../../studio/shared/projectChat.contract.ts'
import { containsAuthUrl } from './connections.ts'
import type { Queue } from './queue.ts'

export const PROJECT_CHAT_TEXT_LIMIT = 20_000
export const PROJECT_CHAT_APPEND_LIMIT = 20
export const PROJECT_CHAT_READ_LIMIT = 1_000

export const tables = `
CREATE TABLE IF NOT EXISTS project_chat(
  ordinal INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  entry TEXT NOT NULL CHECK(json_valid(entry)),
  createdAt TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS project_chat_order ON project_chat(projectId,ordinal);`

const canonicalUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const text = z.string().min(1).max(PROJECT_CHAT_TEXT_LIMIT)
const label = z.string().min(1).max(500)

export const proposalStatusSchema = z.enum(['pending', 'accepted', 'discarded'])
export type ProposalStatus = z.infer<typeof proposalStatusSchema>

export const studioProjectChatEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), role: z.enum(['user', 'assistant']), text }),
  z.strictObject({ kind: z.literal('instruction'), text, answer: text.optional() }),
  z.strictObject({ kind: z.literal('step'), title: label, choice: label }),
  z.strictObject({ kind: z.literal('document'), sourceDocumentId: canonicalUuid, name: label }),
])

export const projectChatEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), role: z.enum(['user', 'assistant']), text }),
  z.strictObject({ kind: z.literal('instruction'), text, answer: text.optional() }),
  z.strictObject({ kind: z.literal('step'), title: label, choice: label }),
  z.strictObject({ kind: z.literal('document'), sourceDocumentId: canonicalUuid, name: label }),
  z.strictObject({
    kind: z.literal('proposal'),
    status: proposalStatusSchema.default('pending'),
    text: text.optional(),
    summary: text.optional(),
    payload: z.unknown().optional(),
  }),
  z.strictObject({
    kind: z.literal('extraction-summary'),
    text,
    extractionId: canonicalUuid.optional(),
    details: z.unknown().optional(),
  }),
  z.strictObject({
    kind: z.literal('edit-result'),
    text,
    schemaRevisionId: canonicalUuid.optional(),
    status: z.enum(['applied', 'discarded']).optional(),
  }),
  z.strictObject({
    kind: z.literal('error'),
    text,
    code: z.string().min(1).max(120).optional(),
  }),
])

// Compile-time check: every Studio ProjectChatEntry is accepted by Desktop's schema.
type AssertStudioCompatible = StudioProjectChatEntry extends z.output<typeof projectChatEntrySchema> ? true : never
const _studioCompatible: AssertStudioCompatible = true
void _studioCompatible

export type ProjectChatEntry = z.output<typeof projectChatEntrySchema>

export type StoredProjectChatEntry = {
  id: string
  projectChatEntryId: string
  projectId: string
  position: number
  entry: ProjectChatEntry
  createdAt: string
}

export type AppendProjectChatItem = {
  id?: string
  projectChatEntryId?: string
  entry: unknown
}

function hasForbiddenKey(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => hasForbiddenKey(item, seen))
  if (Object.hasOwn(value, '__proto__') || Object.hasOwn(value, 'constructor') || Object.hasOwn(value, 'prototype'))
    return true
  return Object.values(value).some(item => hasForbiddenKey(item, seen))
}

function parseEntry(raw: unknown): ProjectChatEntry {
  if (!isRecord(raw) || hasForbiddenKey(raw)) throw Error('invalid_request')
  const parsed = projectChatEntrySchema.safeParse(raw)
  if (!parsed.success) throw Error('invalid_request')
  // Round-trip JSON check guarantees JSON-serializable payloads (no bigint/undefined-only surprises).
  try { JSON.stringify(parsed.data) } catch { throw Error('invalid_request') }
  return parsed.data
}

function parseUuid(value: unknown): string {
  const parsed = canonicalUuid.safeParse(value)
  if (!parsed.success) throw Error('invalid_request')
  return parsed.data
}

function rowToStored(row: Record<string, unknown>): StoredProjectChatEntry {
  const id = String(row.id)
  const parsed = projectChatEntrySchema.safeParse(JSON.parse(String(row.entry)))
  if (!parsed.success) throw Error('save_failed')
  return {
    id,
    projectChatEntryId: id,
    projectId: String(row.projectId),
    position: Number(row.ordinal),
    entry: parsed.data,
    createdAt: String(row.createdAt),
  }
}

function collectDynamicJsonStrings(
  value: unknown,
  out: string[],
  seen = new Set<object>(),
): void {
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectDynamicJsonStrings(item, out, seen)
    return
  }
  for (const [k, v] of Object.entries(value)) {
    if (k) out.push(k)
    collectDynamicJsonStrings(v, out, seen)
  }
}

export function collectProjectChatEntryStrings(entry: unknown, out: string[]): void {
  const parsed = projectChatEntrySchema.safeParse(entry)
  if (!parsed.success) {
    collectDynamicJsonStrings(entry, out)
    return
  }
  const e = parsed.data
  switch (e.kind) {
    case 'message':
      out.push(e.text)
      return
    case 'instruction':
      out.push(e.text)
      if (e.answer) out.push(e.answer)
      return
    case 'step':
      out.push(e.title, e.choice)
      return
    case 'document':
      out.push(e.name)
      return
    case 'proposal':
      if (e.text) out.push(e.text)
      if (e.summary) out.push(e.summary)
      collectDynamicJsonStrings(e.payload, out)
      return
    case 'extraction-summary':
      out.push(e.text)
      collectDynamicJsonStrings(e.details, out)
      return
    case 'edit-result':
      out.push(e.text)
      return
    case 'error':
      out.push(e.text)
      if (e.code) out.push(e.code)
      return
  }
}

export class ProjectChatStore {
  private readonly q: Queue
  private readonly containsSecret?: (text: string) => boolean

  constructor(q: Queue, containsSecret?: (text: string) => boolean) {
    this.q = q
    this.containsSecret = containsSecret
    q.write(() => q.db.exec(tables))
  }

  private assertProject(projectId: string): void {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId))
      throw Error('unknown_project')
  }

  private hasSensitiveText(value: unknown): boolean {
    const strings: string[] = []
    collectProjectChatEntryStrings(value, strings)
    return strings.some(s => containsAuthUrl(s) || Boolean(this.containsSecret?.(s)))
  }

  list(projectId: string, limit = PROJECT_CHAT_READ_LIMIT): StoredProjectChatEntry[] {
    const pid = parseUuid(projectId)
    if (!Number.isInteger(limit) || limit < 1 || limit > PROJECT_CHAT_READ_LIMIT)
      throw Error('invalid_request')
    try {
      const rows = this.q.db.prepare(
        'SELECT ordinal,id,projectId,entry,createdAt FROM project_chat WHERE projectId=? ORDER BY ordinal DESC LIMIT ?'
      ).all(pid, limit)
      rows.reverse()
      return rows.map(row => rowToStored(row))
    } catch (error) {
      if (error instanceof Error && error.message === 'save_failed') throw error
      throw Error('save_failed')
    }
  }

  append(projectId: string, entry: unknown, id?: string): StoredProjectChatEntry {
    const pid = parseUuid(projectId)
    const entryId = id === undefined ? randomUUID() : parseUuid(id)
    const valid = parseEntry(entry)
    if (this.hasSensitiveText(valid)) {
      throw Error('secret_in_message')
    }
    return this.q.write(() => {
      this.assertProject(pid)
      const existing = this.q.db.prepare(
        'SELECT ordinal,id,projectId,entry,createdAt FROM project_chat WHERE id=?'
      ).get(entryId)
      if (existing) {
        if (String(existing.projectId) !== pid) throw Error('invalid_request')
        return rowToStored(existing)
      }
      const createdAt = new Date().toISOString()
      const inserted = this.q.db.prepare(
        'INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?) RETURNING ordinal,id,projectId,entry,createdAt'
      ).get(entryId, pid, JSON.stringify(valid), createdAt)
      if (!inserted) throw Error('save_failed')
      return rowToStored(inserted)
    })
  }

  appendMany(projectId: string, items: readonly AppendProjectChatItem[]): StoredProjectChatEntry[] {
    const pid = parseUuid(projectId)
    if (!Array.isArray(items) || items.length === 0 || items.length > PROJECT_CHAT_APPEND_LIMIT)
      throw Error('invalid_request')
    const prepared = items.map(item => {
      const rawId = item.id ?? item.projectChatEntryId
      const valid = parseEntry(item.entry)
      if (this.hasSensitiveText(valid)) {
        throw Error('secret_in_message')
      }
      return {
        id: rawId === undefined ? randomUUID() : parseUuid(rawId),
        entry: valid,
      }
    })
    return this.q.write(() => {
      this.assertProject(pid)
      const lookup = this.q.db.prepare('SELECT ordinal,id,projectId,entry,createdAt FROM project_chat WHERE id=?')
      const insert = this.q.db.prepare(
        'INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?) RETURNING ordinal,id,projectId,entry,createdAt'
      )
      const created: StoredProjectChatEntry[] = []
      const seen = new Set<string>()
      for (const item of prepared) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        const existing = lookup.get(item.id)
        if (existing) {
          if (String(existing.projectId) !== pid) throw Error('invalid_request')
          continue
        }
        const row = insert.get(item.id, pid, JSON.stringify(item.entry), new Date().toISOString())
        if (!row) throw Error('save_failed')
        created.push(rowToStored(row))
      }
      return created
    })
  }

  updateProposalStatus(projectId: string, entryId: string, status: ProposalStatus): StoredProjectChatEntry {
    const pid = parseUuid(projectId)
    const eid = parseUuid(entryId)
    const parsedStatus = proposalStatusSchema.safeParse(status)
    if (!parsedStatus.success) throw Error('invalid_request')
    return this.q.write(() => {
      this.assertProject(pid)
      const row = this.q.db.prepare(
        'SELECT ordinal,id,projectId,entry,createdAt FROM project_chat WHERE projectId=? AND id=?'
      ).get(pid, eid)
      if (!row) throw Error('invalid_request')
      const current = rowToStored(row)
      if (current.entry.kind !== 'proposal') throw Error('invalid_request')
      const updatedEntry: ProjectChatEntry = { ...current.entry, status: parsedStatus.data }
      const updated = this.q.db.prepare(
        'UPDATE project_chat SET entry=? WHERE projectId=? AND id=? RETURNING ordinal,id,projectId,entry,createdAt'
      ).get(JSON.stringify(updatedEntry), pid, eid)
      if (!updated) throw Error('save_failed')
      return rowToStored(updated)
    })
  }

  remove(projectId: string, entryId: string): boolean {
    const pid = parseUuid(projectId)
    const eid = parseUuid(entryId)
    return this.q.write(() => {
      this.assertProject(pid)
      const row = this.q.db.prepare(
        "SELECT json_extract(entry, '$.kind') AS kind FROM project_chat WHERE projectId=? AND id=?"
      ).get(pid, eid)
      if (!row) return false
      if (row.kind !== 'instruction') throw Error('invalid_request')
      return this.q.db.prepare('DELETE FROM project_chat WHERE projectId=? AND id=?').run(pid, eid).changes > 0
    })
  }

  clear(projectId: string): void {
    const pid = parseUuid(projectId)
    this.q.write(() => {
      this.assertProject(pid)
      this.q.db.prepare('DELETE FROM project_chat WHERE projectId=?').run(pid)
    })
  }
}
