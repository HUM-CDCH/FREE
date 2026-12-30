import type { ProjectContext } from './transport'

// Like Home pins, store only opaque IDs, scoped to this browser and project.
// A restricted browser can still retain the choice for this tab.
const temporary = new Map<string, string | null>()
const key = (id: string) => 'free.activeTemplate.v1.' + id

export function selectedTemplateId(projectContextId: string): string | null {
  if (temporary.has(projectContextId)) return temporary.get(projectContextId) ?? null
  try { return localStorage.getItem(key(projectContextId)) } catch { return null }
}

export function rememberTemplate(projectContextId: string, id: string | null): void {
  try {
    if (id) localStorage.setItem(key(projectContextId), id)
    else localStorage.removeItem(key(projectContextId))
    temporary.delete(projectContextId)
  } catch { temporary.set(projectContextId, id) }
}

/** Ignore a stale choice. The server orders templates by creation, not by their last edit. */
export function projectForSelectedTemplate(project: ProjectContext): ProjectContext {
  const preferred = selectedTemplateId(project.projectContextId)
  const active = preferred && project.templateSummaries?.find(item => item.extractionSchemaId === preferred)
  return active ? { ...project, summary: active.summary } : project
}
