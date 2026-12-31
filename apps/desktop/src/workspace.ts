import { collectSchemaDefinitionStrings, collectValueStrings } from './screening-strings.ts'
import { decodeExtractionRouteKey } from '../../studio/shared/modelTargetKey.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { BATCH_EXTRACTION_SELECTION_LIMIT } from 'extraction/batch'
import {
  activeSettings,
  canonicalExtractionSettings,
  extractionSettingsIssues,
  extractionSettingsSchema,
  type ExtractionSettings,
} from 'extraction/extraction-method'
import { isRecord, recordScopeSchema } from 'extraction/schema'
import type { ParsedDocument } from 'extraction/parsed-document'
import {
  extractionModelListingSchema,
  type ExtractionModelListing,
} from '../../studio/shared/extraction.contract.ts'
import {
  ingestionModelListingSchema,
  modelConfigSchema,
  modelConnectionSchema,
  modelKeySchema,
  probeResultSchema,
  routeSchema,
  type IngestionModelListing,
  type ModelConfig as StudioModelConfig,
  type ModelConnection,
  type Route,
} from '../../studio/shared/modelConfig.contract.ts'
import { supportsReasoning } from '../../studio/shared/providerCatalog.ts'
import { CHAT_OFFER_LIMIT, chatHistorySchema, chatViewSchema } from '../../studio/shared/schemaChat.contract.ts'
import { extractionSchemaNameSchema as schemaNameSchema, schemaRevisionOriginSchema as schemaOriginSchema } from '../../studio/shared/schemaRevision.contract.ts'
import { MAX_NAMED_INGESTIONS } from '../../studio/shared/sourceDocumentIngestion.contract.ts'
import { supportsDesktopArticlePins } from './article-pins.ts'
import { BatchStore } from './batch.ts'
import { SuggestionStore } from './suggestions.ts'
import { DefinitionStore, assertSchemaDefinitionSize, parseDraft, sourceCoverageSchema } from './definition.ts'
import { COMPARE_PAGES_LIMIT, DurableStore } from './durable.ts'
import { correctionSourceContext } from './durable-helpers.ts'
import { reviewExcerpts } from './evidence.ts'
import { readExportCut, renderDurable, type ExportChoices } from './export.ts'
import { directory } from './directory.ts'
import { preferencesDdl } from './archive.ts'
import type { CodexRuntimeManager } from './codex-runtime.ts'
import {
  DESKTOP_PROVIDERS,
  connectionDestination,
  containsAuthUrl,
  httpBaseUrl,
  isCliProvider,
  isValidModelId,
  normalizeLegacyTarget,
  pinnedTarget,
  providerKindSchema,
  resolveModelLimits,
  sameCompatBaseUrl,
  sameCompatTarget,
  sameModelConfig,
  type Connections,
  type ModelConfig,
  type ProviderKind,
  type RouteRecord,
  type RouteRole,
  type Spec,
  type Target,
} from './connections.ts'
import { supportedOptions, type Engine, type Request } from './engine.ts'
import { IngestionQueue, MAX_QUEUED_INGESTIONS_PER_CALL } from './ingestion.ts'
import { displayName, normalizeSourceLayout, type Library, type Source } from './library.ts'
import { COMPONENT_KINDS, OCR_MODELS, type OcrModel } from './models.ts'
import type { ComponentInventory, Preparation } from './preparation.ts'
import {
  PROJECT_CHAT_APPEND_LIMIT,
  PROJECT_CHAT_TEXT_LIMIT,
  PROJECT_CHAT_READ_LIMIT,
  ProjectChatStore,
  collectProjectChatEntryStrings,
  proposalStatusSchema,
} from './project-chat.ts'
import type { Job, Queue } from './queue.ts'
import { ipcErrorCode } from './rpc-frame.ts'
import type { Decision, Page, Reviews } from './reviews.ts'
import { MODEL_OPERATION_WORKFLOW_ID } from '../../studio/shared/modelOperation.contract.ts'
import { generationCandidate } from './generated-template.ts'
import { SchemaOperations } from './schema-operations.ts'
import { SchemaAssistant, type CorrectableValue, type CorrectionPin, type EditPin, type ExtractPin, type GeneratePin, type LoadedCorrectableValue } from './schema-assistant.ts'
import {
  appendSpreadsheet, checkedSpreadsheet, currentSpreadsheet, prepareSpreadsheet, spreadsheetProposal,
  spreadsheetSuggestionParams, uploadSpreadsheetParams,
} from './project-spreadsheet.ts'
import { SchemaImportError, previewWorkbookBase64 } from './schema-import.ts'
import {
  CLAUDE_STATIC_MODELS,
  checkClaudeAuthStatus,
  listHttpModels,
  probeProviderConnection,
  type BeforeRetry,
  type ClaudeAuthStatus,
  type ClaudeExecutableInput,
  type CodexAuthController,
  type CodexCatalogResult,
  type complete,
} from './transport.ts'

const uuid = z.uuid(), version = z.int().positive(), revision = z.int().nonnegative()
const empty = z.strictObject({}), byId = z.strictObject({ id: uuid })
const name = z.string().trim().min(1).max(1000)
const pair = byId.extend({ version, revision })
const device = z.object({ model: z.string(), device: z.string(), version: z.string().optional(), fallback: z.string().optional() })
const info = z.object({ layout: device.optional(), ocr: device.nullish(), incompletePages: z.array(version).default([]) })
function visible({ id, documentId, projectId, name, createdAt, pageCount, generation, sha256, digest, info: data }: Source) {
  return {
    id,
    documentId,
    projectId,
    name: displayName(name),
    createdAt,
    pageCount,
    generation,
    sha256,
    digest,
    info: info.parse(data),
  }
}

const summary = z.object({
  id: uuid,
  documentId: uuid.nullable(),
  extractionSchemaId: uuid.nullable(),
  resultSchemaRevisionId: uuid.nullable(),
  batchTemplate: z.object({ extractionSchemaId: uuid, schemaRevisionId: uuid }).optional(),
  templateChanges: z.array(z.object({ from: version, extractionSchemaId: uuid })).optional(),
  schemaRevisionNumber: version.nullable(),
  schemaRecordScope: recordScopeSchema.nullable(),
  schemaRecordDescription: z.string().nullable(),
  schemaName: z.string().nullable(),
  state: z.enum(['queued', 'running', 'interrupted', 'paused', 'stopped', 'complete', 'failed']),
  version: revision, epoch: revision, controlVersion: revision, intent: z.enum(['RUN', 'STOP', 'PAUSE']), unknown: revision,
  reviewed: z.boolean(),
  reviewedSchemaRevisionId: uuid.nullable(),
  completedSchemaRevisionIds: z.array(uuid),
  error: z.string().regex(/^[a-z_]{1,48}$/).nullable().catch('unexpected_exit'),
  inputs: z.object({
    sourceName: z.string().transform(displayName), sourceRevisionId: uuid, schemaRevisionId: uuid,
    selectionId: uuid, strategy: z.enum(['ARTICLE', 'CATALOG']), mode: z.enum(['single', 'batch', 'sample']),
    target: pinnedTarget.strip(), reasoningTarget: pinnedTarget.strip().optional(), incompletePages: z.array(version), batchId: uuid.optional(),
    catalogConcurrency: z.int().positive().optional(), startPage: version.nullish(),
  }),
})
export type JobSummary = z.infer<typeof summary>
export type WorkspaceState = ReturnType<Workspace['state']>
export type WorkspacePreferences = {
  setupWizard: { completed: boolean; skipped: boolean }
  ocrModel: OcrModel
  ocrModelChosen: boolean
  wizardNeeded: boolean
}
function defaultOcrModel(inventory: readonly ComponentInventory[]): OcrModel {
  const granite = inventory.some(item => item.kind === 'ocr' && item.installed)
  const surya = inventory.some(item => item.kind === 'surya' && item.installed)
  return granite && !surya ? 'granite_docling_v2_2b' : 'surya'
}

export const ocrModelSchema = z.enum(OCR_MODELS)
const sourceLayoutSchema = z.enum(['single', 'spread', 'pages', 'spreads'])
const componentKindSchema = z.enum(COMPONENT_KINDS)
const setupWizardPatch = z.strictObject({ completed: z.boolean().optional(), skipped: z.boolean().optional() })
const setPreferencesSchema = z.strictObject({ setupWizard: setupWizardPatch.optional(), ocrModel: ocrModelSchema.nullish() })
const schemaSummarySchema = z.string().trim().min(1).max(500)
const chatWhereSchema = z.strictObject({ view: chatViewSchema, results: z.boolean() })
const initializeSchemaRevisionParams = z.strictObject({
  projectId: uuid,
  extractionSchemaId: uuid.optional(),
  name: schemaNameSchema.optional(),
  origin: schemaOriginSchema.optional(),
  summary: schemaSummarySchema.optional(),
  sourceCoverage: sourceCoverageSchema.nullish(),
  definition: z.unknown(),
})
const appendSchemaRevisionParams = z.strictObject({
  projectId: uuid,
  extractionSchemaId: uuid,
  baseRevisionId: uuid.optional(),
  expectedRevisionNumber: revision.optional(),
  origin: schemaOriginSchema.optional(),
  summary: schemaSummarySchema.optional(),
  sourceCoverage: sourceCoverageSchema.nullish(),
  definition: z.unknown(),
}).refine(p => p.baseRevisionId !== undefined || p.expectedRevisionNumber !== undefined)
const expectedTargetSchema = pinnedTarget.extend({
  credential: z.enum(['none', 'session', 'remembered', 'forgotten']),
})
const expectedCredentialGenerationsSchema = z.record(uuid, z.int().nonnegative())
const suggestionRef = z.strictObject({ projectId: uuid, batchSchemaSuggestionId: uuid })
const suggestionRevisions = z.array(uuid).min(1).max(BATCH_EXTRACTION_SELECTION_LIMIT)
const suggestionConsent = {
  expectedTarget: expectedTargetSchema,
  expectedCredentialGenerations: expectedCredentialGenerationsSchema,
}
const createSuggestionParams = z.strictObject({
  projectId: uuid, sourceRevisionIds: suggestionRevisions, ...suggestionConsent,
})
const retrySuggestionParams = suggestionRef.extend({
  expectedAttempt: z.int().positive(), expectedSourceRevisionIds: suggestionRevisions, ...suggestionConsent,
})
const generateSchemaParams = z.strictObject({
  projectId: uuid,
  sourceRevisionIds: z.array(uuid).min(1).max(5),
  instructions: z.union([z.string().max(200_000), z.array(z.string().max(200_000)).max(200)]).nullish(),
  extractionSchemaId: uuid.nullish(),
  baseRevisionId: uuid.nullish(),
  recordScope: recordScopeSchema.nullish(),
  generateToken: uuid.optional(),
  expectedTarget: expectedTargetSchema.nullish(),
  expectedExtractTarget: expectedTargetSchema.nullish(),
  expectedCredentialGenerations: expectedCredentialGenerationsSchema.optional(),
  operationId: uuid,
})
const schemaChatParams = z.strictObject({
  projectId: uuid,
  message: z.string().trim().min(1).max(PROJECT_CHAT_TEXT_LIMIT),
  history: chatHistorySchema.optional(),
  activeSourceRevisionId: uuid.nullish(),
  currentSchema: z.unknown().nullish(),
  hasExtraction: z.boolean().optional(),
  offer: z.string().max(CHAT_OFFER_LIMIT).nullish(),
  where: chatWhereSchema.nullish(),
  expectedTarget: expectedTargetSchema.nullish(),
  expectedSchemaTarget: expectedTargetSchema.nullish(),
  expectedExtractTarget: expectedTargetSchema.nullish(),
  expectedReasoningTarget: expectedTargetSchema.nullish(),
  expectedCredentialGenerations: expectedCredentialGenerationsSchema.optional(),
  operationId: uuid,
})
const operationScopeParams = z.strictObject({ projectId: uuid, sourceRevisionId: uuid })
const editSchemaParams = z.strictObject({
  baseRevisionId: uuid.optional(),
  projectId: uuid,
  instruction: z.string().trim().min(1).max(PROJECT_CHAT_TEXT_LIMIT),
  currentSchema: z.unknown(),
  history: chatHistorySchema.optional(),
  activeSourceRevisionId: uuid.nullish(),
  offer: z.string().max(CHAT_OFFER_LIMIT).nullish(),
  where: chatWhereSchema.nullish(),
  direct: z.boolean().optional(),
  editToken: uuid.optional(),
  expectedTarget: expectedTargetSchema.nullish(),
  expectedSchemaTarget: expectedTargetSchema.nullish(),
  expectedExtractTarget: expectedTargetSchema.nullish(),
  expectedReasoningTarget: expectedTargetSchema.nullish(),
  expectedCredentialGenerations: expectedCredentialGenerationsSchema.optional(),
  operationId: uuid,
})
const proposeCorrectionsParams = z.strictObject({
  projectId: uuid,
  extractionId: uuid,
  snapshotVersion: version.nullish(),
  instruction: z.string().trim().min(1).max(PROJECT_CHAT_TEXT_LIMIT),
  history: chatHistorySchema.optional(),
  view: chatViewSchema.nullish(),
  correctionToken: uuid.optional(),
  expectedTarget: expectedTargetSchema.nullish(),
  expectedSchemaTarget: expectedTargetSchema.nullish(),
  expectedExtractTarget: expectedTargetSchema.nullish(),
  expectedCredentialGenerations: expectedCredentialGenerationsSchema.optional(),
  operationId: uuid,
})
const previewSchemaImportParams = z.strictObject({
  filename: z.string().min(1).max(500).optional(),
  base64: z.string(),
  worksheet: z.string().max(500).nullable(),
  headerRow: z.number().int(),
})
const listModelsParams = z.strictObject({
  providerId: providerKindSchema,
  baseUrl: z.string().max(2048).nullish(),
  connectionId: uuid.optional(),
  apiKey: z.string().max(4096).optional(),
})
const providerConfigProbeParams = z.strictObject({
  connection: modelConnectionSchema,
  typedKey: z.string().max(8192).optional(),
  useStoredKey: z.boolean().optional(),
})
const providerConfigApplyParams = z.strictObject({
  config: modelConfigSchema,
  keys: z
    .array(
      z.strictObject({
        connectionId: uuid,
        key: z.string().min(1).max(4096),
        remember: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
  removedKeys: z.array(uuid).max(200).default([]),
  ocrModel: ocrModelSchema.nullish(),
  extractionRoutes: z
    .strictObject({
      fields: routeSchema.nullable().optional(),
      reasoning: routeSchema.nullable().optional(),
    })
    .optional(),
  expectedConfigRevision: z.number().int().min(0),
})
const appendProjectChatItemParams = z.strictObject({
  id: uuid.optional(),
  projectChatEntryId: uuid.optional(),
  entry: z.unknown(),
})
const appendProjectChatParams = z.union([
  z.strictObject({ projectId: uuid, id: uuid.optional(), entry: z.unknown() }),
  z.strictObject({ projectId: uuid, items: z.array(appendProjectChatItemParams).min(1).max(PROJECT_CHAT_APPEND_LIMIT) }),
])
const durablePageParams = z.strictObject({
  id: uuid,
  snapshotVersion: revision.optional(),
  assessmentVersion: revision.optional(),
  feedbackVersion: revision.optional(),
  offset: revision.optional(),
  limit: z.int().min(1).max(500).optional(),
  valueId: z.string().min(1).optional(),
})
const durableCommandParams = z.strictObject({
  id: uuid,
  commandId: uuid,
  expectedVersion: revision,
  expectedSelectionId: z.string().min(1).max(128).optional(),
  action: z.enum(['pause', 'resume', 'stop', 'retry', 'editing', 'discard']),
  confirmedUnknown: z.boolean().optional(),
  target: pinnedTarget.optional(),
  reasoningTarget: pinnedTarget.optional(),
  confirmedOriginalTarget: z.boolean().optional(),
})
const durableSaveSelectionParams = z.strictObject({
  id: uuid,
  expectedVersion: revision.optional(),
  expectedControlVersion: revision.optional(),
  schemaRevisionId: uuid,
  method: z.unknown().optional(),
  target: z.union([pinnedTarget, z.string().min(1)]).optional(),
  reasoningTarget: z.union([pinnedTarget, z.string().min(1)]).nullable().optional(),
  startPage: version.nullish(),
  catalogConcurrency: z.int().min(1).max(4).optional(),
}).refine(p => p.expectedVersion !== undefined || p.expectedControlVersion !== undefined)
const durableAdoptSelectionParams = z.strictObject({
  id: uuid,
  expectedVersion: revision,
  selectionId: uuid,
  reprocessValueIds: z.array(z.string().min(1)).max(10_000).default([]),
})
const durableSaveCorrectionParams = z.strictObject({
  id: uuid,
  valueId: z.string().min(1),
  snapshotVersion: version,
  expectedRevision: revision,
  action: z.enum(['APPROVED', 'EDITED', 'REJECTED', 'PENDING']),
  value: z.unknown().optional(),
  choices: z.array(z.strictObject({ path: z.array(z.string()), value: z.unknown() })).min(1).optional(),
  included: z.boolean().default(true),
  evidence: z.array(z.strictObject({ anchorId: z.string().min(1), occurrenceIds: z.array(z.string()).min(1) })).default([]),
})
const resultPathParam = z.array(z.union([z.string(), z.int().nonnegative()])).min(1)
const durableSaveCellApprovalParams = z.strictObject({
  id: uuid,
  valueId: z.string().min(1),
  snapshotVersion: version,
  expectedRevision: revision,
  path: resultPathParam.optional(),
  paths: z.array(resultPathParam).min(1).optional(),
  approved: z.boolean().optional(),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
})
const durableFinalizeParams = z.strictObject({
  id: uuid,
  snapshotVersion: version,
  feedbackVersion: revision,
})
const durableHistoryParams = z.strictObject({
  id: uuid,
  summary: z.boolean().optional(),
  valueId: z.string().min(1).optional(),
  includeSnapshots: z.boolean().optional(),
})
const documentHistoryParams = z.strictObject({
  projectId: uuid,
  sourceDocumentId: uuid,
  before: uuid.optional(),
})
const valueHistoryParams = documentHistoryParams.extend({
  extractionId: uuid,
  valueId: z.string().min(1),
})
const durableFeedbackParams = z.strictObject({
  projectId: uuid,
  targetId: uuid.optional(),
  selectionId: uuid.optional(),
})
const durableSetFeedbackIncludedParams = z.strictObject({
  projectId: uuid,
  id: uuid,
  expectedRevision: revision,
  included: z.boolean(),
})
const comparePagesParams = z.strictObject({
  extractionIds: z.array(uuid).max(COMPARE_PAGES_LIMIT),
})
const exportFormatSchema = z.enum(['csv', 'json', 'xlsx'])
const exportChoicesSchema = z.strictObject({
  rowsRepresent: z.string().min(1).max(500),
  otherRepeatedFields: z.enum(['preserve', 'omit']),
})
const exportParams = z.union([
  z.strictObject({
    id: uuid,
    version,
    revision,
    format: exportFormatSchema,
    filename: z.string().min(1).max(255).optional(),
    choices: exportChoicesSchema.optional(),
  }),
  z.strictObject({
    id: uuid,
    snapshotVersion: revision,
    feedbackVersion: revision,
    format: exportFormatSchema,
    filename: z.string().min(1).max(255).optional(),
    choices: exportChoicesSchema.optional(),
  }),
])
const listProjectExtractionsParams = z.union([
  z.strictObject({ projectId: uuid, limit: z.int().min(1).max(200).optional() }),
  z.strictObject({ projectId: uuid, beforeBatchExtractionId: uuid }),
  z.strictObject({ projectId: uuid, batchExtractionId: uuid }),
])
const openBatchExtractionParams = z.strictObject({
  projectId: uuid,
  schemaRevisionId: uuid,
  expectedCredentialGenerations: expectedCredentialGenerationsSchema.optional(),
  strategy: z.enum(['ARTICLE', 'CATALOG']),
  sourceDocumentIds: z.array(uuid).max(500),
  expectedSourceRevisionIds: z.array(uuid).max(500).optional(),
  force: z.boolean().optional(),
  trial: z.boolean().optional(),
  method: z.unknown().optional(),
  startPage: version.nullish(),
  catalogConcurrency: z.int().min(1).max(4).optional(),
  target: pinnedTarget,
  reasoningTarget: pinnedTarget.optional(),
  extractToken: uuid.optional(),
})
const resumeBatchItemParams = z.strictObject({
  id: uuid.optional(),
  documentId: uuid.optional(),
  target: pinnedTarget.optional(),
  reasoningTarget: pinnedTarget.nullable().optional(),
  expectedSelectionId: z.string().min(1).max(128).optional(),
  expectedControlVersion: revision.optional(),
  confirmedOriginalTarget: z.boolean().optional(),
  cleanRestart: z.boolean().optional(),
  confirmedUnknown: z.boolean().optional(),
  confirmUnknownCalls: z.boolean().optional(),
}).refine(item => item.id !== undefined || item.documentId !== undefined)
const resumeBatchParams = z.strictObject({
  items: z.array(resumeBatchItemParams).min(1).max(BATCH_EXTRACTION_SELECTION_LIMIT),
})
const estimateBatchExtractionParams = z.strictObject({
  projectId: uuid,
  schemaRevisionId: uuid,
  sourceDocumentIds: z.array(uuid).max(500),
  strategy: z.enum(['ARTICLE', 'CATALOG']).optional(),
  force: z.boolean().optional(),
})
const compareBatchExtractionsParams = z.union([
  z.strictObject({
    projectId: uuid,
    baselineBatchId: uuid,
    targetBatchId: uuid,
  }),
  z.strictObject({
    projectId: uuid,
    leftBatchId: uuid,
    rightBatchId: uuid,
  }),
])
const exportBatchParams = z.strictObject({
  batchExtractionId: uuid,
  projectId: uuid.optional(),
  format: exportFormatSchema,
  filename: z.string().min(1).max(255).optional(),
  choices: exportChoicesSchema.optional(),
  members: z
    .array(
      z.strictObject({
        extractionId: uuid,
        snapshotVersion: version.optional(),
        feedbackVersion: revision.optional(),
      }),
    )
    .max(BATCH_EXTRACTION_SELECTION_LIMIT)
    .optional(),
})
const toggleProjectPinParams = z.strictObject({
  projectId: uuid,
  pinned: z.boolean().optional(),
})
const sourceDocumentRefParams = z.strictObject({
  projectId: uuid,
  sourceDocumentId: uuid,
})
const reprocessParams = sourceDocumentRefParams.extend({
  requestKey: uuid,
  expectedRepresentationId: uuid,
  layout: sourceLayoutSchema,
  ocr: z.boolean(),
  ocrModel: ocrModelSchema.nullish(),
})
const queueSourceIngestionsParams = z.strictObject({
  projectId: uuid,
  ocr: z.boolean(),
  ocrModel: ocrModelSchema.nullish(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1),
        layout: sourceLayoutSchema.nullish(),
      }),
    )
    .min(1)
    .max(MAX_QUEUED_INGESTIONS_PER_CALL),
})
const listSourceIngestionsParams = z.strictObject({
  projectId: uuid,
  workflowIds: z.array(z.string().min(1)).max(MAX_NAMED_INGESTIONS).optional(),
})
const ingestionById = z.strictObject({ projectId: uuid, id: uuid })
const ingestionByWorkflow = z.strictObject({ projectId: uuid, workflowId: uuid })
const sourceIngestionIdParams = z.union([ingestionById, ingestionByWorkflow])
const retryOptions = {
  settings: z.strictObject({ layout: z.enum(['single', 'spread']), ocr: z.boolean(), ocrModel: ocrModelSchema }).optional(),
}
const retrySourceIngestionParams = z.union([ingestionById.extend(retryOptions), ingestionByWorkflow.extend(retryOptions)])
const OPERATION_TIMEOUT_MS = 600_000
const CORRECTION_PIN_TTL_MS = 60_000
const CORRECTION_PIN_MAX_ENTRIES = 64
type Probe = (config: ModelConfig, beforeRetry?: BeforeRetry) => Promise<void>
type Render = (job: Job, page: Page, format: 'csv' | 'xlsx' | 'json', choices?: ExportChoices) => Promise<Uint8Array>

function asSavedCorrection(value: unknown): CorrectableValue['correction'] {
  if (!isRecord(value) || !isRecord(value.decision) || typeof value.decision.action !== 'string') return null
  return {
    ...(typeof value.revision === 'number' ? { revision: value.revision } : {}),
    decision: {
      action: value.decision.action,
      ...('value' in value.decision ? { value: value.decision.value } : {}),
      ...('choices' in value.decision ? { choices: value.decision.choices } : {}),
    },
  }
}

type ConversationScope = { projectId: string; documentIds: readonly string[] }

export class Workspace {
  private readonly definitions: DefinitionStore
  private readonly chat: ProjectChatStore
  private readonly schemaOperations: SchemaOperations
  private readonly durable: DurableStore
  private readonly batches: BatchStore
  private readonly suggestions: SuggestionStore
  private readonly suggestionOperations = new Map<string, string>()
  private readonly ingestions: IngestionQueue
  private readonly assistant: SchemaAssistant
  private readonly activeOps = new Map<string, { controller: AbortController; conversation?: ConversationScope }>()
  private readonly correctionPins = new Map<
    string,
    {
      target: Target
      config: ModelConfig
      schemaTarget?: Target
      schemaConfig?: ModelConfig
      codexAuthEpoch?: number
      codexAccountFingerprint?: string
      claudeAuthEpoch?: number
      claudeAccountFingerprint?: string
      expiresAt: number
    }
  >()
  private readonly editPins = new Map<
    string,
    {
      schemaTarget?: Target
      schemaConfig?: ModelConfig
      codexAuthEpoch?: number
      codexAccountFingerprint?: string
      claudeAuthEpoch?: number
      claudeAccountFingerprint?: string
      expiresAt: number
    }
  >()
  private readonly generatePins = new Map<
    string,
    {
      schemaTarget?: Target
      schemaConfig?: ModelConfig
      codexAuthEpoch?: number
      codexAccountFingerprint?: string
      claudeAuthEpoch?: number
      claudeAccountFingerprint?: string
      expiresAt: number
    }
  >()
  private readonly extractPins = new Map<
    string,
    {
      extractTarget?: Target
      extractConfig?: ModelConfig
      reasoningTarget?: Target
      reasoningConfig?: ModelConfig
      codexAuthEpoch?: number
      codexAccountFingerprint?: string
      claudeAuthEpoch?: number
      claudeAccountFingerprint?: string
      expiresAt: number
    }
  >()
  private lastCodexAuthState: string | null = null
  private lastClaudeAccountFingerprint: string | null = null
  private readonly hashedExtractionKeys = new Map<string, Route>()
  private readonly cancellable = new Set<Promise<unknown>>()
  private readonly pending = new Set<Promise<unknown>>()
  private closing = false
  private drain?: Promise<null>

  constructor(
    private readonly q: Queue,
    private readonly library: Library,
    private readonly connections: Connections,
    private readonly engine: Engine,
    private readonly reviews: Reviews,
    private readonly probe: Probe,
    private readonly render: Render,
    private readonly weights: (ocr: boolean, ocrModel?: OcrModel) => Promise<{ ready: true }>,
    private readonly shutdown?: AbortSignal,
    private readonly preparation?: Preparation,
    private readonly codexModels?: (signal: AbortSignal) => Promise<CodexCatalogResult>,
    private readonly codexAuth?: CodexAuthController,
    private readonly codexRuntime?: CodexRuntimeManager,
    send?: typeof complete,
    private readonly httpModels: typeof listHttpModels = listHttpModels,
    private readonly operationTimeoutMs = OPERATION_TIMEOUT_MS,
    private readonly projectParsedDocument?: (source: Source) => { document: unknown; markdown: string },
    private readonly claudeExecutable?: ClaudeExecutableInput,
  ) {
    this.definitions = new DefinitionStore(q)
    this.chat = new ProjectChatStore(q, (text) => this.containsSensitiveSync(text))
    this.schemaOperations = new SchemaOperations(q, async result => {
      const strings = [JSON.stringify(result)]
      collectValueStrings(result, strings)
      return this.containsSensitiveInAsync(strings)
    })
    this.durable = new DurableStore(q)
    this.suggestions = new SuggestionStore(q, this.definitions)
    this.batches = new BatchStore(q, library, this.definitions, this.durable, engine)
    this.ingestions = new IngestionQueue(q, library, texts => this.containsSensitiveInAsync(texts))
    this.ingestions.recover()
    this.assistant = new SchemaAssistant({
      documentMarkdown: (sourceRevisionId) => {
        try { return this.library.documentMarkdown(sourceRevisionId) }
        catch { throw Error('invalid_source') }
      },
      loadExtraction: (extractionId, snapshotVersion) => {
        const head = this.q.get(extractionId)
        const snapVersion = snapshotVersion ?? head.version
        const durablePage = this.durable.page(extractionId, { snapshotVersion: snapVersion }, { unbounded: true })
        let markdown: string
        try { markdown = this.library.documentMarkdown(head.inputs.sourceRevisionId).markdown }
        catch { throw Error('invalid_source') }
        return {
          extractionId: head.id,
          snapshotVersion: durablePage.snapshotVersion,
          values: durablePage.values.map<LoadedCorrectableValue>(value => ({
            id: value.id,
            path: value.path,
            node: value.node,
            processing: value.processing,
            modelValue: value.modelValue,
            evidence: value.evidence,
            editedCells: value.editedCells,
            hasCellDecisions: Boolean(value.approvedCells?.length || value.editedCells?.length),
            reviewRevision: value.reviewRevision ?? 0,
            correction: value.correction
              ? asSavedCorrection({ ...value.correction, revision: value.correction.feedbackVersion })
              : null,
            historicalCorrection: value.historicalCorrection
              ? asSavedCorrection({ ...value.historicalCorrection, revision: value.historicalCorrection.feedbackVersion })
              : null,
          })),
          markdown,
        }
      },
      loadSchemaRevision: (schemaRevisionId) => {
        try { return this.definitions.getSchemaRevision(schemaRevisionId).definition }
        catch { return null }
      },
      resolveTarget: (role) => this.connections.effective(role),
      loadConnection: (target) => this.connections.load(target),
      snapshotConnection: (target) => this.connections.snapshotConfig(target),
      getCredentialGeneration: (connectionId) => this.connections.credentialGeneration(connectionId),
      getCodexAuthEpoch: () => this.connections.getCodexAuthEpoch(),
      getClaudeAuthEpoch: () => this.connections.getClaudeAuthEpoch(),
      resolveClaudeAccountFingerprint: (signal) => this.resolveClaudeAccountFingerprint(signal),
      containsActiveSecret: (text) => this.containsSensitiveAsync(text),
      containsAnySecretIn: (texts) => this.containsSensitiveInAsync(texts),
      mintCorrectionToken: (pin) => this.mintCorrectionPin(pin),
      mintEditToken: (pin) => this.mintEditPin(pin),
      mintGenerateToken: (pin) => this.mintGeneratePin(pin),
      mintExtractToken: (pin) => this.mintExtractPin(pin),
      complete: send ? (cfg, req, sig, beforeRetry) => send(cfg, req, sig, undefined, beforeRetry) : undefined,
    })
    this.shutdown?.addEventListener('abort', () => this.abortActiveOps(), { once: true })
    // P4R7-1: When a fresh OS keychain read detects an external replacement/deletion of a known
    // remembered credential, immediately clear assistant action pins and invalidate active job pins.
    this.connections.onExternalCredentialChange(connectionId => {
      this.clearPins()
      this.engine.invalidateConnectionPins(connectionId)
    })
    q.write(() => q.db.exec(preferencesDdl))
  }

  private pruneCorrectionPins(now = Date.now()) {
    for (const [token, entry] of this.correctionPins) {
      if (entry.expiresAt <= now) this.correctionPins.delete(token)
    }
  }

  private pruneEditPins(now = Date.now()) {
    for (const [token, entry] of this.editPins) {
      if (entry.expiresAt <= now) this.editPins.delete(token)
    }
  }

  private pruneGeneratePins(now = Date.now()) {
    for (const [token, entry] of this.generatePins) {
      if (entry.expiresAt <= now) this.generatePins.delete(token)
    }
  }

  private pruneExtractPins(now = Date.now()) {
    for (const [token, entry] of this.extractPins) {
      if (entry.expiresAt <= now) this.extractPins.delete(token)
    }
  }

  private captureCredentialGenerations(
    targets: ReadonlyArray<Target | undefined>,
    clientExpected?: Readonly<Record<string, number>>,
  ): Record<string, number> {
    if (clientExpected) {
      this.assertCredentialGenerations(clientExpected)
    }
    const out: Record<string, number> = clientExpected ? { ...clientExpected } : {}
    for (const t of targets) {
      if (t) {
        const liveGen = this.connections.credentialGeneration(t.id)
        if (out[t.id] !== undefined && out[t.id] !== liveGen) {
          throw Error('connection_changed')
        }
        out[t.id] = liveGen
      }
    }
    return out
  }

  private assertCredentialGenerations(expected: Readonly<Record<string, number>>): void {
    for (const [id, gen] of Object.entries(expected)) {
      if (this.connections.credentialGeneration(id) !== gen) {
        throw Error('connection_changed')
      }
    }
  }

  private clearPins() {
    this.correctionPins.clear()
    this.editPins.clear()
    this.generatePins.clear()
    this.extractPins.clear()
  }

  private onCodexAuthMutated() {
    this.connections.bumpCodexAuthEpoch()
    this.clearPins()
  }

  private onClaudeAuthMutated() {
    this.connections.bumpClaudeAuthEpoch()
    this.clearPins()
  }

  private observeClaudeAuthStatus(status: ClaudeAuthStatus): void {
    const fp = status.state === 'authenticated' ? (status.accountFingerprint ?? null) : null
    if (this.lastClaudeAccountFingerprint !== null && this.lastClaudeAccountFingerprint !== fp) {
      this.onClaudeAuthMutated()
    }
    this.lastClaudeAccountFingerprint = fp
  }

  private async resolveClaudeAccountFingerprint(signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(15_000)
    const signals = [timeout, ...(signal ? [signal] : []), ...(this.shutdown ? [this.shutdown] : [])]
    const combined = AbortSignal.any(signals)
    const status = await checkClaudeAuthStatus(combined, this.claudeExecutable)
    this.observeClaudeAuthStatus(status)
    if (status.state === 'not_installed') throw Error('claude_not_installed')
    if (status.state === 'unauthenticated') throw Error('credential_rejected')
    if (status.state !== 'authenticated' || !status.accountFingerprint) throw Error('provider_unavailable')
    return status.accountFingerprint
  }

  private async tryResolveClaudeAccountFingerprint(
    signal?: AbortSignal,
  ): Promise<{ fingerprint?: string; failed: boolean; error?: string }> {
    try {
      const fingerprint = await this.resolveClaudeAccountFingerprint(signal)
      return { fingerprint, failed: false }
    } catch (error) {
      if (signal?.aborted) throw error
      const msg = error instanceof Error ? error.message : 'provider_unavailable'
      return { failed: true, error: msg }
    }
  }

  private mintCorrectionPin(pin: CorrectionPin): string {
    const now = Date.now()
    this.pruneCorrectionPins(now)
    while (this.correctionPins.size >= CORRECTION_PIN_MAX_ENTRIES) {
      const oldest = this.correctionPins.keys().next().value
      if (oldest === undefined) break
      this.correctionPins.delete(oldest)
    }
    const token = randomUUID()
    this.correctionPins.set(token, {
      target: { ...pin.target },
      config: { ...pin.config },
      ...(pin.schemaTarget !== undefined ? { schemaTarget: { ...pin.schemaTarget } } : {}),
      ...(pin.schemaConfig !== undefined ? { schemaConfig: { ...pin.schemaConfig } } : {}),
      ...(pin.codexAuthEpoch !== undefined ? { codexAuthEpoch: pin.codexAuthEpoch } : {}),
      ...(pin.codexAccountFingerprint !== undefined ? { codexAccountFingerprint: pin.codexAccountFingerprint } : {}),
      ...(pin.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: pin.claudeAuthEpoch } : {}),
      ...(pin.claudeAccountFingerprint !== undefined ? { claudeAccountFingerprint: pin.claudeAccountFingerprint } : {}),
      expiresAt: now + CORRECTION_PIN_TTL_MS,
    })
    return token
  }

  private consumeCorrectionPin(token: string) {
    const now = Date.now()
    const pin = this.correctionPins.get(token)
    this.correctionPins.delete(token)
    this.pruneCorrectionPins(now)
    if (!pin || pin.expiresAt <= now) throw Error('connection_changed')
    return pin
  }

  private mintEditPin(pin: EditPin): string {
    const now = Date.now()
    this.pruneEditPins(now)
    while (this.editPins.size >= CORRECTION_PIN_MAX_ENTRIES) {
      const oldest = this.editPins.keys().next().value
      if (oldest === undefined) break
      this.editPins.delete(oldest)
    }
    const token = randomUUID()
    this.editPins.set(token, {
      ...(pin.schemaTarget !== undefined ? { schemaTarget: { ...pin.schemaTarget } } : {}),
      ...(pin.schemaConfig !== undefined ? { schemaConfig: { ...pin.schemaConfig } } : {}),
      ...(pin.codexAuthEpoch !== undefined ? { codexAuthEpoch: pin.codexAuthEpoch } : {}),
      ...(pin.codexAccountFingerprint !== undefined ? { codexAccountFingerprint: pin.codexAccountFingerprint } : {}),
      ...(pin.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: pin.claudeAuthEpoch } : {}),
      ...(pin.claudeAccountFingerprint !== undefined ? { claudeAccountFingerprint: pin.claudeAccountFingerprint } : {}),
      expiresAt: now + CORRECTION_PIN_TTL_MS,
    })
    return token
  }

  private consumeEditPin(token: string) {
    const now = Date.now()
    const pin = this.editPins.get(token)
    this.editPins.delete(token)
    this.pruneEditPins(now)
    if (!pin || pin.expiresAt <= now) throw Error('connection_changed')
    return pin
  }

  private mintGeneratePin(pin: GeneratePin): string {
    const now = Date.now()
    this.pruneGeneratePins(now)
    while (this.generatePins.size >= CORRECTION_PIN_MAX_ENTRIES) {
      const oldest = this.generatePins.keys().next().value
      if (oldest === undefined) break
      this.generatePins.delete(oldest)
    }
    const token = randomUUID()
    this.generatePins.set(token, {
      ...(pin.schemaTarget !== undefined ? { schemaTarget: { ...pin.schemaTarget } } : {}),
      ...(pin.schemaConfig !== undefined ? { schemaConfig: { ...pin.schemaConfig } } : {}),
      ...(pin.codexAuthEpoch !== undefined ? { codexAuthEpoch: pin.codexAuthEpoch } : {}),
      ...(pin.codexAccountFingerprint !== undefined ? { codexAccountFingerprint: pin.codexAccountFingerprint } : {}),
      ...(pin.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: pin.claudeAuthEpoch } : {}),
      ...(pin.claudeAccountFingerprint !== undefined ? { claudeAccountFingerprint: pin.claudeAccountFingerprint } : {}),
      expiresAt: now + CORRECTION_PIN_TTL_MS,
    })
    return token
  }

  private consumeGeneratePin(token: string) {
    const now = Date.now()
    const pin = this.generatePins.get(token)
    this.generatePins.delete(token)
    this.pruneGeneratePins(now)
    if (!pin || pin.expiresAt <= now) throw Error('connection_changed')
    return pin
  }

  private mintExtractPin(pin: ExtractPin): string {
    const now = Date.now()
    this.pruneExtractPins(now)
    while (this.extractPins.size >= CORRECTION_PIN_MAX_ENTRIES) {
      const oldest = this.extractPins.keys().next().value
      if (oldest === undefined) break
      this.extractPins.delete(oldest)
    }
    const token = randomUUID()
    this.extractPins.set(token, {
      ...(pin.extractTarget !== undefined ? { extractTarget: { ...pin.extractTarget } } : {}),
      ...(pin.extractConfig !== undefined ? { extractConfig: { ...pin.extractConfig } } : {}),
      ...(pin.reasoningTarget !== undefined ? { reasoningTarget: { ...pin.reasoningTarget } } : {}),
      ...(pin.reasoningConfig !== undefined ? { reasoningConfig: { ...pin.reasoningConfig } } : {}),
      ...(pin.codexAuthEpoch !== undefined ? { codexAuthEpoch: pin.codexAuthEpoch } : {}),
      ...(pin.codexAccountFingerprint !== undefined ? { codexAccountFingerprint: pin.codexAccountFingerprint } : {}),
      ...(pin.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: pin.claudeAuthEpoch } : {}),
      ...(pin.claudeAccountFingerprint !== undefined ? { claudeAccountFingerprint: pin.claudeAccountFingerprint } : {}),
      expiresAt: now + CORRECTION_PIN_TTL_MS,
    })
    return token
  }

  private consumeExtractPin(token: string) {
    const now = Date.now()
    const pin = this.extractPins.get(token)
    this.extractPins.delete(token)
    this.pruneExtractPins(now)
    if (!pin || pin.expiresAt <= now) throw Error('connection_changed')
    return pin
  }

  private validateExtractPinSync(
    pin: ReturnType<Workspace['consumeExtractPin']>,
    target: Target,
    distinctReasoning: Target | undefined,
  ): void {
    const effectiveReasoning = distinctReasoning ?? target
    if (
      !isDeepStrictEqual(this.connections.effectiveRouteTarget('fields'), pin.extractTarget) ||
      !isDeepStrictEqual(target, pin.extractTarget)
    ) {
      throw Error('connection_changed')
    }
    if (
      pin.reasoningTarget !== undefined &&
      (!isDeepStrictEqual(this.connections.effectiveRouteTarget('reasoning'), pin.reasoningTarget) ||
        !isDeepStrictEqual(effectiveReasoning, pin.reasoningTarget))
    ) {
      throw Error('connection_changed')
    }
    if (pin.reasoningTarget === undefined && distinctReasoning !== undefined) {
      throw Error('connection_changed')
    }
    const needsCodex = target.provider === 'codex-cli' || distinctReasoning?.provider === 'codex-cli'
    const needsClaude = target.provider === 'claude-code' || distinctReasoning?.provider === 'claude-code'
    if (
      needsCodex &&
      pin.codexAuthEpoch !== undefined &&
      pin.codexAuthEpoch !== this.connections.getCodexAuthEpoch()
    ) {
      throw Error('connection_changed')
    }
    if (needsClaude) {
      if (
        !pin.claudeAccountFingerprint ||
        pin.claudeAuthEpoch === undefined ||
        pin.claudeAuthEpoch !== this.connections.getClaudeAuthEpoch()
      ) {
        throw Error('connection_changed')
      }
    }
  }

  private validateExtractPinAfterLoad(
    pin: ReturnType<Workspace['consumeExtractPin']>,
    target: Target,
    distinctReasoning: Target | undefined,
    initialConfig: ModelConfig | undefined,
    reasoningConfig: ModelConfig | undefined,
    claudeFp: string | undefined,
  ): void {
    const effectiveReasoning = distinctReasoning ?? target
    if (!isDeepStrictEqual(this.connections.effectiveRouteTarget('fields'), pin.extractTarget)) {
      throw Error('connection_changed')
    }
    if (
      pin.reasoningTarget !== undefined &&
      !isDeepStrictEqual(this.connections.effectiveRouteTarget('reasoning'), pin.reasoningTarget)
    ) {
      throw Error('connection_changed')
    }
    if (pin.extractConfig) {
      const liveFieldsConfig = initialConfig ?? this.connections.snapshotConfig(target)
      if (!liveFieldsConfig || !sameModelConfig(liveFieldsConfig, pin.extractConfig)) {
        throw Error('connection_changed')
      }
    }
    if (pin.reasoningConfig) {
      const liveReasoningConfig =
        (distinctReasoning ? reasoningConfig : initialConfig) ?? this.connections.snapshotConfig(effectiveReasoning)
      if (!liveReasoningConfig || !sameModelConfig(liveReasoningConfig, pin.reasoningConfig)) {
        throw Error('connection_changed')
      }
    }
    const needsCodex = target.provider === 'codex-cli' || distinctReasoning?.provider === 'codex-cli'
    const needsClaude = target.provider === 'claude-code' || distinctReasoning?.provider === 'claude-code'
    if (
      needsCodex &&
      pin.codexAuthEpoch !== undefined &&
      pin.codexAuthEpoch !== this.connections.getCodexAuthEpoch()
    ) {
      throw Error('connection_changed')
    }
    if (needsClaude) {
      if (
        !pin.claudeAccountFingerprint ||
        !claudeFp ||
        pin.claudeAccountFingerprint !== claudeFp ||
        pin.claudeAuthEpoch === undefined ||
        pin.claudeAuthEpoch !== this.connections.getClaudeAuthEpoch()
      ) {
        throw Error('connection_changed')
      }
    }
  }

  private abortActiveOps() {
    this.clearPins()
    for (const { controller } of this.activeOps.values()) controller.abort()
  }

  private abortConversation(projectId: string, documentId?: string) {
    for (const { controller, conversation } of this.activeOps.values()) {
      if (conversation?.projectId === projectId && (!documentId || conversation.documentIds.includes(documentId))) controller.abort()
    }
  }

  private runConversation<T>(
    { projectId, operationId }: { projectId: string; operationId: string },
    documentIds: readonly string[], fn: (signal: AbortSignal) => Promise<T>,
  ) {
    for (const id of documentIds) this.q.assertDocumentAvailable(id)
    return this.runOperation(operationId, fn, { conversation: { projectId, documentIds } })
  }

  private async runOperation<T>(
    operationId: string, fn: (signal: AbortSignal) => Promise<T>,
    { timeoutMs = this.operationTimeoutMs, conversation }: { timeoutMs?: number; conversation?: ConversationScope } = {},
  ): Promise<T> {
    if (this.activeOps.has(operationId)) throw Error('invalid_request')
    const controller = new AbortController()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signals = [controller.signal, timeout, ...(this.shutdown ? [this.shutdown] : [])]
    const signal = AbortSignal.any(signals)
    this.activeOps.set(operationId, { controller, conversation })
    try {
      const result = await fn(signal)
      // A provider can ignore Stop. Never return an answer after its document was removed.
      if (conversation && controller.signal.aborted) throw Error('cancelled')
      return result
    } catch (error) {
      if (timeout.aborted && !controller.signal.aborted && !this.shutdown?.aborted) {
        if (error instanceof Error && (error.message === 'cancelled' || error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw Error('provider_unavailable')
        }
      }
      throw error
    } finally {
      this.activeOps.delete(operationId)
    }
  }

  private stopSuggestion(projectId: string, id: string) {
    const s = this.suggestions.get(projectId, id)
    if (s.executionStatus !== 'RUNNING') return s
    this.suggestions.fail(s, 'cancelled')
    const operationId = this.suggestionOperations.get(id)
    if (operationId) this.activeOps.get(operationId)?.controller.abort()
    return this.suggestions.get(projectId, id)
  }

  private startSuggestion(p: z.output<typeof createSuggestionParams> | z.output<typeof retrySuggestionParams>) {
    const { projectId, expectedTarget: target, expectedCredentialGenerations: generations } = p
    const { connections } = this
    this.assertProject(projectId)
    if (!isDeepStrictEqual(target, connections.effective('schema')) || !Object.hasOwn(generations, target.id)) {
      throw Error('connection_changed')
    }
    const expectedCredentialGenerations = this.captureCredentialGenerations([target], generations)
    const expectedCodexAuthEpoch = connections.getCodexAuthEpoch()
    const expectedClaudeAuthEpoch = connections.getClaudeAuthEpoch()
    const expectedSchemaConfig = target.credential === 'session' ? connections.snapshotConfig(target) : undefined
    const { suggestion, start } = 'expectedAttempt' in p
      ? this.suggestions.retry(projectId, p.batchSchemaSuggestionId, p.expectedAttempt, p.expectedSourceRevisionIds)
      : this.suggestions.create(projectId, p.sourceRevisionIds)
    if (!start) return suggestion
    const id = suggestion.batchSchemaSuggestionId
    const operationId = randomUUID()
    this.suggestionOperations.set(id, operationId)
    // A batch processes documents sequentially. Budget an interactive operation
    // per source plus the common-field reduction, keeping each transport timeout.
    const count = suggestion.sources.length
    const timeoutMs = Math.min(2_147_483_647, this.operationTimeoutMs * (count === 1 ? 1 : count + 1))
    const task = this.runOperation(operationId, async signal => {
      const expectedClaudeAccountFingerprint = target.provider === 'claude-code'
        ? await this.resolveClaudeAccountFingerprint(signal) : undefined
      const verify = () => {
        if (signal.aborted) throw Error('cancelled')
        this.assertCredentialGenerations(expectedCredentialGenerations)
        if (!isDeepStrictEqual(target, connections.effective('schema')) ||
          (target.provider === 'codex-cli' && connections.getCodexAuthEpoch() !== expectedCodexAuthEpoch) ||
          (target.provider === 'claude-code' && connections.getClaudeAuthEpoch() !== expectedClaudeAuthEpoch)) {
          throw Error('connection_changed')
        }
      }
      verify()
      const { definition } = await this.assistant.generateSchema({
        projectId, operationId,
        sourceRevisionIds: suggestion.sources.map(s => s.sourceRepresentationRevisionId),
        batch: { merging: () => {
          verify()
          this.suggestions.merging(suggestion)
        } },
        expectedTargets: { schema: target }, expectedCredentialGenerations,
        expectedCodexAuthEpoch, expectedClaudeAuthEpoch,
        ...(expectedSchemaConfig ? { expectedSchemaConfig } : {}),
        ...(expectedClaudeAccountFingerprint ? { expectedClaudeAccountFingerprint } : {}),
      }, signal)
      if (await this.containsSecretInSchemaPayload({ definition })) throw Error('secret_in_message')
      verify()
      this.suggestions.complete(suggestion, {
        recordDescription: definition.recordDescription, schemaNodes: definition.schemaNodes,
      })
    }, { timeoutMs }).catch(error => {
      this.suggestions.fail(suggestion, this.closing ? 'interrupted' : error)
    }).finally(() => {
      if (this.suggestionOperations.get(id) === operationId) this.suggestionOperations.delete(id)
      this.pending.delete(task)
      this.cancellable.delete(task)
    })
    // A background attempt still participates in drain and prevents a concurrent restore.
    this.pending.add(task)
    this.cancellable.add(task)
    void task.catch(() => { /* An unwritable RUNNING row is recovered on the next open. */ })
    return suggestion
  }

  private async applySuggestion(projectId: string, id: string) {
    const s = this.suggestions.get(projectId, id)
    if (s.sourceKind !== 'DOCUMENTS') throw Error('invalid_selection')
    const name = this.suggestions.templateName(s)
    if (await this.containsSecretInSchemaPayload({ name, definition: s.proposal })) throw Error('secret_in_message')
    return this.suggestions.apply(projectId, id, { name, attempt: s.attempt })
  }

  private containsSensitiveSync(text: string): boolean {
    if (!text) return false
    return (
      containsAuthUrl(text) ||
      Boolean(this.codexAuth?.containsAuthUrl?.(text)) ||
      this.connections.containsActiveSecret(text)
    )
  }

  private async containsSensitiveAsync(text: string): Promise<boolean> {
    if (!text) return false
    if (containsAuthUrl(text) || this.codexAuth?.containsAuthUrl?.(text)) return true
    return this.connections.containsAnySecret(text)
  }

  private async containsSensitiveInAsync(texts: readonly string[]): Promise<boolean> {
    const nonEmpty = texts.filter(Boolean)
    if (!nonEmpty.length) return false
    if (nonEmpty.some(text => this.containsSensitiveSync(text))) return true
    return this.connections.containsAnySecretIn(nonEmpty)
  }

  private collectDecisionValueStrings(decision: unknown, out: string[]): void {
    if (!isRecord(decision)) {
      collectValueStrings(decision, out)
      return
    }
    if ('value' in decision) collectValueStrings(decision.value, out)
    if (Array.isArray(decision.evidence)) collectValueStrings(decision.evidence, out)
    if (Array.isArray(decision.choices)) {
      for (const choice of decision.choices) {
        if (isRecord(choice) && 'value' in choice) collectValueStrings(choice.value, out)
        else collectValueStrings(choice, out)
      }
    }
  }

  private async containsSecretInSchemaPayload(parts: {
    name?: string
    summary?: string
    sourceCoverage?: unknown
    definition?: unknown
  }): Promise<boolean> {
    const strings: string[] = []
    if (parts.name) strings.push(parts.name)
    if (parts.summary) strings.push(parts.summary)
    if (parts.sourceCoverage !== undefined && parts.sourceCoverage !== null) {
      collectValueStrings(parts.sourceCoverage, strings)
    }
    if (parts.definition !== undefined) collectSchemaDefinitionStrings(parts.definition, strings)
    return this.containsSensitiveInAsync(strings)
  }

  private async containsSecretInChatEntries(entries: readonly unknown[]): Promise<boolean> {
    const strings: string[] = []
    for (const entry of entries) collectProjectChatEntryStrings(entry, strings)
    return this.containsSensitiveInAsync(strings)
  }

  private async containsSecretInDecision(decision: unknown): Promise<boolean> {
    const strings: string[] = []
    this.collectDecisionValueStrings(decision, strings)
    return this.containsSensitiveInAsync(strings)
  }

  private async containsSecretInAssistantPayload(parts: {
    text?: string | null
    instructions?: string | readonly string[] | null
    history?: readonly { text: string }[] | null
    offer?: string | null
    definition?: unknown
  }): Promise<boolean> {
    const strings: string[] = []
    if (parts.text) strings.push(parts.text)
    if (typeof parts.instructions === 'string' && parts.instructions) {
      strings.push(parts.instructions)
    } else if (Array.isArray(parts.instructions)) {
      for (const s of parts.instructions) if (s) strings.push(s)
    }
    if (parts.history) {
      for (const entry of parts.history) if (entry.text) strings.push(entry.text)
    }
    if (parts.offer) strings.push(parts.offer)
    if (parts.definition !== undefined && parts.definition !== null) {
      collectSchemaDefinitionStrings(parts.definition, strings)
    }
    return this.containsSensitiveInAsync(strings)
  }

  private assertProject(projectId: string) {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) {
      throw Error('unknown_project')
    }
  }

  private assertProjectSource(projectId: string, sourceRevisionId: string) {
    const owned = this.q.db.prepare(
      'SELECT d.id FROM source_revision s JOIN document d ON d.id=s.documentId WHERE s.id=? AND d.projectId=?'
    ).get(sourceRevisionId, projectId)
    if (!owned) throw Error('invalid_source')
    return String(owned.id)
  }

  private readPreferences(inventory: ComponentInventory[]): WorkspacePreferences {
    const rows = this.q.db.prepare("SELECT key, value FROM preference WHERE key IN ('setupWizard', 'ocrModel')").all()
    let setupWizard = { completed: false, skipped: false }
    let ocrModel: OcrModel | undefined
    let ocrModelChosen = false
    for (const row of rows) {
      if (row.key === 'setupWizard') {
        try {
          const parsed = z.strictObject({ completed: z.boolean(), skipped: z.boolean() }).safeParse(JSON.parse(String(row.value)))
          if (parsed.success) setupWizard = parsed.data
        } catch { /* ignore malformed */ }
      } else if (row.key === 'ocrModel') {
        try {
          const parsed = ocrModelSchema.safeParse(JSON.parse(String(row.value)))
          if (parsed.success) {
            ocrModel = parsed.data
            ocrModelChosen = true
          }
        } catch { /* ignore malformed */ }
      }
    }
    ocrModel ??= defaultOcrModel(inventory)
    const hasAnyDocument = !!this.q.db.prepare('SELECT 1 FROM document LIMIT 1').get()
    const wizardNeeded = !setupWizard.completed && !setupWizard.skipped && !hasAnyDocument
    return { setupWizard, ocrModel, ocrModelChosen, wizardNeeded }
  }

  private savePreferences(patch: z.infer<typeof setPreferencesSchema>): WorkspacePreferences {
    const inventory = this.preparation?.inventory() ?? []
    const current = this.readPreferences(inventory)
    const nextWizard = patch.setupWizard ? { ...current.setupWizard, ...patch.setupWizard } : undefined
    const nextOcr = patch.ocrModel ?? undefined
    this.q.write(() => {
      const upsert = this.q.db.prepare(
        'INSERT INTO preference(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      if (nextWizard) upsert.run('setupWizard', JSON.stringify(nextWizard))
      if (nextOcr) {
        upsert.run('ocrModel', JSON.stringify(nextOcr))
        // P4R5-7: Advance shared configRevision atomically whenever OCR preference changes so a
        // stale Configure models editor cannot silently overwrite the newer OCR selection.
        this.connections.bumpConfigRevisionInTx()
      }
    })
    return this.readPreferences(inventory)
  }

  private active() {
    return this.pending.size > 0 ||
      this.activeOps.size > 0 ||
      this.ingestions.isBusy() ||
      this.preparation?.read()?.state === 'downloading' ||
      this.codexRuntime?.isBusy() === true ||
      !!this.q.db.prepare("SELECT 1 FROM job WHERE state IN ('running','queued') LIMIT 1").get()
  }

  private encodeExtractionModelKey(connectionId: string, modelId: string): string {
    const direct = `${connectionId}:${modelId}`
    if (direct.length <= 128) return direct
    const digest = createHash('sha256').update(modelId).digest('hex').slice(0, 24)
    const hashed = `${connectionId}#${digest}`
    this.hashedExtractionKeys.set(hashed, { connectionId, modelId })
    return hashed
  }

  private decodeExtractionModelKey(rawKey: string | undefined): Route | null {
    if (!rawKey) return null
    const cached = this.hashedExtractionKeys.get(rawKey)
    if (cached) return cached
    return decodeExtractionRouteKey(rawKey, true)
  }

  private readExtractionSettings(): ExtractionSettings {
    const row = this.q.db.prepare("SELECT value FROM preference WHERE key='extractionSettings'").get()
    if (!row) return {}
    try {
      const parsed = extractionSettingsSchema.safeParse(JSON.parse(String(row.value)))
      if (parsed.success && extractionSettingsIssues(parsed.data).length === 0) {
        return canonicalExtractionSettings(parsed.data)
      }
    } catch { /* ignore malformed */ }
    return {}
  }

  /**
   * P4R3-14 + P4R4-11: Validates saved/submitted Catalog budgets against the EXACT final planned
   * `fields`/`reasoning` route limits. Shared across BOTH `providerConfigApply` AND Setup's `assign`.
   */
  private validateExtractionSettingsForRoutes(
    settings: ExtractionSettings,
    plannedRoutes: Readonly<Partial<Record<RouteRole, RouteRecord>>>,
  ): void {
    if (!settings.catalog?.unified) return
    const fLim = plannedRoutes.fields
      ? { contextTokens: plannedRoutes.fields.contextTokens, maxTokens: plannedRoutes.fields.maxTokens }
      : undefined
    const rLim = plannedRoutes.reasoning
      ? { contextTokens: plannedRoutes.reasoning.contextTokens, maxTokens: plannedRoutes.reasoning.maxTokens }
      : undefined
    const bounds =
      fLim && rLim
        ? {
            contextTokens: Math.min(fLim.contextTokens, rLim.contextTokens),
            maxTokens: Math.min(fLim.maxTokens, rLim.maxTokens),
          }
        : (fLim ?? rLim)
    const catActive = activeSettings(settings, 'CATALOG')
    if (!supportedOptions('CATALOG', { strategy: 'catalog', ...catActive }, bounds)) {
      throw Error('selection_invalid')
    }
  }

  private buildIngestionListing(inventory: ComponentInventory[]): IngestionModelListing {
    const suryaInstalled = inventory.some(item => item.kind === 'surya' && item.installed)
    const graniteInstalled = inventory.some(item => item.kind === 'ocr' && item.installed)
    const layoutInstalled = inventory.some(item => item.kind === 'layout' && item.installed)
    return ingestionModelListingSchema.parse({
      defaults: { ocr: defaultOcrModel(inventory), layout: 'heron_101' },
      models: {
        ocr: [
          { key: 'surya', label: 'Surya 2', serving: suryaInstalled },
          { key: 'granite_docling_v2_2b', label: 'Granite Docling v2 2B', serving: graniteInstalled },
        ],
        layout: [
          { key: 'heron_101', label: 'Heron-101', serving: layoutInstalled },
        ],
      },
    })
  }

  private buildStudioModelConfig(inventory: ComponentInventory[]): {
    config: StudioModelConfig
    extractionListing: ExtractionModelListing | null
    ingestionListing: IngestionModelListing
    keyStates: Record<string, { hasKey: boolean; credential: 'none' | 'session' | 'remembered'; provider: ProviderKind; baseUrl: string | null }>
    ocrModel: OcrModel | null
    extractionRoutes: { fields: Route | null; reasoning: Route | null }
  } {
    const connRecords = this.connections.listConnections().filter(c => c.state === 'active')
    const rawKeyStates = this.connections.keyStates(connRecords)
    const keyStates: Record<string, { hasKey: boolean; credential: 'none' | 'session' | 'remembered'; provider: ProviderKind; baseUrl: string | null }> = {}
    const studioConnections: ModelConnection[] = connRecords.map(c => {
      const baseUrl = isCliProvider(c.provider) ? null : c.baseUrl
      const ks = rawKeyStates[c.id] ?? { hasKey: false, credential: 'none' as const }
      keyStates[c.id] = {
        hasKey: ks.hasKey,
        credential: ks.credential,
        provider: c.provider,
        baseUrl,
      }
      return {
        id: c.id,
        name: c.name,
        provider: c.provider,
        baseUrl,
        hasKey: c.credential !== 'none',
      }
    })
    const routes = this.connections.listRoutes()
    const toRoute = (r: { connectionId: string; modelId: string } | null): Route | null =>
      r ? { connectionId: r.connectionId, modelId: r.modelId } : null

    const fieldsRoute = toRoute(routes.fields)
    const reasoningRoute = toRoute(routes.reasoning)
    const fieldsKey = fieldsRoute ? this.encodeExtractionModelKey(fieldsRoute.connectionId, fieldsRoute.modelId) : undefined
    const reasoningKey = reasoningRoute ? this.encodeExtractionModelKey(reasoningRoute.connectionId, reasoningRoute.modelId) : undefined

    const byConnId = new Map(connRecords.map(c => [c.id, c]))
    const optionMap = new Map<string, { key: string; repo: string; roles: ('fields' | 'reasoning')[]; reachable: boolean; serving: boolean }>()
    const addOption = (connectionId: string, modelId: string | null | undefined) => {
      if (!modelId) return
      const conn = byConnId.get(connectionId)
      if (!conn) return
      const k = this.encodeExtractionModelKey(conn.id, modelId)
      if (optionMap.has(k)) return
      optionMap.set(k, {
        key: k,
        repo: `${conn.name} · ${modelId}`,
        roles: supportsReasoning(conn.provider, modelId) ? ['fields', 'reasoning'] : ['fields'],
        reachable: true,
        serving: true,
      })
    }
    for (const r of [routes.fields, routes.reasoning, routes.interaction, routes.schemaSuggestion]) {
      if (r) addOption(r.connectionId, r.modelId)
    }
    for (const c of connRecords) {
      if (c.legacyModel) addOption(c.id, c.legacyModel)
    }

    const modelsList = [...optionMap.values()]
    const extractionListing: ExtractionModelListing | null =
      modelsList.length > 0
        ? extractionModelListingSchema.parse({
            defaults: {
              fields: fieldsKey ?? modelsList[0]!.key,
              reasoning: reasoningKey ?? fieldsKey ?? modelsList[0]!.key,
            },
            models: modelsList,
          })
        : null

    const prefs = this.readPreferences(inventory)
    const extractionSettings = this.readExtractionSettings()
    const ingestionListing = this.buildIngestionListing(inventory)

    const config = modelConfigSchema.parse({
      connections: studioConnections,
      routes: {
        interaction: toRoute(routes.interaction),
        schemaSuggestion: toRoute(routes.schemaSuggestion),
      },
      extractionModels: {
        ...(fieldsKey ? { fields: fieldsKey } : {}),
        ...(reasoningKey ? { reasoning: reasoningKey } : {}),
      },
      ingestionModels: {
        // Save only a deliberate choice. Changing other settings must leave
        // automatic OCR free to follow later changes in installed engines.
        ...(prefs.ocrModelChosen ? { ocr: prefs.ocrModel } : {}),
        layout: 'heron_101',
      },
      extractionSettings,
    })

    return {
      config,
      extractionListing,
      ingestionListing,
      keyStates,
      ocrModel: prefs.ocrModelChosen ? prefs.ocrModel : null,
      extractionRoutes: { fields: fieldsRoute, reasoning: reasoningRoute },
    }
  }

  private hasActiveCodexJob(): boolean {
    const rows = this.q.db.prepare(`
      SELECT json_extract(s.inputs, '$.target.provider') AS provider,
             json_extract(s.inputs, '$.reasoningTarget.provider') AS reasoningProvider
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      WHERE j.state IN ('running', 'queued')
    `).all()
    return rows.some(
      row =>
        row.provider === 'codex-cli' ||
        row.provider === 'codex' ||
        row.reasoningProvider === 'codex-cli' ||
        row.reasoningProvider === 'codex',
    )
  }

  private state(projectId?: string) {
    const { library, connections, q } = this
    const reprocessing = new Set(projectId ? q.db.prepare(
      "SELECT sourceDocumentId FROM source_ingestion WHERE projectId=? AND status IN ('queued','parsing') AND sourceDocumentId IS NOT NULL"
    ).all(projectId).map(row => String(row.sourceDocumentId)) : [])
    const hasReviews = !!q.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finalization'").get()
    const { reviewedJobs, completedJobs, ...contents } = directory(q.db, projectId)
    const templateId = contents.projects.find(project => project.id === projectId)?.summary.defaultExtractionSchemaId
    const latestReviews = projectId && hasReviews && templateId
      ? this.durable.latestReviewedByDocument(projectId, templateId)
      : null
    // A changed selection is used by Resume. Only a published checkpoint can
    // change the template of the displayed result. Keep the boundaries for
    // direct links to older cuts without transferring the checkpoint bodies.
    const changes = new Map<string, NonNullable<JobSummary['templateChanges']>>()
    if (projectId) {
      for (const row of q.db.prepare(`
        SELECT cuts.job, cuts.version, sr.extractionSchemaId FROM (
          SELECT c.job, c.version, c.selection,
            lag(c.selection) OVER (PARTITION BY c.job ORDER BY c.version) AS previous
          FROM job j
          -- Start from this project's changed jobs. Resolve the large input JSON only at selection boundaries.
          CROSS JOIN checkpoint c ON c.job=j.id
          WHERE j.project=? AND j.version>1
            AND EXISTS (SELECT 1 FROM selection alt WHERE alt.job=j.id AND alt.ordinal>1)
        ) cuts
        JOIN selection produced ON produced.job=cuts.job AND produced.id=cuts.selection
        JOIN schema_revision sr ON sr.id=produced.inputs->>'schemaRevisionId'
        WHERE cuts.previous IS NOT cuts.selection ORDER BY cuts.job, cuts.version`).iterate(projectId)) {
        const job = String(row.job)
        const list = changes.get(job) ?? []
        if (list.at(-1)?.extractionSchemaId === row.extractionSchemaId) continue
        list.push({ from: Number(row.version), extractionSchemaId: String(row.extractionSchemaId) })
        changes.set(job, list)
      }
    }
    const jobs = projectId ? q.db.prepare(`
      SELECT j.id,r.documentId,sr.extractionSchemaId,sr.id AS resultSchemaRevisionId,
        admitted.id AS batchRevision,admitted.extractionSchemaId AS batchTemplateId,
        sr.revisionNumber AS schemaRevisionNumber,
        CASE WHEN json_extract(sr.definition,'$.recordScope') IN ('document','records')
          THEN json_extract(sr.definition,'$.recordScope') ELSE NULL END AS schemaRecordScope,
        CASE WHEN typeof(json_extract(sr.definition,'$.recordDescription'))='text'
          THEN substr(json_extract(sr.definition,'$.recordDescription'),1,1000) ELSE NULL END AS schemaRecordDescription,
        es.name AS schemaName,
        j.state,j.version,j.epoch,j.controlVersion,j.intent,j.error,
        (SELECT count(*) FROM call c WHERE c.job=j.id AND c.answered=0) AS unknown,
        json_remove(s.inputs,'$.schema','$.options') AS inputs
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      LEFT JOIN source_revision r ON r.id=j.source
      LEFT JOIN checkpoint published ON published.job=j.id AND published.version=j.version
      LEFT JOIN selection produced ON produced.job=published.job AND produced.id=published.selection
      LEFT JOIN schema_revision sr ON sr.id=json_extract(coalesce(produced.inputs, s.inputs),'$.schemaRevisionId')
      LEFT JOIN extraction_schema es ON es.id=sr.extractionSchemaId
      LEFT JOIN selection original ON original.job=j.id AND original.ordinal=1
      LEFT JOIN schema_revision admitted ON admitted.id=original.inputs->>'schemaRevisionId'
      WHERE j.project=? ORDER BY j.rowid DESC`).all(projectId)
      .map(row => {
        const rawInputs = JSON.parse(String(row.inputs)) as Record<string, unknown>
        const normalizedTarget = normalizeLegacyTarget(rawInputs.target)
        const normalizedReasoning = normalizeLegacyTarget(rawInputs.reasoningTarget)
        const normalizedInputs = {
          ...rawInputs,
          ...(normalizedTarget ? { target: normalizedTarget } : {}),
          ...(normalizedReasoning ? { reasoningTarget: normalizedReasoning } : {}),
        }
        const reviewedSchemaRevisionId = reviewedJobs.get(String(row.id))
        const versions = changes.get(String(row.id))
        return summary.parse({
          ...(versions && versions.length > 1 ? { templateChanges: versions } : {}),
          ...(row.batchRevision && (rawInputs.mode === 'sample' || rawInputs.mode === 'batch' || rawInputs.batchId)
            ? { batchTemplate: { extractionSchemaId: row.batchTemplateId, schemaRevisionId: row.batchRevision } } : {}),
          ...row, reviewed: reviewedSchemaRevisionId !== undefined,
          completedSchemaRevisionIds: completedJobs.get(String(row.id)) ?? [],
          reviewedSchemaRevisionId: reviewedSchemaRevisionId ?? null, inputs: normalizedInputs,
        })
      }) : []
    const targets = connections.list()
    const connectionRecords = connections.listConnections()
    const credentialGenerations: Record<string, number> = {}
    for (const conn of connectionRecords) {
      if (conn.state === 'active') {
        credentialGenerations[conn.id] = connections.credentialGeneration(conn.id)
      }
    }
    const modelInventory = this.preparation?.inventory() ?? []
    const preferences = this.readPreferences(modelInventory)
    const extractionSettings = this.readExtractionSettings()
    return {
      ...contents, projectId, jobs, active: this.active(), connections: targets,
      connectionRecords,
      credentialGenerations,
      routes: connections.listRoutes(),
      keyStates: connections.keyStates(connectionRecords),
      extractionSettings,
      sessionMissing: connections.missingSessions(targets), preparation: this.preparation?.read() ?? null,
      cuda: this.preparation?.cuda ?? null,
      codexRuntime: this.codexRuntime?.snapshot() ?? null,
      modelInventory,
      preferences,
      roles: {
        chat: connections.current('chat'),
        schema: connections.current('schema'),
        extract: connections.current('extract'),
        fields: connections.routeTarget('fields'),
        reasoning: connections.routeTarget('reasoning'),
      },
      effectiveRoles: connections.effectiveRoles(),
      sources: projectId ? library.sources(projectId).map(source => ({
        ...visible(source), ...(reprocessing.has(source.documentId) ? { reprocessing: true as const } : {}),
        ...(latestReviews?.has(source.documentId) ? { latestReviewed: latestReviews.get(source.documentId) } : {}),
      })) : [],
      schemas: projectId ? library.latestSchemas(projectId) : [],
      extractionSchemas: projectId ? this.definitions.listExtractionSchemas(projectId) : [],
    }
  }

  private display(id: string, page: Page) {
    reviewExcerpts(page.values, () => this.library.reviewSource(this.q.get(id).inputs))
    return page
  }

  private consent(candidate: unknown, reasoningCandidate?: unknown) {
    const currentFields = this.connections.effectiveRouteTarget('fields')
    if (!currentFields || !isDeepStrictEqual(currentFields, candidate)) throw Error('connection_changed')
    const currentReasoning = this.connections.effectiveRouteTarget('reasoning')
    const hasDistinctReasoning = Boolean(currentReasoning && !isDeepStrictEqual(currentReasoning, currentFields))
    if (reasoningCandidate !== undefined) {
      if (!currentReasoning || !isDeepStrictEqual(currentReasoning, reasoningCandidate)) {
        throw Error('connection_changed')
      }
    } else if (hasDistinctReasoning) {
      throw Error('connection_changed')
    }
  }

  async call(method: string, params: unknown): Promise<unknown> {
    if (!isRecord(params) || Object.getPrototypeOf(params) !== Object.prototype) throw Error('invalid_request')
    switch (method) {
      case 'state': return this.state(z.strictObject({ projectId: uuid.optional() }).parse(params).projectId)
      case 'prepareExit':
        empty.parse(params)
        this.closing = true
        return this.active()
      case 'drain': {
        empty.parse(params)
        this.closing = true
        this.preparation?.cancel()
        this.codexRuntime?.cancel()
        this.abortActiveOps()
        const nonOpPending = [...this.pending].filter(p => !this.cancellable.has(p))
        const opsDone = Promise.allSettled([...this.cancellable])
        return this.drain ??= Promise.allSettled([
          this.engine.drain(),
          this.ingestions.drain(),
          this.preparation?.finish(),
          this.codexAuth?.dispose(),
          this.codexRuntime?.drain(),
          ...nonOpPending,
        ]).then(async results => {
          await opsDone
          if (results.some(r => r.status === 'rejected')) throw Error('save_failed')
          return null
        })
      }
      case 'cancelOperation': {
        const { operationId } = z.strictObject({ operationId: uuid }).parse(params)
        const op = this.activeOps.get(operationId)
        op?.controller.abort()
        if (op?.conversation) this.schemaOperations.cancel(op.conversation.projectId, operationId)
        return null
      }
      case 'cancelExit':
        empty.parse(params)
        if (this.drain) {
          await this.drain.catch(() => {})
          this.engine.reopen()
          this.ingestions.reopen()
        }
        this.drain = undefined
        this.closing = false
        return null
      case 'pdf': return this.library.source(byId.parse(params).id).pdf
      case 'sourcePdfInfo': {
        const { projectId, sourceDocumentId } = sourceDocumentRefParams.parse(params)
        this.assertProject(projectId)
        try {
          const source = this.library.sourceByDocument(projectId, sourceDocumentId, true)
          return { path: source.pdf, name: displayName(source.name) }
        } catch {
          throw Error('invalid_source')
        }
      }
      case 'markdown': {
        const { id, page } = byId.extend({ page: version.max(2000) }).parse(params)
        try { return this.library.markdown(id, page) }
        catch { throw Error('invalid_source') }
      }
      case 'parsedDocument': {
        const { id } = byId.parse(params)
        const jobRow = this.q.db.prepare('SELECT source FROM job WHERE id=?').get(id)
        const sourceRevisionId = jobRow ? String(jobRow.source) : id
        try {
          if (this.projectParsedDocument) {
            return this.projectParsedDocument(this.library.source(sourceRevisionId))
          }
          return this.library.parsedDocument(sourceRevisionId)
        } catch {
          throw Error('invalid_source')
        }
      }
      case 'durableRead': {
        const { id } = byId.parse(params)
        return this.durable.read(id, this.engine.getLiveProgress(id))
      }
      case 'durablePage': {
        const { id, ...rest } = durablePageParams.parse(params)
        return this.durable.page(id, rest)
      }
      case 'durableHistory': {
        const p = durableHistoryParams.parse(params)
        return p.summary
          ? this.durable.historySummary(p.id)
          : this.durable.history(p.id, {
              ...(p.valueId !== undefined ? { valueId: p.valueId } : {}),
              ...(p.includeSnapshots !== undefined ? { includeSnapshots: p.includeSnapshots } : {}),
            })
      }
      case 'documentHistory': {
        const p = documentHistoryParams.parse(params)
        return this.durable.documentHistory(p.projectId, p.sourceDocumentId, p.before)
      }
      case 'valueHistory': {
        const p = valueHistoryParams.parse(params)
        return this.durable.valueHistory(p.projectId, p.sourceDocumentId, p.extractionId, p.valueId, p.before)
      }
      case 'durableFeedback': {
        const p = durableFeedbackParams.parse(params)
        return this.durable.feedback(p.projectId, p.targetId, p.selectionId)
      }
      case 'comparePages': {
        const { extractionIds } = comparePagesParams.parse(params)
        return this.durable.comparePages(extractionIds)
      }
      case 'listProjectExtractions': {
        const p = listProjectExtractionsParams.parse(params)
        if ('beforeBatchExtractionId' in p)
          return this.batches.listBatches(p.projectId, 50, p.beforeBatchExtractionId)
        if ('batchExtractionId' in p) {
          try {
            return [this.batches.readBatch(p.batchExtractionId, p.projectId)]
          } catch (error) {
            if (error instanceof Error && error.message === 'unknown_batch') return []
            throw error
          }
        }
        return this.batches.listProjectExtractions(p.projectId, p.limit)
      }
      case 'estimateBatchExtraction': {
        const p = estimateBatchExtractionParams.parse(params)
        return this.batches.estimateBatchExtraction({ ...p, target: this.connections.effective('extract') })
      }
      case 'compareBatchExtractions': {
        const p = compareBatchExtractionsParams.parse(params)
        return this.batches.compareBatchExtractions(
          'baselineBatchId' in p
            ? p
            : { projectId: p.projectId, baselineBatchId: p.leftBatchId, targetBatchId: p.rightBatchId },
        )
      }
      case 'listProjectPins':
        empty.parse(params)
        return this.batches.listProjectPins()
      case 'listSourceIngestions': {
        const p = listSourceIngestionsParams.parse(params)
        return this.ingestions.list(p.projectId, p.workflowIds)
      }
      case 'review': {
        const p = pair.partial({ version: true, revision: true }).parse(params)
        return this.display(p.id, this.reviews.read(p.id, p.version, p.revision))
      }
    }
    if (this.closing) throw Error('draining')
    const cancellableOp =
      method === 'generateSchema' ||
      method === 'schemaChat' ||
      method === 'editSchema' ||
      method === 'proposeCorrections'
    const result = this.execute(method, params)
    if (!(result instanceof Promise)) return result ?? null
    // A reprocess outcome is recorded by the ingestion queue. A failed or interrupted reread
    // must not itself make an orderly drain fail, even for a caller awaiting the result.
    const pending = method === 'reprocess' ? result.catch(() => {}) : result
    this.pending.add(pending)
    if (cancellableOp) this.cancellable.add(result)
    try { return (await result) ?? null }
    finally {
      this.pending.delete(pending)
      if (cancellableOp) this.cancellable.delete(result)
    }
  }

  private execute(method: string, params: Record<string, unknown>) {
    const { library, connections, engine, reviews } = this
    switch (method) {
      case 'listExtractionSchemas':
        return this.definitions.listExtractionSchemas(z.strictObject({ projectId: uuid }).parse(params).projectId)
      case 'listSchemaRevisions': {
        const p = z.strictObject({
          extractionSchemaId: uuid,
          limit: z.int().min(1).max(500).optional(),
          beforeRevisionNumber: z.int().min(1).max(2_147_483_647).optional(),
        }).parse(params)
        return this.definitions.listSchemaRevisions(p.extractionSchemaId, p.limit, p.beforeRevisionNumber)
      }
      case 'getSchemaRevision':
        return this.definitions.getSchemaRevision(z.strictObject({ schemaRevisionId: uuid }).parse(params).schemaRevisionId)
      case 'initializeSchemaRevision': {
        const p = initializeSchemaRevisionParams.parse(params)
        return (async () => {
          assertSchemaDefinitionSize(p.definition)
          if (await this.containsSecretInSchemaPayload({
            name: p.name,
            summary: p.summary,
            sourceCoverage: p.sourceCoverage,
            definition: p.definition,
          })) {
            throw Error('secret_in_message')
          }
          return this.definitions.initializeSchemaRevision(p)
        })()
      }
      case 'appendSchemaRevision': {
        const p = appendSchemaRevisionParams.parse(params)
        return (async () => {
          assertSchemaDefinitionSize(p.definition)
          if (await this.containsSecretInSchemaPayload({
            summary: p.summary,
            sourceCoverage: p.sourceCoverage,
            definition: p.definition,
          })) {
            throw Error('secret_in_message')
          }
          return this.definitions.appendSchemaRevision(p)
        })()
      }
      case 'renameExtractionSchema': {
        const p = z.strictObject({ extractionSchemaId: uuid, name: schemaNameSchema }).parse(params)
        return (async () => {
          if (await this.containsSecretInSchemaPayload({ name: p.name })) {
            throw Error('secret_in_message')
          }
          return this.definitions.renameExtractionSchema(p.extractionSchemaId, p.name)
        })()
      }
      case 'deleteExtractionSchema':
        return this.definitions.deleteExtractionSchema(z.strictObject({ extractionSchemaId: uuid }).parse(params).extractionSchemaId)
      case 'stabiliseSchemaRevision':
        return this.definitions.stabiliseSchemaRevision(z.strictObject({ schemaRevisionId: uuid }).parse(params).schemaRevisionId)
      case 'listProjectChat': {
        const p = z.strictObject({ projectId: uuid, limit: z.int().min(1).max(PROJECT_CHAT_READ_LIMIT).optional() }).parse(params)
        return this.chat.list(p.projectId, p.limit)
      }
      case 'appendProjectChat': {
        const p = appendProjectChatParams.parse(params)
        if ('items' in p) {
          return (async () => {
            if (await this.containsSecretInChatEntries(p.items.map(item => item.entry))) {
              throw Error('secret_in_message')
            }
            return this.chat.appendMany(p.projectId, p.items)
          })()
        }
        return (async () => {
          if (await this.containsSecretInChatEntries([p.entry])) throw Error('secret_in_message')
          return this.chat.append(p.projectId, p.entry, p.id)
        })()
      }
      case 'updateProjectChatProposal': {
        const p = z.strictObject({ projectId: uuid, entryId: uuid, status: proposalStatusSchema }).parse(params)
        return this.chat.updateProposalStatus(p.projectId, p.entryId, p.status)
      }
      case 'removeProjectChatEntry': {
        const p = z.strictObject({ projectId: uuid, entryId: uuid }).parse(params)
        return this.chat.remove(p.projectId, p.entryId)
      }
      case 'clearProjectChat': {
        const { projectId } = z.strictObject({ projectId: uuid }).parse(params)
        return this.q.write(() => {
          if ([...this.activeOps.values()].some(op => op.conversation?.projectId === projectId && !op.controller.signal.aborted)
            || this.q.db.prepare('SELECT 1 FROM schema_operation WHERE projectId=? AND result IS NULL LIMIT 1').get(projectId))
            throw Error('project_busy')
          this.chat.clear(projectId)
          this.q.db.prepare('DELETE FROM schema_operation WHERE projectId=?').run(projectId)
        })
      }
      case 'listModelOperations': {
        const p = operationScopeParams.extend({ extractionSchemaId: uuid.nullable() }).parse(params)
        this.assertProjectSource(p.projectId, p.sourceRevisionId)
        return this.schemaOperations.list(p)
      }
      case 'deleteModelOperation': {
        const p = operationScopeParams.extend({
          workflowId: z.string().regex(MODEL_OPERATION_WORKFLOW_ID),
          stopOnly: z.literal(true).optional(),
          discardNoteRewritesFor: uuid.optional(),
        }).parse(params)
        this.assertProjectSource(p.projectId, p.sourceRevisionId)
        const running = this.schemaOperations.remove(p, p.workflowId)
        if (running) this.activeOps.get(running)?.controller.abort()
        return null
      }
      case 'listSchemaSuggestions': {
        const { projectId, documentsOnly } = z.strictObject({ projectId: uuid, documentsOnly: z.boolean().optional() }).parse(params)
        this.assertProject(projectId)
        return this.suggestions.list(projectId, documentsOnly)
      }
      case 'createSchemaSuggestion':
        return this.startSuggestion(createSuggestionParams.parse(params))
      case 'retrySchemaSuggestion':
        return this.startSuggestion(retrySuggestionParams.parse(params))
      case 'applySchemaSuggestion': {
        const { projectId, batchSchemaSuggestionId } = suggestionRef.parse(params)
        return this.applySuggestion(projectId, batchSchemaSuggestionId)
      }
      case 'stopSchemaSuggestion': {
        const { projectId, batchSchemaSuggestionId: id } = suggestionRef.parse(params)
        return this.stopSuggestion(projectId, id)
      }
      case 'generateSchema': {
        const p = generateSchemaParams.parse(params)
        this.assertProject(p.projectId)
        const documentIds = p.sourceRevisionIds.map(sourceId => this.assertProjectSource(p.projectId, sourceId))
        const liveSchemaTarget = connections.effective('schema')
        const liveExtractTarget = connections.effective('extract')
        if (p.expectedTarget !== undefined && !isDeepStrictEqual(liveSchemaTarget ?? null, p.expectedTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedExtractTarget !== undefined && !isDeepStrictEqual(liveExtractTarget ?? null, p.expectedExtractTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedCredentialGenerations) {
          this.assertCredentialGenerations(p.expectedCredentialGenerations)
        }
        let expectedSchemaTarget: Target | undefined
        let expectedSchemaConfig: ModelConfig | undefined
        let expectedCodexAccountFingerprint: string | undefined
        let expectedCodexAuthEpoch = connections.getCodexAuthEpoch()
        let expectedClaudeAccountFingerprint: string | undefined
        let expectedClaudeAuthEpoch: number | undefined
        if (p.generateToken !== undefined) {
          const pin = this.consumeGeneratePin(p.generateToken)
          if (!isDeepStrictEqual(liveSchemaTarget, pin.schemaTarget)) {
            throw Error('connection_changed')
          }
          if (
            pin.schemaTarget?.provider === 'codex-cli' &&
            pin.codexAuthEpoch !== undefined &&
            pin.codexAuthEpoch !== connections.getCodexAuthEpoch()
          ) {
            throw Error('connection_changed')
          }
          if (
            pin.schemaTarget?.provider === 'claude-code' &&
            (!pin.claudeAccountFingerprint ||
              pin.claudeAuthEpoch === undefined ||
              pin.claudeAuthEpoch !== connections.getClaudeAuthEpoch())
          ) {
            throw Error('connection_changed')
          }
          expectedSchemaTarget = pin.schemaTarget
          expectedSchemaConfig = pin.schemaConfig
          expectedCodexAccountFingerprint = pin.codexAccountFingerprint
          if (pin.codexAuthEpoch !== undefined) expectedCodexAuthEpoch = pin.codexAuthEpoch
          expectedClaudeAccountFingerprint = pin.claudeAccountFingerprint
          expectedClaudeAuthEpoch = pin.claudeAuthEpoch ?? connections.getClaudeAuthEpoch()
        } else {
          expectedSchemaTarget = liveSchemaTarget
        }
        const expectedTargets = { schema: expectedSchemaTarget }
        // P4R6-2 + P4R8-1: Capture & validate participating connection credential generations (including client pre-autosave expectations) synchronously BEFORE any async screening/auth.
        const expectedCredentialGenerations = this.captureCredentialGenerations(
          [expectedSchemaTarget],
          p.expectedCredentialGenerations,
        )
        if (!expectedSchemaConfig && expectedSchemaTarget?.credential === 'session') {
          expectedSchemaConfig = connections.snapshotConfig(expectedSchemaTarget)
        }
        let baseRevDefinition: unknown
        if (p.baseRevisionId) {
          const rev = this.definitions.getSchemaRevision(p.baseRevisionId)
          if (rev.projectId !== p.projectId || (p.extractionSchemaId && p.extractionSchemaId !== rev.extractionSchemaId)) {
            throw Error('unknown_schema')
          }
          baseRevDefinition = rev.definition
        }
        // Clear + Generate starts without a draft, but the existing template still has a saved base.
        let recoveryBase = p.baseRevisionId ?? null
        if (!recoveryBase && p.extractionSchemaId) {
          const latest = this.definitions.listSchemaRevisions(p.extractionSchemaId, 1)[0]
          if (!latest || latest.projectId !== p.projectId) throw Error('unknown_schema')
          recoveryBase = latest.schemaRevisionId
        }
        const generate = async (signal: AbortSignal) => {
          if (await this.containsSecretInAssistantPayload({ instructions: p.instructions, definition: baseRevDefinition })) {
            throw Error('secret_in_message')
          }
          if (signal.aborted) throw Error('cancelled')
          let claudeFp = expectedClaudeAccountFingerprint
          if (p.generateToken === undefined && expectedSchemaTarget?.provider === 'claude-code') {
            claudeFp = await this.resolveClaudeAccountFingerprint(signal)
          }
          this.assertCredentialGenerations(expectedCredentialGenerations)
          const claudeEpoch = expectedClaudeAuthEpoch ?? connections.getClaudeAuthEpoch()
          return this.assistant.generateSchema(
            {
              ...p,
              expectedTargets,
              expectedCredentialGenerations,
              ...(expectedSchemaConfig ? { expectedSchemaConfig } : {}),
              ...(expectedCodexAccountFingerprint ? { expectedCodexAccountFingerprint } : {}),
              expectedCodexAuthEpoch,
              ...(claudeFp ? { expectedClaudeAccountFingerprint: claudeFp } : {}),
              expectedClaudeAuthEpoch: claudeEpoch,
            },
            signal,
          )
        }
        return this.runConversation(p, documentIds, signal => this.schemaOperations.track(
          p.sourceRevisionIds.length === 1 ? {
            projectId: p.projectId, sourceRevisionId: p.sourceRevisionIds[0], baseRevisionId: recoveryBase,
            operationId: p.operationId, kind: 'generation',
          } : null,
          signal, () => generate(signal), ({ definition, noteRewrites, sourceCoverage }) => ({
            definition: generationCandidate(definition, noteRewrites), sourceCoverage: sourceCoverage.complete ? sourceCoverage
              : { ...sourceCoverage, sourceRepresentationRevisionId: p.sourceRevisionIds[0] },
          }),
        ))
      }
      case 'schemaChat': {
        const p = schemaChatParams.parse(params)
        this.assertProject(p.projectId)
        const documentIds = p.activeSourceRevisionId ? [this.assertProjectSource(p.projectId, p.activeSourceRevisionId)] : []
        const liveChatTarget = connections.effective('chat')
        const liveSchemaTarget = connections.effective('schema')
        const liveExtractTarget = connections.effective('extract')
        const liveReasoningTarget = connections.effectiveRouteTarget('reasoning')
        if (p.expectedTarget !== undefined && !isDeepStrictEqual(liveChatTarget ?? null, p.expectedTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedSchemaTarget !== undefined && !isDeepStrictEqual(liveSchemaTarget ?? null, p.expectedSchemaTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedExtractTarget !== undefined && !isDeepStrictEqual(liveExtractTarget ?? null, p.expectedExtractTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedReasoningTarget !== undefined && !isDeepStrictEqual(liveReasoningTarget ?? null, p.expectedReasoningTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedCredentialGenerations) {
          this.assertCredentialGenerations(p.expectedCredentialGenerations)
        }
        const expectedTargets = {
          chat: liveChatTarget,
          schema: liveSchemaTarget,
          extract: liveExtractTarget,
          reasoning: liveReasoningTarget,
        }
        // P4R6-2 + P4R8-1: Capture & validate participating connection credential generations (including client pre-autosave expectations) synchronously BEFORE any async screening/auth.
        const expectedCredentialGenerations = this.captureCredentialGenerations(
          [
            liveChatTarget,
            liveSchemaTarget,
            liveExtractTarget,
            liveReasoningTarget,
          ],
          p.expectedCredentialGenerations,
        )
        const preChatConfig = liveChatTarget?.credential === 'session' ? connections.snapshotConfig(liveChatTarget) : undefined
        const preSchemaConfig = liveSchemaTarget?.credential === 'session' ? connections.snapshotConfig(liveSchemaTarget) : undefined
        const preExtractConfig = liveExtractTarget?.credential === 'session' ? connections.snapshotConfig(liveExtractTarget) : undefined
        const preReasoningConfig = liveReasoningTarget?.credential === 'session' ? connections.snapshotConfig(liveReasoningTarget) : undefined
        const expectedCodexAuthEpoch = connections.getCodexAuthEpoch()
        const currentSchema = p.currentSchema == null ? null : parseDraft(p.currentSchema)
        return this.runConversation(p, documentIds, async signal => {
          if (await this.containsSecretInAssistantPayload({ text: p.message, history: p.history, offer: p.offer, definition: currentSchema })) {
            throw Error('secret_in_message')
          }
          if (signal.aborted) throw Error('cancelled')
          let claudeFp: string | undefined
          let claudePreAuthFailed = false
          let claudePreAuthError: string | undefined
          if (liveChatTarget?.provider === 'claude-code') {
            claudeFp = await this.resolveClaudeAccountFingerprint(signal)
          } else if (
            liveSchemaTarget?.provider === 'claude-code' ||
            liveExtractTarget?.provider === 'claude-code' ||
            liveReasoningTarget?.provider === 'claude-code'
          ) {
            const pre = await this.tryResolveClaudeAccountFingerprint(signal)
            claudeFp = pre.fingerprint
            claudePreAuthFailed = pre.failed
            claudePreAuthError = pre.error
          }
          // P4R3-4 + P4R6-2: Re-verify reasoning target & ALL participating credential generations did not drift during async screening / Claude auth.
          this.assertCredentialGenerations(expectedCredentialGenerations)
          if (!isDeepStrictEqual(connections.effectiveRouteTarget('reasoning') ?? null, liveReasoningTarget ?? null)) {
            throw Error('connection_changed')
          }
          const expectedClaudeAuthEpoch = connections.getClaudeAuthEpoch()
          const expectedChatConfig = preChatConfig ?? (liveChatTarget ? connections.snapshotConfig(liveChatTarget) : undefined)
          const expectedSchemaConfig = preSchemaConfig ?? (expectedTargets.schema ? connections.snapshotConfig(expectedTargets.schema) : undefined)
          const expectedExtractConfig = preExtractConfig ?? (expectedTargets.extract ? connections.snapshotConfig(expectedTargets.extract) : undefined)
          const expectedReasoningConfig = preReasoningConfig ?? (expectedTargets.reasoning ? connections.snapshotConfig(expectedTargets.reasoning) : undefined)
          return this.assistant.schemaChat(
            {
              ...p,
              currentSchema,
              expectedTargets,
              expectedCredentialGenerations,
              ...(expectedChatConfig ? { expectedChatConfig } : {}),
              ...(expectedSchemaConfig ? { expectedSchemaConfig } : {}),
              ...(expectedExtractConfig ? { expectedExtractConfig } : {}),
              ...(expectedReasoningConfig ? { expectedReasoningConfig } : {}),
              expectedCodexAuthEpoch,
              ...(claudeFp ? { expectedClaudeAccountFingerprint: claudeFp } : {}),
              ...(claudePreAuthFailed ? { expectedClaudePreAuthFailed: true, expectedClaudePreAuthError: claudePreAuthError } : {}),
              expectedClaudeAuthEpoch,
            },
            signal,
          )
        })
      }
      case 'editSchema': {
        const p = editSchemaParams.parse(params)
        this.assertProject(p.projectId)
        const documentIds = p.activeSourceRevisionId ? [this.assertProjectSource(p.projectId, p.activeSourceRevisionId)] : []
        const liveChatTarget = connections.effective('chat')
        const liveSchemaTarget = connections.effective('schema')
        const liveExtractTarget = connections.effective('extract')
        const liveReasoningTarget = connections.effectiveRouteTarget('reasoning')
        if (p.expectedTarget !== undefined) {
          const livePrimary = p.direct ? liveSchemaTarget : liveChatTarget
          if (!isDeepStrictEqual(livePrimary ?? null, p.expectedTarget)) {
            throw Error('connection_changed')
          }
        }
        if (p.expectedSchemaTarget !== undefined && !isDeepStrictEqual(liveSchemaTarget ?? null, p.expectedSchemaTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedExtractTarget !== undefined && !isDeepStrictEqual(liveExtractTarget ?? null, p.expectedExtractTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedReasoningTarget !== undefined && !isDeepStrictEqual(liveReasoningTarget ?? null, p.expectedReasoningTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedCredentialGenerations) {
          this.assertCredentialGenerations(p.expectedCredentialGenerations)
        }
        let expectedSchemaTarget: Target | undefined
        let expectedSchemaConfig: ModelConfig | undefined
        let expectedCodexAccountFingerprint: string | undefined
        let expectedCodexAuthEpoch = connections.getCodexAuthEpoch()
        let expectedClaudeAccountFingerprint: string | undefined
        let expectedClaudeAuthEpoch: number | undefined
        if (p.editToken !== undefined) {
          const pin = this.consumeEditPin(p.editToken)
          if (!isDeepStrictEqual(liveSchemaTarget, pin.schemaTarget)) {
            throw Error('connection_changed')
          }
          if (
            pin.schemaTarget?.provider === 'codex-cli' &&
            pin.codexAuthEpoch !== undefined &&
            pin.codexAuthEpoch !== connections.getCodexAuthEpoch()
          ) {
            throw Error('connection_changed')
          }
          if (
            pin.schemaTarget?.provider === 'claude-code' &&
            (!pin.claudeAccountFingerprint ||
              pin.claudeAuthEpoch === undefined ||
              pin.claudeAuthEpoch !== connections.getClaudeAuthEpoch())
          ) {
            throw Error('connection_changed')
          }
          expectedSchemaTarget = pin.schemaTarget
          expectedSchemaConfig = pin.schemaConfig
          expectedCodexAccountFingerprint = pin.codexAccountFingerprint
          if (pin.codexAuthEpoch !== undefined) expectedCodexAuthEpoch = pin.codexAuthEpoch
          expectedClaudeAccountFingerprint = pin.claudeAccountFingerprint
          expectedClaudeAuthEpoch = pin.claudeAuthEpoch ?? connections.getClaudeAuthEpoch()
        } else {
          expectedSchemaTarget = liveSchemaTarget
        }
        const expectedTargets = p.direct
          ? { schema: expectedSchemaTarget }
          : { chat: liveChatTarget, schema: expectedSchemaTarget, extract: liveExtractTarget, reasoning: liveReasoningTarget }
        // P4R6-2 + P4R8-1: Capture & validate participating connection credential generations (including client pre-autosave expectations) synchronously BEFORE any async screening/auth.
        const expectedCredentialGenerations = this.captureCredentialGenerations(
          p.direct
            ? [expectedSchemaTarget]
            : [liveChatTarget, expectedSchemaTarget, liveExtractTarget, liveReasoningTarget],
          p.expectedCredentialGenerations,
        )
        const preChatConfig = !p.direct && liveChatTarget?.credential === 'session' ? connections.snapshotConfig(liveChatTarget) : undefined
        const preSchemaConfig =
          expectedSchemaConfig ??
          (p.editToken === undefined && expectedSchemaTarget?.credential === 'session' ? connections.snapshotConfig(expectedSchemaTarget) : undefined)
        const preExtractConfig = !p.direct && liveExtractTarget?.credential === 'session' ? connections.snapshotConfig(liveExtractTarget) : undefined
        const preReasoningConfig = !p.direct && liveReasoningTarget?.credential === 'session' ? connections.snapshotConfig(liveReasoningTarget) : undefined
        const currentSchema = parseDraft(p.currentSchema)
        if (p.baseRevisionId) {
          const base = this.definitions.getSchemaRevision(p.baseRevisionId)
          if (base.projectId !== p.projectId || !isDeepStrictEqual(base.definition, currentSchema)) throw Error('unknown_schema')
        }
        const edit = async (signal: AbortSignal) => {
          if (await this.containsSecretInAssistantPayload({ text: p.instruction, history: p.history, offer: p.offer, definition: currentSchema })) {
            throw Error('secret_in_message')
          }
          if (signal.aborted) throw Error('cancelled')
          let claudeFp = expectedClaudeAccountFingerprint
          let claudePreAuthFailed = false
          let claudePreAuthError: string | undefined
          if (p.editToken === undefined) {
            const primaryTarget = p.direct ? expectedSchemaTarget : liveChatTarget
            if (primaryTarget?.provider === 'claude-code') {
              claudeFp = await this.resolveClaudeAccountFingerprint(signal)
            } else if (
              expectedSchemaTarget?.provider === 'claude-code' ||
              (!p.direct && (liveExtractTarget?.provider === 'claude-code' || liveReasoningTarget?.provider === 'claude-code'))
            ) {
              const pre = await this.tryResolveClaudeAccountFingerprint(signal)
              claudeFp = pre.fingerprint
              claudePreAuthFailed = pre.failed
              claudePreAuthError = pre.error
            }
          }
          this.assertCredentialGenerations(expectedCredentialGenerations)
          if (!p.direct && !isDeepStrictEqual(connections.effectiveRouteTarget('reasoning') ?? null, liveReasoningTarget ?? null)) {
            throw Error('connection_changed')
          }
          const claudeEpoch = expectedClaudeAuthEpoch ?? connections.getClaudeAuthEpoch()
          const pinnedChatConfig = preChatConfig ?? (!p.direct && liveChatTarget ? connections.snapshotConfig(liveChatTarget) : undefined)
          const pinnedSchemaConfig = preSchemaConfig
            ?? (p.editToken === undefined && expectedSchemaTarget ? connections.snapshotConfig(expectedSchemaTarget) : undefined)
          const expectedExtractConfig = preExtractConfig ?? (!p.direct && liveExtractTarget ? connections.snapshotConfig(liveExtractTarget) : undefined)
          const expectedReasoningConfig = preReasoningConfig ?? (!p.direct && liveReasoningTarget ? connections.snapshotConfig(liveReasoningTarget) : undefined)
          return this.assistant.editSchema(
            {
              ...p,
              currentSchema,
              expectedTargets,
              expectedCredentialGenerations,
              ...(pinnedChatConfig ? { expectedChatConfig: pinnedChatConfig } : {}),
              ...(pinnedSchemaConfig ? { expectedSchemaConfig: pinnedSchemaConfig } : {}),
              ...(expectedExtractConfig ? { expectedExtractConfig } : {}),
              ...(expectedReasoningConfig ? { expectedReasoningConfig } : {}),
              ...(expectedCodexAccountFingerprint ? { expectedCodexAccountFingerprint } : {}),
              expectedCodexAuthEpoch,
              ...(claudeFp ? { expectedClaudeAccountFingerprint: claudeFp } : {}),
              ...(claudePreAuthFailed ? { expectedClaudePreAuthFailed: true, expectedClaudePreAuthError: claudePreAuthError } : {}),
              expectedClaudeAuthEpoch: claudeEpoch,
            },
            signal,
          )
        }
        return this.runConversation(p, documentIds, signal => this.schemaOperations.track(
          p.activeSourceRevisionId && p.baseRevisionId ? {
            projectId: p.projectId, sourceRevisionId: p.activeSourceRevisionId, baseRevisionId: p.baseRevisionId,
            operationId: p.operationId, kind: 'proposal',
          } : null,
          signal, () => edit(signal), response => response.status === 'proposed' ? { instruction: p.instruction, response } : null,
        ))
      }
      case 'proposeCorrections': {
        const p = proposeCorrectionsParams.parse(params)
        this.assertProject(p.projectId)
        const liveChatTarget = connections.effective('chat')
        const liveSchemaTarget = connections.effective('schema')
        const liveExtractTarget = connections.effective('extract')
        if (p.expectedTarget !== undefined && !isDeepStrictEqual(liveChatTarget ?? null, p.expectedTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedSchemaTarget !== undefined && !isDeepStrictEqual(liveSchemaTarget ?? null, p.expectedSchemaTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedExtractTarget !== undefined && !isDeepStrictEqual(liveExtractTarget ?? null, p.expectedExtractTarget)) {
          throw Error('connection_changed')
        }
        if (p.expectedCredentialGenerations) {
          this.assertCredentialGenerations(p.expectedCredentialGenerations)
        }
        let expectedChatTarget: Target | undefined
        let expectedChatConfig: ModelConfig | undefined
        let expectedSchemaTarget: Target | undefined
        let expectedSchemaConfig: ModelConfig | undefined
        let expectedCodexAccountFingerprint: string | undefined
        let expectedCodexAuthEpoch = connections.getCodexAuthEpoch()
        let expectedClaudeAccountFingerprint: string | undefined
        let expectedClaudeAuthEpoch: number | undefined
        if (p.correctionToken !== undefined) {
          const pin = this.consumeCorrectionPin(p.correctionToken)
          if (!isDeepStrictEqual(liveChatTarget, pin.target)) {
            throw Error('connection_changed')
          }
          if (
            pin.target.provider === 'codex-cli' &&
            pin.codexAuthEpoch !== undefined &&
            pin.codexAuthEpoch !== connections.getCodexAuthEpoch()
          ) {
            throw Error('connection_changed')
          }
          if (
            pin.target.provider === 'claude-code' &&
            (!pin.claudeAccountFingerprint ||
              pin.claudeAuthEpoch === undefined ||
              pin.claudeAuthEpoch !== connections.getClaudeAuthEpoch())
          ) {
            throw Error('connection_changed')
          }
          expectedChatTarget = pin.target
          expectedChatConfig = pin.config
          expectedSchemaTarget = pin.schemaTarget
          expectedSchemaConfig = pin.schemaConfig
          expectedCodexAccountFingerprint = pin.codexAccountFingerprint
          if (pin.codexAuthEpoch !== undefined) expectedCodexAuthEpoch = pin.codexAuthEpoch
          expectedClaudeAccountFingerprint = pin.claudeAccountFingerprint
          expectedClaudeAuthEpoch = pin.claudeAuthEpoch ?? connections.getClaudeAuthEpoch()
        } else {
          expectedChatTarget = liveChatTarget
          expectedSchemaTarget = liveSchemaTarget
        }
        const expectedTargets = { chat: expectedChatTarget, schema: expectedSchemaTarget }
        // P4R6-2 + P4R8-1: Capture & validate participating connection credential generations (including client pre-autosave expectations) synchronously BEFORE any async screening/auth.
        const expectedCredentialGenerations = this.captureCredentialGenerations(
          [expectedChatTarget, expectedSchemaTarget],
          p.expectedCredentialGenerations,
        )
        if (!expectedChatConfig && expectedChatTarget?.credential === 'session') {
          expectedChatConfig = connections.snapshotConfig(expectedChatTarget)
        }
        const preSchemaConfig =
          expectedSchemaConfig ??
          (p.correctionToken === undefined && expectedSchemaTarget?.credential === 'session' ? connections.snapshotConfig(expectedSchemaTarget) : undefined)
        let job: Job
        try { job = this.q.get(p.extractionId) }
        catch { throw Error('unknown_extraction') }
        if (job.inputs.projectId !== p.projectId) throw Error('unknown_extraction')
        const snapVersion = p.snapshotVersion ?? job.version
        if (snapVersion <= 0 || snapVersion > job.version) throw Error('unknown_extraction')
        try { reviews.read(p.extractionId, snapVersion) }
        catch { throw Error('unknown_extraction') }
        const documentIds = [this.assertProjectSource(p.projectId, job.inputs.sourceRevisionId)]
        return this.runConversation(p, documentIds, async signal => {
          if (await this.containsSecretInAssistantPayload({ text: p.instruction, history: p.history })) {
            throw Error('secret_in_message')
          }
          if (signal.aborted) throw Error('cancelled')
          let claudeFp = expectedClaudeAccountFingerprint
          let claudePreAuthFailed = false
          let claudePreAuthError: string | undefined
          if (p.correctionToken === undefined) {
            if (expectedChatTarget?.provider === 'claude-code') {
              claudeFp = await this.resolveClaudeAccountFingerprint(signal)
            } else if (expectedSchemaTarget?.provider === 'claude-code') {
              const pre = await this.tryResolveClaudeAccountFingerprint(signal)
              claudeFp = pre.fingerprint
              claudePreAuthFailed = pre.failed
              claudePreAuthError = pre.error
            }
          }
          this.assertCredentialGenerations(expectedCredentialGenerations)
          const claudeEpoch = expectedClaudeAuthEpoch ?? connections.getClaudeAuthEpoch()
          const pinnedSchemaConfig = preSchemaConfig
            ?? (p.correctionToken === undefined && expectedSchemaTarget ? connections.snapshotConfig(expectedSchemaTarget) : undefined)
          return this.assistant.proposeCorrections(
            {
              ...p,
              expectedTargets,
              expectedCredentialGenerations,
              ...(expectedChatConfig ? { expectedChatConfig } : {}),
              ...(pinnedSchemaConfig ? { expectedSchemaConfig: pinnedSchemaConfig } : {}),
              ...(expectedCodexAccountFingerprint ? { expectedCodexAccountFingerprint } : {}),
              expectedCodexAuthEpoch,
              ...(claudeFp ? { expectedClaudeAccountFingerprint: claudeFp } : {}),
              ...(claudePreAuthFailed ? { expectedClaudePreAuthFailed: true, expectedClaudePreAuthError: claudePreAuthError } : {}),
              expectedClaudeAuthEpoch: claudeEpoch,
            },
            signal,
          )
        })
      }
      case 'getCurrentProjectSpreadsheet': {
        const { projectId } = z.strictObject({ projectId: uuid }).parse(params)
        return currentSpreadsheet(this.q, projectId)
      }
      case 'uploadProjectSpreadsheet': {
        const p = uploadSpreadsheetParams.parse(params)
        checkedSpreadsheet(this.q, p)
        const sheet = prepareSpreadsheet(p)
        if ('spreadsheetLimit' in sheet) return sheet
        return (async () => {
          if (await this.containsSensitiveInAsync(sheet.screen)) throw Error('secret_in_message')
          // Recheck the version inside the write after a possible keychain wait.
          return appendSpreadsheet(this.q, p, sheet)
        })()
      }
      case 'createSpreadsheetBatchSchemaSuggestion': {
        const p = spreadsheetSuggestionParams.parse(params)
        const current = checkedSpreadsheet(this.q, p)!
        const built = spreadsheetProposal(current, p.separator)
        const name = this.suggestions.templateName({
          projectContextId: p.projectId, projectSpreadsheetVersionId: p.versionId, sources: [],
        })
        return (async () => {
          const screen = [current.originalFilename, name, ...Object.keys(built.columnFieldMapping)]
          if (p.separator) screen.push(p.separator)
          collectSchemaDefinitionStrings(built.proposal, screen)
          if (await this.containsSensitiveInAsync(screen)) throw Error('secret_in_message')
          return this.q.write(() => {
            checkedSpreadsheet(this.q, p)
            const suggestion = this.suggestions.fromSpreadsheet({ ...p, ...built })
            return this.suggestions.apply(p.projectId, suggestion.batchSchemaSuggestionId, { name, attempt: suggestion.attempt })
          })
        })()
      }
      case 'previewSchemaImport': {
        const p = previewSchemaImportParams.parse(params)
        return previewWorkbookBase64(p).catch(error => {
          if (error instanceof SchemaImportError) throw Error(error.code)
          throw error
        })
      }
      case 'listModels': {
        const p = listModelsParams.parse(params)
        if (p.providerId === 'codex-cli') {
          const timeout = AbortSignal.timeout(20_000)
          const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
          return (async () => {
            const catalog = this.codexModels ? await this.codexModels(signal) : { status: 'not_installed' as const, models: [] }
            if (catalog.status === 'ready') return catalog.models.map(m => ({ id: m.id }))
            if (catalog.status === 'not_installed') throw Error('codex_not_installed')
            if (catalog.status === 'unauthenticated') throw Error('credential_rejected')
            throw Error('provider_unavailable')
          })()
        }
        if (p.providerId === 'claude-code') {
          const timeout = AbortSignal.timeout(15_000)
          const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
          return (async () => {
            const status = await checkClaudeAuthStatus(signal, this.claudeExecutable)
            if (status.state === 'authenticated') return CLAUDE_STATIC_MODELS.map(id => ({ id }))
            if (status.state === 'not_installed') throw Error('claude_not_installed')
            if (status.state === 'unauthenticated') throw Error('credential_rejected')
            throw Error('provider_unavailable')
          })()
        }
        const providerId = p.providerId
        return (async () => {
          if (p.connectionId) {
            const connId = p.connectionId
            const preCredGen = connections.credentialGeneration(connId)
            const { connection: stored, apiKey: storedKey } = await connections.loadConnectionSecret(connId)
            if (connections.credentialGeneration(connId) !== preCredGen) throw Error('connection_changed')
            if (stored.provider !== providerId) throw Error('invalid_connection')
            const effectiveKey = p.apiKey ?? storedKey
            if (
              p.baseUrl !== undefined &&
              p.baseUrl !== null &&
              !sameCompatBaseUrl(providerId, httpBaseUrl({ providerId, baseUrl: p.baseUrl, apiKey: effectiveKey }), stored.baseUrl)
            ) {
              throw Error('connection_changed')
            }
            // P4R6-7 + P4R7-2: Synchronous guard invoked immediately before every paginated discovery fetch (zero awaits!).
            const beforePage = () => {
              if (connections.credentialGeneration(connId) !== preCredGen) throw Error('connection_changed')
              const liveConn = connections.listConnections().find(c => c.id === connId)
              if (
                !liveConn ||
                liveConn.state !== 'active' ||
                liveConn.provider !== providerId ||
                liveConn.credential !== stored.credential ||
                !sameCompatBaseUrl(providerId, liveConn.baseUrl, stored.baseUrl)
              ) {
                throw Error('connection_changed')
              }
            }
            return this.httpModels({ providerId, baseUrl: stored.baseUrl, apiKey: effectiveKey }, this.shutdown, beforePage)
          }
          return this.httpModels({ providerId, baseUrl: p.baseUrl ?? undefined, apiKey: p.apiKey }, this.shutdown)
        })()
      }
      case 'claudeAuthStatus': {
        empty.parse(params)
        const timeout = AbortSignal.timeout(15_000)
        const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
        return checkClaudeAuthStatus(signal, this.claudeExecutable).then(status => {
          this.observeClaudeAuthStatus(status)
          return { state: status.state }
        })
      }
      case 'providerConfigLoad': {
        empty.parse(params)
        const inventory = this.preparation?.inventory() ?? []
        const configRevision = connections.getConfigRevision()
        const built = this.buildStudioModelConfig(inventory)
        return (async () => {
          const keychainAvailable = (await connections.availability()) === 'available'
          let claudeCodeStatus: { state: ClaudeAuthStatus['state'] } = { state: 'not_installed' }
          if (this.claudeExecutable !== null) {
            const timeout = AbortSignal.timeout(5_000)
            const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
            try {
              const status = await checkClaudeAuthStatus(signal, this.claudeExecutable)
              this.observeClaudeAuthStatus(status)
              claudeCodeStatus = { state: status.state }
            } catch {
              claudeCodeStatus = { state: 'error' }
            }
          }
          return {
            config: built.config,
            configRevision,
            providers: DESKTOP_PROVIDERS,
            deployment: { connections: [], defaultRoute: null },
            extractionListing: built.extractionListing,
            ingestionListing: built.ingestionListing,
            keyStates: built.keyStates,
            keychainAvailable,
            ocrModel: built.ocrModel,
            codexRuntime: this.codexRuntime?.snapshot() ?? null,
            claudeCodeStatus,
            extractionRoutes: built.extractionRoutes,
          }
        })()
      }
      case 'providerConfigProbe': {
        const p = providerConfigProbeParams.parse(params)
        return (async () => {
          let apiKey: string | undefined
          let beforePage: (() => void) | undefined
          if (p.typedKey !== undefined && p.typedKey !== '') {
            if (!modelKeySchema.safeParse(p.typedKey).success) throw Error('invalid_connection')
            apiKey = p.typedKey
          } else if (p.useStoredKey === true) {
            const connId = p.connection.id
            const preCredGen = connections.credentialGeneration(connId)
            const loaded = await connections.loadConnectionSecret(connId)
            if (connections.credentialGeneration(connId) !== preCredGen) throw Error('connection_changed')
            if (loaded.connection.provider !== p.connection.provider) throw Error('connection_changed')
            if (!isCliProvider(p.connection.provider)) {
              const submittedCanonical = connectionDestination(
                { provider: p.connection.provider, baseUrl: p.connection.baseUrl, apiKey: loaded.apiKey },
                Boolean(loaded.apiKey),
              )
              if (!sameCompatBaseUrl(p.connection.provider, submittedCanonical, loaded.connection.baseUrl)) {
                throw Error('connection_changed')
              }
            }
            apiKey = loaded.apiKey
            // P4R6-7 + P4R7-2: Synchronous guard invoked immediately before every paginated discovery fetch (zero awaits!).
            beforePage = () => {
              if (connections.credentialGeneration(connId) !== preCredGen) throw Error('connection_changed')
              const liveConn = connections.listConnections().find(c => c.id === connId)
              if (
                !liveConn ||
                liveConn.state !== 'active' ||
                liveConn.provider !== p.connection.provider ||
                liveConn.credential !== loaded.connection.credential ||
                !sameCompatBaseUrl(p.connection.provider, liveConn.baseUrl, loaded.connection.baseUrl)
              ) {
                throw Error('connection_changed')
              }
            }
          }
          const result = await probeProviderConnection(
            {
              provider: p.connection.provider,
              baseUrl: p.connection.baseUrl,
              apiKey,
              codexModels: this.codexModels ? (sig => this.codexModels!(sig ?? AbortSignal.timeout(15_000))) : undefined,
              claudeExecutable: this.claudeExecutable,
              beforePage,
            },
            this.shutdown,
          )
          return probeResultSchema.parse(result)
        })()
      }
      case 'providerConfigApply': {
        const p = providerConfigApplyParams.parse(params)
        return (async () => {
          // Reject duplicate key entries for the same connectionId (P4R2-7).
          const seenKeyIds = new Set<string>()
          for (const entry of p.keys) {
            if (seenKeyIds.has(entry.connectionId)) throw Error('invalid_request')
            seenKeyIds.add(entry.connectionId)
          }
          const textsToScreen: string[] = []
          for (const c of p.config.connections) {
            if (c.name) textsToScreen.push(c.name)
            if (c.baseUrl) textsToScreen.push(c.baseUrl)
          }
          for (const r of [
            p.config.routes.interaction,
            p.config.routes.schemaSuggestion,
            p.extractionRoutes?.fields,
            p.extractionRoutes?.reasoning,
          ]) {
            if (r?.modelId) textsToScreen.push(r.modelId)
          }
          if (p.config.extractionModels.fields) textsToScreen.push(p.config.extractionModels.fields)
          if (p.config.extractionModels.reasoning) textsToScreen.push(p.config.extractionModels.reasoning)
          for (const entry of p.keys) {
            if (entry.key && textsToScreen.some(t => t.includes(entry.key))) {
              throw Error('secret_in_message')
            }
          }
          if (await this.containsSensitiveInAsync(textsToScreen)) {
            throw Error('secret_in_message')
          }

          // Validate the saved preferences and the method they would produce for new work.
          const settingsIssues = extractionSettingsIssues(p.config.extractionSettings)
          if (settingsIssues.length > 0) throw Error('selection_invalid')
          if (p.config.extractionSettings.article) {
            if (!supportsDesktopArticlePins(p.config.extractionSettings.article)) {
              throw Error('selection_invalid')
            }
            const artActive = activeSettings(p.config.extractionSettings, 'ARTICLE')
            if (!supportedOptions('ARTICLE', { strategy: 'article', ...artActive })) {
              throw Error('selection_invalid')
            }
          }

          // Resolve fields & reasoning routes from explicit extractionRoutes or opaque extractionModels keys.
          // When extractionRoutes is omitted, an omitted extractionModels.<role> explicitly clears that route
          // (matching Studio's ModelsTab where deleting a role resets it to default/unset).
          const resolveExtractionRoute = (
            explicit: Route | null | undefined,
            opaqueKey: string | undefined,
          ): Route | null => {
            if (explicit !== undefined) return explicit
            if (opaqueKey !== undefined) {
              const decoded = this.decodeExtractionModelKey(opaqueKey)
              if (!decoded) throw Error('selection_invalid')
              return decoded
            }
            return null
          }
          const nextFields = resolveExtractionRoute(
            p.extractionRoutes?.fields,
            p.config.extractionModels.fields,
          )
          const nextReasoning = resolveExtractionRoute(
            p.extractionRoutes?.reasoning,
            p.config.extractionModels.reasoning,
          )

          const canonicalSettings = canonicalExtractionSettings(p.config.extractionSettings)
          const rawOcr = p.ocrModel ?? p.config.ingestionModels.ocr
          let nextOcrModel: OcrModel | undefined
          if (rawOcr != null) {
            const parsedOcr = ocrModelSchema.safeParse(rawOcr)
            if (!parsedOcr.success) throw Error('selection_invalid')
            nextOcrModel = parsedOcr.data
          }

          // Persist connections, routes, extractionSettings, and ocrModel in ONE atomic SQLite
          // transaction so post-commit keychain cleanup can never cause Apply to fail after
          // activation or leave preferences/pins out of sync (P4R2-8, P4R2-9, P4R3-11, P4R3-14).
          const applied = await connections.applyProviderConfig({
            connections: p.config.connections,
            routes: {
              interaction: p.config.routes.interaction,
              schemaSuggestion: p.config.routes.schemaSuggestion,
              fields: nextFields,
              reasoning: nextReasoning,
            },
            keys: p.keys,
            removedKeys: p.removedKeys,
            expectedConfigRevision: p.expectedConfigRevision,
            validatePlannedRoutes: plannedRoutes =>
              this.validateExtractionSettingsForRoutes(p.config.extractionSettings, plannedRoutes),
            onCommitInTx: () => {
              const upsert = this.q.db.prepare(
                'INSERT INTO preference(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              )
              upsert.run('extractionSettings', JSON.stringify(canonicalSettings))
              if (nextOcrModel) upsert.run('ocrModel', JSON.stringify(nextOcrModel))
              else this.q.db.prepare("DELETE FROM preference WHERE key='ocrModel'").run()
            },
          })

          // P4-2 + P4-14 + P4R2-2:
          // - Both changed and removed connections invalidate queued/running pins in place
          //   (purging raw key copies immediately while keeping invalidated tombstones so queued/
          //   running jobs fail closed with connection_changed and peer roles stay intact).
          // - Rename-only / settings-only applies with zero connection or route changes preserve pins cleanly.
          for (const id of applied.changedConnectionIds) {
            engine.invalidateConnectionPins(id)
          }
          for (const id of applied.removedConnectionIds) {
            engine.invalidateConnectionPins(id)
          }
          if (
            applied.changedConnectionIds.length > 0 ||
            applied.removedConnectionIds.length > 0 ||
            applied.changedRouteRoles.length > 0
          ) {
            this.clearPins()
          }

          const inventory = this.preparation?.inventory() ?? []
          return this.buildStudioModelConfig(inventory).config
        })()
      }
      case 'codexModels': {
        empty.parse(params)
        const timeout = AbortSignal.timeout(20_000)
        const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
        return this.codexModels ? this.codexModels(signal) : { status: 'not_installed', models: [] }
      }
      case 'codexAuthStatus':
        empty.parse(params)
        if (!this.codexAuth) return { state: 'not_installed' }
        return this.codexAuth.status().then(status => {
          if (
            status.state === 'authenticated' &&
            this.lastCodexAuthState !== null &&
            this.lastCodexAuthState !== 'authenticated'
          ) {
            this.onCodexAuthMutated()
          }
          this.lastCodexAuthState = status.state
          return status
        })
      case 'codexLoginStart':
        empty.parse(params)
        if (!this.codexAuth) throw Error('provider_unavailable')
        this.onCodexAuthMutated()
        this.lastCodexAuthState = 'pending'
        return this.codexAuth.startLogin()
      case 'codexLoginCancel':
        empty.parse(params)
        return this.codexAuth ? this.codexAuth.cancelLogin() : { cancelled: true }
      case 'codexLogout':
        empty.parse(params)
        this.onCodexAuthMutated()
        this.lastCodexAuthState = 'unauthenticated'
        return this.codexAuth ? this.codexAuth.logout() : { state: 'unauthenticated' }
      case 'codexRuntimeInstall': {
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        const p = z.strictObject({ offerId: z.string().min(1).max(200), confirmed: z.literal(true) }).parse(params)
        return this.codexRuntime.install(p)
      }
      case 'codexRuntimeCancel':
        empty.parse(params)
        return this.codexRuntime ? this.codexRuntime.cancel() : { cancelled: false }
      case 'codexRuntimeVerify':
        empty.parse(params)
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        return this.codexRuntime.verify(this.shutdown)
      case 'codexRuntimeRemove': {
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        const p = z.strictObject({ confirmed: z.literal(true) }).parse(params)
        if (this.hasActiveCodexJob() || this.codexAuth?.hasActiveLogin?.()) {
          throw Error('codex_runtime_busy')
        }
        return this.codexRuntime.remove(p)
      }
      case 'downloadWeights':
        if (!this.preparation) throw Error('invalid_request')
        if (Object.hasOwn(params, 'items')) return this.preparation.startBatch(params)
        return this.preparation.start(params)
      case 'cancelDownload':
        empty.parse(params)
        return this.preparation?.cancel()
      case 'verifyWeights': {
        if (!this.preparation) throw Error('invalid_request')
        if (this.active()) throw Error('download_busy')
        const { kind } = z.strictObject({ kind: componentKindSchema }).parse(params)
        return this.preparation.verify(kind, this.shutdown).catch(err => {
          if (this.closing && err instanceof Error && err.message === 'cancelled') return { kind, valid: false }
          throw err
        })
      }
      case 'deleteWeights': {
        if (!this.preparation) throw Error('invalid_request')
        if (this.active()) throw Error('download_busy')
        const { kind } = z.strictObject({ kind: componentKindSchema }).parse(params)
        return this.preparation.remove(kind)
      }
      case 'setPreferences':
        return this.savePreferences(setPreferencesSchema.parse(params))
      case 'weights': {
        const p = z.strictObject({ ocr: z.boolean(), ocrModel: ocrModelSchema.nullish() }).parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        return this.weights(p.ocr, ocrModel)
      }
      case 'keyring':
        empty.parse(params)
        return connections.availability()
      case 'addConnection': {
        return (async () => {
          const raw = isRecord(params) ? params : {}
          const nonUrlTexts = [
            typeof raw.name === 'string' ? raw.name : '',
            typeof raw.model === 'string' ? raw.model : '',
          ].filter(Boolean)
          const baseUrlText = typeof raw.baseUrl === 'string' ? raw.baseUrl : ''
          const submittedKey = typeof raw.apiKey === 'string' ? raw.apiKey : ''
          if (nonUrlTexts.some(t => this.containsSensitiveSync(t))) throw Error('secret_in_message')
          if (
            baseUrlText &&
            (connections.containsActiveSecret(baseUrlText) || Boolean(this.codexAuth?.containsAuthUrl?.(baseUrlText)))
          ) {
            throw Error('secret_in_message')
          }
          if (
            submittedKey &&
            (nonUrlTexts.some(t => t.includes(submittedKey)) || (baseUrlText && baseUrlText.includes(submittedKey)))
          ) {
            throw Error('secret_in_message')
          }
          const added = await connections.add(params as Spec)
          this.clearPins()
          return added
        })()
      }
      case 'reauthorize': {
        const p = z
          .union([
            z.strictObject({ target: pinnedTarget, apiKey: z.string() }),
            z.strictObject({
              connectionId: uuid,
              apiKey: z.string(),
              expectedProvider: providerKindSchema,
              expectedBaseUrl: z.string().nullable(),
            }),
          ])
          .parse(params)
        this.clearPins()
        if ('connectionId' in p) {
          return connections.reauthorizeConnection(p.connectionId, p.apiKey, {
            provider: p.expectedProvider,
            baseUrl: p.expectedBaseUrl,
          })
        }
        return connections.reauthorize(p.target, p.apiKey)
      }
      case 'assign': {
        const p = z
          .strictObject({
            chat: uuid.nullable().optional(),
            schema: uuid.nullable().optional(),
            extract: uuid.nullable().optional(),
            replaceSeparateReasoning: z.boolean().optional(),
            onlyIfUnset: z.array(z.enum(['chat', 'schema', 'extract'])).max(3).optional(),
          })
          .parse(params)
        const rolePatch: Partial<Record<'chat' | 'schema' | 'extract', string | null>> = {}
        if ('chat' in p) rolePatch.chat = p.chat ?? null
        if ('schema' in p) rolePatch.schema = p.schema ?? null
        if ('extract' in p) rolePatch.extract = p.extract ?? null
        return connections
          .assignSerialized(rolePatch, {
            replaceSeparateReasoning: p.replaceSeparateReasoning === true,
            ...(p.onlyIfUnset ? { onlyIfUnset: p.onlyIfUnset } : {}),
            validatePlannedRoutes: plannedRoutes =>
              this.validateExtractionSettingsForRoutes(this.readExtractionSettings(), plannedRoutes),
          })
          .then(() => {
            this.clearPins()
          })
      }
      case 'forget': {
        const { id } = byId.parse(params)
        return (async () => {
          try {
            await connections.forget(id)
            this.clearPins()
            engine.evictConnectionPins(id)
          } catch (error) {
            // Only evict pins if the SQLite revocation actually committed (e.g. state='revoked'
            // before an OS keychain error); never drop pins when revocation itself failed (#4).
            const live = connections.list().find(t => t.id === id)
            if (!live || live.credential === 'forgotten') {
              this.clearPins()
              engine.evictConnectionPins(id)
            }
            throw error
          }
        })()
      }
      case 'probe': {
        const { id } = byId.parse(params)
        const target = connections.list().find(t => t.id === id)
        if (!target) throw Error('connection_missing')
        const preCredGen = connections.credentialGeneration(target.id)
        return connections
          .load(target)
          .then(cfg => {
            // P4R4-2 + P4R7-1 + P4R7-2: Synchronous generation, active-state, auth-epoch, and live
            // snapshot verification invoked both immediately after load AND right before every HTTP
            // fetch (zero awaits!) or Claude CLI spawn so a queued Forget or external keychain
            // replacement can never dispatch a request with a revoked/replaced credential.
            const verifyProbeSync = () => {
              if (connections.credentialGeneration(target.id) !== preCredGen) {
                throw Error('connection_changed')
              }
              const live = connections.list().find(t => t.id === target.id)
              if (!live || !isDeepStrictEqual(live, target)) {
                throw Error('connection_changed')
              }
              if (
                cfg.codexAuthEpoch !== undefined &&
                connections.getCodexAuthEpoch() !== cfg.codexAuthEpoch
              ) {
                throw Error('connection_changed')
              }
              if (
                cfg.claudeAuthEpoch !== undefined &&
                connections.getClaudeAuthEpoch() !== cfg.claudeAuthEpoch
              ) {
                throw Error('connection_changed')
              }
              const snap = connections.snapshotConfig(target)
              if (!snap || !sameModelConfig(snap, cfg)) {
                throw Error('connection_changed')
              }
            }
            verifyProbeSync()
            const probeConfig: ModelConfig = {
              ...cfg,
              verifyBeforeDispatchSync: verifyProbeSync,
              ...(cfg.providerId === 'claude-code'
                ? {
                    claudeAccountPin: {
                      ...(cfg.claudeAccountPin ?? {}),
                      verifySync: verifyProbeSync,
                    },
                  }
                : {}),
            }
            return this.probe(probeConfig, async () => {
              verifyProbeSync()
              const fresh = await connections.load(target)
              verifyProbeSync()
              if (!sameModelConfig(fresh, cfg)) throw Error('connection_changed')
            })
          })
          .then(() => null)
      }
      case 'createProject': {
        const projectName = z.strictObject({ name }).parse(params).name
        return (async () => {
          if (await this.containsSensitiveInAsync([projectName])) throw Error('secret_in_message')
          return library.create(projectName)
        })()
      }
      case 'renameProject': {
        const p = byId.extend({ name }).parse(params)
        return (async () => {
          if (await this.containsSensitiveInAsync([p.name])) throw Error('secret_in_message')
          return library.rename(p.id, p.name)
        })()
      }
      case 'deleteProject': {
        const projectId = byId.parse(params).id
        if (engine.isProjectActive(projectId) || this.suggestions.busy(projectId)) throw Error('project_busy')
        return library.delete(projectId, () => {
          this.abortConversation(projectId)
          engine.pruneAdmissionPins()
        })
      }
      case 'deleteSourceDocument': {
        const { projectId, sourceDocumentId, stopExtractions } = sourceDocumentRefParams
          .extend({ stopExtractions: z.literal(true).optional() }).parse(params)
        return this.q.duringDocumentDeletion(sourceDocumentId, async () => {
          const scope = library.documentDeletionScope(projectId, sourceDocumentId)
          if (stopExtractions) {
            for (const id of this.suggestions.activeIds(projectId, sourceDocumentId)) this.stopSuggestion(projectId, id)
            await engine.stopForDocumentDeletion(projectId, sourceDocumentId)
          }
          if (engine.isDocumentActive(sourceDocumentId) || this.suggestions.busy(projectId, sourceDocumentId))
            throw Error('document_busy')
          library.deleteSourceDocument(projectId, sourceDocumentId, scope, () => {
            this.abortConversation(projectId, sourceDocumentId)
            engine.pruneAdmissionPins()
          })
          return null
        })
      }
      case 'selectProjectTemplate': {
        const p = z.strictObject({ projectId: uuid, extractionSchemaId: uuid }).parse(params)
        this.definitions.selectProjectTemplate(p.projectId, p.extractionSchemaId)
        return null
      }
      case 'toggleProjectPin': {
        const p = toggleProjectPinParams.parse(params)
        return this.batches.toggleProjectPin(p.projectId, p.pinned)
      }
      case 'queueSourceIngestions': {
        const p = queueSourceIngestionsParams.parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        return this.ingestions.queue(p.projectId, p.files, p.ocr, ocrModel)
      }
      case 'retrySourceIngestion': {
        const p = retrySourceIngestionParams.parse(params)
        return this.ingestions.retry(p.projectId, 'id' in p ? p.id : p.workflowId, p.settings)
      }
      case 'dismissSourceIngestion': {
        const p = sourceIngestionIdParams.parse(params)
        return this.ingestions.dismiss(p.projectId, 'id' in p ? p.id : p.workflowId)
      }
      case 'openBatchExtraction': {
        const p = openBatchExtractionParams.parse(params)
        this.consent(p.target, p.reasoningTarget)
        const distinctReasoning =
          p.reasoningTarget && !isDeepStrictEqual(p.reasoningTarget, p.target) ? p.reasoningTarget : undefined
        let pin: ReturnType<Workspace['consumeExtractPin']> | undefined
        if (p.extractToken !== undefined) {
          pin = this.consumeExtractPin(p.extractToken)
          this.validateExtractPinSync(pin, p.target, distinctReasoning)
        }
        const savedSettings = this.readExtractionSettings()
        const effectiveMethod =
          p.method !== undefined
            ? p.method
            : Object.keys(savedSettings).length > 0
              ? { models: null, settings: activeSettings(savedSettings, p.strategy) }
              : undefined
        const batchInput = {
          projectId: p.projectId,
          schemaRevisionId: p.schemaRevisionId,
          strategy: p.strategy,
          sourceDocumentIds: p.sourceDocumentIds,
          expectedSourceRevisionIds: p.expectedSourceRevisionIds,
          force: p.force,
          trial: p.trial,
          method: effectiveMethod,
          currentSettings: () => activeSettings(this.readExtractionSettings(), p.strategy),
          startPage: p.startPage,
          catalogConcurrency: p.catalogConcurrency,
          target: p.target,
          ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
        }
        // P4R5-2 + P4R6-1: Synchronously capture credential generations (for BOTH session & remembered
        // connections), session configs, & auth epochs BEFORE the first await so replacing ANY
        // participating credential while keychain load or Claude verification is pending can NEVER
        // silently admit the batch under the replacement credential!
        const preCredGens = this.captureCredentialGenerations([p.target, distinctReasoning], p.expectedCredentialGenerations)
        const preCodexEpoch = connections.getCodexAuthEpoch()
        const preClaudeEpoch = connections.getClaudeAuthEpoch()
        const preSessionFields = p.target.credential === 'session' ? connections.snapshotConfig(p.target) : undefined
        if (p.target.credential === 'session' && (!preSessionFields || !preSessionFields.apiKey)) {
          throw Error('credential_missing')
        }
        const preSessionReasoning =
          distinctReasoning?.credential === 'session' ? connections.snapshotConfig(distinctReasoning) : undefined
        if (distinctReasoning?.credential === 'session' && (!preSessionReasoning || !preSessionReasoning.apiKey)) {
          throw Error('credential_missing')
        }
        const needsClaude = p.target.provider === 'claude-code' || distinctReasoning?.provider === 'claude-code'
        const needsCodex = p.target.provider === 'codex-cli' || distinctReasoning?.provider === 'codex-cli'
        if (p.target.credential === 'remembered' || distinctReasoning?.credential === 'remembered' || needsClaude) {
          return (async () => {
            const initialConfig =
              p.target.credential === 'remembered' ? await connections.load(p.target) : preSessionFields
            const reasoningConfig =
              distinctReasoning?.credential === 'remembered'
                ? await connections.load(distinctReasoning)
                : preSessionReasoning
            if (needsClaude && connections.getClaudeAuthEpoch() !== preClaudeEpoch) throw Error('connection_changed')
            const claudeFp = needsClaude ? await this.resolveClaudeAccountFingerprint() : undefined
            const effectiveClaudeEpoch = needsClaude ? connections.getClaudeAuthEpoch() : preClaudeEpoch
            this.assertCredentialGenerations(preCredGens)
            this.consent(p.target, p.reasoningTarget)
            if (needsCodex && connections.getCodexAuthEpoch() !== preCodexEpoch) throw Error('connection_changed')
            if (preSessionFields) {
              const liveSessF = connections.snapshotConfig(p.target)
              if (!liveSessF || !sameModelConfig(liveSessF, preSessionFields)) throw Error('connection_changed')
            }
            if (distinctReasoning && preSessionReasoning) {
              const liveSessR = connections.snapshotConfig(distinctReasoning)
              if (!liveSessR || !sameModelConfig(liveSessR, preSessionReasoning)) throw Error('connection_changed')
            }
            if (pin) {
              this.validateExtractPinAfterLoad(pin, p.target, distinctReasoning, initialConfig, reasoningConfig, claudeFp)
            }
            return this.batches.openBatchExtraction(
              batchInput,
              initialConfig,
              pin?.codexAccountFingerprint,
              reasoningConfig,
              claudeFp ?? pin?.claudeAccountFingerprint,
              { codexAuthEpoch: preCodexEpoch, claudeAuthEpoch: effectiveClaudeEpoch },
            )
          })()
        }
        if (pin) {
          this.validateExtractPinAfterLoad(pin, p.target, distinctReasoning, preSessionFields, preSessionReasoning, undefined)
        }
        return this.batches.openBatchExtraction(
          batchInput,
          preSessionFields,
          pin?.codexAccountFingerprint,
          preSessionReasoning,
          undefined,
          { codexAuthEpoch: preCodexEpoch, claudeAuthEpoch: preClaudeEpoch },
        )
      }
      case 'exportBatch': {
        const p = exportBatchParams.parse(params)
        return this.batches
          .exportBatch({
            batchExtractionId: p.batchExtractionId,
            projectId: p.projectId,
            format: p.format,
            choices: p.choices,
            members: p.members,
            name: p.filename,
          })
          .then(payload => Buffer.from(payload.bytes).toString('base64'))
      }
      case 'importPDF': {
        const p = z
          .strictObject({
            projectId: uuid,
            path: z.string().min(1),
            ocr: z.boolean(),
            ocrModel: ocrModelSchema.nullish(),
            layout: sourceLayoutSchema.nullish(),
          })
          .parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        const layout = p.layout != null ? normalizeSourceLayout(p.layout) : undefined
        return this.ingestions.importFile(p.projectId, p.path, p.ocr, ocrModel, layout).then(visible)
      }
      case 'queueSourceReprocess':
      case 'reprocess': {
        const p = method === 'reprocess' && 'id' in params
          ? byId.extend({ ocr: z.boolean(), ocrModel: ocrModelSchema.nullish(), layout: sourceLayoutSchema.nullish() }).parse(params)
          : reprocessParams.parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        const options = { ocr: p.ocr, ocrModel, modelFromPreferences: p.ocrModel == null, layout: normalizeSourceLayout(p.layout) }
        if (method === 'queueSourceReprocess' && !('id' in p))
          return this.ingestions.queueReprocess({ ...p, ...options })
        // Old completion callers only supplied a source revision. Bind its owner and document here.
        const input = 'id' in p ? (() => {
          const prior = library.source(p.id)
          return { projectId: prior.projectId, sourceDocumentId: prior.documentId,
            expectedRepresentationId: prior.id, requestKey: randomUUID(), ...options }
        })() : { ...p, ...options }
        return this.ingestions.reprocess(input).then(source => ({ ...visible(source), revisionNumber: source.revisionNumber }))
      }
      case 'admit': {
        const { extractToken: rawExtractToken, ...admitInput } = params
        const extractToken = rawExtractToken !== undefined ? uuid.parse(rawExtractToken) : undefined
        this.consent(admitInput.target, admitInput.reasoningTarget)
        const target = pinnedTarget.parse(admitInput.target)
        const rawReasoning = admitInput.reasoningTarget !== undefined ? pinnedTarget.parse(admitInput.reasoningTarget) : undefined
        const distinctReasoning = rawReasoning && !isDeepStrictEqual(rawReasoning, target) ? rawReasoning : undefined
        let pin: ReturnType<Workspace['consumeExtractPin']> | undefined
        if (extractToken !== undefined) {
          pin = this.consumeExtractPin(extractToken)
          this.validateExtractPinSync(pin, target, distinctReasoning)
        }
        // Apply saved AdvancedTab extractionSettings when caller did not supply explicit methodSettings.
        let reqWithSettings = admitInput as Request
        if (reqWithSettings.methodSettings === undefined) {
          const savedSettings = this.readExtractionSettings()
          if (Object.keys(savedSettings).length > 0 && typeof reqWithSettings.schemaId === 'string') {
            try {
              const rev = library.schema(reqWithSettings.schemaId)
              const recScope = isRecord(rev.definition) ? rev.definition.recordScope : null
              if (recScope === 'document' || recScope === 'records') {
                const strat = recScope === 'records' ? 'CATALOG' : 'ARTICLE'
                reqWithSettings = { ...reqWithSettings, methodSettings: activeSettings(savedSettings, strat) }
              }
            } catch { /* Engine.admit validates schemaId */ }
          }
        }
        // P4R5-2 + P4R6-1: Synchronously capture credential generations (for BOTH session & remembered
        // connections), session configs, & auth epochs BEFORE the first await so replacing ANY
        // participating credential while keychain load or Claude verification is pending can NEVER
        // silently admit the job under the replacement credential!
        const preCredGens = this.captureCredentialGenerations([target, distinctReasoning])
        const preCodexEpoch = connections.getCodexAuthEpoch()
        const preClaudeEpoch = connections.getClaudeAuthEpoch()
        const preSessionFields = target.credential === 'session' ? connections.snapshotConfig(target) : undefined
        if (target.credential === 'session' && (!preSessionFields || !preSessionFields.apiKey)) {
          throw Error('credential_missing')
        }
        const preSessionReasoning =
          distinctReasoning?.credential === 'session' ? connections.snapshotConfig(distinctReasoning) : undefined
        if (distinctReasoning?.credential === 'session' && (!preSessionReasoning || !preSessionReasoning.apiKey)) {
          throw Error('credential_missing')
        }
        const needsClaude = target.provider === 'claude-code' || distinctReasoning?.provider === 'claude-code'
        const needsCodex = target.provider === 'codex-cli' || distinctReasoning?.provider === 'codex-cli'
        if (target.credential === 'remembered' || distinctReasoning?.credential === 'remembered' || needsClaude) {
          return (async () => {
            // Never swallow keychain load failures: admitting an unpinned remembered-key job would
            // let a replacement credential be adopted silently once another queued job finishes.
            const initialConfig =
              target.credential === 'remembered' ? await connections.load(target) : preSessionFields
            const reasoningConfig =
              distinctReasoning?.credential === 'remembered'
                ? await connections.load(distinctReasoning)
                : preSessionReasoning
            if (needsClaude && connections.getClaudeAuthEpoch() !== preClaudeEpoch) throw Error('connection_changed')
            const claudeFp = needsClaude ? await this.resolveClaudeAccountFingerprint() : undefined
            const effectiveClaudeEpoch = needsClaude ? connections.getClaudeAuthEpoch() : preClaudeEpoch
            this.assertCredentialGenerations(preCredGens)
            this.consent(admitInput.target, admitInput.reasoningTarget)
            if (needsCodex && connections.getCodexAuthEpoch() !== preCodexEpoch) throw Error('connection_changed')
            if (preSessionFields) {
              const liveSessF = connections.snapshotConfig(target)
              if (!liveSessF || !sameModelConfig(liveSessF, preSessionFields)) throw Error('connection_changed')
            }
            if (distinctReasoning && preSessionReasoning) {
              const liveSessR = connections.snapshotConfig(distinctReasoning)
              if (!liveSessR || !sameModelConfig(liveSessR, preSessionReasoning)) throw Error('connection_changed')
            }
            if (pin) {
              this.validateExtractPinAfterLoad(pin, target, distinctReasoning, initialConfig, reasoningConfig, claudeFp)
            }
            return engine
              .admit(
                reqWithSettings,
                initialConfig,
                pin?.codexAccountFingerprint,
                reasoningConfig,
                claudeFp ?? pin?.claudeAccountFingerprint,
                { codexAuthEpoch: preCodexEpoch, claudeAuthEpoch: effectiveClaudeEpoch },
              )
              .map(job => job.id)
          })()
        }
        if (pin) {
          this.validateExtractPinAfterLoad(pin, target, distinctReasoning, preSessionFields, preSessionReasoning, undefined)
        }
        return engine
          .admit(
            reqWithSettings,
            preSessionFields,
            pin?.codexAccountFingerprint,
            preSessionReasoning,
            undefined,
            { codexAuthEpoch: preCodexEpoch, claudeAuthEpoch: preClaudeEpoch },
          )
          .map(job => job.id)
      }
      case 'control': {
        const p = byId.extend({ intent: z.enum(['PAUSE', 'STOP']) }).parse(params)
        return engine.control(p.id, p.intent)
      }
      case 'resume': {
        const p = byId.extend({
          confirmedUnknown: z.boolean(),
          target: pinnedTarget.optional(),
          reasoningTarget: pinnedTarget.optional(),
          confirmedOriginalTarget: z.boolean().optional(),
          cleanRestart: z.boolean().optional(),
          expectedSelectionId: z.string().min(1).max(128).optional(),
          expectedControlVersion: revision.optional(),
        }).parse(params)
        if ((p.target || p.reasoningTarget) && p.confirmedOriginalTarget) throw Error('invalid_request')
        if (p.cleanRestart && !p.target && !p.reasoningTarget) throw Error('invalid_request')
        // P4R2-1: confirmedOriginalTarget MUST pin both selectionId and controlVersion so a
        // concurrent stageSelection/adoptSelection cannot silently redirect resume onto a new target.
        if (
          p.confirmedOriginalTarget === true &&
          (p.expectedSelectionId === undefined || p.expectedControlVersion === undefined)
        ) {
          throw Error('control_conflict')
        }
        const checkResumeTargets = (
          pinSelectionId?: string,
          pinControlVersion?: number,
        ): { fields: Target; reasoning?: Target; historical: boolean; selectionId: string; controlVersion: number } => {
          let job: Job
          try { job = this.q.get(p.id) }
          catch { throw Error('unknown_extraction') }
          const expectedSel = p.expectedSelectionId ?? pinSelectionId
          const expectedCtrl = p.expectedControlVersion ?? pinControlVersion
          if (expectedSel !== undefined && job.inputs.selectionId !== expectedSel) {
            throw Error('control_conflict')
          }
          if (expectedCtrl !== undefined && job.controlVersion !== expectedCtrl) {
            throw Error('control_conflict')
          }
          const jobFields = normalizeLegacyTarget(job.inputs.target)
          const jobReasoning = normalizeLegacyTarget(job.inputs.reasoningTarget)
          if (p.target || p.reasoningTarget) {
            const effectiveFields = p.target ?? jobFields
            if (!effectiveFields) throw Error('connection_changed')
            const effectiveReasoning = p.reasoningTarget ?? (p.target ? undefined : jobReasoning)
            this.consent(effectiveFields, effectiveReasoning)
            const distinct =
              effectiveReasoning && !isDeepStrictEqual(effectiveReasoning, effectiveFields)
                ? effectiveReasoning
                : undefined
            return {
              fields: effectiveFields,
              reasoning: distinct,
              historical: false,
              selectionId: job.inputs.selectionId,
              controlVersion: job.controlVersion,
            }
          }
          const currentFields = connections.effectiveRouteTarget('fields')
          const currentReasoning = connections.effectiveRouteTarget('reasoning')
          const fieldsMatchesLive = sameCompatTarget(currentFields, jobFields)
          const reasoningMatchesLive = jobReasoning
            ? sameCompatTarget(currentReasoning, jobReasoning)
            : !currentReasoning || sameCompatTarget(currentReasoning, currentFields)
          const activeConnMatch = (t: Target | undefined) => {
            if (!t) return false
            return connections.listConnections().some(
              c =>
                c.state === 'active' &&
                c.id === t.id &&
                c.provider === t.provider &&
                sameCompatBaseUrl(c.provider, c.baseUrl, t.baseUrl) &&
                c.credential === t.credential,
            )
          }
          if (!fieldsMatchesLive || !reasoningMatchesLive) {
            const bothActive = activeConnMatch(jobFields) && (!jobReasoning || activeConnMatch(jobReasoning))
            if (!bothActive || p.confirmedOriginalTarget !== true) {
              throw Error('connection_changed')
            }
          }
          if (!jobFields) throw Error('connection_changed')
          return {
            fields: jobFields,
            reasoning: jobReasoning && !sameCompatTarget(jobReasoning, jobFields) ? jobReasoning : undefined,
            historical: !fieldsMatchesLive || !reasoningMatchesLive,
            selectionId: job.inputs.selectionId,
            controlVersion: job.controlVersion,
          }
        }
        const effective = checkResumeTargets()
        const preCredGens = this.captureCredentialGenerations([effective.fields, effective.reasoning])
        const preCodexEpoch = connections.getCodexAuthEpoch()
        const preClaudeEpoch = connections.getClaudeAuthEpoch()
        const loadOpts = { allowHistoricalTarget: effective.historical }
        const preSessionFields =
          effective.fields.credential === 'session'
            ? connections.snapshotConfig(effective.fields, loadOpts)
            : undefined
        if (effective.fields.credential === 'session' && (!preSessionFields || !preSessionFields.apiKey)) {
          throw Error('credential_missing')
        }
        const preSessionReasoning =
          effective.reasoning?.credential === 'session'
            ? connections.snapshotConfig(effective.reasoning, loadOpts)
            : undefined
        if (effective.reasoning?.credential === 'session' && (!preSessionReasoning || !preSessionReasoning.apiKey)) {
          throw Error('credential_missing')
        }
        const resumeOpts = {
          expectedSelectionId: p.expectedSelectionId ?? effective.selectionId,
          expectedControlVersion: p.expectedControlVersion ?? effective.controlVersion,
          codexAuthEpoch: preCodexEpoch,
          claudeAuthEpoch: preClaudeEpoch,
          ...(p.cleanRestart ? { cleanRestart: true } : {}),
        }
        const needsClaude =
          effective.fields.provider === 'claude-code' || effective.reasoning?.provider === 'claude-code'
        const needsCodex =
          effective.fields.provider === 'codex-cli' || effective.reasoning?.provider === 'codex-cli'
        if (
          effective.fields.credential === 'remembered' ||
          effective.reasoning?.credential === 'remembered' ||
          needsClaude
        ) {
          return (async () => {
            const initialConfig =
              effective.fields.credential === 'remembered'
                ? await connections.load(effective.fields, loadOpts)
                : preSessionFields
            const reasoningConfig =
              effective.reasoning?.credential === 'remembered'
                ? await connections.load(effective.reasoning, loadOpts)
                : preSessionReasoning
            if (needsClaude && connections.getClaudeAuthEpoch() !== preClaudeEpoch) throw Error('connection_changed')
            const claudeFp = needsClaude ? await this.resolveClaudeAccountFingerprint() : undefined
            const effectiveClaudeEpoch = needsClaude ? connections.getClaudeAuthEpoch() : preClaudeEpoch
            this.assertCredentialGenerations(preCredGens)
            checkResumeTargets(effective.selectionId, effective.controlVersion)
            if (needsCodex && connections.getCodexAuthEpoch() !== preCodexEpoch) throw Error('connection_changed')
            if (preSessionFields) {
              const liveSessF = connections.snapshotConfig(effective.fields, loadOpts)
              if (!liveSessF || !sameModelConfig(liveSessF, preSessionFields)) throw Error('connection_changed')
            }
            if (effective.reasoning && preSessionReasoning) {
              const liveSessR = connections.snapshotConfig(effective.reasoning, loadOpts)
              if (!liveSessR || !sameModelConfig(liveSessR, preSessionReasoning)) throw Error('connection_changed')
            }
            return engine.resume(
              p.id,
              p.confirmedUnknown,
              p.target,
              initialConfig,
              p.reasoningTarget,
              reasoningConfig,
              claudeFp,
              { ...resumeOpts, claudeAuthEpoch: effectiveClaudeEpoch },
            )
          })()
        }
        return engine.resume(
          p.id,
          p.confirmedUnknown,
          p.target,
          preSessionFields,
          p.reasoningTarget,
          preSessionReasoning,
          undefined,
          resumeOpts,
        )
      }
      case 'resumeBatch': {
        const p = resumeBatchParams.parse(params)
        type ResumeBatchResult =
          | { id: string; documentId: string; ok: true }
          | { id?: string; documentId?: string; ok: false; code: string; message: string }
        const mapBatchError = (error: unknown): { code: string; message: string } => {
          const code = ipcErrorCode(error) ?? 'unexpected_error'
          return { code, message: code }
        }
        const activeConnMatch = (t: Target | undefined) => {
          if (!t) return false
          return connections.listConnections().some(
            c =>
              c.state === 'active' &&
              c.id === t.id &&
              c.provider === t.provider &&
              sameCompatBaseUrl(c.provider, c.baseUrl, t.baseUrl) &&
              c.credential === t.credential,
          )
        }
        const resolveJobAndDoc = (
          item: z.infer<typeof resumeBatchItemParams>,
        ): { job: Job; documentId: string } => {
          let jobId = item.id
          if (!jobId && item.documentId) {
            const row = this.q.db
              .prepare(
                'SELECT j.id FROM job j JOIN source_revision r ON r.id=j.source WHERE r.documentId=? ORDER BY j.rowid DESC LIMIT 1',
              )
              .get(item.documentId) as { id?: string } | undefined
            if (!row?.id) throw Error('unknown_extraction')
            jobId = String(row.id)
          }
          let job: Job
          try { job = this.q.get(jobId!) }
          catch { throw Error('unknown_extraction') }
          const docRow = this.q.db
            .prepare('SELECT documentId FROM source_revision WHERE id=?')
            .get(job.inputs.sourceRevisionId) as { documentId?: string } | undefined
          const documentId = String(docRow?.documentId ?? item.documentId ?? job.inputs.documentId ?? '')
          if (item.documentId && documentId && documentId !== item.documentId) {
            throw Error('unknown_extraction')
          }
          return { job, documentId }
        }
        const checkItemTargets = (
          item: z.infer<typeof resumeBatchItemParams>,
          jobId: string,
          pinSelectionId?: string,
          pinControlVersion?: number,
        ): {
          fields: Target
          reasoning?: Target
          historical: boolean
          selectionId: string
          controlVersion: number
          explicitReasoning?: Target
        } => {
          const explicitReasoning = item.reasoningTarget ?? undefined
          if ((item.target || explicitReasoning) && item.confirmedOriginalTarget) throw Error('invalid_request')
          if (item.cleanRestart && !item.target && !explicitReasoning) throw Error('invalid_request')
          if (
            item.confirmedOriginalTarget === true &&
            (item.expectedSelectionId === undefined || item.expectedControlVersion === undefined)
          ) {
            throw Error('control_conflict')
          }
          let job: Job
          try { job = this.q.get(jobId) }
          catch { throw Error('unknown_extraction') }
          const expectedSel = item.expectedSelectionId ?? pinSelectionId
          const expectedCtrl = item.expectedControlVersion ?? pinControlVersion
          if (expectedSel !== undefined && job.inputs.selectionId !== expectedSel) {
            throw Error('control_conflict')
          }
          if (expectedCtrl !== undefined && job.controlVersion !== expectedCtrl) {
            throw Error('control_conflict')
          }
          const jobFields = normalizeLegacyTarget(job.inputs.target)
          const jobReasoning = normalizeLegacyTarget(job.inputs.reasoningTarget)
          if (item.target || explicitReasoning) {
            const effectiveFields = item.target ?? jobFields
            if (!effectiveFields) throw Error('connection_changed')
            const effectiveReasoning = explicitReasoning ?? (item.target ? undefined : jobReasoning)
            this.consent(effectiveFields, effectiveReasoning)
            const distinct =
              effectiveReasoning && !isDeepStrictEqual(effectiveReasoning, effectiveFields)
                ? effectiveReasoning
                : undefined
            return {
              fields: effectiveFields,
              reasoning: distinct,
              historical: false,
              selectionId: job.inputs.selectionId,
              controlVersion: job.controlVersion,
              explicitReasoning,
            }
          }
          const currentFields = connections.effectiveRouteTarget('fields')
          const currentReasoning = connections.effectiveRouteTarget('reasoning')
          const fieldsMatchesLive = sameCompatTarget(currentFields, jobFields)
          const reasoningMatchesLive = jobReasoning
            ? sameCompatTarget(currentReasoning, jobReasoning)
            : !currentReasoning || sameCompatTarget(currentReasoning, currentFields)
          if (!fieldsMatchesLive || !reasoningMatchesLive) {
            const bothActive = activeConnMatch(jobFields) && (!jobReasoning || activeConnMatch(jobReasoning))
            if (!bothActive || item.confirmedOriginalTarget !== true) {
              throw Error('connection_changed')
            }
          }
          if (!jobFields) throw Error('connection_changed')
          return {
            fields: jobFields,
            reasoning: jobReasoning && !sameCompatTarget(jobReasoning, jobFields) ? jobReasoning : undefined,
            historical: !fieldsMatchesLive || !reasoningMatchesLive,
            selectionId: job.inputs.selectionId,
            controlVersion: job.controlVersion,
            explicitReasoning: undefined,
          }
        }
        return (async () => {
          type PreparedItem =
            | {
                kind: 'ready'
                index: number
                item: z.infer<typeof resumeBatchItemParams>
                jobId: string
                documentId: string
                effective: ReturnType<typeof checkItemTargets>
              }
            | { kind: 'failed'; index: number; result: ResumeBatchResult }
          const prepared: PreparedItem[] = p.items.map((item, index) => {
            let resolvedJobId = item.id
            let resolvedDocId = item.documentId
            try {
              const { job, documentId } = resolveJobAndDoc(item)
              resolvedJobId = job.id
              resolvedDocId = documentId || item.documentId
              const effective = checkItemTargets(item, job.id)
              return { kind: 'ready', index, item, jobId: job.id, documentId: resolvedDocId ?? '', effective }
            } catch (error) {
              const mapped = mapBatchError(error)
              return {
                kind: 'failed',
                index,
                result: {
                  ...(resolvedJobId ? { id: resolvedJobId } : {}),
                  ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
                  ok: false,
                  ...mapped,
                },
              }
            }
          })

          // P4R2-4 + P4R3-5: Capture ONE canonical credential identity per connectionId across ALL
          // members and ALL roles (both session AND remembered credentials, independent of modelId)
          // BEFORE ANY slow auth await or member dispatch so mid-batch key replacement can never
          // split one batch across two accounts! Synchronous session/none credentials are captured
          // first with zero awaits.
          type BatchConnIdentity = {
            provider: ProviderKind
            baseUrl: string
            credential: Target['credential']
            apiKey?: string
          }
          const batchCredByConnId = new Map<string, BatchConnIdentity>()
          const batchConnError = new Map<string, unknown>()
          const recordConnIdentity = (t: Target, identity: BatchConnIdentity) => {
            const existing = batchCredByConnId.get(t.id)
            if (existing) {
              if (
                existing.provider !== identity.provider ||
                !sameCompatBaseUrl(existing.provider, existing.baseUrl, identity.baseUrl) ||
                existing.credential !== identity.credential ||
                existing.apiKey !== identity.apiKey
              ) {
                throw Error('connection_changed')
              }
            } else {
              batchCredByConnId.set(t.id, identity)
            }
          }
          const captureSyncConnCredential = (t: Target, allowHistorical: boolean) => {
            if (t.credential === 'remembered' || batchConnError.has(t.id)) return
            try {
              if (t.credential === 'session') {
                const snap = connections.snapshotConfig(t, { allowHistoricalTarget: allowHistorical })
                if (!snap || !snap.apiKey) throw Error('credential_missing')
                recordConnIdentity(t, {
                  provider: snap.providerId,
                  baseUrl: snap.baseUrl,
                  credential: 'session',
                  apiKey: snap.apiKey,
                })
              } else {
                recordConnIdentity(t, { provider: t.provider, baseUrl: t.baseUrl, credential: t.credential })
              }
            } catch (error) {
              batchConnError.set(t.id, error)
            }
          }
          const captureRememberedConnCredential = async (t: Target, allowHistorical: boolean) => {
            if (t.credential !== 'remembered' || batchConnError.has(t.id)) return
            try {
              const loaded = await connections.load(t, { allowHistoricalTarget: allowHistorical })
              recordConnIdentity(t, {
                provider: loaded.providerId,
                baseUrl: loaded.baseUrl,
                credential: 'remembered',
                apiKey: loaded.apiKey,
              })
            } catch (error) {
              batchConnError.set(t.id, error)
            }
          }
          const batchCodexEpoch = connections.getCodexAuthEpoch()
          const preBatchClaudeEpoch = connections.getClaudeAuthEpoch()
          // P4R6-1: Synchronously capture per-connection credential generations across ALL participating
          // members (both session & remembered) BEFORE the first async load so mid-flight replacements abort!
          const batchCredGens = new Map<string, number>()
          for (const entry of prepared) {
            if (entry.kind !== 'ready') continue
            batchCredGens.set(entry.effective.fields.id, connections.credentialGeneration(entry.effective.fields.id))
            if (entry.effective.reasoning) {
              batchCredGens.set(
                entry.effective.reasoning.id,
                connections.credentialGeneration(entry.effective.reasoning.id),
              )
            }
            captureSyncConnCredential(entry.effective.fields, entry.effective.historical)
            if (entry.effective.reasoning) {
              captureSyncConnCredential(entry.effective.reasoning, entry.effective.historical)
            }
          }
          for (const entry of prepared) {
            if (entry.kind !== 'ready') continue
            await captureRememberedConnCredential(entry.effective.fields, entry.effective.historical)
            if (entry.effective.reasoning) {
              await captureRememberedConnCredential(entry.effective.reasoning, entry.effective.historical)
            }
          }

          // Resolve ONE shared batch-level auth context up front before resuming ANY member (P4R2-4, P4R5-2).
          const anyClaude = prepared.some(
            e =>
              e.kind === 'ready' &&
              (e.effective.fields.provider === 'claude-code' || e.effective.reasoning?.provider === 'claude-code'),
          )
          const sharedCodexAccountPin: { fingerprint?: string } = {}
          let batchClaudeFp: string | undefined
          let batchClaudeEpoch: number | undefined
          let batchClaudeError: unknown
          let sharedClaudeAccountPin: { fingerprint?: string } | undefined
          if (anyClaude) {
            try {
              if (connections.getClaudeAuthEpoch() !== preBatchClaudeEpoch) {
                throw Error('connection_changed')
              }
              batchClaudeFp = await this.resolveClaudeAccountFingerprint()
              batchClaudeEpoch = connections.getClaudeAuthEpoch()
              sharedClaudeAccountPin = { fingerprint: batchClaudeFp }
            } catch (error) {
              batchClaudeError = error
            }
          }

          const verifyMemberTargetConfig = async (
            t: Target,
            allowHistorical: boolean,
          ): Promise<ModelConfig | undefined> => {
            if (batchConnError.has(t.id)) throw batchConnError.get(t.id)
            const expectedGen = batchCredGens.get(t.id)
            if (expectedGen === undefined || connections.credentialGeneration(t.id) !== expectedGen) {
              throw Error('connection_changed')
            }
            const pinned = batchCredByConnId.get(t.id)
            if (!pinned) throw Error('connection_changed')
            const loadOpts = { allowHistoricalTarget: allowHistorical }
            if (t.credential === 'remembered') {
              const fresh = await connections.load(t, loadOpts)
              if (
                fresh.providerId !== pinned.provider ||
                !sameCompatBaseUrl(fresh.providerId, fresh.baseUrl, pinned.baseUrl) ||
                fresh.apiKey !== pinned.apiKey
              ) {
                throw Error('connection_changed')
              }
              return fresh
            }
            if (t.credential === 'session') {
              const snap = connections.snapshotConfig(t, loadOpts)
              if (
                !snap ||
                !snap.apiKey ||
                snap.providerId !== pinned.provider ||
                !sameCompatBaseUrl(snap.providerId, snap.baseUrl, pinned.baseUrl) ||
                snap.apiKey !== pinned.apiKey
              ) {
                throw Error('connection_changed')
              }
              return snap
            }
            if (t.provider !== pinned.provider || !sameCompatBaseUrl(t.provider, t.baseUrl, pinned.baseUrl)) {
              throw Error('connection_changed')
            }
            return undefined
          }

          const results: ResumeBatchResult[] = new Array(p.items.length)
          for (const entry of prepared) {
            if (entry.kind === 'failed') {
              results[entry.index] = entry.result
              continue
            }
            try {
              const { item, jobId, documentId, effective } = entry
              const needsClaude =
                effective.fields.provider === 'claude-code' || effective.reasoning?.provider === 'claude-code'
              const needsCodex =
                effective.fields.provider === 'codex-cli' || effective.reasoning?.provider === 'codex-cli'
              if (needsClaude) {
                if (!batchClaudeFp || !sharedClaudeAccountPin || batchClaudeEpoch === undefined) {
                  throw batchClaudeError ?? Error('provider_unavailable')
                }
                const liveClaudeFp = await this.resolveClaudeAccountFingerprint()
                if (liveClaudeFp !== batchClaudeFp || connections.getClaudeAuthEpoch() !== batchClaudeEpoch) {
                  throw Error('connection_changed')
                }
              }
              if (needsCodex && connections.getCodexAuthEpoch() !== batchCodexEpoch) {
                throw Error('connection_changed')
              }
              const initialConfig = await verifyMemberTargetConfig(effective.fields, effective.historical)
              const reasoningConfig = effective.reasoning
                ? await verifyMemberTargetConfig(effective.reasoning, effective.historical)
                : undefined
              checkItemTargets(item, jobId, effective.selectionId, effective.controlVersion)
              // P4R7-7: Final synchronous verification of BOTH participating credential generations,
              // live snapshots, and CLI auth epochs IMMEDIATELY before `engine.resume()` (zero awaits!)
              // so a Fields credential rotation committing while Reasoning verifies can never clear
              // unknown outcomes or commit a clean-restart selection.
              const verifyMemberTargetSync = (t: Target, loaded: ModelConfig | undefined) => {
                const expectedGen = batchCredGens.get(t.id)
                if (expectedGen === undefined || connections.credentialGeneration(t.id) !== expectedGen) {
                  throw Error('connection_changed')
                }
                const pinned = batchCredByConnId.get(t.id)
                if (!pinned) throw Error('connection_changed')
                const snap = connections.snapshotConfig(t, { allowHistoricalTarget: effective.historical })
                if (!snap) throw Error('connection_changed')
                if (
                  snap.providerId !== pinned.provider ||
                  !sameCompatBaseUrl(snap.providerId, snap.baseUrl, pinned.baseUrl)
                ) {
                  throw Error('connection_changed')
                }
                if (t.credential === 'session' || t.credential === 'remembered') {
                  if (!snap.apiKey || snap.apiKey !== pinned.apiKey) throw Error('connection_changed')
                  if (loaded && !sameModelConfig(snap, loaded)) throw Error('connection_changed')
                }
              }
              verifyMemberTargetSync(effective.fields, initialConfig)
              if (effective.reasoning) {
                verifyMemberTargetSync(effective.reasoning, reasoningConfig)
              }
              if (
                needsClaude &&
                (batchClaudeEpoch === undefined || connections.getClaudeAuthEpoch() !== batchClaudeEpoch)
              ) {
                throw Error('connection_changed')
              }
              if (needsCodex && connections.getCodexAuthEpoch() !== batchCodexEpoch) {
                throw Error('connection_changed')
              }
              const confirmedUnknown = item.confirmedUnknown ?? item.confirmUnknownCalls ?? false
              engine.resume(
                jobId,
                confirmedUnknown,
                item.target,
                initialConfig,
                effective.explicitReasoning,
                reasoningConfig,
                needsClaude ? batchClaudeFp : undefined,
                {
                  expectedSelectionId: item.expectedSelectionId ?? effective.selectionId,
                  expectedControlVersion: item.expectedControlVersion ?? effective.controlVersion,
                  ...(item.cleanRestart ? { cleanRestart: true } : {}),
                  ...(needsClaude
                    ? { sharedClaudeAccountPin, claudeAuthEpoch: batchClaudeEpoch }
                    : {}),
                  ...(needsCodex
                    ? { sharedCodexAccountPin, codexAuthEpoch: batchCodexEpoch }
                    : {}),
                },
              )
              results[entry.index] = { id: jobId, documentId, ok: true }
            } catch (error) {
              const mapped = mapBatchError(error)
              results[entry.index] = {
                id: entry.jobId,
                ...(entry.documentId ? { documentId: entry.documentId } : {}),
                ok: false,
                ...mapped,
              }
            }
          }
          return { results }
        })()
      }
      case 'decide': {
        const p = pair.extend({ valueId: z.string().min(1), decision: z.unknown() }).parse(params)
        return (async () => {
          if (await this.containsSecretInDecision(p.decision)) throw Error('secret_in_message')
          let omitSourceContext = false
          let omitCandidate = false
          const targetValue = this.durable.snapshotValue(p.id, p.version, p.valueId)
          if (targetValue) {
            const candidateStrings: string[] = []
            collectValueStrings(targetValue.value.modelValue, candidateStrings)
            collectValueStrings(targetValue.value.evidence, candidateStrings)
            if (await this.containsSensitiveInAsync(candidateStrings)) {
              omitSourceContext = true
            }
            const nodeStrings: string[] = []
            collectValueStrings(targetValue.value.node, nodeStrings)
            if (await this.containsSensitiveInAsync(nodeStrings)) {
              omitCandidate = true
            }
          }
          return this.display(
            p.id,
            reviews.decide(p.id, p.version, p.revision, p.valueId, p.decision as Decision, {
              omitSourceContext,
              omitCandidate,
            }),
          )
        })()
      }
      case 'durableCommand': {
        const p = durableCommandParams.parse(params)
        if ((p.target || p.reasoningTarget) && p.confirmedOriginalTarget) throw Error('invalid_request')
        const cmd = { id: p.commandId, expectedVersion: p.expectedVersion, action: p.action }
        // If this commandId was already recorded, return its idempotent receipt without re-checking live target.
        const existingCmd = this.q.db.prepare('SELECT 1 FROM command WHERE id=?').get(p.commandId)
        if (existingCmd || (p.action !== 'resume' && p.action !== 'retry')) {
          return engine.durableCommand(p.id, cmd, { confirmedUnknown: p.confirmedUnknown })
        }
        const checkResumeTargets = (
          pinSelectionId?: string,
        ): { fields: Target; reasoning?: Target; historical: boolean; selectionId: string } => {
          let job: Job
          try { job = this.q.get(p.id) }
          catch { throw Error('unknown_extraction') }
          if (job.controlVersion !== p.expectedVersion) {
            throw Error('control_conflict')
          }
          const expectedSel = p.expectedSelectionId ?? pinSelectionId
          if (expectedSel !== undefined && job.inputs.selectionId !== expectedSel) {
            throw Error('control_conflict')
          }
          const jobFields = normalizeLegacyTarget(job.inputs.target)
          const jobReasoning = normalizeLegacyTarget(job.inputs.reasoningTarget)
          if (p.target || p.reasoningTarget) {
            if (p.target && !sameCompatTarget(p.target, jobFields)) throw Error('invalid_request')
            if (p.reasoningTarget && !sameCompatTarget(p.reasoningTarget, jobReasoning)) {
              throw Error('invalid_request')
            }
            const effectiveFields = p.target ?? jobFields
            if (!effectiveFields) throw Error('connection_changed')
            const effectiveReasoning = p.reasoningTarget ?? jobReasoning
            this.consent(effectiveFields, effectiveReasoning)
            const distinct =
              effectiveReasoning && !sameCompatTarget(effectiveReasoning, effectiveFields)
                ? effectiveReasoning
                : undefined
            return { fields: effectiveFields, reasoning: distinct, historical: false, selectionId: job.inputs.selectionId }
          }
          const currentFields = connections.effectiveRouteTarget('fields')
          const currentReasoning = connections.effectiveRouteTarget('reasoning')
          const fieldsMatchesLive = sameCompatTarget(currentFields, jobFields)
          const reasoningMatchesLive = jobReasoning
            ? sameCompatTarget(currentReasoning, jobReasoning)
            : !currentReasoning || sameCompatTarget(currentReasoning, currentFields)
          const activeConnMatch = (t: Target | undefined) => {
            if (!t) return false
            return connections.listConnections().some(
              c =>
                c.state === 'active' &&
                c.id === t.id &&
                c.provider === t.provider &&
                sameCompatBaseUrl(c.provider, c.baseUrl, t.baseUrl) &&
                c.credential === t.credential,
            )
          }
          if (!fieldsMatchesLive || !reasoningMatchesLive) {
            const bothActive = activeConnMatch(jobFields) && (!jobReasoning || activeConnMatch(jobReasoning))
            if (!bothActive || p.confirmedOriginalTarget !== true) {
              throw Error('connection_changed')
            }
          }
          if (!jobFields) throw Error('connection_changed')
          return {
            fields: jobFields,
            reasoning: jobReasoning && !sameCompatTarget(jobReasoning, jobFields) ? jobReasoning : undefined,
            historical: !fieldsMatchesLive || !reasoningMatchesLive,
            selectionId: job.inputs.selectionId,
          }
        }
        const effective = checkResumeTargets()
        const preCredGens = this.captureCredentialGenerations([effective.fields, effective.reasoning])
        const preCodexEpoch = connections.getCodexAuthEpoch()
        const preClaudeEpoch = connections.getClaudeAuthEpoch()
        const loadOpts = { allowHistoricalTarget: effective.historical }
        const preSessionFields =
          effective.fields.credential === 'session'
            ? connections.snapshotConfig(effective.fields, loadOpts)
            : undefined
        if (effective.fields.credential === 'session' && (!preSessionFields || !preSessionFields.apiKey)) {
          throw Error('credential_missing')
        }
        const preSessionReasoning =
          effective.reasoning?.credential === 'session'
            ? connections.snapshotConfig(effective.reasoning, loadOpts)
            : undefined
        if (effective.reasoning?.credential === 'session' && (!preSessionReasoning || !preSessionReasoning.apiKey)) {
          throw Error('credential_missing')
        }
        const needsClaude =
          effective.fields.provider === 'claude-code' || effective.reasoning?.provider === 'claude-code'
        const needsCodex =
          effective.fields.provider === 'codex-cli' || effective.reasoning?.provider === 'codex-cli'
        if (
          effective.fields.credential === 'remembered' ||
          effective.reasoning?.credential === 'remembered' ||
          needsClaude
        ) {
          return (async () => {
            const initialConfig =
              effective.fields.credential === 'remembered'
                ? await connections.load(effective.fields, loadOpts)
                : preSessionFields
            const reasoningConfig =
              effective.reasoning?.credential === 'remembered'
                ? await connections.load(effective.reasoning, loadOpts)
                : preSessionReasoning
            if (needsClaude && connections.getClaudeAuthEpoch() !== preClaudeEpoch) throw Error('connection_changed')
            const claudeFp = needsClaude ? await this.resolveClaudeAccountFingerprint() : undefined
            const effectiveClaudeEpoch = needsClaude ? connections.getClaudeAuthEpoch() : preClaudeEpoch
            this.assertCredentialGenerations(preCredGens)
            checkResumeTargets(effective.selectionId)
            if (needsCodex && connections.getCodexAuthEpoch() !== preCodexEpoch) throw Error('connection_changed')
            if (preSessionFields) {
              const liveSessF = connections.snapshotConfig(effective.fields, loadOpts)
              if (!liveSessF || !sameModelConfig(liveSessF, preSessionFields)) throw Error('connection_changed')
            }
            if (effective.reasoning && preSessionReasoning) {
              const liveSessR = connections.snapshotConfig(effective.reasoning, loadOpts)
              if (!liveSessR || !sameModelConfig(liveSessR, preSessionReasoning)) throw Error('connection_changed')
            }
            return engine.durableCommand(p.id, cmd, {
              confirmedUnknown: p.confirmedUnknown,
              effectiveTarget: effective.fields,
              initialConfig,
              reasoningTarget: effective.reasoning,
              reasoningConfig,
              claudeAccountFingerprint: claudeFp,
              codexAuthEpoch: preCodexEpoch,
              claudeAuthEpoch: effectiveClaudeEpoch,
            })
          })()
        }
        return engine.durableCommand(p.id, cmd, {
          confirmedUnknown: p.confirmedUnknown,
          effectiveTarget: effective.fields,
          initialConfig: preSessionFields,
          reasoningTarget: effective.reasoning,
          reasoningConfig: preSessionReasoning,
          codexAuthEpoch: preCodexEpoch,
          claudeAuthEpoch: preClaudeEpoch,
        })
      }
      case 'durableSaveSelection': {
        const p = durableSaveSelectionParams.parse(params)
        if (
          p.expectedVersion !== undefined &&
          p.expectedControlVersion !== undefined &&
          p.expectedVersion !== p.expectedControlVersion
        ) {
          throw Error('invalid_request')
        }
        const expectedVersion = p.expectedVersion ?? p.expectedControlVersion!
        return (async () => {
          // Screen all caller-supplied target/model/method strings before persisting into selection.inputs (P4R2-7).
          const textsToScreen: string[] = []
          if (typeof p.target === 'string') textsToScreen.push(p.target)
          else if (p.target) textsToScreen.push(p.target.model, p.target.baseUrl)
          if (typeof p.reasoningTarget === 'string') textsToScreen.push(p.reasoningTarget)
          else if (p.reasoningTarget) textsToScreen.push(p.reasoningTarget.model, p.reasoningTarget.baseUrl)
          if (p.method !== undefined) collectValueStrings(p.method, textsToScreen)
          if (await this.containsSensitiveInAsync(textsToScreen)) {
            throw Error('secret_in_message')
          }

          const resolveSelectionTarget = (raw: Target | string | undefined): Target | undefined => {
            if (!raw) return undefined
            if (typeof raw === 'string') {
              const decoded = this.decodeExtractionModelKey(raw)
              if (decoded) {
                const conn = connections.listConnections().find(c => c.state === 'active' && c.id === decoded.connectionId)
                if (!conn) throw Error('connection_missing')
                if (!isValidModelId(conn.provider, decoded.modelId)) throw Error('selection_invalid')
                const lim = resolveModelLimits(conn.provider, decoded.modelId)
                return {
                  id: conn.id,
                  provider: conn.provider,
                  model: decoded.modelId,
                  baseUrl: conn.baseUrl,
                  contextTokens: lim.contextTokens,
                  maxTokens: lim.maxTokens,
                  credential: conn.credential,
                }
              }
              const match = connections.list().find(t => t.id === raw && t.credential !== 'forgotten')
              if (!match) throw Error('connection_missing')
              return match
            }
            const conn = connections.listConnections().find(
              c =>
                c.state === 'active' &&
                c.id === raw.id &&
                c.provider === raw.provider &&
                sameCompatBaseUrl(c.provider, c.baseUrl, raw.baseUrl) &&
                c.credential === raw.credential,
            )
            if (!conn) throw Error('connection_changed')
            if (!isValidModelId(conn.provider, raw.model)) throw Error('selection_invalid')
            return raw
          }
          let resolvedTarget: Target | undefined = resolveSelectionTarget(p.target)
          let resolvedReasoningTarget: Target | null | undefined =
            p.reasoningTarget === null ? null : resolveSelectionTarget(p.reasoningTarget)
          if (!resolvedTarget && resolvedReasoningTarget === undefined && isRecord(p.method) && isRecord(p.method.models)) {
            const fieldsKey = typeof p.method.models.fields === 'string' && p.method.models.fields ? p.method.models.fields : undefined
            const reasoningKey = typeof p.method.models.reasoning === 'string' && p.method.models.reasoning ? p.method.models.reasoning : undefined
            if (fieldsKey) resolvedTarget = resolveSelectionTarget(fieldsKey)
            if (reasoningKey) resolvedReasoningTarget = resolveSelectionTarget(reasoningKey)
            else if (Object.hasOwn(p.method.models, 'reasoning') && p.method.models.reasoning === null) {
              resolvedReasoningTarget = null
            }
            if (!resolvedTarget && resolvedReasoningTarget) resolvedTarget = resolvedReasoningTarget
          }
          let startPage = p.startPage
          let catalogConcurrency = p.catalogConcurrency
          let methodSettings: unknown
          if (isRecord(p.method) && isRecord(p.method.settings)) {
            const settings = p.method.settings
            methodSettings = settings
            if (startPage === undefined && (settings.start_page === null || (typeof settings.start_page === 'number' && Number.isInteger(settings.start_page) && settings.start_page >= 1))) {
              startPage = settings.start_page
            }
            if (catalogConcurrency === undefined && typeof settings.catalogConcurrency === 'number' && Number.isInteger(settings.catalogConcurrency) && settings.catalogConcurrency >= 1 && settings.catalogConcurrency <= 4) {
              catalogConcurrency = settings.catalogConcurrency
            }
          }
          return engine.saveSelection(p.id, {
            expectedVersion,
            schemaRevisionId: p.schemaRevisionId,
            ...(resolvedTarget ? { target: resolvedTarget } : {}),
            ...(resolvedReasoningTarget !== undefined ? { reasoningTarget: resolvedReasoningTarget } : {}),
            ...(methodSettings !== undefined ? { methodSettings } : {}),
            ...(startPage !== undefined ? { startPage } : {}),
            ...(catalogConcurrency !== undefined ? { catalogConcurrency } : {}),
          })
        })()
      }
      case 'durableAdoptSelection': {
        const p = durableAdoptSelectionParams.parse(params)
        return engine.adoptSelection(p.id, {
          expectedVersion: p.expectedVersion,
          selectionId: p.selectionId,
          reprocessValueIds: p.reprocessValueIds,
        })
      }
      case 'durableSaveCorrection': {
        const p = durableSaveCorrectionParams.parse(params)
        return (async () => {
          if (await this.containsSecretInDecision(p)) throw Error('secret_in_message')
          let sourceContext: Record<string, unknown> | undefined
          let omitSourceContext = false
          let omitCandidate = false
          const targetValue = this.durable.snapshotValue(p.id, p.snapshotVersion, p.valueId)
          if (targetValue) {
            let parsed: { document: ParsedDocument; markdown: string } | undefined
            try {
              const raw = this.projectParsedDocument
                ? this.projectParsedDocument(this.library.source(targetValue.head.inputs.sourceRevisionId))
                : this.library.parsedDocument(targetValue.head.inputs.sourceRevisionId)
              if (
                raw &&
                isRecord(raw.document) &&
                isRecord(raw.document.evidence_index) &&
                Array.isArray(raw.document.evidence_index.anchors)
              ) {
                parsed = raw as { document: ParsedDocument; markdown: string }
              }
            } catch {
              if (p.evidence.length > 0) throw Error('invalid_request')
            }
            // Validate every supplied correction anchor and occurrence ID against the pinned ParsedDocument (#9).
            if (p.evidence.length > 0) {
              if (!parsed) throw Error('invalid_request')
              const anchors = parsed.document.evidence_index.anchors
              for (const selected of p.evidence) {
                const anchor = anchors.find(a => a.anchor_id === selected.anchorId)
                if (
                  !anchor ||
                  selected.occurrenceIds.some(
                    occ => !anchor.producer_observations.some(obs => obs.occurrence_id === occ),
                  )
                ) {
                  throw Error('invalid_request')
                }
              }
            }
            if (parsed) {
              sourceContext = correctionSourceContext(parsed.document, parsed.markdown, targetValue.value, p.evidence)
            }
            // Screen assembled candidate context BEFORE persisting into SQLite (#8, #9). If auto-assembled
            // document context, modelValue, or evidence contains a secret or auth URL, omit `sourceContext`
            // (`sourceContext: null, included: 0`) while retaining clean `fieldMeaning` / `node` metadata so
            // clean researcher edits stay compatible across model updates without persisting any tainted text.
            const candidateStrings: string[] = []
            if (sourceContext) collectValueStrings(sourceContext, candidateStrings)
            collectValueStrings(targetValue.value.modelValue, candidateStrings)
            collectValueStrings(targetValue.value.evidence, candidateStrings)
            if (await this.containsSensitiveInAsync(candidateStrings)) {
              omitSourceContext = true
              sourceContext = undefined
            }
            const nodeStrings: string[] = []
            collectValueStrings(targetValue.value.node, nodeStrings)
            if (await this.containsSensitiveInAsync(nodeStrings)) {
              omitCandidate = true
            }
          }
          return this.durable.saveCorrection(
            p.id,
            p.valueId,
            {
              snapshotVersion: p.snapshotVersion,
              expectedRevision: p.expectedRevision,
              action: p.action,
              ...(Object.hasOwn(p, 'value') ? { value: p.value } : {}),
              ...(p.choices ? { choices: p.choices } : {}),
              included: p.included,
              evidence: p.evidence,
            },
            sourceContext,
            { omitCandidate, omitSourceContext },
          )
        })()
      }
      case 'durableSaveCellApproval': {
        const p = durableSaveCellApprovalParams.parse(params)
        return (async () => {
          if (await this.containsSecretInDecision(p)) throw Error('secret_in_message')
          let omitSourceContext = false
          let omitCandidate = false
          const targetValue = this.durable.snapshotValue(p.id, p.snapshotVersion, p.valueId)
          if (targetValue) {
            const candidateStrings: string[] = []
            collectValueStrings(targetValue.value.modelValue, candidateStrings)
            collectValueStrings(targetValue.value.evidence, candidateStrings)
            if (await this.containsSensitiveInAsync(candidateStrings)) {
              omitSourceContext = true
            }
            const nodeStrings: string[] = []
            collectValueStrings(targetValue.value.node, nodeStrings)
            if (await this.containsSensitiveInAsync(nodeStrings)) {
              omitCandidate = true
            }
          }
          return this.durable.saveCellApproval(
            p.id,
            p.valueId,
            {
              snapshotVersion: p.snapshotVersion,
              expectedRevision: p.expectedRevision,
              ...(p.path ? { path: p.path } : {}),
              ...(p.paths ? { paths: p.paths } : {}),
              ...(p.approved !== undefined ? { approved: p.approved } : {}),
              ...(p.value !== undefined ? { value: p.value } : {}),
            },
            { omitCandidate, omitSourceContext },
          )
        })()
      }
      case 'durableFinalize': {
        const p = durableFinalizeParams.parse(params)
        return this.durable.finalize(p.id, {
          snapshotVersion: p.snapshotVersion,
          feedbackVersion: p.feedbackVersion,
        })
      }
      case 'durableSetFeedbackIncluded': {
        const p = durableSetFeedbackIncludedParams.parse(params)
        return (async () => {
          if (p.included) {
            const selected = this.durable.feedback(p.projectId).find(c => c.id === p.id)
            if (selected?.candidate) {
              const strings: string[] = []
              collectValueStrings(selected.candidate, strings)
              if (await this.containsSensitiveInAsync(strings)) throw Error('secret_in_message')
            }
          }
          return this.durable.setFeedbackIncluded(p.projectId, {
            id: p.id,
            expectedRevision: p.expectedRevision,
            included: p.included,
          })
        })()
      }
      case 'finalize': {
        const p = pair.parse(params)
        return this.display(p.id, reviews.finalize(p.id, p.version, p.revision))
      }
      case 'export': {
        const p = exportParams.parse(params)
        if ('snapshotVersion' in p) {
          const { fixed, values, sourceName } = readExportCut(this.q, this.durable, p.id, p)
          return renderDurable(fixed, values, p.format, p.choices, sourceName).then(payload =>
            Buffer.from(payload.bytes).toString('base64'),
          )
        }
        const page = reviews.read(p.id, p.version, p.revision)
        const selected = this.q.db
          .prepare('SELECT inputs FROM selection WHERE job=? AND id=?')
          .get(p.id, this.q.selectionAt(p.id, p.version))
        const job = { ...this.q.get(p.id), version: p.version, inputs: JSON.parse(String(selected!.inputs)) }
        return this.render(job, page, p.format, p.choices).then(bytes => Buffer.from(bytes).toString('base64'))
      }
      default: throw Error('invalid_request')
    }
  }
}
