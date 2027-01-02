import type { DurablePage, EvidenceLink } from 'extraction/durable-types'
import { segmentPage } from 'extraction/parsed-document'
import type { RecordScope, SchemaDefinition, SchemaNode } from 'extraction/schema'
import { recordIdentityNode, schemaPathNames } from 'extraction/schema'
import { isRetiredNativePlaceholder, originPages, partName, reviewedValue } from 'extraction/value-disagreement'
import {
  compareSchemaNodesSemantically,
  diffSchemaRevisions,
  hasSemanticFieldChange,
  type SchemaRevisionDiff,
  type SchemaRevisionFieldChange,
} from './schemaChanges.js'
import type { SchemaRevision } from './schemaRevision.contract.js'
import {
  areTypedValuesEqual,
  boxAnchorPage,
  evidenceLinkForBasis,
  fieldWords,
  reviewedValueSummary,
  shownValue,
  type ReviewEvidenceLink,
} from './compareValueHelpers.js'

export type ComparisonBasis = 'model' | 'reviewed'
export type SchemaRelation = 'same-definition' | 'different-definition' | 'unknown'
export type TemplateCause = 'template-added' | 'template-removed' | 'template-edited' | 'same-template' | 'unknown'
export type ValueDiffStatus =
  | 'unchanged'
  | 'changed'
  | 'added'
  | 'removed'
  | 'newly-found'
  | 'lost'
  | 'unreadable'

export type CompareFilter = 'changed' | 'template-affected' | 'same-template' | 'all'

export type SchemaDefinitionLike = SchemaDefinition & { recordScope?: RecordScope | null }

export type UnilateralFieldSchemaStatus =
  | 'added-in-template'
  | 'removed-in-template'
  | 'missing-value'
  | 'unknown'

export type ProducerComparison =
  | {
      kind: 'paired'
      templateRelation: SchemaRelation
      fieldRelation: SchemaRelation
      recordContextChanged: boolean
      fieldChanges: readonly SchemaRevisionFieldChange[]
      unresolvedMetadata: boolean
      alignedByFallback: boolean
    }
  | {
      kind: 'unilateral'
      side: 'baseline' | 'target'
      fieldSchemaStatus: UnilateralFieldSchemaStatus
      templateRelation: SchemaRelation
      fieldRelation: SchemaRelation
      comparedRevisionPair?: {
        baselineRevisionId: string | null
        targetRevisionId: string | null
      } | null
      fieldChanges: readonly SchemaRevisionFieldChange[]
      unresolvedMetadata: boolean
    }
  | {
      kind: 'no-producers'
      unresolvedMetadata: boolean
    }

export type RevisionPairDiff = {
  baselineRevisionId: string
  targetRevisionId: string
  diff: SchemaRevisionDiff
}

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

export type ComparedDisagreementPlace = {
  part: string
  alternatives: Array<{ text: string; pages: string | null }>
}

export type ComparedCompositeEntry = {
  key: string
  label: string
  status: 'unchanged' | 'changed' | 'added' | 'removed'
  baselineText: string | null
  targetText: string | null
  inlineSegments: readonly TextDiffSegment[] | null
}

export type ComparedSide = {
  value: DurablePage['values'][number] | null
  valueId?: string
  schemaRevisionId: string | null
  selectionId: string | null
  fieldName: string | null
  processing: DurablePage['values'][number]['processing'] | null
  modelText: string
  reviewedText: string
  activeText: string
  present: boolean
  decisionLabel: string
  decisionKind: DecisionSummaryKind
  hasDisagreement: boolean
  disagreementPlaces: readonly ComparedDisagreementPlace[]
  primaryLink: ReviewEvidenceLink | null
  hasEvidence: boolean
  linksCount: number
}

export type ComparedFieldRow = {
  key: string
  fieldId: string
  fieldName: string
  baselineFieldName: string | null
  targetFieldName: string | null
  displayName: string
  recordKey: string | null
  status: ValueDiffStatus
  cause: TemplateCause
  templateRelation: SchemaRelation | null
  fieldRelation: SchemaRelation | null
  producerComparison: ProducerComparison
  schemaChange: SchemaRevisionFieldChange | null
  fieldChanges: readonly SchemaRevisionFieldChange[]
  baseline: ComparedSide
  target: ComparedSide
  decisionDiffers: boolean
  sameEvidenceAnchor: boolean | null
  inlineSegments: readonly TextDiffSegment[] | null
  itemSummary: string | null
  compositeEntries: readonly ComparedCompositeEntry[] | null
}

export type ComparedRecordGroup = {
  key: string
  label: string
  alignment: 'matched' | 'only-in-baseline' | 'only-in-target'
  matchReason: 'recordId' | 'recordIdentity' | 'evidence' | 'order' | 'document' | null
  rows: ComparedFieldRow[]
  changedCount: number
}

export type ExtractionResultDiff = {
  basis: ComparisonBasis
  strategy: 'ARTICLE' | 'CATALOG'
  incompatibleStrategies: { baseline: 'ARTICLE' | 'CATALOG'; target: 'ARTICLE' | 'CATALOG' } | null
  schemaDiff: SchemaRevisionDiff | null
  revisionPairDiffs: readonly RevisionPairDiff[]
  producingRevisions: {
    baseline: readonly string[]
    target: readonly string[]
  }
  unresolvedRevisionIds: readonly string[]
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
    unreadable: number
    definitionOnlyDiff: number
    unknownRelation: number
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

/** True when a durable value represents a completed extraction reading (`saved` or `absent`) and is not a retired placeholder. */
export function isProducingValue(
  value: Pick<SavedValue, 'processing' | 'lineage'> | null | undefined,
): boolean {
  if (!value) return false
  if (isRetiredNativePlaceholder(value)) return false
  return value.processing === 'saved' || value.processing === 'absent'
}

/** Distinct schema revision IDs that actually produced values in the full snapshot cut. */
export function producingRevisionIdsForPage(page: Pick<DurablePage, 'values'>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of page.values) {
    if (!isProducingValue(value)) continue
    if (!value.schemaRevisionId || seen.has(value.schemaRevisionId)) continue
    seen.add(value.schemaRevisionId)
    out.push(value.schemaRevisionId)
  }
  return out
}

/** Separates actually producing revisions from the full set of revision IDs that loaders should fetch (including snapshot context). */
export function collectReferencedRevisionIds(options: {
  baselinePage: Pick<DurablePage, 'values' | 'schemaRevisionId'>
  targetPage: Pick<DurablePage, 'values' | 'schemaRevisionId'>
  baselineContextRevisionId?: string | null
  targetContextRevisionId?: string | null
  extraRevisionIds?: readonly (string | null | undefined)[]
}): {
  baselineProducing: string[]
  targetProducing: string[]
  /** Non-retired placeholder-only revision IDs fetched strictly for alignment (never producer provenance). */
  placeholderRevisionIds: string[]
  allToFetch: string[]
} {
  const baselineProducing = producingRevisionIdsForPage(options.baselinePage)
  const targetProducing = producingRevisionIdsForPage(options.targetPage)
  const producingSet = new Set<string>([...baselineProducing, ...targetProducing])
  const all = new Set<string>(producingSet)
  const placeholderSet = new Set<string>()
  // R30-2: Include non-retired placeholder revisions (unprocessed/failed) in `allToFetch` for
  // transitive alignment while keeping `baselineProducing`/`targetProducing` strictly producing-only.
  for (const page of [options.baselinePage, options.targetPage]) {
    for (const value of page.values) {
      if (isRetiredNativePlaceholder(value) || !value.schemaRevisionId) continue
      all.add(value.schemaRevisionId)
      if (!producingSet.has(value.schemaRevisionId)) placeholderSet.add(value.schemaRevisionId)
    }
  }
  for (const id of [
    options.baselineContextRevisionId,
    options.targetContextRevisionId,
    options.baselinePage.schemaRevisionId,
    options.targetPage.schemaRevisionId,
    ...(options.extraRevisionIds ?? []),
  ]) {
    if (id) all.add(id)
  }
  return {
    baselineProducing,
    targetProducing,
    placeholderRevisionIds: [...placeholderSet],
    allToFetch: [...all],
  }
}

const REJECTED_SENTINEL = Object.freeze({ __compareSentinel: 'rejected' as const })

function isPresentValue(value: SavedValue | null, basis: ComparisonBasis): boolean {
  if (!value || isRetiredNativePlaceholder(value)) return false
  if (value.processing === 'saved') return true
  return basis === 'reviewed' && value.processing === 'absent' && value.correction?.decision.action === 'EDITED'
}

function isUnreadableProcessing(value: SavedValue | null): boolean {
  return Boolean(value && (value.processing === 'unprocessed' || value.processing === 'failed'))
}

function modelDisplayText(value: SavedValue | null): string {
  if (!value) return '—'
  if (value.processing === 'absent') return 'Missing'
  if (value.processing !== 'saved') return value.processing === 'failed' ? 'Failed' : 'Not read'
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
  if (value.processing !== 'saved') return value.processing === 'failed' ? 'Failed' : 'Not read'
  const action = value.correction?.decision.action
  if (action === 'REJECTED') return 'Rejected'
  const hasCellEdits = Boolean(value.editedCells?.length)
  if (
    action === 'EDITED' ||
    hasCellEdits ||
    (action === 'APPROVED' && (value.correction?.decision.value !== undefined || value.correction?.decision.choices !== undefined))
  ) {
    return reviewedValueSummary(value.node, reviewedValue(value))
  }
  return modelText
}

function sideDecision(
  value: SavedValue | null,
  inSideSchema: boolean | null,
): { kind: DecisionSummaryKind; label: string } {
  if (!value) {
    if (inSideSchema === true) return { kind: 'not-reviewable', label: 'Not read' }
    if (inSideSchema === false) return { kind: 'absent-field', label: 'Not in template' }
    return { kind: 'not-reviewable', label: 'No value' }
  }
  if (value.processing === 'absent') {
    return value.correction?.decision.action === 'EDITED'
      ? { kind: 'edited', label: 'Filled in' }
      : { kind: 'missing', label: 'Missing' }
  }
  if (value.processing !== 'saved') {
    return { kind: 'not-reviewable', label: value.processing === 'failed' ? 'Failed' : 'Not read' }
  }
  const action = value.correction?.decision.action
  const hasCellEdits = Boolean(value.editedCells?.length)
  // R32-3: Preserve the contested classification whenever an unresolved Value Disagreement remains
  // pending, even if sibling table cells were edited (matching `docs/product-contract.md:229-233`).
  if (value.disagreement?.length && (!action || action === 'PENDING')) {
    return {
      kind: 'contested',
      label: hasCellEdits ? 'Different readings (cells edited)' : 'Different readings',
    }
  }
  switch (action) {
    case 'APPROVED':
      return { kind: 'approved', label: 'Approved' }
    case 'EDITED':
      return { kind: 'edited', label: 'Edited' }
    case 'REJECTED':
      return { kind: 'rejected', label: 'Rejected' }
    default:
      if (hasCellEdits) return { kind: 'edited', label: 'Edited' }
      return { kind: 'to-check', label: 'To check' }
  }
}

function disagreementPartLabel(
  node: SchemaNode,
  path: readonly string[],
  losslessPaths = false,
): string {
  if (path.length === 0) return ''
  if (losslessPaths) {
    const names = schemaPathNames(node, path)
    if (names && names.length > 0) return JSON.stringify(names)
    return JSON.stringify(path)
  }
  return partName(node, path)
}

function buildDisagreementPlaces(
  value: SavedValue | null,
  typed = false,
  losslessPaths = false,
): ComparedDisagreementPlace[] {
  if (!value?.disagreement?.length) return []
  return value.disagreement.map((entry) => ({
    part: disagreementPartLabel(value.node, entry.path, losslessPaths),
    alternatives: entry.alternatives.map((alternative) => ({
      text: typed ? (JSON.stringify(alternative.value) ?? String(alternative.value)) : shownValue(alternative.value),
      pages: originPages(alternative.segments),
    })),
  }))
}

type ProjectedSide = {
  side: ComparedSide
  /** Raw typed value used for composite breakdowns (undefined when rejected/absent/unreadable). */
  rawValue: unknown
  /** Typed value used for equality comparison (distinguishes rejected and unresolved root disagreement). */
  comparableValue: unknown
  hasComparableValue: boolean
}

function activeRawValue(value: SavedValue | null, basis: ComparisonBasis): unknown {
  if (!value || !isPresentValue(value, basis)) return undefined
  if (basis === 'reviewed') {
    if (value.processing === 'absent') return value.correction?.decision.value
    if (value.correction?.decision.action === 'REJECTED') return undefined
    return reviewedValue(value)
  }
  return value.modelValue
}

function projectSide(
  value: SavedValue | null,
  basis: ComparisonBasis,
  inSideSchema: boolean | null,
): ProjectedSide {
  const modelText = modelDisplayText(value)
  const reviewedText = reviewedDisplayText(value, modelText)
  const activeText = basis === 'model' ? modelText : reviewedText
  const present = isPresentValue(value, basis)
  const decision = sideDecision(value, inSideSchema)
  const primaryLink = value ? evidenceLinkForBasis(value, basis) : null
  const rawValue = activeRawValue(value, basis)

  let comparableValue: unknown = rawValue
  let hasComparableValue = present
  if (value && present) {
    if (basis === 'reviewed' && value.processing === 'saved' && value.correction?.decision.action === 'REJECTED') {
      comparableValue = REJECTED_SENTINEL
    }
  } else {
    hasComparableValue = false
  }

  const linksCount = !value
    ? 0
    : basis === 'model'
      ? value.processing === 'saved'
        ? value.links.length
        : 0
      : value.correction?.decision.action === 'REJECTED'
        ? 0
        : value.correction?.decision.action === 'EDITED'
          ? (value.correction.decision.evidence?.length ?? 0)
          : value.processing === 'saved'
            ? value.links.length
            : 0

  return {
    side: {
      value,
      ...(value?.id ? { valueId: value.id } : {}),
      schemaRevisionId: value?.schemaRevisionId ?? null,
      selectionId: value?.selectionId ?? null,
      fieldName: value?.node.name ?? null,
      processing: value?.processing ?? null,
      modelText,
      reviewedText,
      activeText,
      present,
      decisionLabel: decision.label,
      decisionKind: decision.kind,
      hasDisagreement: Boolean(value?.disagreement?.length),
      disagreementPlaces: buildDisagreementPlaces(value),
      primaryLink,
      hasEvidence: primaryLink !== null,
      linksCount,
    },
    rawValue,
    comparableValue,
    hasComparableValue,
  }
}

const MAX_WORD_DIFF_CHARS = 1200
const MAX_LCS_TOKENS = 200
const MAX_CHAR_REFINE_LEN = 80

function lcsDiff<T>(
  left: readonly T[],
  right: readonly T[],
  toText: (item: T) => string,
  equals: (a: T, b: T) => boolean = (a, b) => a === b,
): Array<{ kind: 'same' | 'removed' | 'added'; text: string; left?: T; right?: T }> {
  const rows = left.length
  const cols = right.length
  const stride = cols + 1
  const dp = new Int32Array((rows + 1) * stride)
  for (let i = rows - 1; i >= 0; i -= 1) {
    const li = left[i]!
    const rowOff = i * stride
    const nextRowOff = (i + 1) * stride
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (equals(li, right[j]!)) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1
      } else {
        const down = dp[nextRowOff + j]!
        const rightVal = dp[rowOff + j + 1]!
        dp[rowOff + j] = down >= rightVal ? down : rightVal
      }
    }
  }

  const raw: Array<{ kind: 'same' | 'removed' | 'added'; text: string; left?: T; right?: T }> = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (equals(left[i]!, right[j]!)) {
      raw.push({ kind: 'same', text: toText(right[j]!), left: left[i]!, right: right[j]! })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      raw.push({ kind: 'removed', text: toText(left[i]!), left: left[i]! })
      i += 1
    } else {
      raw.push({ kind: 'added', text: toText(right[j]!), right: right[j]! })
      j += 1
    }
  }
  while (i < rows) {
    raw.push({ kind: 'removed', text: toText(left[i]!), left: left[i]! })
    i += 1
  }
  while (j < cols) {
    raw.push({ kind: 'added', text: toText(right[j]!), right: right[j]! })
    j += 1
  }
  return raw
}

function mergeSegments(segments: readonly TextDiffSegment[]): TextDiffSegment[] {
  const merged: TextDiffSegment[] = []
  for (const seg of segments) {
    if (!seg.text) continue
    const prev = merged.at(-1)
    if (prev && prev.kind === seg.kind) prev.text += seg.text
    else merged.push({ kind: seg.kind, text: seg.text })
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

function isFilledCompositePart(value: unknown): boolean {
  return (
    value !== null &&
    value !== undefined &&
    value !== '' &&
    !(Array.isArray(value) && value.length === 0)
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type AlignedChildSlot = {
  key: string
  label: string
  baseKey: string | null
  targetKey: string | null
  baseNode: SchemaNode | null
  targetNode: SchemaNode | null
}

type ChildIdMapping = ReadonlyMap<string, string> | 'same-revision' | null

const reverseBeforeToAfterCache = new WeakMap<ReadonlyMap<string, string>, Map<string, string[]>>()
const schemaNodeMapCache = new WeakMap<SchemaDefinitionLike, Map<string, SchemaNode>>()

/** Returns a cached reverse map `afterId -> beforeIds[]` for O(1) reverse mapping lookups. */
function reverseBeforeToAfterMap(map: ReadonlyMap<string, string>): Map<string, string[]> {
  let rev = reverseBeforeToAfterCache.get(map)
  if (!rev) {
    rev = new Map<string, string[]>()
    for (const [beforeId, afterId] of map) {
      let list = rev.get(afterId)
      if (!list) {
        list = []
        rev.set(afterId, list)
      }
      list.push(beforeId)
    }
    reverseBeforeToAfterCache.set(map, rev)
  }
  return rev
}

function schemaNodeByIdMap(schema: SchemaDefinitionLike): Map<string, SchemaNode> {
  let byId = schemaNodeMapCache.get(schema)
  if (!byId) {
    byId = new Map<string, SchemaNode>()
    for (const node of schema.schemaNodes) byId.set(node.id, node)
    schemaNodeMapCache.set(schema, byId)
  }
  return byId
}

/** Aligns children of two composite nodes by stable `id`, authoritative pair mapping, then safe `name` fallback. */
function alignChildSlots(
  baselineChildren: readonly SchemaNode[] | undefined,
  targetChildren: readonly SchemaNode[] | undefined,
  baseObj: Record<string, unknown> | null,
  targetObj: Record<string, unknown> | null,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): AlignedChildSlot[] {
  const bList = baselineChildren ?? []
  const tList = targetChildren ?? []
  const bById = new Map<string, SchemaNode>()
  const bByName = new Map<string, SchemaNode>()
  const bListByName = new Map<string, SchemaNode[]>()
  for (const c of bList) {
    bById.set(c.id, c)
    bByName.set(c.name, c)
    let bucket = bListByName.get(c.name)
    if (!bucket) {
      bucket = []
      bListByName.set(c.name, bucket)
    }
    bucket.push(c)
  }
  const tById = new Map(tList.map((c) => [c.id, c]))

  // R12-1 + R28-1: Reject nested name-fallback pairs that contradict an authoritative producing-revision mapping
  // in either direction or whose IDs coexisted as distinct fields in any participating revision.
  const mappedBaseByTargetId = new Map<string, SchemaNode>()
  let reverseMap: Map<string, string[]> | null = null
  const contradictsChildMapping = (bId: string, tId: string): boolean => {
    if (bId !== tId && coexistAsDistinctFields?.(bId, tId)) return true
    if (!beforeIdToAfterId) return false
    if (beforeIdToAfterId === 'same-revision') return bId !== tId
    const mappedAfter = beforeIdToAfterId.get(bId)
    if (mappedAfter !== undefined && mappedAfter !== tId) return true
    if (!reverseMap) reverseMap = reverseBeforeToAfterMap(beforeIdToAfterId)
    const mappedBefores = reverseMap.get(tId)
    if (mappedBefores && (mappedBefores.length > 1 || mappedBefores[0] !== bId)) return true
    return false
  }
  if (beforeIdToAfterId && beforeIdToAfterId !== 'same-revision') {
    for (const bChild of bList) {
      const mappedTargetId = beforeIdToAfterId.get(bChild.id)
      if (
        mappedTargetId &&
        (bChild.id === mappedTargetId || !coexistAsDistinctFields?.(bChild.id, mappedTargetId)) &&
        tById.has(mappedTargetId) &&
        !mappedBaseByTargetId.has(mappedTargetId)
      ) {
        mappedBaseByTargetId.set(mappedTargetId, bChild)
      }
    }
  }

  // Reserve all stable-ID and authoritative mapped matches before name fallback so a newly added child
  // can never steal a renamed or mapped baseline child.
  const reservedBaseIds = new Set<string>()
  for (const tChild of tList) {
    if (bById.has(tChild.id)) reservedBaseIds.add(tChild.id)
    const mappedBase = mappedBaseByTargetId.get(tChild.id)
    if (mappedBase) reservedBaseIds.add(mappedBase.id)
  }
  const matchedBaseIds = new Set<string>()
  const matchedBaseKeys = new Set<string>()
  const matchedTargetKeys = new Set<string>()
  const slots: AlignedChildSlot[] = []

  for (const tChild of tList) {
    const byId = bById.get(tChild.id)
    const mappedBase = !byId ? mappedBaseByTargetId.get(tChild.id) : undefined
    const byMapped = mappedBase && !matchedBaseIds.has(mappedBase.id) ? mappedBase : undefined
    const nameCandidate = bByName.get(tChild.name)
    const byName =
      !byId &&
      !byMapped &&
      nameCandidate &&
      !reservedBaseIds.has(nameCandidate.id) &&
      !matchedBaseIds.has(nameCandidate.id) &&
      !contradictsChildMapping(nameCandidate.id, tChild.id)
        ? nameCandidate
        : undefined
    const bChild = byId ?? byMapped ?? byName
    if (bChild) {
      matchedBaseIds.add(bChild.id)
      matchedBaseKeys.add(bChild.name)
    }
    matchedTargetKeys.add(tChild.name)
    const label =
      bChild && bChild.name !== tChild.name
        ? `${fieldWords(bChild.name)} → ${fieldWords(tChild.name)}`
        : fieldWords(tChild.name)
    const sameNameBases = !bChild ? bListByName.get(tChild.name) : undefined
    const sharesNameWithUnmatchedBase = Boolean(
      sameNameBases?.some((b) => !reservedBaseIds.has(b.id) && !matchedBaseIds.has(b.id)),
    )
    slots.push({
      key: sharesNameWithUnmatchedBase ? `${tChild.name}:added:${tChild.id}` : tChild.name,
      label,
      baseKey: bChild ? bChild.name : bByName.has(tChild.name) ? null : tChild.name,
      targetKey: tChild.name,
      baseNode: bChild ?? null,
      targetNode: tChild,
    })
  }

  for (const bChild of bList) {
    if (matchedBaseIds.has(bChild.id)) continue
    matchedBaseKeys.add(bChild.name)
    const sharesNameWithTarget = matchedTargetKeys.has(bChild.name)
    slots.push({
      key: sharesNameWithTarget ? `${bChild.name}:removed:${bChild.id}` : bChild.name,
      label: fieldWords(bChild.name),
      baseKey: bChild.name,
      targetKey: sharesNameWithTarget ? null : bChild.name,
      baseNode: bChild,
      targetNode: null,
    })
  }

  const extraKeys = new Set<string>()
  for (const obj of [baseObj, targetObj]) {
    if (!obj) continue
    for (const k of Object.keys(obj)) {
      if (!matchedBaseKeys.has(k) && !matchedTargetKeys.has(k) && !extraKeys.has(k)) {
        extraKeys.add(k)
        slots.push({
          key: k,
          label: fieldWords(k),
          baseKey: k,
          targetKey: k,
          baseNode: null,
          targetNode: null,
        })
      }
    }
  }

  return slots
}

/**
 * R35-3 + R36-4: Recursively precompiles a typed comparator for aligned composite schema nodes
 * (including nested object children and nested arrays of objects) so child schema-slot alignment
 * is computed once per schema node pair instead of once per item pair inside LCS or array scans.
 */
function buildAlignedValueComparator(
  baseNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): (a: unknown, b: unknown) => boolean {
  if (baseNode?.type === 'object' && targetNode?.type === 'object') {
    const compareObjects = buildAlignedObjectItemComparator(
      baseNode.children,
      targetNode.children,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    return (a: unknown, b: unknown): boolean => {
      if (isPlainObject(a) && isPlainObject(b)) return compareObjects(a, b)
      return areTypedValuesEqual(a, b)
    }
  }
  if (
    baseNode?.type === 'array' &&
    targetNode?.type === 'array' &&
    baseNode.children &&
    targetNode.children
  ) {
    const compareItems = buildAlignedObjectItemComparator(
      baseNode.children,
      targetNode.children,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    return (a: unknown, b: unknown): boolean => {
      if (!Array.isArray(a) || !Array.isArray(b)) return areTypedValuesEqual(a, b)
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        const ai = a[i]
        const bi = b[i]
        if (isPlainObject(ai) && isPlainObject(bi)) {
          if (!compareItems(ai, bi)) return false
        } else if (!areTypedValuesEqual(ai, bi)) {
          return false
        }
      }
      return true
    }
  }
  return areTypedValuesEqual
}

function buildAlignedObjectItemComparator(
  baseChildren: readonly SchemaNode[] | undefined,
  targetChildren: readonly SchemaNode[] | undefined,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): (a: Record<string, unknown>, b: Record<string, unknown>) => boolean {
  const schemaSlots = alignChildSlots(
    baseChildren,
    targetChildren,
    null,
    null,
    beforeIdToAfterId,
    coexistAsDistinctFields,
  )
  const slotComparators = schemaSlots.map((slot) =>
    buildAlignedValueComparator(slot.baseNode, slot.targetNode, beforeIdToAfterId, coexistAsDistinctFields),
  )
  const matchedBaseKeys = new Set<string>()
  const matchedTargetKeys = new Set<string>()
  for (const slot of schemaSlots) {
    if (slot.baseKey !== null) matchedBaseKeys.add(slot.baseKey)
    if (slot.targetKey !== null) matchedTargetKeys.add(slot.targetKey)
  }
  return (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
    for (let i = 0; i < schemaSlots.length; i += 1) {
      const slot = schemaSlots[i]!
      const bVal = slot.baseKey !== null ? a[slot.baseKey] : undefined
      const tVal = slot.targetKey !== null ? b[slot.targetKey] : undefined
      if (!slotComparators[i]!(bVal, tVal)) return false
    }
    for (const k in a) {
      if (!Object.prototype.hasOwnProperty.call(a, k) || matchedBaseKeys.has(k) || matchedTargetKeys.has(k)) continue
      if (!areTypedValuesEqual(a[k], b[k])) return false
    }
    for (const k in b) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || matchedBaseKeys.has(k) || matchedTargetKeys.has(k)) continue
      if (Object.prototype.hasOwnProperty.call(a, k)) continue
      if (!areTypedValuesEqual(undefined, b[k])) return false
    }
    return true
  }
}

/** Compares two typed values respecting stable child IDs when composite schemas renamed child keys across revisions. */
function areAlignedTypedValuesEqual(
  baselineNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  baselineRaw: unknown,
  targetRaw: unknown,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): boolean {
  if (
    baselineNode?.type === 'object' &&
    targetNode?.type === 'object' &&
    isPlainObject(baselineRaw) &&
    isPlainObject(targetRaw)
  ) {
    const slots = alignChildSlots(
      baselineNode.children,
      targetNode.children,
      baselineRaw,
      targetRaw,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    for (const slot of slots) {
      const bVal = slot.baseKey !== null ? baselineRaw[slot.baseKey] : undefined
      const tVal = slot.targetKey !== null ? targetRaw[slot.targetKey] : undefined
      if (!areAlignedTypedValuesEqual(slot.baseNode, slot.targetNode, bVal, tVal, beforeIdToAfterId, coexistAsDistinctFields)) return false
    }
    return true
  }
  if (
    baselineNode?.type === 'array' &&
    targetNode?.type === 'array' &&
    baselineNode.children &&
    targetNode.children &&
    Array.isArray(baselineRaw) &&
    Array.isArray(targetRaw)
  ) {
    if (baselineRaw.length !== targetRaw.length) return false
    const compareItems = buildAlignedObjectItemComparator(
      baselineNode.children,
      targetNode.children,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    for (let i = 0; i < baselineRaw.length; i += 1) {
      const a = baselineRaw[i]
      const b = targetRaw[i]
      if (isPlainObject(a) && isPlainObject(b)) {
        if (!compareItems(a, b)) return false
      } else if (!areTypedValuesEqual(a, b)) {
        return false
      }
    }
    return true
  }
  if (Object.is(baselineRaw, targetRaw)) return true
  return areTypedValuesEqual(baselineRaw, targetRaw)
}

const MAX_ENCODE_DEPTH = 64

function encodeGenericTypedValue(value: unknown, depth = 0): string | null {
  if (depth > MAX_ENCODE_DEPTH) return null
  if (value === undefined) return 'u'
  if (value === null) return 'n'
  switch (typeof value) {
    case 'boolean':
      return value ? 'b1' : 'b0'
    case 'number':
      return Number.isNaN(value) ? 'dNaN' : Object.is(value, -0) ? 'd-0' : `d${String(value)}`
    case 'string':
      return `s${JSON.stringify(value)}`
    case 'bigint':
      return `i${String(value)}`
    case 'object': {
      if (Array.isArray(value)) {
        const parts: string[] = []
        for (let i = 0; i < value.length; i += 1) {
          const encoded = encodeGenericTypedValue(value[i], depth + 1)
          if (encoded === null) return null
          parts.push(encoded)
        }
        return `[${parts.join(',')}]`
      }
      if (!isPlainObject(value)) return null
      const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort()
      const parts: string[] = []
      for (const k of keys) {
        const encoded = encodeGenericTypedValue(value[k], depth + 1)
        if (encoded === null) return null
        parts.push(`${JSON.stringify(k)}:${encoded}`)
      }
      return `{${parts.join(',')}}`
    }
    default:
      return null
  }
}

type AlignedValueKeyEncoders = {
  encodeBase: (value: unknown, depth?: number) => string | null
  encodeTarget: (value: unknown, depth?: number) => string | null
}

/**
 * Precompiles canonical aligned key encoders mirroring `buildAlignedValueComparator` exactly
 * (`encodeBase(a) === encodeTarget(b)` iff `compare(a, b)` is true) so composite array LCS
 * encodes each item once in O(n) instead of running deep recursive comparisons inside O(n^2) DP.
 */
function buildAlignedValueKeyEncoders(
  baseNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): AlignedValueKeyEncoders {
  if (baseNode?.type === 'object' && targetNode?.type === 'object') {
    const objEnc = buildAlignedObjectKeyEncoders(
      baseNode.children,
      targetNode.children,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    return {
      encodeBase: (value, depth = 0) =>
        isPlainObject(value) ? objEnc.encodeBase(value, depth) : encodeGenericTypedValue(value, depth),
      encodeTarget: (value, depth = 0) =>
        isPlainObject(value) ? objEnc.encodeTarget(value, depth) : encodeGenericTypedValue(value, depth),
    }
  }
  if (
    baseNode?.type === 'array' &&
    targetNode?.type === 'array' &&
    baseNode.children &&
    targetNode.children
  ) {
    const itemEnc = buildAlignedObjectKeyEncoders(
      baseNode.children,
      targetNode.children,
      beforeIdToAfterId,
      coexistAsDistinctFields,
    )
    const encodeArr = (
      value: unknown,
      encObj: (obj: Record<string, unknown>, depth: number) => string | null,
      depth: number,
    ): string | null => {
      if (depth > MAX_ENCODE_DEPTH) return null
      if (!Array.isArray(value)) return encodeGenericTypedValue(value, depth)
      const parts: string[] = []
      for (let i = 0; i < value.length; i += 1) {
        const el = value[i]
        const encoded = isPlainObject(el) ? encObj(el, depth + 1) : encodeGenericTypedValue(el, depth + 1)
        if (encoded === null) return null
        parts.push(encoded)
      }
      return `[${parts.join(',')}]`
    }
    return {
      encodeBase: (value, depth = 0) => encodeArr(value, itemEnc.encodeBase, depth),
      encodeTarget: (value, depth = 0) => encodeArr(value, itemEnc.encodeTarget, depth),
    }
  }
  return {
    encodeBase: encodeGenericTypedValue,
    encodeTarget: encodeGenericTypedValue,
  }
}

function buildAlignedObjectKeyEncoders(
  baseChildren: readonly SchemaNode[] | undefined,
  targetChildren: readonly SchemaNode[] | undefined,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): {
  encodeBase: (obj: Record<string, unknown>, depth?: number) => string | null
  encodeTarget: (obj: Record<string, unknown>, depth?: number) => string | null
} {
  const schemaSlots = alignChildSlots(
    baseChildren,
    targetChildren,
    null,
    null,
    beforeIdToAfterId,
    coexistAsDistinctFields,
  )
  const slotEncoders = schemaSlots.map((slot) =>
    buildAlignedValueKeyEncoders(slot.baseNode, slot.targetNode, beforeIdToAfterId, coexistAsDistinctFields),
  )
  const matchedKeys = new Set<string>()
  for (const slot of schemaSlots) {
    if (slot.baseKey !== null) matchedKeys.add(slot.baseKey)
    if (slot.targetKey !== null) matchedKeys.add(slot.targetKey)
  }
  const encodeSide = (
    obj: Record<string, unknown>,
    side: 'base' | 'target',
    depth: number,
  ): string | null => {
    if (depth > MAX_ENCODE_DEPTH) return null
    const slotParts: string[] = []
    for (let i = 0; i < schemaSlots.length; i += 1) {
      const slot = schemaSlots[i]!
      const key = side === 'base' ? slot.baseKey : slot.targetKey
      const val = key !== null ? obj[key] : undefined
      const encoded =
        side === 'base'
          ? slotEncoders[i]!.encodeBase(val, depth + 1)
          : slotEncoders[i]!.encodeTarget(val, depth + 1)
      if (encoded === null) return null
      slotParts.push(encoded)
    }
    const extraKeys: string[] = []
    for (const k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k) || matchedKeys.has(k) || obj[k] === undefined) continue
      extraKeys.push(k)
    }
    if (extraKeys.length === 0) return `O[${slotParts.join(',')}]`
    extraKeys.sort()
    const extraParts: string[] = []
    for (const k of extraKeys) {
      const encoded = encodeGenericTypedValue(obj[k], depth + 1)
      if (encoded === null) return null
      extraParts.push(`${JSON.stringify(k)}:${encoded}`)
    }
    return `O[${slotParts.join(',')}|{${extraParts.join(',')}}]`
  }
  return {
    encodeBase: (obj, depth = 0) => encodeSide(obj, 'base', depth),
    encodeTarget: (obj, depth = 0) => encodeSide(obj, 'target', depth),
  }
}

function areTypedAlternativeSetsEqual(
  baseNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  left: readonly unknown[],
  right: readonly unknown[],
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): boolean {
  const dedupe = (items: readonly unknown[], node: SchemaNode | null | undefined): unknown[] => {
    if (items.length <= 1) return [...items]
    const sameComp = buildAlignedValueComparator(node, node, 'same-revision', coexistAsDistinctFields)
    const out: unknown[] = []
    for (const item of items) {
      if (!out.some((existing) => sameComp(existing, item))) {
        out.push(item)
      }
    }
    return out
  }
  const uniqueLeft = dedupe(left, baseNode)
  const uniqueRight = dedupe(right, targetNode)
  if (uniqueLeft.length !== uniqueRight.length) return false
  const crossComp = buildAlignedValueComparator(baseNode, targetNode, beforeIdToAfterId, coexistAsDistinctFields)
  return uniqueLeft.every((l) => uniqueRight.some((r) => crossComp(l, r)))
}

function unresolvedDisagreementsForBasis(
  value: SavedValue | null,
  basis: ComparisonBasis,
): Array<{ path: readonly string[]; alternatives: readonly unknown[] }> {
  if (!value || value.processing !== 'saved' || !value.disagreement?.length) return []
  if (basis === 'model') {
    return value.disagreement.map((entry) => ({
      path: entry.path,
      alternatives: entry.alternatives.map((a) => a.value),
    }))
  }
  const decision = value.correction?.decision
  if (decision?.action === 'REJECTED' || decision?.action === 'EDITED') return []
  const chosenPaths = new Set(
    (decision?.choices ?? []).map((choice: { readonly path: readonly string[] }) => JSON.stringify(choice.path)),
  )
  const editedPaths = new Set(
    (value.editedCells ?? []).map((edit) => JSON.stringify(edit.path)),
  )
  const unresolved: Array<{ path: readonly string[]; alternatives: readonly unknown[] }> = []
  for (const entry of value.disagreement) {
    if (chosenPaths.has(JSON.stringify(entry.path))) continue
    const names = schemaPathNames(value.node, entry.path)
    if (names && editedPaths.has(JSON.stringify([...value.path, ...names]))) continue
    unresolved.push({
      path: entry.path,
      alternatives: entry.alternatives.map((a) => a.value),
    })
  }
  return unresolved
}

function alignDisagreementPath(
  side: 'baseline' | 'target',
  path: readonly string[],
  baselineNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): { canonicalKey: string; baseLeaf: SchemaNode | null; targetLeaf: SchemaNode | null } {
  const keyParts: string[] = []
  let bCur: SchemaNode | null = baselineNode ?? null
  let tCur: SchemaNode | null = targetNode ?? null
  for (const segment of path) {
    const bChildren = bCur?.children
    const tChildren = tCur?.children
    if (!bChildren && !tChildren) {
      keyParts.push(segment)
      bCur = null
      tCur = null
      continue
    }
    const slots = alignChildSlots(bChildren, tChildren, null, null, beforeIdToAfterId, coexistAsDistinctFields)
    // R24-9: Resolve disagreement paths by child ID first (per schema contract); only fall back
    // to child property name if no child ID matches, so a child ID matching a sibling's name never collides.
    const matched =
      slots.find((slot) =>
        side === 'baseline'
          ? slot.baseNode?.id === segment
          : slot.targetNode?.id === segment,
      ) ??
      slots.find((slot) =>
        side === 'baseline'
          ? slot.baseKey === segment
          : slot.targetKey === segment,
      )
    if (matched) {
      keyParts.push(matched.targetNode?.id ?? matched.baseNode?.id ?? matched.key)
      bCur = matched.baseNode
      tCur = matched.targetNode
    } else {
      keyParts.push(`${side}:${segment}`)
      bCur = null
      tCur = null
    }
  }
  return { canonicalKey: JSON.stringify(keyParts), baseLeaf: bCur, targetLeaf: tCur }
}

/** Compares unresolved Value Disagreements as unordered typed sets at every aligned path on both bases. */
function areUnresolvedDisagreementsEqual(
  baselineValue: SavedValue | null,
  targetValue: SavedValue | null,
  baselineNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  basis: ComparisonBasis,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
): boolean {
  const baseEntries = unresolvedDisagreementsForBasis(baselineValue, basis)
  const targetEntries = unresolvedDisagreementsForBasis(targetValue, basis)
  if (baseEntries.length === 0 && targetEntries.length === 0) return true
  if (baseEntries.length !== targetEntries.length) return false

  const baseMap = new Map<string, { alternatives: readonly unknown[]; baseLeaf: SchemaNode | null; targetLeaf: SchemaNode | null }>()
  for (const entry of baseEntries) {
    const aligned = alignDisagreementPath('baseline', entry.path, baselineNode, targetNode, beforeIdToAfterId, coexistAsDistinctFields)
    baseMap.set(aligned.canonicalKey, {
      alternatives: entry.alternatives,
      baseLeaf: aligned.baseLeaf,
      targetLeaf: aligned.targetLeaf,
    })
  }
  const targetMap = new Map<string, readonly unknown[]>()
  for (const entry of targetEntries) {
    const aligned = alignDisagreementPath('target', entry.path, baselineNode, targetNode, beforeIdToAfterId, coexistAsDistinctFields)
    targetMap.set(aligned.canonicalKey, entry.alternatives)
  }
  if (baseMap.size !== targetMap.size) return false
  for (const [key, baseEntry] of baseMap) {
    const targetAlts = targetMap.get(key)
    if (!targetAlts) return false
    if (
      !areTypedAlternativeSetsEqual(
        baseEntry.baseLeaf,
        baseEntry.targetLeaf,
        baseEntry.alternatives,
        targetAlts,
        beforeIdToAfterId,
        coexistAsDistinctFields,
      )
    ) {
      return false
    }
  }
  return true
}

function formatStructuredValue(node: SchemaNode | null | undefined, raw: unknown): string {
  if (raw === undefined) return 'undefined'
  if (isPlainObject(raw)) {
    const children = node?.children ?? []
    const childNodeByName = new Map<string, SchemaNode>()
    const childOrder: string[] = []
    for (const c of children) {
      childOrder.push(c.name)
      if (!childNodeByName.has(c.name)) childNodeByName.set(c.name, c)
    }
    const keys = [
      ...childOrder.filter((k) => Object.prototype.hasOwnProperty.call(raw, k)),
      ...Object.keys(raw)
        .filter((k) => !childNodeByName.has(k))
        .sort(),
    ]
    const parts: string[] = []
    for (const k of keys) {
      const v = raw[k]
      if (!isFilledCompositePart(v)) continue
      const childNode = childNodeByName.get(k)
      parts.push(
        `${k}: ${isPlainObject(v) || Array.isArray(v) ? formatStructuredValue(childNode, v) : shownValue(v)}`,
      )
    }
    if (parts.length > 0) return parts.join('; ')
    return JSON.stringify(raw) ?? String(raw)
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return '[]'
    if (raw.every(isPlainObject)) {
      const childObjNode: SchemaNode | undefined = node?.children
        ? { ...node, type: 'object' }
        : undefined
      return raw.map((item) => formatStructuredValue(childObjNode, item)).join(' | ')
    }
    return JSON.stringify(raw) ?? String(raw)
  }
  return JSON.stringify(raw) ?? String(raw)
}

/**
 * R30-6: Formats path-qualified unresolved Value Disagreement alternatives for a given comparison
 * basis (excluding choices/edits resolved under `reviewed`), so changed-disagreement rows remain
 * verifiable even in single-table CSV exports.
 */
function formatUnresolvedDisagreementsSummary(
  value: SavedValue | null,
  basis: ComparisonBasis,
  typed = false,
  losslessPaths = false,
): string | null {
  if (!value) return null
  const entries = unresolvedDisagreementsForBasis(value, basis)
  if (entries.length === 0) return null
  return entries
    .map((entry) => {
      const label = disagreementPartLabel(value.node, entry.path, losslessPaths)
      const alts = typed
        ? `[${entry.alternatives.map((alt) => JSON.stringify(alt) ?? String(alt)).join(', ')}]`
        : entry.alternatives.map((alt) => shownValue(alt)).join(' or ')
      return label ? `${label}: ${alts}` : alts
    })
    .join('; ')
}

/**
 * R29-7: When typed equality detects a real value difference whose flattened human-readable summaries
 * coincide (e.g. `[{"author":"Ada","editor":null}]` vs `[{"author":null,"editor":"Ada"}]`, or
 * `1901` vs `"1901"`), upgrade both sides to a property-labeled or JSON representation so the UI,
 * CSV, and XLSX exports preserve the actual distinction.
 */
function disambiguateChangedTextPair(
  baseNode: SchemaNode | null | undefined,
  targetNode: SchemaNode | null | undefined,
  baseRaw: unknown,
  targetRaw: unknown,
  baseText: string,
  targetText: string,
): [string, string] {
  if (baseText !== targetText) return [baseText, targetText]
  const structuredBase = formatStructuredValue(baseNode, baseRaw)
  const structuredTarget = formatStructuredValue(targetNode, targetRaw)
  if (structuredBase !== structuredTarget) return [structuredBase, structuredTarget]
  const jsonBase = JSON.stringify(baseRaw) ?? baseText
  const jsonTarget = JSON.stringify(targetRaw) ?? targetText
  if (jsonBase !== jsonTarget) return [jsonBase, jsonTarget]
  return [baseText, targetText]
}

function formatCompositeItem(node: SchemaNode | undefined, item: unknown): string {
  if (isPlainObject(item)) {
    return reviewedValueSummary(node ?? null, [item])
  }
  return shownValue(item)
}

function computeCompositeEntries(
  baselineNode: SchemaNode | undefined,
  targetNode: SchemaNode | undefined,
  baselineRaw: unknown,
  targetRaw: unknown,
  beforeIdToAfterId?: ChildIdMapping,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
  knownEqual = false,
): ComparedCompositeEntry[] | null {
  const bType = baselineNode?.type
  const tType = targetNode?.type
  if (!isCompositeNode(baselineNode) && !isCompositeNode(targetNode)) return null
  // When a field changed between incompatible shapes (e.g., string -> object or object -> array),
  // keep top-level comparison intact rather than forcing one side through the wrong structure.
  if (bType && tType && bType !== tType) return null

  const compositeType = tType ?? bType
  if (compositeType === 'object') {
    const baseObj = isPlainObject(baselineRaw) ? baselineRaw : null
    const targetObj = isPlainObject(targetRaw) ? targetRaw : null
    if (!baseObj && !targetObj) return null

    const slots = alignChildSlots(baselineNode?.children, targetNode?.children, baseObj, targetObj, beforeIdToAfterId, coexistAsDistinctFields)
    const entries: ComparedCompositeEntry[] = []
    for (const slot of slots) {
      const bVal = baseObj && slot.baseKey !== null ? baseObj[slot.baseKey] : undefined
      const tVal = targetObj && slot.targetKey !== null ? targetObj[slot.targetKey] : undefined
      const bFilled = isFilledCompositePart(bVal)
      const tFilled = isFilledCompositePart(tVal)
      let bText = bFilled ? reviewedValueSummary(slot.baseNode ?? slot.targetNode, bVal) : null
      let tText = tFilled ? reviewedValueSummary(slot.targetNode ?? slot.baseNode, tVal) : null
      if (bText === null && tText === null) continue
      const equal =
        bFilled && tFilled && areAlignedTypedValuesEqual(slot.baseNode, slot.targetNode, bVal, tVal, beforeIdToAfterId, coexistAsDistinctFields)
      const status: ComparedCompositeEntry['status'] =
        bText === null
          ? 'added'
          : tText === null
            ? 'removed'
            : !equal
              ? 'changed'
              : 'unchanged'
      if (status === 'changed' && bText !== null && tText !== null) {
        ;[bText, tText] = disambiguateChangedTextPair(slot.baseNode, slot.targetNode, bVal, tVal, bText, tText)
      }
      entries.push({
        key: `obj:${slot.key}`,
        label: slot.label,
        status,
        baselineText: bText,
        targetText: tText,
        inlineSegments:
          status === 'changed' && bText !== null && tText !== null
            ? computeTextDiffSegments(bText, tText)
            : null,
      })
    }
    return entries.length > 0 ? entries : null
  }

  const baseRawItems = Array.isArray(baselineRaw) ? baselineRaw : []
  const targetRawItems = Array.isArray(targetRaw) ? targetRaw : []
  if (baseRawItems.length === 0 && targetRawItems.length === 0) return null

  const bItemNode = baselineNode?.type === 'array' ? baselineNode : targetNode
  const tItemNode = targetNode?.type === 'array' ? targetNode : baselineNode
  const compareObjectItems =
    bItemNode?.children && tItemNode?.children
      ? buildAlignedObjectItemComparator(
          bItemNode.children,
          tItemNode.children,
          beforeIdToAfterId,
          coexistAsDistinctFields,
        )
      : null
  const itemEq = (a: unknown, b: unknown): boolean => {
    if (compareObjectItems && isPlainObject(a) && isPlainObject(b)) {
      return compareObjectItems(a, b)
    }
    return areTypedValuesEqual(a, b)
  }

  type TaggedItem = { side: 'baseline' | 'target'; raw: unknown; text: string }
  const baseItems: TaggedItem[] = baseRawItems.map((raw) => ({
    side: 'baseline',
    raw,
    text: formatCompositeItem(bItemNode, raw),
  }))
  const targetItems: TaggedItem[] = targetRawItems.map((raw) => ({
    side: 'target',
    raw,
    text: formatCompositeItem(tItemNode, raw),
  }))

  const entries: ComparedCompositeEntry[] = []
  // R35-3: Short-circuit arrays already proven equal by the parent typed comparison, emitting
  // unchanged entries directly in O(n) without constructing an O(n^2) LCS matrix.
  if (knownEqual && baseItems.length === targetItems.length) {
    for (let i = 0; i < baseItems.length; i += 1) {
      const entryNum = i + 1
      entries.push({
        key: `arr:${entryNum}`,
        label: `#${entryNum}`,
        status: 'unchanged',
        baselineText: baseItems[i]!.text,
        targetText: targetItems[i]!.text,
        inlineSegments: null,
      })
    }
    return entries.length > 0 ? entries : null
  }
  if (baseItems.length <= MAX_LCS_TOKENS && targetItems.length <= MAX_LCS_TOKENS) {
    // Trim common matching prefix and suffix in O(n) before running LCS on the differing middle slice.
    let prefixLen = 0
    const minLen = Math.min(baseItems.length, targetItems.length)
    while (prefixLen < minLen && itemEq(baseItems[prefixLen]!.raw, targetItems[prefixLen]!.raw)) {
      prefixLen += 1
    }
    let suffixLen = 0
    while (
      suffixLen < minLen - prefixLen &&
      itemEq(
        baseItems[baseItems.length - 1 - suffixLen]!.raw,
        targetItems[targetItems.length - 1 - suffixLen]!.raw,
      )
    ) {
      suffixLen += 1
    }
    for (let i = 0; i < prefixLen; i += 1) {
      const entryNum = entries.length + 1
      entries.push({
        key: `arr:${entryNum}`,
        label: `#${entryNum}`,
        status: 'unchanged',
        baselineText: baseItems[i]!.text,
        targetText: targetItems[i]!.text,
        inlineSegments: null,
      })
    }
    const baseMid = baseItems.slice(prefixLen, baseItems.length - suffixLen)
    const targetMid = targetItems.slice(prefixLen, targetItems.length - suffixLen)
    let ops: Array<{ kind: 'same' | 'removed' | 'added'; text: string; left?: TaggedItem; right?: TaggedItem }> = []
    if (baseMid.length > 0 || targetMid.length > 0) {
      // Precompute canonical aligned keys once per item in O(n) so LCS compares strings in O(1)
      // instead of executing deep object comparisons inside the O(n^2) DP matrix.
      const itemEnc =
        bItemNode?.children && tItemNode?.children
          ? buildAlignedObjectKeyEncoders(
              bItemNode.children,
              tItemNode.children,
              beforeIdToAfterId,
              coexistAsDistinctFields,
            )
          : null
      const baseKeys: Array<string | null> = baseMid.map((item) =>
        itemEnc && isPlainObject(item.raw)
          ? itemEnc.encodeBase(item.raw)
          : encodeGenericTypedValue(item.raw),
      )
      const targetKeys: Array<string | null> = targetMid.map((item) =>
        itemEnc && isPlainObject(item.raw)
          ? itemEnc.encodeTarget(item.raw)
          : encodeGenericTypedValue(item.raw),
      )
      const allEncoded = baseKeys.every((k) => k !== null) && targetKeys.every((k) => k !== null)
      if (allEncoded) {
        type KeyedItem = { item: TaggedItem; key: string }
        const keyedBase: KeyedItem[] = baseMid.map((item, idx) => ({ item, key: baseKeys[idx]! }))
        const keyedTarget: KeyedItem[] = targetMid.map((item, idx) => ({ item, key: targetKeys[idx]! }))
        ops = lcsDiff<KeyedItem>(keyedBase, keyedTarget, (k) => k.item.text, (a, b) => a.key === b.key).map(
          (op) => ({
            kind: op.kind,
            text: op.text,
            ...(op.left ? { left: op.left.item } : {}),
            ...(op.right ? { right: op.right.item } : {}),
          }),
        )
      } else {
        ops = lcsDiff<TaggedItem>(baseMid, targetMid, (item) => item.text, (a, b) => itemEq(a.raw, b.raw))
      }
    }
    let idx = 0
    while (idx < ops.length) {
      const current = ops[idx]!
      if (current.kind === 'same') {
        const entryNum = entries.length + 1
        entries.push({
          key: `arr:${entryNum}`,
          label: `#${entryNum}`,
          status: 'unchanged',
          baselineText: current.left?.text ?? current.text,
          targetText: current.right?.text ?? current.text,
          inlineSegments: null,
        })
        idx += 1
        continue
      }
      if (current.kind === 'removed') {
        const removedRun: TaggedItem[] = []
        while (idx < ops.length && ops[idx]!.kind === 'removed') {
          removedRun.push(ops[idx]!.left ?? { side: 'baseline', raw: ops[idx]!.text, text: ops[idx]!.text })
          idx += 1
        }
        const addedRun: TaggedItem[] = []
        while (idx < ops.length && ops[idx]!.kind === 'added') {
          addedRun.push(ops[idx]!.right ?? { side: 'target', raw: ops[idx]!.text, text: ops[idx]!.text })
          idx += 1
        }
        const paired = Math.min(removedRun.length, addedRun.length)
        for (let k = 0; k < paired; k += 1) {
          const entryNum = entries.length + 1
          const bItem = removedRun[k]!
          const tItem = addedRun[k]!
          const [bText, tText] = disambiguateChangedTextPair(
            bItemNode?.children ? { ...bItemNode, type: 'object' } : bItemNode,
            tItemNode?.children ? { ...tItemNode, type: 'object' } : tItemNode,
            bItem.raw,
            tItem.raw,
            bItem.text,
            tItem.text,
          )
          entries.push({
            key: `arr:${entryNum}`,
            label: `#${entryNum}`,
            status: 'changed',
            baselineText: bText,
            targetText: tText,
            inlineSegments: computeTextDiffSegments(bText, tText),
          })
        }
        for (let k = paired; k < removedRun.length; k += 1) {
          const entryNum = entries.length + 1
          entries.push({
            key: `arr:${entryNum}`,
            label: `#${entryNum}`,
            status: 'removed',
            baselineText: removedRun[k]!.text,
            targetText: null,
            inlineSegments: null,
          })
        }
        for (let k = paired; k < addedRun.length; k += 1) {
          const entryNum = entries.length + 1
          entries.push({
            key: `arr:${entryNum}`,
            label: `#${entryNum}`,
            status: 'added',
            baselineText: null,
            targetText: addedRun[k]!.text,
            inlineSegments: null,
          })
        }
        continue
      }
      const entryNum = entries.length + 1
      entries.push({
        key: `arr:${entryNum}`,
        label: `#${entryNum}`,
        status: 'added',
        baselineText: null,
        targetText: current.text,
        inlineSegments: null,
      })
      idx += 1
    }
    for (let i = 0; i < suffixLen; i += 1) {
      const entryNum = entries.length + 1
      entries.push({
        key: `arr:${entryNum}`,
        label: `#${entryNum}`,
        status: 'unchanged',
        baselineText: baseItems[baseItems.length - suffixLen + i]!.text,
        targetText: targetItems[targetItems.length - suffixLen + i]!.text,
        inlineSegments: null,
      })
    }
    return entries.length > 0 ? entries : null
  }

  const maxLen = Math.max(baseItems.length, targetItems.length)
  for (let i = 0; i < maxLen; i += 1) {
    const bItem = baseItems[i]
    const tItem = targetItems[i]
    let bText = bItem?.text ?? null
    let tText = tItem?.text ?? null
    const equal = bItem !== undefined && tItem !== undefined && itemEq(bItem.raw, tItem.raw)
    const status: ComparedCompositeEntry['status'] =
      bText === null
        ? 'added'
        : tText === null
          ? 'removed'
          : !equal
            ? 'changed'
            : 'unchanged'
    if (status === 'changed' && bText !== null && tText !== null && bItem && tItem) {
      ;[bText, tText] = disambiguateChangedTextPair(
        bItemNode?.children ? { ...bItemNode, type: 'object' } : bItemNode,
        tItemNode?.children ? { ...tItemNode, type: 'object' } : tItemNode,
        bItem.raw,
        tItem.raw,
        bText,
        tText,
      )
    }
    entries.push({
      key: `arr:${i + 1}`,
      label: `#${i + 1}`,
      status,
      baselineText: bText,
      targetText: tText,
      inlineSegments:
        status === 'changed' && bText !== null && tText !== null
          ? computeTextDiffSegments(bText, tText)
          : null,
    })
  }
  return entries.length > 0 ? entries : null
}

function listLength(value: SavedValue | null, basis: ComparisonBasis): number | null {
  const raw = activeRawValue(value, basis)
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

type ResolvedDefinition = {
  def: SchemaDefinitionLike
  cacheKey: string
  revisionId: string | null
}

type RevisionResolver = {
  getDefinition: (schemaRevisionId: string | null | undefined, selectionId?: string | null) => ResolvedDefinition | null
  getPairDiff: (
    baseline: ResolvedDefinition,
    target: ResolvedDefinition,
    recordInPairs?: boolean,
  ) => SchemaRevisionDiff
  recordUnresolved: (schemaRevisionId: string | null | undefined) => void
  mapFieldBetween?: (fromRevId: string, toRevId: string) => ReadonlyMap<string, string> | null
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean
  baselineContext: ResolvedDefinition | null
  targetContext: ResolvedDefinition | null
  baselineContextId: string | null
  targetContextId: string | null
  baselineContextDiff: SchemaRevisionDiff | null
}

function schemaContainsField(schema: SchemaDefinitionLike | null, fieldId: string | null | undefined): boolean | null {
  if (!schema) return null
  if (!fieldId) return false
  return schemaNodeByIdMap(schema).has(fieldId)
}

function resolveProducerComparison(options: {
  fieldId: string
  baselineFieldId: string | null
  targetFieldId: string | null
  baselineValue: SavedValue | null
  targetValue: SavedValue | null
  alignedByFallback: boolean
  resolver: RevisionResolver
}): {
  producerComparison: ProducerComparison
  primarySchemaChange: SchemaRevisionFieldChange | null
  fieldChanges: readonly SchemaRevisionFieldChange[]
} {
  const { fieldId, baselineFieldId, targetFieldId, baselineValue, targetValue, alignedByFallback, resolver } = options
  const baseProducing = isProducingValue(baselineValue)
  const targetProducing = isProducingValue(targetValue)

  if (baseProducing && targetProducing && baselineValue && targetValue) {
    const baseDef = resolver.getDefinition(baselineValue.schemaRevisionId, baselineValue.selectionId)
    const targetDef = resolver.getDefinition(targetValue.schemaRevisionId, targetValue.selectionId)
    if (!baseDef) resolver.recordUnresolved(baselineValue.schemaRevisionId)
    if (!targetDef) resolver.recordUnresolved(targetValue.schemaRevisionId)

    // Heuristic name-only fallback never certifies `same-definition` unless a resolved schema diff proves alignment.
    if (alignedByFallback) {
      let fallbackPairDiff: SchemaRevisionDiff | null = null
      if (baseDef && targetDef) {
        const pairDiff = resolver.getPairDiff(baseDef, targetDef)
        fallbackPairDiff = pairDiff
        const mapped = pairDiff.beforeIdToAfterId.get(baselineValue.fieldId)
        // R27-2: Never certify an inferred different-ID mapping when both IDs coexisted in another participating revision.
        const coexisted =
          baselineValue.fieldId !== targetValue.fieldId &&
          Boolean(resolver.coexistAsDistinctFields?.(baselineValue.fieldId, targetValue.fieldId))
        if (mapped === targetValue.fieldId && !coexisted) {
          const fieldChanges =
            pairDiff.subtreeChangesById.get(targetValue.fieldId) ??
            pairDiff.subtreeChangesById.get(baselineValue.fieldId) ??
            []
          const fieldRelation: SchemaRelation = fieldChanges.some(hasSemanticFieldChange)
            ? 'different-definition'
            : 'same-definition'
          const templateRelation: SchemaRelation = pairDiff.sameSemanticDefinition
            ? 'same-definition'
            : 'different-definition'
          const primarySchemaChange =
            pairDiff.changesById.get(targetValue.fieldId) ??
            pairDiff.changesById.get(baselineValue.fieldId) ??
            null
          return {
            producerComparison: {
              kind: 'paired',
              templateRelation,
              fieldRelation,
              recordContextChanged: Boolean(pairDiff.scopeChange || pairDiff.recordDescriptionChange),
              fieldChanges,
              unresolvedMetadata: false,
              alignedByFallback: false,
            },
            primarySchemaChange,
            fieldChanges,
          }
        }
      }
      const nodeChanges = compareSchemaNodesSemantically(
        baselineValue.node,
        targetValue.node,
        fallbackPairDiff,
        resolver.coexistAsDistinctFields,
        baselineValue.schemaRevisionId && targetValue.schemaRevisionId
          ? resolver.mapFieldBetween?.(baselineValue.schemaRevisionId, targetValue.schemaRevisionId)
          : null,
      )
      const hasNodeDiff = nodeChanges.some(hasSemanticFieldChange)
      return {
        producerComparison: {
          kind: 'paired',
          templateRelation: 'unknown',
          fieldRelation: hasNodeDiff ? 'different-definition' : 'unknown',
          recordContextChanged: false,
          fieldChanges: nodeChanges,
          unresolvedMetadata: !baseDef || !targetDef,
          alignedByFallback: true,
        },
        primarySchemaChange: nodeChanges.find((c) => c.parentId === null) ?? null,
        fieldChanges: nodeChanges,
      }
    }

    if (baseDef && targetDef) {
      const sameRevId =
        Boolean(baselineValue.schemaRevisionId) &&
        baselineValue.schemaRevisionId === targetValue.schemaRevisionId
      if (sameRevId && baselineValue.fieldId === targetValue.fieldId) {
        const nodeChanges = compareSchemaNodesSemantically(baselineValue.node, targetValue.node, undefined, resolver.coexistAsDistinctFields)
        const hasNodeDiff = nodeChanges.some(hasSemanticFieldChange)
        return {
          producerComparison: {
            kind: 'paired',
            templateRelation: hasNodeDiff ? 'different-definition' : 'same-definition',
            fieldRelation: hasNodeDiff ? 'different-definition' : 'same-definition',
            recordContextChanged: false,
            fieldChanges: nodeChanges,
            unresolvedMetadata: false,
            alignedByFallback: false,
          },
          primarySchemaChange: nodeChanges.find((c) => c.parentId === null) ?? null,
          fieldChanges: nodeChanges,
        }
      }
      const pairDiff = resolver.getPairDiff(baseDef, targetDef)
      const mappedTargetId = pairDiff.beforeIdToAfterId.get(baselineValue.fieldId)
      const coexisted =
        baselineValue.fieldId !== targetValue.fieldId &&
        Boolean(resolver.coexistAsDistinctFields?.(baselineValue.fieldId, targetValue.fieldId))
      // R3-1 + R27-2: Require the actual producing pair diff to map baselineValue.fieldId -> targetValue.fieldId
      // AND ensure the two IDs never coexisted as distinct fields in any participating revision.
      const nestedMap =
        baselineValue.schemaRevisionId && targetValue.schemaRevisionId
          ? resolver.mapFieldBetween?.(baselineValue.schemaRevisionId, targetValue.schemaRevisionId) ?? null
          : null
      if (mappedTargetId !== targetValue.fieldId || coexisted) {
        const nodeChanges = compareSchemaNodesSemantically(
          baselineValue.node,
          targetValue.node,
          pairDiff,
          resolver.coexistAsDistinctFields,
          nestedMap,
        )
        const hasNodeDiff = nodeChanges.some(hasSemanticFieldChange)
        return {
          producerComparison: {
            kind: 'paired',
            templateRelation: 'unknown',
            fieldRelation: hasNodeDiff ? 'different-definition' : 'unknown',
            recordContextChanged: false,
            fieldChanges: nodeChanges,
            unresolvedMetadata: false,
            alignedByFallback: true,
          },
          primarySchemaChange: nodeChanges.find((c) => c.parentId === null) ?? null,
          fieldChanges: nodeChanges,
        }
      }
      const canonicalId = mappedTargetId
      // R29-5: When transitive alignment links a renamed/regenerated descendant beneath this aligned
      // parent (e.g. `book { A:headline } -> book { A:title } -> book { B:title }`), classify the
      // subtree changes using the verified transitive descendant map so renamed children report
      // `modified` instead of spurious `removed` + `added` pairs.
      const hasTransitiveDescendant = (node: SchemaNode): boolean => {
        if (!nestedMap || !node.children) return false
        for (const child of node.children) {
          const mapped = nestedMap.get(child.id)
          if (mapped && pairDiff.beforeIdToAfterId.get(child.id) !== mapped) return true
          if (hasTransitiveDescendant(child)) return true
        }
        return false
      }
      const fieldChanges = hasTransitiveDescendant(baselineValue.node)
        ? compareSchemaNodesSemantically(
            baselineValue.node,
            targetValue.node,
            pairDiff,
            resolver.coexistAsDistinctFields,
            nestedMap,
          )
        : pairDiff.subtreeChangesById.get(canonicalId) ??
          (baselineValue.fieldId !== canonicalId ? pairDiff.subtreeChangesById.get(baselineValue.fieldId) : undefined) ??
          []
      const fieldRelation: SchemaRelation = fieldChanges.some(hasSemanticFieldChange)
        ? 'different-definition'
        : 'same-definition'
      const templateRelation: SchemaRelation = pairDiff.sameSemanticDefinition
        ? 'same-definition'
        : 'different-definition'
      // R9-4: Reserve `primarySchemaChange` for direct changes on this field itself; descendant changes
      // stay in `fieldChanges` so nested renames (e.g. `entries.year -> entries.yr`) are never attributed to the parent.
      const primarySchemaChange =
        pairDiff.changesById.get(canonicalId) ??
        pairDiff.changesById.get(baselineValue.fieldId) ??
        null
      return {
        producerComparison: {
          kind: 'paired',
          templateRelation,
          fieldRelation,
          recordContextChanged: Boolean(pairDiff.scopeChange || pairDiff.recordDescriptionChange),
          fieldChanges,
          unresolvedMetadata: false,
          alignedByFallback: false,
        },
        primarySchemaChange,
        fieldChanges,
      }
    }

    // One or both producing revisions could not be resolved from store or selection.schemaTree.
    const nodeChanges = compareSchemaNodesSemantically(baselineValue.node, targetValue.node, undefined, resolver.coexistAsDistinctFields)
    const hasNodeDiff = nodeChanges.some(hasSemanticFieldChange)
    const sameImmutableRev =
      Boolean(baselineValue.schemaRevisionId) &&
      baselineValue.schemaRevisionId === targetValue.schemaRevisionId &&
      baselineValue.fieldId === targetValue.fieldId

    if (sameImmutableRev && !hasNodeDiff) {
      return {
        producerComparison: {
          kind: 'paired',
          templateRelation: 'same-definition',
          fieldRelation: 'same-definition',
          recordContextChanged: false,
          fieldChanges: [],
          unresolvedMetadata: true,
          alignedByFallback: false,
        },
        primarySchemaChange: null,
        fieldChanges: [],
      }
    }

    if (hasNodeDiff) {
      return {
        producerComparison: {
          kind: 'paired',
          templateRelation: 'different-definition',
          fieldRelation: 'different-definition',
          recordContextChanged: false,
          fieldChanges: nodeChanges,
          unresolvedMetadata: true,
          alignedByFallback: false,
        },
        primarySchemaChange: nodeChanges.find((c) => c.parentId === null) ?? null,
        fieldChanges: nodeChanges,
      }
    }

    return {
      producerComparison: {
        kind: 'paired',
        templateRelation: 'unknown',
        fieldRelation: 'unknown',
        recordContextChanged: false,
        fieldChanges: nodeChanges,
        unresolvedMetadata: true,
        alignedByFallback: false,
      },
      primarySchemaChange: nodeChanges.find((c) => c.parentId === null) ?? null,
      fieldChanges: nodeChanges,
    }
  }

  if (baseProducing !== targetProducing) {
    const presentSide: 'baseline' | 'target' = targetProducing ? 'target' : 'baseline'
    const presentValue = targetProducing ? targetValue! : baselineValue!
    const missingContext = presentSide === 'target' ? resolver.baselineContext : resolver.targetContext
    const missingContextId = presentSide === 'target' ? resolver.baselineContextId : resolver.targetContextId
    const missingContextSchema = missingContext?.def ?? null
    const presentDef = resolver.getDefinition(presentValue.schemaRevisionId, presentValue.selectionId)
    if (!presentDef) resolver.recordUnresolved(presentValue.schemaRevisionId)
    // R2-16: Record missing empty-side context revision ID when required for unilateral verification.
    if (!missingContext && missingContextId) resolver.recordUnresolved(missingContextId)

    const shouldRecordUnilateralPair = Boolean(
      presentDef &&
        missingContext &&
        presentDef.revisionId &&
        missingContext.revisionId &&
        presentDef.revisionId !== missingContext.revisionId,
    )
    const contextDiff =
      presentDef && missingContext
        ? presentSide === 'target'
          ? resolver.getPairDiff(missingContext, presentDef, shouldRecordUnilateralPair)
          : resolver.getPairDiff(presentDef, missingContext, shouldRecordUnilateralPair)
        : null

    const lookupId = presentValue.fieldId
    // R7-2: Resolve the canonical target ID through `beforeIdToAfterId` when the present value is on the baseline
    // side so regenerated field UUIDs (e.g. record-level `a:title` -> document-level `d:title`) still find their
    // direct and subtree modifications recorded under `d`.
    const canonicalId =
      presentSide === 'baseline'
        ? (contextDiff?.beforeIdToAfterId.get(lookupId) ?? lookupId)
        : lookupId
    // R17-2 + R24-3: When a verified producer-to-context diff exists, check its authoritative direct
    // ID mapping first; if absent, check the validated transitive field-mapping graph so fields that
    // survive through an intermediate rename+regeneration bridge are not misclassified as template
    // removals/additions (while retaining conservative definition verification).
    const matchedDirect = contextDiff
      ? presentSide === 'target'
        ? (reverseBeforeToAfterMap(contextDiff.beforeIdToAfterId).get(lookupId) ?? []).some(
            (bId) => bId === lookupId || !resolver.coexistAsDistinctFields?.(bId, lookupId),
          )
        : (() => {
            const mapped = contextDiff.beforeIdToAfterId.get(lookupId)
            return Boolean(
              mapped && (mapped === lookupId || !resolver.coexistAsDistinctFields?.(lookupId, mapped)),
            )
          })()
      : presentSide === 'target'
        ? schemaContainsField(missingContextSchema, baselineFieldId)
        : schemaContainsField(missingContextSchema, targetFieldId)

    let bridgedMissingNode: SchemaNode | null = null
    if (
      contextDiff &&
      !matchedDirect &&
      presentDef?.revisionId &&
      missingContext?.revisionId &&
      missingContextSchema
    ) {
      const missingNodesById = schemaNodeByIdMap(missingContextSchema)
      if (presentSide === 'baseline') {
        const bridgedTargetId = resolver.mapFieldBetween?.(presentDef.revisionId, missingContext.revisionId)?.get(lookupId) ?? null
        if (bridgedTargetId) {
          bridgedMissingNode = missingNodesById.get(bridgedTargetId) ?? null
        }
      } else {
        const tMap = resolver.mapFieldBetween?.(missingContext.revisionId, presentDef.revisionId) ?? null
        const bridgedBaseId = tMap ? (reverseBeforeToAfterMap(tMap).get(lookupId)?.[0] ?? null) : null
        if (bridgedBaseId) {
          bridgedMissingNode = missingNodesById.get(bridgedBaseId) ?? null
        }
      }
    }

    let contextChange =
      contextDiff?.changesById.get(canonicalId) ??
      contextDiff?.changesById.get(lookupId) ??
      contextDiff?.changesById.get(fieldId) ??
      (baselineFieldId ? contextDiff?.changesById.get(baselineFieldId) : undefined) ??
      null
    let fieldChanges =
      contextDiff?.subtreeChangesById.get(canonicalId) ??
      contextDiff?.subtreeChangesById.get(lookupId) ??
      (baselineFieldId ? contextDiff?.subtreeChangesById.get(baselineFieldId) : undefined) ??
      (contextChange ? [contextChange] : [])

    let fieldSchemaStatus: UnilateralFieldSchemaStatus
    let templateRelation: SchemaRelation
    let fieldRelation: SchemaRelation
    let unresolvedMetadata = false
    if (!missingContextSchema || !presentDef || !contextDiff) {
      fieldSchemaStatus = 'unknown'
      templateRelation = 'unknown'
      fieldRelation = 'unknown'
      unresolvedMetadata = true
    } else if (bridgedMissingNode !== null) {
      fieldSchemaStatus = 'missing-value'
      const nodeChanges =
        presentSide === 'baseline'
          ? compareSchemaNodesSemantically(presentValue.node, bridgedMissingNode, contextDiff, resolver.coexistAsDistinctFields)
          : compareSchemaNodesSemantically(bridgedMissingNode, presentValue.node, contextDiff, resolver.coexistAsDistinctFields)
      const hasNodeDiff = nodeChanges.some(hasSemanticFieldChange)
      fieldRelation = hasNodeDiff ? 'different-definition' : 'unknown'
      templateRelation = 'unknown'
      fieldChanges = nodeChanges
      contextChange = nodeChanges.find((c) => c.parentId === null) ?? null
    } else if (!matchedDirect) {
      fieldSchemaStatus = presentSide === 'target' ? 'added-in-template' : 'removed-in-template'
      templateRelation = 'different-definition'
      fieldRelation = 'different-definition'
    } else {
      fieldSchemaStatus = 'missing-value'
      const hasSemanticChange = fieldChanges.some(hasSemanticFieldChange)
      fieldRelation = hasSemanticChange ? 'different-definition' : 'same-definition'
      templateRelation = contextDiff.sameSemanticDefinition ? 'same-definition' : 'different-definition'
    }

    const comparedRevisionPair =
      presentDef && missingContext
        ? presentSide === 'target'
          ? { baselineRevisionId: missingContext.revisionId, targetRevisionId: presentDef.revisionId }
          : { baselineRevisionId: presentDef.revisionId, targetRevisionId: missingContext.revisionId }
        : null

    return {
      producerComparison: {
        kind: 'unilateral',
        side: presentSide,
        fieldSchemaStatus,
        templateRelation,
        fieldRelation,
        comparedRevisionPair,
        fieldChanges,
        unresolvedMetadata,
      },
      primarySchemaChange: contextChange,
      fieldChanges,
    }
  }

  // Neither side produced a saved/absent value (e.g., unreadable values or schema-only slot).
  const contextChange =
    resolver.baselineContextDiff?.changesById.get(fieldId) ??
    (baselineFieldId ? resolver.baselineContextDiff?.changesById.get(baselineFieldId) : undefined) ??
    null
  const fieldChanges =
    resolver.baselineContextDiff?.subtreeChangesById.get(fieldId) ??
    (contextChange ? [contextChange] : [])
  return {
    producerComparison: {
      kind: 'no-producers',
      unresolvedMetadata: !resolver.baselineContext || !resolver.targetContext,
    },
    primarySchemaChange: contextChange,
    fieldChanges,
  }
}

function deriveTemplateCause(
  producerComparison: ProducerComparison,
  primarySchemaChange: SchemaRevisionFieldChange | null,
  contextDiff: SchemaRevisionDiff | null,
): TemplateCause {
  if (producerComparison.kind === 'paired') {
    if (producerComparison.fieldRelation === 'different-definition' || producerComparison.recordContextChanged) {
      return 'template-edited'
    }
    if (producerComparison.fieldRelation === 'same-definition' && producerComparison.templateRelation !== 'unknown') {
      return 'same-template'
    }
    return 'unknown'
  }
  if (producerComparison.kind === 'unilateral') {
    if (producerComparison.fieldSchemaStatus === 'added-in-template') return 'template-added'
    if (producerComparison.fieldSchemaStatus === 'removed-in-template') return 'template-removed'
    if (producerComparison.fieldSchemaStatus === 'unknown' || producerComparison.unresolvedMetadata) return 'unknown'
    if (
      producerComparison.fieldRelation === 'different-definition' ||
      producerComparison.templateRelation === 'different-definition' ||
      producerComparison.fieldChanges.some(hasSemanticFieldChange)
    ) {
      return 'template-edited'
    }
    if (producerComparison.fieldRelation === 'unknown' || producerComparison.templateRelation === 'unknown') {
      return 'unknown'
    }
    return 'same-template'
  }
  if (primarySchemaChange?.kind === 'added') return 'template-added'
  if (primarySchemaChange?.kind === 'removed') return 'template-removed'
  if (hasSemanticFieldChange(primarySchemaChange) || Boolean(contextDiff?.scopeChange || contextDiff?.recordDescriptionChange)) {
    return 'template-edited'
  }
  return producerComparison.unresolvedMetadata ? 'unknown' : 'same-template'
}

function compareRow(options: {
  key: string
  fieldId: string
  baselineFieldId: string | null
  targetFieldId: string | null
  recordKey: string | null
  baselineValue: SavedValue | null
  targetValue: SavedValue | null
  baselineSchemaNode?: SchemaNode
  targetSchemaNode?: SchemaNode
  alignedByFallback: boolean
  resolver: RevisionResolver
  basis: ComparisonBasis
  sameSourceGeneration?: boolean | null
}): ComparedFieldRow {
  const {
    key,
    fieldId,
    baselineFieldId,
    targetFieldId,
    recordKey,
    baselineValue,
    targetValue,
    baselineSchemaNode,
    targetSchemaNode,
    alignedByFallback,
    resolver,
    basis,
    sameSourceGeneration = true,
  } = options

  const { producerComparison, primarySchemaChange, fieldChanges } = resolveProducerComparison({
    fieldId,
    baselineFieldId,
    targetFieldId,
    baselineValue,
    targetValue,
    alignedByFallback,
    resolver,
  })

  let inBaselineSchema = baselineSchemaNode
    ? true
    : resolver.baselineContext
      ? schemaContainsField(resolver.baselineContext.def, baselineFieldId)
      : null
  let inTargetSchema = targetSchemaNode
    ? true
    : resolver.targetContext
      ? schemaContainsField(resolver.targetContext.def, targetFieldId)
      : null

  // R16-3: For unilateral rows (e.g. a retained historical alias A mapped to B in an empty Catalog context),
  // derive the missing side's schema presence from the verified unilateral producer-to-context mapping
  // rather than the raw aligned slot ID so verified aliases never report "Not in template" alongside "Same definition".
  if (producerComparison.kind === 'unilateral') {
    if (producerComparison.side === 'baseline') {
      inTargetSchema =
        producerComparison.fieldSchemaStatus === 'missing-value'
          ? true
          : producerComparison.fieldSchemaStatus === 'removed-in-template'
            ? false
            : null
    } else {
      inBaselineSchema =
        producerComparison.fieldSchemaStatus === 'missing-value'
          ? true
          : producerComparison.fieldSchemaStatus === 'added-in-template'
            ? false
            : null
    }
  }

  const baseProj = projectSide(baselineValue, basis, inBaselineSchema)
  const targetProj = projectSide(targetValue, basis, inTargetSchema)
  const baseline = baseProj.side
  const target = targetProj.side

  const cause = deriveTemplateCause(producerComparison, primarySchemaChange, resolver.baselineContextDiff)

  // Prefer the producing `value.node.name` over global snapshot schema nodes so historical values retain their own names.
  const baselineFieldName = baselineValue?.node.name ?? baselineSchemaNode?.name ?? primarySchemaChange?.before?.name ?? null
  const targetFieldName = targetValue?.node.name ?? targetSchemaNode?.name ?? primarySchemaChange?.after?.name ?? null
  const fieldName = targetFieldName ?? baselineFieldName ?? fieldId

  const baselineNode = baselineValue?.node ?? baselineSchemaNode
  const targetNode = targetValue?.node ?? targetSchemaNode
  let pairBeforeToAfter: ChildIdMapping = resolver.baselineContextDiff?.beforeIdToAfterId ?? null
  if (baselineValue && targetValue && isProducingValue(baselineValue) && isProducingValue(targetValue)) {
    if (baselineValue.schemaRevisionId && baselineValue.schemaRevisionId === targetValue.schemaRevisionId) {
      pairBeforeToAfter = 'same-revision'
    } else {
      const baseDef = resolver.getDefinition(baselineValue.schemaRevisionId, baselineValue.selectionId)
      const targetDef = resolver.getDefinition(targetValue.schemaRevisionId, targetValue.selectionId)
      const transitiveMap =
        baselineValue.schemaRevisionId && targetValue.schemaRevisionId
          ? resolver.mapFieldBetween?.(baselineValue.schemaRevisionId, targetValue.schemaRevisionId) ?? null
          : null
      pairBeforeToAfter =
        transitiveMap ?? (baseDef && targetDef ? resolver.getPairDiff(baseDef, targetDef).beforeIdToAfterId : null)
    }
  }

  let status: ValueDiffStatus
  let valuesEqual = true
  let disagreementsEqual = true
  if (isUnreadableProcessing(baselineValue) || isUnreadableProcessing(targetValue)) {
    status = 'unreadable'
  } else if (cause === 'template-added' && !baselineValue) {
    status = 'added'
  } else if (cause === 'template-removed' && !targetValue) {
    status = 'removed'
  } else if (!baseline.present && target.present) {
    status = 'newly-found'
  } else if (baseline.present && !target.present) {
    status = 'lost'
  } else if (!baseline.present && !target.present) {
    // Both sides lack a present value (e.g., both absent, or absent vs null without unreadable processing).
    status = 'unchanged'
  } else {
    valuesEqual = areAlignedTypedValuesEqual(
      baselineNode,
      targetNode,
      baseProj.comparableValue,
      targetProj.comparableValue,
      pairBeforeToAfter,
      resolver.coexistAsDistinctFields,
    )
    disagreementsEqual = areUnresolvedDisagreementsEqual(
      baselineValue,
      targetValue,
      baselineNode,
      targetNode,
      basis,
      pairBeforeToAfter,
      resolver.coexistAsDistinctFields,
    )
    status = !valuesEqual || !disagreementsEqual ? 'changed' : 'unchanged'
  }

  // R29-7 + R30-1 + R30-6 + R31-4: Disambiguate colliding raw-value summaries when typed values
  // differ, and independently surface path-qualified unresolved Value Disagreements whenever
  // unresolved alternatives contributed to the change (even across renamed child properties).
  const applyDisagreementSummary = (
    currentText: string,
    summary: string | null,
    untypedSummary: string | null,
  ): string => {
    if (!summary) return currentText
    if (currentText === 'No value' || currentText === untypedSummary || currentText === summary) {
      return summary
    }
    return `${currentText} (${summary})`
  }
  // R34-3: Detect dotted disagreement path collisions structurally across both sides (and within
  // a single side or its node schema, e.g. literal `["original.year"]` vs nested `["original","year"]`),
  // independent of whether alternatives match or differ.
  const hasDottedPathCollision = ((): boolean => {
    if (!baselineValue?.disagreement?.length && !targetValue?.disagreement?.length) return false
    const labelToPaths = new Map<string, Set<string>>()
    const recordStructural = (flat: string, segs: readonly string[]) => {
      let set = labelToPaths.get(flat)
      if (!set) {
        set = new Set()
        labelToPaths.set(flat, set)
      }
      set.add(JSON.stringify(segs))
      return set.size > 1
    }
    const walkNode = (node: SchemaNode | null | undefined, prefix: readonly string[]): boolean => {
      if (!node?.children?.length) return false
      for (const child of node.children) {
        const nextSegs = [...prefix, child.name]
        if (recordStructural(nextSegs.join('.'), nextSegs)) return true
        if (walkNode(child, nextSegs)) return true
      }
      return false
    }
    if (walkNode(baselineValue?.node, [])) return true
    if (walkNode(targetValue?.node, [])) return true
    for (const val of [baselineValue, targetValue]) {
      if (!val?.disagreement?.length) continue
      for (const entry of val.disagreement) {
        if (entry.path.length === 0) continue
        const flat = partName(val.node, entry.path)
        const names = schemaPathNames(val.node, entry.path)
        if (recordStructural(flat, names && names.length > 0 ? names : entry.path)) return true
      }
    }
    return false
  })()
  if (hasDottedPathCollision) {
    baseline.disagreementPlaces = buildDisagreementPlaces(baselineValue, false, true)
    target.disagreementPlaces = buildDisagreementPlaces(targetValue, false, true)
  }
  let appliedDisagreementSummaries = false
  if (status === 'changed' && baseline.present && target.present) {
    if (!valuesEqual && baseline.activeText === target.activeText) {
      const baseRejected = baseProj.comparableValue === REJECTED_SENTINEL
      const targetRejected = targetProj.comparableValue === REJECTED_SENTINEL
      if (baseRejected !== targetRejected) {
        if (baseRejected) {
          baseline.activeText = 'Rejected'
          target.activeText = formatStructuredValue(targetNode, targetProj.rawValue)
        } else {
          baseline.activeText = formatStructuredValue(baselineNode, baseProj.rawValue)
          target.activeText = 'Rejected'
        }
      } else {
        const [distBase, distTarget] = disambiguateChangedTextPair(
          baselineNode,
          targetNode,
          baseProj.rawValue,
          targetProj.rawValue,
          baseline.activeText,
          target.activeText,
        )
        if (distBase !== distTarget) {
          baseline.activeText = distBase
          target.activeText = distTarget
        }
      }
    }
    if (!disagreementsEqual) {
      const rawBDis = formatUnresolvedDisagreementsSummary(baselineValue, basis, false, hasDottedPathCollision)
      const rawTDis = formatUnresolvedDisagreementsSummary(targetValue, basis, false, hasDottedPathCollision)
      const flatPlacesKey = (places: readonly ComparedDisagreementPlace[]) =>
        JSON.stringify(places.map((p) => [p.part, p.alternatives.map((a) => a.text)]))
      const flatAltsKey = (places: readonly ComparedDisagreementPlace[]) =>
        JSON.stringify(places.map((p) => p.alternatives.map((a) => a.text)))
      // R32-2 + R33-3 + R34-3: When unequal alternatives collide after flattening (e.g. `[1900, 1901]`
      // vs `["1900", "1901"]` or separator collisions), upgrade to typed JSON; when dotted paths
      // collide structurally, preserve lossless JSON property-name path arrays across all summaries
      // and `disagreementPlaces`.
      const needTypedDisagreements =
        (Boolean(rawBDis || rawTDis) && rawBDis === rawTDis) ||
        (baseline.disagreementPlaces.length > 0 &&
          target.disagreementPlaces.length > 0 &&
          flatAltsKey(baseline.disagreementPlaces) === flatAltsKey(target.disagreementPlaces))
      let losslessPaths = hasDottedPathCollision
      let bDis = needTypedDisagreements
        ? formatUnresolvedDisagreementsSummary(baselineValue, basis, true, losslessPaths)
        : rawBDis
      let tDis = needTypedDisagreements
        ? formatUnresolvedDisagreementsSummary(targetValue, basis, true, losslessPaths)
        : rawTDis
      let nextBasePlaces = needTypedDisagreements
        ? buildDisagreementPlaces(baselineValue, true, losslessPaths)
        : baseline.disagreementPlaces
      let nextTargetPlaces = needTypedDisagreements
        ? buildDisagreementPlaces(targetValue, true, losslessPaths)
        : target.disagreementPlaces
      if (
        !losslessPaths &&
        ((Boolean(bDis || tDis) && bDis === tDis) ||
          (nextBasePlaces.length > 0 &&
            nextTargetPlaces.length > 0 &&
            flatPlacesKey(nextBasePlaces) === flatPlacesKey(nextTargetPlaces)))
      ) {
        losslessPaths = true
        bDis = formatUnresolvedDisagreementsSummary(baselineValue, basis, true, true)
        tDis = formatUnresolvedDisagreementsSummary(targetValue, basis, true, true)
        nextBasePlaces = buildDisagreementPlaces(baselineValue, true, true)
        nextTargetPlaces = buildDisagreementPlaces(targetValue, true, true)
      }
      if (needTypedDisagreements || losslessPaths) {
        baseline.disagreementPlaces = nextBasePlaces
        target.disagreementPlaces = nextTargetPlaces
      }
      if ((bDis || tDis) && bDis !== tDis) {
        baseline.activeText = applyDisagreementSummary(baseline.activeText, bDis, rawBDis)
        target.activeText = applyDisagreementSummary(target.activeText, tDis, rawTDis)
        appliedDisagreementSummaries = true
      }
    }
  }
  // R32-3 + R34-3: Always surface unresolved nested Value Disagreement alternatives on present sides
  // (even when the disagreement itself did not change, e.g. sibling table cells were edited) so
  // unresolved readings are never exported as unmarked blanks.
  if (!appliedDisagreementSummaries) {
    if (baseline.present) {
      const bDis = formatUnresolvedDisagreementsSummary(baselineValue, basis, false, hasDottedPathCollision)
      if (bDis) baseline.activeText = applyDisagreementSummary(baseline.activeText, bDis, bDis)
    }
    if (target.present) {
      const tDis = formatUnresolvedDisagreementsSummary(targetValue, basis, false, hasDottedPathCollision)
      if (tDis) target.activeText = applyDisagreementSummary(target.activeText, tDis, tDis)
    }
  }
  // R33-2: Final post-summary collision guard — if a changed row STILL renders identically on both
  // sides (e.g. unresolved `{year: null}` with `"1900"` / `"1901"` colliding with literal
  // `{year: "1900 or 1901"}`), explicitly label any disputed side with typed JSON and format the
  // non-disputed side structurally so Document and Batch CSV/XLSX never emit identical strings.
  if (status === 'changed' && baseline.present && target.present && baseline.activeText === target.activeText) {
    const bTypedDis = formatUnresolvedDisagreementsSummary(baselineValue, basis, true, true)
    const tTypedDis = formatUnresolvedDisagreementsSummary(targetValue, basis, true, true)
    if (bTypedDis || tTypedDis) {
      const renderFinalSide = (
        val: SavedValue | null,
        node: SchemaNode | null | undefined,
        raw: unknown,
        typedDis: string | null,
      ): string => {
        const isRejected =
          Boolean(val && basis === 'reviewed' && val.processing === 'saved' && val.correction?.decision.action === 'REJECTED')
        const structured = isRejected ? 'Rejected' : formatStructuredValue(node, raw)
        if (!typedDis) return structured
        if (raw === null || raw === undefined) return `Different readings: ${typedDis}`
        return `${structured} (Different readings: ${typedDis})`
      }
      const nextBase = renderFinalSide(baselineValue, baselineNode, baseProj.rawValue, bTypedDis)
      const nextTarget = renderFinalSide(targetValue, targetNode, targetProj.rawValue, tTypedDis)
      if (nextBase !== nextTarget) {
        baseline.activeText = nextBase
        target.activeText = nextTarget
      }
    }
  }

  const composite = isCompositeNode(baselineNode) || isCompositeNode(targetNode)
  const inlineSegments =
    !composite && status === 'changed' && baseline.present && target.present
      ? computeTextDiffSegments(baseline.activeText, target.activeText)
      : null

  const itemSummary =
    baselineNode?.type === 'array' || targetNode?.type === 'array'
      ? summarizeItems(baselineValue, targetValue, basis)
      : null
  const compositeEntries = composite
    ? computeCompositeEntries(
        baselineNode,
        targetNode,
        baseProj.rawValue,
        targetProj.rawValue,
        pairBeforeToAfter,
        resolver.coexistAsDistinctFields,
        baseline.present && target.present && valuesEqual,
      )
    : null

  const templateRelation: SchemaRelation | null =
    producerComparison.kind === 'paired' || producerComparison.kind === 'unilateral'
      ? producerComparison.templateRelation
      : null
  const fieldRelation: SchemaRelation | null =
    producerComparison.kind === 'paired' || producerComparison.kind === 'unilateral'
      ? producerComparison.fieldRelation
      : null

  return {
    key,
    fieldId,
    fieldName,
    baselineFieldName,
    targetFieldName,
    displayName: fieldWords(fieldName),
    recordKey,
    status,
    cause,
    templateRelation,
    fieldRelation,
    producerComparison,
    schemaChange: primarySchemaChange,
    fieldChanges,
    baseline,
    target,
    decisionDiffers: baseline.decisionLabel !== target.decisionLabel,
    sameEvidenceAnchor:
      sameSourceGeneration === null
        ? null
        : Boolean(sameSourceGeneration && sameAnchor(baseline.primaryLink, target.primaryLink)),
    inlineSegments,
    itemSummary,
    compositeEntries,
  }
}

type RecordIdentityCandidate = {
  fieldId: string
  revisionId: string | null
  selectionId: string | null
  key: string
  rawDisplay: string
}

type RecordBucket = {
  recordId: string
  index: number
  values: Map<string, SavedValue>
  identityCandidates: RecordIdentityCandidate[]
  label: string
  anchorIds: Set<string>
  pages: Set<number>
}

function anchorIdPage(anchorId: string): number | null {
  const direct = segmentPage(anchorId)
  if (direct !== null) return direct
  const boxPage = boxAnchorPage(anchorId)
  if (boxPage !== null) return boxPage
  const match = /^a_p(\d+)_s\d+/.exec(anchorId)
  return match ? Number(match[1]) : null
}

function collectValueEvidenceLocation(value: SavedValue, anchorIds: Set<string>, pages: Set<number>): void {
  const addPage = (page: number | null | undefined) => {
    if (typeof page === 'number' && Number.isFinite(page)) pages.add(page)
  }
  for (const ev of value.evidence ?? []) {
    if (ev.anchorId) {
      anchorIds.add(ev.anchorId)
      addPage(anchorIdPage(ev.anchorId))
    }
    addPage(ev.producer?.page)
    if (ev.producer && 'segment' in ev.producer) addPage(segmentPage(ev.producer.segment))
  }
  for (const link of value.links ?? []) {
    if (link.evidenceAnchorId) {
      anchorIds.add(link.evidenceAnchorId)
      addPage(anchorIdPage(link.evidenceAnchorId))
    }
    if ('page' in link && typeof link.page === 'number') addPage(link.page)
    if ('grounding' in link && link.grounding) {
      for (const span of link.grounding.textSpans) addPage(segmentPage(span.segment))
      for (const span of link.grounding.itemSpans ?? []) addPage(segmentPage(span.segment))
    }
    if ('location' in link && link.location) {
      for (const span of link.location.textSpans) addPage(segmentPage(span.segment))
    }
    if ('contextSpans' in link) for (const span of link.contextSpans ?? []) addPage(segmentPage(span.segment))
  }
}

function isValueRecordIdentity(
  value: SavedValue,
  contextRevisionId: string | null,
  contextIdentityFieldId: string | null,
  resolver: RevisionResolver,
): boolean {
  if (value.node.recordIdentity === true) return true
  const producingDef = resolver.getDefinition(value.schemaRevisionId, value.selectionId)?.def
  if (producingDef) {
    return recordIdentityNode(producingDef.schemaNodes)?.id === value.fieldId
  }
  // R3-2: Never borrow a recordIdentity declaration from an unrelated snapshot context revision.
  return (
    contextRevisionId !== null &&
    value.schemaRevisionId === contextRevisionId &&
    contextIdentityFieldId !== null &&
    value.fieldId === contextIdentityFieldId
  )
}

function recordBuckets(
  values: readonly SavedValue[],
  contextRevisionId: string | null,
  contextIdentityFieldId: string | null,
  resolver: RevisionResolver,
): {
  documentValues: Map<string, SavedValue>
  records: RecordBucket[]
} {
  const documentValues = new Map<string, SavedValue>()
  const recordsMap = new Map<string, RecordBucket>()

  for (const value of values) {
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
        identityCandidates: [],
        label: `Record ${ordinal + 1}`,
        anchorIds: new Set(),
        pages: new Set(),
      }
      recordsMap.set(value.recordId, bucket)
    }
    bucket.values.set(value.fieldId, value)
    collectValueEvidenceLocation(value, bucket.anchorIds, bucket.pages)
    if (
      isValueRecordIdentity(value, contextRevisionId, contextIdentityFieldId, resolver) &&
      value.processing === 'saved' &&
      value.modelValue != null
    ) {
      const rawDisplay = String(value.modelValue).trim()
      const normalized = rawDisplay.toLowerCase()
      if (normalized) {
        bucket.identityCandidates.push({
          fieldId: value.fieldId,
          revisionId: value.schemaRevisionId ?? null,
          selectionId: value.selectionId ?? null,
          key: normalized,
          rawDisplay,
        })
      }
    }
  }

  const records = [...recordsMap.values()].sort((a, b) => a.index - b.index)
  records.forEach((record, idx) => {
    // Sort identity candidates deterministically by fieldId so order never depends on value iteration order.
    record.identityCandidates.sort((a, b) => a.fieldId.localeCompare(b.fieldId))
    const primary = record.identityCandidates[0]
    if (primary) {
      record.label = `Record ${idx + 1} · ${primary.rawDisplay}`
    }
  })

  return { documentValues, records }
}

export type FieldDescriptor = {
  id: string
  name: string
  document: boolean
  hasValue?: boolean
  schemaRevisionId?: string | null
}

export type AlignedFieldSlot = {
  fieldId: string
  baselineFieldId: string | null
  targetFieldId: string | null
  alignedByFallback?: boolean
}

function collectTopLevelDescriptors(
  schema: SchemaDefinitionLike | null,
  values: Iterable<SavedValue>,
  documentOnly: boolean | null,
  coveredContextIds?: ReadonlySet<string>,
): FieldDescriptor[] {
  const seen = new Set<string>()
  const list: FieldDescriptor[] = []
  const add = (
    id: string,
    name: string,
    document: boolean,
    hasValue: boolean,
    schemaRevisionId: string | null,
  ) => {
    if (documentOnly !== null && document !== documentOnly) return
    if (seen.has(id)) return
    seen.add(id)
    list.push({ id, name, document, hasValue, ...(schemaRevisionId ? { schemaRevisionId } : {}) })
  }

  // Prefer value descriptors first so historical names/scopes are not masked by snapshot context.
  // R29-2: Retain the immutable schemaRevisionId on non-retired unprocessed/failed placeholders too
  // for alignment ONLY so an opposite-side unreadable placeholder pairs with its transitively mapped
  // producer into one `unreadable` row instead of double-counting as `unreadable` + `newly-found`.
  for (const value of values) {
    add(
      value.fieldId,
      value.node.name,
      Boolean(value.node.valueSource),
      true,
      !isRetiredNativePlaceholder(value) && value.schemaRevisionId ? value.schemaRevisionId : null,
    )
  }
  for (const node of schema?.schemaNodes ?? []) {
    // R6-5: Suppress schema-only context nodes already represented by a retained historical value on this record.
    if (coveredContextIds?.has(node.id)) continue
    add(node.id, node.name, Boolean(node.valueSource), false, null)
  }
  return list
}

/**
 * Aligns baseline and target fields in passes (value-backed exact UUIDs, value-backed per-producer-pair maps,
 * value-backed unambiguous name fallback, then schema-only context slots), interleaving baseline and target positions.
 */
export function alignTopLevelFieldSlots(options: {
  baseline: readonly FieldDescriptor[]
  target: readonly FieldDescriptor[]
  schemaDiff: SchemaRevisionDiff | null
  additionalBeforeToAfterMaps?: readonly ReadonlyMap<string, string>[]
  producingPairMaps?: ReadonlyMap<string, ReadonlyMap<string, string>>
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean
}): AlignedFieldSlot[] {
  const {
    baseline,
    target,
    schemaDiff,
    additionalBeforeToAfterMaps = [],
    producingPairMaps,
    coexistAsDistinctFields,
  } = options
  const targetById = new Map(target.map((t) => [t.id, t]))
  const targetIds = new Set(target.map((d) => d.id))
  const valueTargets = target.filter((d) => d.hasValue !== false)
  const valueTargetIds = new Set(valueTargets.map((d) => d.id))
  const baseToTarget = new Map<string, string>()
  const fallbackTargets = new Set<string>()
  const matchedTargetIds = new Set<string>()

  const lookupMapped = (baseId: string, allowedTargets: ReadonlySet<string>): string | undefined => {
    for (const map of additionalBeforeToAfterMaps) {
      const candidate = map.get(baseId)
      if (
        candidate &&
        allowedTargets.has(candidate) &&
        !matchedTargetIds.has(candidate) &&
        (baseId === candidate || !coexistAsDistinctFields?.(baseId, candidate))
      ) {
        return candidate
      }
    }
    const direct = schemaDiff?.beforeIdToAfterId.get(baseId)
    if (
      direct &&
      allowedTargets.has(direct) &&
      !matchedTargetIds.has(direct) &&
      (baseId === direct || !coexistAsDistinctFields?.(baseId, direct))
    ) {
      return direct
    }
    return undefined
  }

  // Pass 1a (R4-1 & R5-1): Reserve exact UUID matches between actual values first so neither cross-revision
  // mappings nor schema-only snapshot context placeholders can steal real value matches.
  for (const base of baseline) {
    if (base.hasValue === false) continue
    if (valueTargetIds.has(base.id) && !matchedTargetIds.has(base.id)) {
      baseToTarget.set(base.id, base.id)
      matchedTargetIds.add(base.id)
    }
  }

  // Pass 1b (R5-1, R6-1, R7-1): Collect candidate value-to-value mappings validated against each pair's own
  // producing revisions, and commit ONLY mappings that are unique in BOTH directions (never greedily choosing
  // based on field iteration order when two baseline fields map to the same target or vice versa).
  const ambiguousBaseIds = new Set<string>()
  const ambiguousTargetIds = new Set<string>()
  if (producingPairMaps) {
    const candidateTargetsByBase = new Map<string, Set<string>>()
    const candidateBasesByTarget = new Map<string, Set<string>>()
    const recordCandidate = (baseId: string, targetId: string) => {
      if (baseId !== targetId && coexistAsDistinctFields?.(baseId, targetId)) return
      let tSet = candidateTargetsByBase.get(baseId)
      if (!tSet) {
        tSet = new Set()
        candidateTargetsByBase.set(baseId, tSet)
      }
      tSet.add(targetId)
      let bSet = candidateBasesByTarget.get(targetId)
      if (!bSet) {
        bSet = new Set()
        candidateBasesByTarget.set(targetId, bSet)
      }
      bSet.add(baseId)
    }

    // Group unmatched value targets by schemaRevisionId so Pass 1b scales in O(F_base * R_target)
    // instead of O(F_base * F_target) when many fields regenerated UUIDs across revisions.
    const unmatchedValueTargetsByRev = new Map<string, Set<string>>()
    for (const t of valueTargets) {
      if (matchedTargetIds.has(t.id) || !t.schemaRevisionId) continue
      let idSet = unmatchedValueTargetsByRev.get(t.schemaRevisionId)
      if (!idSet) {
        idSet = new Set<string>()
        unmatchedValueTargetsByRev.set(t.schemaRevisionId, idSet)
      }
      idSet.add(t.id)
    }

    for (const base of baseline) {
      if (base.hasValue === false || baseToTarget.has(base.id)) continue
      if (base.schemaRevisionId) {
        for (const [tRevId, tIdSet] of unmatchedValueTargetsByRev) {
          if (tRevId === base.schemaRevisionId) continue
          const pairMap = producingPairMaps.get(`${base.schemaRevisionId}::${tRevId}`)
          const mapped = pairMap?.get(base.id)
          if (mapped && tIdSet.has(mapped)) {
            recordCandidate(base.id, mapped)
          }
        }
      } else {
        const direct = schemaDiff?.beforeIdToAfterId.get(base.id)
        if (direct && valueTargetIds.has(direct) && !matchedTargetIds.has(direct)) {
          const t = targetById.get(direct)
          if (t && !t.schemaRevisionId) recordCandidate(base.id, direct)
        }
      }
    }

    for (const [baseId, tSet] of candidateTargetsByBase) {
      if (tSet.size > 1) {
        ambiguousBaseIds.add(baseId)
        for (const tId of tSet) ambiguousTargetIds.add(tId)
      }
    }
    for (const [targetId, bSet] of candidateBasesByTarget) {
      if (bSet.size > 1) {
        ambiguousTargetIds.add(targetId)
        for (const bId of bSet) ambiguousBaseIds.add(bId)
      }
    }
    for (const [baseId, tSet] of candidateTargetsByBase) {
      if (tSet.size !== 1) continue
      const targetId = [...tSet][0]!
      if (candidateBasesByTarget.get(targetId)?.size !== 1) continue
      if (matchedTargetIds.has(targetId)) continue
      baseToTarget.set(baseId, targetId)
      matchedTargetIds.add(targetId)
    }
  } else {
    for (const base of baseline) {
      if (base.hasValue === false || baseToTarget.has(base.id)) continue
      const mapped = lookupMapped(base.id, valueTargetIds)
      if (mapped) {
        baseToTarget.set(base.id, mapped)
        matchedTargetIds.add(mapped)
      }
    }
  }

  // R11-1: Reject name-fallback pairs that contradict an authoritative producing-revision (or context) mapping
  // in either direction (e.g. when `id-old` `title` was reparented into `publication.title` and a brand-new
  // top-level `id-new` `title` was created, `beforeIdToAfterId` maps `id-old -> id-old`, never `id-new`).
  const contradictsAuthoritativeMapping = (base: FieldDescriptor, t: FieldDescriptor): boolean => {
    // R27-2: Never align two distinct field IDs via name fallback if they coexisted in any participating revision.
    if (base.id !== t.id && coexistAsDistinctFields?.(base.id, t.id)) return true
    const checkMap = (map: ReadonlyMap<string, string> | undefined): boolean => {
      if (!map) return false
      const mappedAfter = map.get(base.id)
      if (mappedAfter !== undefined && mappedAfter !== t.id) return true
      const mappedBefores = reverseBeforeToAfterMap(map).get(t.id)
      if (mappedBefores && (mappedBefores.length > 1 || mappedBefores[0] !== base.id)) return true
      return false
    }
    if (producingPairMaps && base.schemaRevisionId && t.schemaRevisionId) {
      if (base.schemaRevisionId === t.schemaRevisionId) {
        return base.id !== t.id
      }
      const pairMap = producingPairMaps.get(`${base.schemaRevisionId}::${t.schemaRevisionId}`)
      if (pairMap) return checkMap(pairMap)
      return false
    }
    if (schemaDiff && checkMap(schemaDiff.beforeIdToAfterId)) return true
    return false
  }

  // Pass 1b-fallback (R6-2 & R7-1): Unambiguous, scope-compatible field name matching between remaining actual values
  // BEFORE matching schema-only context placeholders, excluding any fields involved in competing Pass 1b mappings.
  const unmatchedValueBaseByKey = new Map<string, FieldDescriptor[]>()
  for (const base of baseline) {
    if (base.hasValue === false || baseToTarget.has(base.id) || ambiguousBaseIds.has(base.id)) continue
    const key = `${base.document ? 'doc' : 'rec'}:${base.name}`
    const list = unmatchedValueBaseByKey.get(key) ?? []
    list.push(base)
    unmatchedValueBaseByKey.set(key, list)
  }
  const unmatchedValueTargetByKey = new Map<string, FieldDescriptor[]>()
  for (const t of valueTargets) {
    if (matchedTargetIds.has(t.id) || ambiguousTargetIds.has(t.id)) continue
    const key = `${t.document ? 'doc' : 'rec'}:${t.name}`
    const list = unmatchedValueTargetByKey.get(key) ?? []
    list.push(t)
    unmatchedValueTargetByKey.set(key, list)
  }
  for (const [key, bases] of unmatchedValueBaseByKey) {
    const targets = unmatchedValueTargetByKey.get(key)
    if (bases.length === 1 && targets?.length === 1) {
      if (contradictsAuthoritativeMapping(bases[0]!, targets[0]!)) continue
      const baseId = bases[0]!.id
      const targetId = targets[0]!.id
      baseToTarget.set(baseId, targetId)
      matchedTargetIds.add(targetId)
      fallbackTargets.add(targetId)
    }
  }

  // Pass 1c: Align remaining fields (including schema-only context slots), exact UUID first then context mappings.
  for (const base of baseline) {
    if (baseToTarget.has(base.id)) continue
    if (targetIds.has(base.id) && !matchedTargetIds.has(base.id)) {
      baseToTarget.set(base.id, base.id)
      matchedTargetIds.add(base.id)
    }
  }
  for (const base of baseline) {
    if (baseToTarget.has(base.id)) continue
    if (producingPairMaps && base.hasValue !== false && base.schemaRevisionId) continue
    const mapped = lookupMapped(base.id, targetIds)
    if (mapped) {
      const targetDesc = targetById.get(mapped)
      if (producingPairMaps && targetDesc?.hasValue !== false && targetDesc?.schemaRevisionId) continue
      baseToTarget.set(base.id, mapped)
      matchedTargetIds.add(mapped)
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
      if (contradictsAuthoritativeMapping(bases[0]!, targets[0]!)) continue
      const baseId = bases[0]!.id
      const targetId = targets[0]!.id
      baseToTarget.set(baseId, targetId)
      matchedTargetIds.add(targetId)
      fallbackTargets.add(targetId)
    }
  }

  const baseByTargetId = new Map<string, string>()
  for (const [baseId, targetId] of baseToTarget) baseByTargetId.set(targetId, baseId)

  const slots: AlignedFieldSlot[] = []
  const emittedCanonical = new Set<string>()
  let targetIndex = 0

  const emitTarget = (t: FieldDescriptor) => {
    // Skip duplicate schema-only context placeholders whose UUID was already aligned on the opposite side.
    if (t.hasValue === false && !baseByTargetId.has(t.id) && baseToTarget.has(t.id)) return
    if (emittedCanonical.has(t.id)) return
    emittedCanonical.add(t.id)
    slots.push({
      fieldId: t.id,
      baselineFieldId: baseByTargetId.get(t.id) ?? null,
      targetFieldId: t.id,
      ...(fallbackTargets.has(t.id) ? { alignedByFallback: true } : {}),
    })
  }

  for (const base of baseline) {
    const mappedTargetId = baseToTarget.get(base.id)
    if (!mappedTargetId) {
      if (base.hasValue === false && matchedTargetIds.has(base.id)) continue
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

function inferPageStrategy(
  explicit: 'ARTICLE' | 'CATALOG' | null | undefined,
  contextSchema: SchemaDefinitionLike | null,
  values: readonly SavedValue[],
): 'ARTICLE' | 'CATALOG' | null {
  if (explicit) return explicit
  if (contextSchema?.recordScope === 'records') return 'CATALOG'
  if (contextSchema?.recordScope === 'document') return 'ARTICLE'
  // R6-6: Production Article values also use `['records', 0, fieldName]`, so never infer CATALOG from `path[0] === 'records'`.
  // Only infer CATALOG when multiple distinct non-document records are present; otherwise leave strategy unknown.
  const recordIds = new Set<string>()
  for (const v of values) {
    if (!v.node.valueSource && v.recordId) recordIds.add(v.recordId)
  }
  if (recordIds.size > 1) return 'CATALOG'
  return null
}

export function diffExtractionResults(options: {
  baselinePage: DurablePage
  targetPage: DurablePage
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
  fallbackSchemaTreesBySelectionId?: ReadonlyMap<string, SchemaDefinitionLike> | null
  baselineSchema?: SchemaRevision | null
  targetSchema?: SchemaRevision | null
  baselineContextRevisionId?: string | null
  targetContextRevisionId?: string | null
  baselineContextSelectionId?: string | null
  targetContextSelectionId?: string | null
  strategy: 'ARTICLE' | 'CATALOG'
  baselineStrategy?: 'ARTICLE' | 'CATALOG' | null
  targetStrategy?: 'ARTICLE' | 'CATALOG' | null
  basis?: ComparisonBasis
  sameSourceGeneration?: boolean | null
  /** Optional batch-wide coexistence predicate (R29-1) combined with document-local evidence. */
  extraCoexistAsDistinctFields?: ((idA: string, idB: string) => boolean) | null
  /** Optional batch-wide participating definitions (R31-3) for consistent transitive graph construction across server and hydration. */
  extraBridgeDefinitions?: ReadonlyMap<string, SchemaDefinitionLike> | null
}): ExtractionResultDiff {
  const {
    baselinePage,
    targetPage,
    revisionsById = null,
    fallbackSchemaTreesBySelectionId = null,
    baselineSchema = null,
    targetSchema = null,
    baselineContextRevisionId = null,
    targetContextRevisionId = null,
    baselineContextSelectionId = (baselinePage as { selectionId?: string | null }).selectionId ?? null,
    targetContextSelectionId = (targetPage as { selectionId?: string | null }).selectionId ?? null,
    strategy,
    baselineStrategy = null,
    targetStrategy = null,
    basis = 'model',
    sameSourceGeneration = true,
    extraCoexistAsDistinctFields = null,
    extraBridgeDefinitions = null,
  } = options

  const baselineValues = baselinePage.values.filter((v) => !isRetiredNativePlaceholder(v))
  const targetValues = targetPage.values.filter((v) => !isRetiredNativePlaceholder(v))

  const mergedRevisions = new Map<string, SchemaRevision>()
  if (revisionsById) {
    for (const [id, rev] of revisionsById) mergedRevisions.set(id, rev)
  }
  if (baselineSchema) mergedRevisions.set(baselineSchema.schemaRevisionId, baselineSchema)
  if (targetSchema) mergedRevisions.set(targetSchema.schemaRevisionId, targetSchema)

  const baselineContextId = baselineContextRevisionId ?? baselinePage.schemaRevisionId ?? baselineSchema?.schemaRevisionId ?? null
  const targetContextId = targetContextRevisionId ?? targetPage.schemaRevisionId ?? targetSchema?.schemaRevisionId ?? null

  const resolveDefinition = (
    schemaRevisionId: string | null | undefined,
    selectionId?: string | null,
  ): ResolvedDefinition | null => {
    if (schemaRevisionId) {
      const rev = mergedRevisions.get(schemaRevisionId)
      if (rev) return { def: rev, cacheKey: `rev:${schemaRevisionId}`, revisionId: schemaRevisionId }
    }
    if (selectionId && fallbackSchemaTreesBySelectionId) {
      const tree = fallbackSchemaTreesBySelectionId.get(selectionId)
      if (tree) return { def: tree, cacheKey: `sel:${selectionId}`, revisionId: schemaRevisionId ?? null }
    }
    return null
  }

  const resolveContext = (
    contextId: string | null,
    contextSelectionId: string | null,
    explicitSchema: SchemaRevision | null,
    values: readonly SavedValue[],
    fallbackTag: 'ctx:baseline' | 'ctx:target',
  ): ResolvedDefinition | null => {
    // Only use an explicit schema argument as context if it actually matches this cut's context revision ID.
    if (contextId) {
      const fromMap = mergedRevisions.get(contextId)
      if (fromMap) return { def: fromMap, cacheKey: `rev:${contextId}`, revisionId: contextId }
      if (explicitSchema && explicitSchema.schemaRevisionId === contextId) {
        return { def: explicitSchema, cacheKey: `rev:${contextId}`, revisionId: contextId }
      }
      if (fallbackSchemaTreesBySelectionId) {
        // R4-8: Prefer the snapshot's own selectionId so completed empty Catalog cuts can recover missing context definitions.
        if (contextSelectionId) {
          const directTree = fallbackSchemaTreesBySelectionId.get(contextSelectionId)
          if (directTree) return { def: directTree, cacheKey: `sel:${contextSelectionId}`, revisionId: contextId }
        }
        const matchingSelectionId = values.find((v) => v.schemaRevisionId === contextId && v.selectionId)?.selectionId
        if (matchingSelectionId) {
          const tree = fallbackSchemaTreesBySelectionId.get(matchingSelectionId)
          if (tree) return { def: tree, cacheKey: `sel:${matchingSelectionId}`, revisionId: contextId }
        }
      }
      return null
    }
    if (explicitSchema) {
      return {
        def: explicitSchema,
        cacheKey: explicitSchema.schemaRevisionId ? `rev:${explicitSchema.schemaRevisionId}` : fallbackTag,
        revisionId: explicitSchema.schemaRevisionId ?? null,
      }
    }
    return null
  }

  const baselineContext = resolveContext(baselineContextId, baselineContextSelectionId, baselineSchema, baselineValues, 'ctx:baseline')
  const targetContext = resolveContext(targetContextId, targetContextSelectionId, targetSchema, targetValues, 'ctx:target')
  const baselineContextSchema: SchemaDefinitionLike | null = baselineContext?.def ?? null
  const targetContextSchema: SchemaDefinitionLike | null = targetContext?.def ?? null

  const pairDiffCache = new Map<string, SchemaRevisionDiff>()
  const pairDiffEntries: RevisionPairDiff[] = []
  const pairDiffRecorded = new Set<string>()
  const unresolvedSet = new Set<string>()
  // R3-10: Always record missing context revisions even when both Catalog cuts are empty (0 producer rows).
  if (baselineContextId && !baselineContext) unresolvedSet.add(baselineContextId)
  if (targetContextId && !targetContext) unresolvedSet.add(targetContextId)

  const baselineProducing = producingRevisionIdsForPage({ values: baselineValues })
  const targetProducing = producingRevisionIdsForPage({ values: targetValues })

  // Pre-compute participating definitions and observed nodes BEFORE any pair diff runs
  // so coexistence exclusions (R28-1 + R28-2 + R29-1 + R29-4) govern schema alignment, nested
  // composite equality, semantic classification, and exported `revisionPairDiffs` uniformly.
  const baselineSelectionByRev = new Map<string, string>()
  const observedNodesByRev = new Map<string, SchemaNode[]>()
  const recordObservedNode = (v: SavedValue) => {
    // R29-4: Collect valid, non-retired nodes even from unprocessed/failed values for coexistence
    // checks only; those values remain excluded from producingRevisionIds and producer provenance.
    if (isRetiredNativePlaceholder(v) || !v.schemaRevisionId || !v.node) return
    let bucket = observedNodesByRev.get(v.schemaRevisionId)
    if (!bucket) {
      bucket = []
      observedNodesByRev.set(v.schemaRevisionId, bucket)
    }
    bucket.push(v.node)
  }
  const placeholderRevs = new Map<string, string | null>()
  for (const v of baselineValues) {
    recordObservedNode(v)
    if (isProducingValue(v) && v.schemaRevisionId && v.selectionId && !baselineSelectionByRev.has(v.schemaRevisionId)) {
      baselineSelectionByRev.set(v.schemaRevisionId, v.selectionId)
    } else if (!isRetiredNativePlaceholder(v) && v.schemaRevisionId && !placeholderRevs.has(v.schemaRevisionId)) {
      placeholderRevs.set(v.schemaRevisionId, v.selectionId ?? null)
    }
  }
  const targetSelectionByRev = new Map<string, string>()
  for (const v of targetValues) {
    recordObservedNode(v)
    if (isProducingValue(v) && v.schemaRevisionId && v.selectionId && !targetSelectionByRev.has(v.schemaRevisionId)) {
      targetSelectionByRev.set(v.schemaRevisionId, v.selectionId)
    } else if (!isRetiredNativePlaceholder(v) && v.schemaRevisionId && !placeholderRevs.has(v.schemaRevisionId)) {
      placeholderRevs.set(v.schemaRevisionId, v.selectionId ?? null)
    }
  }
  const bridgeDefsById = new Map<string, SchemaDefinitionLike>()
  const bridgeResolvedById = new Map<string, ResolvedDefinition>()
  const addBridgeDef = (revId: string | null | undefined, selectionId?: string | null) => {
    if (!revId || bridgeDefsById.has(revId)) return
    const def = resolveDefinition(revId, selectionId)
    if (!def) return
    bridgeDefsById.set(revId, def.def)
    bridgeResolvedById.set(revId, def)
  }
  for (const bRevId of baselineProducing) addBridgeDef(bRevId, baselineSelectionByRev.get(bRevId))
  for (const tRevId of targetProducing) addBridgeDef(tRevId, targetSelectionByRev.get(tRevId))
  for (const [revId, selId] of placeholderRevs) addBridgeDef(revId, selId)
  if (baselineContext && baselineContextId && !bridgeDefsById.has(baselineContextId)) {
    bridgeDefsById.set(baselineContextId, baselineContext.def)
    bridgeResolvedById.set(baselineContextId, baselineContext)
  }
  if (targetContext && targetContextId && !bridgeDefsById.has(targetContextId)) {
    bridgeDefsById.set(targetContextId, targetContext.def)
    bridgeResolvedById.set(targetContextId, targetContext)
  }
  addBridgeDef(baselineContextId, baselineContextSelectionId)
  addBridgeDef(targetContextId, targetContextSelectionId)
  // R31-3: Keep top-level `bridgeDefsById` strictly document-local (never bridging unrelated
  // top-level fields through admission-only revisions), while sharing batch-wide participating
  // definitions for nested descendant transitive alignment so server diffs and DTO hydration agree.
  const extraNestedResolvedById = new Map<string, ResolvedDefinition>()
  if (extraBridgeDefinitions) {
    for (const [revId, def] of extraBridgeDefinitions) {
      if (!revId || bridgeResolvedById.has(revId)) continue
      extraNestedResolvedById.set(revId, { def, cacheKey: `rev:${revId}`, revisionId: revId })
    }
  }

  const localCoexistAsDistinctFields = buildCoexistenceChecker({
    defsById: bridgeDefsById,
    observedNodesByRev,
  })
  const coexistAsDistinctFields = extraCoexistAsDistinctFields
    ? (idA: string, idB: string) =>
        localCoexistAsDistinctFields(idA, idB) || extraCoexistAsDistinctFields(idA, idB)
    : localCoexistAsDistinctFields

  // R30-3: Build the transitive graph from direct coexistence-aware diffs first, then construct
  // authoritative `getPairDiff` using the validated nested-only transitive mappings so row details,
  // `revisionPairDiffs`, Template Changes UI, and XLSX Template Changes sheets always agree.
  const directPairDiffCache = new Map<string, SchemaRevisionDiff>()
  const getDirectPairDiff = (base: ResolvedDefinition, target: ResolvedDefinition): SchemaRevisionDiff => {
    const cacheKey = `${base.cacheKey}::${target.cacheKey}`
    let computed = directPairDiffCache.get(cacheKey)
    if (!computed) {
      computed = diffSchemaRevisions(base.def, target.def, { coexistAsDistinctFields })
      directPairDiffCache.set(cacheKey, computed)
    }
    return computed
  }

  // R21-1 + R22-1 + R22-2 + R29-5: Build the complete symmetric multi-hop transitive field-mapping graph
  // across all resolved definitions present on this comparison before any authoritative pair diff or
  // per-record alignment runs.
  const transitiveGraph = buildTransitiveFieldGraph({
    defsById: bridgeDefsById,
    extraNestedDefsById: extraBridgeDefinitions,
    observedNodesByRev,
    extraCoexistAsDistinctFields,
    directBeforeToAfter: (aId, bId) => {
      const aDef = bridgeResolvedById.get(aId) ?? extraNestedResolvedById.get(aId)
      const bDef = bridgeResolvedById.get(bId) ?? extraNestedResolvedById.get(bId)
      if (!aDef || !bDef) return null
      return getDirectPairDiff(aDef, bDef).beforeIdToAfterId
    },
    normalizeScope: strategy === 'ARTICLE',
  })

  const getPairDiff = (
    base: ResolvedDefinition,
    target: ResolvedDefinition,
    recordInPairs = true,
  ): SchemaRevisionDiff => {
    const cacheKey = `${base.cacheKey}::${target.cacheKey}`
    let computed = pairDiffCache.get(cacheKey)
    if (!computed) {
      const nestedExtra =
        base.revisionId && target.revisionId
          ? transitiveGraph.mapNestedOnlyBetween(base.revisionId, target.revisionId)
          : null
      computed =
        nestedExtra && nestedExtra.size > 0
          ? diffSchemaRevisions(base.def, target.def, {
              coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
              extraBeforeToAfter: nestedExtra,
            })
          : getDirectPairDiff(base, target)
      pairDiffCache.set(cacheKey, computed)
    }
    if (recordInPairs && base.revisionId && target.revisionId) {
      const revPairKey = `${base.revisionId}::${target.revisionId}`
      if (!pairDiffRecorded.has(revPairKey)) {
        pairDiffRecorded.add(revPairKey)
        pairDiffEntries.push({
          baselineRevisionId: base.revisionId,
          targetRevisionId: target.revisionId,
          diff: computed,
        })
      }
    }
    return computed
  }

  const schemaDiff =
    baselineContext && targetContext
      ? getPairDiff(baselineContext, targetContext, false)
      : null

  const resolver: RevisionResolver = {
    getDefinition: resolveDefinition,
    getPairDiff,
    recordUnresolved: (schemaRevisionId) => {
      if (schemaRevisionId) unresolvedSet.add(schemaRevisionId)
    },
    baselineContext,
    targetContext,
    baselineContextId,
    targetContextId,
    baselineContextDiff: schemaDiff,
    mapFieldBetween: (fromRevId, toRevId) => transitiveGraph.mapBetween(fromRevId, toRevId),
    coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
  }

  // Pre-compute producing revision pair diffs keyed by `(bRevId::tRevId)` for alignment only (`recordInPairs=false`)
  // so unused Cartesian pairs are never exported (R2-13) and a sibling's revision never aligns another field (R6-1).
  const producingPairMaps = new Map<string, ReadonlyMap<string, string>>()

  // R29-2: Populate alignment maps across all resolved participating revisions (including context
  // and non-producing placeholder revisions) so an unprocessed placeholder pairs with its mapped
  // producer into a single `unreadable` row while never recording unused pairs in `revisionPairDiffs`.
  const allBridgeRevIds = [...bridgeResolvedById.keys()]
  for (const bRevId of allBridgeRevIds) {
    for (const tRevId of allBridgeRevIds) {
      if (bRevId === tRevId) continue
      const mapped = transitiveGraph.mapBetween(bRevId, tRevId)
      if (mapped) producingPairMaps.set(`${bRevId}::${tRevId}`, mapped)
    }
  }

  // R6-5: Identify schema-only context nodes already represented by an unambiguously mapped retained value in a record.
  const coveredContextNodeIdsFor = (
    contextDef: ResolvedDefinition | null,
    values: Iterable<SavedValue>,
  ): ReadonlySet<string> | undefined => {
    if (!contextDef) return undefined
    const list = Array.isArray(values) ? values : [...values]
    const presentFieldIds = new Set(list.map((v) => v.fieldId))
    const covered = new Set<string>()
    for (const v of list) {
      if (!isProducingValue(v) || !v.schemaRevisionId || v.schemaRevisionId === contextDef.revisionId) continue
      const vDef = resolver.getDefinition(v.schemaRevisionId, v.selectionId)
      if (!vDef) continue
      const mappedCtxId =
        (vDef.revisionId && contextDef.revisionId
          ? transitiveGraph.mapBetween(vDef.revisionId, contextDef.revisionId)?.get(v.fieldId)
          : undefined) ??
        getPairDiff(vDef, contextDef, false).beforeIdToAfterId.get(v.fieldId)
      if (mappedCtxId && !presentFieldIds.has(mappedCtxId)) {
        covered.add(mappedCtxId)
      }
    }
    return covered.size > 0 ? covered : undefined
  }

  // Guard incompatible Article vs Catalog strategies so records are never silently dropped.
  const resolvedBaselineStrategy = inferPageStrategy(baselineStrategy, baselineContextSchema, baselineValues)
  const resolvedTargetStrategy = inferPageStrategy(targetStrategy, targetContextSchema, targetValues)
  if (
    resolvedBaselineStrategy &&
    resolvedTargetStrategy &&
    resolvedBaselineStrategy !== resolvedTargetStrategy
  ) {
    // R4-10: Record unresolvable producing revisions before returning early so missing-metadata notices still appear.
    for (const v of baselineValues) {
      if (isProducingValue(v) && v.schemaRevisionId && !resolver.getDefinition(v.schemaRevisionId, v.selectionId)) {
        resolver.recordUnresolved(v.schemaRevisionId)
      }
    }
    for (const v of targetValues) {
      if (isProducingValue(v) && v.schemaRevisionId && !resolver.getDefinition(v.schemaRevisionId, v.selectionId)) {
        resolver.recordUnresolved(v.schemaRevisionId)
      }
    }
    return {
      basis,
      strategy,
      incompatibleStrategies: {
        baseline: resolvedBaselineStrategy,
        target: resolvedTargetStrategy,
      },
      schemaDiff,
      revisionPairDiffs: pairDiffEntries,
      producingRevisions: {
        baseline: baselineProducing,
        target: targetProducing,
      },
      unresolvedRevisionIds: [...unresolvedSet],
      documentRows: [],
      records: [],
      stats: summarizeStats([], 0, 0, 0, 0, 0),
    }
  }

  const baselineNodeMap = new Map((baselineContextSchema?.schemaNodes ?? []).map((n) => [n.id, n]))
  const targetNodeMap = new Map((targetContextSchema?.schemaNodes ?? []).map((n) => [n.id, n]))

  if (strategy === 'ARTICLE') {
    const baselineByField = new Map(baselineValues.map((v) => [v.fieldId, v]))
    const targetByField = new Map(targetValues.map((v) => [v.fieldId, v]))
    const slots = alignTopLevelFieldSlots({
      baseline: collectTopLevelDescriptors(
        baselineContextSchema,
        baselineValues,
        null,
        coveredContextNodeIdsFor(baselineContext, baselineValues),
      ),
      target: collectTopLevelDescriptors(
        targetContextSchema,
        targetValues,
        null,
        coveredContextNodeIdsFor(targetContext, targetValues),
      ),
      schemaDiff,
      producingPairMaps,
      coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
    })

    const rows = slots.map((slot) =>
      compareRow({
        key: `doc:${slot.fieldId}`,
        fieldId: slot.fieldId,
        baselineFieldId: slot.baselineFieldId,
        targetFieldId: slot.targetFieldId,
        recordKey: null,
        baselineValue: slot.baselineFieldId ? (baselineByField.get(slot.baselineFieldId) ?? null) : null,
        targetValue: slot.targetFieldId ? (targetByField.get(slot.targetFieldId) ?? null) : null,
        baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
        targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
        alignedByFallback: Boolean(slot.alignedByFallback),
        resolver,
        basis,
        sameSourceGeneration,
      }),
    )

    const stats = summarizeStats(rows, 1, 1, 1, 0, 0)
    return {
      basis,
      strategy,
      incompatibleStrategies: null,
      schemaDiff,
      revisionPairDiffs: pairDiffEntries,
      producingRevisions: {
        baseline: baselineProducing,
        target: targetProducing,
      },
      unresolvedRevisionIds: [...unresolvedSet],
      documentRows: [],
      records: [
        {
          key: 'document',
          label: 'Document',
          alignment: 'matched',
          matchReason: 'document',
          rows,
          changedCount: rows.filter((row) => row.status !== 'unchanged' && row.status !== 'unreadable').length,
        },
      ],
      stats,
    }
  }

  // Catalog strategy: align document-level fields and records.
  // Resolve all producing recordIdentity candidates per record independently of field iteration order (R3-2).
  const baseContextIdField = baselineContextSchema ? (recordIdentityNode(baselineContextSchema.schemaNodes)?.id ?? null) : null
  const targetContextIdField = targetContextSchema ? (recordIdentityNode(targetContextSchema.schemaNodes)?.id ?? null) : null
  const baseBuckets = recordBuckets(baselineValues, baselineContextId, baseContextIdField, resolver)
  const targetBuckets = recordBuckets(targetValues, targetContextId, targetContextIdField, resolver)

  const areCandidatesCompatible = (bCand: RecordIdentityCandidate, tCand: RecordIdentityCandidate): boolean => {
    if (bCand.fieldId === tCand.fieldId) return true
    // R22-3: Consult the validated producing-pair mapping (including unambiguous transitive bridges)
    // when testing declared recordIdentity compatibility across multi-step schema evolutions.
    if (bCand.revisionId && tCand.revisionId) {
      const pairMap = producingPairMaps.get(`${bCand.revisionId}::${tCand.revisionId}`)
      if (pairMap) return pairMap.get(bCand.fieldId) === tCand.fieldId
    }
    const bDef = resolver.getDefinition(bCand.revisionId, bCand.selectionId)
    const tDef = resolver.getDefinition(tCand.revisionId, tCand.selectionId)
    if (bDef && tDef) {
      const pairDiff = resolver.getPairDiff(bDef, tDef, false)
      return pairDiff.beforeIdToAfterId.get(bCand.fieldId) === tCand.fieldId
    }
    // R4-5: Never fall back to unrelated snapshot-context mappings when producer definitions cannot be loaded.
    return false
  }

  const areRecordIdentityFieldsCompatible = (baseRec: RecordBucket, targetRec: RecordBucket): boolean =>
    baseRec.identityCandidates.some((bCand) =>
      targetRec.identityCandidates.some((tCand) => areCandidatesCompatible(bCand, tCand)),
    )

  // R29-6: Evaluate ALL compatible identity candidates between two records so a shared secondary
  // identifier (e.g. `shelf = Y@R2`) can never override a contradictory primary identifier (`code = X` vs `Z`).
  const evaluateIdentityMatch = (
    baseRec: RecordBucket,
    targetRec: RecordBucket,
  ): { matches: number; conflicts: number; signature: string } => {
    let matches = 0
    let conflicts = 0
    const matchedKeys: string[] = []
    for (const bCand of baseRec.identityCandidates) {
      for (const tCand of targetRec.identityCandidates) {
        if (!areCandidatesCompatible(bCand, tCand)) continue
        if (bCand.key === tCand.key) {
          matches += 1
          matchedKeys.push(bCand.key)
        } else {
          conflicts += 1
        }
      }
    }
    matchedKeys.sort()
    return { matches, conflicts, signature: matchedKeys.join('\0') }
  }

  const docSlots = alignTopLevelFieldSlots({
    baseline: collectTopLevelDescriptors(
      baselineContextSchema,
      baseBuckets.documentValues.values(),
      true,
      coveredContextNodeIdsFor(baselineContext, baseBuckets.documentValues.values()),
    ),
    target: collectTopLevelDescriptors(
      targetContextSchema,
      targetBuckets.documentValues.values(),
      true,
      coveredContextNodeIdsFor(targetContext, targetBuckets.documentValues.values()),
    ),
    schemaDiff,
    producingPairMaps,
    coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
  })
  // R19-1: Filter Catalog document-level slots with the same actual-value presence guard as record-level
  // slots so unpublished schema-only document fields (e.g. a paused Catalog whose records were published
  // before document metadata ran) never emit phantom `added`/`removed` value rows.
  const activeDocSlots = docSlots.filter(
    (slot) =>
      (slot.baselineFieldId !== null && baseBuckets.documentValues.has(slot.baselineFieldId)) ||
      (slot.targetFieldId !== null && targetBuckets.documentValues.has(slot.targetFieldId)),
  )
  const documentRows = activeDocSlots.map((slot) =>
    compareRow({
      key: `doc:${slot.fieldId}`,
      fieldId: slot.fieldId,
      baselineFieldId: slot.baselineFieldId,
      targetFieldId: slot.targetFieldId,
      recordKey: 'document',
      baselineValue: slot.baselineFieldId ? (baseBuckets.documentValues.get(slot.baselineFieldId) ?? null) : null,
      targetValue: slot.targetFieldId ? (targetBuckets.documentValues.get(slot.targetFieldId) ?? null) : null,
      baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
      targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
      alignedByFallback: Boolean(slot.alignedByFallback),
      resolver,
      basis,
      sameSourceGeneration,
    }),
  )

  const recordSlots = alignTopLevelFieldSlots({
    baseline: collectTopLevelDescriptors(baselineContextSchema, baselineValues, false),
    target: collectTopLevelDescriptors(targetContextSchema, targetValues, false),
    schemaDiff,
    producingPairMaps,
    coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
  })

  const pairedTargets = new Set<string>()
  const pairedBaselines = new Set<string>()
  const pairs: Array<{
    baseline: RecordBucket | null
    target: RecordBucket | null
    reason: 'recordId' | 'recordIdentity' | 'evidence' | 'order' | null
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

  // 2. Per-record recordIdentity alignment (R3-2 + R29-6 + R30-4 + R33-5): index identity candidates
  // by normalized value so unique 1-to-1 matches resolve in O(L + R) after source reprocessing,
  // while genuinely ambiguous connected components run exact maximum-cardinality, maximum-strength
  // bipartite matching (Successive Shortest Augmenting Path).
  const leftIdentityRecords = baseBuckets.records.filter(
    (r) => !pairedBaselines.has(r.recordId) && r.identityCandidates.length > 0,
  )
  const rightIdentityRecords = targetBuckets.records.filter(
    (r) => !pairedTargets.has(r.recordId) && r.identityCandidates.length > 0,
  )
  if (leftIdentityRecords.length > 0 && rightIdentityRecords.length > 0) {
    const L = leftIdentityRecords.length
    const R = rightIdentityRecords.length
    // R36-3: Filter each record's candidates to effective candidates that have at least one
    // compatible candidate signature on the opposite side before indexing, so a retired/unmatched
    // historical identity candidate (e.g. `shelf = "Y"` on one record) never disables the
    // homogeneous repeated-key fast path for the rest of the bucket.
    const candSigOf = (c: RecordIdentityCandidate) => `${c.revisionId ?? ''}\0${c.selectionId ?? ''}\0${c.fieldId}`
    const leftSigReps = new Map<string, RecordIdentityCandidate>()
    for (let i = 0; i < L; i += 1) {
      for (const c of leftIdentityRecords[i]!.identityCandidates) {
        const sig = candSigOf(c)
        if (!leftSigReps.has(sig)) leftSigReps.set(sig, c)
      }
    }
    const rightSigReps = new Map<string, RecordIdentityCandidate>()
    for (let j = 0; j < R; j += 1) {
      for (const c of rightIdentityRecords[j]!.identityCandidates) {
        const sig = candSigOf(c)
        if (!rightSigReps.has(sig)) rightSigReps.set(sig, c)
      }
    }
    const leftEffectiveSigs = new Set<string>()
    const rightEffectiveSigs = new Set<string>()
    for (const [lSig, lRep] of leftSigReps) {
      for (const [rSig, rRep] of rightSigReps) {
        if (areCandidatesCompatible(lRep, rRep)) {
          leftEffectiveSigs.add(lSig)
          rightEffectiveSigs.add(rSig)
        }
      }
    }
    const effectiveLeftCands: ReadonlyArray<readonly RecordIdentityCandidate[]> = leftIdentityRecords.map((rec) =>
      rec.identityCandidates.filter((c) => leftEffectiveSigs.has(candSigOf(c))),
    )
    const effectiveRightCands: ReadonlyArray<readonly RecordIdentityCandidate[]> = rightIdentityRecords.map((rec) =>
      rec.identityCandidates.filter((c) => rightEffectiveSigs.has(candSigOf(c))),
    )

    // Compress records with identical effective `(sig, key)` candidate multisets into weighted
    // profiles so repeated keys (even when mixed with multi-candidate records) collapse to tiny
    // components instead of building O(L * R) dense bipartite graphs.
    type IdentityProfile = {
      profileKey: string
      idxs: number[]
      cands: readonly RecordIdentityCandidate[]
      rep: RecordBucket
    }
    const buildProfiles = (
      records: readonly RecordBucket[],
      candsPerRec: ReadonlyArray<readonly RecordIdentityCandidate[]>,
    ): IdentityProfile[] => {
      const byKey = new Map<string, IdentityProfile>()
      const profiles: IdentityProfile[] = []
      for (let i = 0; i < records.length; i += 1) {
        const cands = candsPerRec[i]!
        if (cands.length === 0) continue
        const pKey =
          cands.length === 1
            ? `${candSigOf(cands[0]!)}\x02${cands[0]!.key}`
            : cands
                .map((c) => `${candSigOf(c)}\x02${c.key}`)
                .sort()
                .join('\x01')
        let prof = byKey.get(pKey)
        if (!prof) {
          prof = { profileKey: pKey, idxs: [], cands, rep: records[i]! }
          byKey.set(pKey, prof)
          profiles.push(prof)
        }
        prof.idxs.push(i)
      }
      return profiles
    }

    const leftProfiles = buildProfiles(leftIdentityRecords, effectiveLeftCands)
    const rightProfiles = buildProfiles(rightIdentityRecords, effectiveRightCands)
    const LP = leftProfiles.length
    const RP = rightProfiles.length

    const rightProfilesByKey = new Map<string, number[]>()
    for (let pj = 0; pj < RP; pj += 1) {
      const cands = rightProfiles[pj]!.cands
      if (cands.length === 1) {
        const key = cands[0]!.key
        let list = rightProfilesByKey.get(key)
        if (!list) {
          list = []
          rightProfilesByKey.set(key, list)
        }
        list.push(pj)
      } else {
        const seenKeys = new Set<string>()
        for (const c of cands) {
          if (seenKeys.has(c.key)) continue
          seenKeys.add(c.key)
          let list = rightProfilesByKey.get(c.key)
          if (!list) {
            list = []
            rightProfilesByKey.set(c.key, list)
          }
          list.push(pj)
        }
      }
    }

    type ProfileEdge = { pj: number; matches: number; signature: string }
    const leftProfAdj: ProfileEdge[][] = Array.from({ length: LP }, () => [])
    const rightProfAdj: number[][] = Array.from({ length: RP }, () => [])
    for (let pi = 0; pi < LP; pi += 1) {
      const prof = leftProfiles[pi]!
      const cands = prof.cands
      let candidatePjs: Iterable<number> | null = null
      if (cands.length === 1) {
        candidatePjs = rightProfilesByKey.get(cands[0]!.key) ?? null
      } else {
        const seenPjs = new Set<number>()
        for (const c of cands) {
          const list = rightProfilesByKey.get(c.key)
          if (!list) continue
          for (const pj of list) seenPjs.add(pj)
        }
        if (seenPjs.size > 0) candidatePjs = seenPjs
      }
      if (!candidatePjs) continue
      const scored: ProfileEdge[] = []
      for (const pj of candidatePjs) {
        const score = evaluateIdentityMatch(prof.rep, rightProfiles[pj]!.rep)
        if (score.matches > 0 && score.conflicts === 0) {
          scored.push({ pj, matches: score.matches, signature: score.signature })
        }
      }
      if (scored.length === 0) continue
      if (scored.length > 1) {
        scored.sort((a, b) => b.matches - a.matches || a.signature.localeCompare(b.signature) || a.pj - b.pj)
      }
      leftProfAdj[pi] = scored
      for (const s of scored) rightProfAdj[s.pj]!.push(pi)
    }

    const handledLeftProf = new Uint8Array(LP)
    const handledRightProf = new Uint8Array(RP)

    // Fast path: pair every isolated 1-to-1 profile pair directly (handles both unique 1-to-1 keys
    // AND repeated identical keys such as 450x "Unknown" in O(L + R) without building a flow graph).
    for (let pi = 0; pi < LP; pi += 1) {
      const edges = leftProfAdj[pi]!
      if (edges.length !== 1) continue
      const pj = edges[0]!.pj
      if (rightProfAdj[pj]!.length !== 1) continue
      handledLeftProf[pi] = 1
      handledRightProf[pj] = 1
      const lIdxs = leftProfiles[pi]!.idxs
      const rIdxs = rightProfiles[pj]!.idxs
      const count = Math.min(lIdxs.length, rIdxs.length)
      for (let k = 0; k < count; k += 1) {
        const bRec = leftIdentityRecords[lIdxs[k]!]!
        const tRec = rightIdentityRecords[rIdxs[k]!]!
        pairedBaselines.add(bRec.recordId)
        pairedTargets.add(tRec.recordId)
        pairs.push({ baseline: bRec, target: tRec, reason: 'recordIdentity' })
      }
    }

    // Solve remaining non-isolated profile components via exact min-cost max-flow using
    // O(E) DAG initial Johnson potentials + binary-heap Dijkstra + multi-unit bottleneck pushing.
    type FlowEdge = { to: number; rev: number; cap: number; initCap: number; cost: number; targetProfIdx?: number }
    for (let startPi = 0; startPi < LP; startPi += 1) {
      if (handledLeftProf[startPi] || leftProfAdj[startPi]!.length === 0) continue
      const compLeft: number[] = []
      const compRight: number[] = []
      const queueLeft: number[] = [startPi]
      const queueRight: number[] = []
      let qLeftHead = 0
      let qRightHead = 0
      handledLeftProf[startPi] = 1
      while (qLeftHead < queueLeft.length || qRightHead < queueRight.length) {
        while (qLeftHead < queueLeft.length) {
          const pi = queueLeft[qLeftHead++]!
          compLeft.push(pi)
          for (const e of leftProfAdj[pi]!) {
            if (!handledRightProf[e.pj]) {
              handledRightProf[e.pj] = 1
              queueRight.push(e.pj)
            }
          }
        }
        while (qRightHead < queueRight.length) {
          const pj = queueRight[qRightHead++]!
          compRight.push(pj)
          for (const pi of rightProfAdj[pj]!) {
            if (!handledLeftProf[pi]) {
              handledLeftProf[pi] = 1
              queueLeft.push(pi)
            }
          }
        }
      }
      // RF-1: Canonicalize ambiguous component orientation using side-independent profile + recordId
      // keys before solving so equal-cost identity assignments are 100% invariant under Forward/Swapped.
      const canonicalProfKey = (prof: IdentityProfile, recs: readonly RecordBucket[]): string =>
        `${prof.profileKey}\x03${prof.idxs.length}\x03${prof.idxs.map((idx) => recs[idx]!.recordId).join('\x04')}`
      const leftKeyByPi = new Map<number, string>()
      for (const pi of compLeft) leftKeyByPi.set(pi, canonicalProfKey(leftProfiles[pi]!, leftIdentityRecords))
      const rightKeyByPj = new Map<number, string>()
      for (const pj of compRight) rightKeyByPj.set(pj, canonicalProfKey(rightProfiles[pj]!, rightIdentityRecords))
      const cmpCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
      compLeft.sort((a, b) => cmpCodeUnit(leftKeyByPi.get(a)!, leftKeyByPi.get(b)!))
      compRight.sort((a, b) => cmpCodeUnit(rightKeyByPj.get(a)!, rightKeyByPj.get(b)!))
      const leftCompSig = compLeft.map((pi) => leftKeyByPi.get(pi)!).join('\x05')
      const rightCompSig = compRight.map((pj) => rightKeyByPj.get(pj)!).join('\x05')
      const flip = rightCompSig < leftCompSig

      const solverLeftProfs = flip
        ? compRight.map((pj) => rightProfiles[pj]!)
        : compLeft.map((pi) => leftProfiles[pi]!)
      const solverRightProfs = flip
        ? compLeft.map((pi) => leftProfiles[pi]!)
        : compRight.map((pj) => rightProfiles[pj]!)
      const solverLeftRecs = flip ? rightIdentityRecords : leftIdentityRecords
      const solverRightRecs = flip ? leftIdentityRecords : rightIdentityRecords
      const cL = solverLeftProfs.length
      const cR = solverRightProfs.length

      const compRightLocal = new Map<number, number>()
      for (let j = 0; j < compRight.length; j += 1) compRightLocal.set(compRight[j]!, j)

      type SolverAdjEdge = { localJ: number; matches: number; signature: string }
      const solverAdj: SolverAdjEdge[][] = Array.from({ length: cL }, () => [])
      for (let i = 0; i < compLeft.length; i += 1) {
        const globalPi = compLeft[i]!
        for (const s of leftProfAdj[globalPi]!) {
          const j = compRightLocal.get(s.pj)
          if (j === undefined) continue
          if (flip) {
            solverAdj[j]!.push({ localJ: i, matches: s.matches, signature: s.signature })
          } else {
            solverAdj[i]!.push({ localJ: j, matches: s.matches, signature: s.signature })
          }
        }
      }
      for (let li = 0; li < cL; li += 1) {
        const edges = solverAdj[li]!
        if (edges.length > 1) {
          edges.sort(
            (a, b) => b.matches - a.matches || cmpCodeUnit(a.signature, b.signature) || a.localJ - b.localJ,
          )
        }
      }

      const SOURCE = 0
      const SINK = cL + cR + 1
      const N = SINK + 1
      const graph: FlowEdge[][] = Array.from({ length: N }, () => [])
      const addEdge = (from: number, to: number, cap: number, cost: number, targetProfIdx?: number) => {
        const fwd: FlowEdge = {
          to,
          rev: graph[to]!.length,
          cap,
          initCap: cap,
          cost,
          ...(targetProfIdx !== undefined ? { targetProfIdx } : {}),
        }
        const bwd: FlowEdge = { to: from, rev: graph[from]!.length, cap: 0, initCap: 0, cost: -cost }
        graph[from]!.push(fwd)
        graph[to]!.push(bwd)
      }
      const pot = new Float64Array(N)
      for (let li = 0; li < cL; li += 1) {
        addEdge(SOURCE, 1 + li, solverLeftProfs[li]!.idxs.length, 0)
      }
      for (let rj = 0; rj < cR; rj += 1) {
        addEdge(1 + cL + rj, SINK, solverRightProfs[rj]!.idxs.length, 0)
      }
      let minSinkPot = 0
      for (let li = 0; li < cL; li += 1) {
        const capL = solverLeftProfs[li]!.idxs.length
        for (const s of solverAdj[li]!) {
          const cap = Math.min(capL, solverRightProfs[s.localJ]!.idxs.length)
          const cost = -s.matches
          addEdge(1 + li, 1 + cL + s.localJ, cap, cost, s.localJ)
          const rightNode = 1 + cL + s.localJ
          if (cost < pot[rightNode]!) {
            pot[rightNode] = cost
            if (cost < minSinkPot) minSinkPot = cost
          }
        }
      }
      pot[SINK] = minSinkPot

      const dist = new Float64Array(N)
      const prevNode = new Int32Array(N)
      const prevEdge = new Int32Array(N)
      const heapNodes: number[] = []
      const heapDists: number[] = []
      const pushHeap = (node: number, d: number) => {
        let idx = heapNodes.length
        heapNodes.push(node)
        heapDists.push(d)
        while (idx > 0) {
          const parent = (idx - 1) >> 1
          if (heapDists[parent]! <= d) break
          heapNodes[idx] = heapNodes[parent]!
          heapDists[idx] = heapDists[parent]!
          idx = parent
        }
        heapNodes[idx] = node
        heapDists[idx] = d
      }
      const popHeap = (): [number, number] => {
        const topNode = heapNodes[0]!
        const topDist = heapDists[0]!
        const lastNode = heapNodes.pop()!
        const lastDist = heapDists.pop()!
        const len = heapNodes.length
        if (len > 0) {
          let idx = 0
          while (true) {
            const left = idx * 2 + 1
            if (left >= len) break
            const right = left + 1
            const smallest = right < len && heapDists[right]! < heapDists[left]! ? right : left
            if (lastDist <= heapDists[smallest]!) break
            heapNodes[idx] = heapNodes[smallest]!
            heapDists[idx] = heapDists[smallest]!
            idx = smallest
          }
          heapNodes[idx] = lastNode
          heapDists[idx] = lastDist
        }
        return [topNode, topDist]
      }

      while (true) {
        dist.fill(Infinity)
        prevNode.fill(-1)
        prevEdge.fill(-1)
        dist[SOURCE] = 0
        heapNodes.length = 0
        heapDists.length = 0
        pushHeap(SOURCE, 0)
        while (heapNodes.length > 0) {
          const [u, du] = popHeap()
          if (du > dist[u]!) continue
          const edges = graph[u]!
          const pu = pot[u]!
          for (let ei = 0; ei < edges.length; ei += 1) {
            const e = edges[ei]!
            if (e.cap <= 0) continue
            const nd = du + e.cost + pu - pot[e.to]!
            if (nd < dist[e.to]!) {
              dist[e.to] = nd
              prevNode[e.to] = u
              prevEdge[e.to] = ei
              pushHeap(e.to, nd)
            }
          }
        }
        if (dist[SINK] === Infinity) break
        for (let v = 0; v < N; v += 1) {
          if (dist[v]! < Infinity) pot[v] = pot[v]! + dist[v]!
        }
        let delta = Infinity
        for (let v = SINK; v !== SOURCE; v = prevNode[v]!) {
          const cap = graph[prevNode[v]!]![prevEdge[v]!]!.cap
          if (cap < delta) delta = cap
        }
        for (let v = SINK; v !== SOURCE; v = prevNode[v]!) {
          const u = prevNode[v]!
          const ei = prevEdge[v]!
          const fwd = graph[u]![ei]!
          const bwd = graph[v]![fwd.rev]!
          fwd.cap -= delta
          bwd.cap += delta
        }
      }

      const leftCursor = new Int32Array(cL)
      const rightCursor = new Int32Array(cR)
      for (let li = 0; li < cL; li += 1) {
        const lIdxs = solverLeftProfs[li]!.idxs
        for (const e of graph[1 + li]!) {
          if (e.targetProfIdx === undefined) continue
          const flow = e.initCap - e.cap
          if (flow <= 0) continue
          const localJ = e.targetProfIdx
          const rIdxs = solverRightProfs[localJ]!.idxs
          for (let k = 0; k < flow; k += 1) {
            const sLRec = solverLeftRecs[lIdxs[leftCursor[li]++]!]!
            const sRRec = solverRightRecs[rIdxs[rightCursor[localJ]++]!]!
            const bRec = flip ? sRRec : sLRec
            const tRec = flip ? sLRec : sRRec
            pairedBaselines.add(bRec.recordId)
            pairedTargets.add(tRec.recordId)
            pairs.push({ baseline: bRec, target: tRec, reason: 'recordIdentity' })
          }
        }
      }
    }
  }

  // 3. Deterministic fallback (evidence / page / order) ONLY for record pairs without compatible identity fields
  // (so records with compatible identity fields that differ stay unmatched as earlier-only / later-only).
  // R34-5: Group unmatched records by their declared identity-field compatibility signature so
  // fallback eligibility is evaluated once per distinct signature pair instead of O(L * R).
  const canFallbackPair = (baseRec: RecordBucket, targetRec: RecordBucket): boolean =>
    !areRecordIdentityFieldsCompatible(baseRec, targetRec)

  const identitySignatureOf = (rec: RecordBucket): string => {
    if (rec.identityCandidates.length === 0) return ''
    if (rec.identityCandidates.length === 1) {
      const c = rec.identityCandidates[0]!
      return `${c.revisionId ?? ''}\0${c.selectionId ?? ''}\0${c.fieldId}`
    }
    return rec.identityCandidates
      .map((c) => `${c.revisionId ?? ''}\0${c.selectionId ?? ''}\0${c.fieldId}`)
      .sort()
      .join('\x01')
  }
  const unmatchedBaseBySig = new Map<string, RecordBucket[]>()
  for (const b of baseBuckets.records) {
    if (pairedBaselines.has(b.recordId)) continue
    const sig = identitySignatureOf(b)
    let list = unmatchedBaseBySig.get(sig)
    if (!list) {
      list = []
      unmatchedBaseBySig.set(sig, list)
    }
    list.push(b)
  }
  const unmatchedTargetBySig = new Map<string, RecordBucket[]>()
  for (const t of targetBuckets.records) {
    if (pairedTargets.has(t.recordId)) continue
    const sig = identitySignatureOf(t)
    let list = unmatchedTargetBySig.get(sig)
    if (!list) {
      list = []
      unmatchedTargetBySig.set(sig, list)
    }
    list.push(t)
  }
  const eligibleTargetSigsByBaseSig = new Map<string, string[]>()
  for (const [bSig, bList] of unmatchedBaseBySig) {
    const bRep = bList[0]!
    for (const [tSig, tList] of unmatchedTargetBySig) {
      if (canFallbackPair(bRep, tList[0]!)) {
        let targets = eligibleTargetSigsByBaseSig.get(bSig)
        if (!targets) {
          targets = []
          eligibleTargetSigsByBaseSig.set(bSig, targets)
        }
        targets.push(tSig)
      }
    }
  }

  if (eligibleTargetSigsByBaseSig.size > 0) {
    if (sameSourceGeneration === true) {
      // Exact O(N log N) greedy closest-index matcher across 1D sorted constant-score buckets
      // (doubly-linked lists + binary min-heap), replacing O(L * R) pairwise anchor/page scans.
      type IndexBucket = {
        primaryScore: number
        baseRecs: readonly RecordBucket[]
        targetRecs: readonly RecordBucket[]
      }
      type DllNode = {
        side: 0 | 1
        rec: RecordBucket
        primaryScore: number
        prev: DllNode | null
        next: DllNode | null
        removed: boolean
      }
      type PairHeapItem = {
        primaryScore: number
        distance: number
        baseNode: DllNode
        targetNode: DllNode
        baseIndex: number
        targetIndex: number
      }
      const matchClosestPairsByIndex = (buckets: readonly IndexBucket[]) => {
        if (buckets.length === 0) return
        const nodesByBase = new Map<RecordBucket, DllNode[]>()
        const nodesByTarget = new Map<RecordBucket, DllNode[]>()
        const heap: PairHeapItem[] = []
        const isBetter = (a: PairHeapItem, b: PairHeapItem): boolean => {
          if (a.primaryScore !== b.primaryScore) return a.primaryScore > b.primaryScore
          if (a.distance !== b.distance) return a.distance < b.distance
          if (a.baseIndex !== b.baseIndex) return a.baseIndex < b.baseIndex
          return a.targetIndex < b.targetIndex
        }
        const pushPair = (item: PairHeapItem) => {
          let idx = heap.length
          heap.push(item)
          while (idx > 0) {
            const parent = (idx - 1) >> 1
            if (!isBetter(item, heap[parent]!)) break
            heap[idx] = heap[parent]!
            idx = parent
          }
          heap[idx] = item
        }
        const popPair = (): PairHeapItem => {
          const top = heap[0]!
          const last = heap.pop()!
          const len = heap.length
          if (len > 0) {
            let idx = 0
            while (true) {
              const left = idx * 2 + 1
              if (left >= len) break
              const right = left + 1
              const bestChild = right < len && isBetter(heap[right]!, heap[left]!) ? right : left
              if (!isBetter(heap[bestChild]!, last)) break
              heap[idx] = heap[bestChild]!
              idx = bestChild
            }
            heap[idx] = last
          }
          return top
        }
        const maybePushAdjacent = (left: DllNode | null, right: DllNode | null) => {
          if (!left || !right || left.removed || right.removed || left.side === right.side) return
          const baseNode = left.side === 0 ? left : right
          const targetNode = left.side === 1 ? left : right
          pushPair({
            primaryScore: left.primaryScore,
            distance: Math.abs(baseNode.rec.index - targetNode.rec.index),
            baseNode,
            targetNode,
            baseIndex: baseNode.rec.index,
            targetIndex: targetNode.rec.index,
          })
        }
        const registerNode = (map: Map<RecordBucket, DllNode[]>, rec: RecordBucket, node: DllNode) => {
          let list = map.get(rec)
          if (!list) {
            list = []
            map.set(rec, list)
          }
          list.push(node)
        }
        for (const bucket of buckets) {
          const bRecs = bucket.baseRecs
          const tRecs = bucket.targetRecs
          if (bRecs.length === 0 || tRecs.length === 0) continue
          let bi = 0
          let ti = 0
          let prev: DllNode | null = null
          const appendNode = (side: 0 | 1, rec: RecordBucket) => {
            const node: DllNode = {
              side,
              rec,
              primaryScore: bucket.primaryScore,
              prev,
              next: null,
              removed: false,
            }
            if (prev) {
              prev.next = node
              maybePushAdjacent(prev, node)
            }
            prev = node
            registerNode(side === 0 ? nodesByBase : nodesByTarget, rec, node)
          }
          while (bi < bRecs.length && ti < tRecs.length) {
            const bIdx = bRecs[bi]!.index
            const tIdx = tRecs[ti]!.index
            if (bIdx < tIdx) {
              appendNode(0, bRecs[bi++]!)
            } else if (tIdx < bIdx) {
              appendNode(1, tRecs[ti++]!)
            } else {
              // Alternate equal-index baseline/target nodes so distance-0 pairs stay adjacent.
              appendNode(0, bRecs[bi++]!)
              appendNode(1, tRecs[ti++]!)
            }
          }
          while (bi < bRecs.length) appendNode(0, bRecs[bi++]!)
          while (ti < tRecs.length) appendNode(1, tRecs[ti++]!)
        }
        const unlinkNodes = (nodes: readonly DllNode[] | undefined) => {
          if (!nodes) return
          for (const node of nodes) {
            if (node.removed) continue
            node.removed = true
            const p = node.prev
            const n = node.next
            if (p) p.next = n
            if (n) n.prev = p
            node.prev = null
            node.next = null
            maybePushAdjacent(p, n)
          }
        }
        while (heap.length > 0) {
          const item = popPair()
          const bRec = item.baseNode.rec
          const tRec = item.targetNode.rec
          if (pairedBaselines.has(bRec.recordId) || pairedTargets.has(tRec.recordId)) continue
          pairedBaselines.add(bRec.recordId)
          pairedTargets.add(tRec.recordId)
          pairs.push({ baseline: bRec, target: tRec, reason: 'evidence' })
          unlinkNodes(nodesByBase.get(bRec))
          unlinkNodes(nodesByTarget.get(tRec))
        }
      }

      const eligibleTargetSigSetByBaseSig = new Map<string, Set<string>>()
      for (const [bSig, tSigs] of eligibleTargetSigsByBaseSig) {
        eligibleTargetSigSetByBaseSig.set(bSig, new Set(tSigs))
      }

      // Anchor fallback Phase A: pairs with `shared >= 2` via inverted index over multi-anchor records.
      const multiTargetsByAnchor = new Map<string, Array<{ rec: RecordBucket; sig: string }>>()
      for (const [tSig, tList] of unmatchedTargetBySig) {
        for (const tRec of tList) {
          if (pairedTargets.has(tRec.recordId) || tRec.anchorIds.size < 2) continue
          for (const anchor of tRec.anchorIds) {
            let bucket = multiTargetsByAnchor.get(anchor)
            if (!bucket) {
              bucket = []
              multiTargetsByAnchor.set(anchor, bucket)
            }
            bucket.push({ rec: tRec, sig: tSig })
          }
        }
      }
      if (multiTargetsByAnchor.size > 0) {
        const multiAnchorCandidates: Array<{
          base: RecordBucket
          target: RecordBucket
          shared: number
          jaccard: number
          distance: number
        }> = []
        for (const [bSig, eligibleSet] of eligibleTargetSigSetByBaseSig) {
          const bList = unmatchedBaseBySig.get(bSig)!
          for (const baseRecord of bList) {
            if (pairedBaselines.has(baseRecord.recordId) || baseRecord.anchorIds.size < 2) continue
            const sharedByTarget = new Map<RecordBucket, number>()
            for (const anchor of baseRecord.anchorIds) {
              const tEntries = multiTargetsByAnchor.get(anchor)
              if (!tEntries) continue
              for (const entry of tEntries) {
                if (!eligibleSet.has(entry.sig)) continue
                sharedByTarget.set(entry.rec, (sharedByTarget.get(entry.rec) ?? 0) + 1)
              }
            }
            for (const [targetRecord, shared] of sharedByTarget) {
              if (shared < 2) continue
              const union = baseRecord.anchorIds.size + targetRecord.anchorIds.size - shared
              multiAnchorCandidates.push({
                base: baseRecord,
                target: targetRecord,
                shared,
                jaccard: union > 0 ? shared / union : 0,
                distance: Math.abs(baseRecord.index - targetRecord.index),
              })
            }
          }
        }
        multiAnchorCandidates.sort(
          (a, b) =>
            b.shared - a.shared ||
            b.jaccard - a.jaccard ||
            a.distance - b.distance ||
            a.base.index - b.base.index ||
            a.target.index - b.target.index,
        )
        for (const candidate of multiAnchorCandidates) {
          if (pairedBaselines.has(candidate.base.recordId) || pairedTargets.has(candidate.target.recordId)) continue
          pairedBaselines.add(candidate.base.recordId)
          pairedTargets.add(candidate.target.recordId)
          pairs.push({ baseline: candidate.base, target: candidate.target, reason: 'evidence' })
        }
      }

      // Anchor fallback Phase B: all remaining anchor-sharing pairs have `shared === 1`, so Jaccard
      // `1 / (bSize + tSize - 1)` is constant per `(anchor, bSig, bSize, tSig, tSize)` bucket.
      const baseAnchorsBySigAnchorSize = new Map<string, Map<string, Map<number, RecordBucket[]>>>()
      for (const [bSig, bList] of unmatchedBaseBySig) {
        if (!eligibleTargetSigsByBaseSig.has(bSig)) continue
        for (const bRec of bList) {
          if (pairedBaselines.has(bRec.recordId) || bRec.anchorIds.size === 0) continue
          let byAnchor = baseAnchorsBySigAnchorSize.get(bSig)
          if (!byAnchor) {
            byAnchor = new Map()
            baseAnchorsBySigAnchorSize.set(bSig, byAnchor)
          }
          const bSize = bRec.anchorIds.size
          for (const anchor of bRec.anchorIds) {
            let bySize = byAnchor.get(anchor)
            if (!bySize) {
              bySize = new Map()
              byAnchor.set(anchor, bySize)
            }
            let recs = bySize.get(bSize)
            if (!recs) {
              recs = []
              bySize.set(bSize, recs)
            }
            recs.push(bRec)
          }
        }
      }
      const targetAnchorsBySigAnchorSize = new Map<string, Map<string, Map<number, RecordBucket[]>>>()
      for (const [tSig, tList] of unmatchedTargetBySig) {
        for (const tRec of tList) {
          if (pairedTargets.has(tRec.recordId) || tRec.anchorIds.size === 0) continue
          let byAnchor = targetAnchorsBySigAnchorSize.get(tSig)
          if (!byAnchor) {
            byAnchor = new Map()
            targetAnchorsBySigAnchorSize.set(tSig, byAnchor)
          }
          const tSize = tRec.anchorIds.size
          for (const anchor of tRec.anchorIds) {
            let bySize = byAnchor.get(anchor)
            if (!bySize) {
              bySize = new Map()
              byAnchor.set(anchor, bySize)
            }
            let recs = bySize.get(tSize)
            if (!recs) {
              recs = []
              bySize.set(tSize, recs)
            }
            recs.push(tRec)
          }
        }
      }
      const singleAnchorBuckets: IndexBucket[] = []
      for (const [bSig, tSigs] of eligibleTargetSigsByBaseSig) {
        const bByAnchor = baseAnchorsBySigAnchorSize.get(bSig)
        if (!bByAnchor) continue
        for (const tSig of tSigs) {
          const tByAnchor = targetAnchorsBySigAnchorSize.get(tSig)
          if (!tByAnchor) continue
          for (const [anchor, bBySize] of bByAnchor) {
            const tBySize = tByAnchor.get(anchor)
            if (!tBySize) continue
            for (const [bSize, bRecs] of bBySize) {
              for (const [tSize, tRecs] of tBySize) {
                const union = bSize + tSize - 1
                singleAnchorBuckets.push({
                  primaryScore: union > 0 ? 1 / union : 0,
                  baseRecs: bRecs,
                  targetRecs: tRecs,
                })
              }
            }
          }
        }
      }
      matchClosestPairsByIndex(singleAnchorBuckets)

      // Page fallback Phase A: pairs with `shared >= 2` via inverted index over multi-page records.
      const multiTargetsByPage = new Map<number, Array<{ rec: RecordBucket; sig: string }>>()
      for (const [tSig, tList] of unmatchedTargetBySig) {
        for (const tRec of tList) {
          if (pairedTargets.has(tRec.recordId) || tRec.pages.size < 2) continue
          for (const page of tRec.pages) {
            let bucket = multiTargetsByPage.get(page)
            if (!bucket) {
              bucket = []
              multiTargetsByPage.set(page, bucket)
            }
            bucket.push({ rec: tRec, sig: tSig })
          }
        }
      }
      if (multiTargetsByPage.size > 0) {
        const multiPageCandidates: Array<{
          base: RecordBucket
          target: RecordBucket
          shared: number
          distance: number
        }> = []
        for (const [bSig, eligibleSet] of eligibleTargetSigSetByBaseSig) {
          const bList = unmatchedBaseBySig.get(bSig)!
          for (const baseRecord of bList) {
            if (pairedBaselines.has(baseRecord.recordId) || baseRecord.pages.size < 2) continue
            const sharedByTarget = new Map<RecordBucket, number>()
            for (const page of baseRecord.pages) {
              const tEntries = multiTargetsByPage.get(page)
              if (!tEntries) continue
              for (const entry of tEntries) {
                if (!eligibleSet.has(entry.sig)) continue
                sharedByTarget.set(entry.rec, (sharedByTarget.get(entry.rec) ?? 0) + 1)
              }
            }
            for (const [targetRecord, shared] of sharedByTarget) {
              if (shared < 2) continue
              multiPageCandidates.push({
                base: baseRecord,
                target: targetRecord,
                shared,
                distance: Math.abs(baseRecord.index - targetRecord.index),
              })
            }
          }
        }
        multiPageCandidates.sort(
          (a, b) =>
            b.shared - a.shared ||
            a.distance - b.distance ||
            a.base.index - b.base.index ||
            a.target.index - b.target.index,
        )
        for (const candidate of multiPageCandidates) {
          if (pairedBaselines.has(candidate.base.recordId) || pairedTargets.has(candidate.target.recordId)) continue
          pairedBaselines.add(candidate.base.recordId)
          pairedTargets.add(candidate.target.recordId)
          pairs.push({ baseline: candidate.base, target: candidate.target, reason: 'evidence' })
        }
      }

      // Page fallback Phase B: all remaining page-sharing pairs have `shared === 1`, solved in O(N log N).
      const basePagesBySigAndPage = new Map<string, Map<number, RecordBucket[]>>()
      for (const [bSig, bList] of unmatchedBaseBySig) {
        if (!eligibleTargetSigsByBaseSig.has(bSig)) continue
        for (const bRec of bList) {
          if (pairedBaselines.has(bRec.recordId) || bRec.pages.size === 0) continue
          let byPage = basePagesBySigAndPage.get(bSig)
          if (!byPage) {
            byPage = new Map()
            basePagesBySigAndPage.set(bSig, byPage)
          }
          for (const page of bRec.pages) {
            let recs = byPage.get(page)
            if (!recs) {
              recs = []
              byPage.set(page, recs)
            }
            recs.push(bRec)
          }
        }
      }
      const targetPagesBySigAndPage = new Map<string, Map<number, RecordBucket[]>>()
      for (const [tSig, tList] of unmatchedTargetBySig) {
        for (const tRec of tList) {
          if (pairedTargets.has(tRec.recordId) || tRec.pages.size === 0) continue
          let byPage = targetPagesBySigAndPage.get(tSig)
          if (!byPage) {
            byPage = new Map()
            targetPagesBySigAndPage.set(tSig, byPage)
          }
          for (const page of tRec.pages) {
            let recs = byPage.get(page)
            if (!recs) {
              recs = []
              byPage.set(page, recs)
            }
            recs.push(tRec)
          }
        }
      }
      const singlePageBuckets: IndexBucket[] = []
      for (const [bSig, tSigs] of eligibleTargetSigsByBaseSig) {
        const bByPage = basePagesBySigAndPage.get(bSig)
        if (!bByPage) continue
        for (const tSig of tSigs) {
          const tByPage = targetPagesBySigAndPage.get(tSig)
          if (!tByPage) continue
          for (const [page, bRecs] of bByPage) {
            const tRecs = tByPage.get(page)
            if (!tRecs) continue
            singlePageBuckets.push({ primaryScore: 1, baseRecs: bRecs, targetRecs: tRecs })
          }
        }
      }
      matchClosestPairsByIndex(singlePageBuckets)
    }

    const nextCursorByTargetSig = new Map<string, number>()
    for (const tSig of unmatchedTargetBySig.keys()) nextCursorByTargetSig.set(tSig, 0)
    const nextAvailableTarget = (tSig: string): RecordBucket | null => {
      const list = unmatchedTargetBySig.get(tSig)!
      let cursor = nextCursorByTargetSig.get(tSig) ?? 0
      while (cursor < list.length && pairedTargets.has(list[cursor]!.recordId)) cursor += 1
      nextCursorByTargetSig.set(tSig, cursor)
      return cursor < list.length ? list[cursor]! : null
    }
    const baseSigByRecordId = new Map<string, string>()
    for (const [bSig, bList] of unmatchedBaseBySig) {
      if (!eligibleTargetSigsByBaseSig.has(bSig)) continue
      for (const rec of bList) baseSigByRecordId.set(rec.recordId, bSig)
    }
    for (const baseRecord of baseBuckets.records) {
      if (pairedBaselines.has(baseRecord.recordId)) continue
      const bSig = baseSigByRecordId.get(baseRecord.recordId)
      if (bSig === undefined) continue
      const tSigs = eligibleTargetSigsByBaseSig.get(bSig)!
      let bestTarget: RecordBucket | null = null
      for (const tSig of tSigs) {
        const candidate = nextAvailableTarget(tSig)
        if (candidate && (!bestTarget || candidate.index < bestTarget.index)) {
          bestTarget = candidate
        }
      }
      if (!bestTarget) continue
      pairedBaselines.add(baseRecord.recordId)
      pairedTargets.add(bestTarget.recordId)
      pairs.push({ baseline: baseRecord, target: bestTarget, reason: 'order' })
    }

    pairs.sort(
      (a, b) =>
        (a.target?.index ?? Number.MAX_SAFE_INTEGER) - (b.target?.index ?? Number.MAX_SAFE_INTEGER) ||
        (a.baseline?.index ?? Number.MAX_SAFE_INTEGER) - (b.baseline?.index ?? Number.MAX_SAFE_INTEGER),
    )
  }

  // 4. Remaining unmatched records in reading order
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
    // R4-1, R6-1, R6-5: Align each record using its own descriptors, suppressing context placeholders already
    // represented by a retained value and validating mappings strictly against each field's producing revision pair.
    const baseRecValues = pair.baseline ? [...pair.baseline.values.values()] : []
    const targetRecValues = pair.target ? [...pair.target.values.values()] : []
    const pairRecordSlots =
      pair.baseline && pair.target
        ? alignTopLevelFieldSlots({
            baseline: collectTopLevelDescriptors(
              baselineContextSchema,
              baseRecValues,
              false,
              coveredContextNodeIdsFor(baselineContext, baseRecValues),
            ),
            target: collectTopLevelDescriptors(
              targetContextSchema,
              targetRecValues,
              false,
              coveredContextNodeIdsFor(targetContext, targetRecValues),
            ),
            schemaDiff,
            producingPairMaps,
            coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
          })
        // R9-2 + R10-1: Exclude record slots that have no actual DurableValue on either side of this record
        // (including retained older Catalog records missing newly-added schema fields) so nonexistent or unread
        // schema-only slots never generate phantom `added`/`removed` value rows. Schema edits remain in revision diffs.
        : pair.baseline
          ? alignTopLevelFieldSlots({
              baseline: collectTopLevelDescriptors(
                baselineContextSchema,
                baseRecValues,
                false,
                coveredContextNodeIdsFor(baselineContext, baseRecValues),
              ),
              target: collectTopLevelDescriptors(targetContextSchema, [], false),
              schemaDiff,
              producingPairMaps,
              coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
            })
          : pair.target
            ? alignTopLevelFieldSlots({
                baseline: collectTopLevelDescriptors(baselineContextSchema, [], false),
                target: collectTopLevelDescriptors(
                  targetContextSchema,
                  targetRecValues,
                  false,
                  coveredContextNodeIdsFor(targetContext, targetRecValues),
                ),
                schemaDiff,
                producingPairMaps,
                coexistAsDistinctFields: transitiveGraph.coexistAsDistinctFields,
              })
            : recordSlots
    const activeRecordSlots = pairRecordSlots.filter(
      (slot) =>
        (slot.baselineFieldId !== null && Boolean(pair.baseline?.values.has(slot.baselineFieldId))) ||
        (slot.targetFieldId !== null && Boolean(pair.target?.values.has(slot.targetFieldId))),
    )
    const rows = activeRecordSlots.map((slot) =>
      compareRow({
        key: `${recordKey}:${slot.fieldId}`,
        fieldId: slot.fieldId,
        baselineFieldId: slot.baselineFieldId,
        targetFieldId: slot.targetFieldId,
        recordKey,
        baselineValue: slot.baselineFieldId ? (pair.baseline?.values.get(slot.baselineFieldId) ?? null) : null,
        targetValue: slot.targetFieldId ? (pair.target?.values.get(slot.targetFieldId) ?? null) : null,
        baselineSchemaNode: slot.baselineFieldId ? baselineNodeMap.get(slot.baselineFieldId) : undefined,
        targetSchemaNode: slot.targetFieldId ? targetNodeMap.get(slot.targetFieldId) : undefined,
        alignedByFallback: Boolean(slot.alignedByFallback),
        resolver,
        basis,
        sameSourceGeneration,
      }),
    )
    return {
      key: recordKey,
      label,
      alignment,
      matchReason: pair.reason,
      rows,
      changedCount: rows.filter((row) => row.status !== 'unchanged' && row.status !== 'unreadable').length,
    }
  })

  const allRows = [...documentRows, ...records.flatMap((r) => r.rows)]
  const matched = records.filter((r) => r.alignment === 'matched').length
  const onlyBaseline = records.filter((r) => r.alignment === 'only-in-baseline').length
  const onlyTarget = records.filter((r) => r.alignment === 'only-in-target').length

  return {
    basis,
    strategy,
    incompatibleStrategies: null,
    schemaDiff,
    revisionPairDiffs: pairDiffEntries,
    producingRevisions: {
      baseline: baselineProducing,
      target: targetProducing,
    },
    unresolvedRevisionIds: [...unresolvedSet],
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

export type TransitiveFieldGraph = {
  /**
   * Resolves the verified field mapping between two revisions, preserving authoritative direct mappings
   * (rejecting inferred different-ID name matches when both IDs coexisted in any participating revision)
   * and adding multi-hop scope-compatible transitive bridges ONLY when the full connected equivalence
   * component is unambiguous.
   */
  mapBetween(fromRevId: string, toRevId: string): ReadonlyMap<string, string> | null
  /**
   * R30-3: Returns ONLY validated nested-descendant transitive mappings (`parentId !== null` on both
   * sides beneath aligned parents) so `diffSchemaRevisions` produces authoritative `revisionPairDiffs`
   * matching composite row classification without altering top-level transitive-bridge semantics.
   */
  mapNestedOnlyBetween(fromRevId: string, toRevId: string): ReadonlyMap<string, string> | null
  /** True when two distinct field IDs coexisted (top-level or nested, any scope) in any participating revision. */
  coexistAsDistinctFields(idA: string, idB: string): boolean
  /**
   * R27-3: Returns a deterministic canonical representative `{ fieldId, name }` for the unambiguous
   * equivalence component containing `(revId, fieldId)` when neither snapshot context retains the field.
   */
  representativeFor(revId: string, fieldId: string): { fieldId: string; name: string } | null
}

function collectNodeIdsInto(nodes: readonly SchemaNode[] | undefined, bucket: Set<string>): void {
  if (!nodes) return
  for (const n of nodes) {
    if (n.id) bucket.add(n.id)
    if (n.children) collectNodeIdsInto(n.children, bucket)
  }
}

/**
 * R28-1 + R28-2: Builds a coexistence predicate from both resolved schema definitions and observed
 * producing `value.node` trees grouped by immutable `schemaRevisionId`. Two distinct field IDs that
 * appeared together in any participating revision can never be equated by name fallback or aliasing.
 */
export function buildCoexistenceChecker(options: {
  defsById?: ReadonlyMap<string, SchemaDefinitionLike>
  observedNodesByRev?: ReadonlyMap<string, readonly SchemaNode[]>
}): (idA: string, idB: string) => boolean {
  const allIdsByRev = new Map<string, Set<string>>()
  const bucketFor = (revId: string): Set<string> => {
    let bucket = allIdsByRev.get(revId)
    if (!bucket) {
      bucket = new Set<string>()
      allIdsByRev.set(revId, bucket)
    }
    return bucket
  }
  if (options.defsById) {
    for (const [revId, def] of options.defsById) {
      collectNodeIdsInto(def.schemaNodes, bucketFor(revId))
    }
  }
  if (options.observedNodesByRev) {
    for (const [revId, nodes] of options.observedNodesByRev) {
      collectNodeIdsInto(nodes, bucketFor(revId))
    }
  }
  const revsByFieldId = new Map<string, Set<string>>()
  for (const [revId, revSet] of allIdsByRev) {
    for (const fieldId of revSet) {
      let revs = revsByFieldId.get(fieldId)
      if (!revs) {
        revs = new Set<string>()
        revsByFieldId.set(fieldId, revs)
      }
      revs.add(revId)
    }
  }
  return (idA: string, idB: string): boolean => {
    if (!idA || !idB || idA === idB) return false
    const revsA = revsByFieldId.get(idA)
    const revsB = revsByFieldId.get(idB)
    if (!revsA || !revsB) return false
    const [smaller, larger] = revsA.size <= revsB.size ? [revsA, revsB] : [revsB, revsA]
    for (const revId of smaller) {
      if (larger.has(revId)) return true
    }
    return false
  }
}

/**
 * R22-1 + R22-2: Shared cycle-safe multi-hop transitive field-mapping graph across resolved revisions.
 * Builds the complete symmetric top-level equivalence graph before filtering ambiguity so competing
 * endpoints (e.g. A -> {C, D}, B -> {D}) are rejected identically in both directions.
 */
export function buildTransitiveFieldGraph(options: {
  defsById: ReadonlyMap<string, SchemaDefinitionLike>
  extraNestedDefsById?: ReadonlyMap<string, SchemaDefinitionLike> | null
  observedNodesByRev?: ReadonlyMap<string, readonly SchemaNode[]>
  extraCoexistAsDistinctFields?: ((idA: string, idB: string) => boolean) | null
  directBeforeToAfter: (aId: string, bId: string) => ReadonlyMap<string, string> | null
  normalizeScope?: boolean
}): TransitiveFieldGraph {
  const {
    defsById,
    extraNestedDefsById = null,
    observedNodesByRev,
    extraCoexistAsDistinctFields = null,
    directBeforeToAfter,
    normalizeScope = false,
  } = options
  const revIds = [...defsById.keys()].sort()
  const topScopeByRev = new Map<string, Map<string, string>>()
  const topNameByRev = new Map<string, Map<string, string>>()
  const parentIdByRev = new Map<string, Map<string, string | null>>()
  // R25-1 + R26-2 + R28-2 + R29-4: Collect EVERY node ID (top-level + nested descendants, across ALL scopes)
  // per participating revision — including observed nodes when a revision's full definition is
  // unavailable — so cross-scope, nested, or unresolved-revision coexistence rejects false bridges.
  const allIdsByRev = new Map<string, Set<string>>()
  const bucketFor = (revId: string): Set<string> => {
    let bucket = allIdsByRev.get(revId)
    if (!bucket) {
      bucket = new Set<string>()
      allIdsByRev.set(revId, bucket)
    }
    return bucket
  }
  const collectParentLinks = (
    nodes: readonly SchemaNode[] | undefined,
    parentId: string | null,
    parents: Map<string, string | null>,
    bucket: Set<string>,
  ) => {
    if (!nodes) return
    for (const n of nodes) {
      if (n.id) {
        parents.set(n.id, parentId)
        bucket.add(n.id)
      }
      if (n.children) collectParentLinks(n.children, n.id, parents, bucket)
    }
  }
  for (const revId of revIds) {
    const def = defsById.get(revId)!
    const scopes = new Map<string, string>()
    const names = new Map<string, string>()
    const parents = new Map<string, string | null>()
    const revBucket = bucketFor(revId)
    for (const node of def.schemaNodes) {
      const scope = normalizeScope ? 'all' : node.valueSource ? 'doc' : 'rec'
      scopes.set(node.id, scope)
      names.set(node.id, node.name)
      parents.set(node.id, null)
      revBucket.add(node.id)
      if (node.children) collectParentLinks(node.children, node.id, parents, revBucket)
    }
    topScopeByRev.set(revId, scopes)
    topNameByRev.set(revId, names)
    parentIdByRev.set(revId, parents)
  }
  const nestedRevSet = new Set(revIds)
  if (extraNestedDefsById) {
    for (const [revId, def] of extraNestedDefsById) {
      nestedRevSet.add(revId)
      if (defsById.has(revId)) continue
      const parents = new Map<string, string | null>()
      const revBucket = bucketFor(revId)
      for (const node of def.schemaNodes) {
        parents.set(node.id, null)
        revBucket.add(node.id)
        if (node.children) collectParentLinks(node.children, node.id, parents, revBucket)
      }
      parentIdByRev.set(revId, parents)
    }
  }
  const nestedRevIds = [...nestedRevSet].sort()
  if (observedNodesByRev) {
    for (const [revId, nodes] of observedNodesByRev) {
      collectNodeIdsInto(nodes, bucketFor(revId))
    }
  }

  const coexistAsDistinctFields = (idA: string, idB: string): boolean => {
    if (!idA || !idB || idA === idB) return false
    if (extraCoexistAsDistinctFields?.(idA, idB)) return true
    for (const revSet of allIdsByRev.values()) {
      if (revSet.has(idA) && revSet.has(idB)) return true
    }
    return false
  }

  const adj = new Map<string, Set<string>>()
  const nestedAdj = new Map<string, Set<string>>()
  const linkGraph = (graph: Map<string, Set<string>>, k1: string, k2: string) => {
    let s1 = graph.get(k1)
    if (!s1) {
      s1 = new Set()
      graph.set(k1, s1)
    }
    s1.add(k2)
    let s2 = graph.get(k2)
    if (!s2) {
      s2 = new Set()
      graph.set(k2, s2)
    }
    s2.add(k1)
  }

  for (let i = 0; i < nestedRevIds.length; i += 1) {
    const rA = nestedRevIds[i]!
    const scopeA = topScopeByRev.get(rA)
    const parentsA = parentIdByRev.get(rA)!
    for (let j = i + 1; j < nestedRevIds.length; j += 1) {
      const rB = nestedRevIds[j]!
      const scopeB = topScopeByRev.get(rB)
      const parentsB = parentIdByRev.get(rB)!
      const allowTopLevel = Boolean(scopeA && scopeB)
      const recordEdge = (uId: string, vId: string) => {
        if (uId !== vId && coexistAsDistinctFields(uId, vId)) return
        if (allowTopLevel) {
          const sA = scopeA!.get(uId)
          const sB = scopeB!.get(vId)
          if (sA && sB && sA === sB) {
            linkGraph(adj, `${rA}\0${sA}\0${uId}`, `${rB}\0${sB}\0${vId}`)
            return
          }
        }
        // R29-5: Link nested descendants (both having non-null parents) in a parallel transitive
        // graph so renamed + regenerated children under aligned parents stay aligned across hops.
        const pA = parentsA.get(uId)
        const pB = parentsB.get(vId)
        if (pA !== null && pA !== undefined && pB !== null && pB !== undefined) {
          linkGraph(nestedAdj, `${rA}\0${uId}`, `${rB}\0${vId}`)
        }
      }
      const mAB = directBeforeToAfter(rA, rB)
      if (mAB) {
        for (const [uId, vId] of mAB) recordEdge(uId, vId)
      }
      const mBA = directBeforeToAfter(rB, rA)
      if (mBA) {
        for (const [vId, uId] of mBA) recordEdge(uId, vId)
      }
    }
  }

  type Vertex = { revId: string; scope: string; fieldId: string }
  const parseKey = (key: string): Vertex => {
    const first = key.indexOf('\0')
    const second = key.indexOf('\0', first + 1)
    return {
      revId: key.slice(0, first),
      scope: key.slice(first + 1, second),
      fieldId: key.slice(second + 1),
    }
  }

  const visited = new Set<string>()
  const components: Vertex[][] = []
  const componentByRev = new Map<string, Array<Map<string, Vertex>>>()
  for (const startKey of adj.keys()) {
    if (visited.has(startKey)) continue
    const comp: Vertex[] = []
    const queue = [startKey]
    let qHead = 0
    visited.add(startKey)
    while (qHead < queue.length) {
      const cur = queue[qHead++]!
      comp.push(parseKey(cur))
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next)
          queue.push(next)
        }
      }
    }
    // R24-1 + R25-1 + R26-2: Reject inferred transitive bridges through any connected component
    // containing multiple distinct fields that coexisted in ANY participating revision (across all
    // scopes and nested descendants), proving they were distinct fields.
    const seenRevScope = new Map<string, string>()
    const compFieldIds = new Set<string>()
    let unambiguous = true
    for (const v of comp) {
      compFieldIds.add(v.fieldId)
      const rsKey = `${v.revId}\0${v.scope}`
      const existing = seenRevScope.get(rsKey)
      if (existing !== undefined && existing !== v.fieldId) {
        unambiguous = false
        break
      }
      seenRevScope.set(rsKey, v.fieldId)
    }
    if (unambiguous && compFieldIds.size > 1) {
      const idList = [...compFieldIds]
      for (let a = 0; a < idList.length && unambiguous; a += 1) {
        for (let b = a + 1; b < idList.length; b += 1) {
          if (coexistAsDistinctFields(idList[a]!, idList[b]!)) {
            unambiguous = false
            break
          }
        }
      }
    }
    if (unambiguous) {
      components.push(comp)
      const byRev = new Map<string, Vertex>()
      const dupRevs = new Set<string>()
      for (const v of comp) {
        if (byRev.has(v.revId)) dupRevs.add(v.revId)
        else byRev.set(v.revId, v)
      }
      for (const dup of dupRevs) byRev.delete(dup)
      for (const revId of byRev.keys()) {
        let list = componentByRev.get(revId)
        if (!list) {
          list = []
          componentByRev.set(revId, list)
        }
        list.push(byRev)
      }
    }
  }

  // R29-5: Extract unambiguous connected components for nested descendants too, enforcing the
  // same per-revision uniqueness and coexistence exclusions before top-down parent-aligned application.
  type NestedVertex = { revId: string; fieldId: string }
  const parseNestedKey = (key: string): NestedVertex => {
    const sep = key.indexOf('\0')
    return { revId: key.slice(0, sep), fieldId: key.slice(sep + 1) }
  }
  const visitedNested = new Set<string>()
  const nestedComponentMaps: Array<Map<string, string>> = []
  for (const startKey of nestedAdj.keys()) {
    if (visitedNested.has(startKey)) continue
    const comp: NestedVertex[] = []
    const queue = [startKey]
    let qHead = 0
    visitedNested.add(startKey)
    while (qHead < queue.length) {
      const cur = queue[qHead++]!
      comp.push(parseNestedKey(cur))
      for (const next of nestedAdj.get(cur) ?? []) {
        if (!visitedNested.has(next)) {
          visitedNested.add(next)
          queue.push(next)
        }
      }
    }
    const seenRev = new Map<string, string>()
    const compFieldIds = new Set<string>()
    let unambiguous = true
    for (const v of comp) {
      compFieldIds.add(v.fieldId)
      const existing = seenRev.get(v.revId)
      if (existing !== undefined && existing !== v.fieldId) {
        unambiguous = false
        break
      }
      seenRev.set(v.revId, v.fieldId)
    }
    if (unambiguous && compFieldIds.size > 1) {
      const idList = [...compFieldIds]
      for (let a = 0; a < idList.length && unambiguous; a += 1) {
        for (let b = a + 1; b < idList.length; b += 1) {
          if (coexistAsDistinctFields(idList[a]!, idList[b]!)) {
            unambiguous = false
            break
          }
        }
      }
    }
    if (unambiguous) nestedComponentMaps.push(seenRev)
  }

  const repByVertexKey = new Map<string, { fieldId: string; name: string }>()
  for (const comp of components) {
    const sorted = [...comp].sort(
      (a, b) => a.fieldId.localeCompare(b.fieldId) || a.revId.localeCompare(b.revId),
    )
    const best = sorted[0]
    if (!best) continue
    const rep = {
      fieldId: best.fieldId,
      name: topNameByRev.get(best.revId)?.get(best.fieldId) ?? best.fieldId,
    }
    for (const v of comp) {
      repByVertexKey.set(`${v.revId}\0${v.scope}\0${v.fieldId}`, rep)
    }
  }

  const pairCache = new Map<string, ReadonlyMap<string, string> | null>()
  const nestedOnlyCache = new Map<string, ReadonlyMap<string, string> | null>()
  const applyNestedComponents = (
    fromRevId: string,
    toRevId: string,
    result: Map<string, string>,
    claimedLeft: Set<string>,
    claimedRight: Set<string>,
  ) => {
    // R29-5: Apply nested descendant transitive mappings top-down only beneath already-aligned
    // parents, indexed by left-parent ID so multi-level trees resolve in O(C) without rescanning.
    const fromParents = parentIdByRev.get(fromRevId)
    const toParents = parentIdByRev.get(toRevId)
    if (!fromParents || !toParents || nestedComponentMaps.length === 0) return
    const pendingByLeftParent = new Map<string, Array<{ lId: string; rId: string; rParent: string }>>()
    for (const byRev of nestedComponentMaps) {
      const lId = byRev.get(fromRevId)
      const rId = byRev.get(toRevId)
      if (!lId || !rId) continue
      if (result.has(lId) || claimedLeft.has(lId) || claimedRight.has(rId)) continue
      if (lId !== rId && coexistAsDistinctFields(lId, rId)) continue
      const lParent = fromParents.get(lId)
      const rParent = toParents.get(rId)
      if (!lParent || !rParent) continue
      let list = pendingByLeftParent.get(lParent)
      if (!list) {
        list = []
        pendingByLeftParent.set(lParent, list)
      }
      list.push({ lId, rId, rParent })
    }
    if (pendingByLeftParent.size === 0) return
    const readyParents = [...result.keys()]
    let head = 0
    while (head < readyParents.length) {
      const lParent = readyParents[head++]!
      const mappedRParent = result.get(lParent)
      if (!mappedRParent) continue
      const candidates = pendingByLeftParent.get(lParent)
      if (!candidates) continue
      for (const { lId, rId, rParent } of candidates) {
        if (rParent !== mappedRParent) continue
        if (result.has(lId) || claimedLeft.has(lId) || claimedRight.has(rId)) continue
        result.set(lId, rId)
        claimedLeft.add(lId)
        claimedRight.add(rId)
        readyParents.push(lId)
      }
    }
  }
  const seedDirectMap = (fromRevId: string, toRevId: string) => {
    const direct = directBeforeToAfter(fromRevId, toRevId)
    // R27-2: Filter out inferred different-ID direct mappings whose endpoints coexisted as distinct
    // fields in another participating revision, while preserving all authoritative stable-ID mappings.
    const result = new Map<string, string>()
    for (const [uId, vId] of direct ?? []) {
      if (uId !== vId && coexistAsDistinctFields(uId, vId)) continue
      result.set(uId, vId)
    }
    const claimedLeft = new Set<string>()
    const claimedRight = new Set<string>()
    // R23-1: Reserve every directly mapped endpoint independently (including mappings involving nested
    // nodes such as a reparented field A -> publication.A) so transitive bridges can never overwrite an
    // authoritative direct mapping with an unrelated top-level replacement field.
    for (const [uId, vId] of result) {
      claimedLeft.add(uId)
      claimedRight.add(vId)
    }
    return { result, claimedLeft, claimedRight }
  }
  const mapBetweenImpl = (fromRevId: string, toRevId: string): ReadonlyMap<string, string> | null => {
      const cacheKey = `${fromRevId}::${toRevId}`
      if (pairCache.has(cacheKey)) return pairCache.get(cacheKey)!
      const fromDef = defsById.get(fromRevId)
      const toDef = defsById.get(toRevId)
      if (!fromDef || !toDef) {
        pairCache.set(cacheKey, null)
        return null
      }
      if (fromRevId === toRevId) {
        const identity = new Map<string, string>()
        for (const node of fromDef.schemaNodes) identity.set(node.id, node.id)
        pairCache.set(cacheKey, identity)
        return identity
      }
      const { result, claimedLeft, claimedRight } = seedDirectMap(fromRevId, toRevId)
      for (const byRev of componentByRev.get(fromRevId) ?? []) {
        const l = byRev.get(fromRevId)
        const r = byRev.get(toRevId)
        if (
          l &&
          r &&
          l.scope === r.scope &&
          !result.has(l.fieldId) &&
          !claimedLeft.has(l.fieldId) &&
          !claimedRight.has(r.fieldId)
        ) {
          result.set(l.fieldId, r.fieldId)
          claimedLeft.add(l.fieldId)
          claimedRight.add(r.fieldId)
        }
      }
      applyNestedComponents(fromRevId, toRevId, result, claimedLeft, claimedRight)
      pairCache.set(cacheKey, result)
      return result
  }
  return {
    coexistAsDistinctFields,
    representativeFor(revId: string, fieldId: string): { fieldId: string; name: string } | null {
      const scope = topScopeByRev.get(revId)?.get(fieldId)
      if (!scope) return null
      return repByVertexKey.get(`${revId}\0${scope}\0${fieldId}`) ?? null
    },
    mapBetween: mapBetweenImpl,
    mapNestedOnlyBetween(fromRevId: string, toRevId: string): ReadonlyMap<string, string> | null {
      const cacheKey = `${fromRevId}::${toRevId}`
      if (nestedOnlyCache.has(cacheKey)) return nestedOnlyCache.get(cacheKey)!
      const fromDef = defsById.get(fromRevId) ?? extraNestedDefsById?.get(fromRevId)
      const toDef = defsById.get(toRevId) ?? extraNestedDefsById?.get(toRevId)
      const fromParents = parentIdByRev.get(fromRevId)
      const toParents = parentIdByRev.get(toRevId)
      if (!fromDef || !toDef || !fromParents || !toParents) {
        nestedOnlyCache.set(cacheKey, null)
        return null
      }
      if (fromRevId === toRevId) {
        const empty = new Map<string, string>()
        nestedOnlyCache.set(cacheKey, empty)
        return empty
      }
      // R31-3: Compute nested-only mappings from direct pair alignment + nested transitive components
      // (independent of document-local top-level components) so per-document diffs, batch schema diffs,
      // and client DTO hydration produce identical nested mappings for any shared revision universe.
      const { result, claimedLeft, claimedRight } = seedDirectMap(fromRevId, toRevId)
      applyNestedComponents(fromRevId, toRevId, result, claimedLeft, claimedRight)
      const nested = new Map<string, string>()
      for (const [uId, vId] of result) {
        const lParent = fromParents.get(uId)
        const rParent = toParents.get(vId)
        if (lParent !== null && lParent !== undefined && rParent !== null && rParent !== undefined) {
          nested.set(uId, vId)
        }
      }
      nestedOnlyCache.set(cacheKey, nested)
      return nested
    },
  }
}

/**
 * R20-5 + R21-2: Shared predicate for whether a compared row's template relation is unavailable,
 * including `no-producers` rows (e.g. unprocessed/failed on both sides) whose export label is
 * `'Unavailable'`, while excluding schema-only added/removed rows that carry a verified template delta.
 */
export function isRowRelationUnavailable(row: ComparedFieldRow): boolean {
  if (row.producerComparison.kind === 'no-producers') {
    return row.status !== 'added' && row.status !== 'removed'
  }
  return (
    row.cause === 'unknown' ||
    row.templateRelation === 'unknown' ||
    row.fieldRelation === 'unknown'
  )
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
  let unreadable = 0
  let definitionOnlyDiff = 0
  let unknownRelation = 0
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
      case 'unreadable':
        unreadable += 1
        break
    }
    if (row.decisionDiffers) decisionsDiffer += 1
    // R20-5 + R21-2: Count every row whose template or field relation is unavailable (including
    // `no-producers` unprocessed rows) using the shared predicate so Summary matches Comparison sheet.
    if (isRowRelationUnavailable(row)) {
      unknownRelation += 1
    }
    if (row.cause !== 'unknown' && row.cause !== 'same-template') {
      templateAffected += 1
      if (row.status === 'unchanged') definitionOnlyDiff += 1
    } else if (row.cause === 'same-template' && row.status !== 'unchanged' && row.status !== 'unreadable') {
      sameTemplateDrift += 1
    }
  }

  return {
    total: rows.length,
    changed,
    newlyFound,
    lost,
    added,
    removed,
    unchanged,
    unreadable,
    definitionOnlyDiff,
    unknownRelation,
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
      return rows.filter((row) => row.status !== 'unchanged' && row.status !== 'unreadable')
    case 'template-affected':
      return rows.filter((row) => row.cause !== 'same-template' && row.cause !== 'unknown')
    case 'same-template':
      return rows.filter((row) => row.cause === 'same-template' && row.status !== 'unchanged' && row.status !== 'unreadable')
  }
}
