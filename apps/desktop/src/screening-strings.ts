import { isRecord } from 'extraction/schema'

/** In a dynamic payload (for example a chat proposal) the keys themselves can be
 * user text. For typed objects only their values are candidates for screening. */
function collect(value: unknown, out: string[], keys: boolean, seen: Set<object>): void {
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collect(item, out, keys, seen)
    return
  }
  for (const [key, item] of Object.entries(value)) {
    if (keys && key) out.push(key)
    collect(item, out, keys, seen)
  }
}

export function collectDynamicJsonStrings(value: unknown, out: string[]): void {
  collect(value, out, true, new Set())
}

export function collectValueStrings(value: unknown, out: string[]): void {
  collect(value, out, false, new Set())
}

export function collectSchemaNodeStrings(nodes: unknown, out: string[]): void {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!isRecord(node)) {
      collectValueStrings(node, out)
      continue
    }
    if (typeof node.id === 'string' && node.id) out.push(node.id)
    if (typeof node.name === 'string' && node.name) out.push(node.name)
    if (typeof node.description === 'string' && node.description) out.push(node.description)
    if (Array.isArray(node.allowedValues)) {
      for (const v of node.allowedValues) {
        if (typeof v === 'string' && v) out.push(v)
      }
    }
    if (node.children !== undefined) collectSchemaNodeStrings(node.children, out)
  }
}

export function collectSchemaDefinitionStrings(definition: unknown, out: string[]): void {
  if (!isRecord(definition)) {
    collectValueStrings(definition, out)
    return
  }
  if (typeof definition.recordDescription === 'string' && definition.recordDescription) {
    out.push(definition.recordDescription)
  }
  if ('schemaNodes' in definition) {
    collectSchemaNodeStrings(definition.schemaNodes, out)
  } else {
    collectValueStrings(definition, out)
  }
}
