import { duplicateFieldKeys, enumerateFieldPaths, savedSchemaDefinitionSchema, type SavedSchemaDefinition } from 'extraction/schema'
import type { Library } from './library.ts'
import type { Queue } from './queue.ts'

export function parseDraft(raw: unknown): SavedSchemaDefinition {
  const parsed = savedSchemaDefinitionSchema.safeParse(raw)
  if (!parsed.success || !parsed.data.recordScope) throw Error('invalid_schema')
  const fields = enumerateFieldPaths(parsed.data.schemaNodes)
  if (duplicateFieldKeys(fields).length) throw Error('duplicate')
  if (!fields.length || new Set(fields.map(f => f.id)).size !== fields.length ||
      fields.some(({ node }) => !node.id.trim() || node.children?.length === 0 ||
        ['__proto__', 'constructor', 'prototype'].includes(node.name))) throw Error('invalid_schema')
  return parsed.data
}

export function approveSample(q: Queue, library: Library, id: string): void {
  q.write(() => {
    const revision = library.schema(id)
    if (revision.approved) return
    // A resumed job may have multiple selections. Only its final committed selection is a sample.
    const samples = q.db.prepare(`
      SELECT j.id,j.version,s.inputs
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      JOIN checkpoint c ON c.job=j.id AND c.version=j.version AND c.selection=s.id
      WHERE j.project=? AND j.state='complete' AND j.version>0
        AND json_extract(s.inputs,'$.mode')='sample' AND json_extract(s.inputs,'$.schemaRevisionId')=?
        AND json_extract(s.inputs,'$.projectId')=j.project AND json_extract(s.inputs,'$.sourceRevisionId')=j.source
        AND json_extract(s.inputs,'$.selectionId')=s.id`)
    const expected = JSON.stringify(parseDraft(revision.definition))
    for (const sample of samples.iterate(revision.projectId, id)) {
      const { schema } = JSON.parse(String(sample.inputs))
      if (schema !== undefined) {
        const supplied = savedSchemaDefinitionSchema.safeParse(schema)
        if (!supplied.success || JSON.stringify(supplied.data) !== expected) continue
      }
      if (q.latest(String(sample.id), Number(sample.version))?.snapshot.coverage.processingComplete)
        return library.approve(id)
    }
    throw Error('sample_required')
  })
}
