import type { DurablePage, EvidenceLink } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import { recordIdentityNode } from 'extraction/schema'
import { reviewedValue } from 'extraction/value-disagreement'
import { diffSchemaRevisions, type SchemaRevisionDiff, type SchemaRevisionFieldChange } from '../shared/schemaChanges'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { valueEvidenceLink, type ReviewEvidenceLink } from './durableRailModel'
import { fieldWords, reviewedValueSummary, shownValue } from './reviewVocabulary'

export type ComparisonBasis = 'model' | 'reviewed'
export type TemplateCause = 'template-added' | 'template-removed' | 'template-edited' | 'same-template'
export type ValueDiffStatus =
  | 'unchanged'
  | 'changed'
  | 'added'
  | 'removed'
  | 'newly-found'
  | 'lost'

export type CompareFilter = 'changed' | 'template-affected' | 'same-template' | 'all'

export type TextDiffSegment = {
  kind: 'same' | 'removed' | 'added'
  text: string
}

export type DecisionSummaryKind =
  | 'approved'
  | 'edited'
  | 'rejected'
  | 'to-check'
  | 'missing'
  | 'contested'
  | 'not-reviewable'
  | 'absent-field'

export type ComparedSide = {
  value: DurablePage['values'][number] | null
  valueId?: string
  modelText: string
  reviewedText: string
  activeText: string
  present: boolean
  decisionLabel: string
  decisionKind: DecisionSummaryKind
  hasDisagreement: boolean
  primaryLink: ReviewEvidenceLink | null
  linksCount: number
}

export type ComparedFieldRow = {
  key: string
  fieldId: string
  fieldName: string
  displayName: string
  recordKey: string | null
  status: ValueDiffStatus
  cause: TemplateCause
  schemaChange: SchemaRevisionFieldChange | null
  baseline: ComparedSide
  target: ComparedSide
  decisionDiffers: boolean
  sameEvidenceAnchor: boolean
  inlineSegments: readonly TextDiffSegment[] | null
  itemSummary: string | null
}

export type ComparedRecordGroup = {
  key: string
  label: string
  alignment: 'matched' | 'only-in-baseline' | 'only-in-target'
  matchReason: 'recordId' | 'recordIdentity' | 'document' | null
  rows: ComparedFieldRow[]
  changedCount: number
}

export type ExtractionResultDiff = {
  basis: ComparisonBasis
  strategy: 'ARTICLE' | 'CATALOG'
  schemaDiff: SchemaRevisionDiff | null
  documentRows: ComparedFieldRow[]
  records: ComparedRecordGroup[]
  stats: {
    total: number
    changed: number
    newlyFound: number
    lost: number
    added: number
    removed: number
    unchanged: number
    decisionsDiffer: number
    templateAffected: number
    sameTemplateDrift: number
    recordsBaseline: number
    recordsTarget: number
    recordsMatched: number
    recordsOnlyBaseline: number
    recordsOnlyTarget: number
  }
}

type SavedValue = DurablePage['values'][number]

function isPresentValue(value: SavedValue | null, basis: ComparisonBasis): boolean {
  if (!value) return false
  if (value.processing === 'saved') return true
  return basis === 'reviewed' && value.processing === 'absent' && value.correction?.decision.action === 'EDITED'
}

function modelDisplayText(value: SavedValue | null): string {
  if (!value) return '—'
  if (value.processing === 'absent') return 'Missing'
  if (value.processing !== 'saved') return 'Not read'
  const rootDisagreement = value.disagreement?.find((entry) => entry.path.length === 0)
  if (rootDisagreement && (value.modelValue === null || value.modelValue === undefined)) {
    return rootDisagreement.alternatives.map((alternative) => shownValue(alternative.value)).join(' or ')
  }
  return reviewedValueSummary(value.node, value.modelValue)
}

function reviewedDisplayText(value: SavedValue | null, modelText: string): string {
  if (!value) return '—'
  if (value.processing === 'absent') {
    if (value.correction?.decision.action === 'EDITED') {
      return reviewedValueSummary(value.node, value.correction.decision.value)
    }
    return 'Missing'
  }
  if (value.processing !== 'saved') return 'Not read'
  const action = value.correction?.decision.action
  if (action === 'REJECTED') return 'Rejected'
  if (action === 'EDITED' || (action === 'APPROVED' && value.correction?.decision.value !== undefined)) {
    return reviewedValueSummary(value.node, reviewedValue(value))
  }
  return modelText
}

function sideDecision(value: SavedValue | null): { kind: DecisionSummaryKind; label: string } {
  if (!value) return { kind: 'absent-field', label: 'Not in template' }
  if (value.processing === 'absent') {
    return value.correction?.decision.action === 'EDITED'
      ? { kind: 'edited', label: 'Filled in' }
      : { kind: 'missing', label: 'Missing' }
  }
  if (value.processing !== 'saved') return { kind: 'not-reviewable', label: 'Not read' }
  const action = value.correction?.decision.action
  if (value.disagreement?.length && (!action || action === 'PENDING')) {
    return { kind: 'contested', label: 'Different readings' }
  }
  switch (action) {
    case 'APPROVED':
      return { kind: 'approved', label: 'Approved' }
    case 'EDITED':
      return { kind: 'edited', label: 'Edited' }
    case 'REJECTED':
      return { kind: 'rejected', label: 'Rejected' }
    default:
      return { kind: 'to-check', label: 'To check' }
  }
}

function buildComparedSide(value: SavedValue | null, basis: ComparisonBasis): ComparedSide {
  const modelText = modelDisplayText(value)
  const reviewedText = reviewedDisplayText(value, modelText)
  const activeText = basis === 'model' ? modelText : reviewedText
  const decision = sideDecision(value)
  const primaryLink = value ? valueEvidenceLink(value) : null
  return {
    value,
    ...(value?.id ? { valueId: value.id } : {}),
    modelText,
    reviewedText,
    activeText,
    present: isPresentValue(value, basis),
    decisionLabel: decision.label,
    decisionKind: decision.kind,
    hasDisagreement: Boolean(value?.disagreement?.length),
    primaryLink,
    linksCount: value?.links.length ?? 0,
  }
}

const MAX_WORD_DIFF_CHARS = 1200
const MAX_LCS_TOKENS = 200
const MAX_CHAR_REFINE_LEN = 80

function lcsDiff<T>(
  left: readonly T[],
  right: readonly T[],
  toText: (item: T) => string,
): Array<{ kind: 'same' | 'removed' | 'added'; text: string }> {
  const rows = left.length
  const cols = right.length
  const dp: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      dp[i]![j] = left[i] === right[j]
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const raw: TextDiffSegment[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (left[i] === right[j]) {
      raw.push({ kind: 'same', text: toText(left[i]!) })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      raw.push({ kind: 'removed', text: toText(left[i]!) })
      i += 1
    } else {
      raw.push({ kind: 'added', text: toText(right[j]!) })
      j += 1
    }
  }
  while (i < rows) raw.push({ kind: 'removed', text: toText(left[i++]!) })
  while (j < cols) raw.push({ kind: 'added', text: toText(right[j++]!) })
  return raw
}

function mergeSegments(segments: readonly TextDiffSegment[]): TextDiffSegment[] {
  const merged: TextDiffSegment[] = []
  for (const seg of segments) {
    if (!seg.text) continue
    const prev = merged.at(-1)
    if (prev && prev.kind === seg.kind) prev.text += seg.text
    else merged.push({ ...seg })
  }
  return merged
}

/** Splits similar single-word/number replacements at character granularity while leaving unrelated words whole. */
function refineRemovedAddedPair(beforeText: string, afterText: string): TextDiffSegment[] | null {
  if (!beforeText || !afterText || /\s/.test(beforeText) || /\s/.test(afterText)) return null
  const left = Array.from(beforeText)
  const right = Array.from(afterText)
  if (left.length > MAX_CHAR_REFINE_LEN || right.length > MAX_CHAR_REFINE_LEN) return null

  const raw = lcsDiff(left, right, (ch) => ch)
  const merged = mergeSegments(raw)
  let commonChars = 0
  for (const seg of merged) {
    if (seg.kind === 'same') commonChars += Array.from(seg.text).length
  }
  const minLen = Math.min(left.length, right.length)
  if (commonChars < 2 || commonChars / minLen < 0.5) return null
  return merged
}

/** Punctuation-aware word + character LCS diff so small localized edits (dates, digits, typos) stand out cleanly. */
export function computeTextDiffSegments(before: string, after: string): TextDiffSegment[] | null {
  if (before === after) return null
  if (before.length > MAX_WORD_DIFF_CHARS || after.length > MAX_WORD_DIFF_CHARS) return null
  const leftAll = before.split(/(\s+|[^\p{L}\p{N}\s]+)/u).filter(Boolean)
  const rightAll = after.split(/(\s+|[^\p{L}\p{N}\s]+)/u).filter(Boolean)

  let prefix = 0
  const minTokens = Math.min(leftAll.length, rightAll.length)
  while (prefix < minTokens && leftAll[prefix] === rightAll[prefix]) prefix += 1

  let suffix = 0
  while (
    suffix < minTokens - prefix &&
    leftAll[leftAll.length - 1 - suffix] === rightAll[rightAll.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const left = leftAll.slice(prefix, leftAll.length - suffix)
  const right = rightAll.slice(prefix, rightAll.length - suffix)
  if (left.length > MAX_LCS_TOKENS || right.length > MAX_LCS_TOKENS) return null

  const raw: TextDiffSegment[] = []
  if (prefix > 0) raw.push({ kind: 'same', text: leftAll.slice(0, prefix).join('') })
  raw.push(...lcsDiff(left, right, (tok) => tok))
  if (suffix > 0) raw.push({ kind: 'same', text: leftAll.slice(leftAll.length - suffix).join('') })

  const tokenMerged = mergeSegments(raw)
  const refined: TextDiffSegment[] = []
  for (let idx = 0; idx < tokenMerged.length; idx += 1) {
    const cur = tokenMerged[idx]!
    const next = tokenMerged[idx + 1]
    if (cur.kind === 'removed' && next?.kind === 'added') {
      const charDiff = refineRemovedAddedPair(cur.text, next.text)
      if (charDiff) {
        refined.push(...charDiff)
        idx += 1
        continue
      }
    }
    refined.push(cur)
  }

  return mergeSegments(refined)
}

function isCompositeNode(node: SchemaNode | undefined): boolean {
  return node?.type === 'array' || node?.type === 'object'
}

function listLength(value: SavedValue | null, basis: ComparisonBasis): number | null {
  if (!value || value.processing !== 'saved') return null
  const raw = basis === 'reviewed' && value.correction?.decision.action === 'EDITED'
    ? value.correction.decision.value
    : value.modelValue
  return Array.isArray(raw) ? raw.length : null
}

function summarizeItems(baseline: SavedValue | null, target: SavedValue | null, basis: ComparisonBasis): string | null {
  const aLen = listLength(baseline, basis)
  const bLen = listLength(target, basis)
  if (aLen === null && bLen === null) return null
  if (aLen !== null && bLen !== null) {
    if (aLen === bLen) return `${bLen} ${bLen === 1 ? 'item' : 'items'}`
    return `${aLen} → ${bLen} items`
  }
  if (bLen !== null) return `${bLen} ${bLen === 1 ? 'item' : 'items'} in target`
  return `${aLen} ${aLen === 1 ? 'item' : 'items'} in baseline`
}

function sameAnchor(a: EvidenceLink | null, b: EvidenceLink | null): boolean {
  return Boolean(a && b && a.evidenceAnchorId === b.evidenceAnchorId)
}

function templateCauseFor(schemaChange: SchemaRevisionFieldChange | null, inBaseline: boolean, inTarget: boolean): TemplateCause {
  if (schemaChange?.kind === 'added') return 'template-added'
  if (schemaChange?.kind === 'removed') return 'template-removed'
  if (schemaChange?.kind === 'modified') return 'template-edited'
  if (!inBaseline && inTarget) return 'template-added'
  if (inBaseline && !inTarget) return 'template-removed'
  return 'same-template'
}

function compareRow(options: {
  key: string
  fieldId: string
  recordKey: string | null
  baselineValue: SavedValue | null
  targetValue: SavedValue | null
  baselineSchemaNode?: SchemaNode
  targetSchemaNode?: SchemaNode
  schemaChange: SchemaRevisionFieldChange | null
  basis: ComparisonBasis
}): ComparedFieldRow {
  const {
    key,
    fieldId,
    recordKey,
    baselineValue,
    targetValue,
    baselineSchemaNode,
    targetSchemaNode,
    schemaChange,
    basis,
  } = options

  const baseline = buildComparedSide(baselineValue, basis)
  const target = buildComparedSide(targetValue, basis)
  const inBaseline = Boolean(baselineValue || baselineSchemaNode)
  const inTarget = Boolean(targetValue || targetSchemaNode)
  const cause = templateCauseFor(schemaChange, inBaseline, inTarget)

  const fieldName =
    targetSchemaNode?.name ??
    targetValue?.node.name ??
    baselineSchemaNode?.name ??
    baselineValue?.node.name ??
    schemaChange?.after?.name ??
    schemaChange?.before?.name ??
    fieldId

  let status: ValueDiffStatus
  if (cause === 'template-added' && !baselineValue) {
    status = 'added'
  } else if (cause === 'template-removed' && !targetValue) {
    status = 'removed'
  } else if (!baseline.present && target.present) {
    status = 'newly-found'
  } else if (baseline.present && !target.present) {
    status = 'lost'
  } else if (baseline.activeText !== target.activeText) {
    status = 'changed'
  } else {
    status = 'unchanged'
  }

  const node = targetValue?.node ?? baselineValue?.node ?? targetSchemaNode ?? baselineSchemaNode
  const composite = isCompositeNode(node)
  const inlineSegments =
    !composite && status === 'changed' && baseline.present && target.present
      ? computeTextDiffSegments(baseline.activeText, target.activeText)
      : null

  const itemSummary = node?.type === 'array' ? summarizeItems(baselineValue, targetValue, basis) : null

  return {
    key,
    fieldId,
    fieldName,
    displayName: fieldWords(fieldName),
    recordKey,
    status,
    cause,
    schemaChange,
    baseline,
    target,
    decisionDiffers: baseline.decisionLabel !== target.decisionLabel,
    sameEvidenceAnchor: sameAnchor(baseline.primaryLink, target.primaryLink),
    inlineSegments,
    itemSummary,
  }
}

type RecordBucket = {
  recordId: string
  index: number
  values: Map<string, SavedValue>
  identityKey: string | null
  label: string
}

function recordBuckets(page: DurablePage, identityFieldIds: ReadonlySet<string>): {
  documentValues: Map<string, SavedValue>
  records: RecordBucket[]
} {
  const documentValues = new Map<string, SavedValue>()
  const recordsMap = new Map<string, RecordBucket>()

  for (const value of page.values) {
    if (value.node.valueSource) {
      documentValues.set(value.fieldId, value)
      continue
    }
    let bucket = recordsMap.get(value.recordId)
    if (!bucket) {
      const ordinal = typeof value.path[1] === 'number' ? value.path[1] : recordsMap.size
      bucket = {
        recordId: value.recordId,
        index: ordinal,
        values: new Map(),
        identityKey: null,
        label: `Record ${ordinal + 1}`,
      }
      recordsMap.set(value.recordId, bucket)
    }
    bucket.values.set(value.fieldId, value)
    if (identityFieldIds.has(value.fieldId) && value.processing === 'saved' && value.modelValue != null) {
      const normalized = String(value.modelValue).trim().toLowerCase()
      if (normalized) bucket.identityKey = normalized
    }
  }

  const records = [...recordsMap.values()].sort((a, b) => a.index - b.index)
  records.forEach((record, idx) => {
    if (record.identityKey) {
      const idVal = [...record.values.values()].find((v) => identityFieldIds.has(v.fieldId))?.modelValue
      if (idVal != null && String(idVal).trim()) {
        record.label = `Record ${idx + 1} · ${String(idVal).trim()}`
      }
    }
  })

  return { documentValues, records }
}

export type FieldDescriptor = {
  id: string
  name: string
  document: boolean
}

export type AlignedFieldSlot = {
  fieldId: string
  baselineFieldId: string | null
  targetFieldId: string | null
}

function collectTopLevelDescriptors(
  schema: SchemaRevision | null,
  values: Iterable<SavedValue>,
  documentOnly: boolean | null,
): FieldDescriptor[] {
  const seen = new Set<string>()
  const list: FieldDescriptor[] = []
  const add = (id: string, name: string, document: boolean) => {
    if (documentOnly !== null && document !== documentOnly) return
    if (seen.has(id)) return
    seen.add(id)
    list.push({ id, name, document })
  }

  for (const node of schema?.schemaNodes ?? []) {
    add(node.id, node.name, Boolean(node.valueSource))
  }
  for (const value of values) {
    add(value.fieldId, value.node.name, Boolean(value.node.valueSource))
  }
  return list
}

/**
 * Aligns baseline and target fields in two passes (schemaDiff/UUID match first, then unambiguous name fallback),
 * then interleaves baseline and target positions so removed fields sit directly above replacement fields in the same slot.
 */
export function alignTopLevelFieldSlots(options: {
  baseline: readonly FieldDescriptor[]
  target: readonly FieldDescriptor[]
  schemaDiff: SchemaRevisionDiff | null
}): AlignedFieldSlot[] {
  const { baseline, target, schemaDiff } = options
  const targetIds = new Set(target.map((d) => d.id))
  const baseToTarget = new Map<string, string>()
  const matchedTargetIds = new Set<string>()

  // Pass 1: schemaDiff ID alignment (includes exact IDs and path-aligned schema nodes), then direct ID match.
  for (const base of baseline) {
    const mapped = schemaDiff?.beforeIdToAfterId.get(base.id)
    if (mapped && targetIds.has(mapped) && !matchedTargetIds.has(mapped)) {
      baseToTarget.set(base.id, mapped)
      matchedTargetIds.add(mapped)
      continue
    }
    if (targetIds.has(base.id) && !matchedTargetIds.has(base.id)) {
      baseToTarget.set(base.id, base.id)
      matchedTargetIds.add(base.id)
    }
  }

  // Pass 2: unambiguous field name fallback when schemas are missing or values come from mismatched IDs.
  const unmatchedBaseByKey = new Map<string, FieldDescriptor[]>()
  for (const base of baseline) {
    if (baseToTarget.has(base.id)) continue
    const key = `${base.document ? 'doc' : 'rec'}:${base.name}`
    const list = unmatchedBaseByKey.get(key) ?? []
    list.push(base)
    unmatchedBaseByKey.set(key, list)
  }

  const unmatchedTargetByKey = new Map<string, FieldDescriptor[]>()
  for (const t of target) {
    if (matchedTargetIds.has(t.id)) continue
    const key = `${t.document ? 'doc' : 'rec'}:${t.name}`
    const list = unmatchedTargetByKey.get(key) ?? []
    list.push(t)
    unmatchedTargetByKey.set(key, list)
  }

  for (const [key, bases] of unmatchedBaseByKey) {
    const targets = unmatchedTargetByKey.get(key)
    if (bases.length === 1 && targets?.length === 1) {
      const baseId = bases[0]!.id
      const targetId = targets[0]!.id
      baseToTarget.set(baseId, targetId)
      matchedTargetIds.add(targetId)
    }
  }

  const targetById = new Map(target.map((t) => [t.id, t]))
  const baseByTargetId = new Map<string, string>()
  for (const [baseId, targetId] of baseToTarget) baseByTargetId.set(targetId, baseId)

  const slots: AlignedFieldSlot[] = []
  const emittedCanonical = new Set<string>()
  let targetIndex = 0

  const emitTarget = (t: FieldDescriptor) => {
    if (emittedCanonical.has(t.id)) return
    emittedCanonical.add(t.id)
    slots.push({
      fieldId: t.id,
      baselineFieldId: baseByTargetId.get(t.id) ?? null,
      targetFieldId: t.id,
    })
  }

  for (const base of baseline) {
    const mappedTargetId = baseToTarget.get(base.id)
    if (!mappedTargetId) {
      if (!emittedCanonical.has(base.id)) {
        emittedCanonical.add(base.id)
        slots.push({ fieldId: base.id, baselineFieldId: base.id, targetFieldId: null })
      }
      continue
    }
    const targetDesc = targetById.get(mappedTargetId)
    if (!targetDesc) continue
    while (targetIndex < target.length && target[targetIndex]!.id !== mappedTargetId) {
      emitTarget(target[targetIndex++]!)
    }
    if (targetIndex < target.length && target[targetIndex]!.id === mappedTargetId) {
      emitTarget(target[targetIndex++]!)
    } else {
      emitTarget(targetDesc)
    }
  }

  while (targetIndex < target.length) {
    emitTarget(target[targetIndex++]!)
  }

  return slots
}

export function diffExtractionResults(options: {
  baselinePage: DurablePage
  targetPage: DurablePage
  baselineSchema?: SchemaRevision | null
  targetSchema?: SchemaRevision | null
  strategy: 'ARTICLE' | 'CATALOG'
  basis?: ComparisonBasis
}): ExtractionResultDiff {
  const {
    baselinePage,
    targetPage,
    baselineSchema = null,
    targetSchema = null,
    strategy,
    basis = 'model',
  } = options

  const schemaDiff = baselineSchema && targetSchema
    ? diffSchemaRevisions(baselineSchema, targetSchema)
    : null

  const baselineNodeMap = new Map((baselineSchema?.schemaNodes ?? []).map((n) => [n.id, n]))
  const targetNodeMap = new Map((targetSchema?.schemaNodes ?? []).map((n) => [n.id, n]))

  if (strategy === 'ARTICLE') {
    const baselineByField = new Map(baselinePage.values.map((v) => [v.fieldId, v]))
    const targetByField = new Map(targetPage.values.map((v) => [v.fieldId, v]))
    const slots = alignTopLevelFieldSlots({
      baseline: collectTopLevelDescriptors(baselineSchema, baselinePage.values, null),
      target: collectTopLevelDescriptors(targetSchema, targetPage.values, null),
      schemaDiff,
    })

    const rows = slots.map((slot) =>
      compareRow({
        key: `doc:${slot.fieldId}`,
        fieldId: slot.fieldId,
        recordKey: null,
        baselineValue: slot.baselineFieldId ? (baselineByField.get(slot.baselineFieldId) ?? null) : null,
        targetValue: slot.targetFieldId ? (targetByField.get(slot.targetFieldId) ?? null) : null,
        baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
        targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
        schemaChange:
          schemaDiff?.changesById.get(slot.fieldId) ??
          (slot.baselineFieldId ? schemaDiff?.changesById.get(slot.baselineFieldId) : undefined) ??
          null,
        basis,
      }),
    )

    const stats = summarizeStats(rows, 1, 1, 1, 0, 0)
    return {
      basis,
      strategy,
      schemaDiff,
      documentRows: [],
      records: [
        {
          key: 'document',
          label: 'Document',
          alignment: 'matched',
          matchReason: 'document',
          rows,
          changedCount: rows.filter((row) => row.status !== 'unchanged').length,
        },
      ],
      stats,
    }
  }

  // Catalog strategy: align document-level fields and records.
  const identityFieldIds = new Set<string>()
  const baseIdNode = baselineSchema ? recordIdentityNode(baselineSchema.schemaNodes) : null
  const targetIdNode = targetSchema ? recordIdentityNode(targetSchema.schemaNodes) : null
  if (baseIdNode) identityFieldIds.add(baseIdNode.id)
  if (targetIdNode) identityFieldIds.add(targetIdNode.id)
  for (const value of [...baselinePage.values, ...targetPage.values]) {
    if (value.node.recordIdentity) identityFieldIds.add(value.fieldId)
  }

  const baseBuckets = recordBuckets(baselinePage, identityFieldIds)
  const targetBuckets = recordBuckets(targetPage, identityFieldIds)

  const docSlots = alignTopLevelFieldSlots({
    baseline: collectTopLevelDescriptors(baselineSchema, baseBuckets.documentValues.values(), true),
    target: collectTopLevelDescriptors(targetSchema, targetBuckets.documentValues.values(), true),
    schemaDiff,
  })
  const documentRows = docSlots.map((slot) =>
    compareRow({
      key: `doc:${slot.fieldId}`,
      fieldId: slot.fieldId,
      recordKey: 'document',
      baselineValue: slot.baselineFieldId ? (baseBuckets.documentValues.get(slot.baselineFieldId) ?? null) : null,
      targetValue: slot.targetFieldId ? (targetBuckets.documentValues.get(slot.targetFieldId) ?? null) : null,
      baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
      targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
      schemaChange:
        schemaDiff?.changesById.get(slot.fieldId) ??
        (slot.baselineFieldId ? schemaDiff?.changesById.get(slot.baselineFieldId) : undefined) ??
        null,
      basis,
    }),
  )

  const recordSlots = alignTopLevelFieldSlots({
    baseline: collectTopLevelDescriptors(baselineSchema, baselinePage.values, false),
    target: collectTopLevelDescriptors(targetSchema, targetPage.values, false),
    schemaDiff,
  })

  const pairedTargets = new Set<string>()
  const pairedBaselines = new Set<string>()
  const pairs: Array<{
    baseline: RecordBucket | null
    target: RecordBucket | null
    reason: 'recordId' | 'recordIdentity' | null
  }> = []

  const targetByRecordId = new Map(targetBuckets.records.map((r) => [r.recordId, r]))
  // 1. Exact recordId alignment
  for (const baseRecord of baseBuckets.records) {
    const exact = targetByRecordId.get(baseRecord.recordId)
    if (exact && !pairedTargets.has(exact.recordId)) {
      pairedBaselines.add(baseRecord.recordId)
      pairedTargets.add(exact.recordId)
      pairs.push({ baseline: baseRecord, target: exact, reason: 'recordId' })
    }
  }

  // 2. recordIdentity alignment for remaining unmatched records
  if (identityFieldIds.size > 0) {
    const targetByIdentity = new Map<string, RecordBucket[]>()
    for (const targetRecord of targetBuckets.records) {
      if (pairedTargets.has(targetRecord.recordId) || !targetRecord.identityKey) continue
      const list = targetByIdentity.get(targetRecord.identityKey) ?? []
      list.push(targetRecord)
      targetByIdentity.set(targetRecord.identityKey, list)
    }

    for (const baseRecord of baseBuckets.records) {
      if (pairedBaselines.has(baseRecord.recordId) || !baseRecord.identityKey) continue
      const candidates = targetByIdentity.get(baseRecord.identityKey)
      const match = candidates?.shift()
      if (match) {
        pairedBaselines.add(baseRecord.recordId)
        pairedTargets.add(match.recordId)
        pairs.push({ baseline: baseRecord, target: match, reason: 'recordIdentity' })
      }
    }
  }

  // 3. Remaining unmatched records in reading order
  for (const baseRecord of baseBuckets.records) {
    if (!pairedBaselines.has(baseRecord.recordId)) {
      pairs.push({ baseline: baseRecord, target: null, reason: null })
    }
  }
  for (const targetRecord of targetBuckets.records) {
    if (!pairedTargets.has(targetRecord.recordId)) {
      pairs.push({ baseline: null, target: targetRecord, reason: null })
    }
  }

  const records: ComparedRecordGroup[] = pairs.map((pair, idx) => {
    const recordKey = pair.target?.recordId ?? pair.baseline?.recordId ?? `record-${idx}`
    const alignment: ComparedRecordGroup['alignment'] =
      pair.baseline && pair.target ? 'matched' : pair.baseline ? 'only-in-baseline' : 'only-in-target'
    const label = pair.target?.label ?? pair.baseline?.label ?? `Record ${idx + 1}`
    const rows = recordSlots.map((slot) =>
      compareRow({
        key: `${recordKey}:${slot.fieldId}`,
        fieldId: slot.fieldId,
        recordKey,
        baselineValue: slot.baselineFieldId ? (pair.baseline?.values.get(slot.baselineFieldId) ?? null) : null,
        targetValue: slot.targetFieldId ? (pair.target?.values.get(slot.targetFieldId) ?? null) : null,
        baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
        targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
        schemaChange:
          schemaDiff?.changesById.get(slot.fieldId) ??
          (slot.baselineFieldId ? schemaDiff?.changesById.get(slot.baselineFieldId) : undefined) ??
          null,
        basis,
      }),
    )
    return {
      key: recordKey,
      label,
      alignment,
      matchReason: pair.reason,
      rows,
      changedCount: rows.filter((row) => row.status !== 'unchanged').length,
    }
  })

  const allRows = [...documentRows, ...records.flatMap((r) => r.rows)]
  const matched = records.filter((r) => r.alignment === 'matched').length
  const onlyBaseline = records.filter((r) => r.alignment === 'only-in-baseline').length
  const onlyTarget = records.filter((r) => r.alignment === 'only-in-target').length

  return {
    basis,
    strategy,
    schemaDiff,
    documentRows,
    records,
    stats: summarizeStats(
      allRows,
      baseBuckets.records.length,
      targetBuckets.records.length,
      matched,
      onlyBaseline,
      onlyTarget,
    ),
  }
}

function summarizeStats(
  rows: readonly ComparedFieldRow[],
  recordsBaseline: number,
  recordsTarget: number,
  recordsMatched: number,
  recordsOnlyBaseline: number,
  recordsOnlyTarget: number,
): ExtractionResultDiff['stats'] {
  let changed = 0
  let newlyFound = 0
  let lost = 0
  let added = 0
  let removed = 0
  let unchanged = 0
  let decisionsDiffer = 0
  let templateAffected = 0
  let sameTemplateDrift = 0

  for (const row of rows) {
    switch (row.status) {
      case 'changed':
        changed += 1
        break
      case 'newly-found':
        newlyFound += 1
        break
      case 'lost':
        lost += 1
        break
      case 'added':
        added += 1
        break
      case 'removed':
        removed += 1
        break
      case 'unchanged':
        unchanged += 1
        break
    }
    if (row.decisionDiffers) decisionsDiffer += 1
    if (row.cause !== 'same-template') templateAffected += 1
    else if (row.status !== 'unchanged') sameTemplateDrift += 1
  }

  return {
    total: rows.length,
    changed,
    newlyFound,
    lost,
    added,
    removed,
    unchanged,
    decisionsDiffer,
    templateAffected,
    sameTemplateDrift,
    recordsBaseline,
    recordsTarget,
    recordsMatched,
    recordsOnlyBaseline,
    recordsOnlyTarget,
  }
}

export function filterComparedRows(rows: readonly ComparedFieldRow[], filter: CompareFilter): ComparedFieldRow[] {
  switch (filter) {
    case 'all':
      return [...rows]
    case 'changed':
      return rows.filter((row) => row.status !== 'unchanged')
    case 'template-affected':
      return rows.filter((row) => row.cause !== 'same-template')
    case 'same-template':
      return rows.filter((row) => row.cause === 'same-template' && row.status !== 'unchanged')
  }
}
