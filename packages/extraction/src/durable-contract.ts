import { z } from 'zod'
import { schemaNodeSchema, schemaPathNames, isRecord } from './schema.js'
import { boxEvidenceSchema, evidenceAnchorIdOf, evidenceSchema, unifiedEvidenceSchema } from './kei-evidence.js'
import { segmentPage } from './parsed-document.js'

export const DURABLE_EXTRACTION_PROTOCOL = 1 as const
export const durableCommandSchema = z.object({
  id: z.uuid(), expectedVersion: z.number().int().nonnegative(),
  action: z.enum(['pause', 'resume', 'stop', 'retry', 'editing', 'discard']),
}).strict()
export const durableSelectionSchema = z.object({
  expectedVersion: z.number().int().nonnegative(), schemaRevisionId: z.uuid(), method: z.unknown(),
}).strict()
export const durableAdoptSchema = z.object({
  expectedVersion: z.number().int().nonnegative(), selectionId: z.uuid(),
  reprocessValueIds: z.array(z.string().min(1)).max(10000).default([]),
}).strict()
export const valueDisagreementSchema = z.array(z.object({
  path: z.array(z.string()),
  alternatives: z.array(z.object({ value: z.unknown(), segments: z.array(z.string().min(1)).min(1) }).strict()).min(2),
}).strict()).min(1)
const resultPathSchema = z.array(z.union([z.string(), z.number().int().nonnegative()]))
/** An optional support check records the checker's 0/1 label for each scalar it judges
 *  or why there is no label, with the input digest and checker identity. It orders the review
 *  only: never Evidence, never an Evidence status, and absent on a value no checker ran for. */
const supportCheckSchema = z.object({
  protocol: z.literal(1),
  model: z.record(z.string(), z.string()),
  judgments: z.array(z.object({
    path: resultPathSchema,
    status: z.enum(['ok', 'input_limit', 'no_evidence', 'unavailable']),
    label: z.union([z.literal(0), z.literal(1)]).nullable(),
    input: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict().refine(judgment => (judgment.status === 'ok') === (judgment.label !== null),
    { message: 'Only a judged scalar has a label.' })).min(1),
}).strict()
/** An assessment publishes terminal judgments together for the original scalars it assessed. */
const assessmentJudgment = z.object({
  technique: z.enum(['token', 'embedding']),
  path: resultPathSchema,
  status: z.enum(['ok', 'unavailable']),
  label: z.union([z.literal(0), z.literal(1)]).nullable(),
  reason: z.string().min(1).optional(),
}).strict().refine(judgment => (judgment.status === 'ok') === (judgment.label !== null),
  { message: 'Only a judged scalar has a label.' })
const assessmentCheckSchema = z.object({
  protocol: z.literal(2),
  support: supportCheckSchema.optional(),
  judgments: z.array(assessmentJudgment).min(1),
}).strict()
export const valueCheckSchema = z.discriminatedUnion('protocol', [supportCheckSchema, assessmentCheckSchema])
export type ValueCheck = z.infer<typeof valueCheckSchema>
export const durableValueSchema = z.object({
  id: z.string().min(1), recordId: z.string().min(1), fieldId: z.string().min(1),
  path: resultPathSchema,
  selectionId: z.uuid(), schemaRevisionId: z.uuid(), node: schemaNodeSchema,
  modelValue: z.unknown(), evidence: z.array(z.object({
    anchorId: z.string().min(1), occurrenceIds: z.array(z.string()),
    producer: z.union([boxEvidenceSchema, unifiedEvidenceSchema, evidenceSchema]),
  }).strict()),
  grounding: z.enum(['grounded', 'ungrounded', 'provisional']),
  processing: z.enum(['saved', 'absent', 'unprocessed', 'failed']),
  lineage: z.array(z.string()), disagreement: valueDisagreementSchema.optional(),
  check: valueCheckSchema.optional(),
}).strict().superRefine((value,context)=> {
  const check = value.check
  const judgments = check?.protocol === 2 ? [...check.judgments, ...(check.support?.judgments ?? [])] : check?.judgments
  judgments?.forEach((judgment,index)=> {
    if(!value.path.every((step,at)=>judgment.path[at]===step))
      context.addIssue({code:'custom',path:['check','judgments',index],message:'A support judgment must name a scalar of this value.'})
  })
  if (check?.protocol === 2) {
    const seen = new Set<string>()
    check.judgments.forEach((judgment, index) => {
      let scalar = value.modelValue
      for (const step of judgment.path.slice(value.path.length)) {
        scalar = typeof step === 'number' && Array.isArray(scalar) ? scalar[step] :
          typeof step === 'string' && isRecord(scalar) && Object.hasOwn(scalar, step) ? scalar[step] : undefined
      }
      const key = JSON.stringify([judgment.path, judgment.technique])
      if (value.processing !== 'saved' || scalar == null || scalar === '' || typeof scalar === 'object' || seen.has(key))
        context.addIssue({code:'custom',path:['check','judgments',index],message:'Each technique may judge each populated original scalar once.'})
      seen.add(key)
    })
  }
  value.disagreement?.forEach((entry,index)=> {
    const issue=(message:string)=>context.addIssue({code:'custom',path:['disagreement',index],message})
    if(value.processing!=='saved') issue('A Value Disagreement must be saved.')
    const names=schemaPathNames(value.node,entry.path)
    let at=value.modelValue
    for(const name of names??[]) at=isRecord(at)?at[name]:undefined
    if(!names || at!==null) issue('A disagreeing place must be null and addressed by object child IDs.')
    if(value.disagreement!.some((other,i)=>i!==index &&
      entry.path.length<=other.path.length && entry.path.every((id,j)=>id===other.path[j])))
      issue('Disagreeing paths must be distinct and cannot overlap.')
    // Distinct readings are the publisher's check: integers beyond 2^53 that it tells apart are equal here.
    if(entry.alternatives.some(alternative=>alternative.value===null || alternative.value===undefined))
      issue('Alternatives must be non-null.')
  })
  value.evidence.forEach((evidence,index)=> {
    if(evidence.anchorId!==evidenceAnchorIdOf(evidence.producer) ||
      !value.path.every((step,at)=>evidence.producer.path[at]===step))
      context.addIssue({code:'custom',path:['evidence',index],message:'Model Evidence must name this producing value and anchor.'})
  })
  const hasBoxEvidence = value.evidence.some(entry => 'kind' in entry.producer && entry.producer.kind === 'box')
  if (value.grounding === 'grounded' && hasBoxEvidence) {
    if (value.modelValue === null) {
      context.addIssue({ code: 'custom', path: ['grounding'], message: 'A null value cannot be grounded by box Evidence.' })
    } else if (
      value.evidence.every(entry => 'kind' in entry.producer && entry.producer.kind === 'box')
      && !value.evidence.some(entry => 'kind' in entry.producer && entry.producer.kind === 'box' && Boolean(entry.producer.boxes_pt?.length))
    ) {
      context.addIssue({ code: 'custom', path: ['grounding'], message: 'Grounded box Evidence requires at least one verified box.' })
    }
  }
})
export type DurableValue = z.infer<typeof durableValueSchema>
export type ResultPath = z.infer<typeof resultPathSchema>
/** One cell (`path`) or several (`paths`, e.g. a row or every cell) approved or undone in one correction; or, with
 *  `value`, the one cell at `path` edited to the researcher's own value. An undo clears a cell's approval or its edit. */
export const durableCellApprovalSchema = z.object({
  snapshotVersion: z.number().int().positive(), expectedRevision: z.number().int().nonnegative(),
  path: resultPathSchema.min(1).optional(), paths: z.array(resultPathSchema.min(1)).min(1).optional(), approved: z.boolean().optional(),
  value: z.union([z.string().refine(text => text.trim() !== '', 'Enter a value.'), z.number(), z.boolean()]).optional(),
}).strict().refine(input => (input.path === undefined) !== (input.paths === undefined), 'Name one path or several paths.')
  .refine(input => (input.approved === undefined) !== (input.value === undefined) && (input.value === undefined || input.path !== undefined),
    'Approve or undo cells, or edit one cell.')

export const durableCorrectionSchema = z.object({
  expectedRevision: z.number().int().nonnegative(), snapshotVersion: z.number().int().positive(),
  action: z.enum(['APPROVED', 'EDITED', 'REJECTED', 'PENDING']), value: z.unknown().optional(),
  evidence: z.array(z.object({ anchorId: z.string().min(1), occurrenceIds: z.array(z.string()).min(1) }).strict()).default([]),
  included: z.boolean().default(true),
  choices: z.array(z.object({ path: z.array(z.string()), value: z.unknown() }).strict()).min(1).optional(),
}).strict().superRefine((value,context)=> {
  if(value.choices && value.action!=='APPROVED')
    context.addIssue({code:'custom',path:['choices'],message:'Only an approval can choose readings.'})
})
export const durableStatusSchema = z.enum(['QUEUED', 'RUNNING', 'PAUSING', 'PAUSED', 'STOPPING', 'STOPPED', 'FAILED', 'COMPLETED'])
export type DurableStatus = z.infer<typeof durableStatusSchema>
export const durableHeadSchema = z.object({
  id: z.uuid(), projectId: z.uuid(), sourceRevisionId: z.uuid(), sourcePin: z.record(z.string(), z.unknown()),
  strategy: z.enum(['ARTICLE', 'CATALOG']), selectionId: z.uuid(), pendingSelectionId: z.uuid().nullable(),
  intent: z.enum(['RUN', 'PAUSE', 'STOP']), controlVersion: z.number().int(), pendingResume: z.boolean(),
  acknowledgement: z.enum(['QUEUED', 'RUNNING', 'PAUSED', 'STOPPED', 'FAILED', 'COMPLETED']),
  attemptId: z.uuid().nullable(), fence: z.number().int(), leaseEpoch: z.number().int(),
  leaseOwner: z.uuid().nullable(), leaseUntil: z.coerce.date().nullable(),
  generation: z.number().int(), snapshotVersion: z.number().int(), deleted: z.boolean(),
}).strict()
export type DurableHead = z.infer<typeof durableHeadSchema>
export function durableStatus(head: DurableHead): DurableStatus {
  if (head.intent === 'STOP') return head.acknowledgement === 'STOPPED' ? 'STOPPED' : 'STOPPING'
  if (head.acknowledgement === 'COMPLETED' || head.acknowledgement === 'FAILED') return head.acknowledgement
  if (head.intent === 'PAUSE') return head.acknowledgement === 'PAUSED' ? 'PAUSED' : 'PAUSING'
  return head.acknowledgement
}

/** Part of a canonical segment's text: Unicode code point offsets, end exclusive. */
export type SourceRange = { segment: string; start: number; end: number }
export const sourceRange = (value: unknown): value is SourceRange => {
  const range = value as SourceRange | null
  return typeof range === 'object' && range !== null && typeof range.segment === 'string'
    && Number.isInteger(range.start) && Number.isInteger(range.end) && range.start >= 0 && range.end > range.start
}
const scopeRanges = (scope: unknown): readonly unknown[] | null => {
  if (Array.isArray(scope)) return scope
  if (typeof scope === 'object' && scope !== null && Array.isArray((scope as { ranges?: unknown }).ranges))
    return (scope as { ranges: unknown[] }).ranges
  return null
}
/** Planned records retain their scope's canonical order and primary ranges for source display.
 *  Native sibling rows (`row >= 1`) use dictionary scopes (`{ ranges, row }`) that may share primary `ranges`
 *  with row 0 (`ranges`). Other scopes keep their start alone. Optional `recordId` and `entryOrdinal` let Studio
 *  join displayed scopes to saved record identities and keep discovery entry positions separate from output rows. */
export function plannedRecords(
  units: readonly { ordinal: number; scope: unknown; recordId?: string; entryOrdinal?: number }[],
) {
  const raw = units.map(unit => scopeRanges(unit.scope))
  const scopes = raw.map(list => list && list.length > 0 && list.every(sourceRange) ? list as SourceRange[] : null)
  return units.map((unit, index) => {
    const scope = unit.scope
    if (
      typeof scope === 'object' && scope !== null && !Array.isArray(scope)
      && typeof (scope as { page?: unknown }).page === 'number'
      && Number.isInteger((scope as { page: number }).page)
      && (scope as { page: number }).page >= 1
      && typeof (scope as { line?: unknown }).line === 'number'
      && Number.isInteger((scope as { line: number }).line)
      && (scope as { line: number }).line >= 1
      && typeof (scope as { row?: unknown }).row === 'number'
      && Number.isInteger((scope as { row: number }).row)
      && (scope as { row: number }).row >= 0
      && !Array.isArray((scope as { ranges?: unknown }).ranges)
    ) {
      return {
        ordinal: unit.ordinal,
        segment: null,
        page: (scope as { page: number }).page,
        ...(typeof unit.recordId === 'string' ? { recordId: unit.recordId } : {}),
        ...(typeof unit.entryOrdinal === 'number' ? { entryOrdinal: unit.entryOrdinal } : {}),
      }
    }
    const segment = raw[index] ? (raw[index]![0] as { segment?: unknown } | undefined)?.segment : undefined
    return { ordinal: unit.ordinal, segment: typeof segment === 'string' ? segment : null, page: segmentPage(segment),
      ...(scopes[index] ? { ranges: scopes[index]!.map(range => ({ ...range })) } : {}),
      ...(typeof unit.recordId === 'string' ? { recordId: unit.recordId } : {}),
      ...(typeof unit.entryOrdinal === 'number' ? { entryOrdinal: unit.entryOrdinal } : {}) }
  })
}
