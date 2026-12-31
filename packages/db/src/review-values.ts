// The lineage marker is part of the persisted snapshot format. The browser
// reader cannot depend on the database package, so its parity test exercises
// this projection with the reader's own marker.
function retired(value: { readonly lineage?: unknown }): boolean {
  return Array.isArray(value.lineage) && value.lineage.includes('native-empty-reconciled')
}

/** History can open a result for decisions, including missing values, when at least one row remains visible. */
export function hasReviewValues(values: unknown): boolean {
  return Array.isArray(values) && values.some(value => value && !retired(value))
}

/** A pilot proves one revision only when it has saved values and they all used that revision. */
export function savedRevision(values: unknown): string | null {
  if (!Array.isArray(values)) return null
  let revision: string | null = null
  for (const value of values) {
    if (!value || value.processing !== 'saved' || retired(value)) continue
    if (typeof value.schemaRevisionId !== 'string' || !value.schemaRevisionId.trim()
      || (revision !== null && revision !== value.schemaRevisionId)) return null
    revision = value.schemaRevisionId
  }
  return revision
}
