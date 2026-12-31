import { workflowBoot } from './workflowQuiescence.js'
import * as documentSearch from '../../../packages/db/src/document-search.js'
import { createResearcherApiHandlers as createDocumentSearchHandlers } from '../api/source_document_search.js'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import {
  emptyProjectContextActivitySummary,
  type DocumentReopenSnapshot,
  type ResearcherAccountRecord,
  type ResearcherAccountStore,
  type ResearcherProjectStore,
} from 'db'
import type { WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { describe, expect, it, vi, type Mock } from 'vitest'
import { ExtractionError, type ExtractionModule } from 'extraction'
import parsedDocument from '../src/assets/parsed_document.v2.json'
import {
  createGetProjectContexts,
  createProjectContextWrites,
} from '../api/project_contexts.js'
import {
  createSourceDocumentDeletion,
  createSourceDocumentIngestion,
} from '../api/source_documents.js'
import { createSourceRepresentationResource } from '../api/source_representations.js'
import {
  createGetExtractionSchemas,
  createPatchExtractionSchema,
  createPostExtractionSchema,
} from '../api/extraction_schemas.js'
import { createSchemaRevisionHandlers } from '../api/schema_revisions.js'
import { createPostGenerateSchema } from '../api/generate_schema.js'
import { createPostEditSchema } from '../api/edit_schema.js'
import { createModelOperationHandlers } from '../api/model_operations.js'
import { createResearcherApiHandlers as createProjectChatHandlers } from '../api/project_chat.js'
import { createSourceIngestionDismissal, createSourceIngestionListing } from '../api/source_ingestions.js'
import {
  createResearcherApiHandlers as createDocumentReopenHandlers,
} from '../api/document_reopen.js'
import {
  createResearcherApiHandlers as createExtractionHandlers,
} from '../api/extractions.js'
import {
  createResearcherApiHandlers as createBatchExtractionHandlers,
} from '../api/batch_extractions.js'
import {
  createResearcherApiHandlers as createBatchSuggestionHandlers,
} from '../api/batch_schema_suggestions.js'
import {
  createApiDispatcher,
  createApiHandlerRegistry,
  type ResearcherApiHandlerFactory,
} from './api-dispatcher.js'
import { createStudioApp, type StudioApp } from './app.js'
import {
  createInMemoryEntraIdentityProvider,
  type InMemoryEntraIdentityProvider,
} from '../test/support/inMemoryEntraIdentityProvider.js'

const extractionsMock = vi.hoisted(() => ({
  modules: new Map<string, unknown>(),
}))

vi.mock('../api/_extractions.js', () => ({
  createResearcherExtractions(researcherAccountId: string) {
    const module = extractionsMock.modules.get(researcherAccountId)
    if (!module)
      throw new Error(
        `No test ExtractionModule for ${researcherAccountId}.`,
      )
    return module
  },
}))

const ORIGIN = 'https://studio.example'
const SECRET = Buffer.alloc(32, 17)
const CLIENT = { clientAddress: '192.0.2.45' }
const CREATED_AT = new Date('2026-08-20T10:00:00.000Z')
const TENANT_ID = '30000000-0000-4000-8000-000000000001'

const ids = {
  accountA: '10000000-0000-4000-8000-000000000001',
  accountB: '20000000-0000-4000-8000-000000000001',
  projectA: '11000000-0000-4000-8000-000000000001',
  projectB: '21000000-0000-4000-8000-000000000001',
  createdProjectA: '11000000-0000-4000-8000-000000000002',
  documentA: '11000000-0000-4001-8000-000000000001',
  documentB: '21000000-0000-4001-8000-000000000001',
  representationA: '11000000-0000-4002-8000-000000000001',
  representationB: '21000000-0000-4002-8000-000000000001',
  annotationA: '11000000-0000-4003-8000-000000000001',
  annotationB: '21000000-0000-4003-8000-000000000001',
  schemaA: '11000000-0000-4004-8000-000000000001',
  schemaB: '21000000-0000-4004-8000-000000000001',
  revisionA: '11000000-0000-4005-8000-000000000001',
  revisionB: '21000000-0000-4005-8000-000000000001',
  extractionA: '11000000-0000-4006-8000-000000000001',
  extractionB: '21000000-0000-4006-8000-000000000001',
  batchA: '11000000-0000-4007-8000-000000000001',
  batchB: '21000000-0000-4007-8000-000000000001',
  batchSuggestionA: '11000000-0000-4008-8000-000000000001',
  batchSuggestionB: '21000000-0000-4008-8000-000000000001',
  operationB: '21000000-0000-400a-8000-000000000001',
} as const

const objectIds = {
  [ids.accountA]: '30000000-0000-4000-8000-000000000002',
  [ids.accountB]: '30000000-0000-4000-8000-000000000003',
} as const
const displayNames = {
  [ids.accountA]: 'Alice Researcher',
  [ids.accountB]: 'Bob Researcher',
} as const
const projectNames = {
  [ids.accountA]: 'Alice private project',
  [ids.accountB]: 'Bob private project',
} as const
const sharedDescriptor = {
  artifactReference: 'f'.repeat(64),
  artifactSha256: 'e'.repeat(64),
}
const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const sourceBytes = new TextEncoder().encode(JSON.stringify(parsedDocument))
const schemaDefinition = {
  recordDescription: 'One private record.',
  schemaNodes: [{ id: 'title', name: 'title', type: 'string' as const }],
}

function account(id: keyof typeof objectIds): ResearcherAccountRecord {
  return {
    id,
    tenantId: TENANT_ID,
    objectId: objectIds[id],
    displayName: displayNames[id],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  }
}

function accountStore(): ResearcherAccountStore {
  const accounts = [account(ids.accountA), account(ids.accountB)]
  return {
    findOrCreate: vi.fn(async (identity) => {
      const existing = accounts.find(
        (candidate) =>
          candidate.tenantId === identity.tenantId &&
          candidate.objectId === identity.objectId,
      )
      if (!existing) throw new Error('Unexpected test Entra identity.')
      existing.displayName = identity.displayName
      existing.updatedAt = new Date()
      return existing
    }),
    findById: vi.fn(async (id) =>
      accounts.find((candidate) => candidate.id === id) ?? null,
    ),
    revokeSession: vi.fn(async () => {}),
    isSessionRevoked: vi.fn(async () => false),
  }
}

type OwnerIds = {
  accountId: typeof ids.accountA | typeof ids.accountB
  projectId: typeof ids.projectA | typeof ids.projectB
  documentId: typeof ids.documentA | typeof ids.documentB
  representationId: typeof ids.representationA | typeof ids.representationB
  annotationId: typeof ids.annotationA | typeof ids.annotationB
  schemaId: typeof ids.schemaA | typeof ids.schemaB
  revisionId: typeof ids.revisionA | typeof ids.revisionB
}

type Relationship = OwnerIds & {
  projectName: string
  documentName: string
  schemaName: string
  projectPresent: boolean
  documentPresent: boolean
}

type ArtifactReader = (
  descriptor: typeof sharedDescriptor,
  artifact: 'pdf' | 'markdown' | 'source',
) => Promise<{ bytes: Uint8Array; mediaType: string }>

type IngestionSpies = {
  /** Staging, counting and enqueueing: a refused upload reaches none of them. */
  countPages: Mock<(pdf: Uint8Array) => Promise<number | null>>
  enqueue: Mock<() => Promise<never>>
  /** The Source Ingestion listing and dismissal: a refused read or dismissal reaches none of them. */
  listWorkflows: Mock<() => Promise<never>>
  getWorkflow: Mock<() => Promise<never>>
  deleteWorkflows: Mock<() => Promise<never>>
}

type ModelSpies = {
  /** The model-operation client a cross-owner Schema Suggestion must never reach. */
  generateSchema: Mock<() => Promise<never>>
  editSchema: Mock<() => Promise<never>>
  /** The client behind /api/model-operations: it locates Bob's one workflow and refuses every other call. */
  modelOperations: {
    getWorkflow: Mock<(workflowId: string) => Promise<WorkflowStatus | undefined>>
    listWorkflows: Mock<() => Promise<never>>
    cancelWorkflow: Mock<() => Promise<never>>
    deleteWorkflows: Mock<() => Promise<never>>
  }
}

type ExtractionEffects = {
  singleExecutions: string[]
  batchExecutions: string[]
}

type TwoAccountStores = {
  stores: Map<string, ResearcherProjectStore>
  relationships: Relationship[]
  readArtifact: Mock<ArtifactReader>
  ingestion: IngestionSpies
  models: ModelSpies
  extractionModules: Record<string, ExtractionModule>
  extractionEffects: ExtractionEffects
}

function twoAccountStoreFixture(): TwoAccountStores {
  const relationships: Relationship[] = [
    {
      accountId: ids.accountA,
      projectId: ids.projectA,
      documentId: ids.documentA,
      representationId: ids.representationA,
      annotationId: ids.annotationA,
      schemaId: ids.schemaA,
      revisionId: ids.revisionA,
      projectName: projectNames[ids.accountA],
      documentName: 'alice-source.pdf',
      schemaName: 'Alice private schema',
      projectPresent: true,
      documentPresent: true,
    },
    {
      accountId: ids.accountB,
      projectId: ids.projectB,
      documentId: ids.documentB,
      representationId: ids.representationB,
      annotationId: ids.annotationB,
      schemaId: ids.schemaB,
      revisionId: ids.revisionB,
      projectName: projectNames[ids.accountB],
      documentName: 'bob-source.pdf',
      schemaName: 'Bob private schema',
      projectPresent: true,
      documentPresent: true,
    },
  ]
  let packagePresent = true
  const created: Record<string, { projectContextId: string; name: string }[]> = {
    [ids.accountA]: [],
    [ids.accountB]: [],
  }

  const owned = (accountId: string, projectId: string) =>
    relationships.find(
      (relationship) =>
        relationship.accountId === accountId &&
        relationship.projectId === projectId &&
        relationship.projectPresent,
    )

  const reopenSnapshot = (relationship: Relationship): DocumentReopenSnapshot => ({
    projectContext: {
      projectContextId: relationship.projectId,
      name: relationship.projectName,
      createdAt: CREATED_AT,
    },
    sourceDocument: {
      sourceDocumentId: relationship.documentId,
      name: relationship.documentName,
      createdAt: CREATED_AT,
    },
    sourceRepresentation: {
      sourceRepresentationId: relationship.representationId,
      revisionNumber: 1,
      createdAt: CREATED_AT,
    },
    extractionSchema: {
      extractionSchemaId: relationship.schemaId,
      name: 'Private schema',
      schemaRevisionId: relationship.revisionId,
      revisionNumber: 1,
      schemaTree: {
        recordDescription: 'One private record.',
        schemaNodes: [{ id: 'title', name: 'title', type: 'string' }],
      },
      recordScope: null,
      sourceCoverage: null,
    },
  })

  const storedRevision = (
    relationship: Relationship,
    schemaTree: unknown = schemaDefinition,
    revisionNumber = 1,
  ) => ({
    schemaRevisionId: relationship.revisionId,
    extractionSchemaId: relationship.schemaId,
    revisionNumber,
    origin:
      revisionNumber === 1
        ? ('suggestion' as const)
        : ('researcher-edit' as const),
    schemaTree,
    recordScope: null,
    stabilisedAt: null,
    createdAt: CREATED_AT,
  })

  const stores = new Map<string, ResearcherProjectStore>()
  for (const accountId of [ids.accountA, ids.accountB] as const) {
    const store: ResearcherProjectStore = {
      findReprocessedSourceDocument: vi.fn(async () => null),
      reprocessSourceDocument: vi.fn(async () => null),
      researcherAccountId: accountId,
      getSchemaRevisionsByIds: vi.fn(async () => []),
      appendEvaluationRound: vi.fn(async () => null),
      completeEvaluationRound: vi.fn(async () => null),
      listEvaluationRounds: vi.fn(async () => null),
      getEvaluationRound: vi.fn(async () => null),
      listProjectChatEntries: vi.fn(async () => null),
      appendProjectChatEntries: vi.fn(async () => null),
      deleteProjectChatEntry: vi.fn(async () => null),
      clearProjectChatEntries: vi.fn(async () => null),
      listLatestExtractions: vi.fn(async () => null),
      createProjectContext: vi.fn(async (name) => {
        const projectContextId =
          accountId === ids.accountA
            ? ids.createdProjectA
            : '21000000-0000-4000-8000-000000000002'
        created[accountId].push({ projectContextId, name })
        return { projectContextId, name, createdAt: CREATED_AT }
      }),
      renameProjectContext: vi.fn(async (projectContextId, name) => {
        const relationship = owned(accountId, projectContextId)
        if (!relationship) return null
        relationship.projectName = name
        return { projectContextId, name, createdAt: CREATED_AT }
      }),
      deleteProjectContext: vi.fn(async (projectContextId) => {
        const relationship = owned(accountId, projectContextId)
        if (!relationship) return false
        relationship.projectPresent = false
        relationship.documentPresent = false
        if (
          !relationships.some(
            (candidate) => candidate.documentPresent,
          )
        )
          packagePresent = false
        return true
      }),
      deleteSourceDocument: vi.fn(async (projectContextId, sourceDocumentId) => {
        const relationship = owned(accountId, projectContextId)
        if (
          !relationship ||
          relationship.documentId !== sourceDocumentId ||
          !relationship.documentPresent
        )
          return null
        relationship.documentPresent = false
        if (
          !relationships.some(
            (candidate) => candidate.documentPresent,
          )
        )
          packagePresent = false
        return { interruptedAttempts: [] }
      }),
      listRecentActivity: vi.fn(async () => []),
      listProjectContexts: vi.fn(async () => {
        const projects = relationships
          .filter(
            (relationship) =>
              relationship.accountId === accountId && relationship.projectPresent,
          )
          .map((relationship) => ({
            projectContextId: relationship.projectId,
            name: relationship.projectName,
            createdAt: CREATED_AT,
            sourceDocumentCount: relationship.documentPresent ? 1 : 0,
            summary: emptyProjectContextActivitySummary(CREATED_AT),
          }))
        return [
          ...created[accountId].map((project) => ({
            ...project,
            createdAt: CREATED_AT,
            sourceDocumentCount: 0,
            summary: emptyProjectContextActivitySummary(CREATED_AT),
          })),
          ...projects,
        ]
      }),
      getProjectContextWithDocuments: vi.fn(async (projectContextId) => {
        const relationship = owned(accountId, projectContextId)
        if (!relationship) return null
        return {
          projectContext: {
            projectContextId,
            name: relationship.projectName,
            createdAt: CREATED_AT,
          },
          sourceDocuments: relationship.documentPresent
            ? [
                {
                  sourceDocumentId: relationship.documentId,
                  name: relationship.documentName,
                  createdAt: CREATED_AT,
                },
              ]
            : [],
        }
      }),
      getDocumentReopenSnapshot: vi.fn(
        async (projectContextId, sourceDocumentId, pins) => {
          const relationship = owned(accountId, projectContextId)
          if (
            !relationship ||
            !relationship.documentPresent ||
            relationship.documentId !== sourceDocumentId ||
            (pins !== undefined &&
              (pins.sourceRepresentationRevisionId !==
                relationship.representationId ||
                pins.schemaRevisionId !== relationship.revisionId))
          )
            return null
          return reopenSnapshot(relationship)
        },
      ),
      getSourceRepresentation: vi.fn(
        async (projectContextId, sourceRepresentationId) => {
          const relationship = owned(accountId, projectContextId)
          return relationship?.documentPresent &&
            relationship.representationId === sourceRepresentationId
            ? { ...sharedDescriptor, sourceDocumentId: relationship.documentId }
            : null
        },
      ),
      discardCanonicalPackage: vi.fn(async () => {}),
      findSourceDocumentByContent: vi.fn(async () => null),
      findSourceDocumentIdsByContent: vi.fn(async () => new Map()),
      ingestSourceDocument: vi.fn(async () => null),
      createBatchSchemaSuggestion: vi.fn(async () => null),
      getBatchSchemaSuggestion: vi.fn(async () => null),
      listBatchSchemaSuggestions: vi.fn(async () => null),
      applyBatchSchemaSuggestion: vi.fn(async () => null),
      retryBatchSchemaSuggestion: vi.fn(async () => null),
      createSpreadsheetSchemaSuggestion: vi.fn(async () => null),
      appendProjectSpreadsheetVersion: vi.fn(async () => null),
      getCurrentProjectSpreadsheet: vi.fn(async () => null),
      deleteExtractionSchema: vi.fn(async () => null),
      flagSchemaField: vi.fn(async () => null),
      listOpenSchemaIssueFlags: vi.fn(async () => null),
      initializeSchemaRevision: vi.fn(async (projectContextId, schemaTree) => {
        const relationship = owned(accountId, projectContextId)
        return relationship
          ? {
              status: 'created' as const,
              revision: storedRevision(relationship, schemaTree),
            }
          : null
      }),
      createExtractionSchema: vi.fn(async (projectContextId, schemaTree) => {
        const relationship = owned(accountId, projectContextId)
        return relationship ? storedRevision(relationship, schemaTree) : null
      }),
      listExtractionSchemas: vi.fn(async (projectContextId) => {
        const relationship = owned(accountId, projectContextId)
        return relationship
          ? [
              {
                extractionSchemaId: relationship.schemaId,
                name: relationship.schemaName,
                createdAt: CREATED_AT,
                currentRevision: storedRevision(relationship),
              },
            ]
          : null
      }),
      renameExtractionSchema: vi.fn(
        async (projectContextId, extractionSchemaId, name) => {
          const relationship = owned(accountId, projectContextId)
          if (!relationship || relationship.schemaId !== extractionSchemaId)
            return null
          relationship.schemaName = name
          return {
            extractionSchemaId,
            name,
            createdAt: CREATED_AT,
          }
        },
      ),
      appendSchemaRevision: vi.fn(
        async (
          projectContextId,
          extractionSchemaId,
          _expectedRevisionNumber,
          schemaTree,
        ) => {
          const relationship = owned(accountId, projectContextId)
          if (!relationship || relationship.schemaId !== extractionSchemaId)
            return null
          return {
            status: 'created' as const,
            revision: storedRevision(relationship, schemaTree, 2),
          }
        },
      ),
      listSchemaRevisions: vi.fn(
        async (projectContextId, extractionSchemaId) => {
          const relationship = owned(accountId, projectContextId)
          if (!relationship || relationship.schemaId !== extractionSchemaId)
            return null
          return [storedRevision(relationship)]
        },
      ),
      getSchemaRevision: vi.fn(
        async (projectContextId, extractionSchemaId, schemaRevisionId) => {
          const relationship = owned(accountId, projectContextId)
          if (
            !relationship ||
            relationship.schemaId !== extractionSchemaId ||
            relationship.revisionId !== schemaRevisionId
          )
            return null
          return storedRevision(relationship)
        },
      ),
      getTemplateRecoveryScope: vi.fn(async projectContextId =>
        owned(accountId, projectContextId) ? { templateRecoveryId: null } : null),
      findSourceDocumentIdsByRevision: vi.fn(async (projectContextId, revisionIds: readonly string[]) => {
        const relationship = owned(accountId, projectContextId)
        return new Map(relationship?.documentPresent && revisionIds.includes(relationship.representationId)
          ? [[relationship.representationId, relationship.documentId]] : [])
      }),
      modelOperationScopeExists: vi.fn(
        async (projectContextId, extractionSchemaId) => {
          const relationship = owned(accountId, projectContextId)
          return Boolean(
            relationship &&
              (extractionSchemaId === null ||
                relationship.schemaId === extractionSchemaId),
          )
        },
      ),
    }
    stores.set(accountId, store)
  }

  const readArtifact = vi.fn(
    async (
      descriptor: typeof sharedDescriptor,
      artifact: 'pdf' | 'markdown' | 'source',
    ) => {
      if (!packagePresent) throw new Error('Physical package was removed.')
      if (
        descriptor.artifactReference !== sharedDescriptor.artifactReference ||
        descriptor.artifactSha256 !== sharedDescriptor.artifactSha256
      )
        throw new Error('Unknown package descriptor.')
      if (artifact === 'source')
        return { bytes: sourceBytes, mediaType: 'application/json' }
      if (artifact === 'markdown')
        return {
          bytes: new TextEncoder().encode('# Shared physical content'),
          mediaType: 'text/markdown; charset=utf-8',
        }
      return { bytes: pdfBytes, mediaType: 'application/pdf' }
    },
  )
  const ingestion: IngestionSpies = {
    countPages: vi.fn(async () => {
      throw new Error('A cross-owner ingestion must not count pages.')
    }),
    enqueue: vi.fn(async () => {
      throw new Error('A cross-owner ingestion must not start a workflow.')
    }),
    listWorkflows: vi.fn(async () => {
      throw new Error('A cross-owner Source Ingestion listing must not read DBOS.')
    }),
    getWorkflow: vi.fn(async () => {
      throw new Error('A cross-owner dismissal must not read a workflow.')
    }),
    deleteWorkflows: vi.fn(async () => {
      throw new Error('A cross-owner dismissal must not delete history.')
    }),
  }
  const models: ModelSpies = {
    generateSchema: vi.fn(async () => {
      throw new Error('A cross-owner schema suggestion must not execute a model.')
    }),
    editSchema: vi.fn(async () => {
      throw new Error('A cross-owner schema edit must not execute a model.')
    }),
    modelOperations: {
      getWorkflow: vi.fn(async (workflowId: string) =>
        workflowId === `edit:${ids.operationB}`
          ? {
              workflowID: workflowId,
              status: 'PENDING',
              workflowName: 'proposeSchemaEdit',
              workflowClassName: '',
              authenticatedUser: ids.accountB,
              attributes: { projectContextId: ids.projectB, extractionSchemaId: ids.schemaB },
              input: [{ operationId: ids.operationB, owner: ids.accountB, projectContextId: ids.projectB, extractionSchemaId: ids.schemaB, baseSchemaRevisionId: ids.revisionB, sourceRepresentationRevisionId: null, instruction: 'Bob private edit', temperature: null }],
              createdAt: CREATED_AT.getTime(),
              priority: 0,
            }
          : undefined,
      ),
      listWorkflows: vi.fn(async () => {
        throw new Error('A cross-owner listing must not read DBOS.')
      }),
      cancelWorkflow: vi.fn(async () => {
        throw new Error('A cross-owner cancel must not reach DBOS.')
      }),
      deleteWorkflows: vi.fn(async () => {
        throw new Error('A cross-owner discard must not reach DBOS.')
      }),
    },
  }
  const extractionEffects: ExtractionEffects = {
    singleExecutions: [],
    batchExecutions: [],
  }
  const extractionModules: Record<string, ExtractionModule> = {}
  const notFound = () =>
    new ExtractionError('not_found', 'Research resource was not found.')
  for (const accountId of [ids.accountA, ids.accountB] as const) {
    const relationship = relationships.find(
      (candidate) => candidate.accountId === accountId,
    )!
    extractionModules[accountId] = {
      runSingle: vi.fn<ExtractionModule['runSingle']>(async (input) => {
        if (
          input.kind !== 'fresh' ||
          input.sourceRepresentationRevisionId !==
            relationship.representationId ||
          input.schemaRevisionId !== relationship.revisionId
        )
          throw notFound()
        extractionEffects.singleExecutions.push(input.extractionId)
        throw new Error('Authorized Extraction execution is outside this test.')
      }),
      readExtractionAttempt: vi.fn<ExtractionModule['readExtractionAttempt']>(
        async (extractionId) => {
          const ownedExtractionId =
            accountId === ids.accountA ? ids.extractionA : ids.extractionB
          if (extractionId !== ownedExtractionId) return null
          throw new Error('Authorized Extraction read is outside this test.')
        },
      ),
      readDocumentExtractions: vi.fn<ExtractionModule['readDocumentExtractions']>(async (input) => {
        const ownedExtractionId =
          accountId === ids.accountA ? ids.extractionA : ids.extractionB
        if (
          input.sourceDocumentId !== relationship.documentId ||
          (input.extractionId !== undefined &&
            input.extractionId !== ownedExtractionId)
        )
          return null
        throw new Error('Authorized reopen projection is outside this test.')
      }),
      scheduleBatch: vi.fn<ExtractionModule['scheduleBatch']>(async (input) => {
        if (
          input.projectContextId !== relationship.projectId ||
          input.schemaRevisionId !== relationship.revisionId ||
          input.sourceDocumentIds.some(
            (sourceDocumentId) =>
              sourceDocumentId !== relationship.documentId,
          )
        )
          throw notFound()
        extractionEffects.batchExecutions.push(input.projectContextId)
        throw new Error('Authorized Batch execution is outside this test.')
      }),
      listBatches: vi.fn<ExtractionModule['listBatches']>(async (input) => {
        if (input.projectContextId !== relationship.projectId) throw notFound()
        return []
      }),
      stabiliseSchemaRevision: vi.fn<
        ExtractionModule['stabiliseSchemaRevision']
      >(async (input) => {
        if (
          input.projectContextId !== relationship.projectId ||
          input.schemaRevisionId !== relationship.revisionId
        )
          throw notFound()
        throw new Error('Authorized stabilisation is outside this test.')
      }),
      readBatch: vi.fn<ExtractionModule['readBatch']>(async (input) => {
        const ownedBatchId =
          accountId === ids.accountA ? ids.batchA : ids.batchB
        if (
          input.projectContextId !== relationship.projectId ||
          input.batchExtractionId !== ownedBatchId
        )
          throw notFound()
        throw new Error('Authorized Batch read is outside this test.')
      }),
    }
  }
  extractionsMock.modules.clear()
  for (const [accountId, module] of Object.entries(extractionModules))
    extractionsMock.modules.set(accountId, module)

  return {
    stores,
    relationships,
    readArtifact,
    ingestion,
    models,
    extractionModules,
    extractionEffects,
  }
}

function researcherModule(factory: ResearcherApiHandlerFactory) {
  return { createResearcherApiHandlers: factory }
}

function ownershipRegistry(fixture: TwoAccountStores) {
  return createApiHandlerRegistry({
    '../api/source_document_search.ts': researcherModule(createDocumentSearchHandlers),
    '../api/project_contexts.ts': researcherModule((store) => ({
      GET: createGetProjectContexts(store, fixture.readArtifact),
      ...createProjectContextWrites(store),
    })),
    '../api/source_documents.ts': researcherModule((store) => ({
      POST: createSourceDocumentIngestion(store, {
        admission: { enqueue: fixture.ingestion.enqueue },
        countPages: fixture.ingestion.countPages,
        inboxRoot: '/nonexistent/free-source-inbox',
      }),
      DELETE: createSourceDocumentDeletion(store),
    })),
    '../api/source_ingestions.ts': researcherModule((store) => {
      const dbos = () => ({
        listWorkflows: fixture.ingestion.listWorkflows,
        getWorkflow: fixture.ingestion.getWorkflow,
        deleteWorkflows: fixture.ingestion.deleteWorkflows,
      }) as never
      return {
        GET: createSourceIngestionListing(store, dbos),
        DELETE: createSourceIngestionDismissal(store, dbos, () => workflowBoot(0, [])),
      }
    }),
    '../api/source_representations.ts': researcherModule((store) => {
      const GET = createSourceRepresentationResource(store, fixture.readArtifact)
      return { GET, HEAD: GET }
    }),
    '../api/extraction_schemas.ts': researcherModule((store) => ({
      GET: createGetExtractionSchemas(store),
      POST: createPostExtractionSchema(store),
      PATCH: createPatchExtractionSchema(store),
    })),
    '../api/schema_revisions.ts': researcherModule((store) =>
      createSchemaRevisionHandlers(store),
    ),
    '../api/generate_schema.ts': researcherModule((store) => ({
      POST: createPostGenerateSchema(store, () => ({
        enqueue: fixture.models.generateSchema,
        getWorkflow: fixture.models.generateSchema,
        listWorkflows: fixture.models.generateSchema,
        cancelWorkflow: fixture.models.generateSchema,
        deleteWorkflows: fixture.models.generateSchema,
      }) as never),
    })),
    '../api/edit_schema.ts': researcherModule((store) => ({
      POST: createPostEditSchema(store, () => ({
        enqueue: fixture.models.editSchema,
        getWorkflow: fixture.models.editSchema,
        listWorkflows: fixture.models.editSchema,
        cancelWorkflow: fixture.models.editSchema,
        deleteWorkflows: fixture.models.editSchema,
      }) as never),
    })),
    '../api/model_operations.ts': researcherModule((store) =>
      createModelOperationHandlers(store, () => ({
        enqueue: fixture.models.modelOperations.listWorkflows,
        ...fixture.models.modelOperations,
      }) as never),
    ),
    '../api/document_reopen.ts': researcherModule(
      createDocumentReopenHandlers,
    ),
    '../api/extractions.ts': researcherModule(createExtractionHandlers),
    '../api/batch_extractions.ts': researcherModule(createBatchExtractionHandlers),
    '../api/batch_schema_suggestions.ts': researcherModule(createBatchSuggestionHandlers),
    '../api/project_chat.ts': researcherModule(createProjectChatHandlers),
  })
}

type AppFixture = TwoAccountStores & {
  app: StudioApp
  cookies: Record<typeof ids.accountA | typeof ids.accountB, string>
  createStore: Mock<(accountId: string) => ResearcherProjectStore>
}

function responseCookie(response: Response, name: string): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  const values = headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? '']
  const value = values.find((candidate) => candidate.startsWith(`${name}=`))
  if (!value) throw new Error(`Expected a ${name} cookie.`)
  return value.split(';', 1)[0]
}

async function login(
  app: StudioApp,
  identityProvider: InMemoryEntraIdentityProvider,
  objectId: string,
): Promise<string> {
  const accountId =
    objectId === objectIds[ids.accountA]
      ? ids.accountA
      : objectId === objectIds[ids.accountB]
        ? ids.accountB
        : null
  if (accountId === null) throw new Error('Unexpected test Entra identity.')
  identityProvider.selectIdentity({
    tenantId: TENANT_ID,
    objectId,
    displayName: displayNames[accountId],
  })
  const login = await app.request(
    `${ORIGIN}/auth/login?fragmentCaptured=1`,
    undefined,
    CLIENT,
  )
  expect(login.status).toBe(302)
  const transactionCookie = responseCookie(login, 'free_entra_transaction')
  const callback = await app.request(
    login.headers.get('location')!,
    { headers: { cookie: transactionCookie } },
    CLIENT,
  )
  expect(callback.status).toBe(302)
  return responseCookie(callback, 'free_session')
}

async function appFixture(): Promise<AppFixture> {
  const stores = twoAccountStoreFixture()
  const createStore = vi.fn((accountId: string) => {
    const store = stores.stores.get(accountId)
    if (!store) throw new Error(`Unknown Researcher Account ${accountId}.`)
    return store
  })
  const identityProvider = createInMemoryEntraIdentityProvider()
  const app = await createStudioApp({
    studioOrigin: ORIGIN,
    basePath: '/',
    sessionSecret: SECRET,
    accountStore: accountStore(),
    identityProvider,
    apiDispatcher: createApiDispatcher(ownershipRegistry(stores)),
    researcherProjectStore: createStore,
  })
  return {
    ...stores,
    app,
    createStore,
    cookies: {
      [ids.accountA]: await login(app, identityProvider, objectIds[ids.accountA]),
      [ids.accountB]: await login(app, identityProvider, objectIds[ids.accountB]),
    },
  }
}

async function api(
  fixture: AppFixture,
  accountId: typeof ids.accountA | typeof ids.accountB,
  pathname: string,
  init: RequestInit = {},
): Promise<Response> {
  const method = init.method?.toUpperCase() ?? 'GET'
  const headers = new Headers(init.headers)
  headers.set('cookie', fixture.cookies[accountId])
  if (method !== 'GET' && method !== 'HEAD') headers.set('origin', ORIGIN)
  return fixture.app.request(
    `${ORIGIN}${pathname}`,
    { ...init, headers },
    CLIENT,
  )
}

async function expectPrivateNotFound(
  response: Response,
  forbidden: readonly string[],
): Promise<void> {
  expect(response.status).toBe(404)
  const text = await response.text()
  expect(JSON.parse(text)).toMatchObject({ error: { code: 'not_found' } })
  for (const value of forbidden) expect(text).not.toContain(value)
}

function jsonRequest(method: 'POST' | 'PATCH', body: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function ingestionRequest(): RequestInit {
  const form = new FormData()
  form.set(
    'file',
    new File([pdfBytes], 'private.pdf', { type: 'application/pdf' }),
  )
  return { method: 'POST', body: form }
}

const forbiddenB = [
  ids.accountB,
  displayNames[ids.accountB],
  ids.projectB,
  projectNames[ids.accountB],
  ids.documentB,
  ids.representationB,
  ids.annotationB,
  ids.schemaB,
  ids.revisionB,
  ids.extractionB,
  ids.batchB,
  ids.batchSuggestionB,
  sharedDescriptor.artifactReference,
  sharedDescriptor.artifactSha256,
] as const

describe('two-account project and source API isolation', () => {
  it('uses the verified session as the only account identity for document search', async () => {
    const fixture = await appFixture()
    const search = vi.spyOn(documentSearch, 'searchDocumentNames').mockResolvedValue({ total: 0, documents: [] })
    try {
      const path = `/api/source-document-search?q=Report&page=0&researcherAccountId=${ids.accountB}`
      const headers = { 'x-user-id': ids.accountB }
      const anonymous = await fixture.app.request(`${ORIGIN}${path}`, { headers }, CLIENT)
      expect(anonymous.status).toBe(401)
      expect(search).not.toHaveBeenCalled()

      for (const account of [ids.accountA, ids.accountB] as const) {
        const response = await api(fixture, account, path, { headers })
        expect(response.status).toBe(200)
        expect(search).toHaveBeenLastCalledWith(account, 'Report', 0, 20)
      }
    } finally {
      search.mockRestore()
    }
  })

  it('binds list, read, create, rename, and delete to the authenticated account', async () => {
    const fixture = await appFixture()

    const aliceList = await api(fixture, ids.accountA, '/api/project-contexts')
    expect(aliceList.status).toBe(200)
    const aliceText = await aliceList.text()
    expect(aliceText).toContain(ids.projectA)
    expect(aliceText).toContain(projectNames[ids.accountA])
    for (const value of forbiddenB) expect(aliceText).not.toContain(value)

    const bobDetail = await api(
      fixture,
      ids.accountB,
      `/api/project-contexts/${ids.projectB}`,
    )
    expect(bobDetail.status).toBe(200)
    const bobText = await bobDetail.text()
    expect(bobText).toContain(ids.projectB)
    expect(bobText).not.toContain(ids.projectA)
    expect(bobText).not.toContain(ids.accountB)

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectB}`,
      ),
      forbiddenB,
    )

    const forgedOwner = await api(
      fixture,
      ids.accountA,
      '/api/project-contexts',
      jsonRequest('POST', {
        name: 'Forged owner',
        researcherAccountId: ids.accountB,
      }),
    )
    expect(forgedOwner.status).toBe(422)
    expect(
      fixture.stores.get(ids.accountA)!.createProjectContext,
    ).not.toHaveBeenCalled()

    const created = await api(
      fixture,
      ids.accountA,
      '/api/project-contexts',
      jsonRequest('POST', { name: 'Alice second project' }),
    )
    expect(created.status).toBe(201)
    const createdText = await created.text()
    expect(createdText).toContain(ids.createdProjectA)
    expect(createdText).not.toContain(ids.accountA)
    expect(createdText).not.toContain(ids.accountB)

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectB}`,
        jsonRequest('PATCH', { name: 'Stolen' }),
      ),
      forbiddenB,
    )
    expect(
      fixture.relationships.find(
        (relationship) => relationship.accountId === ids.accountB,
      )!.projectName,
    ).toBe(projectNames[ids.accountB])

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectB}`,
        { method: 'DELETE' },
      ),
      forbiddenB,
    )
    expect(
      fixture.relationships.find(
        (relationship) => relationship.accountId === ids.accountB,
      )!.projectPresent,
    ).toBe(true)

    expect(fixture.createStore).toHaveBeenCalledWith(ids.accountA)
    expect(fixture.createStore).toHaveBeenCalledWith(ids.accountB)
  })

  it("refuses another account's Source Ingestions without reading DBOS or its documents", async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!
    const bobsAttempt = encodeURIComponent(`ingest:${ids.projectB}:${ids.operationB}`)

    for (const [pathname, init] of [
      [`/api/project-contexts/${ids.projectB}/source-ingestions`, {}],
      [`/api/project-contexts/${ids.projectB}/source-ingestions?workflowId=${bobsAttempt}`, {}],
      [`/api/project-contexts/${ids.projectB}/source-ingestions/${bobsAttempt}`, { method: 'DELETE' }],
    ] as const)
      await expectPrivateNotFound(await api(fixture, ids.accountA, pathname, init), forbiddenB)
    expect(aliceStore.modelOperationScopeExists).toHaveBeenCalledTimes(3)
    expect(aliceStore.findSourceDocumentIdsByContent).not.toHaveBeenCalled()
    expect(fixture.ingestion.listWorkflows).not.toHaveBeenCalled()
    expect(fixture.ingestion.getWorkflow).not.toHaveBeenCalled()
    expect(fixture.ingestion.deleteWorkflows).not.toHaveBeenCalled()
  })

  it("refuses another account's project chat through the owner-scoped store", async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!
    const entry = { projectChatEntryId: ids.operationB, entry: { kind: 'message', role: 'user', text: 'Hello' } }

    for (const [pathname, init] of [
      [`/api/project-contexts/${ids.projectB}/chat`, {}],
      [`/api/project-contexts/${ids.projectB}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [entry] }) }],
      [`/api/project-contexts/${ids.projectB}/chat/${ids.operationB}`, { method: 'DELETE' }],
      [`/api/project-contexts/${ids.projectB}/chat`, { method: 'DELETE' }],
    ] as const)
      await expectPrivateNotFound(await api(fixture, ids.accountA, pathname, init), forbiddenB)
    expect(aliceStore.listProjectChatEntries).toHaveBeenCalledWith(ids.projectB, 1000)
    expect(aliceStore.appendProjectChatEntries).toHaveBeenCalledWith(ids.projectB, [entry])
    expect(aliceStore.deleteProjectChatEntry).toHaveBeenCalledWith(ids.projectB, ids.operationB)
    expect(aliceStore.getTemplateRecoveryScope).toHaveBeenCalledWith(ids.projectB)
    expect(aliceStore.clearProjectChatEntries).not.toHaveBeenCalled()
  })

  it('rejects cross-owner ingest and deletion before staging, a workflow, or mutation', async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectB}/source-documents`,
        ingestionRequest(),
      ),
      forbiddenB,
    )
    expect(aliceStore.findSourceDocumentByContent).not.toHaveBeenCalled()
    expect(fixture.ingestion.countPages).not.toHaveBeenCalled()
    expect(fixture.ingestion.enqueue).not.toHaveBeenCalled()
    expect(aliceStore.ingestSourceDocument).not.toHaveBeenCalled()
    expect(aliceStore.discardCanonicalPackage).not.toHaveBeenCalled()

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectA}/source-documents/${ids.documentB}`,
        { method: 'DELETE' },
      ),
      forbiddenB,
    )
    expect(
      fixture.relationships.find(
        (relationship) => relationship.accountId === ids.accountB,
      )!.documentPresent,
    ).toBe(true)
  })
})

describe('two-account schema, revision, suggestion, and editing isolation', () => {
  it('rejects foreign project, schema, and revision combinations without mutation', async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!

    const ownSchemas = await api(
      fixture,
      ids.accountA,
      `/api/extraction-schemas?projectContextId=${ids.projectA}`,
    )
    expect(ownSchemas.status).toBe(200)
    const ownSchemasText = await ownSchemas.text()
    expect(ownSchemasText).toContain(ids.schemaA)
    for (const value of forbiddenB) expect(ownSchemasText).not.toContain(value)

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/extraction-schemas?projectContextId=${ids.projectB}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        '/api/extraction-schemas',
        jsonRequest('POST', {
          projectContextId: ids.projectB,
          ...schemaDefinition,
        }),
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/extraction-schemas/${ids.schemaB}`,
        jsonRequest('PATCH', {
          projectContextId: ids.projectA,
          name: 'Stolen schema',
        }),
      ),
      forbiddenB,
    )
    expect(
      fixture.relationships.find(
        (relationship) => relationship.accountId === ids.accountB,
      )!.schemaName,
    ).toBe('Bob private schema')

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/schema-revisions?projectContextId=${ids.projectA}&extractionSchemaId=${ids.schemaB}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/schema-revisions/${ids.revisionB}?projectContextId=${ids.projectA}&extractionSchemaId=${ids.schemaA}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        '/api/schema-revisions',
        jsonRequest('POST', {
          projectContextId: ids.projectB,
          ...schemaDefinition,
        }),
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        '/api/schema-revisions',
        jsonRequest('POST', {
          projectContextId: ids.projectA,
          extractionSchemaId: ids.schemaB,
          expectedRevisionNumber: 1,
          ...schemaDefinition,
        }),
      ),
      forbiddenB,
    )
    expect(aliceStore.renameExtractionSchema).toHaveBeenCalledWith(
      ids.projectA,
      ids.schemaB,
      'Stolen schema',
      undefined,
    )
    expect(aliceStore.appendSchemaRevision).toHaveBeenCalledWith(
      ids.projectA,
      ids.schemaB,
      1,
      schemaDefinition,
      undefined,
    )
  })

  it("rejects listing, cancelling and discarding another account's model operations, reading DBOS only to locate the workflow", async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!
    const spies = fixture.models.modelOperations
    const bobsEdit = encodeURIComponent(`edit:${ids.operationB}`)

    await expectPrivateNotFound(
      await api(fixture, ids.accountA, `/api/model-operations?projectContextId=${ids.projectB}`),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/model-operations?projectContextId=${ids.projectA}&extractionSchemaId=${ids.schemaB}`,
      ),
      forbiddenB,
    )
    expect(aliceStore.modelOperationScopeExists).toHaveBeenNthCalledWith(1, ids.projectB, null)
    expect(aliceStore.modelOperationScopeExists).toHaveBeenNthCalledWith(2, ids.projectA, ids.schemaB)
    expect(spies.listWorkflows).not.toHaveBeenCalled()

    await expectPrivateNotFound(
      await api(fixture, ids.accountA, `/api/model-operations/${bobsEdit}`, { method: 'DELETE' }),
      forbiddenB,
    )
    expect(spies.getWorkflow).toHaveBeenCalledExactlyOnceWith(`edit:${ids.operationB}`)
    expect(spies.cancelWorkflow).not.toHaveBeenCalled()
    expect(spies.deleteWorkflows).not.toHaveBeenCalled()

    // Bob's own cancel passes the scope check and reaches DBOS; the fake refuses, which the handler answers as 503.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const own = await api(fixture, ids.accountB, `/api/model-operations/${bobsEdit}`, { method: 'DELETE' })
      expect(own.status).toBe(503)
    } finally {
      error.mockRestore()
    }
    // The second check protects the actual cancellation after waiting for any concurrent Discard.
    const scope = vi.mocked(fixture.stores.get(ids.accountB)!.modelOperationScopeExists)
    expect(scope.mock.calls).toEqual([[ids.projectB, ids.schemaB], [ids.projectB, ids.schemaB]])
    expect(spies.cancelWorkflow).toHaveBeenCalledExactlyOnceWith(`edit:${ids.operationB}`)
  })

  it('rejects mixed source and schema pins before artifact reads or model execution', async () => {
    const fixture = await appFixture()

    const generateForm = new FormData()
    generateForm.set('project_context_id', ids.projectA)
    generateForm.set(
      'source_representation_revision_id',
      ids.representationB,
    )
    generateForm.set('operation_id', '11000000-0000-4009-8000-0000000000f1')
    const readsBeforeGenerate = fixture.readArtifact.mock.calls.length
    await expectPrivateNotFound(
      await api(fixture, ids.accountA, '/api/generate_schema', {
        method: 'POST',
        body: generateForm,
      }),
      forbiddenB,
    )
    expect(fixture.readArtifact).toHaveBeenCalledTimes(readsBeforeGenerate)
    expect(fixture.models.generateSchema).not.toHaveBeenCalled()

    const editForm = new FormData()
    editForm.set('project_context_id', ids.projectA)
    editForm.set('source_representation_revision_id', ids.representationA)
    editForm.set('extraction_schema_id', ids.schemaB)
    editForm.set('schema_revision_id', ids.revisionB)
    editForm.set('instruction', 'Do not mutate Bob schema.')
    editForm.set('operation_id', '11000000-0000-4009-8000-0000000000f2')
    const readsBeforeEdit = fixture.readArtifact.mock.calls.length
    await expectPrivateNotFound(
      await api(fixture, ids.accountA, '/api/edit_schema', {
        method: 'POST',
        body: editForm,
      }),
      forbiddenB,
    )
    expect(fixture.readArtifact).toHaveBeenCalledTimes(readsBeforeEdit)
    expect(fixture.models.editSchema).not.toHaveBeenCalled()
  })
})


describe('two-account reopen, extraction, result, review, and batch isolation', () => {
  it('rejects foreign documents, annotations, and selected extraction pins on reopen', async () => {
    const fixture = await appFixture()
    const aliceExtractions = fixture.extractionModules[ids.accountA]

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectA}/source-documents/${ids.documentB}/reopen`,
      ),
      forbiddenB,
    )
    expect(aliceExtractions.readDocumentExtractions).not.toHaveBeenCalled()

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/project-contexts/${ids.projectA}/source-documents/${ids.documentA}/reopen?extractionId=${ids.extractionB}`,
      ),
      forbiddenB,
    )
    expect(aliceExtractions.readDocumentExtractions).toHaveBeenCalledWith({
      sourceDocumentId: ids.documentA,
      extractionId: ids.extractionB,
    })
    expect(fixture.extractionEffects.singleExecutions).toEqual([])
  })

  it('rejects mixed extraction pins and reads without execution', async () => {
    const fixture = await appFixture()

    for (const [sourceRepresentationRevisionId, schemaRevisionId] of [
      [ids.representationB, ids.revisionA],
      [ids.representationA, ids.revisionB],
    ] as const)
      await expectPrivateNotFound(
        await api(
          fixture,
          ids.accountA,
          '/api/extractions',
          jsonRequest('POST', {
            id: ids.extractionA,
            sourceRepresentationRevisionId,
            schemaRevisionId,
            strategy: 'ARTICLE',
            method: { models: null, settings: { article: REFERENCE_ARTICLE } },
          }),
        ),
        forbiddenB,
      )

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/extractions/${ids.extractionB}`,
      ),
      forbiddenB,
    )
    expect(fixture.extractionEffects.singleExecutions).toEqual([])
  })

  it('rejects cross-owner Batch Extraction selection, catalog and item identifiers', async () => {
    const fixture = await appFixture()

    for (const [schemaRevisionId, sourceDocumentIds] of [
      [ids.revisionB, [ids.documentA]],
      [ids.revisionA, [ids.documentB]],
    ] as const)
      await expectPrivateNotFound(
        await api(
          fixture,
          ids.accountA,
          '/api/batch-extractions',
          jsonRequest('POST', {
            projectContextId: ids.projectA,
            schemaRevisionId,
            strategy: 'ARTICLE',
            sourceDocumentIds,
            method: { models: null, settings: { article: REFERENCE_ARTICLE } },
          }),
        ),
        forbiddenB,
      )

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-extractions?projectContextId=${ids.projectB}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-extractions/${ids.batchB}?projectContextId=${ids.projectA}`,
      ),
      forbiddenB,
    )
    expect(fixture.extractionEffects.batchExecutions).toEqual([])
  })

  it('rejects Batch Schema Suggestion create, read, draft, run, and retry atomically', async () => {
    const fixture = await appFixture()
    const aliceStore = fixture.stores.get(ids.accountA)!

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        '/api/batch-schema-suggestions',
        jsonRequest('POST', {
          expectedModels: 'displayed routes',
          projectContextId: ids.projectA,
          sourceDocumentIds: [ids.documentB],
        }),
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-schema-suggestions?projectContextId=${ids.projectB}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-schema-suggestions/${ids.batchSuggestionB}?projectContextId=${ids.projectA}`,
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-schema-suggestions/${ids.batchSuggestionB}/apply?projectContextId=${ids.projectA}`,
        jsonRequest('POST', {}),
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        `/api/batch-schema-suggestions/${ids.batchSuggestionB}/retry?projectContextId=${ids.projectA}`,
        jsonRequest('POST', { expectedAttempt: 1, expectedModels: 'displayed routes' }),
      ),
      forbiddenB,
    )

    expect(aliceStore.createBatchSchemaSuggestion).toHaveBeenCalledWith(
      ids.projectA,
      [ids.documentB],
      expect.stringMatching(/^[a-f0-9]{64}$/),
    )
    expect(aliceStore.retryBatchSchemaSuggestion).toHaveBeenCalledWith(
      ids.projectA,
      ids.batchSuggestionB,
      1,
      expect.stringMatching(/^[a-f0-9]{64}$/),
    )
  })
})

describe('two-account physical package isolation', () => {
  it('streams identical content only through each owner relationship and retains the surviving reference', async () => {
    const fixture = await appFixture()
    const artifactPath = (projectId: string, representationId: string, artifact: string) =>
      `/api/project-contexts/${projectId}/source-representations/${representationId}/${artifact}`

    for (const [accountId, projectId, representationId] of [
      [ids.accountA, ids.projectA, ids.representationA],
      [ids.accountB, ids.projectB, ids.representationB],
    ] as const) {
      const response = await api(
        fixture,
        accountId,
        artifactPath(projectId, representationId, 'pdf'),
      )
      expect(response.status).toBe(200)
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdfBytes)
      const headers = [...response.headers].flat().join(' ')
      expect(headers).not.toContain(ids.accountA)
      expect(headers).not.toContain(ids.accountB)
      expect(headers).not.toContain(sharedDescriptor.artifactReference)
      expect(headers).not.toContain(sharedDescriptor.artifactSha256)
    }

    const readsBeforeMixed = fixture.readArtifact.mock.calls.length
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        artifactPath(ids.projectA, ids.representationB, 'pdf'),
      ),
      forbiddenB,
    )
    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountB,
        artifactPath(ids.projectB, ids.representationA, 'markdown'),
      ),
      [
        ids.accountA,
        displayNames[ids.accountA],
        ids.projectA,
        ids.documentA,
        ids.representationA,
        sharedDescriptor.artifactReference,
        sharedDescriptor.artifactSha256,
      ],
    )
    expect(fixture.readArtifact).toHaveBeenCalledTimes(readsBeforeMixed)

    const source = await api(
      fixture,
      ids.accountA,
      artifactPath(ids.projectA, ids.representationA, 'source'),
    )
    expect(source.status).toBe(200)
    const sourceText = await source.text()
    expect(sourceText).toContain('parsed_document.v2')
    for (const value of [
      ids.accountA,
      ids.accountB,
      ids.projectA,
      ids.projectB,
      ids.representationA,
      ids.representationB,
      sharedDescriptor.artifactReference,
      sharedDescriptor.artifactSha256,
    ])
      expect(sourceText).not.toContain(value)

    const deleted = await api(
      fixture,
      ids.accountA,
      `/api/project-contexts/${ids.projectA}/source-documents/${ids.documentA}`,
      { method: 'DELETE' },
    )
    expect(deleted.status).toBe(204)

    await expectPrivateNotFound(
      await api(
        fixture,
        ids.accountA,
        artifactPath(ids.projectA, ids.representationA, 'pdf'),
      ),
      [ids.accountB, sharedDescriptor.artifactReference],
    )
    const bobStillReads = await api(
      fixture,
      ids.accountB,
      artifactPath(ids.projectB, ids.representationB, 'pdf'),
    )
    expect(bobStillReads.status).toBe(200)
    expect(new Uint8Array(await bobStillReads.arrayBuffer())).toEqual(pdfBytes)
  })
})
