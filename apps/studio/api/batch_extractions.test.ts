import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8 } from 'fflate'
import type { WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { KEI_EXTRACT_CONCURRENCY, KEI_PRIORITY, KEI_QUEUE } from 'extraction/kei-handoff'
import { batchSelectionId, type ExtractionWorkflowMetadata } from 'extraction/durable'
import { describe, expect, it, vi } from 'vitest'
import type { ResearcherProjectStore } from 'db'
import {
  createCanonicalPackageStore,
  packCanonicalPackage,
} from '../../../packages/db/src/artifact-store.js'
import {
  ExtractionError,
  type BatchExtractionSnapshot,
  type ExtractionModule,
} from 'extraction'
import type { DurablePage } from 'extraction/durable'
import { apiHandlerName } from '../server/api-dispatcher.js'
import {
  ARTIFACT_METADATA_RETRY_MS,
  CALIBRATION_TTL_MS,
  LIVE_QUEUE_TTL_MS,
  calibrateDuration,
  createExtractionQueueEstimator,
  fallbackDurationMs,
  resolveModelProfile,
  simulateExtractionQueue,
  type CalibrationSample,
} from './_extraction_queue.js'
import { createResearcherApiHandlers } from './batch_extractions.js'
import { batchCompareProjectionsResponseSchema } from '../shared/batchCompare.contract.js'
import {
  batchExtractionEstimateResponseSchema,
  batchExtractionResponseSchema,
} from '../shared/batchExtraction.contract.js'

const runtime = vi.hoisted(() => ({
  createResearcherExtractions: vi.fn(),
}))

vi.mock('./_extractions.js', () => ({
  createResearcherExtractions: runtime.createResearcherExtractions,
}))

const ACCOUNT = '51000000-0000-4000-8009-000000000001'
const PROJECT = '51000000-0000-4000-8000-000000000001'
const BATCH = '51000000-0000-4000-8007-000000000001'
const REVISION = '51000000-0000-4000-8004-000000000001'
const DOCUMENT = '51000000-0000-4000-8001-000000000001'

const batch: BatchExtractionSnapshot = {
  batchExtractionId: BATCH,
  projectContextId: PROJECT,
  schemaRevisionId: REVISION,
  extractionSchemaId: '51000000-0000-4000-8003-000000000001',
  extractionSchemaName: 'Places',
  schemaRevisionNumber: 4,
  strategy: 'ARTICLE',
  executionStatus: 'QUEUED',
  createdAt: new Date('2026-08-20T10:00:00.000Z'),
  trial: false,
  members: [
    {
      sourceDocumentId: DOCUMENT,
      sourceRepresentationRevisionId:
        '51000000-0000-4000-8002-000000000001',
      executionStatus: 'QUEUED',
      extractionId: '51000000-0000-4000-8006-000000000001',
      reviewable: false,
      missingCount: 0,
      completed: false,
      currentReview: null,
    },
  ],
}

function extractionModule(overrides: Partial<ExtractionModule> = {}) {
  const module: ExtractionModule = {
    runSingle: vi.fn<ExtractionModule['runSingle']>(),
    readExtractionAttempt: vi.fn<ExtractionModule['readExtractionAttempt']>(),
    readDocumentExtractions:
      vi.fn<ExtractionModule['readDocumentExtractions']>(),
    scheduleBatch: vi.fn<ExtractionModule['scheduleBatch']>(async () => ({
      disposition: 'created',
      batch,
    })),
    stabiliseSchemaRevision:
      vi.fn<ExtractionModule['stabiliseSchemaRevision']>(),
    listBatches: vi.fn<ExtractionModule['listBatches']>(async () => [batch]),
    readBatch: vi.fn<ExtractionModule['readBatch']>(async () => batch),
    ...overrides,
  }
  return module
}
function handlerFor(module: ExtractionModule) {
  runtime.createResearcherExtractions.mockReturnValue(module)
  return createResearcherApiHandlers({ researcherAccountId: ACCOUNT } as ResearcherProjectStore).POST
}

const open = (body: unknown) =>
  new Request('http://test/api/batch-extractions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const selection = {
  projectContextId: PROJECT,
  schemaRevisionId: REVISION,
  strategy: 'ARTICLE',
  sourceDocumentIds: [DOCUMENT],
  method: { models: null, settings: { article: REFERENCE_ARTICLE } },
}

describe('/api/batch-extractions transport', () => {
  it('schedules reusable and explicit-new selections without client batch IDs', async () => {
    const module = extractionModule()
    const handle = handlerFor(module)

    const reusable = await handle(open(selection))
    expect(reusable.status).toBe(202)
    expect(module.scheduleBatch).toHaveBeenCalledWith({
      ...selection,
      repetition: 'reuse-equal-selection',
    })
    expect(await reusable.json()).toMatchObject({
      disposition: 'created',
      batchExtraction: { batchExtractionId: BATCH },
    })

    await handle(open({ ...selection, force: true }))
    expect(module.scheduleBatch).toHaveBeenLastCalledWith({
      ...selection,
      repetition: 'create-new',
    })

    const generic = { models: null, settings: { unified: { defaults: 12 } } }
    const catalog = await handle(open({ ...selection, strategy: 'CATALOG', method: generic }))
    expect(catalog.status).toBe(202)
    expect(module.scheduleBatch).toHaveBeenLastCalledWith({
      ...selection,
      strategy: 'CATALOG',
      method: generic,
      repetition: 'reuse-equal-selection',
    })
  })

  it('hands the submitted method to admission unchanged; the handler never reads the account', async () => {
    const module = extractionModule()
    const article = { context: 'bounded', context_tokens: 12288, overlap_passages: 0, grounding: 'spans', evidence_policy: 'schema' }
    const method = { models: { fields: 'instruct' }, settings: { article } }
    expect((await handlerFor(module)(open({ ...selection, method }))).status).toBe(202)
    expect(module.scheduleBatch).toHaveBeenCalledWith(expect.objectContaining({ method }))
  })

  it.each([
    ['method_changed', 409],
    ['record_scope_required', 409],
    ['record_scope_mismatch', 409],
    ['invalid_schema_revision', 422],
    ['invalid_extraction_method', 422],
    ['incompatible_extraction_model', 422],
    ['invalid_model_config', 500],
  ] as const)('answers %s with %i', async (code, status) => {
    const module = extractionModule({
      scheduleBatch: vi.fn<ExtractionModule['scheduleBatch']>().mockRejectedValue(new ExtractionError(code, 'Refused for a reason the researcher can read.')),
    })
    const response = await handlerFor(module)(open(selection))
    expect(response.status).toBe(status)
    const { error } = await response.json()
    expect(error.code).toBe(code)
    if (status === 422) expect(error.message).toBe('Refused for a reason the researcher can read.')
  })

  it("refuses a request without the method, with a recipe's settings, or breaking a method rule, before admission", async () => {
    const module = extractionModule()
    const handle = handlerFor(module)
    const missing: Partial<typeof selection> = { ...selection }
    delete missing.method
    expect((await handle(open(missing))).status).toBe(422)
    // A batch has no recipe, so recipe settings fit neither strategy.
    for (const strategy of ['ARTICLE', 'CATALOG'])
      expect((await handle(open({ ...selection, strategy, method: { models: null, settings: { recipe: null } } }))).status).toBe(422)
    const article = { context: 'full', context_tokens: 12288, overlap_passages: 1, grounding: 'semantic' }
    const broken = await handle(open({ ...selection, method: { models: null, settings: { article } } }))
    expect(broken.status).toBe(422)
    expect((await broken.json()).error.details.issues).toContainEqual({
      path: 'method.settings.article.overlap_passages', message: 'This choice requires bounded source units.',
    })
    expect(module.scheduleBatch).not.toHaveBeenCalled()
  })

  it('validates a batch history cursor and forwards it under the requested project', async () => {
    const module = extractionModule()
    const handle = handlerFor(module)
    const page = (cursor: string) => handle(new Request(
      `http://test/api/batch-extractions?projectContextId=${PROJECT}&limit=50&beforeBatchExtractionId=${cursor}`,
    ))
    expect((await page('invalid')).status).toBe(422)
    expect(module.listBatches).not.toHaveBeenCalled()
    expect((await page(BATCH)).status).toBe(200)
    expect(module.listBatches).toHaveBeenCalledWith({ projectContextId: PROJECT, limit: 50, beforeBatchExtractionId: BATCH })
  })

  it('lists, reads, and exports through caller-shaped module methods', async () => {
    const module = extractionModule()
    const handle = handlerFor(module)

    const listed = await handle(
      new Request(
        `http://test/api/batch-extractions?projectContextId=${PROJECT}&limit=20`,
      ),
    )
    expect(listed.status).toBe(200)
    expect(module.listBatches).toHaveBeenCalledWith({
      projectContextId: PROJECT,
      limit: 20,
    })

    const read = await handle(
      new Request(
        `http://test/api/batch-extractions/${BATCH}?projectContextId=${PROJECT}`,
      ),
    )
    expect(read.status).toBe(200)
    expect(module.readBatch).toHaveBeenCalledWith({
      projectContextId: PROJECT,
      batchExtractionId: BATCH,
    })
    expect(await read.json()).toEqual({
      batchExtraction: expect.objectContaining({ batchExtractionId: BATCH }),
    })

    // The old result projection is gone: each member is read and exported through its own durable cuts.
    const results = await handle(
      new Request(`http://test/api/batch-extractions/${BATCH}/results?projectContextId=${PROJECT}`),
    )
    expect(results.status).toBe(404)
  })

  it("adds each document's latest Extraction only for a client that asks for it, which an older one's schema refuses", async () => {
    const latest = { sourceDocumentId: DOCUMENT, extractionId: '51000000-0000-4000-8002-000000000002', schemaRevisionId: REVISION,
      sourceRepresentationRevisionId: '51000000-0000-4000-8003-000000000001', batchExtractionId: null,
      createdAt: new Date('2026-11-02T00:00:00.000Z'), completed: true, review: { snapshotVersion: 2, feedbackVersion: 3 } }
    const newest = '51000000-0000-4000-8002-000000000003'
    const coveredSourceRevisions = [{ sourceDocumentId: DOCUMENT, schemaRevisionId: REVISION,
      sourceRepresentationRevisionId: latest.sourceRepresentationRevisionId }]
    const store = { researcherAccountId: ACCOUNT,
      listLatestExtractions: vi.fn(async () => ({ extractions: [latest], reviewedExtractions: [latest], newestExtractionIds: [newest], coveredSourceRevisions })) }
    runtime.createResearcherExtractions.mockReturnValue(extractionModule())
    const handle = createResearcherApiHandlers(store as unknown as ResearcherProjectStore).POST
    const url = `http://test/api/batch-extractions?projectContextId=${PROJECT}`
    expect(Object.keys(await (await handle(new Request(url))).json())).toEqual(['batchExtractions'])
    expect(store.listLatestExtractions).not.toHaveBeenCalled()
    expect(await (await handle(new Request(`${url}&latest=1`))).json()).toMatchObject({
      latestExtractions: [{ ...latest, createdAt: '2026-11-02T00:00:00.000Z' }], reviewedExtractions: [{ ...latest, createdAt: '2026-11-02T00:00:00.000Z' }],
      newestExtractionIds: [newest], coveredSourceRevisions })
    expect(store.listLatestExtractions).toHaveBeenCalledWith(PROJECT)
  })

  it('answers a batch with its derived member status and no job-era fields', async () => {
    const read = batchExtractionResponseSchema.parse(await (await handlerFor(extractionModule({
      readBatch: vi.fn(async () => ({
        ...batch,
        executionStatus: 'COMPLETED' as const,
        members: [
          {
            ...batch.members[0],
            executionStatus: 'PAUSED' as const,
            inputsRevised: true,
            resultSchemaRevisionId: REVISION,
            resultReviewed: true,
            reviewable: true,
            currentReview: { snapshotVersion: 2, feedbackVersion: 3, createdAt: new Date('2026-10-05T09:00:00.000Z'), schemaRevisionId: REVISION },
          },
        ],
      })),
    }))(
      new Request(`http://test/api/batch-extractions/${BATCH}?projectContextId=${PROJECT}`),
    )).json())
    expect(read.batchExtraction).toEqual({
      batchExtractionId: BATCH,
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      extractionSchemaId: batch.extractionSchemaId,
      extractionSchemaName: 'Places',
      schemaRevisionNumber: 4,
      strategy: 'ARTICLE',
      executionStatus: 'COMPLETED',
      createdAt: '2026-08-20T10:00:00.000Z',
      trial: false,
      members: [
        {
          extractionId: '51000000-0000-4000-8006-000000000001',
          sourceDocumentId: DOCUMENT,
          sourceRepresentationRevisionId: batch.members[0].sourceRepresentationRevisionId,
          executionStatus: 'PAUSED',
          completed: false,
          inputsRevised: true,
          resultSchemaRevisionId: REVISION,
          resultReviewed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: { snapshotVersion: 2, feedbackVersion: 3, createdAt: '2026-10-05T09:00:00.000Z', schemaRevisionId: REVISION },
        },
      ],
    })
  })

  it('maps invalid pins and missing batches to bounded transport errors', async () => {
    const module = extractionModule({
      scheduleBatch: vi.fn(async () => {
        throw new ExtractionError('invalid_extraction_pins', 'Invalid pins.')
      }),
      readBatch: vi.fn(async () => {
        throw new ExtractionError('not_found', 'Missing.')
      }),
    })
    const handle = handlerFor(module)

    const invalid = await handle(open(selection))
    expect(invalid.status).toBe(422)
    expect(await invalid.json()).toMatchObject({
      error: { code: 'invalid_batch_selection' },
    })

    const missing = await handle(
      new Request(
        `http://test/api/batch-extractions/${BATCH}?projectContextId=${PROJECT}`,
      ),
    )
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('extraction queue calibration, 2-slot simulation, and /estimate', () => {
  const NOW = Date.parse('2026-11-10T12:00:00.000Z')
  const DOC_2 = '51000000-0000-4000-8001-000000000002'
  const DOC_3 = '51000000-0000-4000-8001-000000000003'
  const REF_1 = 'a'.repeat(64)
  const REF_2 = 'b'.repeat(64)

  const meta = (
    overrides: Partial<ExtractionWorkflowMetadata> = {},
  ): ExtractionWorkflowMetadata => ({
    workflowId: 'kei-durable:ext-1:att-1',
    extractionId: '51000000-0000-4000-8006-000000000001',
    batchExtractionId: BATCH,
    projectContextId: PROJECT,
    schemaRevisionId: REVISION,
    strategy: 'CATALOG',
    requestedModels: null,
    modelProfile: 'default',
    modelProfileResolved: true,
    artifactReference: REF_1,
    artifactSha256: REF_1,
    durableStatus: 'RUNNING',
    attemptOutcome: 'COMPLETED',
    attemptCount: 1,
    recordsFinal: false,
    totalRecords: null,
    completedCaptures: 0,
    totalCaptures: 0,
    ...overrides,
  })

  it('exports KEI_EXTRACT_CONCURRENCY = 2 matching parsing_service config and routes /estimate before :id', () => {
    expect(KEI_EXTRACT_CONCURRENCY).toBe(2)
    expect(apiHandlerName('/api/batch-extractions/estimate')).toBe('batch_extractions')
  })

  it('reads canonical package manifest size and page_count without reading markdown or pdf bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'free-extract-meta-'))
    try {
      const store = createCanonicalPackageStore(root)
      const pdf = strToU8('%PDF-1.7\nfixture-bytes')
      const pdfSha = createHash('sha256').update(pdf).digest('hex')
      const markdown = '# Heading\n\nBody text in canonical markdown.\n'
      const saved = await store.save(
        packCanonicalPackage({
          pdf,
          document: {
            schema_version: 'parsed_document.v2',
            document: { content_sha256: pdfSha },
            preprocessing: { preprocess_id: 'kei-exp:run-1:g1' },
            page_count: 14,
          },
          markdown,
        }),
      )
      const metadata = await store.readMetadata(saved.artifactReference)
      expect(metadata).toEqual({
        pageCount: 14,
        markdownBytes: strToU8(markdown).byteLength,
      })
      expect(await store.readMetadata('f'.repeat(64))).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('calibrates duration in priority order: trial/exact -> project -> global (>=3) -> static fallback', () => {
    const samples: CalibrationSample[] = [
      {
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 63_000,
        pageCount: 10,
        markdownBytes: 10 * 1024,
      },
      {
        projectContextId: PROJECT,
        schemaRevisionId: '51000000-0000-4000-8004-000000000099',
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 123_000,
        pageCount: 10,
        markdownBytes: 10 * 1024,
      },
      {
        projectContextId: '51000000-0000-4000-8000-000000000099',
        schemaRevisionId: '51000000-0000-4000-8004-000000000099',
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 243_000,
        pageCount: 10,
        markdownBytes: 10 * 1024,
      },
    ]

    const trial = calibrateDuration(samples, {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      pageCount: 5,
      markdownBytes: 5 * 1024,
    })
    expect(trial).toEqual({ ms: 33_000, source: 'trial', sampleCount: 1 })

    const projectMatch = calibrateDuration(samples, {
      projectContextId: PROJECT,
      schemaRevisionId: '51000000-0000-4000-8004-000000000088',
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: true,
      pageCount: 5,
      markdownBytes: 5 * 1024,
    })
    expect(projectMatch.source).toBe('project')
    expect(projectMatch.sampleCount).toBe(2)

    const globalMatch = calibrateDuration(samples, {
      projectContextId: '51000000-0000-4000-8000-000000000777',
      schemaRevisionId: '51000000-0000-4000-8004-000000000777',
      strategy: 'CATALOG',
      modelProfile: 'default',
      pageCount: 5,
      markdownBytes: 5 * 1024,
    })
    expect(globalMatch.source).toBe('global')
    expect(globalMatch.sampleCount).toBe(3)

    const fallback = calibrateDuration(samples.slice(0, 2), {
      projectContextId: '51000000-0000-4000-8000-000000000777',
      schemaRevisionId: '51000000-0000-4000-8004-000000000777',
      strategy: 'ARTICLE',
      modelProfile: 'default',
      pageCount: 4,
      markdownBytes: null,
    })
    expect(fallback).toEqual({ ms: 32_600, source: 'fallback', sampleCount: 0 })
  })

  it('simulates 2-slot kei-extract queue with interactive priority 1 ahead of batch 10, paused exclusions, and Catalog progress', () => {
    const artifactMetaByRef = new Map([
      [REF_1, { pageCount: 2, markdownBytes: 4096 }],
      [REF_2, { pageCount: 2, markdownBytes: 4096 }],
    ])
    const samples: CalibrationSample[] = [
      {
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 63_000,
        pageCount: 2,
        markdownBytes: 4096,
      },
      {
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 63_000,
        pageCount: 2,
        markdownBytes: 4096,
      },
      {
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        ms: 63_000,
        pageCount: 2,
        markdownBytes: 4096,
      },
    ]

    const wfRunning1: WorkflowStatus = {
      workflowID: 'kei-durable:run1:a1',
      status: 'PENDING',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 40_000,
      dequeuedAt: NOW - 30_000,
    }
    const wfRunning2: WorkflowStatus = {
      workflowID: 'kei-durable:run2:a1',
      status: 'PENDING',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 35_000,
      dequeuedAt: NOW - 30_000,
    }
    const wfPaused: WorkflowStatus = {
      workflowID: 'kei-durable:paused:a1',
      status: 'ENQUEUED',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 25_000,
    }
    const wfBatchQueued: WorkflowStatus = {
      workflowID: 'kei-durable:batchq:a1',
      status: 'ENQUEUED',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 20_000,
    }
    const wfInteractiveQueued: WorkflowStatus = {
      workflowID: 'kei-durable:interq:a1',
      status: 'ENQUEUED',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.interactive,
      createdAt: NOW - 5_000,
    }

    const metadataByWorkflowId = new Map<string, ExtractionWorkflowMetadata>([
      [
        wfRunning1.workflowID,
        meta({
          workflowId: wfRunning1.workflowID,
          extractionId: '51000000-0000-4000-8006-000000000011',
          recordsFinal: true,
          totalRecords: 4,
          completedCaptures: 2,
          totalCaptures: 4,
        }),
      ],
      [
        wfRunning2.workflowID,
        meta({
          workflowId: wfRunning2.workflowID,
          extractionId: '51000000-0000-4000-8006-000000000012',
        }),
      ],
      [
        wfPaused.workflowID,
        meta({
          workflowId: wfPaused.workflowID,
          extractionId: '51000000-0000-4000-8006-000000000013',
          durableStatus: 'PAUSED',
        }),
      ],
      [
        wfBatchQueued.workflowID,
        meta({
          workflowId: wfBatchQueued.workflowID,
          extractionId: '51000000-0000-4000-8006-000000000014',
        }),
      ],
      [
        wfInteractiveQueued.workflowID,
        meta({
          workflowId: wfInteractiveQueued.workflowID,
          extractionId: '51000000-0000-4000-8006-000000000015',
        }),
      ],
    ])

    const sim = simulateExtractionQueue({
      nowMs: NOW,
      liveWorkflows: [wfRunning1, wfRunning2, wfPaused, wfBatchQueued, wfInteractiveQueued],
      metadataByWorkflowId,
      samples,
      artifactMetaByRef,
      candidates: [
        {
          documentId: DOCUMENT,
          projectContextId: PROJECT,
          schemaRevisionId: REVISION,
          strategy: 'CATALOG',
          modelProfile: 'default',
          schemaStabilised: false,
          pageCount: 2,
          markdownBytes: 4096,
        },
        {
          documentId: DOC_2,
          projectContextId: PROJECT,
          schemaRevisionId: REVISION,
          strategy: 'CATALOG',
          modelProfile: 'default',
          schemaStabilised: false,
          pageCount: 2,
          markdownBytes: 4096,
        },
      ],
    })

    // Running1 uses Catalog live progress (elapsed 30s, 2/4 captures -> 30s remaining, basis: 'progress')
    expect(sim.byWorkflowId.get(wfRunning1.workflowID)?.basis).toBe('progress')
    // Paused workflow is excluded from simulation
    expect(sim.byWorkflowId.has(wfPaused.workflowID)).toBe(false)
    // Interactive (priority 1, created later) goes ahead of Batch (priority 10)
    expect(sim.byWorkflowId.get(wfInteractiveQueued.workflowID)?.queueAheadCount).toBe(0)
    expect(sim.byWorkflowId.get(wfBatchQueued.workflowID)?.queueAheadCount).toBe(1)
    // Candidate batch waits for the 2 queued workflows behind the 2 running slots
    expect(sim.candidate?.estimatedQueueWaitMs).toBeGreaterThan(0)
    expect(sim.candidate?.estimatedMs).toBeGreaterThan(sim.candidate!.estimatedQueueWaitMs)
    expect(sim.candidate?.calibrationSource).toBe('trial')
  })

  it('reports remainingMs: 0 for an overdue running workflow so polling UIs can show "taking longer than estimated"', () => {
    const artifactMetaByRef = new Map([[REF_1, { pageCount: 2, markdownBytes: 4096 }]])
    const samples: CalibrationSample[] = [
      {
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'ARTICLE',
        modelProfile: 'default',
        ms: 60_000,
        pageCount: 2,
        markdownBytes: 4096,
      },
    ]
    const overdue: WorkflowStatus = {
      workflowID: 'kei-durable:overdue:a1',
      status: 'PENDING',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 120_000,
      dequeuedAt: NOW - 90_000,
    }
    const sim = simulateExtractionQueue({
      nowMs: NOW,
      liveWorkflows: [overdue],
      metadataByWorkflowId: new Map([
        [
          overdue.workflowID,
          meta({
            workflowId: overdue.workflowID,
            strategy: 'ARTICLE',
            extractionId: '51000000-0000-4000-8006-000000000099',
          }),
        ],
      ]),
      samples,
      artifactMetaByRef,
    })
    expect(sim.byWorkflowId.get(overdue.workflowID)?.remainingMs).toBe(0)
    expect(sim.byWorkflowId.get(overdue.workflowID)?.basis).toBe('calibration')
  })

  it('caches calibration for 5 minutes and never leaks filenames or document text', async () => {
    let now = NOW
    const completed: WorkflowStatus[] = [
      {
        workflowID: 'kei-durable:hist-1:att-1',
        status: 'SUCCESS',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 100_000,
        dequeuedAt: NOW - 70_000,
        completedAt: NOW - 10_000,
      },
    ]
    const kei = {
      listWorkflows: vi.fn(async (input: { status?: unknown }) =>
        input.status === 'SUCCESS' ? completed : [],
      ),
    }
    const readArtifactMetadata = vi.fn(async () => ({ pageCount: 3, markdownBytes: 6144 }))
    const readWorkflowMetadata = vi.fn(async () =>
      new Map<string, ExtractionWorkflowMetadata>([
        ['kei-durable:hist-1:att-1', meta({ workflowId: 'kei-durable:hist-1:att-1' })],
      ]),
    )
    const estimator = createExtractionQueueEstimator({
      kei: () => kei as never,
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => now,
    })

    const first = await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    })
    await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    })

    expect(first.calibrationSource).toBe('trial')
    expect(first.totalPages).toBe(3)
    expect(readArtifactMetadata).toHaveBeenCalledTimes(1)
    expect(
      kei.listWorkflows.mock.calls.filter(([arg]) => arg.status === 'SUCCESS'),
    ).toHaveLength(1)

    now += CALIBRATION_TTL_MS
    await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    })
    expect(
      kei.listWorkflows.mock.calls.filter(([arg]) => arg.status === 'SUCCESS'),
    ).toHaveLength(2)
  })

  it('handles POST /api/batch-extractions/estimate including replay detection, force override, and paused live batches', async () => {
    const estimator = {
      estimatePreStart: vi.fn(async () => ({
        available: true,
        estimatedMs: 90_000,
        estimatedQueueWaitMs: 30_000,
        perDocumentMs: { [DOCUMENT]: 60_000 },
        calibrationSource: 'project' as const,
        sampleCount: 4,
        documentCount: 1,
        totalPages: 5,
      })),
      estimateLiveBatches: vi.fn(async () => ({
        batchEstimates: new Map([
          [
            BATCH,
            {
              remainingMs: null,
              estimatedTotalMs: null,
              queueAheadCount: 0,
              basis: 'paused' as const,
              computedAt: '2026-11-10T12:00:00.000Z',
            },
          ],
        ]),
        memberEstimates: new Map(),
      })),
      countDocumentPages: vi.fn(async () => 5),
    }

    const pausedBatch: BatchExtractionSnapshot = {
      ...batch,
      executionStatus: 'RUNNING',
      members: [{ ...batch.members[0]!, executionStatus: 'PAUSED' }],
    }
    const module = extractionModule({
      readBatch: vi.fn(async () => pausedBatch),
    })
    runtime.createResearcherExtractions.mockReturnValue(module)

    let replayedSelectionId: string | null = null
    const handlers = createResearcherApiHandlers(
      { researcherAccountId: ACCOUNT } as ResearcherProjectStore,
      {
        estimator,
        configurations: { read: vi.fn(async () => null) },
        readTargets: vi.fn(async () => ({
          status: 'ok' as const,
          schemaRevision: {
            schemaRevisionId: REVISION,
            recordScope: 'document' as const,
            stabilised: true,
            schemaBytes: 2_048,
          },
          documents: [
            {
              sourceDocumentId: DOCUMENT,
              sourceRepresentationRevisionId:
                '51000000-0000-4000-8002-000000000001',
              artifactReference: REF_1,
              artifactSha256: REF_1,
            },
          ],
        })),
        selectionExists: vi.fn(async (_projectId, selId) => selId === replayedSelectionId),
      },
    )

    const estimateReq = (body: unknown) =>
      new Request('http://test/api/batch-extractions/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    // Invalid body -> 422
    expect((await handlers.POST!(estimateReq({ projectContextId: 'bad' }))).status).toBe(422)

    // Normal pre-start estimate (strategy omitted -> inferred from recordScope)
    const freshRes = await handlers.POST!(
      estimateReq({
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        sourceDocumentIds: [DOCUMENT],
      }),
    )
    expect(freshRes.status).toBe(200)
    expect(estimator.estimatePreStart).toHaveBeenCalledWith(
      expect.objectContaining({
        strategy: 'ARTICLE',
        schemaBytes: 2_048,
      }),
    )
    expect(batchExtractionEstimateResponseSchema.parse(await freshRes.json())).toEqual({
      available: true,
      estimatedMs: 90_000,
      estimatedQueueWaitMs: 30_000,
      perDocumentMs: { [DOCUMENT]: 60_000 },
      calibrationSource: 'project',
      sampleCount: 4,
      documentCount: 1,
      totalPages: 5,
    })

    // Matching existing selectionId when !force -> replay with 0 ms
    replayedSelectionId = batchSelectionId({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'ARTICLE',
      sourceDocumentIds: [DOCUMENT],
      method: { models: null, settings: { article: REFERENCE_ARTICLE } },
    })
    const replayRes = await handlers.POST!(
      estimateReq({
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        sourceDocumentIds: [DOCUMENT],
        strategy: 'ARTICLE',
      }),
    )
    expect(replayRes.status).toBe(200)
    expect(batchExtractionEstimateResponseSchema.parse(await replayRes.json())).toEqual({
      available: true,
      estimatedMs: 0,
      estimatedQueueWaitMs: 0,
      isReplay: true,
      calibrationSource: 'replay',
      sampleCount: 0,
      documentCount: 1,
      totalPages: 5,
    })

    // With force: true -> skips replay and returns fresh estimate
    const forcedRes = await handlers.POST!(
      estimateReq({
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        sourceDocumentIds: [DOCUMENT],
        strategy: 'ARTICLE',
        force: true,
      }),
    )
    expect(forcedRes.status).toBe(200)
    expect((await forcedRes.json()).isReplay).toBeUndefined()

    // Live batch read includes paused basis when all unfinished members are PAUSED
    const liveRead = batchExtractionResponseSchema.parse(
      await (
        await handlers.GET!(
          new Request(
            `http://test/api/batch-extractions/${BATCH}?projectContextId=${PROJECT}`,
          ),
        )
      ).json(),
    )
    expect(liveRead.batchExtraction.estimate).toEqual({
      remainingMs: null,
      estimatedTotalMs: null,
      queueAheadCount: 0,
      basis: 'paused',
      computedAt: '2026-11-10T12:00:00.000Z',
    })

    // Unknown projectContextId -> 404
    const missingHandlers = createResearcherApiHandlers(
      { researcherAccountId: ACCOUNT } as ResearcherProjectStore,
      {
        estimator,
        readTargets: vi.fn(async () => null),
      },
    )
    const missingRes = await missingHandlers.POST!(
      estimateReq({
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        sourceDocumentIds: [DOC_3],
      }),
    )
    expect(missingRes.status).toBe(404)
  })

  it('excludes paused, failed, stopped, and resumed multi-attempt workflows from calibration', async () => {
    const completed: WorkflowStatus[] = [
      {
        workflowID: 'kei-durable:paused:a1',
        status: 'SUCCESS',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 100_000,
        dequeuedAt: NOW - 70_000,
        completedAt: NOW - 10_000,
      },
      {
        workflowID: 'kei-durable:failed:a1',
        status: 'SUCCESS',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 100_000,
        dequeuedAt: NOW - 70_000,
        completedAt: NOW - 10_000,
      },
      {
        workflowID: 'kei-durable:stopped:a1',
        status: 'SUCCESS',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 100_000,
        dequeuedAt: NOW - 70_000,
        completedAt: NOW - 10_000,
      },
      {
        workflowID: 'kei-durable:resumed:a2',
        status: 'SUCCESS',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 100_000,
        dequeuedAt: NOW - 70_000,
        completedAt: NOW - 10_000,
      },
    ]
    const estimator = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn(async (input: { status?: unknown }) =>
          input.status === 'SUCCESS' ? completed : [],
        ),
      }),
      readWorkflowMetadata: vi.fn(async () =>
        new Map<string, ExtractionWorkflowMetadata>([
          ['kei-durable:paused:a1', meta({ workflowId: 'kei-durable:paused:a1', durableStatus: 'PAUSED', attemptOutcome: 'PAUSED' })],
          ['kei-durable:failed:a1', meta({ workflowId: 'kei-durable:failed:a1', durableStatus: 'FAILED', attemptOutcome: 'FAILED' })],
          ['kei-durable:stopped:a1', meta({ workflowId: 'kei-durable:stopped:a1', durableStatus: 'STOPPED', attemptOutcome: 'STOPPED' })],
          ['kei-durable:resumed:a2', meta({ workflowId: 'kei-durable:resumed:a2', durableStatus: 'COMPLETED', attemptOutcome: 'COMPLETED', attemptCount: 2 })],
        ]),
      ),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 2, markdownBytes: 4096 })),
      now: () => NOW,
    })

    const estimate = await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    })
    expect(estimate.calibrationSource).toBe('fallback')
    expect(estimate.sampleCount).toBe(0)
  })

  it('prioritizes same-batch completed members and invalidates stale calibration when a member completes', async () => {
    const batchMemberCompleted = meta({
      workflowId: 'kei-durable:member-1:a1',
      extractionId: '51000000-0000-4000-8006-000000000001',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const batchMemberQueued = meta({
      workflowId: 'kei-durable:member-2:a1',
      extractionId: '51000000-0000-4000-8006-000000000002',
      batchExtractionId: BATCH,
      durableStatus: 'QUEUED',
      attemptOutcome: null,
      attemptCount: 1,
    })
    const olderProjectSample: CalibrationSample = {
      batchExtractionId: '51000000-0000-4000-8005-000000000099',
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      ms: 120_000,
      pageCount: 2,
      markdownBytes: 4096,
    }
    const sameBatchSample: CalibrationSample = {
      batchExtractionId: BATCH,
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      ms: 30_000,
      pageCount: 2,
      markdownBytes: 4096,
    }
    expect(
      calibrateDuration([olderProjectSample, sameBatchSample], {
        batchExtractionId: BATCH,
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        pageCount: 2,
        markdownBytes: 4096,
      }),
    ).toEqual({ ms: 30_000, source: 'project', sampleCount: 1 })

    let memberCompleted = false
    const listWorkflows = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      const completedRow: WorkflowStatus = {
        workflowID: batchMemberCompleted.workflowId,
        status: 'SUCCESS' as const,
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 40_000,
        dequeuedAt: NOW - 30_000,
        completedAt: NOW - 10_000,
      }
      if (input.workflowIDs) {
        return memberCompleted && input.workflowIDs.includes(batchMemberCompleted.workflowId)
          ? [completedRow]
          : []
      }
      if (input.status === 'SUCCESS') {
        return memberCompleted ? [completedRow] : []
      }
      return []
    })
    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      readWorkflowMetadata: vi.fn(async () => new Map([[batchMemberCompleted.workflowId, batchMemberCompleted]])),
      readBatchMetadata: vi.fn(async () =>
        new Map([
          [batchMemberQueued.extractionId, batchMemberQueued],
          ...(memberCompleted ? [[batchMemberCompleted.extractionId, batchMemberCompleted] as const] : []),
        ]),
      ),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 2, markdownBytes: 4096 })),
      now: () => NOW,
    })

    const runningBatchSnapshot: BatchExtractionSnapshot = {
      ...batch,
      executionStatus: 'RUNNING',
      members: [
        { ...batch.members[0]!, extractionId: batchMemberCompleted.extractionId, executionStatus: 'QUEUED' },
        { ...batch.members[0]!, extractionId: batchMemberQueued.extractionId, sourceDocumentId: DOC_2, executionStatus: 'QUEUED' },
      ],
    }
    const beforeCompletion = await estimator.estimateLiveBatches([runningBatchSnapshot])
    expect(beforeCompletion.batchEstimates.get(BATCH)?.basis).toBe('fallback')

    // Once member 1 completes, estimateLiveBatches adds its calibration sample even at the same `now`.
    memberCompleted = true
    const afterCompletion = await estimator.estimateLiveBatches([
      {
        ...runningBatchSnapshot,
        members: [
          { ...batch.members[0]!, extractionId: batchMemberCompleted.extractionId, executionStatus: 'COMPLETED', completed: true },
          { ...batch.members[0]!, extractionId: batchMemberQueued.extractionId, sourceDocumentId: DOC_2, executionStatus: 'QUEUED' },
        ],
      },
    ])
    expect(afterCompletion.batchEstimates.get(BATCH)?.basis).toBe('calibration')
    expect(afterCompletion.batchEstimates.get(BATCH)?.remainingMs).toBe(20_000)
  })

  it('resolves model profiles to deployment model checkpoints and shares live queue reads across enrichRunningBatches', async () => {
    const listing = {
      defaults: { fields: 'nuextract', reasoning: 'instruct' },
      models: [
        { key: 'nuextract', repo: 'numind/NuExtract3-FP8', roles: ['fields'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        { key: 'instruct', repo: 'Qwen/Qwen4-35B-A3B-FP8', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
      ],
    }
    expect(resolveModelProfile(null, listing)).toBe('fields=numind/NuExtract3-FP8;reasoning=Qwen/Qwen4-35B-A3B-FP8')
    expect(resolveModelProfile({ fields: 'nuextract', reasoning: 'instruct' }, listing)).toBe(
      'fields=numind/NuExtract3-FP8;reasoning=Qwen/Qwen4-35B-A3B-FP8',
    )
    expect(resolveModelProfile({ fields: 'instruct' }, listing)).toBe(
      'fields=Qwen/Qwen4-35B-A3B-FP8;reasoning=Qwen/Qwen4-35B-A3B-FP8',
    )

    let currentNow = NOW
    const listWorkflows = vi.fn(async (input: { status?: unknown }) => {
      if (input.status === 'SUCCESS') {
        return [
          {
            workflowID: 'kei-durable:qwen4-hist:a1',
            status: 'SUCCESS' as const,
            workflowName: 'extractDurableV1',
            workflowClassName: '',
            queueName: KEI_QUEUE.extract,
            priority: KEI_PRIORITY.batch,
            createdAt: NOW - 100_000,
            dequeuedAt: NOW - 55_000,
            completedAt: NOW - 10_000,
          },
        ]
      }
      return []
    })
    const queuedMember = meta({
      workflowId: 'kei-durable:live-m1:a1',
      extractionId: '51000000-0000-4000-8006-000000000021',
      batchExtractionId: BATCH,
      durableStatus: 'QUEUED',
      attemptOutcome: null,
      requestedModels: null,
      modelProfile: 'default',
      modelProfileResolved: false,
    })
    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      listModels: vi.fn(async () => listing),
      readWorkflowMetadata: vi.fn(async () =>
        new Map([
          [
            'kei-durable:qwen4-hist:a1',
            meta({
              workflowId: 'kei-durable:qwen4-hist:a1',
              modelProfile: 'fields=numind/NuExtract3-FP8;reasoning=Qwen/Qwen4-35B-A3B-FP8',
              modelProfileResolved: true,
              durableStatus: 'COMPLETED',
              attemptOutcome: 'COMPLETED',
            }),
          ],
        ]),
      ),
      readBatchMetadata: vi.fn(async () => new Map([[queuedMember.extractionId, queuedMember]])),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 2, markdownBytes: 4096 })),
      now: () => currentNow,
    })

    // First call reads DBOS live queue and uses resolved profile to match Qwen4 history (45s).
    const homeEta = await estimator.enrichRunningBatches([
      { projectContextId: PROJECT, summary: { runningBatch: { batchExtractionId: BATCH } } },
    ])
    expect(homeEta.get(PROJECT)).toEqual({
      estimatedCompletionAt: new Date(NOW + 45_000).toISOString(),
      estimateBasis: 'calibration',
    })

    // Second call within LIVE_QUEUE_TTL_MS reuses the global live DBOS queue read.
    await estimator.estimateLiveBatches([
      {
        ...batch,
        executionStatus: 'QUEUED',
        members: [{ ...batch.members[0]!, extractionId: queuedMember.extractionId, executionStatus: 'QUEUED' }],
      },
    ])
    const liveCallsBeforeExpiry = listWorkflows.mock.calls.filter(([arg]) => Array.isArray(arg.status)).length
    expect(liveCallsBeforeExpiry).toBe(1)

    currentNow += LIVE_QUEUE_TTL_MS
    await estimator.enrichRunningBatches([
      { projectContextId: PROJECT, summary: { runningBatch: { batchExtractionId: BATCH } } },
    ])
    const liveCallsAfterExpiry = listWorkflows.mock.calls.filter(([arg]) => Array.isArray(arg.status)).length
    expect(liveCallsAfterExpiry).toBe(2)
  })

  it('acquires completed members outside the global 100-workflow window by ID without invalidating or looping', async () => {
    const olderCompleted = meta({
      workflowId: 'kei-durable:old-member:a1',
      extractionId: '51000000-0000-4000-8006-000000000031',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const zeroDurationCompleted = meta({
      workflowId: 'kei-durable:zero-member:a1',
      extractionId: '51000000-0000-4000-8006-000000000032',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const queuedSibling = meta({
      workflowId: 'kei-durable:queued-sibling:a1',
      extractionId: '51000000-0000-4000-8006-000000000033',
      batchExtractionId: BATCH,
      durableStatus: 'QUEUED',
      attemptOutcome: null,
      attemptCount: 1,
    })

    const unrelatedWindow: WorkflowStatus[] = Array.from({ length: 100 }, (_, i) => ({
      workflowID: `kei-durable:unrelated-${i}:a1`,
      status: 'SUCCESS' as const,
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 10_000 - i,
      dequeuedAt: NOW - 5_000 - i,
      completedAt: NOW - 1_000 - i,
    }))
    const oldMemberStatus: WorkflowStatus = {
      workflowID: olderCompleted.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 500_000,
      dequeuedAt: NOW - 425_000,
      completedAt: NOW - 400_000,
    }
    const zeroDurationStatus: WorkflowStatus = {
      workflowID: zeroDurationCompleted.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 500_000,
      dequeuedAt: NOW - 400_000,
      completedAt: NOW - 400_000,
    }

    const listWorkflows = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) {
        return [oldMemberStatus, zeroDurationStatus].filter((wf) => input.workflowIDs!.includes(wf.workflowID))
      }
      if (input.status === 'SUCCESS') return unrelatedWindow
      return []
    })

    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      readWorkflowMetadata: vi.fn(async () => new Map()),
      readBatchMetadata: vi.fn(async () =>
        new Map([
          [olderCompleted.extractionId, olderCompleted],
          [zeroDurationCompleted.extractionId, zeroDurationCompleted],
          [queuedSibling.extractionId, queuedSibling],
        ]),
      ),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 2, markdownBytes: 4096 })),
      now: () => NOW,
    })

    const snapshot: BatchExtractionSnapshot = {
      ...batch,
      executionStatus: 'RUNNING',
      members: [
        { ...batch.members[0]!, extractionId: olderCompleted.extractionId, executionStatus: 'COMPLETED', completed: true },
        { ...batch.members[0]!, extractionId: zeroDurationCompleted.extractionId, sourceDocumentId: DOC_2, executionStatus: 'COMPLETED', completed: true },
        { ...batch.members[0]!, extractionId: queuedSibling.extractionId, sourceDocumentId: DOC_3, executionStatus: 'QUEUED' },
      ],
    }

    for (let poll = 0; poll < 3; poll += 1) {
      const result = await estimator.estimateLiveBatches([snapshot])
      expect(result.batchEstimates.get(BATCH)).toMatchObject({
        basis: 'calibration',
        remainingMs: 25_000,
      })
    }

    const globalHistoryReads = listWorkflows.mock.calls.filter(([arg]) => arg.status === 'SUCCESS').length
    const liveQueueReads = listWorkflows.mock.calls.filter(([arg]) => Array.isArray(arg.status)).length
    const byIdReads = listWorkflows.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs)).length
    expect(globalHistoryReads).toBe(1)
    expect(liveQueueReads).toBe(1)
    expect(byIdReads).toBe(1)
  })

  it('acquires a newly completed pilot within CALIBRATION_TTL_MS via settled batch read and via queue departure', async () => {
    const pilotMeta = meta({
      workflowId: 'kei-durable:pilot-1:a1',
      extractionId: '51000000-0000-4000-8006-000000000041',
      batchExtractionId: BATCH,
      durableStatus: 'RUNNING',
      attemptOutcome: null,
      attemptCount: 1,
    })
    const pilotArtifact = { pageCount: 10, markdownBytes: 20_480 }

    // Path A: HTTP /api/batch-extractions list observes the settled pilot once and feeds estimatePreStart.
    const currentNow = NOW
    let pilotCompleted = false
    const listWorkflowsA = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      const pilotRow: WorkflowStatus = {
        workflowID: pilotMeta.workflowId,
        status: pilotCompleted ? 'SUCCESS' : 'PENDING',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 70_000,
        dequeuedAt: NOW - 60_000,
        ...(pilotCompleted ? { completedAt: NOW } : {}),
      }
      if (input.workflowIDs) {
        return input.workflowIDs.includes(pilotMeta.workflowId) ? [pilotRow] : []
      }
      if (input.status === 'SUCCESS') {
        return pilotCompleted ? [pilotRow] : []
      }
      return pilotCompleted ? [] : [pilotRow]
    })
    const readBatchMetadataA = vi.fn(async () =>
      new Map([
        [
          pilotMeta.extractionId,
          pilotCompleted
            ? { ...pilotMeta, durableStatus: 'COMPLETED' as const, attemptOutcome: 'COMPLETED' as const }
            : pilotMeta,
        ],
      ]),
    )
    const estimatorA = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsA }),
      readWorkflowMetadata: vi.fn(async () => new Map()),
      readBatchMetadata: readBatchMetadataA,
      readArtifactMetadata: vi.fn(async () => pilotArtifact),
      now: () => currentNow,
    })

    const initialEstimate = await estimatorA.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(initialEstimate.calibrationSource).toBe('fallback')
    expect(initialEstimate.sampleCount).toBe(0)
    expect(initialEstimate.estimatedMs).toBe(fallbackDurationMs('CATALOG', 10, 20_480))

    pilotCompleted = true
    const completedPilotSnapshot: BatchExtractionSnapshot = {
      ...batch,
      strategy: 'CATALOG',
      executionStatus: 'COMPLETED',
      trial: true,
      members: [
        {
          ...batch.members[0]!,
          extractionId: pilotMeta.extractionId,
          executionStatus: 'COMPLETED',
          completed: true,
        },
      ],
    }
    runtime.createResearcherExtractions.mockReturnValue(
      extractionModule({
        listBatches: vi.fn(async () => [completedPilotSnapshot]),
        readBatch: vi.fn(async () => completedPilotSnapshot),
      }),
    )
    const handlers = createResearcherApiHandlers(
      { researcherAccountId: ACCOUNT } as ResearcherProjectStore,
      { estimator: estimatorA },
    )
    const listUrl = `http://test/api/batch-extractions?projectContextId=${PROJECT}`
    expect((await handlers.GET!(new Request(listUrl))).status).toBe(200)
    expect(readBatchMetadataA).toHaveBeenCalledTimes(1)

    // Subsequent GET within TTL does not re-read metadata for an already observed completed batch.
    expect((await handlers.GET!(new Request(listUrl))).status).toBe(200)
    expect(readBatchMetadataA).toHaveBeenCalledTimes(1)

    // Pre-start estimate within CALIBRATION_TTL_MS now uses the 60s pilot sample without waiting for TTL expiry.
    const postPilotEstimate = await estimatorA.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(postPilotEstimate.calibrationSource).toBe('trial')
    expect(postPilotEstimate.sampleCount).toBe(1)
    expect(postPilotEstimate.estimatedMs).toBe(60_000)

    // Path B: Without any estimateLiveBatches call after completion, live-queue departure triggers by-ID acquisition.
    let nowB = NOW
    let pilotDoneB = false
    const listWorkflowsB = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      const pilotRow: WorkflowStatus = {
        workflowID: pilotMeta.workflowId,
        status: pilotDoneB ? 'SUCCESS' : 'PENDING',
        workflowName: 'extractDurableV1',
        workflowClassName: '',
        queueName: KEI_QUEUE.extract,
        priority: KEI_PRIORITY.batch,
        createdAt: NOW - 70_000,
        dequeuedAt: NOW - 60_000,
        ...(pilotDoneB ? { completedAt: NOW } : {}),
      }
      if (input.workflowIDs) {
        return input.workflowIDs.includes(pilotMeta.workflowId) ? [pilotRow] : []
      }
      if (input.status === 'SUCCESS') return []
      return pilotDoneB ? [] : [pilotRow]
    })
    const estimatorB = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsB }),
      readWorkflowMetadata: vi.fn(async () =>
        new Map([
          [
            pilotMeta.workflowId,
            { ...pilotMeta, durableStatus: 'COMPLETED' as const, attemptOutcome: 'COMPLETED' as const },
          ],
        ]),
      ),
      readBatchMetadata: vi.fn(async () => new Map()),
      readArtifactMetadata: vi.fn(async () => pilotArtifact),
      now: () => nowB,
    })

    const beforeFinishB = await estimatorB.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(beforeFinishB.calibrationSource).toBe('fallback')
    expect(beforeFinishB.sampleCount).toBe(0)

    pilotDoneB = true
    nowB += LIVE_QUEUE_TTL_MS
    const afterFinishB = await estimatorB.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(afterFinishB.calibrationSource).toBe('trial')
    expect(afterFinishB.sampleCount).toBe(1)
    expect(afterFinishB.estimatedMs).toBe(60_000)
  })

  it('recovers after transient acquisition errors, uncommitted outcomes, and leaves main batch operations usable', async () => {
    const pilotMeta = meta({
      workflowId: 'kei-durable:recover-1:a1',
      extractionId: '51000000-0000-4000-8006-000000000051',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const completedRow: WorkflowStatus = {
      workflowID: pilotMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }
    const artifact = { pageCount: 10, markdownBytes: 20_480 }

    // 1. Transient readWorkflowMetadata failure during history acquisition: /estimate degrades, GET list/read stay 200, next call recovers immediately.
    let failHistoryMeta = true
    const estimatorHistory = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn(async (input: { status?: unknown }) =>
          input.status === 'SUCCESS' ? [completedRow] : [],
        ),
      }),
      readWorkflowMetadata: vi.fn(async () => {
        if (failHistoryMeta) {
          failHistoryMeta = false
          throw new Error('temporary metadata outage')
        }
        return new Map([[pilotMeta.workflowId, pilotMeta]])
      }),
      readArtifactMetadata: vi.fn(async () => artifact),
      now: () => NOW,
    })
    runtime.createResearcherExtractions.mockReturnValue(extractionModule())
    const handlers = createResearcherApiHandlers(
      { researcherAccountId: ACCOUNT } as ResearcherProjectStore,
      {
        estimator: estimatorHistory,
        configurations: { read: vi.fn(async () => null) },
        readTargets: vi.fn(async () => ({
          status: 'ok' as const,
          schemaRevision: { schemaRevisionId: REVISION, recordScope: 'records' as const, stabilised: false },
          documents: [
            {
              sourceDocumentId: DOC_2,
              sourceRepresentationRevisionId: '51000000-0000-4000-8002-000000000002',
              artifactReference: REF_2,
              artifactSha256: REF_2,
            },
          ],
        })),
        selectionExists: vi.fn(async () => false),
      },
    )
    const degradedRes = await handlers.POST!(
      new Request('http://test/api/batch-extractions/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectContextId: PROJECT, schemaRevisionId: REVISION, sourceDocumentIds: [DOC_2] }),
      }),
    )
    expect(degradedRes.status).toBe(200)
    expect(await degradedRes.json()).toMatchObject({ available: false, estimatedMs: null, totalPages: 10 })
    expect((await handlers.GET!(new Request(`http://test/api/batch-extractions?projectContextId=${PROJECT}`))).status).toBe(200)
    expect((await handlers.GET!(new Request(`http://test/api/batch-extractions/${BATCH}?projectContextId=${PROJECT}`))).status).toBe(200)

    const recoveredRes = await handlers.POST!(
      new Request('http://test/api/batch-extractions/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectContextId: PROJECT, schemaRevisionId: REVISION, sourceDocumentIds: [DOC_2] }),
      }),
    )
    expect(recoveredRes.status).toBe(200)
    expect(await recoveredRes.json()).toMatchObject({
      available: true,
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })

    // 2. Transient by-ID failure after queue departure does not drop the pending workflow (even within LIVE_QUEUE_TTL_MS).
    let nowDep = NOW
    let departed = false
    let failById = true
    const listWorkflowsDep = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) {
        if (failById) {
          failById = false
          throw new Error('temporary dbos outage')
        }
        return input.workflowIDs.includes(pilotMeta.workflowId) ? [completedRow] : []
      }
      if (input.status === 'SUCCESS') return []
      return departed ? [] : [{ ...completedRow, status: 'PENDING' as const }]
    })
    const estimatorDep = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsDep }),
      readWorkflowMetadata: vi.fn(async () => new Map([[pilotMeta.workflowId, pilotMeta]])),
      readArtifactMetadata: vi.fn(async () => artifact),
      now: () => nowDep,
    })
    await estimatorDep.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    departed = true
    nowDep += LIVE_QUEUE_TTL_MS
    await expect(
      estimatorDep.estimatePreStart({
        projectContextId: PROJECT,
        schemaRevisionId: REVISION,
        strategy: 'CATALOG',
        modelProfile: 'default',
        schemaStabilised: false,
        documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
      }),
    ).rejects.toThrow('temporary dbos outage')

    // Same timestamp (within LIVE_QUEUE_TTL_MS): pending departure is retried and acquired, then not re-read.
    const depRecovered = await estimatorDep.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(depRecovered).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    const byIdBeforeThird = listWorkflowsDep.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs)).length
    await estimatorDep.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(listWorkflowsDep.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs))).toHaveLength(byIdBeforeThird)

    // 3. Uncommitted attemptOutcome (null) is marked retryable rather than prematurely excluded.
    let outcomeCommitted = false
    const readMetaUncommitted = vi.fn(async () =>
      new Map([
        [
          pilotMeta.workflowId,
          outcomeCommitted ? pilotMeta : { ...pilotMeta, durableStatus: 'RUNNING' as const, attemptOutcome: null },
        ],
      ]),
    )
    const estimatorRetry = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
          if (input.workflowIDs) return [completedRow]
          if (input.status === 'SUCCESS') return [completedRow]
          return []
        }),
      }),
      readWorkflowMetadata: readMetaUncommitted,
      readArtifactMetadata: vi.fn(async () => artifact),
      now: () => NOW,
    })
    const firstRetry = await estimatorRetry.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(firstRetry).toMatchObject({ calibrationSource: 'fallback', sampleCount: 0 })

    outcomeCommitted = true
    const secondRetry = await estimatorRetry.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(secondRetry).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    const metaCallsAfterSettle = readMetaUncommitted.mock.calls.length
    await estimatorRetry.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(readMetaUncommitted).toHaveBeenCalledTimes(metaCallsAfterSettle)
  })

  it('coalesces concurrent cold-start, settled-batch, and departure reads without duplicate fetches', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }

    const listing = {
      defaults: { fields: 'nuextract', reasoning: 'instruct' },
      models: [
        { key: 'nuextract', repo: 'numind/NuExtract3-FP8', roles: ['fields'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        { key: 'instruct', repo: 'Qwen/Qwen4-35B-A3B-FP8', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
      ],
    }
    const histMeta = meta({
      workflowId: 'kei-durable:conc-hist:a1',
      modelProfile: 'fields=numind/NuExtract3-FP8;reasoning=Qwen/Qwen4-35B-A3B-FP8',
      modelProfileResolved: true,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const histRow: WorkflowStatus = {
      workflowID: histMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }

    const dListing = deferred<typeof listing>()
    const dHistory = deferred<WorkflowStatus[]>()
    const dLive = deferred<WorkflowStatus[]>()
    const dMeta = deferred<ReadonlyMap<string, ExtractionWorkflowMetadata>>()
    const dArtifact = deferred<{ pageCount: number; markdownBytes: number }>()

    const listModels = vi.fn(() => dListing.promise)
    const listWorkflows = vi.fn((input: { status?: unknown }) =>
      input.status === 'SUCCESS' ? dHistory.promise : dLive.promise,
    )
    const readWorkflowMetadata = vi.fn(() => dMeta.promise)
    const readArtifactMetadata = vi.fn(() => dArtifact.promise)

    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      listModels,
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => NOW,
    })

    const req = {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG' as const,
      requestedModels: null,
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    }
    const p1 = estimator.estimatePreStart(req)
    const p2 = estimator.estimatePreStart(req)
    const p3 = estimator.estimatePreStart(req)

    dListing.resolve(listing)
    dHistory.resolve([histRow])
    dLive.resolve([])
    dMeta.resolve(new Map([[histMeta.workflowId, histMeta]]))
    dArtifact.resolve({ pageCount: 10, markdownBytes: 20_480 })

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    expect(r2).toEqual(r1)
    expect(r3).toEqual(r1)
    expect(listModels).toHaveBeenCalledTimes(1)
    expect(listWorkflows).toHaveBeenCalledTimes(2)
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)
    expect(readArtifactMetadata).toHaveBeenCalledTimes(1)

    // Concurrent settled-batch probes share 1 readBatchMetadata and 1 by-ID listWorkflows.
    const settledMeta = meta({
      workflowId: 'kei-durable:conc-settled:a1',
      extractionId: '51000000-0000-4000-8006-000000000052',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const settledSnap: BatchExtractionSnapshot = {
      ...batch,
      strategy: 'CATALOG',
      executionStatus: 'COMPLETED',
      members: [{ ...batch.members[0]!, extractionId: settledMeta.extractionId, executionStatus: 'COMPLETED', completed: true }],
    }
    const dBatch = deferred<ReadonlyMap<string, ExtractionWorkflowMetadata>>()
    const dById = deferred<WorkflowStatus[]>()
    const readBatchMetadata = vi.fn(() => dBatch.promise)
    const listWorkflowsSettled = vi.fn(async (input: { workflowIDs?: readonly string[] }) =>
      input.workflowIDs ? dById.promise : [],
    )
    const estimatorSettled = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsSettled }),
      readBatchMetadata,
      readWorkflowMetadata: vi.fn(async () => new Map()),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 5, markdownBytes: 10_240 })),
      now: () => NOW,
    })
    const s1 = estimatorSettled.estimateLiveBatches([settledSnap])
    const s2 = estimatorSettled.estimateLiveBatches([settledSnap])
    dBatch.resolve(new Map([[settledMeta.extractionId, settledMeta]]))
    dById.resolve([{ ...histRow, workflowID: settledMeta.workflowId }])
    await Promise.all([s1, s2])
    expect(readBatchMetadata).toHaveBeenCalledTimes(1)
    expect(listWorkflowsSettled.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs))).toHaveLength(1)
    await estimatorSettled.estimateLiveBatches([settledSnap])
    expect(readBatchMetadata).toHaveBeenCalledTimes(1)

    // Concurrent departure probes share 1 by-ID listWorkflows and both receive calibrated sample.
    let depNow = NOW
    let depLeft = false
    const depMeta = meta({
      workflowId: 'kei-durable:conc-dep:a1',
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const depRow: WorkflowStatus = { ...histRow, workflowID: depMeta.workflowId }
    const dDepById = deferred<WorkflowStatus[]>()
    const listWorkflowsDepConc = vi.fn((input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) return dDepById.promise
      if (input.status === 'SUCCESS') return Promise.resolve([])
      return Promise.resolve(depLeft ? [] : [{ ...depRow, status: 'PENDING' as const }])
    })
    const estimatorDepConc = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsDepConc }),
      readWorkflowMetadata: vi.fn(async () => new Map([[depMeta.workflowId, depMeta]])),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 })),
      now: () => depNow,
    })
    await estimatorDepConc.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    depLeft = true
    depNow += LIVE_QUEUE_TTL_MS
    const dp1 = estimatorDepConc.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    const dp2 = estimatorDepConc.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    dDepById.resolve([depRow])
    const [dr1, dr2] = await Promise.all([dp1, dp2])
    expect(dr1).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    expect(dr2).toEqual(dr1)
    expect(listWorkflowsDepConc.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs))).toHaveLength(1)
  })

  it('preserves samples acquired during cache TTL expiry and renewal in both completion orderings', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }
    const pilotMeta = meta({
      workflowId: 'kei-durable:ttl-pilot:a1',
      extractionId: '51000000-0000-4000-8006-000000000061',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const pilotRow: WorkflowStatus = {
      workflowID: pilotMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }
    const completedPilotSnap: BatchExtractionSnapshot = {
      ...batch,
      strategy: 'CATALOG',
      executionStatus: 'COMPLETED',
      trial: true,
      members: [{ ...batch.members[0]!, extractionId: pilotMeta.extractionId, executionStatus: 'COMPLETED', completed: true }],
    }

    // Ordering A: history refresh starts on TTL expiry, pilot acquisition finishes first, then history refresh resolves (without pilot in global window).
    let nowA = NOW
    let dHistoryA: ReturnType<typeof deferred<WorkflowStatus[]>> | null = null
    const estimatorA = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn((input: { status?: unknown; workflowIDs?: readonly string[] }) => {
          if (input.workflowIDs) return Promise.resolve([pilotRow])
          if (input.status === 'SUCCESS') return dHistoryA ? dHistoryA.promise : Promise.resolve([])
          return Promise.resolve([])
        }),
      }),
      readWorkflowMetadata: vi.fn(async () => new Map()),
      readBatchMetadata: vi.fn(async () => new Map([[pilotMeta.extractionId, pilotMeta]])),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 })),
      now: () => nowA,
    })
    await estimatorA.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    nowA += CALIBRATION_TTL_MS
    dHistoryA = deferred<WorkflowStatus[]>()
    const refreshA = estimatorA.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    await estimatorA.estimateLiveBatches([completedPilotSnap])
    dHistoryA.resolve([])
    await refreshA
    const afterA = await estimatorA.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(afterA).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })

    // Ordering B: slow pilot acquisition starts before TTL expiry, history refresh finishes first, then slow pilot completes onto current state.
    let nowB = NOW
    const dSlowPilotById = deferred<WorkflowStatus[]>()
    const estimatorB = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn((input: { status?: unknown; workflowIDs?: readonly string[] }) => {
          if (input.workflowIDs) return dSlowPilotById.promise
          return Promise.resolve([])
        }),
      }),
      readWorkflowMetadata: vi.fn(async () => new Map()),
      readBatchMetadata: vi.fn(async () => new Map([[pilotMeta.extractionId, pilotMeta]])),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 })),
      now: () => nowB,
    })
    await estimatorB.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    const slowPilot = estimatorB.estimateLiveBatches([completedPilotSnap])
    nowB += CALIBRATION_TTL_MS
    const beforeSlowCompletes = await estimatorB.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(beforeSlowCompletes.calibrationSource).toBe('fallback')
    dSlowPilotById.resolve([pilotRow])
    await slowPilot
    const afterSlowCompletes = await estimatorB.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(afterSlowCompletes).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
  })

  it('acquires a settled pilot outside the last 100 global workflows on cold start and keeps it across TTL refresh', async () => {
    let currentNow = NOW
    const pilotMeta = meta({
      workflowId: 'kei-durable:outside-100:a1',
      extractionId: '51000000-0000-4000-8006-000000000071',
      batchExtractionId: BATCH,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const pilotRow: WorkflowStatus = {
      workflowID: pilotMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 700_000,
      dequeuedAt: NOW - 660_000,
      completedAt: NOW - 600_000,
    }
    const unrelated100: WorkflowStatus[] = Array.from({ length: 100 }, (_, i) => ({
      workflowID: `kei-durable:article-${i}:a1`,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 10_000 - i,
      dequeuedAt: NOW - 5_000 - i,
      completedAt: NOW - 1_000 - i,
    }))
    const unrelatedMeta = new Map(
      unrelated100.map((wf) => [
        wf.workflowID,
        meta({
          workflowId: wf.workflowID,
          extractionId: `51000000-0000-4000-8007-${String(wf.workflowID.length).padStart(12, '0')}`,
          projectContextId: '51000000-0000-4000-8000-000000000999',
          schemaRevisionId: '51000000-0000-4000-8004-000000000999',
          strategy: 'ARTICLE',
          durableStatus: 'COMPLETED',
          attemptOutcome: 'COMPLETED',
        }),
      ]),
    )
    const listWorkflows = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) return input.workflowIDs.includes(pilotMeta.workflowId) ? [pilotRow] : []
      if (input.status === 'SUCCESS') return unrelated100
      return []
    })
    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      readWorkflowMetadata: vi.fn(async (ids) => {
        const out = new Map<string, ExtractionWorkflowMetadata>()
        for (const id of ids) {
          const m = unrelatedMeta.get(id)
          if (m) out.set(id, m)
        }
        return out
      }),
      readBatchMetadata: vi.fn(async () => new Map([[pilotMeta.extractionId, pilotMeta]])),
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 })),
      now: () => currentNow,
    })

    // Cold start (historyAt === null): settled batch probe still acquires the pilot outside the 100-workflow window.
    await estimator.estimateLiveBatches([
      {
        ...batch,
        strategy: 'CATALOG',
        executionStatus: 'COMPLETED',
        trial: true,
        members: [{ ...batch.members[0]!, extractionId: pilotMeta.extractionId, executionStatus: 'COMPLETED', completed: true }],
      },
    ])
    const preStartBeforeTtl = await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(preStartBeforeTtl).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })

    // After CALIBRATION_TTL_MS triggers a fresh 100-workflow history read (still excluding pilot), pilot stays calibrated.
    currentNow += CALIBRATION_TTL_MS
    const preStartAfterTtl = await estimator.estimatePreStart({
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG',
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    })
    expect(preStartAfterTtl).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    expect(listWorkflows.mock.calls.filter(([arg]) => arg.status === 'SUCCESS')).toHaveLength(2)
  })

  it('avoids duplicate metadata and workflow reads across repeated polls and TTL renewals', async () => {
    let currentNow = NOW
    const validMeta = meta({
      workflowId: 'kei-durable:valid-dup:a1',
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const pausedMeta = meta({
      workflowId: 'kei-durable:paused-dup:a1',
      durableStatus: 'PAUSED',
      attemptOutcome: 'PAUSED',
      attemptCount: 1,
    })
    const multiMeta = meta({
      workflowId: 'kei-durable:multi-dup:a2',
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 2,
    })
    const newMeta = meta({
      workflowId: 'kei-durable:new-dup:a1',
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
      attemptCount: 1,
    })
    const mkSuccess = (workflowID: string, duration = 60_000): WorkflowStatus => ({
      workflowID,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 100_000,
      dequeuedAt: NOW - duration,
      completedAt: NOW,
    })

    let includeNew = false
    const listWorkflows = vi.fn(async (input: { status?: unknown }) => {
      if (input.status === 'SUCCESS') {
        const rows = [
          mkSuccess(validMeta.workflowId, 60_000),
          mkSuccess(pausedMeta.workflowId, 60_000),
          mkSuccess(multiMeta.workflowId, 60_000),
          mkSuccess('kei-durable:zero-dup:a1', 0),
        ]
        if (includeNew) rows.push(mkSuccess(newMeta.workflowId, 40_000))
        return rows
      }
      return []
    })
    const allMeta = new Map([
      [validMeta.workflowId, validMeta],
      [pausedMeta.workflowId, pausedMeta],
      [multiMeta.workflowId, multiMeta],
      [newMeta.workflowId, newMeta],
    ])
    const readWorkflowMetadata = vi.fn(async (ids: readonly string[]) => {
      const out = new Map<string, ExtractionWorkflowMetadata>()
      for (const id of ids) {
        const m = allMeta.get(id)
        if (m) out.set(id, m)
      }
      return out
    })
    const readArtifactMetadata = vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 }))
    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows }),
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => currentNow,
    })

    const targetReq = {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG' as const,
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOCUMENT, artifactReference: REF_1 }],
    }
    expect(await estimator.estimatePreStart(targetReq)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)
    expect(readWorkflowMetadata.mock.calls[0]![0]).toEqual([
      validMeta.workflowId,
      pausedMeta.workflowId,
      multiMeta.workflowId,
    ])
    expect(readArtifactMetadata).toHaveBeenCalledTimes(1)

    // Repeated read within TTL: zero additional DBOS or metadata calls.
    await estimator.estimatePreStart(targetReq)
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)
    expect(listWorkflows.mock.calls.filter(([arg]) => arg.status === 'SUCCESS')).toHaveLength(1)

    // After TTL renewal: only the 1 new workflow is passed to readWorkflowMetadata; settled sample and exclusions are skipped.
    includeNew = true
    currentNow += CALIBRATION_TTL_MS
    const renewed = await estimator.estimatePreStart(targetReq)
    expect(renewed).toMatchObject({ calibrationSource: 'trial', sampleCount: 2, estimatedMs: 50_000 })
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(2)
    expect(readWorkflowMetadata.mock.calls[1]![0]).toEqual([newMeta.workflowId])
    expect(readArtifactMetadata).toHaveBeenCalledTimes(1)
  })

  it.each(['missing', 'error'] as const)('backs off %s artifact metadata while keeping its timing sample usable', async (failure) => {
    let currentNow = NOW
    let artifactAvailable = false
    const completedMeta = meta({ durableStatus: 'COMPLETED' })
    const completedRow: WorkflowStatus = {
      workflowID: completedMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }
    const readArtifactMetadata = vi.fn(async (ref: string) => {
      if (ref === REF_2) return { pageCount: 5, markdownBytes: 10_240 }
      if (artifactAvailable) return { pageCount: 10, markdownBytes: 20_480 }
      if (failure === 'error') throw new Error('artifact metadata unavailable')
      return null
    })
    const readWorkflowMetadata = vi.fn(async () => new Map([[completedMeta.workflowId, completedMeta]]))
    const estimator = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: vi.fn(async (input: { status?: unknown }) => input.status === 'SUCCESS' ? [completedRow] : []) }),
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => currentNow,
    })
    const req = {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG' as const,
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    }
    const artifactReads = () => readArtifactMetadata.mock.calls.filter(([ref]) => ref === REF_1).length

    for (const offset of [0, 0, ARTIFACT_METADATA_RETRY_MS - 1]) {
      currentNow = NOW + offset
      expect(await estimator.estimatePreStart(req)).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    }
    expect(artifactReads()).toBe(1)

    // Both history acquisition and the following enrichment pass share the failed read's cooldown.
    currentNow = NOW + CALIBRATION_TTL_MS
    await estimator.estimatePreStart(req)
    expect(artifactReads()).toBe(2)
    currentNow += ARTIFACT_METADATA_RETRY_MS - 1
    await estimator.estimatePreStart(req)
    expect(artifactReads()).toBe(2)

    // Hits do not move expiry; simultaneous requests share the first retry at the boundary.
    currentNow += 1
    artifactAvailable = true
    const recovered = await Promise.all([estimator.estimatePreStart(req), estimator.estimatePreStart(req)])
    for (const estimate of recovered) {
      expect(estimate).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 31_500 })
    }
    expect(artifactReads()).toBe(3)
    currentNow += CALIBRATION_TTL_MS
    await estimator.estimatePreStart(req)
    expect(artifactReads()).toBe(3)
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)
  })

  it('recovers missing artifact dimensions in place without duplicating samples or dropping pilots outside the history window', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }

    // 1. Historical sample + concurrent recovery + TTL existing branch
    let currentNow = NOW
    const histMeta = meta({
      workflowId: 'kei-durable:art-rec-hist:a1',
      artifactReference: REF_1,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const histRow: WorkflowStatus = {
      workflowID: histMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }
    let ref1Mode: 'fail' | 'deferred' | 'ok' = 'fail'
    let dRef1 = deferred<{ pageCount: number; markdownBytes: number } | null>()
    const readArtifactMetadata = vi.fn(async (ref: string) => {
      if (ref === REF_2) return { pageCount: 5, markdownBytes: 10_240 }
      if (ref1Mode === 'fail') throw new Error('temporary artifact read failure')
      if (ref1Mode === 'deferred') return dRef1.promise
      return { pageCount: 10, markdownBytes: 20_480 }
    })
    const readWorkflowMetadata = vi.fn(async () => new Map([[histMeta.workflowId, histMeta]]))
    const estimator = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn(async (input: { status?: unknown }) =>
          input.status === 'SUCCESS' ? [histRow] : [],
        ),
      }),
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => currentNow,
    })

    const req = {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG' as const,
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    }

    // Call 1: REF_1 fails -> raw duration (60s) is immediately usable.
    const first = await estimator.estimatePreStart(req)
    expect(first).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 60_000 })
    expect(readArtifactMetadata.mock.calls.filter(([ref]) => ref === REF_1)).toHaveLength(1)

    // Recovery via two concurrent requests shares one REF_1 artifact read and enriches in place (31.5s, sampleCount still 1).
    currentNow += ARTIFACT_METADATA_RETRY_MS
    ref1Mode = 'deferred'
    dRef1 = deferred()
    const p1 = estimator.estimatePreStart(req)
    const p2 = estimator.estimatePreStart(req)
    dRef1.resolve({ pageCount: 10, markdownBytes: 20_480 })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 31_500 })
    expect(r2).toEqual(r1)
    expect(readArtifactMetadata.mock.calls.filter(([ref]) => ref === REF_1)).toHaveLength(2)
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)

    // After TTL renewal hits `existing`, dimensions are already complete -> no re-read and no duplicate sample.
    ref1Mode = 'ok'
    currentNow += CALIBRATION_TTL_MS
    const afterTtl = await estimator.estimatePreStart(req)
    expect(afterTtl).toMatchObject({ calibrationSource: 'trial', sampleCount: 1, estimatedMs: 31_500 })
    expect(readArtifactMetadata.mock.calls.filter(([ref]) => ref === REF_1)).toHaveLength(2)
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)

    // 2. Pilot outside the last 100 global workflows recovers missing artifact dimensions in place.
    const pilotMeta = meta({
      workflowId: 'kei-durable:art-rec-pilot:a1',
      extractionId: '51000000-0000-4000-8006-000000000081',
      batchExtractionId: BATCH,
      artifactReference: REF_1,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const pilotRow: WorkflowStatus = { ...histRow, workflowID: pilotMeta.workflowId }
    const unrelated100: WorkflowStatus[] = Array.from({ length: 100 }, (_, i) => ({
      workflowID: `kei-durable:art-unrel-${i}:a1`,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 10_000 - i,
      dequeuedAt: NOW - 5_000 - i,
      completedAt: NOW - 1_000 - i,
    }))
    let pilotRefAvailable = false
    let pilotNow = NOW
    const listWorkflowsPilot = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) return input.workflowIDs.includes(pilotMeta.workflowId) ? [pilotRow] : []
      if (input.status === 'SUCCESS') return unrelated100
      return []
    })
    const readBatchPilot = vi.fn(async () => new Map([[pilotMeta.extractionId, pilotMeta]]))
    const estimatorPilot = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsPilot }),
      readWorkflowMetadata: vi.fn(async (ids) => {
        const out = new Map<string, ExtractionWorkflowMetadata>()
        for (const id of ids) {
          if (id.startsWith('kei-durable:art-unrel-')) {
            out.set(id, meta({ workflowId: id, projectContextId: '51000000-0000-4000-8000-000000000999', schemaRevisionId: '51000000-0000-4000-8004-000000000999', strategy: 'ARTICLE' }))
          }
        }
        return out
      }),
      readBatchMetadata: readBatchPilot,
      readArtifactMetadata: vi.fn(async (ref) => {
        if (ref === REF_2) return { pageCount: 5, markdownBytes: 10_240 }
        return pilotRefAvailable ? { pageCount: 10, markdownBytes: 20_480 } : null
      }),
      now: () => pilotNow,
    })

    await estimatorPilot.estimateLiveBatches([
      {
        ...batch,
        strategy: 'CATALOG',
        executionStatus: 'COMPLETED',
        trial: true,
        members: [{ ...batch.members[0]!, extractionId: pilotMeta.extractionId, executionStatus: 'COMPLETED', completed: true }],
      },
    ])
    expect(await estimatorPilot.estimatePreStart(req)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })

    pilotRefAvailable = true
    pilotNow += ARTIFACT_METADATA_RETRY_MS
    expect(await estimatorPilot.estimatePreStart(req)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 31_500,
    })
    expect(readBatchPilot).toHaveBeenCalledTimes(1)
    expect(listWorkflowsPilot.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs))).toHaveLength(1)
  })

  it('resolves previously unresolved sample model profiles in place when listModels recovers, including pilots outside the history window', async () => {
    const listing = {
      defaults: { fields: 'nuextract', reasoning: 'instruct' },
      models: [
        { key: 'nuextract', repo: 'numind/NuExtract3-FP8', roles: ['fields'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
        { key: 'instruct', repo: 'Qwen/Qwen4-35B-A3B-FP8', roles: ['fields', 'reasoning'] as ('fields' | 'reasoning')[], reachable: true, serving: true },
      ],
    }

    // 1. Historical sample + TTL existing branch
    let currentNow = NOW
    let listingAvailable = false
    const histMeta = meta({
      workflowId: 'kei-durable:ml-rec-hist:a1',
      requestedModels: null,
      modelProfile: 'default',
      modelProfileResolved: false,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const histRow: WorkflowStatus = {
      workflowID: histMeta.workflowId,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 70_000,
      dequeuedAt: NOW - 60_000,
      completedAt: NOW,
    }
    const readWorkflowMetadata = vi.fn(async () => new Map([[histMeta.workflowId, histMeta]]))
    const readArtifactMetadata = vi.fn(async (ref: string) =>
      ref === REF_1 ? null : { pageCount: 10, markdownBytes: 20_480 },
    )
    const estimator = createExtractionQueueEstimator({
      kei: () => ({
        listWorkflows: vi.fn(async (input: { status?: unknown }) =>
          input.status === 'SUCCESS' ? [histRow] : [],
        ),
      }),
      listModels: vi.fn(async () => {
        if (!listingAvailable) throw new Error('temporary model listing outage')
        return listing
      }),
      readWorkflowMetadata,
      readArtifactMetadata,
      now: () => currentNow,
    })

    const defaultReq = {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'CATALOG' as const,
      requestedModels: null,
      modelProfile: 'default',
      schemaStabilised: false,
      documents: [{ sourceDocumentId: DOC_2, artifactReference: REF_2 }],
    }

    // Call 1: listModels fails -> raw sample stored with unresolved profile, still usable as 'default'.
    expect(await estimator.estimatePreStart(defaultReq)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })

    // Model recovery is immediate even while the artifact remains unavailable and its retry is cooling down.
    listingAvailable = true
    expect(await estimator.estimatePreStart(defaultReq)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)
    expect(readArtifactMetadata.mock.calls.filter(([ref]) => ref === REF_1)).toHaveLength(1)

    // Different model choice falls back (confirming sample profile changed from 'default' to resolved nuextract/instruct).
    expect(
      await estimator.estimatePreStart({
        ...defaultReq,
        requestedModels: { fields: 'instruct' },
      }),
    ).toMatchObject({ calibrationSource: 'fallback', sampleCount: 0 })

    // After TTL renewal hits `existing`, resolved sample remains calibrated with sampleCount: 1 and no extra metadata read.
    currentNow += CALIBRATION_TTL_MS
    expect(await estimator.estimatePreStart(defaultReq)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })
    expect(readWorkflowMetadata).toHaveBeenCalledTimes(1)

    // 2. Pilot outside the last 100 global workflows resolves its profile in place when listModels recovers.
    const pilotMeta = meta({
      workflowId: 'kei-durable:ml-rec-pilot:a1',
      extractionId: '51000000-0000-4000-8006-000000000082',
      batchExtractionId: BATCH,
      requestedModels: null,
      modelProfile: 'default',
      modelProfileResolved: false,
      durableStatus: 'COMPLETED',
      attemptOutcome: 'COMPLETED',
    })
    const pilotRow: WorkflowStatus = { ...histRow, workflowID: pilotMeta.workflowId }
    const unrelated100: WorkflowStatus[] = Array.from({ length: 100 }, (_, i) => ({
      workflowID: `kei-durable:ml-unrel-${i}:a1`,
      status: 'SUCCESS',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 10_000 - i,
      dequeuedAt: NOW - 5_000 - i,
      completedAt: NOW - 1_000 - i,
    }))
    let pilotListingAvailable = false
    const listWorkflowsPilot = vi.fn(async (input: { status?: unknown; workflowIDs?: readonly string[] }) => {
      if (input.workflowIDs) return input.workflowIDs.includes(pilotMeta.workflowId) ? [pilotRow] : []
      if (input.status === 'SUCCESS') return unrelated100
      return []
    })
    const readBatchPilot = vi.fn(async () => new Map([[pilotMeta.extractionId, pilotMeta]]))
    const estimatorPilot = createExtractionQueueEstimator({
      kei: () => ({ listWorkflows: listWorkflowsPilot }),
      listModels: vi.fn(async () => {
        if (!pilotListingAvailable) throw new Error('temporary model listing outage')
        return listing
      }),
      readWorkflowMetadata: vi.fn(async (ids) => {
        const out = new Map<string, ExtractionWorkflowMetadata>()
        for (const id of ids) {
          if (id.startsWith('kei-durable:ml-unrel-')) {
            out.set(id, meta({ workflowId: id, projectContextId: '51000000-0000-4000-8000-000000000999', schemaRevisionId: '51000000-0000-4000-8004-000000000999', strategy: 'ARTICLE' }))
          }
        }
        return out
      }),
      readBatchMetadata: readBatchPilot,
      readArtifactMetadata: vi.fn(async () => ({ pageCount: 10, markdownBytes: 20_480 })),
      now: () => NOW,
    })

    await estimatorPilot.estimateLiveBatches([
      {
        ...batch,
        strategy: 'CATALOG',
        executionStatus: 'COMPLETED',
        trial: true,
        members: [{ ...batch.members[0]!, extractionId: pilotMeta.extractionId, executionStatus: 'COMPLETED', completed: true }],
      },
    ])
    pilotListingAvailable = true
    expect(await estimatorPilot.estimatePreStart(defaultReq)).toMatchObject({
      calibrationSource: 'trial',
      sampleCount: 1,
      estimatedMs: 60_000,
    })
    expect(readBatchPilot).toHaveBeenCalledTimes(1)
    expect(listWorkflowsPilot.mock.calls.filter(([arg]) => Array.isArray(arg.workflowIDs))).toHaveLength(1)
  })

  it('scales fallback and cross-schema calibration by document tokens and template tokens', () => {
    // Same 11-page count, but a dense document + large template produces a realistic multi-minute fallback.
    const sparseSmall = fallbackDurationMs('ARTICLE', 11, 8_000, 800)
    const denseSmall = fallbackDurationMs('ARTICLE', 11, 104_649, 800)
    const denseLarge = fallbackDurationMs('ARTICLE', 11, 104_649, 10_646)
    expect(denseSmall).toBeGreaterThan(sparseSmall)
    expect(denseLarge).toBeGreaterThan(denseSmall * 2)
    expect(denseLarge).toBeGreaterThan(15 * 60_000)

    // Tiny Article doc + tiny template stays at the 15s floor.
    expect(fallbackDurationMs('ARTICLE', 1, 1_200, 700)).toBe(15_000)

    // Cross-schema global calibration scales up from a small template to a large template.
    const smallSchemaSamples: CalibrationSample[] = [0, 1, 2].map((idx) => ({
      projectContextId: `51000000-0000-4000-8000-00000000010${idx}`,
      schemaRevisionId: `51000000-0000-4000-8004-00000000010${idx}`,
      strategy: 'ARTICLE',
      modelProfile: 'default',
      ms: 20_000,
      pageCount: 2,
      markdownBytes: 4_000,
      schemaBytes: 800,
    }))
    const smallTarget = calibrateDuration(smallSchemaSamples, {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'ARTICLE',
      modelProfile: 'default',
      pageCount: 2,
      markdownBytes: 4_000,
      schemaBytes: 800,
    })
    const largeTarget = calibrateDuration(smallSchemaSamples, {
      projectContextId: PROJECT,
      schemaRevisionId: REVISION,
      strategy: 'ARTICLE',
      modelProfile: 'default',
      pageCount: 2,
      markdownBytes: 4_000,
      schemaBytes: 8_000,
    })
    expect(smallTarget).toEqual({ ms: 20_000, source: 'global', sampleCount: 3 })
    expect(largeTarget.source).toBe('global')
    expect(largeTarget.ms).toBeGreaterThan(smallTarget.ms * 2)
  })

  it('uses matching PENDING workflows as a lower bound for candidates and queued members without altering overdue running jobs', () => {
    const TWENTY_FIVE_MIN = 25 * 60_000
    const artifactMetaByRef = new Map([
      [REF_1, { pageCount: 11, markdownBytes: 100_000 }],
      [REF_2, { pageCount: 22, markdownBytes: 200_000 }],
    ])
    const pendingRunning: WorkflowStatus = {
      workflowID: 'kei-durable:pending-slow:a1',
      status: 'PENDING',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.interactive,
      createdAt: NOW - TWENTY_FIVE_MIN,
      dequeuedAt: NOW - TWENTY_FIVE_MIN,
    }
    const pausedWorkflow: WorkflowStatus = {
      workflowID: 'kei-durable:paused-slow:a1',
      status: 'PENDING',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 60 * 60_000,
      dequeuedAt: NOW - 60 * 60_000,
    }
    const queuedSameBatch: WorkflowStatus = {
      workflowID: 'kei-durable:queued-m2:a1',
      status: 'ENQUEUED',
      workflowName: 'extractDurableV1',
      workflowClassName: '',
      queueName: KEI_QUEUE.extract,
      priority: KEI_PRIORITY.batch,
      createdAt: NOW - 60_000,
    }

    const sim = simulateExtractionQueue({
      nowMs: NOW,
      liveWorkflows: [pendingRunning, pausedWorkflow, queuedSameBatch],
      metadataByWorkflowId: new Map<string, ExtractionWorkflowMetadata>([
        [
          pendingRunning.workflowID,
          meta({
            workflowId: pendingRunning.workflowID,
            extractionId: '51000000-0000-4000-8006-000000000101',
            batchExtractionId: BATCH,
            strategy: 'ARTICLE',
            modelProfile: 'fields=qwen4;reasoning=qwen4',
            artifactReference: REF_1,
            durableStatus: 'RUNNING',
            attemptOutcome: null,
          }),
        ],
        [
          pausedWorkflow.workflowID,
          meta({
            workflowId: pausedWorkflow.workflowID,
            extractionId: '51000000-0000-4000-8006-000000000102',
            batchExtractionId: BATCH,
            strategy: 'ARTICLE',
            modelProfile: 'fields=qwen4;reasoning=qwen4',
            artifactReference: REF_1,
            durableStatus: 'PAUSED',
            attemptOutcome: 'PAUSED',
          }),
        ],
        [
          queuedSameBatch.workflowID,
          meta({
            workflowId: queuedSameBatch.workflowID,
            extractionId: '51000000-0000-4000-8006-000000000103',
            batchExtractionId: BATCH,
            strategy: 'ARTICLE',
            modelProfile: 'fields=qwen4;reasoning=qwen4',
            artifactReference: REF_1,
            durableStatus: 'QUEUED',
            attemptOutcome: null,
          }),
        ],
      ]),
      samples: [],
      artifactMetaByRef,
      candidates: [
        {
          documentId: DOCUMENT,
          artifactReference: REF_1,
          projectContextId: PROJECT,
          schemaRevisionId: REVISION,
          strategy: 'ARTICLE',
          modelProfile: 'fields=qwen4;reasoning=qwen4',
          pageCount: 11,
          markdownBytes: 100_000,
          schemaBytes: 800,
        },
        {
          documentId: DOC_2,
          artifactReference: REF_2,
          projectContextId: PROJECT,
          schemaRevisionId: REVISION,
          strategy: 'ARTICLE',
          modelProfile: 'fields=qwen4;reasoning=qwen4',
          pageCount: 22,
          markdownBytes: 200_000,
          schemaBytes: 800,
        },
      ],
    })

    // Overdue running job keeps remainingMs: 0 so polling UIs show "taking longer than estimated".
    expect(sim.byWorkflowId.get(pendingRunning.workflowID)?.remainingMs).toBe(0)
    // Paused workflow does not inflate the lower bound.
    expect(sim.byWorkflowId.has(pausedWorkflow.workflowID)).toBe(false)
    // Queued sibling and exact-document candidate cannot be estimated below the 25-min PENDING elapsed time.
    expect(sim.byWorkflowId.get(queuedSameBatch.workflowID)?.remainingMs).toBeGreaterThanOrEqual(TWENTY_FIVE_MIN)
    expect(sim.candidate?.perDocumentMs[DOCUMENT]).toBe(TWENTY_FIVE_MIN)
    // Double-sized document scales proportionally (2x -> 50 min).
    expect(sim.candidate?.perDocumentMs[DOC_2]).toBe(2 * TWENTY_FIVE_MIN)

    // Different model or schema must not inherit that PENDING lower bound.
    const unrelatedSim = simulateExtractionQueue({
      nowMs: NOW,
      liveWorkflows: [pendingRunning],
      metadataByWorkflowId: new Map<string, ExtractionWorkflowMetadata>([
        [
          pendingRunning.workflowID,
          meta({
            workflowId: pendingRunning.workflowID,
            strategy: 'ARTICLE',
            modelProfile: 'fields=qwen4;reasoning=qwen4',
            artifactReference: REF_1,
            durableStatus: 'RUNNING',
            attemptOutcome: null,
          }),
        ],
      ]),
      samples: [],
      artifactMetaByRef,
      candidates: [
        {
          documentId: DOCUMENT,
          artifactReference: REF_1,
          projectContextId: PROJECT,
          schemaRevisionId: REVISION,
          strategy: 'ARTICLE',
          modelProfile: 'fields=other;reasoning=other',
          pageCount: 11,
          markdownBytes: 100_000,
          schemaBytes: 800,
        },
      ],
    })
    expect(unrelatedSim.candidate?.perDocumentMs[DOCUMENT]).toBeLessThan(TWENTY_FIVE_MIN)
  })
})

describe('/api/batch-extractions/compare projection', () => {
  const SCHEMA_ID = '51000000-0000-4000-8003-000000000001'
  const REV_1 = '51000000-0000-4000-8004-000000000001'
  const REV_2 = '51000000-0000-4000-8004-000000000002'
  const BATCH_1 = '51000000-0000-4000-8007-000000000011'
  const BATCH_2 = '51000000-0000-4000-8007-000000000012'
  const FIELD_AUTHOR = '51000000-0000-4000-8010-000000000001'
  const FIELD_REFS = '51000000-0000-4000-8010-000000000002'

  const docUuid = (index: number) => `51000000-0000-4000-8001-${String(index).padStart(12, '0')}`
  const extUuid = (batchNum: number, index: number) =>
    `51000000-0000-4000-8006-0000000${batchNum}${String(index).padStart(4, '0')}`
  const srcRevUuid = (index: number) => `51000000-0000-4000-8002-${String(index).padStart(12, '0')}`

  function makeSchemaRecord(revisionId: string, revisionNumber: number, withRefs: boolean) {
    return {
      schemaRevisionId: revisionId,
      extractionSchemaId: SCHEMA_ID,
      revisionNumber,
      origin: 'researcher-edit' as const,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      stabilisedAt: null,
      recordScope: 'document' as const,
      schemaTree: {
        recordDescription: 'Pamphlet',
        schemaNodes: [
          { id: FIELD_AUTHOR, name: 'author', type: 'string' },
          ...(withRefs ? [{ id: FIELD_REFS, name: 'references', type: 'array', itemType: 'string' }] : []),
        ],
      },
    }
  }

  function makeDurableValue(
    fieldId: string,
    name: string,
    modelValue: unknown,
    editedValue?: unknown,
    schemaRevisionId = '',
  ) {
    return {
      id: `v-${fieldId}`,
      recordId: 'rec-0',
      fieldId,
      path: ['document', name],
      selectionId: '51000000-0000-4000-8005-000000000001',
      schemaRevisionId,
      node:
        name === 'references'
          ? { id: fieldId, name, type: 'array', itemType: 'string' }
          : { id: fieldId, name, type: 'string' },
      modelValue,
      evidence: [],
      links: [],
      grounding: 'grounded',
      processing: 'saved',
      lineage: [],
      correction:
        editedValue !== undefined
          ? {
              id: '51000000-0000-4000-8011-000000000001',
              projectId: PROJECT,
              extractionId: '51000000-0000-4000-8006-000000000001',
              valueId: `v-${fieldId}`,
              revision: 1,
              feedbackVersion: 1,
              snapshotVersion: 1,
              selectionId: '51000000-0000-4000-8005-000000000001',
              included: true,
              createdAt: new Date('2026-12-02T10:00:00.000Z'),
              decision: {
                action: 'EDITED',
                snapshotVersion: 1,
                expectedRevision: 0,
                value: editedValue,
                evidence: [],
                included: true,
              },
            }
          : null,
      historicalCorrection: null,
      correctionCompatibility: 'compatible',
    }
  }

  function makeComparePage(extractionId: string, schemaRevisionId: string, values: unknown[], feedbackVersion = 0) {
    const stamped = values.map((raw) => {
      const v = raw as { schemaRevisionId?: string }
      return v.schemaRevisionId ? v : { ...v, schemaRevisionId }
    })
    return {
      extractionId,
      snapshotVersion: 1,
      assessmentVersion: 0,
      feedbackVersion,
      finalization: null,
      review: null,
      reviewCounts: { required: stamped.length, approved: 0, edited: 0, rejected: 0, toCheck: stamped.length },
      status: 'COMPLETED' as const,
      coverage: null,
      schemaRevisionId,
      schemaRevisions: [],
      total: stamped.length,
      values: stamped,
      next: null,
    }
  }

  function makeBatchSnapshot(
    batchExtractionId: string,
    schemaRevisionId: string,
    schemaRevisionNumber: number,
    batchNum: number,
    docIndices: number[],
    failedIndices: ReadonlySet<number> = new Set(),
  ): BatchExtractionSnapshot {
    return {
      batchExtractionId,
      projectContextId: PROJECT,
      schemaRevisionId,
      extractionSchemaId: SCHEMA_ID,
      extractionSchemaName: 'Pamphlets',
      schemaRevisionNumber,
      strategy: 'ARTICLE',
      executionStatus: 'COMPLETED',
      createdAt: new Date(`2026-12-0${batchNum}T10:00:00.000Z`),
      trial: true,
      members: docIndices.map((idx) => {
        const failed = failedIndices.has(idx)
        return {
          extractionId: extUuid(batchNum, idx),
          sourceDocumentId: docUuid(idx),
          sourceRepresentationRevisionId: srcRevUuid(idx),
          executionStatus: failed ? 'FAILED' : 'COMPLETED',
          completed: !failed,
          reviewable: !failed,
          missingCount: 0,
          currentReview: null,
        }
      }),
    }
  }

  it('projects both comparisons from one bulk cut read across 55 shared documents', async () => {
    const sharedIndices = Array.from({ length: 55 }, (_, i) => i + 1)
    const failedDocIndex = 56
    const onlyBaselineIndex = 57
    const onlyTargetIndex = 58
    const missingCutIndex = 59

    const batch1 = makeBatchSnapshot(
      BATCH_1,
      REV_1,
      1,
      1,
      [...sharedIndices, failedDocIndex, onlyBaselineIndex, missingCutIndex],
    )
    const batch2 = makeBatchSnapshot(
      BATCH_2,
      REV_2,
      2,
      2,
      [...sharedIndices, failedDocIndex, onlyTargetIndex, missingCutIndex],
      new Set([failedDocIndex]),
    )

    const pages = new Map<string, DurablePage>()
    for (const idx of sharedIndices) {
      const bExt = extUuid(1, idx)
      const tExt = extUuid(2, idx)
      pages.set(
        bExt,
        makeComparePage(bExt, REV_1, [makeDurableValue(FIELD_AUTHOR, 'author', `Author ${idx}`)]) as unknown as DurablePage,
      )
      const changed = idx <= 10
      const editedValue = idx === 1 ? 'Edited Author 1' : undefined
      pages.set(
        tExt,
        makeComparePage(
          tExt,
          REV_2,
          [
            makeDurableValue(
              FIELD_AUTHOR,
              'author',
              changed ? `Updated Author ${idx}` : `Author ${idx}`,
              editedValue,
            ),
            makeDurableValue(FIELD_REFS, 'references', ['Ref A', idx === 1 ? 'Ref B2' : 'Ref B']),
          ],
          editedValue ? 1 : 0,
        ) as unknown as DurablePage,
      )
    }

    const readComparePages = vi.fn(async (ids: readonly string[]) => {
      const subset = new Map<string, DurablePage>()
      for (const id of ids) {
        const p = pages.get(id)
        if (p) subset.set(id, p)
      }
      return subset
    })

    const store = {
      researcherAccountId: ACCOUNT,
      getSchemaRevision: vi.fn(async (_proj: string, _schema: string, revId: string) =>
        revId === REV_1 ? makeSchemaRecord(REV_1, 1, false) : makeSchemaRecord(REV_2, 2, true),
      ),
      getProjectContextWithDocuments: vi.fn(async () => ({
        projectContext: { projectContextId: PROJECT, name: 'Test Project', createdAt: new Date() },
        sourceDocuments: Array.from({ length: 59 }, (_, i) => ({
          sourceDocumentId: docUuid(i + 1),
          name: `Doc ${i + 1}.pdf`,
          createdAt: new Date(),
        })),
      })),
    } as unknown as ResearcherProjectStore

    const module = extractionModule({
      readBatch: vi.fn(async ({ batchExtractionId }: { batchExtractionId: string }) =>
        batchExtractionId === BATCH_1 ? batch1 : batch2,
      ),
    })
    runtime.createResearcherExtractions.mockReturnValue(module)

    const handlers = createResearcherApiHandlers(store, { readComparePages })

    const response = await handlers.GET(
      new Request(
        `http://test/api/batch-extractions/compare?projectContextId=${PROJECT}&baselineBatchId=${BATCH_1}&targetBatchId=${BATCH_2}`,
      ),
    )
    expect(response.status).toBe(200)
    const { model: modelBody, reviewed: reviewedBody } =
      batchCompareProjectionsResponseSchema.parse(await response.json())
    expect(modelBody.basis).toBe('model')
    expect(reviewedBody.basis).toBe('reviewed')
    expect(reviewedBody.generatedAt).toBe(modelBody.generatedAt)
    expect(modelBody.stats).toMatchObject({
      sharedDocs: 55,
      unavailableDocs: 2,
      onlyBaselineDocs: 1,
      onlyTargetDocs: 1,
      changedDocs: 55, // all 55 have new field `references`
    })
    expect(modelBody.columns).toHaveLength(2)
    expect(modelBody.rows).toHaveLength(59)
    // Failed document was excluded from readComparePages and marked unavailable
    expect(readComparePages).toHaveBeenCalledTimes(1)
    expect(readComparePages.mock.calls[0]![0]).toHaveLength(112)
    const cuts = (rows: typeof modelBody.rows) => rows.map((row) => ({
      id: row.sourceDocumentId,
      alignment: row.alignment,
      baseline: [row.baselineSnapshotVersion, row.baselineFeedbackVersion],
      target: [row.targetSnapshotVersion, row.targetFeedbackVersion],
    }))
    expect(cuts(reviewedBody.rows)).toEqual(cuts(modelBody.rows))
    expect(modelBody.rows.find((row) => row.sourceDocumentId === docUuid(failedDocIndex))).toMatchObject({
      alignment: 'unavailable', unavailableReason: 'Later extraction failed.',
    })
    expect(modelBody.rows.find((row) => row.sourceDocumentId === docUuid(missingCutIndex))).toMatchObject({
      alignment: 'unavailable', unavailableReason: 'Saved results are not available in both rounds.',
    })
    const doc1ModelRow = modelBody.rows.find((row) => row.sourceDocumentId === docUuid(1))
    expect(doc1ModelRow?.cells[FIELD_AUTHOR]?.targetSummary).toBe('Updated Author 1')
    expect(doc1ModelRow?.cells[FIELD_REFS]?.compositeEntries).toHaveLength(2)
    expect(doc1ModelRow).toMatchObject({
      baselineSnapshotVersion: 1, baselineFeedbackVersion: 0,
      targetSnapshotVersion: 1, targetFeedbackVersion: 1,
    })
    expect(reviewedBody.rows.find((row) => row.sourceDocumentId === docUuid(1))?.cells[FIELD_AUTHOR]?.targetSummary)
      .toBe('Edited Author 1')
  })

  it('rejects malformed query parameters with 422 and missing batches with 404', async () => {
    const store = { researcherAccountId: ACCOUNT } as ResearcherProjectStore
    const module = extractionModule({
      readBatch: vi.fn(async () => {
        throw new ExtractionError('not_found', 'Missing batch.')
      }),
    })
    runtime.createResearcherExtractions.mockReturnValue(module)
    const handlers = createResearcherApiHandlers(store, {
      readComparePages: vi.fn(async () => new Map()),
    })

    const badUuid = await handlers.GET(
      new Request(
        `http://test/api/batch-extractions/compare?projectContextId=${PROJECT}&baselineBatchId=bad&targetBatchId=${BATCH_2}`,
      ),
    )
    expect(badUuid.status).toBe(422)

    const missing = await handlers.GET(
      new Request(
        `http://test/api/batch-extractions/compare?projectContextId=${PROJECT}&baselineBatchId=${BATCH_1}&targetBatchId=${BATCH_2}`,
      ),
    )
    expect(missing.status).toBe(404)
  })

  it('bulk-loads cross-schema producing revisions when mixed-revision members diverge from batch admission pins', async () => {
    const OTHER_SCHEMA = '51000000-0000-4000-8002-000000000099'
    const REV_CROSS = '51000000-0000-4000-8003-000000000099'
    const FIELD_YEAR = '51000000-0000-4000-8010-000000000003'
    const batch1 = makeBatchSnapshot(BATCH_1, REV_1, 1, 1, [1])
    const batch2 = makeBatchSnapshot(BATCH_2, REV_1, 1, 2, [1])

    const pages = new Map<string, DurablePage>([
      [
        extUuid(1, 1),
        makeComparePage(extUuid(1, 1), REV_1, [
          makeDurableValue(FIELD_AUTHOR, 'author', 'Catalogo', undefined, REV_1),
          makeDurableValue(FIELD_YEAR, 'year', '1901', undefined, REV_1),
        ]) as unknown as DurablePage,
      ],
      [
        extUuid(2, 1),
        makeComparePage(extUuid(2, 1), REV_CROSS, [
          makeDurableValue(FIELD_AUTHOR, 'author', 'Catalogo', undefined, REV_1),
          makeDurableValue(FIELD_YEAR, 'year', '1901', undefined, REV_CROSS),
        ]) as unknown as DurablePage,
      ],
    ])

    const rev1Record = {
      ...makeSchemaRecord(REV_1, 1, false),
      recordScope: 'document' as const,
      schemaTree: {
        recordDescription: 'Pamphlet',
        schemaNodes: [
          { id: FIELD_AUTHOR, name: 'author', type: 'string', description: 'Author v1' },
          { id: FIELD_YEAR, name: 'year', type: 'string', description: 'Year v1' },
        ],
      },
    }
    const revCrossRecord = {
      ...rev1Record,
      schemaRevisionId: REV_CROSS,
      extractionSchemaId: OTHER_SCHEMA,
      revisionNumber: 2,
      schemaTree: {
        recordDescription: 'Pamphlet',
        schemaNodes: [
          { id: FIELD_AUTHOR, name: 'author', type: 'string', description: 'Author v1' },
          { id: FIELD_YEAR, name: 'year', type: 'string', description: 'Year v2 (cross-schema)' },
        ],
      },
    }

    const getSchemaRevisionsByIds = vi.fn(async (_proj: string, ids: readonly string[]) =>
      [rev1Record, revCrossRecord].filter((r) => ids.includes(r.schemaRevisionId)),
    )
    const store = {
      researcherAccountId: ACCOUNT,
      getSchemaRevisionsByIds,
      getSchemaRevision: vi.fn(),
      getProjectContextWithDocuments: vi.fn(async () => ({
        projectContext: { projectContextId: PROJECT, name: 'Test Project', createdAt: new Date() },
        sourceDocuments: [{ sourceDocumentId: docUuid(1), name: 'Doc 1.pdf', createdAt: new Date() }],
      })),
    } as unknown as ResearcherProjectStore

    const module = extractionModule({
      readBatch: vi.fn(async ({ batchExtractionId }: { batchExtractionId: string }) =>
        batchExtractionId === BATCH_1 ? batch1 : batch2,
      ),
    })
    runtime.createResearcherExtractions.mockReturnValue(module)

    const handlers = createResearcherApiHandlers(store, {
      readComparePages: vi.fn(async () => pages),
    })
    const response = await handlers.GET(
      new Request(
        `http://test/api/batch-extractions/compare?projectContextId=${PROJECT}&baselineBatchId=${BATCH_1}&targetBatchId=${BATCH_2}`,
      ),
    )
    expect(response.status).toBe(200)
    expect(getSchemaRevisionsByIds).toHaveBeenCalledTimes(1)
    expect(getSchemaRevisionsByIds.mock.calls[0]![1]).toEqual(expect.arrayContaining([REV_1, REV_CROSS]))

    const { model } = batchCompareProjectionsResponseSchema.parse(await response.json())
    expect(model.producingRevisions).toEqual({ baseline: [REV_1], target: [REV_1, REV_CROSS] })
    const docRow = model.rows[0]!
    expect(docRow.changedCount).toBe(0)
    expect(docRow.definitionOnlyDiffCount).toBe(1)
    expect(docRow.cells[FIELD_AUTHOR]?.fieldRelation).toBe('same-definition')
    expect(docRow.cells[FIELD_YEAR]?.fieldRelation).toBe('different-definition')
    expect(docRow.cells[FIELD_YEAR]?.targetRevisionIds).toEqual([REV_CROSS])
    expect(model.revisions?.[REV_CROSS]?.extractionSchemaId).toBe(OTHER_SCHEMA)
  })
})
