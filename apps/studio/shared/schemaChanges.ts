import { RECORD_SCOPE_WORDS } from './recordScopeWords.js'
import type { FieldEdit, ProposedSchemaEdit, SchemaAddition, SchemaEditIssue } from './schemaEdit.contract.js'
import {
  enumerateFieldPaths,
  indexFieldPaths,
  isRecordIdentityFieldType,
  mkId,
  type RecordScope,
  type SchemaDefinition,
  type SchemaNode,
} from 'extraction/schema'

/**
 * R34-4: Collision-safe schema field path formatter shared across UI and exports.
 * Escapes literal `\` and `.` inside property names (matching `fieldPathKey` in
 * `packages/extraction/src/schema.ts`) so `["publication","original.year"]`
 * (`publication.original\.year`) never collapses onto `["publication","original","year"]`
 * (`publication.original.year`).
 */
export function formatSchemaFieldPath(path: readonly string[] | null | undefined): string {
  if (!path || path.length === 0) return ''
  return path
    .map((segment) => segment.replaceAll('\\', '\\\\').replaceAll('.', '\\.'))
    .join('.')
}

export type Change = {
  id: string
  kind: 'added' | 'removed' | 'modified'
  before: SchemaNode | null
  after: SchemaNode | null
  parentId?: string | null
  dependsOn?: readonly string[]
  outcome: 'applied' | 'unresolved' | 'conflict'
  reason?: string
}

export type DerivedProposal = {
  nodes: SchemaNode[]
  reviewNodes: SchemaNode[]
  changes: Change[]
  issues: SchemaEditIssue[]
  recordDescription?: { before: string; after: string }
}

export type ReplayOutcome = Change['outcome'] | 'rejected'

export type ReplayResult = {
  nodes: SchemaNode[]
  outcomes: ReadonlyMap<string, ReplayOutcome>
  appliedCount: number
  hasChanges: boolean
}

type NodePosition = { node: SchemaNode; parentId: string | null; index: number }

type AlignedSchemaNodes = {
  beforePositions: Map<string, NodePosition>
  afterPositions: Map<string, NodePosition>
  beforePaths: Map<string, readonly string[]>
  afterPaths: Map<string, readonly string[]>
  beforeByAfterId: Map<string, NodePosition>
  beforeIdToAfterId: Map<string, string>
  matchedBeforeIds: Set<string>
}

function nodePositions(nodes: readonly SchemaNode[]): Map<string, NodePosition> {
  const positions = new Map<string, NodePosition>()
  const visit = (level: readonly SchemaNode[], parentId: string | null) => {
    level.forEach((node, index) => {
      positions.set(node.id, { node, parentId, index })
      if (node.children) visit(node.children, node.id)
    })
  }
  visit(nodes, null)
  return positions
}

/**
 * Aligns two schema trees in two passes: exact `node.id` first (so renames and reparenting with stable UUIDs
 * stay linked), then top-down unambiguous relative field names under already-aligned parents (including
 * renamed parents) for unmatched pairs whose UUIDs were regenerated across regeneration, codebook import,
 * or template JSON edits, while respecting optional reserved IDs and coexistence exclusions.
 */
function alignSchemaNodes(
  beforeNodes: readonly SchemaNode[],
  afterNodes: readonly SchemaNode[],
  options?: {
    reserved?: { beforeIds?: ReadonlySet<string>; afterIds?: ReadonlySet<string> }
    coexistAsDistinctFields?: (idA: string, idB: string) => boolean
    extraBeforeToAfter?: ReadonlyMap<string, string>
  },
): AlignedSchemaNodes {
  const reserved = options?.reserved
  const coexistAsDistinctFields = options?.coexistAsDistinctFields
  const extraBeforeToAfter = options?.extraBeforeToAfter
  const beforePositions = nodePositions(beforeNodes)
  const afterPositions = nodePositions(afterNodes)
  const beforePaths = new Map(enumerateFieldPaths(beforeNodes).map((entry) => [entry.id, entry.path] as const))
  const afterPaths = new Map(enumerateFieldPaths(afterNodes).map((entry) => [entry.id, entry.path] as const))

  const beforeByAfterId = new Map<string, NodePosition>()
  const beforeIdToAfterId = new Map<string, string>()
  const matchedBeforeIds = new Set<string>()
  const matchedAfterIds = new Set<string>()

  // Pass 1: exact node ID match
  for (const [id] of afterPositions) {
    const prior = beforePositions.get(id)
    if (prior) {
      beforeByAfterId.set(id, prior)
      beforeIdToAfterId.set(id, id)
      matchedBeforeIds.add(id)
      matchedAfterIds.add(id)
    }
  }

  // Pass 1.5 + Pass 2 (R26-4 + R29-5 + R31-2): Iterate verified transitive mappings AND top-down
  // unambiguous relative-name matching under already-aligned parents to a fixed point so regenerated
  // parent UUIDs (`P:book -> Q:book`) unlock nested transitive child mappings (`A:headline -> B:title`)
  // while preserving exact-ID, reserved-ID, and coexistence protections.
  let matchedMore = true
  while (matchedMore) {
    matchedMore = false
    if (extraBeforeToAfter && extraBeforeToAfter.size > 0) {
      for (const [beforeId, afterId] of extraBeforeToAfter) {
        if (
          matchedBeforeIds.has(beforeId) ||
          matchedAfterIds.has(afterId) ||
          reserved?.beforeIds?.has(beforeId) ||
          reserved?.afterIds?.has(afterId)
        ) {
          continue
        }
        if (beforeId !== afterId && coexistAsDistinctFields?.(beforeId, afterId)) continue
        const bPos = beforePositions.get(beforeId)
        const aPos = afterPositions.get(afterId)
        if (!bPos || !aPos) continue
        const parentsAligned =
          (bPos.parentId === null && aPos.parentId === null) ||
          (bPos.parentId !== null && aPos.parentId !== null && beforeIdToAfterId.get(bPos.parentId) === aPos.parentId)
        if (!parentsAligned) continue
        beforeByAfterId.set(afterId, bPos)
        beforeIdToAfterId.set(beforeId, afterId)
        matchedBeforeIds.add(beforeId)
        matchedAfterIds.add(afterId)
        matchedMore = true
      }
    }

    const unmatchedBeforeByParentName = new Map<string, string[]>()
    for (const [beforeId, pos] of beforePositions) {
      if (matchedBeforeIds.has(beforeId) || reserved?.beforeIds?.has(beforeId)) continue
      let parentKey: string | null = null
      if (pos.parentId === null) {
        parentKey = 'root'
      } else {
        const mappedParent = beforeIdToAfterId.get(pos.parentId)
        if (mappedParent) parentKey = `parent:${mappedParent}`
      }
      if (!parentKey) continue
      const key = `${parentKey}\0${pos.node.name}`
      const list = unmatchedBeforeByParentName.get(key) ?? []
      list.push(beforeId)
      unmatchedBeforeByParentName.set(key, list)
    }

    const unmatchedAfterByParentName = new Map<string, string[]>()
    for (const [afterId, pos] of afterPositions) {
      if (matchedAfterIds.has(afterId) || reserved?.afterIds?.has(afterId)) continue
      let parentKey: string | null = null
      if (pos.parentId === null) {
        parentKey = 'root'
      } else if (matchedAfterIds.has(pos.parentId)) {
        parentKey = `parent:${pos.parentId}`
      }
      if (!parentKey) continue
      const key = `${parentKey}\0${pos.node.name}`
      const list = unmatchedAfterByParentName.get(key) ?? []
      list.push(afterId)
      unmatchedAfterByParentName.set(key, list)
    }

    for (const [key, beforeIds] of unmatchedBeforeByParentName) {
      const afterIds = unmatchedAfterByParentName.get(key)
      if (beforeIds.length === 1 && afterIds?.length === 1) {
        const beforeId = beforeIds[0]!
        const afterId = afterIds[0]!
        if (coexistAsDistinctFields?.(beforeId, afterId)) continue
        const prior = beforePositions.get(beforeId)
        if (prior) {
          beforeByAfterId.set(afterId, prior)
          beforeIdToAfterId.set(beforeId, afterId)
          matchedBeforeIds.add(beforeId)
          matchedAfterIds.add(afterId)
          matchedMore = true
        }
      }
    }
  }

  return {
    beforePositions,
    afterPositions,
    beforePaths,
    afterPaths,
    beforeByAfterId,
    beforeIdToAfterId,
    matchedBeforeIds,
  }
}

/**
 * Reuses existing `SchemaNode.id` values from `baseNodes` for nodes whose field path uniquely matches,
 * while preserving explicit IDs already present in `baseNodes` and minting fresh IDs only on collisions.
 */
export function preserveNodeIdsFromBase(
  nodes: readonly SchemaNode[],
  baseNodes: readonly SchemaNode[],
): SchemaNode[] {
  if (baseNodes.length === 0) return nodes.map(cloneNode)
  const baseFields = enumerateFieldPaths(baseNodes)
  const baseIds = new Set(baseFields.map((entry) => entry.id))
  const byPath = indexFieldPaths(baseFields)

  const reservedIds = new Set<string>()
  const collectReserved = (level: readonly SchemaNode[]) => {
    for (const node of level) {
      if (baseIds.has(node.id) && !reservedIds.has(node.id)) {
        reservedIds.add(node.id)
      }
      if (node.children) collectReserved(node.children)
    }
  }
  collectReserved(nodes)

  const usedIds = new Set<string>()
  const visit = (level: readonly SchemaNode[], parentPath: readonly string[]): SchemaNode[] =>
    level.map((node) => {
      const path = [...parentPath, node.name]
      let id: string
      if (baseIds.has(node.id) && !usedIds.has(node.id)) {
        id = node.id
      } else {
        const matchedByPath = byPath.unique(path)?.id
        if (matchedByPath && !usedIds.has(matchedByPath) && !reservedIds.has(matchedByPath)) {
          id = matchedByPath
        } else if (!usedIds.has(node.id) && !reservedIds.has(node.id)) {
          id = node.id
        } else {
          id = mkId()
        }
      }
      usedIds.add(id)
      return node.children === undefined
        ? { ...node, id }
        : { ...node, id, children: visit(node.children, path) }
    })

  return visit(nodes, [])
}

type SummarizedDefinition = SchemaDefinition & { recordScope?: RecordScope | null }


function summarizeSchemaChangesFromList(
  previous: SummarizedDefinition,
  current: SummarizedDefinition,
  changes: readonly SchemaRevisionFieldChange[],
): string {
  // A revision that declares a scope its predecessor did not (or another one) is an explicit Article/Catalog choice.
  const scope = current.recordScope && current.recordScope !== (previous.recordScope ?? null)
    ? `Saved as ${RECORD_SCOPE_WORDS[current.recordScope].long.toLowerCase()}`
    : null
  const counts = {
    added: 0,
    removed: 0,
    renamed: 0,
    retyped: 0,
    described: 0,
    descriptionSourceChanged: 0,
    valueSourceChanged: 0,
    allowedValuesChanged: 0,
    policyChanged: 0,
    calculationChanged: 0,
    identityChanged: 0,
    uniquenessChanged: 0,
    moved: 0,
  }
  for (const change of changes) {
    if (change.kind === 'added') {
      counts.added++
      continue
    }
    if (change.kind === 'removed') {
      counts.removed++
      continue
    }
    if (change.details.includes('renamed')) counts.renamed++
    if (change.details.includes('retyped')) counts.retyped++
    if (change.details.includes('note')) counts.described++
    if (change.details.includes('descriptionSource')) counts.descriptionSourceChanged++
    if (change.details.includes('valueSource')) counts.valueSourceChanged++
    if (change.details.includes('allowedValues')) counts.allowedValuesChanged++
    if (change.details.includes('evidencePolicy')) counts.policyChanged++
    if (change.details.includes('calculation')) counts.calculationChanged++
    if (change.details.includes('recordIdentity')) counts.identityChanged++
    if (change.details.includes('uniqueItems')) counts.uniquenessChanged++
    if (change.details.includes('reparented') || change.details.includes('moved')) counts.moved++
  }
  const parts = [
    [
      previous.recordDescription === current.recordDescription ? 0 : 1,
      'record description updated',
    ],
    [counts.added, 'added'],
    [counts.removed, 'removed'],
    [counts.renamed, 'renamed'],
    [counts.retyped, 'retyped'],
    [counts.described, `description${counts.described === 1 ? '' : 's'} updated`],
    [counts.descriptionSourceChanged, `description source${counts.descriptionSourceChanged === 1 ? '' : 's'} updated`],
    [counts.valueSourceChanged, `value source${counts.valueSourceChanged === 1 ? '' : 's'} updated`],
    [counts.allowedValuesChanged, 'allowed values updated'],
    [counts.policyChanged, `evidence ${counts.policyChanged === 1 ? 'policy' : 'policies'} updated`],
    [counts.calculationChanged, 'calculation updated'],
    [counts.identityChanged, 'record identity updated'],
    [counts.uniquenessChanged, 'list uniqueness updated'],
    [counts.moved, 'moved'],
  ] as const
  return [
    ...(scope ? [scope] : []),
    ...parts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`),
  ].join(', ') || 'No structural changes'
}

export function summarizeSchemaRevision(
  previous: SummarizedDefinition | null,
  current: SummarizedDefinition,
): string {
  if (!previous) return 'Initial schema'
  // R12-3: Derive summary counts directly from `diffSchemaRevisions` so allowedValues edits and
  // shared-sibling ordering stay 100% consistent with the detailed schema diff.
  return diffSchemaRevisions(previous, current).summary
}

export function toggleAcceptedSchemaChange(
  changes: readonly Change[],
  current: ReadonlySet<string>,
  id: string,
): Set<string> {
  const next = new Set(current)
  if (next.has(id)) {
    const rejected = new Set([id])
    let grew = true
    while (grew) {
      grew = false
      for (const change of changes) {
        if (change.dependsOn?.some((dependencyId) => rejected.has(dependencyId)) && !rejected.has(change.id)) {
          rejected.add(change.id)
          grew = true
        }
      }
    }
    for (const rejectedId of rejected) next.delete(rejectedId)
    return next
  }

  next.add(id)
  const pendingDependencies = [...(changes.find((change) => change.id === id)?.dependsOn ?? [])]
  while (pendingDependencies.length > 0) {
    const dependencyId = pendingDependencies.pop()!
    if (next.has(dependencyId)) continue
    next.add(dependencyId)
    pendingDependencies.push(...(changes.find((change) => change.id === dependencyId)?.dependsOn ?? []))
  }
  return next
}

export function deriveSchemaProposal(
  original: readonly SchemaNode[],
  response: ProposedSchemaEdit,
  originalRecordDescription?: string,
): DerivedProposal {
  const originalFields = enumerateFieldPaths(original)
  const originalById = new Map(originalFields.map(({ id, node }) => [id, node]))
  const changes: Change[] = []

  const transform = (level: readonly SchemaNode[], parentPath: readonly string[] = []): SchemaNode[] => {
    const out: SchemaNode[] = []
    for (const node of level) {
      const before = cloneNode(node)
      const edit = response.fields[node.id]
      if (edit?.removed) {
        changes.push({
          id: node.id,
          kind: 'removed',
          before,
          after: null,
          outcome: 'applied',
        })
        continue
      }

      const proposedPath = [...parentPath, edit?.name ?? node.name]
      const retainsChildren = !edit || edit.type === 'object' || (edit.type === 'array' && edit.itemType === null)
      const children = node.children && retainsChildren ? transform(node.children, proposedPath) : node.children
      let after: SchemaNode = node.children === undefined ? cloneNode(node) : { ...node, children: children ?? node.children }
      let outcome: Change['outcome'] = 'applied'
      let reason: string | undefined
      if (edit) {
        if (after.allowedValues && edit.type !== 'string') {
          after = { ...after, name: edit.name }
          outcome = 'conflict'
          reason = 'Allowed values pin this field to string; the requested type was not applied.'
        } else {
          after = changeNodeType(after, edit)
        }
      }
      out.push(after)
      if (!sameOwnState(before, after) || reason) {
        changes.push({
          id: node.id,
          kind: 'modified',
          before,
          after: cloneNode(after),
          outcome,
          ...(reason && { reason }),
        })
      }
    }
    rejectDuplicateRenames(out, changes)
    return out
  }

  let nodes = transform(original)
  const issues = [...response.issues]
  const additions = response.additions
    .map((addition, index) => ({ addition, index, id: mkId() }))
    .sort((a, b) => a.addition.path.length - b.addition.path.length || a.index - b.index)

  for (const { addition, id } of additions) {
    const name = addition.path.at(-1)!
    const node = addedSchemaNode(id, name, addition)
    const parentPath = addition.path.slice(0, -1)
    const inserted = insertAdditionAtPath(nodes, parentPath, node)
    if (inserted === null) {
      const key = addition.path.join('.')
      issues.push({ kind: 'unknown-key', key })
      changes.push({
        id,
        kind: 'added',
        before: null,
        after: node,
        outcome: 'unresolved',
        reason: `Addition path ${key} did not resolve in the proposed schema.`,
      })
    } else {
      nodes = inserted.nodes
      const parentChange = inserted.parentId
        ? changes.find((change) => change.id === inserted.parentId)
        : undefined
      const parentRequired = parentChange && (
        parentChange.kind === 'added' || originalById.get(parentChange.id)?.children === undefined
      )
      changes.push({
        id,
        kind: 'added',
        before: null,
        after: cloneNode(node),
        parentId: inserted.parentId,
        ...(parentRequired && { dependsOn: [parentChange.id] }),
        outcome: 'applied',
      })
    }
  }

  const proposedDesc = response.recordDescription?.trim()
  const recordDescription =
    proposedDesc && (originalRecordDescription === undefined || proposedDesc !== originalRecordDescription.trim())
      ? { before: originalRecordDescription ?? '', after: proposedDesc }
      : undefined

  return {
    nodes,
    reviewNodes: mergeReviewNodes(original, nodes, new Map(changes.map((change) => [change.id, change]))),
    changes,
    issues,
    ...(recordDescription ? { recordDescription } : {}),
  }
}

export function replaySchemaChanges(
  original: readonly SchemaNode[],
  changes: readonly Change[],
  acceptedIds: ReadonlySet<string>,
): ReplayResult {
  const blockedIds = new Set<string>()
  // Validate the final accepted namespace so swaps stay atomic while collisions are rejected.
  while (true) {
    const replayed = replaySchemaChangesOnce(original, changes, acceptedIds, blockedIds)
    const duplicateIds = duplicateSiblingIds(replayed.nodes)
    const newlyBlocked = changes.filter((change) =>
      acceptedIds.has(change.id) &&
      !blockedIds.has(change.id) &&
      duplicateIds.has(change.id) &&
      changesFieldName(change),
    )
    if (newlyBlocked.length === 0) return replayed
    for (const change of newlyBlocked) blockedIds.add(change.id)
  }
}

function replaySchemaChangesOnce(
  original: readonly SchemaNode[],
  changes: readonly Change[],
  acceptedIds: ReadonlySet<string>,
  blockedIds: ReadonlySet<string>,
): ReplayResult {
  let nodes = original.map(cloneNode)
  const outcomes = new Map<string, ReplayOutcome>()

  for (const change of changes) {
    if (!acceptedIds.has(change.id)) {
      outcomes.set(change.id, 'rejected')
      continue
    }
    if (change.outcome === 'unresolved' || blockedIds.has(change.id)) {
      outcomes.set(change.id, 'unresolved')
      continue
    }

    if (change.kind === 'added') {
      const inserted = change.after && change.parentId !== undefined
        ? insertAdditionAtId(nodes, change.parentId, cloneNode(change.after))
        : null
      if (inserted === null) outcomes.set(change.id, 'unresolved')
      else {
        nodes = inserted
        outcomes.set(change.id, change.outcome)
      }
      continue
    }

    const replayed = replayExistingChange(nodes, change)
    nodes = replayed.nodes
    outcomes.set(change.id, replayed.found ? change.outcome : 'unresolved')
  }

  return makeReplayResult(nodes, outcomes, changes)
}

function makeReplayResult(
  nodes: SchemaNode[],
  outcomes: ReadonlyMap<string, ReplayOutcome>,
  changes: readonly Change[],
): ReplayResult {
  const resultById = new Map(enumerateFieldPaths(nodes).map(({ id, node }) => [id, node]))
  const appliedCount = changes.filter((change) => {
    const outcome = outcomes.get(change.id)
    if (outcome !== 'applied' && outcome !== 'conflict') return false
    if (change.kind === 'added') return resultById.has(change.id)
    if (change.kind === 'removed') return !resultById.has(change.id)
    const result = resultById.get(change.id)
    return !!change.before && !!result && !sameOwnState(change.before, result)
  }).length
  return { nodes, outcomes, appliedCount, hasChanges: appliedCount > 0 }
}

function duplicateSiblingIds(nodes: readonly SchemaNode[]): Set<string> {
  const duplicates = new Set<string>()
  const visit = (level: readonly SchemaNode[]) => {
    const byName = new Map<string, SchemaNode[]>()
    for (const node of level) {
      const matches = byName.get(node.name)
      if (matches) matches.push(node)
      else byName.set(node.name, [node])
      if (node.children) visit(node.children)
    }
    for (const matches of byName.values()) {
      if (matches.length > 1) for (const node of matches) duplicates.add(node.id)
    }
  }
  visit(nodes)
  return duplicates
}

function changesFieldName(change: Change): boolean {
  return change.kind === 'added' || (
    change.kind === 'modified' && change.before?.name !== change.after?.name
  )
}

function insertAdditionAtPath(
  nodes: readonly SchemaNode[],
  parentPath: readonly string[],
  addition: SchemaNode,
): { nodes: SchemaNode[]; parentId: string | null } | null {
  if (parentPath.length === 0) {
    if (nodes.some((node) => node.name === addition.name)) return null
    return { nodes: [...nodes, addition], parentId: null }
  }

  let matches = 0
  let parentId: string | null = null
  const visit = (level: readonly SchemaNode[], depth: number): SchemaNode[] => level.map((node) => {
    if (node.name !== parentPath[depth]) return node
    if (depth === parentPath.length - 1) {
      if (node.children === undefined || node.children.some((child) => child.name === addition.name)) return node
      matches++
      parentId = node.id
      return { ...node, children: [...node.children, addition] }
    }
    if (node.children === undefined) return node
    return { ...node, children: visit(node.children, depth + 1) }
  })
  const inserted = visit(nodes, 0)
  return matches === 1 ? { nodes: inserted, parentId } : null
}

function insertAdditionAtId(
  nodes: readonly SchemaNode[],
  parentId: string | null,
  addition: SchemaNode,
): SchemaNode[] | null {
  if (parentId === null) {
    return nodes.some((node) => node.name === addition.name) ? null : [...nodes, addition]
  }

  let matches = 0
  const visit = (level: readonly SchemaNode[]): SchemaNode[] => level.map((node) => {
    if (node.id === parentId) {
      if (node.children === undefined || node.children.some((child) => child.name === addition.name)) return node
      matches++
      return { ...node, children: [...node.children, addition] }
    }
    return node.children === undefined ? node : { ...node, children: visit(node.children) }
  })
  const inserted = visit(nodes)
  return matches === 1 ? inserted : null
}

function replayExistingChange(nodes: readonly SchemaNode[], change: Change): { nodes: SchemaNode[]; found: boolean } {
  let found = false
  const visit = (level: readonly SchemaNode[]): SchemaNode[] => {
    const out: SchemaNode[] = []
    for (const node of level) {
      if (node.id === change.id) {
        found = true
        if (change.kind === 'removed') continue
        const after = cloneNode(change.after!)
        if (node.children !== undefined && change.before?.children !== undefined && after.children !== undefined) {
          after.children = node.children.map(cloneNode)
        }
        out.push(after)
      } else {
        out.push(node.children === undefined ? node : { ...node, children: visit(node.children) })
      }
    }
    return out
  }
  return { nodes: visit(nodes), found }
}

function mergeReviewNodes(
  original: readonly SchemaNode[],
  proposed: readonly SchemaNode[],
  changes: ReadonlyMap<string, Change>,
): SchemaNode[] {
  const out: SchemaNode[] = []
  let next = 0
  for (const oldNode of original) {
    if (changes.get(oldNode.id)?.kind === 'removed') {
      out.push(cloneNode(oldNode))
      continue
    }
    while (next < proposed.length && proposed[next].id !== oldNode.id) out.push(cloneNode(proposed[next++]))
    if (next < proposed.length) {
      const node = proposed[next++]
      const change = changes.get(oldNode.id)
      if (change?.kind === 'modified' && oldNode.children !== undefined && node.children === undefined) {
        out.push(cloneNode(oldNode))
        continue
      }
      out.push(node.children && oldNode.children
        ? { ...node, children: mergeReviewNodes(oldNode.children, node.children, changes) }
        : cloneNode(node))
    }
  }
  while (next < proposed.length) out.push(cloneNode(proposed[next++]))
  return out
}

function addedSchemaNode(id: string, name: string, addition: SchemaAddition): SchemaNode {
  const description = addition.description?.trim() || undefined
  const base = { id, name, ...(description && { description }) }
  if (addition.type === 'object') return { ...base, type: addition.type, children: [] }
  if (addition.type === 'array') {
    return addition.itemType === null
      ? { ...base, type: addition.type, children: [] }
      : { ...base, type: addition.type, itemType: addition.itemType }
  }
  if (addition.type === 'string') {
    const allowedValues = addition.allowedValues && addition.allowedValues.length > 0 ? addition.allowedValues : undefined
    return { ...base, type: addition.type, ...(allowedValues && { allowedValues }) }
  }
  return { ...base, type: addition.type }
}

function changeNodeType(node: SchemaNode, edit: FieldEdit): SchemaNode {
  const existingContainer = node.children !== undefined
  // An edit that brings no note leaves the field's note as it is, across the scalar/group boundary too.
  const description = edit.description != null ? edit.description.trim() || undefined : node.description
  // A note whose text the edit changed is the researcher's approved note: only an unchanged one stays suggested.
  const keepSource = description && description.trim() === node.description?.trim()
  const base = {
    id: node.id,
    name: edit.name,
    ...(description && { description }),
    ...(keepSource && node.descriptionSource && { descriptionSource: node.descriptionSource }),
    // The compact template a chat edit returns cannot hold valueSource, so an edit never changes it.
    ...(node.valueSource && { valueSource: node.valueSource }),
    ...(node.evidencePolicy && { evidencePolicy: node.evidencePolicy }),
    ...(node.calculation && (edit.type === 'integer' || edit.type === 'number') && { calculation: node.calculation }),
    ...(node.recordIdentity && isRecordIdentityFieldType(edit.type) && { recordIdentity: true as const }),
    ...(node.uniqueItems && edit.type === 'array' && { uniqueItems: true as const }),
  }

  if (edit.type === 'object') {
    return { ...base, type: edit.type, children: existingContainer ? node.children : [] }
  }
  if (edit.type === 'array') {
    if (edit.itemType === null) {
      return { ...base, type: edit.type, children: existingContainer ? node.children : [] }
    }
    return { ...base, type: edit.type, itemType: edit.itemType }
  }
  if (edit.type === 'string') {
    const allowedValues = edit.allowedValues != null
      ? (edit.allowedValues.length > 0 ? edit.allowedValues : undefined)
      : node.type === 'string' ? node.allowedValues : undefined
    return {
      ...base,
      type: edit.type,
      ...(allowedValues && { allowedValues }),
    }
  }
  return { ...base, type: edit.type }
}

function rejectDuplicateRenames(nodes: SchemaNode[], changes: Change[]): void {
  while (true) {
    const duplicateNames = new Set(
      nodes
        .map((node) => node.name)
        .filter((name, index, names) => names.indexOf(name) !== index),
    )
    if (duplicateNames.size === 0) return

    let rejectedRename = false
    for (const node of nodes) {
      if (!duplicateNames.has(node.name)) continue
      const change = changes.find((candidate) => candidate.id === node.id && candidate.kind === 'modified')
      if (!change?.before || change.before.name === node.name) continue

      const rejectedName = node.name
      node.name = change.before.name
      change.after = cloneNode(node)
      change.outcome = 'conflict'
      change.reason = `Renaming this field to ${rejectedName} would duplicate a sibling field.`
      rejectedRename = true
    }
    if (!rejectedRename) return
  }
}

function cloneNode(node: SchemaNode): SchemaNode {
  return node.children ? { ...node, children: node.children.map(cloneNode) } : { ...node }
}

export type SchemaFieldChangeDetail =
  | 'renamed'
  | 'retyped'
  | 'note'
  | 'descriptionSource'
  | 'valueSource'
  | 'allowedValues'
  | 'evidencePolicy'
  | 'calculation'
  | 'recordIdentity'
  | 'uniqueItems'
  | 'reparented'
  | 'moved'

/** Reordering sibling fields (`moved`) is a structural/presentation delta and does not alter field meaning; moving a field to a different parent (`reparented`) is semantic. */
export function isSemanticFieldDetail(detail: SchemaFieldChangeDetail): boolean {
  return detail !== 'moved'
}

export function hasSemanticFieldChange(change: SchemaRevisionFieldChange | null | undefined): boolean {
  if (!change) return false
  if (change.kind === 'added' || change.kind === 'removed') return true
  return change.details.some(isSemanticFieldDetail)
}

export type SchemaRevisionFieldChange = Change & {
  details: readonly SchemaFieldChangeDetail[]
  beforePath: readonly string[] | null
  afterPath: readonly string[] | null
  beforeParentId?: string | null
  afterParentId?: string | null
  addedAllowedValues?: readonly string[]
  removedAllowedValues?: readonly string[]
}

export type SchemaRevisionDiff = {
  sameDefinition: boolean
  /** Semantic definition equality: ignores pure sibling reorders (`moved`) while including `valueSource`, `descriptionSource`, `recordDescription`, and `recordScope`. */
  sameSemanticDefinition: boolean
  scopeChange: { before: RecordScope | null; after: RecordScope | null } | null
  recordDescriptionChange: { before: string; after: string } | null
  changes: SchemaRevisionFieldChange[]
  changesById: ReadonlyMap<string, SchemaRevisionFieldChange>
  /** All changes on a field or any of its descendants (indexed by canonical after-id and, for removed subtrees, before-id). */
  subtreeChangesById: ReadonlyMap<string, readonly SchemaRevisionFieldChange[]>
  beforeIdToAfterId: ReadonlyMap<string, string>
  reviewNodes: SchemaNode[]
  counts: { added: number; removed: number; modified: number; total: number }
  summary: string
}

export function diffSchemaRevisions(
  before: SummarizedDefinition,
  after: SummarizedDefinition,
  options?: {
    reserved?: { beforeIds?: ReadonlySet<string>; afterIds?: ReadonlySet<string> }
    coexistAsDistinctFields?: (idA: string, idB: string) => boolean
    extraBeforeToAfter?: ReadonlyMap<string, string>
  },
): SchemaRevisionDiff {
  const alignment = alignSchemaNodes(before.schemaNodes, after.schemaNodes, options)
  const { beforePaths, afterPaths, beforeByAfterId, beforeIdToAfterId, matchedBeforeIds } = alignment

  const beforeOrderByParent = sharedSiblingOrders(before.schemaNodes, (node, parentId) => {
    const afterId = beforeIdToAfterId.get(node.id)
    if (!afterId) return null
    const canonParent = parentId ? (beforeIdToAfterId.get(parentId) ?? parentId) : null
    const other = alignment.afterPositions.get(afterId)
    return other && other.parentId === canonParent ? afterId : null
  })
  const afterOrderByParent = sharedSiblingOrders(after.schemaNodes, (node, parentId) => {
    const prior = beforeByAfterId.get(node.id)
    if (!prior) return null
    const canonBeforeParent = prior.parentId ? (beforeIdToAfterId.get(prior.parentId) ?? prior.parentId) : null
    return canonBeforeParent === parentId ? node.id : null
  })

  const changes: SchemaRevisionFieldChange[] = []

  const visitAfter = (nodes: readonly SchemaNode[], parentId: string | null) => {
    for (const node of nodes) {
      const prior = beforeByAfterId.get(node.id)
      const afterPath = afterPaths.get(node.id) ?? [node.name]
      if (!prior) {
        changes.push({
          id: node.id,
          kind: 'added',
          before: null,
          after: cloneNode(node),
          parentId,
          afterParentId: parentId,
          beforePath: null,
          afterPath,
          details: [],
          outcome: 'applied',
        })
      } else {
        const beforePath = beforePaths.get(prior.node.id) ?? [prior.node.name]
        const details: SchemaFieldChangeDetail[] = []
        if (prior.node.name !== node.name) details.push('renamed')
        if (prior.node.type !== node.type || prior.node.itemType !== node.itemType) details.push('retyped')
        if ((prior.node.description ?? '') !== (node.description ?? '')) details.push('note')
        if ((prior.node.descriptionSource ?? null) !== (node.descriptionSource ?? null)) details.push('descriptionSource')
        if ((prior.node.valueSource ?? null) !== (node.valueSource ?? null)) details.push('valueSource')
        const { added: addedAllowedValues, removed: removedAllowedValues } = diffAllowedValues(prior.node, node)
        if (addedAllowedValues.length > 0 || removedAllowedValues.length > 0) details.push('allowedValues')
        if (prior.node.evidencePolicy !== node.evidencePolicy) details.push('evidencePolicy')
        if (prior.node.calculation !== node.calculation) details.push('calculation')
        if (Boolean(prior.node.recordIdentity) !== Boolean(node.recordIdentity)) details.push('recordIdentity')
        if (prior.node.uniqueItems !== node.uniqueItems) details.push('uniqueItems')
        const canonBeforeParent = prior.parentId ? (beforeIdToAfterId.get(prior.parentId) ?? prior.parentId) : null
        if (canonBeforeParent !== parentId) {
          details.push('reparented')
        } else if (beforeOrderByParent.get(node.id) !== afterOrderByParent.get(node.id)) {
          details.push('moved')
        }

        if (details.length > 0) {
          changes.push({
            id: node.id,
            kind: 'modified',
            before: cloneNode(prior.node),
            after: cloneNode(node),
            parentId,
            beforeParentId: prior.parentId,
            afterParentId: parentId,
            beforePath,
            afterPath,
            details,
            ...(addedAllowedValues.length > 0 ? { addedAllowedValues } : {}),
            ...(removedAllowedValues.length > 0 ? { removedAllowedValues } : {}),
            outcome: 'applied',
          })
        }
      }
      if (node.children) visitAfter(node.children, node.id)
    }
  }

  const visitRemoved = (nodes: readonly SchemaNode[], parentId: string | null) => {
    for (const node of nodes) {
      if (!matchedBeforeIds.has(node.id)) {
        changes.push({
          id: node.id,
          kind: 'removed',
          before: cloneNode(node),
          after: null,
          parentId,
          beforeParentId: parentId,
          afterParentId: null,
          beforePath: beforePaths.get(node.id) ?? [node.name],
          afterPath: null,
          details: [],
          outcome: 'applied',
        })
      }
      if (node.children) visitRemoved(node.children, node.id)
    }
  }

  visitAfter(after.schemaNodes, null)
  visitRemoved(before.schemaNodes, null)

  const changesById = new Map(changes.map((change) => [change.id, change] as const))
  const subtreeMap = new Map<string, SchemaRevisionFieldChange[]>()
  const addSubtreeChange = (ownerId: string, change: SchemaRevisionFieldChange) => {
    let list = subtreeMap.get(ownerId)
    if (!list) {
      list = []
      subtreeMap.set(ownerId, list)
    }
    if (!list.includes(change)) list.push(change)
  }
  for (const change of changes) {
    addSubtreeChange(change.id, change)
    let afterParent = change.afterParentId ?? null
    const seenAfter = new Set<string>()
    while (afterParent && !seenAfter.has(afterParent)) {
      seenAfter.add(afterParent)
      addSubtreeChange(afterParent, change)
      afterParent = alignment.afterPositions.get(afterParent)?.parentId ?? null
    }
    let beforeParent = change.beforeParentId ?? null
    const seenBefore = new Set<string>()
    while (beforeParent && !seenBefore.has(beforeParent)) {
      seenBefore.add(beforeParent)
      const canonical = beforeIdToAfterId.get(beforeParent) ?? beforeParent
      addSubtreeChange(canonical, change)
      if (canonical !== beforeParent) addSubtreeChange(beforeParent, change)
      beforeParent = alignment.beforePositions.get(beforeParent)?.parentId ?? null
    }
  }
  const subtreeChangesById: ReadonlyMap<string, readonly SchemaRevisionFieldChange[]> = subtreeMap
  const reviewNodes = buildRevisionDiffTree(before.schemaNodes, after.schemaNodes, alignment)

  const beforeScope = before.recordScope ?? null
  const afterScope = after.recordScope ?? null
  const scopeChange = beforeScope !== afterScope ? { before: beforeScope, after: afterScope } : null
  const recordDescriptionChange =
    before.recordDescription !== after.recordDescription
      ? { before: before.recordDescription, after: after.recordDescription }
      : null

  const added = changes.filter((change) => change.kind === 'added').length
  const removed = changes.filter((change) => change.kind === 'removed').length
  const modified = changes.filter((change) => change.kind === 'modified').length

  return {
    sameDefinition: scopeChange === null && recordDescriptionChange === null && changes.length === 0,
    sameSemanticDefinition:
      scopeChange === null &&
      recordDescriptionChange === null &&
      changes.every((change) => !hasSemanticFieldChange(change)),
    scopeChange,
    recordDescriptionChange,
    changes,
    changesById,
    subtreeChangesById,
    beforeIdToAfterId,
    reviewNodes,
    counts: { added, removed, modified, total: changes.length },
    summary: summarizeSchemaChangesFromList(before, after, changes),
  }
}

/** Compares two saved field nodes directly (including their nested children) when full revision metadata is unavailable. */
function hasDescendantWithId(node: SchemaNode, targetId: string): boolean {
  if (!node.children) return false
  for (const child of node.children) {
    if (child.id === targetId || hasDescendantWithId(child, targetId)) return true
  }
  return false
}

function collectDescendantIdSet(node: SchemaNode, out = new Set<string>()): Set<string> {
  if (!node.children) return out
  for (const child of node.children) {
    out.add(child.id)
    collectDescendantIdSet(child, out)
  }
  return out
}

export function compareSchemaNodesSemantically(
  baselineNode: SchemaNode,
  targetNode: SchemaNode,
  fullPairDiff?: SchemaRevisionDiff | null,
  coexistAsDistinctFields?: (idA: string, idB: string) => boolean,
  extraBeforeToAfter?: ReadonlyMap<string, string> | null,
): readonly SchemaRevisionFieldChange[] {
  // R25-3 + R27-4: `baselineNode` and `targetNode` are already the established root endpoints of an
  // aligned row; align their root IDs while reserving any descendants already mapped outside these
  // subtrees in `fullPairDiff` (e.g. a child reparented into another top-level object) so Pass 2
  // name fallback never steals a reparented child to mask a genuinely new child.
  let reserved: { beforeIds?: ReadonlySet<string>; afterIds?: ReadonlySet<string> } | undefined
  if (fullPairDiff) {
    const baseSubIds = collectDescendantIdSet(baselineNode)
    const targetSubIds = collectDescendantIdSet(targetNode)
    const beforeIds = new Set<string>()
    const afterIds = new Set<string>()
    for (const bId of baseSubIds) {
      const mapped = fullPairDiff.beforeIdToAfterId.get(bId)
      if (mapped && !targetSubIds.has(mapped)) beforeIds.add(bId)
    }
    for (const [bId, aId] of fullPairDiff.beforeIdToAfterId) {
      if (targetSubIds.has(aId) && !baseSubIds.has(bId)) afterIds.add(aId)
    }
    if (beforeIds.size > 0 || afterIds.size > 0) {
      reserved = { beforeIds, afterIds }
    }
  }
  let alignedBaseline = baselineNode
  let alignedTarget = targetNode
  if (baselineNode.id !== targetNode.id) {
    const sharedRootId =
      hasDescendantWithId(baselineNode, targetNode.id) || hasDescendantWithId(targetNode, targetNode.id)
        ? '__aligned_root__'
        : targetNode.id
    alignedBaseline = { ...baselineNode, id: sharedRootId }
    if (targetNode.id !== sharedRootId) {
      alignedTarget = { ...targetNode, id: sharedRootId }
    }
  }
  const diffOptions =
    reserved || coexistAsDistinctFields || (extraBeforeToAfter && extraBeforeToAfter.size > 0)
      ? {
          ...(reserved ? { reserved } : {}),
          ...(coexistAsDistinctFields ? { coexistAsDistinctFields } : {}),
          ...(extraBeforeToAfter && extraBeforeToAfter.size > 0 ? { extraBeforeToAfter } : {}),
        }
      : undefined
  const diff = diffSchemaRevisions(
    { recordDescription: '', schemaNodes: [alignedBaseline] },
    { recordDescription: '', schemaNodes: [alignedTarget] },
    diffOptions,
  )
  if (!fullPairDiff || !reserved) return diff.changes
  // R28-3: Replace reserved-descendant synthetic removals/additions with their authoritative change
  // in `fullPairDiff` when changed (e.g. reparented/modified), and suppress them when the descendant
  // moved unchanged with its reparented ancestor.
  return diff.changes.flatMap((ch) => {
    if (ch.kind === 'removed' && reserved.beforeIds?.has(ch.id)) {
      const mapped = fullPairDiff.beforeIdToAfterId.get(ch.id)
      const authoritative = (mapped ? fullPairDiff.changesById.get(mapped) : undefined) ?? fullPairDiff.changesById.get(ch.id)
      return authoritative ? [authoritative] : []
    }
    if (ch.kind === 'added' && reserved.afterIds?.has(ch.id)) {
      const authoritative = fullPairDiff.changesById.get(ch.id)
      return authoritative ? [authoritative] : []
    }
    return [ch]
  })
}

function sharedSiblingOrders(
  nodes: readonly SchemaNode[],
  canonicalIdIfSharedHere: (node: SchemaNode, parentId: string | null) => string | null,
): Map<string, number> {
  const orders = new Map<string, number>()
  const visit = (level: readonly SchemaNode[], parentId: string | null) => {
    let rank = 0
    for (const node of level) {
      const canonicalId = canonicalIdIfSharedHere(node, parentId)
      if (canonicalId) {
        orders.set(canonicalId, rank++)
      }
      if (node.children) visit(node.children, node.id)
    }
  }
  visit(nodes, null)
  return orders
}

function diffAllowedValues(before: SchemaNode, after: SchemaNode): { added: string[]; removed: string[] } {
  const beforeValues = before.allowedValues ?? []
  const afterValues = after.allowedValues ?? []
  const beforeSet = new Set(beforeValues)
  const afterSet = new Set(afterValues)
  return {
    added: afterValues.filter((value) => !beforeSet.has(value)),
    removed: beforeValues.filter((value) => !afterSet.has(value)),
  }
}

function buildRevisionDiffTree(
  beforeLevel: readonly SchemaNode[],
  afterLevel: readonly SchemaNode[],
  alignment: AlignedSchemaNodes,
): SchemaNode[] {
  const out: SchemaNode[] = []
  const afterById = new Map(afterLevel.map((node) => [node.id, node]))
  let afterIndex = 0

  for (const oldNode of beforeLevel) {
    const targetId = alignment.beforeIdToAfterId.get(oldNode.id)
    if (!targetId) {
      out.push(cloneNode(oldNode))
      continue
    }
    if (!afterById.has(targetId)) continue
    while (afterIndex < afterLevel.length && afterLevel[afterIndex]!.id !== targetId) {
      const addedOrMoved = afterLevel[afterIndex++]!
      out.push(buildMergedAfterNode(addedOrMoved, alignment))
    }
    if (afterIndex < afterLevel.length && afterLevel[afterIndex]!.id === targetId) {
      out.push(buildMergedAfterNode(afterLevel[afterIndex++]!, alignment))
    }
  }

  while (afterIndex < afterLevel.length) {
    out.push(buildMergedAfterNode(afterLevel[afterIndex++]!, alignment))
  }

  return out
}

function buildMergedAfterNode(
  afterNode: SchemaNode,
  alignment: AlignedSchemaNodes,
): SchemaNode {
  const prior = alignment.beforeByAfterId.get(afterNode.id)?.node
  if (afterNode.children === undefined) {
    // If a container became a scalar, keep afterNode's scalar shape while preserving its prior children only in change.before.
    return cloneNode(afterNode)
  }
  const beforeChildren = prior?.children ?? []
  return {
    ...afterNode,
    children: buildRevisionDiffTree(beforeChildren, afterNode.children, alignment),
  }
}

function sameOwnState(left: SchemaNode, right: SchemaNode): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.type === right.type &&
    left.itemType === right.itemType &&
    left.description === right.description &&
    left.descriptionSource === right.descriptionSource &&
    left.valueSource === right.valueSource &&
    left.evidencePolicy === right.evidencePolicy &&
    left.calculation === right.calculation &&
    Boolean(left.recordIdentity) === Boolean(right.recordIdentity) &&
    left.uniqueItems === right.uniqueItems &&
    JSON.stringify(left.allowedValues) === JSON.stringify(right.allowedValues) &&
    (left.children === undefined) === (right.children === undefined)
  )
}
