import { documentSearchPageSize } from '../../studio/shared/projectNames'
import type { SourceIngestionListing } from '../../studio/shared/sourceDocumentIngestion.contract'
import type {
  CreatedProjectContext,
  ProjectApi,
  ProjectContextListResponse,
} from '../../studio/src/projectApi'
import type {
  ProjectContextDetail,
  UploadAdmission,
} from '../../studio/src/projectContexts/transport'
import type { ProjectSpreadsheetVersion } from '../../studio/shared/projectSpreadsheet.contract'
import type { BatchSchemaSuggestion } from '../../studio/shared/batchSchemaSuggestion.contract'
import { compressedWorkbookLimitMessage, IMPORT_LIMITS } from '../../studio/shared/schemaImport'
import { bytesToBase64, desktopPreviewWorkbook, makeAbortError } from './desktopChat.ts'
import {
  createDesktopExtractionSchema,
  deleteDesktopExtractionSchema,
  renameDesktopExtractionSchema,
  type DesktopInvoke,
} from './desktopSchema.ts'
import { call } from './native.ts'
import {
  errorCodeOf,
  explainDesktopError,
  pdfReadingSettings,
  projectSourceDocumentId,
  type DesktopWorkspaceState,
} from './session.ts'

export type DesktopProjectApiOptions = {
  getWorkspace?: () => DesktopWorkspaceState | undefined
  onMutate?: () => void
  getReprocessDefaults?: () => { ocr: boolean; ocrModel?: string } | undefined
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeAbortError()
}

function toDesktopProjectError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const code = errorCodeOf(reason)
  return Object.assign(new Error(explainDesktopError(reason)), { code })
}

function mapWorkspaceToProjectList(workspace: DesktopWorkspaceState): ProjectContextListResponse {
  return {
    projectContexts: workspace.projects.map(project => ({
      projectContextId: project.id,
      name: project.name,
      createdAt: project.createdAt || new Date(0).toISOString(),
      sourceDocumentCount: project.sourceDocumentCount,
      summary: {
        ...project.summary,
        lastActivityAt: project.createdAt || new Date(0).toISOString(),
      },
    })),
    recentActivity: [],
  }
}

function mapWorkspaceToProjectDetail(
  workspace: DesktopWorkspaceState,
  projectContextId: string,
): ProjectContextDetail {
  const project = workspace.projects.find(item => item.id === projectContextId)
  if (!project) throw toDesktopProjectError('unknown_project')
  const revisionToDocumentId = new Map(workspace.sources.map(source => [source.id, source.documentId]))
  const sourceDocuments = workspace.projectId === projectContextId
    ? workspace.sources.map(source => ({
        sourceDocumentId: source.documentId,
        name: source.name,
        createdAt: source.createdAt || project.createdAt || new Date(0).toISOString(),
        pageCount: source.pageCount || null,
      }))
    : workspace.projectSources
        .filter(source => source.projectId === projectContextId)
        .map(source => ({
          sourceDocumentId: projectSourceDocumentId(source, revisionToDocumentId),
          name: source.name,
          createdAt: source.createdAt || project.createdAt || new Date(0).toISOString(),
          pageCount: source.pageCount || null,
        }))
  return {
    projectContext: {
      projectContextId: project.id,
      name: project.name,
      createdAt: project.createdAt || new Date(0).toISOString(),
    },
    sourceDocuments,
  }
}

/**
 * Implements Studio's `ProjectApi` over Desktop's SQLite sidecar and Rust shell IPCs.
 * Pins persist in SQLite (`listProjectPins` / `toggleProjectPin`), PDF downloads use native
 * `saveSourcePdf` dialogs, and deletes run through `deleteSourceDocument` with `document_busy` protection.
 */
export function createDesktopProjectApi(
  invoke: DesktopInvoke = call,
  options?: DesktopProjectApiOptions,
): ProjectApi {
  const notifyMutated = () => {
    options?.onMutate?.()
  }

  return {
    async listProjectContexts(signal) {
      checkAborted(signal)
      try {
        const ws = options?.getWorkspace?.() ?? await invoke<DesktopWorkspaceState>('state', {})
        checkAborted(signal)
        return mapWorkspaceToProjectList(ws)
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async getProjectContextWithDocuments(projectContextId, signal) {
      checkAborted(signal)
      try {
        const cached = options?.getWorkspace?.()
        const ws =
          cached && cached.projectId === projectContextId
            ? cached
            : await invoke<DesktopWorkspaceState>('state', { projectId: projectContextId })
        checkAborted(signal)
        return mapWorkspaceToProjectDetail(ws, projectContextId)
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async createProjectContext(name, signal) {
      checkAborted(signal)
      try {
        const created = await invoke<{ id: string; name?: string; createdAt?: string }>('createProject', { name })
        checkAborted(signal)
        notifyMutated()
        return {
          projectContextId: created.id,
          name: created.name ?? name,
          createdAt: created.createdAt ?? new Date().toISOString(),
        } satisfies CreatedProjectContext
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async renameProjectContext(projectContextId, name, signal) {
      checkAborted(signal)
      try {
        await invoke('renameProject', { id: projectContextId, name })
        checkAborted(signal)
        notifyMutated()
        const existing = options?.getWorkspace?.()?.projects.find(p => p.id === projectContextId)
        return {
          projectContextId,
          name,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        }
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async deleteProjectContext(projectContextId, signal) {
      checkAborted(signal)
      try {
        await invoke('deleteProject', { id: projectContextId })
        checkAborted(signal)
        notifyMutated()
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async deleteSourceDocument(projectContextId, sourceDocumentId, signal) {
      checkAborted(signal)
      try {
        // The Delete Source Document dialog explicitly confirms stopping unfinished extractions.
        await invoke('deleteSourceDocument', {
          projectId: projectContextId,
          sourceDocumentId,
          stopExtractions: true,
        })
        checkAborted(signal)
        notifyMutated()
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async ingestSourceDocument() {
      throw new Error('Use Desktop native PDF picker (pickPdfs + queueSourceIngestions) to import PDFs.')
    },

    async listSourceIngestions(projectContextId, workflowIds, signal) {
      checkAborted(signal)
      try {
        const listing = await invoke<SourceIngestionListing>('listSourceIngestions', {
          projectId: projectContextId,
          ...(workflowIds.length > 0 ? { workflowIds: [...workflowIds] } : {}),
        })
        checkAborted(signal)
        return listing
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async retrySourceIngestion(projectContextId, workflowId, signal) {
      checkAborted(signal)
      try {
        const result = await invoke<UploadAdmission>('retrySourceIngestion', {
          projectId: projectContextId,
          id: workflowId,
        })
        checkAborted(signal)
        notifyMutated()
        return result
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async dismissSourceIngestion(projectContextId, workflowId, signal) {
      checkAborted(signal)
      try {
        await invoke('dismissSourceIngestion', {
          projectId: projectContextId,
          id: workflowId,
        })
        checkAborted(signal)
        notifyMutated()
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async getDocumentReopenSnapshot() {
      throw new Error('Desktop opens documents directly from the local archive.')
    },

    async reprocessSourceDocument(projectId, sourceDocumentId, input, signal) {
      checkAborted(signal)
      try {
        const defaults = options?.getReprocessDefaults?.() ?? pdfReadingSettings(
          options?.getWorkspace?.() ?? await invoke<DesktopWorkspaceState>('state', {}),
        )
        checkAborted(signal)
        const layout = input.layout === 'spreads' ? 'spread' : 'single'
        const saved = await invoke<{
          id: string
          documentId: string
          name: string
          createdAt: string
          pageCount: number
          revisionNumber: number
        }>('reprocess', {
          projectId,
          sourceDocumentId,
          requestKey: input.requestKey,
          expectedRepresentationId: input.expectedRepresentationId,
          ocr: defaults.ocr,
          ...(defaults.ocrModel ? { ocrModel: defaults.ocrModel } : {}),
          layout,
        })
        checkAborted(signal)
        notifyMutated()
        return {
          sourceDocumentId: saved.documentId,
          sourceRepresentationId: saved.id,
          name: saved.name,
          createdAt: saved.createdAt,
          pageCount: saved.pageCount,
          revisionNumber: saved.revisionNumber,
        }
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async searchSourceDocuments(query, page, signal) {
      checkAborted(signal)
      const ws = options?.getWorkspace?.() ?? await invoke<DesktopWorkspaceState>('state', {})
      checkAborted(signal)
      const names = new Map(ws.projects.map(({ id, name }) => [id, name]))
      const revisionToDocumentId = new Map(ws.sources.map(source => [source.id, source.documentId]))
      const needle = query.toLowerCase()
      const matches = ws.projectSources.filter(({ name }) => name.toLowerCase().includes(needle))
      const offset = page * documentSearchPageSize
      return {
        total: matches.length,
        documents: matches.slice(offset, offset + documentSearchPageSize).map(source => ({
          projectContextId: source.projectId,
          projectName: names.get(source.projectId) ?? '',
          sourceDocumentId: projectSourceDocumentId(source, revisionToDocumentId),
          name: source.name,
        })),
      }
    },

    async downloadSource(projectContextId, sourceDocumentId, name, signal) {
      checkAborted(signal)
      try {
        await invoke<boolean>('saveSourcePdf', {
          projectId: projectContextId,
          sourceDocumentId,
          filename: name,
        })
        checkAborted(signal)
      } catch (reason) {
        if (signal?.aborted) throw makeAbortError()
        throw toDesktopProjectError(reason)
      }
    },

    async readPins() {
      try {
        const res = await invoke<{ projectIds?: string[] } | null | undefined>('listProjectPins', {})
        return new Set(res?.projectIds ?? [])
      } catch (reason) {
        throw toDesktopProjectError(reason)
      }
    },

    async togglePin(projectContextId) {
      try {
        const res = await invoke<{ projectIds?: string[] } | null | undefined>('toggleProjectPin', {
          projectId: projectContextId,
        })
        notifyMutated()
        return new Set(res?.projectIds ?? [])
      } catch (reason) {
        throw toDesktopProjectError(reason)
      }
    },

    async createExtractionSchema(projectContextId, definition, name) {
      const created = await createDesktopExtractionSchema(
        {
          projectId: projectContextId,
          name: name ?? 'Extraction Template',
          origin: 'researcher-edit',
          summary: 'Imported from Excel codebook',
          definition: { ...definition, recordScope: null },
        },
        invoke,
      )
      notifyMutated()
      return created
    },

    async renameExtractionSchema(_projectContextId, extractionSchemaId, name) {
      const renamed = await renameDesktopExtractionSchema(extractionSchemaId, name, invoke)
      notifyMutated()
      return {
        extractionSchemaId: renamed.id,
        name: renamed.name,
        createdAt: renamed.createdAt,
      }
    },

    async deleteExtractionSchema(_projectContextId, extractionSchemaId) {
      await deleteDesktopExtractionSchema(extractionSchemaId, invoke)
      notifyMutated()
    },

    previewWorkbook: desktopPreviewWorkbook(invoke),

    spreadsheet: {
      local: true,
      async current(projectId, signal) {
        checkAborted(signal)
        try {
          const version = await invoke<ProjectSpreadsheetVersion | null>('getCurrentProjectSpreadsheet', { projectId })
          checkAborted(signal)
          return version
        } catch (reason) { throw toDesktopProjectError(reason) }
      },
      async upload(projectId, file, versionId, signal) {
        checkAborted(signal)
        if (file.size > IMPORT_LIMITS.compressed) throw new Error(compressedWorkbookLimitMessage(file.size))
        if (!/\.xlsx$/i.test(file.name) || !file.size) {
          throw new Error('Choose an .xlsx workbook of at most 5 MiB.')
        }
        try {
          const data = await file.arrayBuffer()
          checkAborted(signal)
          const version = await invoke<ProjectSpreadsheetVersion | { spreadsheetLimit: string }>('uploadProjectSpreadsheet', {
            projectId, versionId, filename: file.name, base64: bytesToBase64(new Uint8Array(data)),
          })
          checkAborted(signal)
          if ('spreadsheetLimit' in version) throw new Error(version.spreadsheetLimit)
          return version
        } catch (reason) { throw toDesktopProjectError(reason) }
      },
      async suggest(projectId, versionId, separator, signal) {
        checkAborted(signal)
        try {
          const result = await invoke<BatchSchemaSuggestion>('createSpreadsheetBatchSchemaSuggestion', {
            projectId, versionId, ...(separator ? { separator } : {}),
          })
          if (!result.savedSchema) throw Error('save_failed')
          notifyMutated()
          checkAborted(signal)
        } catch (reason) { throw toDesktopProjectError(reason) }
      },
    },

    capabilities: {
      spreadsheets: true,
      evaluationRounds: false,
    },
  }
}

export const desktopProjectApi: ProjectApi = createDesktopProjectApi()
