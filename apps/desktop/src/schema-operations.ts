import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { PROJECT_CHAT_TEXT_LIMIT } from '../../studio/shared/chatHistory.ts'
import { MODEL_OPERATION_PAGE_SIZE, modelOperationSchema, type ModelOperation } from '../../studio/shared/modelOperation.contract.ts'
import { proposedSchemaEditSchema } from '../../studio/shared/schemaEdit.contract.ts'
import { containsAuthUrl } from './connections.ts'
import { assertSchemaDefinitionSize, MAX_SCHEMA_DEFINITION_BYTES, parseDraft, sourceCoverageSchema } from './definition.ts'
import { generatedTemplate } from './generated-template.ts'
import type { Queue } from './queue.ts'

// Only an operation's identity is durable while running. Neither a crash nor a restore can replay a model request.
export const SCHEMA_OPERATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_operation(
  ordinal INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  sourceRevisionId TEXT NOT NULL REFERENCES source_revision(id) ON DELETE CASCADE,
  baseRevisionId TEXT REFERENCES schema_revision(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('generation','proposal')),
  createdAt TEXT NOT NULL,
  result TEXT CHECK(result IS NULL OR json_valid(result)),
  CHECK(kind='generation' OR baseRevisionId IS NOT NULL)
) STRICT;
CREATE INDEX IF NOT EXISTS schema_operation_scope ON schema_operation(projectId,sourceRevisionId,baseRevisionId);
CREATE TRIGGER IF NOT EXISTS retire_schema_operations AFTER INSERT ON schema_revision BEGIN
  DELETE FROM schema_operation WHERE projectId=new.projectId AND (
    (baseRevisionId IS NULL AND new.revisionNumber=1) OR
    baseRevisionId IN (SELECT id FROM schema_revision WHERE extractionSchemaId=new.extractionSchemaId)
  );
END;`

const generation = z.strictObject({ definition: z.unknown().transform(parseDraft), sourceCoverage: sourceCoverageSchema })
const proposal = z.strictObject({ instruction: z.string().max(PROJECT_CHAT_TEXT_LIMIT), response: proposedSchemaEditSchema })
type Result = z.infer<typeof generation> | z.infer<typeof proposal>
type Scope = { projectId: string; sourceRevisionId: string }
type Start = Scope & { operationId: string; kind: ModelOperation['kind']; baseRevisionId: string | null }

function projectOperation(row: Record<string, unknown>): ModelOperation {
  const operationId = String(row.id)
  const common = {
    operationId, createdAt: z.iso.datetime().parse(row.createdAt), baseSchemaRevisionId: row.baseRevisionId,
    status: row.result === null ? 'RUNNING' : 'SUCCEEDED', failure: null,
  }
  const raw = row.result === null ? null : JSON.parse(String(row.result))
  if (row.result !== null && (raw === null || containsAuthUrl(String(row.result)))) throw Error('invalid_request')
  if (row.kind === 'proposal') {
    const saved = raw === null ? null : proposal.parse(raw)
    return modelOperationSchema.parse({
      ...common, kind: 'proposal', workflowId: 'edit:' + operationId,
      instruction: saved?.instruction ?? 'Edit template', response: saved?.response ?? null,
    })
  }
  const saved = raw === null ? null : generation.parse(raw)
  const definition = saved?.definition
  const sourceCoverage = saved?.sourceCoverage ?? null
  if (sourceCoverage && !sourceCoverage.complete && sourceCoverage.sourceRepresentationRevisionId !== row.sourceRevisionId) {
    throw Error('invalid_source')
  }
  return modelOperationSchema.parse({
    ...common, kind: 'generation', workflowId: 'suggestion:' + operationId, instruction: 'Generate template',
    recordScope: definition?.recordScope ?? null, sourceCoverage,
    ...(definition ? generatedTemplate(definition) : { template: null }),
  })
}

export function validSchemaOperations(db: DatabaseSync) {
  try {
    if (db.prepare('PRAGMA foreign_key_check(schema_operation)').get()) return false
    for (const row of db.prepare(`SELECT o.*, d.projectId AS sourceProject, r.projectId AS baseProject
      FROM schema_operation o JOIN source_revision s ON s.id=o.sourceRevisionId JOIN document d ON d.id=s.documentId
      LEFT JOIN schema_revision r ON r.id=o.baseRevisionId`).iterate()) {
      if (row.sourceProject !== row.projectId || (row.baseRevisionId !== null && row.baseProject !== row.projectId)) return false
      if (row.result !== null && Buffer.byteLength(String(row.result)) > MAX_SCHEMA_DEFINITION_BYTES) return false
      projectOperation(row)
    }
    return true
  } catch {
    return false
  }
}

export class SchemaOperations {
  constructor(private readonly q: Queue, private readonly sensitive: (value: unknown) => Promise<boolean>) {
    q.write(() => {
      q.db.exec(SCHEMA_OPERATIONS_DDL)
      q.db.exec('DELETE FROM schema_operation WHERE result IS NULL')
    })
  }

  // A local Stop must retire the pending entry even when the provider ignores its signal.
  // A result that won the race stays available for review.
  cancel(projectId: string, operationId: string) {
    this.q.write(() => this.q.db.prepare('DELETE FROM schema_operation WHERE projectId=? AND id=? AND result IS NULL')
      .run(projectId, operationId))
  }

  // The caller checked the open reading belongs to this project. Recover by template,
  // retaining the original source for coverage checks and deletion with its PDF.
  list(scope: Scope & { extractionSchemaId: string | null }) {
    const operations = this.q.db.prepare(`SELECT o.* FROM schema_operation o
      LEFT JOIN schema_revision r ON r.id=o.baseRevisionId
      WHERE o.projectId=? AND r.extractionSchemaId IS ?
      ORDER BY o.ordinal DESC LIMIT ?`).all(scope.projectId, scope.extractionSchemaId, MODEL_OPERATION_PAGE_SIZE)
    return { operations: operations.map(projectOperation) }
  }

  remove(scope: Scope & { stopOnly?: boolean; discardNoteRewritesFor?: string }, workflowId: string) {
    const [prefix, id] = workflowId.split(':')
    const { projectId, stopOnly, discardNoteRewritesFor } = scope
    const db = this.q.db
    return this.q.write(() => {
      const row = db.prepare(`SELECT ordinal, baseRevisionId, result IS NOT NULL AS finished FROM schema_operation
        WHERE projectId=? AND id=? AND kind=?`)
        .get(projectId, id, prefix === 'edit' ? 'proposal' : 'generation')
      if (!row) return null
      if (discardNoteRewritesFor !== undefined) {
        if (stopOnly || prefix !== 'suggestion' || !row.finished || row.baseRevisionId !== discardNoteRewritesFor) {
          throw Error('invalid_request')
        }
      } else if (row.finished) {
        // A late Stop never discards a completed request. Discard addresses only finished edits
        // through the selected proposal on this base, including when a later one is still running.
        if (!stopOnly && prefix === 'edit') {
          db.prepare(`DELETE FROM schema_operation WHERE projectId=? AND baseRevisionId=?
            AND kind='proposal' AND result IS NOT NULL AND ordinal<=?`)
            .run(projectId, row.baseRevisionId, row.ordinal)
        }
        return null
      }
      db.prepare('DELETE FROM schema_operation WHERE ordinal=?').run(row.ordinal)
      return row.finished ? null : id
    })
  }

  async track<T>(start: Start | null, signal: AbortSignal, run: () => Promise<T>, select: (output: T) => Result | null): Promise<T> {
    if (!start) return run()
    const { projectId, sourceRevisionId, baseRevisionId, operationId, kind } = start
    const db = this.q.db
    this.q.write(() => {
      if (db.prepare('SELECT 1 FROM schema_operation WHERE id=?').get(operationId)) throw Error('invalid_request')
      db.prepare(`INSERT INTO schema_operation(id,projectId,sourceRevisionId,baseRevisionId,kind,createdAt)
        VALUES(?,?,?,?,?,?)`).run(operationId, projectId, sourceRevisionId, baseRevisionId, kind, new Date().toISOString())
    })
    let stored = false
    try {
      const output = await run()
      const selected = select(output)
      if (!selected) return output
      const result = kind === 'generation' ? generation.parse(selected) : proposal.parse(selected)
      assertSchemaDefinitionSize(result)
      if (await this.sensitive(result)) throw Error('secret_in_message')
      if (signal.aborted) throw Error('cancelled')
      this.q.write(() => {
        // Discard, Clear or a new saved revision may have retired this operation during the model call.
        db.prepare('UPDATE schema_operation SET result=? WHERE id=? AND result IS NULL').run(JSON.stringify(result), operationId)
      })
      stored = true
      return output
    } finally {
      if (!stored) this.q.write(() => db.prepare('DELETE FROM schema_operation WHERE id=? AND result IS NULL').run(operationId))
    }
  }
}
