import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { durableValueSchema, type DurableValue, type ResultPath } from 'extraction/durable-contract'
import { schemaPathNames, type SavedSchemaDefinition, type SchemaNode } from 'extraction/schema'
import { tableCellReview, type CellEdit } from 'extraction/table-cell-review'
import { RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords.ts'
import { isGoldFilenameColumn } from '../../studio/shared/spreadsheetTemplate.ts'
import { batchTables } from './batch.ts'
import { SCHEMA_OPERATIONS_DDL, validSchemaOperations } from './schema-operations.ts'
import { REPROCESS_DDL, validReprocessing } from './reprocess.ts'
import {
  connectionKeyringAccount,
  connectionKeyringAccountV2,
  containsAuthUrl,
  ddl as connections,
  decodeAsciiEscapesForAuthCheck,
  defaultConnectionName,
  normalizeLegacyTarget,
  providerKindSchema,
  resolveModelLimits,
  type ProviderKind,
} from './connections.ts'
import { parseDraft } from './definition.ts'
import { CELLS_SLOT, computeCutDigestFromDb, legacyValueDigest } from './durable-helpers.ts'
import { computeBatchSelectionDigest, type BatchTargetDigestIdentity } from './engine.ts'
import {
  documentDdl, extractionSchemaDdl, flush, isDocumentName, projectDdl, schemaRevisionDdl, tables as library, verify,
} from './library.ts'
import { PROJECT_CHAT_TEXT_LIMIT, tables as projectChat } from './project-chat.ts'
import { canonicalJson, partition, place, jobSourceIndex, schema as queue, verifyCheckpoints, type Packet, type Part } from './queue.ts'
import { tables as reviews } from './reviews.ts'
import { PROJECT_SPREADSHEET_DDL, validateSpreadsheetVersion } from './project-spreadsheet.ts'
import { parseStoredSuggestion, SUGGESTION_DDL } from './suggestion-schema.ts'
import { sliceUtf16Safe } from './rpc-frame.ts'

class ArchiveError extends Error {}
function invalid(): never { throw new ArchiveError('invalid_archive') }

export const CURRENT_VERSION = 11
const LEGACY_PROVIDER_LABELS: Record<string, string> = {
  'codex-cli': 'Codex CLI',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI compatible',
}
const STEP_LABEL_LIMIT = 500
const URL_TAIL_SRC = '(?:\\\\/|\\\\u00(?:2[13-9a-f]|3[0-9abdf]|4[0-9a-f]|5[0-9abdef]|6[1-9a-f]|7[0-9a-e])|[^\\s"`<>\\\\])*'
const CODEX_AUTH_URL_RE_G = new RegExp(
  'https?:(?:\\\\?/){2}auth\\.openai\\.com\\.?(?::\\d+)?\\\\?/(?:oauth\\b|codex\\\\?/device\\b)' + URL_TAIL_SRC,
  'gi',
)
const CREDENTIAL_URL_RE_G = new RegExp(
  'https?:(?:\\\\?/){2}[^\\s/@?#\\\\"`<>{},]+(?::[^\\s/@?#\\\\"`<>{},]*)?@' + URL_TAIL_SRC,
  'gi',
)

function isDisallowedAuthBaseUrl(base: string): boolean {
  if (!base) return false
  if (containsAuthUrl(base)) return true
  const parsed = URL.parse(base)
  if (parsed && parsed.hostname.toLowerCase().replace(/\.+$/, '') === 'auth.openai.com') return true
  return /^https?:\/\/auth\.openai\.com\.?(?::\d+)?(?:[/?#]|$)/i.test(base)
}

function mightContainAuthUrlRaw(raw: string): boolean {
  return containsAuthUrl(raw) || raw.includes('\\/') || /\\u00([2-6][0-9a-f]|7[0-9a-e])/i.test(raw)
}

function redactedUrlToken(matchedUrl: string): string {
  const canonical = decodeAsciiEscapesForAuthCheck(matchedUrl)
  const tag = createHash('sha256').update('free-redacted-url:' + canonical).digest('hex').slice(0, 8)
  return `[redacted-url:${tag}]`
}

function redactAuthUrls(text: string): string {
  let out = text
    .replace(CODEX_AUTH_URL_RE_G, m => redactedUrlToken(m))
    .replace(CREDENTIAL_URL_RE_G, m => redactedUrlToken(m))
  if (out.includes('\\') && containsAuthUrl(out)) {
    // Handle literal \u00XX / \/ escapes in plain prose (e.g. "Source https:\u002f\u002falice:secret@example.org")
    // per whitespace-delimited token so benign surrounding text stays intact.
    out = out.replace(/\S+/g, token => {
      if (!containsAuthUrl(token)) return token
      const decoded = decodeAsciiEscapesForAuthCheck(token)
      const scrubbed = decoded
        .replace(CODEX_AUTH_URL_RE_G, m => redactedUrlToken(m))
        .replace(CREDENTIAL_URL_RE_G, m => redactedUrlToken(m))
      return containsAuthUrl(scrubbed) ? redactedUrlToken(decoded) : scrubbed
    })
  }
  if (containsAuthUrl(out)) {
    const decoded = decodeAsciiEscapesForAuthCheck(out)
    out = decoded
      .replace(CODEX_AUTH_URL_RE_G, m => redactedUrlToken(m))
      .replace(CREDENTIAL_URL_RE_G, m => redactedUrlToken(m))
  }
  return out
}

function deterministicRedactedUuid(raw: string): string {
  const hash = createHash('sha256').update('free-redacted-node-id:' + raw).digest()
  hash[6] = (hash[6]! & 0x0f) | 0x40
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function deterministicRedactedFieldName(raw: string): string {
  const tag = createHash('sha256').update('free-redacted-field-name:' + raw).digest('hex').slice(0, 8)
  return `Redacted field ${tag}`
}

function unknownContainsAuthUrl(value: unknown, seen = new Set<object>(), depth = 0): boolean {
  if (typeof value === 'string') {
    if (containsAuthUrl(value)) return true
    if (depth < 4 && mightContainAuthUrlRaw(value)) {
      const trimmed = value.trim()
      if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
        try {
          return unknownContainsAuthUrl(JSON.parse(value), new Set(), depth + 1)
        } catch { /* non-JSON text */ }
      }
    }
    return false
  }
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => unknownContainsAuthUrl(item, seen, depth))
  for (const [k, v] of Object.entries(value)) {
    if (containsAuthUrl(k) || unknownContainsAuthUrl(v, seen, depth)) return true
  }
  return false
}

type ScopedFieldRenames = {
  byParent: Map<string, Map<string, string>>
  byNodeId: Map<string, string>
}

function emptyScopedRenames(): ScopedFieldRenames {
  return { byParent: new Map(), byNodeId: new Map() }
}

function recordParentRename(renames: ScopedFieldRenames | undefined, parentPathKey: string, oldName: string, newName: string): void {
  if (!renames) return
  let map = renames.byParent.get(parentPathKey)
  if (!map) {
    map = new Map<string, string>()
    renames.byParent.set(parentPathKey, map)
  }
  map.set(oldName, newName)
}

function mergeScopedRenames(target: Map<string, ScopedFieldRenames>, key: string, source?: ScopedFieldRenames): void {
  if (!source || (source.byParent.size === 0 && source.byNodeId.size === 0)) return
  let dest = target.get(key)
  if (!dest) {
    dest = emptyScopedRenames()
    target.set(key, dest)
  }
  for (const [parentKey, map] of source.byParent) {
    for (const [oldName, newName] of map) recordParentRename(dest, parentKey, oldName, newName)
  }
  for (const [nodeId, newName] of source.byNodeId) dest.byNodeId.set(nodeId, newName)
}

function scrubStringAuthUrls(
  text: string,
  depth = 0,
): { value: string; changed: boolean } {
  if (!mightContainAuthUrlRaw(text)) return { value: text, changed: false }
  if (depth < 4) {
    const trimmed = text.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
      try {
        const inner = JSON.parse(text)
        if (unknownContainsAuthUrl(inner, new Set(), depth + 1)) {
          const res = scrubUnknownStringsAuthUrls(inner, new Set(), depth + 1)
          let reserialized = JSON.stringify(res.value)
          if (containsAuthUrl(reserialized)) reserialized = redactAuthUrls(reserialized)
          return { value: reserialized, changed: true }
        }
      } catch { /* non-JSON text */ }
    }
  }
  if (!containsAuthUrl(text)) return { value: text, changed: false }
  return { value: redactAuthUrls(text), changed: true }
}

function scrubUnknownStringsAuthUrls(
  value: unknown,
  seen = new Set<object>(),
  depth = 0,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    return scrubStringAuthUrls(value, depth)
  }
  if (!value || typeof value !== 'object') return { value, changed: false }
  if (seen.has(value)) return { value, changed: false }
  seen.add(value)
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const res = scrubUnknownStringsAuthUrls(item, seen, depth)
      if (res.changed) changed = true
      return res.value
    })
    return { value: changed ? next : value, changed }
  }
  let changed = false
  const out: Record<string, unknown> = {}
  const usedKeys = new Set<string>()
  for (const k of Object.keys(value)) {
    if (!containsAuthUrl(k)) usedKeys.add(k)
  }
  for (const [k, v] of Object.entries(value)) {
    let cleanKey = k
    if (containsAuthUrl(k)) {
      const base = deterministicRedactedFieldName(k)
      cleanKey = base
      let suffix = 2
      while (usedKeys.has(cleanKey)) cleanKey = `${base} ${suffix++}`
      usedKeys.add(cleanKey)
    }
    if (cleanKey !== k) changed = true
    const res = scrubUnknownStringsAuthUrls(v, seen, depth)
    if (res.changed) changed = true
    out[cleanKey] = res.value
  }
  return { value: changed ? out : value, changed }
}

function scrubScopedValueAuthUrls(
  value: unknown,
  renames: ScopedFieldRenames | undefined,
  fallbackRenames: ScopedFieldRenames | undefined,
  currentPath: readonly string[],
  seen = new Set<object>(),
  depth = 0,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    return scrubStringAuthUrls(value, depth)
  }
  if (!value || typeof value !== 'object') return { value, changed: false }
  if (seen.has(value)) return { value, changed: false }
  seen.add(value)
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const res = scrubScopedValueAuthUrls(item, renames, fallbackRenames, currentPath, seen, depth)
      if (res.changed) changed = true
      return res.value
    })
    return { value: changed ? next : value, changed }
  }
  let changed = false
  const out: Record<string, unknown> = {}
  const usedKeys = new Set<string>()
  for (const k of Object.keys(value)) {
    if (!containsAuthUrl(k)) usedKeys.add(k)
  }
  const parentKey = JSON.stringify(currentPath)
  const primaryScope = renames?.byParent.get(parentKey)
  const fallbackScope = fallbackRenames?.byParent.get(parentKey)
  for (const [k, v] of Object.entries(value)) {
    let cleanKey = k
    if (containsAuthUrl(k)) {
      const mapped = primaryScope?.get(k) ?? fallbackScope?.get(k)
      if (mapped && !usedKeys.has(mapped)) {
        cleanKey = mapped
      } else {
        const base = mapped ?? deterministicRedactedFieldName(k)
        cleanKey = base
        let suffix = 2
        while (usedKeys.has(cleanKey)) cleanKey = `${base} ${suffix++}`
      }
      usedKeys.add(cleanKey)
    }
    if (cleanKey !== k) changed = true
    const res = scrubScopedValueAuthUrls(v, renames, fallbackRenames, [...currentPath, cleanKey], seen, depth)
    if (res.changed) changed = true
    out[cleanKey] = res.value
  }
  return { value: changed ? out : value, changed }
}

function scrubPathSegmentsScoped(
  arr: unknown[],
  startIndex: number,
  renames?: ScopedFieldRenames,
  fallbackRenames?: ScopedFieldRenames,
  initialParentPath: readonly string[] = [],
): boolean {
  let changed = false
  const curPath: string[] = [...initialParentPath]
  for (let i = startIndex; i < arr.length; i++) {
    const seg = arr[i]
    if (typeof seg === 'string') {
      if (containsAuthUrl(seg)) {
        const parentKey = JSON.stringify(curPath)
        const mapped =
          renames?.byParent.get(parentKey)?.get(seg) ??
          fallbackRenames?.byParent.get(parentKey)?.get(seg) ??
          deterministicRedactedFieldName(seg)
        arr[i] = mapped
        curPath.push(mapped)
        changed = true
      } else {
        curPath.push(seg)
      }
    }
  }
  return changed
}

function scrubNodeIdSegments(
  arr: unknown[],
  nodeIdMap?: Map<string, string>,
  fallbackNodeIdMap?: Map<string, string>,
): boolean {
  let changed = false
  for (let i = 0; i < arr.length; i++) {
    const seg = arr[i]
    if (typeof seg === 'string' && containsAuthUrl(seg)) {
      arr[i] = nodeIdMap?.get(seg) ?? fallbackNodeIdMap?.get(seg) ?? deterministicRedactedUuid(seg)
      changed = true
    }
  }
  return changed
}

function scrubSchemaNodesAuthUrls(
  nodes: unknown[],
  renames?: ScopedFieldRenames,
  nodeIdMap?: Map<string, string>,
  preferredFieldNameByNodeId?: Map<string, string>,
  parentPath: readonly string[] = [],
): boolean {
  let changed = false
  const usedNames = new Set<string>()
  const parentPathKey = JSON.stringify(parentPath)
  for (const item of nodes) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const n = item as Record<string, unknown>
      if (typeof n.name === 'string' && !containsAuthUrl(n.name)) usedNames.add(n.name)
    }
  }
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const node = item as Record<string, unknown>
    const oldId = typeof node.id === 'string' ? node.id : undefined
    let currentId = oldId
    if (typeof node.id === 'string' && containsAuthUrl(node.id)) {
      const nextId = deterministicRedactedUuid(node.id)
      nodeIdMap?.set(node.id, nextId)
      node.id = nextId
      currentId = nextId
      changed = true
    }
    if (typeof node.name === 'string' && containsAuthUrl(node.name)) {
      const oldName = node.name
      const preferred =
        (oldId ? preferredFieldNameByNodeId?.get(oldId) : undefined) ??
        (currentId ? preferredFieldNameByNodeId?.get(currentId) : undefined)
      const base = deterministicRedactedFieldName(oldName)
      let candidate = preferred && !usedNames.has(preferred) ? preferred : base
      let suffix = 2
      while (usedNames.has(candidate)) candidate = `${base} ${suffix++}`
      usedNames.add(candidate)
      node.name = candidate
      recordParentRename(renames, parentPathKey, oldName, candidate)
      if (oldId) renames?.byNodeId.set(oldId, candidate)
      if (currentId) renames?.byNodeId.set(currentId, candidate)
      changed = true
    }
    if (typeof node.description === 'string' && containsAuthUrl(node.description)) {
      const scrubbed = redactAuthUrls(node.description).trim()
      if (scrubbed) {
        node.description = scrubbed
      } else {
        delete node.description
        delete node.descriptionSource
      }
      changed = true
    }
    if (Array.isArray(node.allowedValues) && node.allowedValues.some(v => typeof v === 'string' && containsAuthUrl(v))) {
      const seenAllowed = new Set<string>()
      const clean: unknown[] = []
      for (const v of node.allowedValues) {
        if (typeof v === 'string') {
          const next = containsAuthUrl(v) ? redactAuthUrls(v).trim() : v
          if (next && !seenAllowed.has(next)) {
            seenAllowed.add(next)
            clean.push(next)
          }
        } else {
          clean.push(v)
        }
      }
      if (clean.length >= 2) node.allowedValues = clean
      else delete node.allowedValues
      changed = true
    }
    if (Array.isArray(node.children)) {
      const childParentPath = typeof node.name === 'string' ? [...parentPath, node.name] : [...parentPath]
      if (scrubSchemaNodesAuthUrls(node.children, renames, nodeIdMap, preferredFieldNameByNodeId, childParentPath)) {
        changed = true
      }
    }
  }
  return changed
}

function scrubDefinitionAuthUrls(
  rawJson: string,
  renames?: ScopedFieldRenames,
  nodeIdMap?: Map<string, string>,
): { json: string; changed: boolean } {
  if (!mightContainAuthUrlRaw(rawJson)) return { json: rawJson, changed: false }
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch {
    return { json: redactAuthUrls(rawJson), changed: true }
  }
  if (!unknownContainsAuthUrl(parsed)) return { json: rawJson, changed: false }
  let changed = false
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const def = parsed as Record<string, unknown>
    if (typeof def.recordDescription === 'string' && containsAuthUrl(def.recordDescription)) {
      const scrubbed = sliceUtf16Safe(redactAuthUrls(def.recordDescription).trim(), 1_000).trim()
      def.recordDescription = scrubbed || 'Redacted record description'
      changed = true
    }
    if (Array.isArray(def.schemaNodes) && scrubSchemaNodesAuthUrls(def.schemaNodes, renames, nodeIdMap)) {
      changed = true
    }
  }
  // Catch any remaining string field in legacy/non-standard schema blobs.
  const generic = scrubUnknownStringsAuthUrls(parsed)
  if (generic.changed) {
    parsed = generic.value
    changed = true
  }
  return { json: changed ? JSON.stringify(parsed) : rawJson, changed }
}

function valueDigest(value: unknown): string | null {
  const parsed = durableValueSchema.safeParse(value)
  if (!parsed.success) return null
  const v = parsed.data
  const readings = v.disagreement?.map(entry => JSON.stringify([entry.path,
    entry.alternatives.map(a => JSON.stringify(a.value)).sort()])).sort()
  return createHash('sha256')
    .update(JSON.stringify([v.recordId, v.fieldId, v.node, v.processing, v.modelValue, readings]))
    .digest('hex')
}

function resultPathStartIndex(path: unknown[]): number {
  return path.length >= 2 && path[0] === 'records' && typeof path[1] === 'number' ? 2 : 0
}

function scrubSinglePart(
  path: string[],
  parsed: unknown,
  jobRenames?: ScopedFieldRenames,
  jobNodeIds?: Map<string, string>,
): {
  value: unknown
  oldDigest?: string | null
  newDigest?: string | null
  valueId?: string | null
  fieldRenames?: ScopedFieldRenames
  nodeIds?: Map<string, string>
  schemaPath?: string[]
  node?: SchemaNode
} {
  if (
    path.length >= 2 &&
    path[0] === 'snapshot' &&
    path[1] === 'values' &&
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed)
  ) {
    const oldDigest = valueDigest(parsed)
    const obj = parsed as Record<string, unknown>
    const localRenames = emptyScopedRenames()
    const localNodeIds = new Map<string, string>()
    if (typeof obj.fieldId === 'string' && containsAuthUrl(obj.fieldId)) {
      const nextFieldId = jobNodeIds?.get(obj.fieldId) ?? deterministicRedactedUuid(obj.fieldId)
      localNodeIds.set(obj.fieldId, nextFieldId)
      obj.fieldId = nextFieldId
    }
    if (obj.node && typeof obj.node === 'object' && !Array.isArray(obj.node)) {
      scrubSchemaNodesAuthUrls([obj.node], localRenames, localNodeIds, jobRenames?.byNodeId, [])
    }
    const rootSchemaPath =
      obj.node && typeof obj.node === 'object' && !Array.isArray(obj.node) && typeof (obj.node as Record<string, unknown>).name === 'string'
        ? [String((obj.node as Record<string, unknown>).name)]
        : []
    if (Array.isArray(obj.path)) {
      scrubPathSegmentsScoped(obj.path, resultPathStartIndex(obj.path), localRenames, jobRenames, [])
    }
    if (Array.isArray(obj.evidence)) {
      for (const ev of obj.evidence) {
        if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
          const producer = (ev as Record<string, unknown>).producer
          if (producer && typeof producer === 'object' && !Array.isArray(producer)) {
            const p = (producer as Record<string, unknown>).path
            if (Array.isArray(p)) scrubPathSegmentsScoped(p, resultPathStartIndex(p), localRenames, jobRenames, [])
          }
        }
      }
    }
    if (obj.check && typeof obj.check === 'object' && !Array.isArray(obj.check)) {
      const check = obj.check as Record<string, unknown>
      if (Array.isArray(check.judgments)) {
        for (const j of check.judgments) {
          if (j && typeof j === 'object' && !Array.isArray(j)) {
            const p = (j as Record<string, unknown>).path
            if (Array.isArray(p)) scrubPathSegmentsScoped(p, resultPathStartIndex(p), localRenames, jobRenames, [])
          }
        }
      }
      if (check.support && typeof check.support === 'object' && !Array.isArray(check.support)) {
        const sup = check.support as Record<string, unknown>
        if (Array.isArray(sup.judgments)) {
          for (const j of sup.judgments) {
            if (j && typeof j === 'object' && !Array.isArray(j)) {
              const p = (j as Record<string, unknown>).path
              if (Array.isArray(p)) scrubPathSegmentsScoped(p, resultPathStartIndex(p), localRenames, jobRenames, [])
            }
          }
        }
      }
    }
    if (Array.isArray(obj.disagreement)) {
      const scrubbedNode = obj.node && typeof obj.node === 'object' && !Array.isArray(obj.node) ? (obj.node as SchemaNode) : null
      for (const d of obj.disagreement) {
        if (d && typeof d === 'object' && !Array.isArray(d)) {
          const entry = d as Record<string, unknown>
          const p = entry.path
          // Disagreement paths address child SchemaNode IDs, NOT field names (durable-contract.ts).
          if (Array.isArray(p)) scrubNodeIdSegments(p, localNodeIds, jobNodeIds)
          const childNames = scrubbedNode && Array.isArray(p) ? schemaPathNames(scrubbedNode, p as string[]) : null
          const altPath = [...rootSchemaPath, ...(childNames ?? [])]
          if (Array.isArray(entry.alternatives)) {
            for (const alt of entry.alternatives) {
              if (alt && typeof alt === 'object' && !Array.isArray(alt) && Object.hasOwn(alt, 'value')) {
                const a = alt as Record<string, unknown>
                a.value = scrubScopedValueAuthUrls(a.value, localRenames, jobRenames, altPath).value
              }
            }
          }
        }
      }
    }
    if (Object.hasOwn(obj, 'modelValue')) {
      obj.modelValue = scrubScopedValueAuthUrls(obj.modelValue, localRenames, jobRenames, rootSchemaPath).value
    }
    const cleaned = scrubUnknownStringsAuthUrls(obj).value
    const canonicalCleaned = JSON.parse(canonicalJson(cleaned)) as Record<string, unknown>
    const newDigest = valueDigest(canonicalCleaned)
    return {
      value: canonicalCleaned,
      oldDigest,
      newDigest,
      valueId: typeof canonicalCleaned.id === 'string' ? canonicalCleaned.id : null,
      fieldRenames: localRenames,
      nodeIds: localNodeIds,
      schemaPath: rootSchemaPath,
      node: canonicalCleaned.node && typeof canonicalCleaned.node === 'object' && !Array.isArray(canonicalCleaned.node)
        ? (canonicalCleaned.node as SchemaNode)
        : undefined,
    }
  }
  if (path.length >= 2 && path[0] === 'snapshot' && path[1] === 'records') {
    const cleaned = scrubScopedValueAuthUrls(parsed, jobRenames, undefined, []).value
    return { value: JSON.parse(canonicalJson(cleaned)) }
  }
  if (path.length >= 2 && path[0] === 'snapshot' && path[1] === 'links' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const link = parsed as Record<string, unknown>
    if (Array.isArray(link.resultPath)) {
      scrubPathSegmentsScoped(link.resultPath, resultPathStartIndex(link.resultPath), jobRenames, undefined, [])
    }
    const cleaned = scrubUnknownStringsAuthUrls(link).value
    return { value: JSON.parse(canonicalJson(cleaned)) }
  }
  const cleaned = scrubUnknownStringsAuthUrls(parsed).value
  return { value: JSON.parse(canonicalJson(cleaned)) }
}

function mergeStringMap(target: Map<string, Map<string, string>>, key: string, source?: Map<string, string>): void {
  if (!source || source.size === 0) return
  let dest = target.get(key)
  if (!dest) {
    dest = new Map<string, string>()
    target.set(key, dest)
  }
  for (const [k, v] of source) dest.set(k, v)
}

function scrubCheckpointsAndParts(
  db: DatabaseSync,
  tableNames: Set<string>,
  taintedJobs: Set<string>,
  jobRenamesByJob: Map<string, ScopedFieldRenames>,
  jobNodeIdsByJob: Map<string, Map<string, string>>,
  renamesByJobValue: Map<string, ScopedFieldRenames>,
  nodeIdsByJobValue: Map<string, Map<string, string>>,
  schemaPathByJobValue: Map<string, string[]>,
  nodeByJobValue: Map<string, SchemaNode>,
): boolean {
  if (!tableNames.has('checkpoint') || !tableNames.has('part')) return false
  const candidateJobs = new Set<string>()
  for (const row of db.prepare('SELECT job,body FROM part').iterate()) {
    const body = String(row.body)
    if (mightContainAuthUrlRaw(body)) candidateJobs.add(String(row.job))
  }
  for (const row of db.prepare('SELECT job,header FROM checkpoint').iterate()) {
    const header = String(row.header)
    if (mightContainAuthUrlRaw(header)) candidateJobs.add(String(row.job))
  }
  if (!candidateJobs.size) return false

  // Verify candidate jobs actually contain a decoded auth URL in O(1) memory before touching parts.
  const confirmedJobs: string[] = []
  const scanJobParts = db.prepare('SELECT body FROM part WHERE job=?')
  const scanJobHeaders = db.prepare('SELECT header FROM checkpoint WHERE job=?')
  for (const jobId of candidateJobs) {
    let found = false
    for (const row of scanJobParts.iterate(jobId)) {
      const body = String(row.body)
      if (!mightContainAuthUrlRaw(body)) continue
      try {
        if (unknownContainsAuthUrl(JSON.parse(body))) { found = true; break }
      } catch {
        if (containsAuthUrl(body)) { found = true; break }
      }
    }
    if (!found) {
      for (const row of scanJobHeaders.iterate(jobId)) {
        const header = String(row.header)
        if (!mightContainAuthUrlRaw(header)) continue
        try {
          if (unknownContainsAuthUrl(JSON.parse(header))) { found = true; break }
        } catch {
          if (containsAuthUrl(header)) { found = true; break }
        }
      }
    }
    if (found) confirmedJobs.push(jobId)
  }
  if (!confirmedJobs.length) return false

  const selectVersions = db.prepare('SELECT version FROM checkpoint WHERE job=? ORDER BY version ASC')
  const selectHeader = db.prepare('SELECT header FROM checkpoint WHERE job=? AND version=?')
  const deleteParts = db.prepare('DELETE FROM part WHERE job=?')
  const updateCheckpoint = db.prepare('UPDATE checkpoint SET header=?, digest=? WHERE job=? AND version=?')
  const insertPart = db.prepare('INSERT INTO part(job,path,first,until,body) VALUES(?,?,?,NULL,?)')
  const closePart = db.prepare('UPDATE part SET until=? WHERE job=? AND path=? AND until IS NULL')
  const updateCorrDigest = tableNames.has('correction')
    ? db.prepare('UPDATE correction SET digest=? WHERE job=? AND valueId=? AND digest=?')
    : null
  const detachCorrDigest = tableNames.has('correction')
    ? db.prepare('UPDATE correction SET digest=? WHERE job=? AND valueId=? AND digest=? AND version<?')
    : null

  // Stream checkpoints one version at a time using a SQLite temp staging table so peak memory
  // stays bounded to a single snapshot even on 1,000-checkpoint Catalog jobs.
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS _scrub_part(
      path TEXT NOT NULL, first INTEGER NOT NULL, until INTEGER, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS temp._scrub_part_first ON _scrub_part(first);
  `)
  const clearTemp = db.prepare('DELETE FROM temp._scrub_part')
  const copyToTemp = db.prepare('INSERT INTO temp._scrub_part(path,first,until,body) SELECT path,first,until,body FROM part WHERE job=?')
  const selectTempAdded = db.prepare('SELECT path,body,until FROM temp._scrub_part WHERE first=?')

  try {
    for (const jobId of confirmedJobs) {
      clearTemp.run()
      copyToTemp.run(jobId)
      deleteParts.run(jobId)

      const versionNumbers = selectVersions.all(jobId).map(r => Number(r.version))
      const active = new Map<string, { path: string[]; value: unknown; until: unknown }>()
      const valueDigestHistory = new Map<string, Array<{ version: number; oldDigest: string; newDigest: string }>>()
      const jRenames = jobRenamesByJob.get(jobId)
      const jNodeIds = jobNodeIdsByJob.get(jobId)
      const jobScopeRenames = emptyScopedRenames()
      if (jRenames) {
        for (const [parentKey, map] of jRenames.byParent) {
          for (const [oldName, newName] of map) recordParentRename(jobScopeRenames, parentKey, oldName, newName)
        }
        for (const [nodeId, newName] of jRenames.byNodeId) jobScopeRenames.byNodeId.set(nodeId, newName)
      }
      let prevParts: Map<string, Part> | undefined

      for (const version of versionNumbers) {
        for (const [key, entry] of active) {
          if (entry.until === version) active.delete(key)
        }
        const addedParts = selectTempAdded.all(version) as Array<{ path: unknown; body: unknown; until: unknown }>
        // Process snapshot.values before snapshot.records/links so any node-derived scoped renames are
        // available for records/links even if selection.inputs.schema was absent or differed.
        addedParts.sort((a, b) => {
          const ap = String(a.path)
          const bp = String(b.path)
          const av = ap.startsWith('["snapshot","values",') ? 0 : 1
          const bv = bp.startsWith('["snapshot","values",') ? 0 : 1
          return av - bv
        })
        for (const part of addedParts) {
          const key = String(part.path)
          const path = JSON.parse(key) as string[]
          const rawBody = String(part.body)
          const parsed = JSON.parse(rawBody)
          let value: unknown = parsed
          if (mightContainAuthUrlRaw(rawBody) && unknownContainsAuthUrl(parsed)) {
            const scrubbed = scrubSinglePart(path, parsed, jobScopeRenames, jNodeIds)
            value = scrubbed.value
            if (scrubbed.fieldRenames) {
              for (const [parentKey, map] of scrubbed.fieldRenames.byParent) {
                for (const [oldName, newName] of map) recordParentRename(jobScopeRenames, parentKey, oldName, newName)
              }
              for (const [nodeId, newName] of scrubbed.fieldRenames.byNodeId) jobScopeRenames.byNodeId.set(nodeId, newName)
            }
            if (scrubbed.valueId) {
              const jobValKey = `${jobId}\0${scrubbed.valueId}`
              mergeScopedRenames(renamesByJobValue, jobValKey, scrubbed.fieldRenames)
              mergeStringMap(nodeIdsByJobValue, jobValKey, scrubbed.nodeIds)
              if (scrubbed.schemaPath) schemaPathByJobValue.set(jobValKey, scrubbed.schemaPath)
              if (scrubbed.node) nodeByJobValue.set(jobValKey, scrubbed.node)
              if (scrubbed.oldDigest && scrubbed.newDigest) {
                let hist = valueDigestHistory.get(scrubbed.valueId)
                if (!hist) {
                  hist = []
                  valueDigestHistory.set(scrubbed.valueId, hist)
                }
                hist.push({ version, oldDigest: scrubbed.oldDigest, newDigest: scrubbed.newDigest })
              }
            }
          } else if (
            path.length >= 2 &&
            path[0] === 'snapshot' &&
            path[1] === 'values' &&
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed)
          ) {
            const vid = typeof (parsed as Record<string, unknown>).id === 'string'
              ? String((parsed as Record<string, unknown>).id)
              : null
            const d = vid ? valueDigest(parsed) : null
            if (vid && d) {
              let hist = valueDigestHistory.get(vid)
              if (!hist) {
                hist = []
                valueDigestHistory.set(vid, hist)
              }
              hist.push({ version, oldDigest: d, newDigest: d })
            }
          }
          active.set(key, { path, value, until: part.until })
        }

        const rawHeader = String(selectHeader.get(jobId, version)?.header ?? '{}')
        let packetObj = JSON.parse(rawHeader) as Record<string, unknown>
        if (mightContainAuthUrlRaw(rawHeader) && unknownContainsAuthUrl(packetObj)) {
          packetObj = scrubUnknownStringsAuthUrls(packetObj).value as Record<string, unknown>
        }
        for (const entry of active.values()) {
          place(packetObj, entry.path, entry.value, active.size)
        }
        const { header, digest, parts } = partition(packetObj as Packet, prevParts)
        updateCheckpoint.run(header, digest, jobId, version)
        if (prevParts) {
          for (const [pathKey, oldPart] of prevParts) {
            if (!parts.has(pathKey) || parts.get(pathKey)!.body !== oldPart.body) {
              closePart.run(version, jobId, pathKey)
            }
          }
        }
        for (const [pathKey, newPart] of parts) {
          if (!prevParts?.has(pathKey) || prevParts.get(pathKey)!.body !== newPart.body) {
            insertPart.run(jobId, pathKey, version, newPart.body)
          }
        }
        prevParts = parts
      }

      if (updateCorrDigest && detachCorrDigest && valueDigestHistory.size > 0) {
        for (const [valueId, transitions] of valueDigestHistory) {
          if (!transitions.some(t => t.oldDigest !== t.newDigest)) continue
          const byNew = new Map<string, { oldDigests: Set<string>; latestOld: string; latestVersion: number }>()
          for (const t of transitions) {
            let entry = byNew.get(t.newDigest)
            if (!entry) {
              entry = { oldDigests: new Set(), latestOld: t.oldDigest, latestVersion: t.version }
              byNew.set(t.newDigest, entry)
            }
            entry.oldDigests.add(t.oldDigest)
            if (t.version >= entry.latestVersion) {
              entry.latestOld = t.oldDigest
              entry.latestVersion = t.version
            }
          }
          // Detach any earlier untainted digest that collided with a later destructively redacted version
          // BEFORE updating the latest version's digest, so superseded corrections never reactivate.
          for (const [newDigest, info] of byNew) {
            if (info.oldDigests.size > 1 && info.oldDigests.has(newDigest) && info.latestOld !== newDigest) {
              const superseded = createHash('sha256').update('free-superseded-digest:' + newDigest).digest('hex')
              detachCorrDigest.run(superseded, jobId, valueId, newDigest, info.latestVersion)
            }
          }
          for (const [newDigest, info] of byNew) {
            if (info.oldDigests.size === 1) {
              const [oldDigest] = info.oldDigests
              if (oldDigest && oldDigest !== newDigest) {
                updateCorrDigest.run(newDigest, jobId, valueId, oldDigest)
              }
            } else if (info.latestOld !== newDigest) {
              // Only update the latest version's pre-scrub digest when multiple distinct versions collapsed.
              updateCorrDigest.run(newDigest, jobId, valueId, info.latestOld)
            }
          }
        }
      }
      taintedJobs.add(jobId)
    }
  } finally {
    try { db.exec('DROP TABLE IF EXISTS temp._scrub_part') } catch { /* ignore cleanup error */ }
  }
  return true
}

function connectionKeyringAccountsForV7Row(
  profile: string,
  row: { id: string; provider: string; baseUrl: string; keyBinding: string; legacyModel: string | null },
  generation?: string | null,
): string[] {
  const accounts: string[] = []
  if (row.keyBinding === 'v1-model' && row.legacyModel) {
    accounts.push(
      connectionKeyringAccount(profile, {
        id: row.id,
        provider: row.provider,
        baseUrl: row.baseUrl,
        model: row.legacyModel,
      }),
    )
    return accounts
  }
  if (row.keyBinding === 'v2') {
    if (generation) {
      accounts.push(
        connectionKeyringAccountV2(
          profile,
          { id: row.id, provider: row.provider, baseUrl: row.baseUrl },
          generation,
        ),
      )
    }
    accounts.push(
      connectionKeyringAccountV2(profile, {
        id: row.id,
        provider: row.provider,
        baseUrl: row.baseUrl,
      }),
    )
    if (row.legacyModel) {
      accounts.push(
        connectionKeyringAccount(profile, {
          id: row.id,
          provider: row.provider,
          baseUrl: row.baseUrl,
          model: row.legacyModel,
        }),
      )
    }
  }
  return accounts
}

function readKeychainGensForScrub(db: DatabaseSync): Record<string, Record<string, string>> {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) return {}
  try {
    const row = db.prepare("SELECT value FROM preference WHERE key='keychainGen'").get()
    if (!row) return {}
    const parsed = JSON.parse(String(row.value))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, Record<string, string>>)
      : {}
  } catch {
    return {}
  }
}

function collectScrubbedKeyringAccounts(db: DatabaseSync): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connection'").get()) {
    return []
  }
  const cols = new Set(db.prepare('PRAGMA table_info(connection)').all().map(r => String(r.name)))
  const accounts = new Set<string>()
  if (cols.has('target')) {
    for (const row of db.prepare("SELECT profile,id,target,state FROM connection WHERE state<>'forgotten'").iterate()) {
      const rawTarget = String(row.target)
      if (!mightContainAuthUrlRaw(rawTarget) && !rawTarget.toLowerCase().includes('auth.openai.com')) continue
      try {
        const parsedTarget = JSON.parse(rawTarget) as Record<string, unknown>
        const base = typeof parsedTarget.baseUrl === 'string' ? parsedTarget.baseUrl : ''
        const badBase = isDisallowedAuthBaseUrl(base)
        if (!badBase && !unknownContainsAuthUrl(parsedTarget)) continue
        if (
          parsedTarget.credential === 'remembered' &&
          typeof parsedTarget.id === 'string' &&
          typeof parsedTarget.provider === 'string' &&
          typeof parsedTarget.baseUrl === 'string' &&
          typeof parsedTarget.model === 'string'
        ) {
          accounts.add(
            connectionKeyringAccount(String(row.profile), {
              id: parsedTarget.id,
              provider: parsedTarget.provider,
              baseUrl: parsedTarget.baseUrl,
              model: parsedTarget.model,
            }),
          )
        }
      } catch { /* leave unparseable connection row untouched */ }
    }
    return [...accounts]
  }
  const gensByProfile = readKeychainGensForScrub(db)
  for (const row of db
    .prepare("SELECT profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE state<>'forgotten'")
    .iterate()) {
    const base = String(row.baseUrl)
    const legacyModel = row.legacyModel == null ? null : String(row.legacyModel)
    const badBase = isDisallowedAuthBaseUrl(base) || containsAuthUrl(base)
    const badModel = Boolean(legacyModel && containsAuthUrl(legacyModel))
    if (!badBase && !badModel) continue
    if (String(row.credential) === 'remembered') {
      const profile = String(row.profile)
      const id = String(row.id)
      const gen = gensByProfile[profile]?.[id]
      for (const acct of connectionKeyringAccountsForV7Row(
        profile,
        {
          id,
          provider: String(row.provider),
          baseUrl: base,
          keyBinding: String(row.keyBinding),
          legacyModel,
        },
        gen,
      )) {
        accounts.add(acct)
      }
    }
  }
  return [...accounts]
}

function authCandidateSql(col: string, checkAuthHost = false): string {
  return `(instr(${col},'://')>0 OR instr(${col},'\\/')>0 OR instr(${col},'\\u00')>0 OR instr(${col},'\\U00')>0${
    checkAuthHost ? ` OR instr(lower(${col}),'auth.openai.com')>0` : ''
  })`
}

function rawJsonContainsAuthUrl(raw: string): boolean {
  if (!mightContainAuthUrlRaw(raw)) return false
  try {
    return unknownContainsAuthUrl(JSON.parse(raw))
  } catch {
    return containsAuthUrl(raw)
  }
}

function currentArchiveNeedsAuthScrub(db: DatabaseSync): boolean {
  const tableNames = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => String(r.name)),
  )
  if (tableNames.has('project')) {
    for (const row of db.prepare(`SELECT name FROM project WHERE ${authCandidateSql('name')}`).iterate()) {
      if (containsAuthUrl(String(row.name))) return true
    }
  }
  if (tableNames.has('extraction_schema')) {
    for (const row of db.prepare(`SELECT name FROM extraction_schema WHERE ${authCandidateSql('name')}`).iterate()) {
      if (containsAuthUrl(String(row.name))) return true
    }
  }
  if (tableNames.has('schema_revision')) {
    for (const row of db.prepare(
      `SELECT definition,summary,sourceCoverage FROM schema_revision WHERE ${authCandidateSql('definition')} OR ${authCandidateSql('summary')} OR (sourceCoverage IS NOT NULL AND ${authCandidateSql('sourceCoverage')})`,
    ).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.definition))) return true
      if (containsAuthUrl(String(row.summary))) return true
      if (row.sourceCoverage != null && rawJsonContainsAuthUrl(String(row.sourceCoverage))) return true
    }
  }
  if (tableNames.has('connection')) {
    const connCols = new Set(db.prepare('PRAGMA table_info(connection)').all().map(r => String(r.name)))
    if (connCols.has('target')) {
      for (const row of db.prepare(`SELECT target FROM connection WHERE ${authCandidateSql('target', true)}`).iterate()) {
        const raw = String(row.target)
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          const base = typeof parsed.baseUrl === 'string' ? parsed.baseUrl : ''
          if (isDisallowedAuthBaseUrl(base) || unknownContainsAuthUrl(parsed)) return true
        } catch { /* ignore unparseable row */ }
      }
    } else {
      for (const row of db
        .prepare(
          `SELECT name,baseUrl,legacyModel FROM connection WHERE ${authCandidateSql('name')} OR ${authCandidateSql('baseUrl', true)} OR (legacyModel IS NOT NULL AND ${authCandidateSql('legacyModel')})`,
        )
        .iterate()) {
        if (containsAuthUrl(String(row.name))) return true
        if (isDisallowedAuthBaseUrl(String(row.baseUrl))) return true
        if (row.legacyModel != null && containsAuthUrl(String(row.legacyModel))) return true
      }
    }
  }
  if (tableNames.has('route')) {
    for (const row of db.prepare(`SELECT modelId FROM route WHERE ${authCandidateSql('modelId')}`).iterate()) {
      if (containsAuthUrl(String(row.modelId))) return true
    }
  }
  if (tableNames.has('project_chat')) {
    for (const row of db.prepare(`SELECT entry FROM project_chat WHERE ${authCandidateSql('entry')}`).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.entry))) return true
    }
  }
  if (tableNames.has('selection')) {
    for (const row of db.prepare(`SELECT inputs FROM selection WHERE ${authCandidateSql('inputs', true)}`).iterate()) {
      const raw = String(row.inputs)
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const targetObj = parsed.target && typeof parsed.target === 'object' && !Array.isArray(parsed.target)
          ? (parsed.target as Record<string, unknown>)
          : null
        const targetBase = targetObj && typeof targetObj.baseUrl === 'string' ? targetObj.baseUrl : ''
        const reasoningObj = parsed.reasoningTarget && typeof parsed.reasoningTarget === 'object' && !Array.isArray(parsed.reasoningTarget)
          ? (parsed.reasoningTarget as Record<string, unknown>)
          : null
        const reasoningBase = reasoningObj && typeof reasoningObj.baseUrl === 'string' ? reasoningObj.baseUrl : ''
        if (isDisallowedAuthBaseUrl(targetBase) || isDisallowedAuthBaseUrl(reasoningBase) || unknownContainsAuthUrl(parsed)) return true
      } catch { /* ignore unparseable row */ }
    }
  }
  if (tableNames.has('checkpoint')) {
    for (const row of db.prepare(`SELECT header FROM checkpoint WHERE ${authCandidateSql('header')}`).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.header))) return true
    }
  }
  if (tableNames.has('part')) {
    for (const row of db.prepare(`SELECT body FROM part WHERE ${authCandidateSql('body')}`).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.body))) return true
    }
  }
  if (tableNames.has('command')) {
    for (const row of db.prepare(
      `SELECT payload,response FROM command WHERE ${authCandidateSql('payload')} OR ${authCandidateSql('response')}`,
    ).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.payload)) || rawJsonContainsAuthUrl(String(row.response))) return true
    }
  }
  if (tableNames.has('correction')) {
    const corrCols = new Set(db.prepare('PRAGMA table_info(correction)').all().map(r => String(r.name)))
    const hasCandidate = corrCols.has('candidate')
    const sql = hasCandidate
      ? `SELECT slot,decision,candidate FROM correction WHERE ${authCandidateSql('slot')} OR ${authCandidateSql('decision')} OR (candidate IS NOT NULL AND ${authCandidateSql('candidate')})`
      : `SELECT slot,decision FROM correction WHERE ${authCandidateSql('slot')} OR ${authCandidateSql('decision')}`
    for (const row of db.prepare(sql).iterate()) {
      if (rawJsonContainsAuthUrl(String(row.slot)) || rawJsonContainsAuthUrl(String(row.decision))) return true
      if (hasCandidate && row.candidate != null && rawJsonContainsAuthUrl(String(row.candidate))) return true
    }
  }
  if (tableNames.has('source_ingestion')) {
    for (const row of db.prepare(
      `SELECT name,sourcePath,errorMessage FROM source_ingestion WHERE ${authCandidateSql('name')} OR ${authCandidateSql('sourcePath')} OR (errorMessage IS NOT NULL AND ${authCandidateSql('errorMessage')})`,
    ).iterate()) {
      if (containsAuthUrl(String(row.name)) || containsAuthUrl(String(row.sourcePath))) return true
      if (row.errorMessage != null && containsAuthUrl(String(row.errorMessage))) return true
    }
  }
  return false
}

function scrubArchiveAuthUrls(
  db: DatabaseSync,
  scrubbedRememberedAccounts?: string[],
  verifiedDeletedKeyringAccounts?: ReadonlySet<string>,
): boolean {
  let modified = false
  const taintedJobs = new Set<string>()
  const tableNames = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => String(r.name)),
  )
  if (tableNames.has('advice')) {
    const rows = db.prepare('SELECT ordinal,body FROM advice ORDER BY ordinal ASC').all()
    const updateAdvice = db.prepare('UPDATE advice SET body=? WHERE ordinal=?')
    const deleteAdvice = db.prepare('DELETE FROM advice WHERE ordinal=?')
    for (const row of rows) {
      const rawBody = String(row.body)
      if (!mightContainAuthUrlRaw(rawBody)) continue
      let body: unknown
      try { body = JSON.parse(rawBody) } catch {
        deleteAdvice.run(row.ordinal)
        modified = true
        continue
      }
      if (!unknownContainsAuthUrl(body)) continue
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        deleteAdvice.run(row.ordinal)
        modified = true
        continue
      }
      const obj = body as Record<string, unknown>
      if (obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target)) {
        const target = { ...(obj.target as Record<string, unknown>) }
        for (const field of ['provider', 'model', 'baseUrl'] as const) {
          if (typeof target[field] === 'string' && containsAuthUrl(target[field])) {
            delete target[field]
          }
        }
        obj.target = target
      }
      if (typeof obj.question === 'string' && containsAuthUrl(obj.question)) delete obj.question
      if (typeof obj.answer === 'string' && containsAuthUrl(obj.answer)) delete obj.answer
      if (obj.definition !== undefined && unknownContainsAuthUrl(obj.definition)) delete obj.definition
      // Scrub any remaining nested auth URLs on surviving fields.
      const scrubbed = scrubUnknownStringsAuthUrls(obj).value as Record<string, unknown>
      const hasContent = Boolean(
        (typeof scrubbed.question === 'string' && scrubbed.question.trim()) ||
        (typeof scrubbed.answer === 'string' && scrubbed.answer.trim()) ||
        scrubbed.definition !== undefined,
      )
      if (!hasContent) {
        deleteAdvice.run(row.ordinal)
      } else {
        updateAdvice.run(JSON.stringify(scrubbed), row.ordinal)
      }
      modified = true
    }
  }
  if (tableNames.has('schema_revision')) {
    const cols = new Set(db.prepare('PRAGMA table_info(schema_revision)').all().map(r => String(r.name)))
    const hasSummary = cols.has('summary')
    const hasCoverage = cols.has('sourceCoverage')
    const selectCols = ['ordinal', 'definition', ...(hasSummary ? ['summary'] : []), ...(hasCoverage ? ['sourceCoverage'] : [])]
    const rows = db.prepare(`SELECT ${selectCols.join(',')} FROM schema_revision`).all()
    for (const row of rows) {
      const defRes = scrubDefinitionAuthUrls(String(row.definition))
      let summaryVal = hasSummary ? String(row.summary) : null
      let summaryChanged = false
      if (hasSummary && summaryVal !== null && containsAuthUrl(summaryVal)) {
        summaryVal = sliceUtf16Safe(redactAuthUrls(summaryVal).trim(), STEP_LABEL_LIMIT).trim() || 'Redacted template revision'
        summaryChanged = true
      }
      let coverageVal = hasCoverage && row.sourceCoverage != null ? String(row.sourceCoverage) : null
      let coverageChanged = false
      if (hasCoverage && coverageVal !== null && mightContainAuthUrlRaw(coverageVal)) {
        try {
          const parsedCov = JSON.parse(coverageVal)
          const resCov = scrubUnknownStringsAuthUrls(parsedCov)
          if (resCov.changed) {
            coverageVal = JSON.stringify(resCov.value)
            coverageChanged = true
          }
        } catch {
          coverageVal = null
          coverageChanged = true
        }
      }
      if (defRes.changed || summaryChanged || coverageChanged) {
        if (hasSummary && hasCoverage) {
          db.prepare('UPDATE schema_revision SET definition=?, summary=?, sourceCoverage=? WHERE ordinal=?')
            .run(defRes.json, summaryVal, coverageVal, row.ordinal)
        } else {
          db.prepare('UPDATE schema_revision SET definition=? WHERE ordinal=?').run(defRes.json, row.ordinal)
        }
        modified = true
      }
    }
  }
  if (tableNames.has('connection')) {
    const connCols = new Set(db.prepare('PRAGMA table_info(connection)').all().map(r => String(r.name)))
    if (connCols.has('target')) {
      const rows = db.prepare('SELECT profile,id,target,state FROM connection').all()
      const updateConn = db.prepare("UPDATE connection SET target=?, state='forgotten' WHERE profile=? AND id=?")
      const deleteAssign = tableNames.has('assignment')
        ? db.prepare('DELETE FROM assignment WHERE profile=? AND id=?')
        : null
      for (const row of rows) {
        const rawTarget = String(row.target)
        if (!mightContainAuthUrlRaw(rawTarget) && !rawTarget.toLowerCase().includes('auth.openai.com')) continue
        try {
          const parsedTarget = JSON.parse(rawTarget) as Record<string, unknown>
          const base = typeof parsedTarget.baseUrl === 'string' ? parsedTarget.baseUrl : ''
          const badBase = isDisallowedAuthBaseUrl(base)
          if (!badBase && !unknownContainsAuthUrl(parsedTarget)) continue
          // Verify the original OS keychain entry was already deleted before rewriting baseUrl so a
          // locked/unavailable OS keychain never leaves an orphaned credential after migration commits.
          if (
            String(row.state) !== 'forgotten' &&
            parsedTarget.credential === 'remembered' &&
            typeof parsedTarget.id === 'string' &&
            typeof parsedTarget.provider === 'string' &&
            typeof parsedTarget.baseUrl === 'string' &&
            typeof parsedTarget.model === 'string'
          ) {
            const account = connectionKeyringAccount(String(row.profile), {
              id: parsedTarget.id,
              provider: parsedTarget.provider,
              baseUrl: parsedTarget.baseUrl,
              model: parsedTarget.model,
            })
            if (verifiedDeletedKeyringAccounts && !verifiedDeletedKeyringAccounts.has(account)) {
              throw new ArchiveError('keyring_unavailable')
            }
            scrubbedRememberedAccounts?.push(account)
          }
          if (badBase) parsedTarget.baseUrl = 'https://redacted.invalid'
          const scrubbed = scrubUnknownStringsAuthUrls(parsedTarget).value
          deleteAssign?.run(row.profile, row.id)
          updateConn.run(JSON.stringify(scrubbed), row.profile, row.id)
          modified = true
        } catch (error) {
          if (error instanceof ArchiveError) throw error
          /* leave unparseable connection row untouched */
        }
      }
    } else {
      const rows = db.prepare('SELECT profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection').all()
      const updateName = db.prepare('UPDATE connection SET name=? WHERE profile=? AND id=?')
      const forgetConn = db.prepare(
        "UPDATE connection SET name=?, baseUrl=?, legacyModel=?, state='forgotten' WHERE profile=? AND id=?",
      )
      const gensByProfile = readKeychainGensForScrub(db)
      const deleteRoute = tableNames.has('route')
        ? db.prepare('DELETE FROM route WHERE profile=? AND connectionId=?')
        : null
      for (const row of rows) {
        const name = String(row.name)
        const base = String(row.baseUrl)
        const legacyModel = row.legacyModel == null ? null : String(row.legacyModel)
        const badBase = isDisallowedAuthBaseUrl(base) || containsAuthUrl(base)
        const badModel = Boolean(legacyModel && containsAuthUrl(legacyModel))
        const badName = containsAuthUrl(name)
        if (!badBase && !badModel && !badName) continue
        const cleanName = badName
          ? sliceUtf16Safe(redactAuthUrls(name).trim(), 200).trim() || 'Redacted connection'
          : name
        if (!badBase && !badModel) {
          updateName.run(cleanName, row.profile, row.id)
          modified = true
          continue
        }
        if (String(row.state) !== 'forgotten' && String(row.credential) === 'remembered') {
          const profile = String(row.profile)
          const id = String(row.id)
          const accounts = connectionKeyringAccountsForV7Row(
            profile,
            {
              id,
              provider: String(row.provider),
              baseUrl: base,
              keyBinding: String(row.keyBinding),
              legacyModel,
            },
            gensByProfile[profile]?.[id],
          )
          for (const account of accounts) {
            if (verifiedDeletedKeyringAccounts && !verifiedDeletedKeyringAccounts.has(account)) {
              throw new ArchiveError('keyring_unavailable')
            }
            scrubbedRememberedAccounts?.push(account)
          }
        }
        const cleanBase = badBase ? 'https://redacted.invalid' : base
        const cleanModel = badModel ? null : legacyModel
        deleteRoute?.run(row.profile, row.id)
        forgetConn.run(cleanName, cleanBase, cleanModel, row.profile, row.id)
        modified = true
      }
    }
  }
  if (tableNames.has('route')) {
    const deleteRouteByRole = db.prepare('DELETE FROM route WHERE profile=? AND role=?')
    for (const row of db.prepare('SELECT profile,role,modelId FROM route').all()) {
      if (containsAuthUrl(String(row.modelId))) {
        deleteRouteByRole.run(row.profile, row.role)
        modified = true
      }
    }
  }
  if (tableNames.has('project_chat')) {
    const rows = db.prepare('SELECT ordinal,entry FROM project_chat').all()
    const deleteChat = db.prepare('DELETE FROM project_chat WHERE ordinal=?')
    for (const row of rows) {
      const rawEntry = String(row.entry)
      if (!mightContainAuthUrlRaw(rawEntry)) continue
      let tainted = false
      try {
        tainted = unknownContainsAuthUrl(JSON.parse(rawEntry))
      } catch {
        tainted = containsAuthUrl(rawEntry)
      }
      if (tainted) {
        deleteChat.run(row.ordinal)
        modified = true
      }
    }
  }
  if (tableNames.has('extraction_schema')) {
    const rows = db.prepare('SELECT id,name FROM extraction_schema').all()
    const updateSchema = db.prepare('UPDATE extraction_schema SET name=? WHERE id=?')
    for (const row of rows) {
      const current = String(row.name)
      if (containsAuthUrl(current)) {
        updateSchema.run(sliceUtf16Safe(redactAuthUrls(current).trim(), 512).trim() || 'Redacted template', row.id)
        modified = true
      }
    }
  }
  if (tableNames.has('project')) {
    const rows = db.prepare('SELECT id,name FROM project').all()
    const updateProject = db.prepare('UPDATE project SET name=? WHERE id=?')
    for (const row of rows) {
      const current = String(row.name)
      if (containsAuthUrl(current)) {
        updateProject.run(sliceUtf16Safe(redactAuthUrls(current).trim(), 1_000).trim() || 'Redacted project', row.id)
        modified = true
      }
    }
  }
  const jobRenamesByJob = new Map<string, ScopedFieldRenames>()
  const jobNodeIdsByJob = new Map<string, Map<string, string>>()
  const renamesByJobValue = new Map<string, ScopedFieldRenames>()
  const nodeIdsByJobValue = new Map<string, Map<string, string>>()
  const schemaPathByJobValue = new Map<string, string[]>()
  const nodeByJobValue = new Map<string, SchemaNode>()
  if (tableNames.has('selection')) {
    const rows = db.prepare('SELECT job,id,inputs FROM selection').all()
    const updateSelection = db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?')
    for (const row of rows) {
      const rawInputs = String(row.inputs)
      if (!mightContainAuthUrlRaw(rawInputs) && !rawInputs.toLowerCase().includes('auth.openai.com')) continue
      try {
        const parsed = JSON.parse(rawInputs) as Record<string, unknown>
        const targetObj = parsed.target && typeof parsed.target === 'object' && !Array.isArray(parsed.target)
          ? (parsed.target as Record<string, unknown>)
          : null
        const targetBase = targetObj && typeof targetObj.baseUrl === 'string' ? targetObj.baseUrl : ''
        const reasoningObj = parsed.reasoningTarget && typeof parsed.reasoningTarget === 'object' && !Array.isArray(parsed.reasoningTarget)
          ? (parsed.reasoningTarget as Record<string, unknown>)
          : null
        const reasoningBase = reasoningObj && typeof reasoningObj.baseUrl === 'string' ? reasoningObj.baseUrl : ''
        const hasAuthBaseUrl = isDisallowedAuthBaseUrl(targetBase)
        const hasAuthReasoningBaseUrl = isDisallowedAuthBaseUrl(reasoningBase)
        if (!hasAuthBaseUrl && !hasAuthReasoningBaseUrl && !unknownContainsAuthUrl(parsed)) continue
        const jobId = String(row.job)
        const selRenames = emptyScopedRenames()
        const selNodeIds = new Map<string, string>()
        let changed = false
        if (hasAuthBaseUrl && targetObj) {
          // Keep target.baseUrl syntactically valid for pinnedTarget URL parsing while removing any auth endpoint.
          targetObj.baseUrl = 'https://redacted.invalid'
          changed = true
        }
        if (hasAuthReasoningBaseUrl && reasoningObj) {
          reasoningObj.baseUrl = 'https://redacted.invalid'
          changed = true
        }
        if (parsed.schema !== undefined) {
          const res = scrubDefinitionAuthUrls(JSON.stringify(parsed.schema), selRenames, selNodeIds)
          if (res.changed) {
            parsed.schema = JSON.parse(res.json)
            changed = true
          }
        }
        mergeScopedRenames(jobRenamesByJob, jobId, selRenames)
        mergeStringMap(jobNodeIdsByJob, jobId, selNodeIds)
        const rest = scrubUnknownStringsAuthUrls(parsed)
        if (rest.changed) changed = true
        if (changed) {
          updateSelection.run(JSON.stringify(rest.value), row.job, row.id)
          taintedJobs.add(jobId)
          modified = true
        }
      } catch { /* leave unparseable selection untouched */ }
    }
  }
  if (
    scrubCheckpointsAndParts(
      db,
      tableNames,
      taintedJobs,
      jobRenamesByJob,
      jobNodeIdsByJob,
      renamesByJobValue,
      nodeIdsByJobValue,
      schemaPathByJobValue,
      nodeByJobValue,
    )
  ) {
    modified = true
  }
  if (tableNames.has('command')) {
    const deleteCmd = db.prepare('DELETE FROM command WHERE id=?')
    for (const row of db.prepare('SELECT id,payload,response FROM command').all()) {
      const rawPayload = String(row.payload)
      const rawResponse = String(row.response)
      if (rawJsonContainsAuthUrl(rawPayload) || rawJsonContainsAuthUrl(rawResponse)) {
        deleteCmd.run(row.id)
        modified = true
      }
    }
  }
  if (tableNames.has('correction')) {
    const corrCols = new Set(db.prepare('PRAGMA table_info(correction)').all().map(r => String(r.name)))
    const hasCandidate = corrCols.has('candidate')
    const updateCorrection = hasCandidate
      ? db.prepare('UPDATE correction SET slot=?, decision=?, candidate=? WHERE project=? AND revision=?')
      : db.prepare('UPDATE correction SET slot=?, decision=? WHERE project=? AND revision=?')
    const pendingUpdates: Array<{
      project: string
      revision: number
      slot: string
      decision: string
      candidate: string | null
    }> = []
    const selectSql = hasCandidate
      ? 'SELECT project,revision,job,valueId,slot,decision,candidate FROM correction'
      : 'SELECT project,revision,job,valueId,slot,decision FROM correction'
    for (const row of db.prepare(selectSql).iterate()) {
      const rawSlot = String(row.slot)
      const rawDecision = String(row.decision)
      const rawCandidate = hasCandidate && row.candidate != null ? String(row.candidate) : null
      const jobId = String(row.job)
      const valueId = String(row.valueId)
      const jobValKey = `${jobId}\0${valueId}`
      const vRenames = renamesByJobValue.get(jobValKey)
      const jRenames = jobRenamesByJob.get(jobId)
      const vNodeIds = nodeIdsByJobValue.get(jobValKey)
      const jNodeIds = jobNodeIdsByJob.get(jobId)
      const valueSchemaPath = schemaPathByJobValue.get(jobValKey) ?? []
      const scrubbedNode = nodeByJobValue.get(jobValKey)
      let nextSlot = rawSlot
      let nextDecision = rawDecision
      let nextCandidate = rawCandidate
      let rowChanged = false
      let finalSlotArr: unknown[] | undefined
      if (mightContainAuthUrlRaw(rawSlot)) {
        try {
          const parsedSlot = JSON.parse(rawSlot)
          if (Array.isArray(parsedSlot)) {
            if (scrubPathSegmentsScoped(parsedSlot, 0, vRenames, jRenames, valueSchemaPath)) {
              nextSlot = JSON.stringify(parsedSlot)
              rowChanged = true
            }
            if (unknownContainsAuthUrl(parsedSlot)) {
              const res = scrubUnknownStringsAuthUrls(parsedSlot)
              if (res.changed) {
                nextSlot = JSON.stringify(res.value)
                rowChanged = true
              }
            }
            finalSlotArr = parsedSlot
          } else if (unknownContainsAuthUrl(parsedSlot)) {
            const res = scrubUnknownStringsAuthUrls(parsedSlot)
            if (res.changed) {
              nextSlot = JSON.stringify(res.value)
              rowChanged = true
            }
          }
        } catch { /* leave unparseable slot untouched */ }
      } else {
        try {
          const parsedSlot = JSON.parse(rawSlot)
          if (Array.isArray(parsedSlot)) finalSlotArr = parsedSlot
        } catch { /* ignore */ }
      }
      if (mightContainAuthUrlRaw(rawDecision)) {
        try {
          const parsedDecision = JSON.parse(rawDecision)
          if (unknownContainsAuthUrl(parsedDecision)) {
            let decChanged = false
            if (parsedDecision && typeof parsedDecision === 'object' && !Array.isArray(parsedDecision)) {
              const dec = parsedDecision as Record<string, unknown>
              if (Array.isArray(dec.path) && scrubPathSegmentsScoped(dec.path, resultPathStartIndex(dec.path), vRenames, jRenames, [])) {
                decChanged = true
              }
              if (Array.isArray(dec.approvedCells)) {
                for (const cellPath of dec.approvedCells) {
                  if (Array.isArray(cellPath) && scrubPathSegmentsScoped(cellPath, resultPathStartIndex(cellPath), vRenames, jRenames, [])) {
                    decChanged = true
                  }
                }
              }
              if (Array.isArray(dec.editedCells)) {
                for (const edit of dec.editedCells) {
                  if (edit && typeof edit === 'object' && !Array.isArray(edit)) {
                    const e = edit as Record<string, unknown>
                    if (Array.isArray(e.path) && scrubPathSegmentsScoped(e.path, resultPathStartIndex(e.path), vRenames, jRenames, [])) {
                      decChanged = true
                    }
                    if (Object.hasOwn(e, 'value')) {
                      const pathStrings = Array.isArray(e.path)
                        ? e.path.slice(resultPathStartIndex(e.path)).filter((s): s is string => typeof s === 'string')
                        : []
                      const editValRes = scrubScopedValueAuthUrls(e.value, vRenames, jRenames, pathStrings)
                      if (editValRes.changed) {
                        e.value = editValRes.value
                        decChanged = true
                      }
                    }
                  }
                }
              }
              if (Array.isArray(dec.choices)) {
                for (const choice of dec.choices) {
                  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
                    const c = choice as Record<string, unknown>
                    const p = c.path
                    if (Array.isArray(p) && scrubNodeIdSegments(p, vNodeIds, jNodeIds)) {
                      decChanged = true
                    }
                    if (Object.hasOwn(c, 'value')) {
                      const childNames = scrubbedNode && Array.isArray(p) ? schemaPathNames(scrubbedNode, p as string[]) : null
                      const choiceValRes = scrubScopedValueAuthUrls(c.value, vRenames, jRenames, [...valueSchemaPath, ...(childNames ?? [])])
                      if (choiceValRes.changed) {
                        c.value = choiceValRes.value
                        decChanged = true
                      }
                    }
                  }
                }
              }
              if (Object.hasOwn(dec, 'value')) {
                const slotStrings = finalSlotArr ? finalSlotArr.filter((s): s is string => typeof s === 'string') : []
                const valRes = scrubScopedValueAuthUrls(dec.value, vRenames, jRenames, [...valueSchemaPath, ...slotStrings])
                if (valRes.changed) {
                  dec.value = valRes.value
                  decChanged = true
                }
              }
            }
            const res = scrubUnknownStringsAuthUrls(parsedDecision)
            if (decChanged || res.changed) {
              nextDecision = JSON.stringify(res.value)
              rowChanged = true
            }
          }
        } catch { /* leave unparseable decision untouched */ }
      }
      if (rawCandidate !== null && mightContainAuthUrlRaw(rawCandidate)) {
        try {
          const parsedCandidate = JSON.parse(rawCandidate)
          if (unknownContainsAuthUrl(parsedCandidate)) {
            const res = scrubUnknownStringsAuthUrls(parsedCandidate)
            if (res.changed) {
              nextCandidate = JSON.stringify(res.value)
              rowChanged = true
            }
          }
        } catch {
          nextCandidate = null
          rowChanged = true
        }
      }
      if (rowChanged) {
        pendingUpdates.push({
          project: String(row.project),
          revision: Number(row.revision),
          slot: nextSlot,
          decision: nextDecision,
          candidate: nextCandidate,
        })
      }
    }
    for (const u of pendingUpdates) {
      if (hasCandidate) {
        updateCorrection.run(u.slot, u.decision, u.candidate, u.project, u.revision)
      } else {
        updateCorrection.run(u.slot, u.decision, u.project, u.revision)
      }
      modified = true
    }
  }
  if (tableNames.has('source_ingestion')) {
    const rows = db.prepare('SELECT id,name,sourcePath,errorMessage FROM source_ingestion').all()
    const updateIng = db.prepare('UPDATE source_ingestion SET name=?, sourcePath=?, errorMessage=? WHERE id=?')
    for (const row of rows) {
      const rawName = String(row.name)
      const rawPath = String(row.sourcePath)
      const rawErr = row.errorMessage == null ? null : String(row.errorMessage)
      const badName = containsAuthUrl(rawName)
      const badPath = containsAuthUrl(rawPath)
      const badErr = rawErr !== null && containsAuthUrl(rawErr)
      if (!badName && !badPath && !badErr) continue
      const nextName = badName
        ? (sliceUtf16Safe(redactAuthUrls(rawName).trim(), 255).trim() || 'redacted.pdf')
        : rawName
      const nextPath = badPath ? '' : rawPath
      const nextErr = badErr
        ? (sliceUtf16Safe(redactAuthUrls(rawErr!).trim(), 512).trim() || 'Document conversion failed.')
        : rawErr
      updateIng.run(nextName, nextPath, nextErr, row.id)
      modified = true
    }
  }
  // Stop any non-terminal job whose selection inputs or checkpoints were rewritten by auth-URL scrubbing:
  // redacted schema IDs/descriptions change Python's replay hash and derived valueIds, so leaving
  // such a job resumable could detach existing review decisions or re-issue paid calls.
  if (taintedJobs.size > 0 && tableNames.has('job')) {
    const stopJob = db.prepare(
      "UPDATE job SET state='stopped', intent='STOP', attempt=NULL, error=NULL WHERE id=? AND state NOT IN ('complete','stopped')",
    )
    const clearCalls = tableNames.has('call') ? db.prepare('DELETE FROM call WHERE job=?') : null
    for (const jobId of taintedJobs) {
      if (stopJob.run(jobId).changes > 0) {
        clearCalls?.run(jobId)
        modified = true
      }
    }
  }
  return modified
}

/**
 * P4R6-3: Durably records suspended non-terminal jobs that have committed checkpoints (`version > 0`)
/**
 * P4R6-3 + P4R7-3: Records a clean-restart boundary for every non-stopped job with saved checkpoints
 * (`version > 0`, including BOTH suspended AND completed extractions that can be reopened via
 * Change inputs, while continuing to exclude permanently `stopped` jobs) when connections/routes
 * are scrubbed for backup or restore.
 *
 * Stamps `cleanRestartAfterVersion` directly onto active/pending `selection.inputs` (which exists in
 * every supported archive version v0..v11, including pre-`preference` older backups!) AND mirrors the
 * floor into `preference['restoredCleanFloor']` whenever the `preference` table exists.
 */
function markRestoredJobsClean(db: DatabaseSync): boolean {
  const hasJob = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='job'").get()
  const hasSelection = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='selection'").get()
  if (!hasJob || !hasSelection) return false
  const jobCols = db.prepare('PRAGMA table_info(job)').all() as Array<{ name?: unknown }>
  const hasPendingSelection = jobCols.some(col => col.name === 'pendingSelection')
  const rows = db
    .prepare(
      hasPendingSelection
        ? "SELECT id, selection, pendingSelection, version FROM job WHERE state <> 'stopped' AND version > 0"
        : "SELECT id, selection, NULL AS pendingSelection, version FROM job WHERE state <> 'stopped' AND version > 0",
    )
    .all() as Array<{ id: string; selection: string; pendingSelection: string | null; version: number }>
  if (rows.length === 0) return false

  let changed = false
  const readSel = db.prepare('SELECT inputs FROM selection WHERE job=? AND id=?')
  const updateSel = db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?')
  for (const row of rows) {
    const id = String(row.id)
    const ver = Number(row.version)
    if (!Number.isSafeInteger(ver) || ver <= 0) continue
    const selIds = [String(row.selection)]
    if (typeof row.pendingSelection === 'string' && row.pendingSelection && row.pendingSelection !== selIds[0]) {
      selIds.push(row.pendingSelection)
    }
    for (const selId of selIds) {
      const selRow = readSel.get(id, selId) as { inputs?: string } | undefined
      if (!selRow || typeof selRow.inputs !== 'string') continue
      let parsed: unknown
      try { parsed = JSON.parse(selRow.inputs) } catch { continue }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const inputs = parsed as Record<string, unknown>
      const prevFloor =
        typeof inputs.cleanRestartAfterVersion === 'number' &&
        Number.isSafeInteger(inputs.cleanRestartAfterVersion) &&
        inputs.cleanRestartAfterVersion > 0
          ? inputs.cleanRestartAfterVersion
          : 0
      if (prevFloor < ver || 'cleanRestart' in inputs) {
        inputs.cleanRestartAfterVersion = Math.max(prevFloor, ver)
        delete inputs.cleanRestart
        updateSel.run(canonicalJson(inputs), id, selId)
        changed = true
      }
    }
  }

  const hasPref = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()
  if (hasPref) {
    const existing: Record<string, number> = {}
    const prevRow = db.prepare("SELECT value FROM preference WHERE key='restoredCleanFloor'").get() as
      | { value?: string }
      | undefined
    if (prevRow && typeof prevRow.value === 'string') {
      try {
        const parsed = JSON.parse(prevRow.value) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) existing[k] = v
          }
        }
      } catch { /* replace malformed value cleanly */ }
    }
    let prefChanged = false
    for (const row of rows) {
      const id = String(row.id)
      const ver = Number(row.version)
      if (!Number.isSafeInteger(ver) || ver <= 0) continue
      if ((existing[id] ?? 0) < ver) {
        existing[id] = ver
        prefChanged = true
      }
    }
    if (prefChanged) {
      db.prepare(
        "INSERT INTO preference(key, value) VALUES('restoredCleanFloor', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(existing))
      changed = true
    }
  }

  return changed
}

function scrubBackupKeychainPreferences(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) return false
  // Keychain generation and pending-account journals are keyed by the local archive filesystem path
  // and reference OS keychain entries bound to this machine — never copy or restore them across backups.
  // Clear any pending local compaction marker as well because backups are created via VACUUM INTO.
  const result = db.prepare(
    "DELETE FROM preference WHERE key IN ('keychainGen','keychainPendingDelete','keychainPendingStage','archiveVacuumPending')",
  ).run()
  if (
    db.prepare(
      "SELECT 1 FROM preference WHERE key IN ('keychainGen','keychainPendingDelete','keychainPendingStage','archiveVacuumPending') LIMIT 1",
    ).get()
  ) {
    invalid()
  }
  return result.changes > 0
}

function scrubBackupSnapshot(db: DatabaseSync, hasConnections: boolean): void {
  db.exec('PRAGMA secure_delete=ON')
  let modified = false
  if (hasConnections) {
    // A restored archive must never reconnect to credentials bound to its old path.
    const hasRoute = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='route'").get()
    const hasAssign = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignment'").get()
    if (hasRoute) db.exec('DELETE FROM route')
    if (hasAssign) db.exec('DELETE FROM assignment')
    db.exec('DELETE FROM connection')
    if (db.prepare('SELECT 1 FROM connection').get()) invalid()
    if (hasRoute && db.prepare('SELECT 1 FROM route').get()) invalid()
    if (hasAssign && db.prepare('SELECT 1 FROM assignment').get()) invalid()
    modified = true
  }
  if (scrubBackupKeychainPreferences(db)) {
    modified = true
  }
  if (markRestoredJobsClean(db)) {
    modified = true
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_ingestion'").get()) {
    // Host filesystem paths and non-backed-up staged hashes must never leave the machine inside a backup archive.
    if (db.prepare("UPDATE source_ingestion SET sourcePath='', sha256='' WHERE sourcePath<>'' OR sha256<>''").run().changes > 0) {
      modified = true
    }
  }
  if (scrubArchiveAuthUrls(db)) {
    modified = true
  }
  if (modified) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkpoint'").get()) {
      verifyCheckpoints(db)
    }
    // Compact the backup file so no scrubbed bytes remain in unallocated SQLite pages on disk.
    db.exec('VACUUM')
  }
}

function schemaNodesContainAuthUrl(nodes: readonly SchemaNode[]): boolean {
  for (const node of nodes) {
    if (containsAuthUrl(node.id) || containsAuthUrl(node.name)) return true
    if (node.description && containsAuthUrl(node.description)) return true
    if (node.allowedValues?.some(v => containsAuthUrl(v))) return true
    if (node.children && schemaNodesContainAuthUrl(node.children)) return true
  }
  return false
}

function definitionContainsAuthUrl(def: SavedSchemaDefinition): boolean {
  return containsAuthUrl(def.recordDescription) || schemaNodesContainAuthUrl(def.schemaNodes)
}

export const legacyLibraryV1 = `
CREATE TABLE IF NOT EXISTS project(
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name))>0)
) STRICT;
CREATE TABLE IF NOT EXISTS document(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64), UNIQUE(projectId,sha256)
) STRICT;
CREATE TABLE IF NOT EXISTS source_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, documentId TEXT NOT NULL REFERENCES document ON DELETE CASCADE,
  generation TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64), manifest TEXT NOT NULL CHECK(length(manifest)=64),
  info TEXT NOT NULL CHECK(json_valid(info)),
  UNIQUE(documentId,generation)
) STRICT;
CREATE TABLE IF NOT EXISTS schema_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  definition TEXT NOT NULL CHECK(json_valid(definition)), approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1))
) STRICT;
CREATE INDEX IF NOT EXISTS project_jobs ON job(project);
CREATE INDEX IF NOT EXISTS project_schema ON schema_revision(projectId,ordinal);
`

export const legacyAdviceV2 = `
CREATE TABLE IF NOT EXISTS advice(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE INDEX IF NOT EXISTS project_advice ON advice(projectId,ordinal);`

export const legacyQueueV4 = `
CREATE TABLE IF NOT EXISTS job(
  id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
  source TEXT NOT NULL, project TEXT NOT NULL, selection TEXT NOT NULL, priority INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','interrupted','paused','stopped','complete','failed')),
  intent TEXT NOT NULL CHECK(intent IN ('RUN','PAUSE','STOP')),
  attempt TEXT, epoch INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, error TEXT,
  FOREIGN KEY(id,selection) REFERENCES selection(job,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS unfinished ON job(source) WHERE state NOT IN ('complete','stopped');
CREATE TABLE IF NOT EXISTS selection(
  job TEXT REFERENCES job(id) ON DELETE CASCADE, id TEXT, inputs TEXT NOT NULL CHECK(json_valid(inputs)),
  PRIMARY KEY(job,id)
) STRICT;
CREATE TABLE IF NOT EXISTS checkpoint(
  job TEXT, version INTEGER, selection TEXT NOT NULL, attempt TEXT NOT NULL, seq INTEGER NOT NULL,
  digest TEXT NOT NULL, header TEXT NOT NULL, format INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(job,version), UNIQUE(job,attempt,seq),
  FOREIGN KEY(job,selection) REFERENCES selection(job,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS part(
  job TEXT, path TEXT, first INTEGER, until INTEGER, body TEXT NOT NULL,
  PRIMARY KEY(job,path,first), FOREIGN KEY(job,first) REFERENCES checkpoint(job,version) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS current_part ON part(job,path) WHERE until IS NULL;
CREATE TABLE IF NOT EXISTS call(
  job TEXT REFERENCES job(id) ON DELETE CASCADE, id TEXT, attempt TEXT NOT NULL, answered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(job,id)
) STRICT;
`

export const legacyReviewsV4 = `
CREATE TABLE IF NOT EXISTS correction(
  project TEXT, revision INTEGER, job TEXT NOT NULL, version INTEGER NOT NULL, valueId TEXT NOT NULL,
  slot TEXT NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL CHECK(json_valid(decision)),
  PRIMARY KEY(project,revision), FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS corrected_values ON correction(job,valueId,slot,revision);
CREATE TABLE IF NOT EXISTS finalization(
  job TEXT, version INTEGER, revision INTEGER, PRIMARY KEY(job,version,revision),
  FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS review_limit(
  job TEXT, version INTEGER, revision INTEGER NOT NULL, PRIMARY KEY(job,version),
  FOREIGN KEY(job,version) REFERENCES checkpoint ON DELETE CASCADE
) STRICT;
CREATE TRIGGER IF NOT EXISTS seal_review AFTER INSERT ON checkpoint WHEN new.version>1 BEGIN
  INSERT INTO review_limit SELECT new.job,new.version-1,coalesce(max(revision),0)
    FROM correction WHERE project=(SELECT project FROM job WHERE id=new.job);
END;
`

export const legacyLibraryV5 = `
CREATE TABLE IF NOT EXISTS project(
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name))>0)
) STRICT;
CREATE TABLE IF NOT EXISTS document(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64), UNIQUE(projectId,sha256)
) STRICT;
CREATE TABLE IF NOT EXISTS source_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, documentId TEXT NOT NULL REFERENCES document ON DELETE CASCADE,
  generation TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64), manifest TEXT NOT NULL CHECK(length(manifest)=64),
  info TEXT NOT NULL CHECK(json_valid(info)),
  UNIQUE(documentId,generation)
) STRICT;` + extractionSchemaDdl + schemaRevisionDdl + `
CREATE INDEX IF NOT EXISTS project_jobs ON job(project);
`

export const legacyConnectionsV6 = `
CREATE TABLE IF NOT EXISTS connection(
  profile TEXT, id TEXT, target TEXT NOT NULL CHECK(json_valid(target)),
  state TEXT NOT NULL CHECK(state IN ('pending','active','revoked','forgotten')), PRIMARY KEY(profile,id)
) STRICT;
CREATE TABLE IF NOT EXISTS assignment(
  profile TEXT, role TEXT CHECK(role IN ('chat','schema','extract')), id TEXT NOT NULL, PRIMARY KEY(profile,role),
  FOREIGN KEY(profile,id) REFERENCES connection
) STRICT;`

export const preferencesDdl = `
CREATE TABLE IF NOT EXISTS preference(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK(json_valid(value))
) STRICT;`

export const legacyJobSourceIndex = "CREATE UNIQUE INDEX IF NOT EXISTS unfinished ON job(source) WHERE state NOT IN ('complete','stopped');"
const queueV5 = queue.replace(jobSourceIndex, legacyJobSourceIndex)
const upgradeToV11 = 'DROP INDEX unfinished;' + jobSourceIndex
const schemaV7 = queueV5 + library + projectChat + preferencesDdl + batchTables + connections
const additionsV8 = PROJECT_SPREADSHEET_DDL + SUGGESTION_DDL

// Compare the declared version against its complete schema, including indexes and triggers.
function catalog(db: DatabaseSync, opening = false) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > CURRENT_VERSION)
    throw new ArchiveError('unsupported_version')
  if (db.prepare('PRAGMA application_id').get()?.application_id !== 0) invalid()
  const schema = (db: DatabaseSync) => db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type<>'table' OR name NOT IN ('sqlite_stat1','sqlite_stat4') ORDER BY type,name"
  ).all()
  const actual = schema(db)
  const initialized = !!actual.length, hasConnections = actual.some(row => row.name === 'connection')
  const expected = new DatabaseSync(':memory:')
  try {
    if (!opening || initialized || version !== 0) {
      if (version >= 8) {
        expected.exec(schemaV7 + additionsV8)
        if (version >= 9) expected.exec(REPROCESS_DDL)
        if (version >= 10) expected.exec(SCHEMA_OPERATIONS_DDL)
        if (version >= 11) expected.exec(upgradeToV11)
      } else if (version === 7) {
        expected.exec(schemaV7)
      } else if (version === 6) {
        expected.exec(queueV5 + library + projectChat + preferencesDdl + batchTables)
      } else if (version === 5) {
        expected.exec(queueV5 + legacyLibraryV5 + projectChat + preferencesDdl)
      } else if (version === 4) {
        expected.exec(legacyQueueV4 + legacyLibraryV5 + projectChat + preferencesDdl)
      } else {
        expected.exec(legacyQueueV4 + legacyLibraryV1)
        if (version === 2 || version === 3) expected.exec(legacyAdviceV2)
        if (version === 3) expected.exec(preferencesDdl)
      }
      if (version < 7 && hasConnections) expected.exec(legacyConnectionsV6)
      if (actual.some(row => row.name === 'correction')) {
        expected.exec(version >= 5 ? reviews : legacyReviewsV4)
      }
    }
    if (JSON.stringify(actual) !== JSON.stringify(schema(expected))) invalid()
  } finally { expected.close() }
  return { version, initialized, hasConnections }
}

function verifyHistory(db: DatabaseSync, initialized: boolean, verifyDigests = true) {
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) invalid()
  if (initialized && db.prepare(`SELECT 1 FROM job j LEFT JOIN checkpoint c ON c.job=j.id GROUP BY j.id
      HAVING count(c.version)<>j.version OR min(c.version)<>1 OR max(c.version)<>j.version
    UNION ALL SELECT 1 FROM checkpoint WHERE format<>1 OR NOT json_valid(header) OR json_type(header)<>'object' OR length(digest)<>64
    UNION ALL SELECT 1 FROM part WHERE NOT json_valid(path) OR json_type(path)<>'array' OR NOT json_valid(body)
      OR until<=first OR until>(SELECT version FROM job WHERE id=part.job)`).get()) invalid()
  if (initialized && verifyDigests) {
    try { verifyCheckpoints(db) } catch { invalid() }
  }
}

function verifySpreadsheetMapping(names: Set<string>, mapping: Record<string, string>, nodes: SchemaNode[]) {
  const fields = new Set<string>()
  function visit(children: SchemaNode[]) {
    for (const node of children) {
      if (node.children?.length) visit(node.children)
      else fields.add(node.id)
    }
  }
  visit(nodes)
  if (names.size !== fields.size || names.size !== Object.keys(mapping).length) invalid()
  for (const name of names) {
    if (!Object.hasOwn(mapping, name) || !fields.delete(mapping[name])) invalid()
  }
}

// The v8 tables have no legacy format to repair. Refuse to rewrite immutable
// versions or pins, even when opening a backup with a matching file checksum.
function verifySuggestionData(db: DatabaseSync) {
  try {
    if (db.prepare('PRAGMA foreign_key_check(project_spreadsheet_version)').get() ||
        db.prepare('PRAGMA foreign_key_check(batch_schema_suggestion)').get()) invalid()
    const headers = new Map<string, Set<string>>()
    for (const row of db.prepare('SELECT * FROM project_spreadsheet_version').iterate()) {
      const names = validateSpreadsheetVersion(row)
      if (unknownContainsAuthUrl(row)) invalid()
      for (const name of names) if (isGoldFilenameColumn(name)) names.delete(name)
      headers.set(String(row.id), names)
    }
    const foreignPin = db.prepare(`
      SELECT 1 FROM document WHERE id=? AND projectId<>?
      UNION ALL SELECT 1 FROM source_revision WHERE id=? AND documentId<>?`)
    const suggestions = db.prepare(`
      SELECT s.*, sr.extractionSchemaId AS savedSchemaId, sr.projectId AS savedProject, sr.revisionNumber AS savedNumber,
             v.projectId AS spreadsheetProject
      FROM batch_schema_suggestion s
      LEFT JOIN schema_revision sr ON sr.id=s.savedRevisionId
      LEFT JOIN project_spreadsheet_version v ON v.id=s.spreadsheetId`)
    for (const row of suggestions.iterate()) {
      if ((row.spreadsheetId !== null && row.spreadsheetProject !== row.projectId) ||
          (row.savedRevisionId !== null && (row.savedProject !== row.projectId || row.savedNumber !== 1)) ||
          unknownContainsAuthUrl(row)) invalid()
      const suggestion = parseStoredSuggestion(row)
      if (suggestion.projectSpreadsheetVersionId) {
        const names = headers.get(suggestion.projectSpreadsheetVersionId)
        if (!names || !suggestion.columnFieldMapping || !suggestion.proposal) invalid()
        verifySpreadsheetMapping(names, suggestion.columnFieldMapping, suggestion.proposal.schemaNodes)
      }
      // Removing a source preserves its past suggestions. A surviving source
      // or revision must still belong to the original project and document.
      for (const pin of suggestion.sources) {
        if (foreignPin.get(pin.sourceDocumentId, row.projectId, pin.sourceRepresentationRevisionId, pin.sourceDocumentId))
          invalid()
      }
    }
  } catch { invalid() }
}

function check(db: DatabaseSync, mode: 'open' | 'copy' | 'deep' = 'deep') {
  const opening = mode === 'open'
  const { version, initialized, hasConnections } = catalog(db, opening)
  if (version >= 8) verifySuggestionData(db)
  if (version >= 9 && !validReprocessing(db)) invalid()
  if (version >= 10 && !validSchemaOperations(db)) invalid()
  if (initialized && db.prepare(`SELECT 1 FROM document d WHERE instr(name,char(0))
      OR NOT EXISTS (SELECT 1 FROM source_revision WHERE documentId=d.id)`).get()) invalid()
  // Validate the keep set before Library.reconcile can discard anything, including at a normal startup.
  const rows = initialized ? db.prepare(`SELECT s.id,s.generation,s.info,s.digest,s.manifest,d.sha256,d.name
    FROM source_revision s LEFT JOIN document d ON d.id=s.documentId`).all() : []
  for (const row of rows) {
    if (!isDocumentName(String(row.name)) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(String(row.id)) ||
        !/^[a-f0-9]{64}$/.test(String(row.sha256))) invalid()
  }
  // Only moves and upgrades scan history. A unique (job,version) and these bounds prove contiguity.
  if (!opening || version !== CURRENT_VERSION) {
    // Hash only the stable snapshot after VACUUM INTO, never twice during a backup.
    verifyHistory(db, initialized, mode !== 'copy')
  }
  return { version, initialized, hasConnections, rows }
}

// Validate every component before following it, including junctions and parent folders.
export function location(input: string, create = false) {
  // Rust canonicalize() prefixes local Windows paths with the verbatim namespace.
  if (process.platform === 'win32' && input.startsWith('\\\\?\\')) input = input.slice(4)
  if (!isAbsolute(input) || (process.platform === 'win32' ? !/^[a-z]:[\\/]/i.test(input) : input.includes('\\'))) invalid()
  let folder = parse(input).root
  const parts = input.slice(folder.length).split(/[\\/]/).filter(Boolean)
  if (!parts.length || parts.some(p => /[. ]$|[:\0]/.test(p))) invalid()
  const name = create ? parts.pop()! : ''
  for (const part of parts) {
    folder = join(folder, part)
    if (!lstatSync(folder).isDirectory()) invalid()
  }
  return join(realpathSync.native(folder), name)
}

function file(path: string, max = Infinity) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > max) invalid()
  return path
}

function digest(path: string) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const n = readSync(fd, buffer)
      if (!n) return hash.digest('hex')
      hash.update(buffer.subarray(0, n))
    }
  } finally { closeSync(fd) }
}

// SQLite holds the SHA-256 of each PDF and result manifest. Each manifest covers its pages.
function assets(rows: ReturnType<typeof check>['rows'], source: string, destination?: string) {
  const output = destination ?? source
  if (destination) for (const name of ['pdfs', 'runs']) mkdirSync(join(output, name), { mode: 0o700 })
  function transfer(name: string, limit: number) {
    const path = file(join(source, name), limit)
    if (destination) copyFileSync(path, join(output, name), constants.COPYFILE_EXCL)
  }
  const copied = new Set<string>()
  if (rows.length) for (const dir of ['pdfs', 'runs']) if (!lstatSync(join(source, dir)).isDirectory()) invalid()
  for (const row of rows) {
    const id = String(row.id), sha256 = String(row.sha256)
    const pdf = join('pdfs', sha256 + '.pdf'), run = join('runs', id)
    if (!copied.has(pdf)) {
      transfer(pdf, 100 * 1024 * 1024)
      if (destination) flush(join(output, pdf))
      copied.add(pdf)
    }
    const result = join(run, 'result'), pages = join(result, 'pages'), manifest = join(result, 'result.json')
    for (const dir of [run, result, pages]) if (!lstatSync(join(source, dir)).isDirectory()) invalid()
    if (destination) mkdirSync(join(output, pages), { recursive: true, mode: 0o700 })
    transfer(manifest, 32 * 1024 * 1024)
    const count = JSON.parse(readFileSync(join(output, manifest), 'utf8')).page_count
    if (!Number.isInteger(count) || count < 1 || count > 2000 || readdirSync(join(source, pages)).length !== count) invalid()
    for (let n = 1; n <= count; n++) transfer(join(pages, n + '.json'), 128 * 1024 * 1024)
    if (verify({ runDir: join(output, run), pdf: join(output, pdf), sha256, generation: String(row.generation),
      digest: String(row.digest), info: JSON.parse(String(row.info)) }, !!destination) !== row.manifest) invalid()
  }
}

export type MigrateOptions = {
  deletedKeyringAccounts?: ReadonlySet<string>
  deleteKeyringAccount?: (account: string) => void
  vacuum?: (db: DatabaseSync) => void
}

const VACUUM_PENDING_KEY = 'archiveVacuumPending'

function hasArchiveVacuumPending(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) return false
  const row = db.prepare('SELECT value FROM preference WHERE key=?').get(VACUUM_PENDING_KEY) as
    | { value?: unknown }
    | undefined
  return row?.value === '1'
}

function setArchiveVacuumPendingInTx(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) return
  db.prepare(
    "INSERT INTO preference(key, value) VALUES(?, '1') ON CONFLICT(key) DO UPDATE SET value='1'",
  ).run(VACUUM_PENDING_KEY)
}

function runArchiveCompaction(db: DatabaseSync, options?: MigrateOptions): void {
  try {
    if (options?.vacuum) options.vacuum(db)
    else db.exec('VACUUM')
  } catch {
    throw new ArchiveError('compaction_failed')
  }
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) {
      db.prepare('DELETE FROM preference WHERE key=?').run(VACUUM_PENDING_KEY)
    }
  } catch {
    throw new ArchiveError('compaction_failed')
  }
}

function preflightMigrate(db: DatabaseSync) {
  if (db.isTransaction) invalid()
  const { version, initialized, rows } = check(db, 'open')
  const path = db.location()
  if (path) {
    const root = location(dirname(path))
    const database = lstatSync(path)
    if (!database.isFile() || database.nlink !== 1) invalid()
    // A missing database beside old files is not a new profile. Reconcile would delete them.
    const directories = ['pdfs', 'runs', 'staging', 'ingestions']
    if (!initialized && readdirSync(root).some(name =>
      name !== basename(path) && name !== 'archive.lock' && !directories.includes(name))) invalid()
    for (const name of directories) {
      const dir = join(root, name), stat = lstatSync(dir, { throwIfNoEntry: false })
      if (stat && (!stat.isDirectory() || !initialized && readdirSync(dir).length)) invalid()
    }
    if (version !== CURRENT_VERSION) assets(rows, root)
  }
  return { version, initialized, rows }
}

/**
 * Validates an archive read-only and returns any remembered OS keychain account identifiers
 * whose DB rows will be scrubbed by `migrate()` so startup can delete them BEFORE committing.
 */
export function pendingScrubbedKeyringAccounts(db: DatabaseSync): string[] {
  try {
    const { version, initialized } = preflightMigrate(db)
    if (version === CURRENT_VERSION && currentArchiveNeedsAuthScrub(db)) {
      verifyHistory(db, initialized, true)
    }
    return collectScrubbedKeyringAccounts(db)
  } catch (error) {
    throw error instanceof ArchiveError ? error : Error('migration_failed')
  }
}

function upgradeQueueAndReviewsToV5(db: DatabaseSync, now: string): void {
  const baseMs = Date.parse(now)
  const ts = (offset: number) => new Date(baseMs + offset).toISOString()
  const hasReviews = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='correction'").get()
  const tempTables = [
    '_mig_job', '_mig_selection', '_mig_checkpoint', '_mig_part', '_mig_call',
    '_mig_correction', '_mig_finalization', '_mig_review_limit',
  ]
  const dropTemps = () => {
    for (const t of tempTables) {
      try { db.exec(`DROP TABLE IF EXISTS temp.${t}`) } catch { /* ignore cleanup error */ }
    }
  }
  dropTemps()
  try {
    db.exec('CREATE TEMP TABLE _mig_job AS SELECT rowid AS _rowid, id, request, fingerprint, source, project, selection, priority, state, intent, attempt, epoch, version, error FROM job ORDER BY rowid ASC')
    db.exec('CREATE TEMP TABLE _mig_selection AS SELECT rowid AS _rowid, job, id, inputs FROM selection ORDER BY rowid ASC')
    db.exec('CREATE TEMP TABLE _mig_checkpoint AS SELECT rowid AS _rowid, job, version, selection, attempt, seq, digest, header, format FROM checkpoint ORDER BY rowid ASC')
    db.exec('CREATE TEMP TABLE _mig_part AS SELECT rowid AS _rowid, job, path, first, until, body FROM part ORDER BY rowid ASC')
    db.exec('CREATE TEMP TABLE _mig_call AS SELECT rowid AS _rowid, job, id, attempt, answered FROM call ORDER BY rowid ASC')
    if (hasReviews) {
      db.exec('CREATE TEMP TABLE _mig_correction AS SELECT rowid AS _rowid, project, revision, job, version, valueId, slot, digest, decision FROM correction ORDER BY rowid ASC')
      db.exec('CREATE TEMP TABLE _mig_finalization AS SELECT rowid AS _rowid, job, version, revision FROM finalization ORDER BY rowid ASC')
      db.exec('CREATE TEMP TABLE _mig_review_limit AS SELECT rowid AS _rowid, job, version, revision FROM review_limit ORDER BY rowid ASC')
      db.exec('DROP TRIGGER IF EXISTS seal_review; DROP TABLE review_limit; DROP TABLE finalization; DROP TABLE correction;')
    }
    db.exec('DROP TABLE call; DROP TABLE part; DROP TABLE checkpoint; DROP TABLE selection; DROP TABLE job;')

    db.exec(queueV5)
    db.exec('CREATE INDEX IF NOT EXISTS project_jobs ON job(project);')

    const insertJob = db.prepare(`INSERT INTO job(
      id,request,fingerprint,source,project,selection,priority,state,intent,attempt,epoch,version,error,
      createdAt,controlVersion,pendingSelection,pendingResume,generation
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,0,1)`)
    const jobs = db.prepare('SELECT * FROM temp._mig_job ORDER BY _rowid ASC').all()
    for (let i = 0; i < jobs.length; i++) {
      const r = jobs[i]!
      insertJob.run(
        r.id, r.request, r.fingerprint, r.source, r.project, r.selection, r.priority,
        r.state, r.intent, r.attempt, r.epoch, r.version, r.error, ts(i),
      )
    }

    const insertSel = db.prepare(`INSERT INTO selection(
      job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs
    ) VALUES(?,?,?,?,NULL,'[]',?)`)
    const selOrdByJob = new Map<string, number>()
    const selections = db.prepare('SELECT * FROM temp._mig_selection ORDER BY _rowid ASC').all()
    for (let i = 0; i < selections.length; i++) {
      const r = selections[i]!
      const jobId = String(r.job)
      const ord = (selOrdByJob.get(jobId) ?? 0) + 1
      selOrdByJob.set(jobId, ord)
      insertSel.run(r.job, r.id, ord, ts(i), r.inputs)
    }

    const insertCp = db.prepare(`INSERT INTO checkpoint(
      job,version,selection,attempt,seq,digest,header,format,createdAt
    ) VALUES(?,?,?,?,?,?,?,?,?)`)
    const checkpoints = db.prepare('SELECT * FROM temp._mig_checkpoint ORDER BY _rowid ASC').all()
    for (let i = 0; i < checkpoints.length; i++) {
      const r = checkpoints[i]!
      insertCp.run(r.job, r.version, r.selection, r.attempt, r.seq, r.digest, r.header, r.format, ts(i))
    }

    const insertPart = db.prepare('INSERT INTO part(job,path,first,until,body) VALUES(?,?,?,?,?)')
    for (const r of db.prepare('SELECT * FROM temp._mig_part ORDER BY _rowid ASC').iterate()) {
      insertPart.run(r.job, r.path, r.first, r.until, r.body)
    }

    const insertCall = db.prepare('INSERT INTO call(job,id,attempt,answered) VALUES(?,?,?,?)')
    for (const r of db.prepare('SELECT * FROM temp._mig_call ORDER BY _rowid ASC').iterate()) {
      insertCall.run(r.job, r.id, r.attempt, r.answered)
    }

    if (hasReviews) {
      db.exec(reviews)
      const valuesCache = new Map<string, Map<string, DurableValue> | undefined>()
      const loadValuesAt = (jobId: string, ver: number): Map<string, DurableValue> | undefined => {
        const cacheKey = `${jobId}\0${ver}`
        if (valuesCache.has(cacheKey)) return valuesCache.get(cacheKey)
        const cp = db.prepare('SELECT header FROM checkpoint WHERE job=? AND version=?').get(jobId, ver)
        if (!cp) {
          valuesCache.set(cacheKey, undefined)
          return undefined
        }
        try {
          const packet = JSON.parse(String(cp.header)) as Record<string, unknown>
          for (const part of db
            .prepare('SELECT path,body FROM part WHERE job=? AND first<=? AND (until IS NULL OR until>?)')
            .iterate(jobId, ver, ver)) {
            place(packet, JSON.parse(String(part.path)), JSON.parse(String(part.body)))
          }
          const rawVals = (packet.snapshot as { values?: unknown } | undefined)?.values
          if (!Array.isArray(rawVals)) {
            valuesCache.set(cacheKey, undefined)
            return undefined
          }
          const parsed = durableValueSchema.array().safeParse(rawVals)
          const map = parsed.success ? new Map(parsed.data.map(v => [v.id, v])) : undefined
          valuesCache.set(cacheKey, map)
          return map
        } catch {
          valuesCache.set(cacheKey, undefined)
          return undefined
        }
      }

      const insertCorr = db.prepare(`INSERT INTO correction(
        project,revision,id,job,version,valueId,valueRevision,slot,digest,decision,included,candidate,createdAt
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?)`)
      const valRevByKey = new Map<string, number>()
      // Fold legacy v4 single-cell rows into canonical v5 `__cells__` snapshots with explicit `approvedCells`
      // and carry cumulative cell state across snapshots while the underlying table digest is unchanged (#4, #12).
      const cellStateByValue = new Map<
        string,
        {
          digest: string
          approved: Map<string, ResultPath>
          edited: Map<string, { relPath: ResultPath; value: CellEdit['value'] }>
        }
      >()
      const corrections = db.prepare('SELECT * FROM temp._mig_correction ORDER BY revision ASC, _rowid ASC').all()
      for (let i = 0; i < corrections.length; i++) {
        const r = corrections[i]!
        const jobId = String(r.job)
        const ver = Number(r.version)
        const valueId = String(r.valueId)
        const rawSlot = String(r.slot)
        const rowDigest = String(r.digest)
        const key = `${jobId}\0${valueId}`
        const valRev = (valRevByKey.get(key) ?? 0) + 1
        valRevByKey.set(key, valRev)
        // Migrated v4 rows have candidate = NULL and cannot supply guidance, so included MUST stay 0 (#19).
        const included = 0
        let outSlot = rawSlot
        let outDecision = String(r.decision)
        if (rawSlot === '[]') {
          try {
            const parsed = JSON.parse(outDecision) as { action?: unknown }
            if (parsed.action !== 'APPROVED') cellStateByValue.delete(key)
          } catch { /* ignore */ }
        } else if (rawSlot !== CELLS_SLOT) {
          outSlot = CELLS_SLOT
          try {
            const parsed = JSON.parse(outDecision) as {
              action?: string
              path?: ResultPath
              value?: CellEdit['value']
            }
            const value = loadValuesAt(jobId, ver)?.get(valueId)
            const matchesValue = value !== undefined && rowDigest === legacyValueDigest(value)
            if (matchesValue && value) {
              let state = cellStateByValue.get(key)
              if (!state || state.digest !== rowDigest) {
                state = { digest: rowDigest, approved: new Map(), edited: new Map() }
                cellStateByValue.set(key, state)
              }
              const relPath = JSON.parse(rawSlot) as ResultPath
              if (parsed.action === 'PENDING') {
                state.approved.delete(rawSlot)
                state.edited.delete(rawSlot)
              } else if (parsed.action === 'APPROVED') {
                state.edited.delete(rawSlot)
                state.approved.set(rawSlot, relPath)
              } else if (parsed.action === 'EDITED' && parsed.value !== undefined) {
                state.approved.delete(rawSlot)
                state.edited.set(rawSlot, { relPath, value: parsed.value })
              }
              const approvedCells = [...state.approved.values()].map(
                rel => [...value.path, ...rel] as ResultPath,
              )
              const editedCells: CellEdit[] = [...state.edited.values()].map(({ relPath: rel, value: cellVal }) => ({
                path: [...value.path, ...rel] as ResultPath,
                value: cellVal,
              }))
              const cells = tableCellReview(value)
              const complete = cells.wholeValue && approvedCells.length + editedCells.length === cells.paths.length
              outDecision = JSON.stringify({
                action: complete ? 'APPROVED' : 'PENDING',
                approvedCells,
                ...(editedCells.length ? { editedCells } : {}),
                evidence: [],
                included: false,
              })
            } else {
              // Historical cell row whose snapshot value no longer matches: still mark `approvedCells`
              // so Undo classifies it as a cell decision, never a whole-value decision.
              outDecision = JSON.stringify({
                ...parsed,
                approvedCells: [],
                evidence: [],
                included: false,
              })
            }
          } catch {
            outDecision = JSON.stringify({ action: 'PENDING', approvedCells: [], evidence: [], included: false })
          }
        }
        insertCorr.run(
          r.project, r.revision, randomUUID(), jobId, ver, valueId, valRev,
          outSlot, r.digest, outDecision, included, ts(i),
        )
      }

      const insertFin = db.prepare(
        'INSERT INTO finalization(job,version,revision,id,decisionDigest,createdAt) VALUES(?,?,?,?,?,?)',
      )
      const fins = db.prepare('SELECT * FROM temp._mig_finalization ORDER BY _rowid ASC').all()
      for (let i = 0; i < fins.length; i++) {
        const r = fins[i]!
        const jobId = String(r.job)
        const ver = Number(r.version)
        const rev = Number(r.revision)
        const decisionDigest = computeCutDigestFromDb(db, jobId, ver, rev, loadValuesAt(jobId, ver))
        insertFin.run(jobId, ver, rev, randomUUID(), decisionDigest, ts(i))
      }

      const insertLimit = db.prepare('INSERT INTO review_limit(job,version,revision) VALUES(?,?,?)')
      for (const r of db.prepare('SELECT * FROM temp._mig_review_limit ORDER BY _rowid ASC').iterate()) {
        insertLimit.run(r.job, r.version, r.revision)
      }
    }
  } finally {
    dropTemps()
  }
}

function upgradeToV6(db: DatabaseSync, now: string): void {
  const baseMs = Date.parse(now)
  const ts = (offset: number) => new Date(baseMs + offset).toISOString()
  const dbPath = db.location()
  const profileRoot = dbPath ? dirname(dbPath) : null
  const uuidRe = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
  const dropTemps = () => {
    for (const t of ['_mig_project', '_mig_document']) {
      try { db.exec(`DROP TABLE IF EXISTS temp.${t}`) } catch { /* ignore cleanup error */ }
    }
  }
  dropTemps()
  try {
    db.exec('CREATE TEMP TABLE _mig_project AS SELECT rowid AS _rowid, id, name FROM project ORDER BY rowid ASC')
    db.exec('CREATE TEMP TABLE _mig_document AS SELECT rowid AS _rowid, id, projectId, name, sha256 FROM document ORDER BY rowid ASC')
    db.exec('DROP TABLE document; DROP TABLE project;')
    db.exec(projectDdl + documentDdl)

    const insertProject = db.prepare('INSERT INTO project(id,name,createdAt) VALUES(?,?,?)')
    const projects = db.prepare('SELECT id,name FROM temp._mig_project ORDER BY _rowid ASC').all()
    for (let i = 0; i < projects.length; i++) {
      const r = projects[i]!
      insertProject.run(r.id, r.name, ts(i))
    }

    const latestRevStmt = db.prepare('SELECT id FROM source_revision WHERE documentId=? ORDER BY ordinal DESC LIMIT 1')
    const insertDoc = db.prepare('INSERT INTO document(id,projectId,name,sha256,createdAt,pageCount) VALUES(?,?,?,?,?,?)')
    const documents = db.prepare('SELECT id,projectId,name,sha256 FROM temp._mig_document ORDER BY _rowid ASC').all()
    for (let i = 0; i < documents.length; i++) {
      const r = documents[i]!
      let pageCount = 0
      if (profileRoot) {
        const rev = latestRevStmt.get(r.id)
        if (rev && typeof rev.id === 'string') {
          try {
            const raw = readFileSync(join(profileRoot, 'runs', rev.id, 'result', 'result.json'), 'utf8')
            const manifest = JSON.parse(raw) as { page_count?: unknown }
            if (typeof manifest.page_count === 'number' && Number.isInteger(manifest.page_count) && manifest.page_count > 0) {
              pageCount = manifest.page_count
            }
          } catch { /* fallback to 0 when run manifest is absent */ }
        }
      }
      insertDoc.run(r.id, r.projectId, r.name, r.sha256, ts(i), pageCount)
    }

    db.exec(batchTables)

    // Backfill first-class batch_extraction & batch_extraction_member rows from existing batch/sample jobs.
    const validProjects = new Set(db.prepare('SELECT id FROM project').all().map(r => String(r.id)))
    const validSchemas = new Set(db.prepare('SELECT id FROM schema_revision').all().map(r => String(r.id)))
    const validDocs = new Set(db.prepare('SELECT id FROM document').all().map(r => String(r.id)))
    const validRevs = new Set(db.prepare('SELECT id FROM source_revision').all().map(r => String(r.id)))

    type Group = {
      batchId: string
      projectId: string
      schemaRevisionId: string
      strategy: 'ARTICLE' | 'CATALOG'
      trial: number
      createdAt: string
      targetId: string
      target?: BatchTargetDigestIdentity
      reasoningTarget?: BatchTargetDigestIdentity
      options: unknown
      startPage: number | null
      catalogConcurrency: number
      members: Array<{ extractionId: string; sourceDocumentId: string; sourceRevisionId: string }>
      docIndex: Map<string, number>
    }
    const groups = new Map<string, Group>()
    const jobRows = db.prepare(`
      SELECT j.id AS extractionId, j.project AS projectId, j.source AS sourceRevisionId,
             j.createdAt AS createdAt, r.documentId AS sourceDocumentId,
             coalesce(s1.inputs, sc.inputs) AS rawInputs
      FROM job j
      LEFT JOIN selection s1 ON s1.job=j.id AND s1.ordinal=1
      JOIN selection sc ON sc.job=j.id AND sc.id=j.selection
      LEFT JOIN source_revision r ON r.id=j.source
      ORDER BY j.rowid ASC
    `).all()

    for (const row of jobRows) {
      const extractionId = String(row.extractionId)
      const projectId = String(row.projectId)
      const sourceRevisionId = String(row.sourceRevisionId)
      const sourceDocumentId = row.sourceDocumentId == null ? '' : String(row.sourceDocumentId)
      if (!validProjects.has(projectId) || !validRevs.has(sourceRevisionId) || !validDocs.has(sourceDocumentId)) {
        continue
      }
      let inputs: Record<string, unknown>
      try { inputs = JSON.parse(String(row.rawInputs)) as Record<string, unknown> } catch { continue }
      const rawBatchId = typeof inputs.batchId === 'string' && uuidRe.test(inputs.batchId) ? inputs.batchId : null
      const mode = typeof inputs.mode === 'string' ? inputs.mode : null
      if (!rawBatchId && mode !== 'batch' && mode !== 'sample') continue
      const schemaRevisionId = typeof inputs.schemaRevisionId === 'string' ? inputs.schemaRevisionId : ''
      const strategy = inputs.strategy === 'ARTICLE' || inputs.strategy === 'CATALOG' ? inputs.strategy : null
      if (!validSchemas.has(schemaRevisionId) || !strategy) continue
      const batchId = rawBatchId ?? extractionId
      let group = groups.get(batchId)
      if (!group) {
        const asDigestTarget = (raw: unknown): BatchTargetDigestIdentity | undefined => {
          const norm = normalizeLegacyTarget(raw)
          if (norm) return norm
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
          const r = raw as Record<string, unknown>
          if (
            typeof r.id === 'string' &&
            typeof r.provider === 'string' &&
            typeof r.model === 'string' &&
            typeof r.baseUrl === 'string' &&
            typeof r.credential === 'string'
          ) {
            return {
              id: r.id,
              provider: r.provider === 'codex' ? 'codex-cli' : r.provider,
              model: r.model,
              baseUrl: r.baseUrl,
              credential: r.credential,
            }
          }
          return undefined
        }
        const targetObj = inputs.target && typeof inputs.target === 'object' && !Array.isArray(inputs.target)
          ? (inputs.target as Record<string, unknown>)
          : null
        const targetId = typeof targetObj?.id === 'string' ? targetObj.id : ''
        const targetDigest = asDigestTarget(inputs.target)
        const reasoningDigestRaw = asDigestTarget(inputs.reasoningTarget)
        const reasoningDigest =
          reasoningDigestRaw &&
          targetDigest &&
          (reasoningDigestRaw.id !== targetDigest.id ||
            reasoningDigestRaw.provider !== targetDigest.provider ||
            reasoningDigestRaw.model !== targetDigest.model ||
            reasoningDigestRaw.baseUrl !== targetDigest.baseUrl ||
            reasoningDigestRaw.credential !== targetDigest.credential)
            ? reasoningDigestRaw
            : undefined
        const startPage = typeof inputs.startPage === 'number' && Number.isInteger(inputs.startPage) && inputs.startPage >= 1
          ? inputs.startPage
          : null
        const catalogConcurrency = typeof inputs.catalogConcurrency === 'number' && Number.isInteger(inputs.catalogConcurrency)
          ? inputs.catalogConcurrency
          : 1
        group = {
          batchId,
          projectId,
          schemaRevisionId,
          strategy,
          trial: mode === 'sample' ? 1 : 0,
          createdAt: String(row.createdAt || now),
          targetId,
          ...(targetDigest ? { target: targetDigest } : {}),
          ...(reasoningDigest ? { reasoningTarget: reasoningDigest } : {}),
          options: inputs.options ?? {},
          startPage,
          catalogConcurrency,
          members: [],
          docIndex: new Map(),
        }
        groups.set(batchId, group)
      }
      if (group.projectId !== projectId) continue
      const existingIdx = group.docIndex.get(sourceDocumentId)
      if (existingIdx !== undefined) {
        group.members[existingIdx] = { extractionId, sourceDocumentId, sourceRevisionId }
      } else {
        group.docIndex.set(sourceDocumentId, group.members.length)
        group.members.push({ extractionId, sourceDocumentId, sourceRevisionId })
      }
    }

    const insertBatch = db.prepare(`
      INSERT INTO batch_extraction(id,projectId,schemaRevisionId,strategy,trial,selectionDigest,createdAt)
      VALUES(?,?,?,?,?,?,?)
    `)
    const insertMember = db.prepare(`
      INSERT INTO batch_extraction_member(batchId,ordinal,extractionId,sourceDocumentId,sourceRevisionId)
      VALUES(?,?,?,?,?)
    `)
    for (const group of groups.values()) {
      if (group.members.length === 0) continue
      const selectionDigest = computeBatchSelectionDigest({
        projectId: group.projectId,
        schemaRevisionId: group.schemaRevisionId,
        strategy: group.strategy,
        sourceRevisionIds: group.members.map(m => m.sourceRevisionId),
        options: group.options,
        targetId: group.targetId,
        ...(group.target ? { target: group.target } : {}),
        ...(group.reasoningTarget ? { reasoningTarget: group.reasoningTarget } : {}),
        startPage: group.startPage,
        catalogConcurrency: group.catalogConcurrency,
      })
      insertBatch.run(
        group.batchId,
        group.projectId,
        group.schemaRevisionId,
        group.strategy,
        group.trial,
        selectionDigest,
        group.createdAt,
      )
      for (let i = 0; i < group.members.length; i++) {
        const m = group.members[i]!
        insertMember.run(group.batchId, i, m.extractionId, m.sourceDocumentId, m.sourceRevisionId)
      }
    }
  } finally {
    dropTemps()
  }
}

function upgradeToV7(db: DatabaseSync): void {
  const hasConnection = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connection'").get()
  if (!hasConnection) {
    db.exec(connections)
    return
  }
  const connCols = new Set(db.prepare('PRAGMA table_info(connection)').all().map(r => String(r.name)))
  if (!connCols.has('target')) {
    db.exec(connections)
    return
  }
  const hasAssignment = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignment'").get()
  const dropTemps = () => {
    for (const t of ['_mig_connection', '_mig_assignment']) {
      try { db.exec(`DROP TABLE IF EXISTS temp.${t}`) } catch { /* ignore cleanup error */ }
    }
  }
  dropTemps()
  try {
    db.exec('CREATE TEMP TABLE _mig_connection AS SELECT rowid AS _rowid, profile, id, target, state FROM connection ORDER BY rowid ASC')
    if (hasAssignment) {
      db.exec('CREATE TEMP TABLE _mig_assignment AS SELECT rowid AS _rowid, profile, role, id FROM assignment ORDER BY rowid ASC')
      db.exec('DROP TABLE assignment')
    }
    db.exec('DROP TABLE connection')
    db.exec(connections)

    type MigratedMeta = {
      id: string
      provider: ProviderKind
      model: string
      contextTokens: number
      maxTokens: number
      active: boolean
    }
    const metaByKey = new Map<string, MigratedMeta>()
    const insertConn = db.prepare(`
      INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state)
      VALUES(?,?,?,?,?,?,?,?,?)
    `)
    for (const row of db.prepare('SELECT profile,id,target,state FROM temp._mig_connection ORDER BY _rowid ASC').all()) {
      const profile = String(row.profile)
      const id = String(row.id)
      const state = String(row.state)
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(String(row.target)) as Record<string, unknown>
      } catch {
        invalid()
      }
      const rawProvider = parsed.provider === 'codex' ? 'codex-cli' : String(parsed.provider ?? '')
      const providerParsed = providerKindSchema.safeParse(rawProvider)
      if (!providerParsed.success) invalid()
      const provider = providerParsed.data
      const model = typeof parsed.model === 'string' ? parsed.model : ''
      const baseUrl =
        provider === 'codex-cli' && (!parsed.baseUrl || parsed.baseUrl === '')
          ? 'codex://local'
          : typeof parsed.baseUrl === 'string'
            ? parsed.baseUrl
            : ''
      const rawCred = parsed.credential === 'remembered' || parsed.credential === 'session' || parsed.credential === 'none'
        ? parsed.credential
        : 'none'
      const keyBinding = rawCred === 'remembered' ? 'v1-model' : 'none'
      const legacyModel = model || null
      const name = defaultConnectionName(provider, model)
      insertConn.run(profile, id, name, provider, baseUrl, rawCred, keyBinding, legacyModel, state)

      const fallbackLimits = resolveModelLimits(provider, model || 'default')
      const ctx =
        typeof parsed.contextTokens === 'number' && Number.isSafeInteger(parsed.contextTokens) && parsed.contextTokens > 0
          ? parsed.contextTokens
          : fallbackLimits.contextTokens
      const max =
        typeof parsed.maxTokens === 'number' && Number.isSafeInteger(parsed.maxTokens) && parsed.maxTokens > 0 && parsed.maxTokens < ctx
          ? parsed.maxTokens
          : Math.min(fallbackLimits.maxTokens, ctx - 1)
      metaByKey.set(`${profile}\0${id}`, {
        id,
        provider,
        model,
        contextTokens: ctx,
        maxTokens: max,
        active: state === 'active',
      })
    }

    if (hasAssignment) {
      const byProfile = new Map<string, Partial<Record<'chat' | 'schema' | 'extract', MigratedMeta>>>()
      for (const row of db.prepare('SELECT profile,role,id FROM temp._mig_assignment ORDER BY _rowid ASC').all()) {
        const profile = String(row.profile)
        const roleName = String(row.role)
        const connId = String(row.id)
        const meta = metaByKey.get(`${profile}\0${connId}`)
        if (!meta || !meta.active || !meta.model) continue
        if (roleName !== 'chat' && roleName !== 'schema' && roleName !== 'extract') continue
        let map = byProfile.get(profile)
        if (!map) {
          map = {}
          byProfile.set(profile, map)
        }
        map[roleName] = meta
      }
      const insertRoute = db.prepare(`
        INSERT INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens)
        VALUES(?,?,?,?,?,?)
      `)
      for (const [profile, roles] of byProfile) {
        if (roles.extract) {
          insertRoute.run(profile, 'fields', roles.extract.id, roles.extract.model, roles.extract.contextTokens, roles.extract.maxTokens)
          insertRoute.run(profile, 'reasoning', roles.extract.id, roles.extract.model, roles.extract.contextTokens, roles.extract.maxTokens)
        }
        const effectiveChat = roles.chat ?? roles.extract
        if (effectiveChat) {
          insertRoute.run(profile, 'interaction', effectiveChat.id, effectiveChat.model, effectiveChat.contextTokens, effectiveChat.maxTokens)
        }
        if (roles.schema) {
          insertRoute.run(profile, 'schemaSuggestion', roles.schema.id, roles.schema.model, roles.schema.contextTokens, roles.schema.maxTokens)
        }
      }
    }
  } finally {
    dropTemps()
  }
}

export function migrate(db: DatabaseSync, options?: MigrateOptions): { scrubbedKeyringAccounts: string[] } {
  try {
    const { version, initialized } = preflightMigrate(db)
    const scrubbedKeyringAccounts: string[] = []
    const needsCurrentScrub = version === CURRENT_VERSION ? currentArchiveNeedsAuthScrub(db) : true
    const vacuumPending = hasArchiveVacuumPending(db)
    if (version === CURRENT_VERSION && !needsCurrentScrub && !vacuumPending) {
      return { scrubbedKeyringAccounts }
    }
    if (version === CURRENT_VERSION && !needsCurrentScrub && vacuumPending) {
      runArchiveCompaction(db, options)
      return { scrubbedKeyringAccounts }
    }
    if (version === CURRENT_VERSION) {
      // Verify existing checkpoint digests BEFORE deleting keyring entries or rewriting any parts
      // so auth-URL repair can never silently legitimize pre-existing checkpoint corruption (#2).
      verifyHistory(db, initialized, true)
    }
    const pendingKeyring = collectScrubbedKeyringAccounts(db)
    const verifiedDeleted = new Set<string>(options?.deletedKeyringAccounts ?? [])
    for (const account of pendingKeyring) {
      if (verifiedDeleted.has(account)) continue
      if (options?.deleteKeyringAccount) {
        try {
          options.deleteKeyringAccount(account)
          verifiedDeleted.add(account)
        } catch {
          throw new ArchiveError('keyring_unavailable')
        }
      } else {
        throw new ArchiveError('keyring_unavailable')
      }
    }
    if (version === CURRENT_VERSION) {
      db.exec('PRAGMA secure_delete=ON')
      let modified = false
      try {
        db.exec('BEGIN IMMEDIATE')
        if (!db.isTransaction) invalid()
        verifyHistory(db, initialized, true)
        modified = scrubArchiveAuthUrls(db, scrubbedKeyringAccounts, verifiedDeleted)
        if (modified) {
          verifyCheckpoints(db)
          setArchiveVacuumPendingInTx(db)
        }
        db.exec('COMMIT')
        if (db.isTransaction) invalid()
      } finally { if (db.isTransaction) db.exec('ROLLBACK') }
      if (modified || vacuumPending) runArchiveCompaction(db, options)
      return { scrubbedKeyringAccounts }
    }
    // Queue does not own the writer yet. Publish the entire schema and version together.
    db.exec('PRAGMA secure_delete=ON')
    const fkWasOn = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys ?? 0) === 1
    if (initialized && fkWasOn) db.exec('PRAGMA foreign_keys=OFF')
    let needsVacuum = vacuumPending
    try {
      db.exec('BEGIN IMMEDIATE')
      if (!db.isTransaction) invalid()
      if (!initialized) {
        db.exec(schemaV7)
      } else {
        const now = new Date().toISOString()
        if (version < 4) {
          db.exec(preferencesDdl)
          db.exec(extractionSchemaDdl)
          db.exec(projectChat)

          // Rebuild schema_revision via rename-old + create-fresh-v4 so sqlite_schema matches fresh DDL verbatim
          // while preserving every existing schema_revision.id UUID and ordinal.
          const legacyRevisions = db.prepare(
            'SELECT ordinal,id,projectId,definition,approved FROM schema_revision ORDER BY ordinal ASC'
          ).all()
          db.exec('ALTER TABLE schema_revision RENAME TO _legacy_schema_revision')
          db.exec('DROP INDEX IF EXISTS project_schema')
          db.exec(schemaRevisionDdl)

          const insertTemplate = db.prepare(
            'INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)'
          )
          const insertRevision = db.prepare(`
            INSERT INTO schema_revision(
              ordinal,id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          const templateByProject = new Map<string, { id: string; nextNumber: number }>()
          for (const row of legacyRevisions) {
            const projectId = String(row.projectId)
            let template = templateByProject.get(projectId)
            if (!template) {
              template = { id: randomUUID(), nextNumber: 1 }
              if (insertTemplate.run(template.id, projectId, 'Extraction Template', now).changes !== 1) invalid()
              templateByProject.set(projectId, template)
            }
            const approved = Number(row.approved) === 1 ? 1 : 0
            const stabilisedAt = approved === 1 ? now : null
            const scrubbedRev = scrubDefinitionAuthUrls(String(row.definition))
            if (scrubbedRev.changed) needsVacuum = true
            const res = insertRevision.run(
              Number(row.ordinal),
              String(row.id),
              projectId,
              template.id,
              template.nextNumber++,
              'researcher-edit',
              'Migrated template revision',
              now,
              null,
              scrubbedRev.json,
              approved,
              stabilisedAt,
            )
            if (res.changes !== 1) invalid()
          }
          const migratedCount = Number(db.prepare('SELECT count(*) AS n FROM schema_revision').get()?.n ?? -1)
          if (migratedCount !== legacyRevisions.length) invalid()
          db.exec('DROP TABLE _legacy_schema_revision')

          if (version === 2 || version === 3) {
            const legacyAdvice = db.prepare('SELECT ordinal,id,projectId,body FROM advice ORDER BY ordinal ASC').all()
            if (legacyAdvice.length > 0) needsVacuum = true
            const insertChat = db.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)')
            const insertSuggestedRevision = db.prepare(`
              INSERT INTO schema_revision(
                id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
              ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
            `)
            const suggestionCountByProject = new Map<string, number>()
            for (const row of legacyAdvice) {
              const projectId = String(row.projectId)
              const body = JSON.parse(String(row.body)) as {
                role?: unknown
                scope?: unknown
                target?: unknown
                question?: unknown
                answer?: unknown
                definition?: unknown
              }
              const legacyRole = body?.role === 'schema' || body?.role === 'chat' ? body.role : null
              const legacyScope = body?.scope === 'document' || body?.scope === 'records' ? body.scope : null
              const rawTarget = body?.target && typeof body.target === 'object' && !Array.isArray(body.target)
                ? body.target as { provider?: unknown; model?: unknown }
                : null
              const providerLabel = typeof rawTarget?.provider === 'string'
                ? (LEGACY_PROVIDER_LABELS[rawTarget.provider] ?? (!containsAuthUrl(rawTarget.provider) ? rawTarget.provider.trim() : ''))
                : ''
              const modelLabel = typeof rawTarget?.model === 'string' && !containsAuthUrl(rawTarget.model)
                ? rawTarget.model.trim()
                : ''
              const scopeLabel = legacyScope ? RECORD_SCOPE_WORDS[legacyScope].long : ''
              const modelAttribution = [providerLabel, modelLabel].filter(Boolean).join(' · ')
              const provenanceParts = [modelAttribution, scopeLabel].filter(Boolean)
              const rawQuestion = typeof body?.question === 'string'
                ? sliceUtf16Safe(body.question.trim(), PROJECT_CHAT_TEXT_LIMIT)
                : ''
              const rawAnswer = typeof body?.answer === 'string'
                ? sliceUtf16Safe(body.answer.trim(), PROJECT_CHAT_TEXT_LIMIT)
                : ''
              const question = rawQuestion && !containsAuthUrl(rawQuestion) ? rawQuestion : ''
              const answer = rawAnswer && !containsAuthUrl(rawAnswer) ? rawAnswer : ''
              let parsedDefinition: ReturnType<typeof parseDraft> | null = null
              if (body?.definition !== undefined) {
                try { parsedDefinition = parseDraft(body.definition) } catch { parsedDefinition = null }
                if (parsedDefinition && definitionContainsAuthUrl(parsedDefinition)) {
                  parsedDefinition = null
                }
              }
              const hasSurvivingContent = Boolean(question || answer || parsedDefinition)
              if (hasSurvivingContent && (legacyRole !== null || provenanceParts.length > 0)) {
                const title = legacyRole === 'schema' ? 'Legacy template suggestion' : 'Legacy conversation'
                const fallbackChoice = legacyRole === 'schema' ? 'Template suggestion' : 'Conversation'
                const choice = sliceUtf16Safe(provenanceParts.join(' · ') || fallbackChoice, STEP_LABEL_LIMIT).trim()
                if (choice) {
                  const stepEntry = JSON.stringify({ kind: 'step', title, choice })
                  if (insertChat.run(randomUUID(), projectId, stepEntry, now).changes !== 1) invalid()
                }
              }
              if (question) {
                const entry = JSON.stringify({ kind: 'message', role: 'user', text: question })
                if (insertChat.run(randomUUID(), projectId, entry, now).changes !== 1) invalid()
              }
              if (answer) {
                const entry = JSON.stringify({ kind: 'message', role: 'assistant', text: answer })
                if (insertChat.run(randomUUID(), projectId, entry, now).changes !== 1) invalid()
              }
              if (parsedDefinition) {
                const migratedDefinition = parsedDefinition.recordScope === null && legacyScope !== null
                  ? { ...parsedDefinition, recordScope: legacyScope }
                  : parsedDefinition
                const count = (suggestionCountByProject.get(projectId) ?? 0) + 1
                suggestionCountByProject.set(projectId, count)
                const schemaId = randomUUID()
                const schemaName = count === 1
                  ? 'Migrated Template Suggestion'
                  : `Migrated Template Suggestion ${count}`
                const summaryPrefix = 'Migrated legacy template suggestion'
                const trimmedAttr = sliceUtf16Safe(modelAttribution, STEP_LABEL_LIMIT - summaryPrefix.length - 3).trim()
                const revisionSummary = trimmedAttr
                  ? `${summaryPrefix} (${trimmedAttr})`
                  : summaryPrefix
                if (insertTemplate.run(schemaId, projectId, schemaName, now).changes !== 1) invalid()
                const revRes = insertSuggestedRevision.run(
                  randomUUID(),
                  projectId,
                  schemaId,
                  1,
                  'suggestion',
                  revisionSummary,
                  now,
                  null,
                  JSON.stringify(migratedDefinition),
                )
                if (revRes.changes !== 1) invalid()
              }
            }
            db.exec('DROP TABLE advice')
          }
        }

        // Upgrade v0/v1/v2/v3/v4 queue + review tables to v5 DDL verbatim.
        if (version < 5) {
          upgradeQueueAndReviewsToV5(db, now)
        }

        // Upgrade v0..v5 library tables to v6 DDL verbatim and backfill batch_extraction & document.pageCount.
        if (version < 6) {
          upgradeToV6(db, now)
        }

        // Upgrade v0..v6 connections & assignments to unconditional v7 connection + route tables.
        if (version < 7) {
          upgradeToV7(db)
        }

        // Scrub legacy auth URLs deterministically across every remaining table
        // (project, extraction_schema, connection, selection, part/checkpoint, command, correction, project_chat).
        if (scrubArchiveAuthUrls(db, scrubbedKeyringAccounts, verifiedDeleted)) {
          needsVacuum = true
          verifyCheckpoints(db)
        }
      }
      if (version < 8) db.exec(additionsV8)
      if (version < 9) db.exec(REPROCESS_DDL)
      if (version < 10) db.exec(SCHEMA_OPERATIONS_DDL)
      if (version < 11) db.exec(upgradeToV11)
      if (needsVacuum) setArchiveVacuumPendingInTx(db)
      db.exec('PRAGMA user_version=' + CURRENT_VERSION)
      // Check the actual result even if SQLite ignored a statement without reporting an error.
      if (catalog(db).version !== CURRENT_VERSION || db.prepare('PRAGMA foreign_key_check').get()) invalid()
      db.exec('COMMIT')
      if (db.isTransaction) invalid()
      if (needsVacuum) {
        // Compact migrated database so no scrubbed legacy auth-URL bytes remain in unallocated SQLite pages.
        // If compaction fails after commit, `archiveVacuumPending` remains persisted and is retried on next open.
        runArchiveCompaction(db, options)
      }
      return { scrubbedKeyringAccounts }
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
      if (initialized && fkWasOn) db.exec('PRAGMA foreign_keys=ON')
    }
  } catch (error) { throw error instanceof ArchiveError ? error : Error('migration_failed') }
}

function install(source: string, destination: string, live?: DatabaseSync) {
  let stage: string | undefined
  try {
    if (live?.isTransaction) invalid()
    source = location(source)
    destination = location(destination, true)
    const path = relative(source, destination)
    if (!(isAbsolute(path) || path.startsWith('..' + sep)) || lstatSync(destination, { throwIfNoEntry: false })) invalid()
    stage = mkdtempSync(join(dirname(destination), '.free-'))
    const snapshot = join(stage, 'archive.sqlite')
    if (live) {
      if (relative(file(join(source, 'archive.sqlite')), realpathSync.native(live.location() ?? ''))) invalid()
      check(live, 'copy')
      live.prepare('VACUUM INTO ?').run(snapshot)
    } else {
      const expected = readFileSync(file(join(source, 'archive.sha256'), 64), 'utf8')
      if (!/^[0-9a-f]{64}$/.test(expected)) invalid()
      copyFileSync(file(join(source, 'archive.sqlite')), snapshot, constants.COPYFILE_EXCL)
      if (digest(snapshot) !== expected) invalid()
    }
    const db = new DatabaseSync(snapshot, { readOnly: !live, defensive: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const { hasConnections, rows } = check(db)
      if (live) {
        scrubBackupSnapshot(db, hasConnections)
      } else {
        if (hasConnections) {
          if (db.prepare('SELECT 1 FROM connection').get()) invalid()
          if (
            db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='route'").get() &&
            db.prepare('SELECT 1 FROM route').get()
          ) invalid()
          if (
            db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignment'").get() &&
            db.prepare('SELECT 1 FROM assignment').get()
          ) invalid()
        }
        if (
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_ingestion'").get() &&
          db.prepare("SELECT 1 FROM source_ingestion WHERE sourcePath<>'' OR sha256<>'' LIMIT 1").get()
        ) {
          invalid()
        }
      }
      assets(rows, source, stage)
    } finally { db.close() }
    if (!live) {
      // P4R6-3 + P4R7-3: Also mark all non-stopped jobs (suspended AND completed, across all
      // archive versions v0..v11 including pre-preference backups) on restore of pre-existing backups.
      const rw = new DatabaseSync(snapshot, { defensive: true })
      try {
        rw.exec('PRAGMA trusted_schema=OFF')
        rw.exec('PRAGMA secure_delete=ON')
        const scrubbedPrefs = scrubBackupKeychainPreferences(rw)
        markRestoredJobsClean(rw)
        if (scrubbedPrefs) rw.exec('VACUUM')
      } finally {
        rw.close()
      }
    }
    flush(snapshot)
    for (const dir of ['pdfs', 'runs']) flush(join(stage, dir), true)
    if (live) writeFileSync(join(stage, 'archive.sha256'), digest(snapshot), { flag: 'wx', mode: 0o600, flush: true })
    if (lstatSync(destination, { throwIfNoEntry: false })) invalid()
    flush(stage, true)
    renameSync(stage, destination)
    stage = undefined
    flush(dirname(destination), true)
  } catch (error) {
    if (stage) {
      try { rmSync(stage, { recursive: true, force: true, maxRetries: 3 }) }
      catch { /* Leave an unpublished directory for manual recovery. */ }
    }
    throw error instanceof ArchiveError ? error : Error(live ? 'backup_failed' : 'restore_failed')
  }
}

export function backup(db: DatabaseSync, profile: string, destination: string) {
  install(profile, destination, db)
}

export function restore(source: string, destination: string) {
  install(source, destination)
}
export function validate(db: DatabaseSync, profile: string) {
  assets(check(db).rows, location(profile))
}
