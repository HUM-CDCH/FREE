// Type guard: true for plain objects (excludes null and arrays).
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Counts leaf fields in a schema value
export function countTemplateFields(value: unknown): number {
  if (Array.isArray(value)) {
    return countTemplateFields(value[0])
  }
  if (isRecord(value)) {
    return Object.entries(value).reduce<number>(
      (sum, [key, child]) =>
        key === '_description' ? sum : sum + countTemplateFields(child),
      0,
    )
  }
  return 1
}

/** Recursively counts leaf fields in a schema node tree without throwing on WIP duplicate sibling names. */
export function countSchemaNodes(nodes: readonly { readonly children?: readonly { readonly children?: readonly unknown[] }[] }[]): number {
  let count = 0
  for (const node of nodes) {
    if (node.children !== undefined) {
      count += countSchemaNodes(node.children as readonly { readonly children?: readonly { readonly children?: readonly unknown[] }[] }[])
    } else {
      count += 1
    }
  }
  return count
}
