import { createContext, useContext } from 'react'
import type { SchemaDefinition } from 'extraction/schema'
import type { ProjectSpreadsheetVersion } from '../shared/projectSpreadsheet.contract'
import {
  createSpreadsheetBatchSchemaSuggestion,
  getCurrentProjectSpreadsheet,
  uploadProjectSpreadsheet,
} from './projectContexts/batchExtractions'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import type { SourceIngestionListing } from '../shared/sourceDocumentIngestion.contract'
import type {
  SourceDocumentReprocessRequest,
  SourceDocumentReprocessResponse,
} from '../shared/sourceDocumentReprocess.contract'
import { authenticatedFetch } from './auth/authenticatedFetch'
import { DESKTOP_HTTP_FORBIDDEN_ERROR } from './durableApi'
import * as projectTransport from './projectContexts/transport'
import type {
  DocumentSnapshot,
  ProjectContextDetail,
  UploadAdmission,
} from './projectContexts/transport'
import type { PreviewWorkbook } from './SchemaImport'
import * as schemaRevisionsHttp from './schemaRevisions'
import type { SchemaSyncEvent } from './schemaRevisions'
import type { SourceLayout } from './sourceIngestionMachine'

export { DESKTOP_HTTP_FORBIDDEN_ERROR }

/** Project Context IDs are unique across accounts, so one key serves every account in this browser profile. */
export const PINNED_PROJECTS_KEY = 'free.pinnedProjects.v1'

export function readLocalStoragePins(
  unreadable: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PINNED_PROJECTS_KEY) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  } catch {
    return unreadable
  }
}

export function writeLocalStoragePins(pins: ReadonlySet<string>): boolean {
  try {
    localStorage.setItem(PINNED_PROJECTS_KEY, JSON.stringify([...pins]))
    return true
  } catch {
    return false
  }
}

export type ProjectContextListResponse = Awaited<
  ReturnType<typeof projectTransport.listProjectContexts>
>
export type CreatedProjectContext = Awaited<
  ReturnType<typeof projectTransport.createProjectContext>
>
export type SourceDocumentSearchResponse = Awaited<
  ReturnType<typeof projectTransport.searchSourceDocuments>
>
export type RenamedExtractionSchema = Awaited<
  ReturnType<typeof schemaRevisionsHttp.renameExtractionSchema>
>

export type ProjectSpreadsheetApi = {
  local?: boolean
  current: (projectId: string, signal: AbortSignal) => Promise<ProjectSpreadsheetVersion | null>
  upload: (projectId: string, file: File, versionId: string | null, signal: AbortSignal) => Promise<ProjectSpreadsheetVersion>
  suggest: (projectId: string, versionId: string, separator: string | undefined, signal: AbortSignal) => Promise<void>
}

export type ProjectApiCapabilities = {
  /** Whether spreadsheet-of-examples upload and template suggestion are available. Defaults to true on Web. */
  spreadsheets?: boolean
  /** Whether Evaluation Rounds panel is available on the Project Status tab. Defaults to true on Web. */
  evaluationRounds?: boolean
}

/**
 * Single transport contract mirroring `projectContexts/transport.ts`, plus source download,
 * injectable project pin storage, and optional schema management hooks for `ProjectContextPage`.
 *
 * Web Studio defaults to `defaultHttpProjectApi`. Desktop injects an IPC-backed implementation
 * via `<ProjectApiProvider>` and activates `setDefaultProjectApiForbidden(true)` so any accidental
 * uninjected HTTP call fails closed immediately.
 */
export type ProjectApi = {
  listProjectContexts: (signal?: AbortSignal) => Promise<ProjectContextListResponse>
  getProjectContextWithDocuments: (
    projectContextId: string,
    signal?: AbortSignal,
  ) => Promise<ProjectContextDetail>
  createProjectContext: (name: string, signal?: AbortSignal) => Promise<CreatedProjectContext>
  renameProjectContext: (
    projectContextId: string,
    name: string,
    signal?: AbortSignal,
  ) => Promise<CreatedProjectContext>
  deleteProjectContext: (projectContextId: string, signal?: AbortSignal) => Promise<void>
  deleteSourceDocument: (
    projectContextId: string,
    sourceDocumentId: string,
    signal?: AbortSignal,
  ) => Promise<void>
  ingestSourceDocument: (
    projectContextId: string,
    file: File,
    layout?: SourceLayout,
    signal?: AbortSignal,
  ) => Promise<UploadAdmission>
  listSourceIngestions: (
    projectContextId: string,
    workflowIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<SourceIngestionListing>
  retrySourceIngestion: (
    projectContextId: string,
    workflowId: string,
    signal?: AbortSignal,
  ) => Promise<UploadAdmission>
  dismissSourceIngestion: (
    projectContextId: string,
    workflowId: string,
    signal?: AbortSignal,
  ) => Promise<void>
  getDocumentReopenSnapshot: (
    projectContextId: string,
    sourceDocumentId: string,
    signal?: AbortSignal,
    extractionId?: string,
  ) => Promise<DocumentSnapshot>
  reprocessSourceDocument: (
    projectContextId: string,
    sourceDocumentId: string,
    input: SourceDocumentReprocessRequest,
    signal?: AbortSignal,
  ) => Promise<SourceDocumentReprocessResponse>
  searchSourceDocuments: (
    query: string,
    page: number,
    signal: AbortSignal,
  ) => Promise<SourceDocumentSearchResponse>
  /** Downloads/saves a retained Source Document PDF (Web: browser download; Desktop: native save dialog). */
  downloadSource: (
    projectContextId: string,
    sourceDocumentId: string,
    name: string,
    signal?: AbortSignal,
  ) => Promise<void>
  /** Reads persisted pinned Project Context IDs (Web: localStorage; Desktop: SQLite `project_pin`). */
  readPins: () => ReadonlySet<string> | Promise<ReadonlySet<string>>
  /** Toggles one Project Context's pinned state and returns the updated set of pinned IDs. */
  togglePin: (projectContextId: string) => ReadonlySet<string> | Promise<ReadonlySet<string>>
  /** Optional schema sync subscription for ProjectContextsProvider (omitted or no-op on Desktop if push events handle sync). */
  subscribeSchemaSync?: (
    projectContextId: string | null,
    listener: (event: SchemaSyncEvent) => void,
  ) => () => void
  /** Optional schema CRUD methods for ProjectContextPage's Schemas tab. */
  createExtractionSchema?: (
    projectContextId: string,
    definition: SchemaDefinition,
    name?: string,
  ) => Promise<SchemaRevision>
  renameExtractionSchema?: (
    projectContextId: string,
    extractionSchemaId: string,
    name: string,
    signal?: AbortSignal,
    expectedName?: string,
  ) => Promise<RenamedExtractionSchema>
  deleteExtractionSchema?: (
    projectContextId: string,
    extractionSchemaId: string,
    options?: { force?: boolean; signal?: AbortSignal },
  ) => Promise<void>
  /** Optional workbook preview handler for codebook import on ProjectContextPage. */
  previewWorkbook?: PreviewWorkbook
  /** Independent, versioned project spreadsheet. Codebook previews are never stored here. */
  spreadsheet?: ProjectSpreadsheetApi
  capabilities?: ProjectApiCapabilities
}

let defaultProjectHttpForbidden = false

function optionalExport<T>(mod: object, key: string): T | undefined {
  try {
    const value = (mod as Record<string, unknown>)[key]
    return typeof value === 'function' ? (value as T) : undefined
  } catch {
    return undefined
  }
}

/**
 * Desktop builds call `setDefaultProjectApiForbidden(true)` at startup so any Studio project orchestrator
 * rendered outside `<ProjectApiProvider>` fails closed immediately instead of issuing browser fetches.
 */
export function setDefaultProjectApiForbidden(forbidden: boolean): void {
  defaultProjectHttpForbidden = forbidden
  optionalExport<typeof projectTransport.setProjectHttpForbidden>(
    projectTransport,
    'setProjectHttpForbidden',
  )?.(forbidden)
}

export function isDefaultProjectApiForbidden(): boolean {
  return defaultProjectHttpForbidden
}

export function assertDefaultProjectApiAllowed(): void {
  if (defaultProjectHttpForbidden) {
    throw new Error(DESKTOP_HTTP_FORBIDDEN_ERROR)
  }
}

/** Studio Web's default HTTP-backed `ProjectApi`, delegating directly to `projectContexts/transport.ts` and `localStorage`. */
export const defaultHttpProjectApi: ProjectApi = {
  spreadsheet: {
    current(projectId, signal) {
      assertDefaultProjectApiAllowed()
      return getCurrentProjectSpreadsheet(projectId, signal)
    },
    upload(projectId, file, _versionId, signal) {
      assertDefaultProjectApiAllowed()
      return uploadProjectSpreadsheet(projectId, file, signal)
    },
    async suggest(projectId, versionId, separator, signal) {
      assertDefaultProjectApiAllowed()
      await createSpreadsheetBatchSchemaSuggestion(projectId, separator, signal, versionId)
    },
  },
  listProjectContexts(signal) {
    assertDefaultProjectApiAllowed()
    return projectTransport.listProjectContexts(signal ?? new AbortController().signal)
  },
  getProjectContextWithDocuments(projectContextId) {
    assertDefaultProjectApiAllowed()
    return projectTransport.getProjectContextWithDocuments(projectContextId)
  },
  createProjectContext(name) {
    assertDefaultProjectApiAllowed()
    return projectTransport.createProjectContext(name)
  },
  renameProjectContext(projectContextId, name) {
    assertDefaultProjectApiAllowed()
    return projectTransport.renameProjectContext(projectContextId, name)
  },
  deleteProjectContext(projectContextId) {
    assertDefaultProjectApiAllowed()
    return projectTransport.deleteProjectContext(projectContextId)
  },
  deleteSourceDocument(projectContextId, sourceDocumentId) {
    assertDefaultProjectApiAllowed()
    return projectTransport.deleteSourceDocument(projectContextId, sourceDocumentId)
  },
  ingestSourceDocument(projectContextId, file, layout, signal) {
    assertDefaultProjectApiAllowed()
    if (signal !== undefined) {
      return projectTransport.ingestSourceDocument(projectContextId, file, layout, signal)
    }
    if (layout !== undefined) {
      return projectTransport.ingestSourceDocument(projectContextId, file, layout)
    }
    return projectTransport.ingestSourceDocument(projectContextId, file)
  },
  listSourceIngestions(projectContextId, workflowIds, signal) {
    assertDefaultProjectApiAllowed()
    return signal === undefined
      ? projectTransport.listSourceIngestions(projectContextId, workflowIds)
      : projectTransport.listSourceIngestions(projectContextId, workflowIds, signal)
  },
  retrySourceIngestion(projectContextId, workflowId) {
    assertDefaultProjectApiAllowed()
    return projectTransport.retrySourceIngestion(projectContextId, workflowId)
  },
  dismissSourceIngestion(projectContextId, workflowId) {
    assertDefaultProjectApiAllowed()
    return projectTransport.dismissSourceIngestion(projectContextId, workflowId)
  },
  getDocumentReopenSnapshot(projectContextId, sourceDocumentId, signal, extractionId) {
    assertDefaultProjectApiAllowed()
    if (extractionId !== undefined) {
      return projectTransport.getDocumentReopenSnapshot(
        projectContextId,
        sourceDocumentId,
        signal,
        extractionId,
      )
    }
    if (signal !== undefined) {
      return projectTransport.getDocumentReopenSnapshot(projectContextId, sourceDocumentId, signal)
    }
    return projectTransport.getDocumentReopenSnapshot(projectContextId, sourceDocumentId)
  },
  reprocessSourceDocument(projectContextId, sourceDocumentId, input) {
    assertDefaultProjectApiAllowed()
    return projectTransport.reprocessSourceDocument(projectContextId, sourceDocumentId, input)
  },
  searchSourceDocuments(query, page, signal) {
    assertDefaultProjectApiAllowed()
    return projectTransport.searchSourceDocuments(query, page, signal)
  },
  async downloadSource(projectContextId, sourceDocumentId, name, signal) {
    assertDefaultProjectApiAllowed()
    const snapshot = await projectTransport.getDocumentReopenSnapshot(
      projectContextId,
      sourceDocumentId,
      signal,
    )
    const response = await authenticatedFetch(snapshot.sourceRepresentation.resources.sourcePdfUrl, {
      signal,
    })
    if (!response.ok) throw new Error('Could not download the source PDF.')
    const blob = await response.blob()
    if (signal?.aborted) return
    const href = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = href
    link.download = name
    link.click()
    URL.revokeObjectURL(href)
  },
  readPins() {
    assertDefaultProjectApiAllowed()
    return readLocalStoragePins()
  },
  togglePin(projectContextId) {
    assertDefaultProjectApiAllowed()
    const next = new Set(readLocalStoragePins())
    if (next.has(projectContextId)) next.delete(projectContextId)
    else next.add(projectContextId)
    writeLocalStoragePins(next)
    return next
  },
  subscribeSchemaSync(projectContextId, listener) {
    assertDefaultProjectApiAllowed()
    return schemaRevisionsHttp.subscribeProjectSchemaSync(projectContextId, listener)
  },
  createExtractionSchema(projectContextId, definition, name) {
    assertDefaultProjectApiAllowed()
    return name === undefined
      ? schemaRevisionsHttp.createExtractionSchema(projectContextId, definition)
      : schemaRevisionsHttp.createExtractionSchema(projectContextId, definition, name)
  },
  renameExtractionSchema(projectContextId, extractionSchemaId, name, signal, expectedName) {
    assertDefaultProjectApiAllowed()
    if (expectedName !== undefined) {
      return schemaRevisionsHttp.renameExtractionSchema(
        projectContextId,
        extractionSchemaId,
        name,
        signal,
        expectedName,
      )
    }
    if (signal !== undefined) {
      return schemaRevisionsHttp.renameExtractionSchema(
        projectContextId,
        extractionSchemaId,
        name,
        signal,
      )
    }
    return schemaRevisionsHttp.renameExtractionSchema(projectContextId, extractionSchemaId, name)
  },
  deleteExtractionSchema(projectContextId, extractionSchemaId, options) {
    assertDefaultProjectApiAllowed()
    return options === undefined
      ? schemaRevisionsHttp.deleteExtractionSchema(projectContextId, extractionSchemaId)
      : schemaRevisionsHttp.deleteExtractionSchema(projectContextId, extractionSchemaId, options)
  },
}

/** Resolves the default HTTP `ProjectApi` or throws `desktop_http_forbidden` when fail-closed Desktop mode is active. */
export function getDefaultProjectApi(): ProjectApi {
  assertDefaultProjectApiAllowed()
  return defaultHttpProjectApi
}

export const ProjectApiContext = createContext<ProjectApi | null>(null)

export function useProjectApi(): ProjectApi {
  const injected = useContext(ProjectApiContext)
  if (injected) return injected
  return getDefaultProjectApi()
}
