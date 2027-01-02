import { refuseUnusableTemplate } from './calculation-compatibility.js'
/**
 * Owns admission: the identities an Extraction or a Batch Extraction is admitted under, and the transactions that
 * commit each row, its durable coordination head and its dispatch reconciliation on one pooled client (ADR 0012:
 * row-backed work is enqueued in the same transaction as its rows; ADR 0017: the durable head owns the visible
 * lifecycle). New work pins the document's current revision under its row lock; a repeated request replays, and a
 * different one under the same identity conflicts. Every successful admission uses durable execution.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Error as DBOSErrors } from '@dbos-inc/dbos-sdk'
import {
  isUniqueViolation,
  lockExtractionSchemaRow,
  lockModelConfiguration,
  lockSourceDocumentRow,
  stableJson,
  stableUuid,
  withPoolClientTransaction,
  type Database,
  type DatabaseOrm,
  type DatabaseTransaction,
} from 'db'
import { BATCH_EXTRACTION_SELECTION_LIMIT, PILOT_BATCH_SELECTION_LIMIT } from './batch.js'
import { durableStatus } from './durable-contract.js'
import type { ExtractionExecution } from './dependencies.js'
import { ExtractionError } from './errors.js'
import { refuseIncompatibleGliformer } from './gliformer-compatibility.js'
import {
  accountMethod,
  canonicalIntent,
  modelChoice,
  type ActiveSettings,
  type ExtractionMethodIntent,
} from './extraction-method.js'
import { documentAttempts } from './postgres-attempts.js'
import { batchSelectionId, newestEqualBatch, readBatchForResearcher, snapshot } from './postgres-batches.js'
import { ownsResearcherExtraction } from './postgres-ownership.js'
import { refuseRecordScope, storedRecordScope } from './record-scope.js'
import { type RecordScope } from './schema.js'
import { initializeDurableExtraction, DURABLE_RECONCILE } from './durable-repository.js'
import { EXTRACTION_QUEUE, extractionAttributes } from './workflows.js'
import type {
  ExtractionModelChoice,
  ExtractionStrategy,
  RunSingleInput,
  ScheduleBatchInput,
  ScheduleBatchResult,
} from './types.js'

const EXTRACTION_KEY = 'extraction_pkey'
const BATCH_KEY = 'batchExtraction_pkey'

export const METHOD_CHANGED_MESSAGE =
  'Your saved advanced settings changed after this summary was shown. Nothing was started; review the updated summary and start again.'

/** Resolve and validate the executable method against the saved account configuration. */
export async function savedMethodStillCurrent(
  client: Parameters<typeof lockModelConfiguration>[0],
  owner: string,
  strategy: ExtractionStrategy,
  method: ExtractionMethodIntent,
): Promise<boolean> {
  const document = await lockModelConfiguration(client, owner)
  const saved = accountMethod(document, strategy)
  return isDeepStrictEqual(saved, method)
}

/** Lock the parent after the documents and settings, then read the current revision in
 * a fresh statement. Deletion and the foreign key check for a concurrent append
 * both serialize with this admission. Already admitted identities bypass this check. */
async function lockCurrentSchema(
  transaction: DatabaseTransaction,
  client: Parameters<typeof lockExtractionSchemaRow>[0],
  projectContextId: string,
  extractionSchemaId: string,
  schemaRevisionId: string,
) {
  if (!(await lockExtractionSchemaRow(client, projectContextId, extractionSchemaId))) return null
  const head = await transaction.orm.public.SchemaRevision.where({ extractionSchemaId })
    .select('id', 'stabilisedAt').orderBy(revision => revision.revisionNumber.desc()).first()
  return head?.id === schemaRevisionId ? head : null
}

function canonicalIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right))
}
function batchMethod(input: Pick<ScheduleBatchInput, 'strategy' | 'method'>): ExtractionMethodIntent {
  // Single and batch Catalog starts use the same unified settings.
  const method = canonicalIntent(input.method, input.strategy)
  if (method === null) throw new ExtractionError('invalid_request', 'The saved method does not fit this Extraction Strategy.')
  return method
}

/** A batch member's Extraction ID: a replayed batch admission reproduces its members. */
function batchMemberExtractionId(batchExtractionId: string, sourceDocumentId: string): string {
  return stableUuid('batch-member-extraction', stableJson([batchExtractionId, sourceDocumentId]))
}

type AdmissionPins = Readonly<{
  owner: string
  projectContextId: string
  sourceDocumentId: string
  sourceRepresentationRevisionId: string
  schemaRevisionId: string
  extractionSchemaId: string
  strategy: ExtractionStrategy
  requestedModels: ExtractionModelChoice | null
  requestedSettings: ActiveSettings
  schemaTree: unknown
  /** The pinned revision's declared record scope; null while the researcher has not chosen a strategy. */
  recordScope: RecordScope | null
  preprocessId: string
  startPage: number | null
}>

/** The pins an interactive request names, when every one of them exists and belongs to the researcher's project. */
async function resolveAdmission(
  transaction: DatabaseTransaction,
  researcherAccountId: string,
  input: RunSingleInput,
): Promise<AdmissionPins | null> {
  const { orm } = transaction
  const representation = await orm.public.SourceRepresentationRevision.select(
    'sourceDocumentId', 'preprocessId',
  ).first({ id: input.sourceRepresentationRevisionId })
  const document = representation
    ? await orm.public.SourceDocument.select('projectContextId').first({ id: representation.sourceDocumentId })
    : null
  const schema = await orm.public.SchemaRevision.select('extractionSchemaId', 'schemaTree', 'recordScope')
    .first({ id: input.schemaRevisionId })
  const schemaOwner = schema
    ? await orm.public.ExtractionSchema.select('projectContextId').first({ id: schema.extractionSchemaId })
    : null
  const project = document
    ? await orm.public.ProjectContext.select('researcherAccountId').first({ id: document.projectContextId })
    : null
  if (!representation || !document || !schema || !schemaOwner ||
      schemaOwner.projectContextId !== document.projectContextId ||
      !project || project.researcherAccountId !== researcherAccountId)
    return null
  const method = canonicalIntent(input.method, input.strategy)
  if (method === null) throw new ExtractionError('invalid_request', 'The saved method does not fit this Extraction Strategy.')
  return {
    owner: researcherAccountId,
    projectContextId: document.projectContextId,
    sourceDocumentId: representation.sourceDocumentId,
    sourceRepresentationRevisionId: input.sourceRepresentationRevisionId,
    schemaRevisionId: input.schemaRevisionId,
    extractionSchemaId: schema.extractionSchemaId,
    strategy: input.strategy,
    requestedModels: method.models,
    requestedSettings: method.settings,
    schemaTree: schema.schemaTree,
    recordScope: storedRecordScope(schema.recordScope),
    preprocessId: representation.preprocessId,
    startPage: input.startPage ?? null,
  }
}

type AdmittedIdentity = Readonly<{
  sourceDocumentId: string
  sourceRepresentationRevisionId: string
  schemaRevisionId: string
  strategy: string
  requestedModels: unknown
  requestedSettings: unknown
  batchExtractionId: string | null
}>

/** An identical interactive request: the same pins and choices. A batch member's ID is never an interactive one.
 * The start page is not identity: the same whole-document Extraction, whatever page the researcher was reading.
 * Replay also requires a live coordination head. */
function sameAdmission(row: AdmittedIdentity, pins: AdmissionPins): boolean {
  return row.batchExtractionId === null &&
    row.sourceDocumentId === pins.sourceDocumentId &&
    row.sourceRepresentationRevisionId === pins.sourceRepresentationRevisionId &&
    row.schemaRevisionId === pins.schemaRevisionId &&
    row.strategy === pins.strategy &&
    isDeepStrictEqual(modelChoice(row.requestedModels), pins.requestedModels) &&
    isDeepStrictEqual(row.requestedSettings, pins.requestedSettings)
}

/** The replacement owns its restart receipt. The original can be collected
 * independently when it belongs to a template that was later deleted. */
const restartCommandId = (id: string) => stableUuid('extraction-restart', id)

async function sameRestart(client: Parameters<typeof initializeDurableExtraction>[0], input: RunSingleInput) {
  const prior = (await client.query(`SELECT payload FROM extraction_runtime.command
    WHERE id=$1 AND "extractionId"=$2 AND payload->>'action'='restart'`,
    [restartCommandId(input.extractionId), input.extractionId])).rows[0]
  if (!input.restart) return !prior
  return prior?.payload.extractionId === input.restart.extractionId && prior.payload.expectedVersion === input.restart.expectedVersion
}

/** The document and template are locked. Only stop a settled run on this
 * very reading and owned project. A concurrent change, refused insert or
 * failed dispatch rolls the entire replacement back, including this Stop. */
async function stopForReplacement(
  client: Parameters<typeof initializeDurableExtraction>[0],
  pins: AdmissionPins,
  replacementExtractionId: string,
  restart: NonNullable<RunSingleInput['restart']>,
) {
  const { extractionId, expectedVersion } = restart
  const stopped = await client.query(`UPDATE extraction_runtime.head
    SET intent='STOP',acknowledgement='STOPPED',"controlVersion"="controlVersion"+1
    WHERE id=$1 AND "sourceRevisionId"=$2 AND "projectId"=$3 AND NOT deleted
      AND "controlVersion"=$4 AND "pendingSelectionId" IS NULL AND NOT "pendingResume"
      AND intent<>'STOP' AND (acknowledgement='FAILED' OR (acknowledgement='PAUSED' AND intent='PAUSE'))
    RETURNING "controlVersion"`, [extractionId, pins.sourceRepresentationRevisionId, pins.projectContextId, expectedVersion])
  if (!stopped.rowCount)
    throw new ExtractionError('invalid_extraction_pins', 'The open extraction changed. Check its inputs before restarting.')
  const id = restartCommandId(replacementExtractionId)
  const receipt = await client.query(`INSERT INTO extraction_runtime.command (id,"extractionId",payload,response)
    VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [id, replacementExtractionId,
    { id, action: 'restart', extractionId, expectedVersion },
    { controlVersion: stopped.rows[0].controlVersion, status: 'STOPPED', pendingResume: false }])
  if (!receipt.rowCount) throw new ExtractionError('extraction_id_conflict', 'This restart identity has already been used.')
}

/** DBOS refused the workflow ID (workflowIDReusePolicy 'reject'): its Extraction is gone, so the ID is spent. */
function workflowIdInUse(error: unknown): boolean {
  return DBOSErrors.isWorkflowIDInUseError(error)
}

/**
 * Admits one interactive Extraction: its row, its durable head and its dispatch commit together on one pooled client
 * (spec, *Admission: one transaction*), or none does.
 */
export async function admitInteractiveExtraction(
  execution: ExtractionExecution,
  researcherAccountId: string,
  input: RunSingleInput,
  attempt = 0,
): Promise<'created' | 'replayed' | 'conflict' | 'superseded' | 'method-changed' | 'missing'> {
  try {
    return await withPoolClientTransaction(async (transaction, client) => {
      const pins = await resolveAdmission(transaction, researcherAccountId, input)
      if (pins === null) return 'missing'
      const identity = () => transaction.orm.public.Extraction.select(
        'sourceDocumentId', 'sourceRepresentationRevisionId', 'schemaRevisionId', 'strategy',
        'requestedModels', 'requestedSettings', 'batchExtractionId',
      ).first({ id: input.extractionId })
      // Another researcher's Extraction under this ID is concealed behind the same missing answer.
      const replay = async (row: AdmittedIdentity) => {
        const head = await transaction.orm.extraction_runtime.Head.select('id').first({ id: input.extractionId, deleted: false })
        if (head && sameAdmission(row, pins) && await sameRestart(client, input)) return 'replayed' as const
        return await ownsResearcherExtraction(transaction, researcherAccountId, input.extractionId)
          ? 'conflict' as const
          : 'missing' as const
      }
      // Replay resolution comes first: an identical repeat replays even when its revision is superseded now (PR #140).
      const existing = await identity()
      if (existing) return replay(existing)
      // A new identity is admitted only on the document's current revision, decided under the Source Document row
      // lock that reprocess publication also takes (PR #140).
      if (!(await lockSourceDocumentRow(transaction, pins.sourceDocumentId))) return 'missing'
      // A request with this ID may have committed while this one waited for the document lock.
      const raced = await identity()
      if (raced) return replay(raced)
      const current = await transaction.orm.public.SourceRepresentationRevision.where({
        sourceDocumentId: pins.sourceDocumentId,
      }).select('id').orderBy((revision) => revision.revisionNumber.desc()).first()
      // No revision left means the document vanished while this waited for the lock.
      if (!current) return 'missing'
      if (current.id !== pins.sourceRepresentationRevisionId) return 'superseded'
      // After the replay checks, so an identical repeat of an admitted ID still replays: a new Extraction runs only the
      // strategy its revision's record scope names, and a revision that declares none waits for that choice.
      refuseRecordScope(pins.recordScope, pins.strategy)
      // After the replay checks: an identical repeat replays even when the account's settings changed since.
      if (!(await savedMethodStillCurrent(client, pins.owner, pins.strategy,
        { models: pins.requestedModels, settings: pins.requestedSettings })))
        return 'method-changed'

      if (!(await lockCurrentSchema(transaction, client, pins.projectContextId, pins.extractionSchemaId, pins.schemaRevisionId)))
        throw new ExtractionError('invalid_extraction_pins', 'The template changed. Review the current revision before starting.')

      const admittedMethod = { models: pins.requestedModels, settings: pins.requestedSettings }
      refuseIncompatibleGliformer(admittedMethod, pins.schemaTree)
      refuseUnusableTemplate(admittedMethod, pins.schemaTree, pins.strategy)
      // ADR 0020, as Studio's Run: a single run waits while the newest Extraction on this revision, a batch member
      // included, is unfinished. Read under the document lock, so of two concurrent runs one is refused.
      const { heads, candidates } = await documentAttempts(transaction.orm, pins.sourceDocumentId)
      const newest = candidates.find((candidate) => candidate.sourceRepresentationRevisionId === current.id)
      const status = newest && durableStatus(heads.get(newest.id)!)
      if (newest && newest.id !== input.restart?.extractionId && status !== 'COMPLETED' && status !== 'STOPPED')
        throw new ExtractionError('extraction_in_progress',
          'This document\'s latest Extraction is unfinished. No new Extraction was started.', { extractionId: newest.id })
      await transaction.orm.public.Extraction.create({
        id: input.extractionId,
        sourceDocumentId: pins.sourceDocumentId,
        sourceRepresentationRevisionId: pins.sourceRepresentationRevisionId,
        schemaRevisionId: pins.schemaRevisionId,
        strategy: pins.strategy,
        requestedModels: pins.requestedModels,
        requestedSettings: pins.requestedSettings,
        batchExtractionId: null,
        startPage: pins.startPage,
      })
      await initializeDurableExtraction(client,input.extractionId,pins)
      if (input.restart) await stopForReplacement(client, pins, input.extractionId, input.restart)
      await execution.enqueue(client,{workflowName:DURABLE_RECONCILE,
        workflowID:`durable-dispatch:${input.extractionId}`,queueName:EXTRACTION_QUEUE,
        authenticatedUser:pins.owner,attributes:extractionAttributes({...pins,batchExtractionId:null})},input.extractionId)
      return 'created'
    })
  } catch (error) {
    // A concurrent first request committed this primary key: reload and compare in a new transaction (spec, *Replays*).
    // Unrelated constraint errors are not replays.
    if (attempt === 0 && isUniqueViolation(error, EXTRACTION_KEY))
      return admitInteractiveExtraction(execution, researcherAccountId, input, 1)
    if (workflowIdInUse(error)) return 'conflict'
    throw error
  }
}

/**
 * Admits a Batch Extraction: the batch, one durable Extraction per selected Source Document (deterministic IDs) and
 * every member's dispatch commit together on one pooled client. Each member pins its document's
 * current revision under the document's row lock, taken in sorted order so batches and reprocesses never deadlock
 * (PR #140). The researcher's saved method is compared under the account configuration's lock after those, and pinned
 * once on the batch and every member.
 */
export async function admitBatchExtraction(
  database: Database,
  execution: ExtractionExecution,
  researcherAccountId: string,
  input: ScheduleBatchInput,
): Promise<ScheduleBatchResult | null> {
  const method = batchMethod(input)
  const batchExtractionId =
    input.repetition === 'create-new' ? randomUUID() : batchSelectionId({ ...input, method })
  const selected = canonicalIds(input.sourceDocumentIds)
  /** An equal selection committed first: it answers this request when it is this selection with this method. */
  let replayId = batchExtractionId
  const replayedBatch = async (error?: unknown): Promise<ScheduleBatchResult> => {
    const batch = await readBatchForResearcher(
      database,
      researcherAccountId,
      input.projectContextId,
      replayId,
    )
    if (
      !batch ||
      batch.schemaRevisionId !== input.schemaRevisionId ||
      batch.strategy !== input.strategy ||
      !isDeepStrictEqual(batch.requestedModels, method.models) ||
      !isDeepStrictEqual(batch.requestedSettings, method.settings) ||
      batch.members.length !== selected.length ||
      !batch.members.every((member, index) => member.sourceDocumentId === selected[index])
    )
      throw new ExtractionError(
        'batch_conflict',
        'The Batch Extraction identity belongs to another selection.',
        { cause: error },
      )
    return { disposition: 'replayed', batch: snapshot(batch) }
  }
  let opened: 'created' | 'existing' | 'missing' | 'invalid' | 'method-changed' | 'unstabilised'
  try {
    opened = await withPoolClientTransaction(async (transaction, client) => {
      const { orm } = transaction
      if (
        !(await orm.public.ProjectContext.select('id').first({
          id: input.projectContextId,
          researcherAccountId,
        }))
      )
        return 'missing' as const
      if (
        input.sourceDocumentIds.length === 0 ||
        input.sourceDocumentIds.length > BATCH_EXTRACTION_SELECTION_LIMIT ||
        new Set(input.sourceDocumentIds).size !== input.sourceDocumentIds.length
      )
        return 'invalid' as const
      // Match the newest admission, including a Run again with a random ID.
      // A spent deterministic identity must never silently dispatch more work.
      const existingAdmission = async () => {
        if (input.repetition !== 'create-new') {
          const previous = await newestEqualBatch(orm, { ...input, method })
          if (previous) {
            replayId = previous
            return true
          }
        }
        return Boolean(await orm.public.BatchExtraction.select('id').first({ id: batchExtractionId }))
      }
      if (await existingAdmission()) return 'existing' as const
      const schema =
        await orm.public.SchemaRevision.select(
          'extractionSchemaId',
          'schemaTree',
          'recordScope',
          'revisionNumber',
          'stabilisedAt',
        ).first({ id: input.schemaRevisionId })
      const owner = schema
        ? await orm.public.ExtractionSchema.select(
            'projectContextId',
          ).first({ id: schema.extractionSchemaId })
        : null
      if (
        !schema ||
        !owner ||
        owner.projectContextId !== input.projectContextId
      )
        return 'missing' as const
      const current = await orm.public.SchemaRevision.where({
        extractionSchemaId: schema.extractionSchemaId,
      })
        .select('id')
        .orderBy((revision) => revision.revisionNumber.desc())
        .first()
      if (current?.id !== input.schemaRevisionId)
        return 'invalid' as const
      // A pilot round may run against an unstabilised revision; a
      // collection-scale selection may not, until the researcher has reviewed
      // a pilot and stabilised the revision.
      if (
        selected.length > PILOT_BATCH_SELECTION_LIMIT &&
        schema.stabilisedAt === null
      )
        return 'unstabilised' as const
      // An equal selection replayed above; a new batch runs every member under the one strategy its revision's record
      // scope names, refused before any document is locked or member admitted.
      refuseRecordScope(
        storedRecordScope(schema.recordScope),
        input.strategy,
        `Schema Revision ${schema.revisionNumber} of this Batch Extraction`,
      )
      const members: Array<{
        sourceDocumentId: string
        sourceRepresentationRevisionId: string
        preprocessId: string
      }> = []
      // canonicalIds' sorted order is the deadlock guard: batches sharing members lock alike.
      for (const sourceDocumentId of selected) {
        if (
          !(await orm.public.SourceDocument.select('id').first({
            id: sourceDocumentId,
            projectContextId: input.projectContextId,
          }))
        )
          return 'missing' as const
        if (!(await lockSourceDocumentRow(transaction, sourceDocumentId)))
          return 'missing' as const
        const representation =
          await orm.public.SourceRepresentationRevision.where({
            sourceDocumentId,
          })
            .select('id', 'preprocessId')
            .orderBy((revision) => revision.revisionNumber.desc())
            .first()
        if (!representation) return 'invalid' as const
        members.push({
          sourceDocumentId,
          sourceRepresentationRevisionId: representation.id,
          preprocessId: representation.preprocessId,
        })
      }
      // A concurrent first admission or Run again may have committed while these locks were pending.
      // Recheck the selection under the locks before consulting today's settings or dispatching work.
      if (await existingAdmission()) return 'existing' as const
      // Every Source Document row is locked (sorted) before the configuration row, as in single admission.
      if (!(await savedMethodStillCurrent(client, researcherAccountId, input.strategy, method)))
        return 'method-changed' as const

      const currentSchema = await lockCurrentSchema(transaction, client, input.projectContextId, schema.extractionSchemaId, input.schemaRevisionId)
      if (!currentSchema) return 'invalid' as const
      refuseIncompatibleGliformer(method, schema.schemaTree)
      refuseUnusableTemplate(method, schema.schemaTree, input.strategy)
      await orm.public.BatchExtraction.create({
        id: batchExtractionId,
        trial: currentSchema.stabilisedAt === null,
        projectContextId: input.projectContextId,
        schemaRevisionId: input.schemaRevisionId,
        strategy: input.strategy,
        requestedModels: method.models,
        requestedSettings: method.settings,
      })
      for (const member of members)
        await admitBatchMember(orm, client, execution, {
          owner: researcherAccountId,
          projectContextId: input.projectContextId,
          extractionSchemaId: schema.extractionSchemaId,
          schemaRevisionId: input.schemaRevisionId,
          strategy: input.strategy,
          requestedModels: method.models,
          requestedSettings: method.settings,
          batchExtractionId,
          ...member,
        })
      return 'created' as const
    })
  } catch (error) {
    // The batch's primary key: an equal selection committed first. Its pins and method are compared with this request.
    if (!isUniqueViolation(error, BATCH_KEY) && !workflowIdInUse(error)) throw error
    return replayedBatch(error)
  }
  if (opened === 'missing') return null
  if (opened === 'invalid')
    throw new ExtractionError(
      'invalid_extraction_pins',
      'Use the Current Schema Revision and Source Documents in this Project Context with a Source Representation.',
    )
  if (opened === 'method-changed') throw new ExtractionError('method_changed', METHOD_CHANGED_MESSAGE)
  if (opened === 'unstabilised')
    throw new ExtractionError(
      'schema_not_stabilised',
      'Stabilise this Schema Revision before running a Batch Extraction against it.',
    )
  if (opened === 'existing') return replayedBatch()
  const batch = await readBatchForResearcher(
    database,
    researcherAccountId,
    input.projectContextId,
    batchExtractionId,
  )
  if (!batch)
    throw new Error('Persisted Batch Extraction could not be read.')
  return { disposition: 'created', batch: snapshot(batch) }
}

export type BatchMemberAdmission = Readonly<{
  owner: string
  projectContextId: string
  extractionSchemaId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  requestedModels: ExtractionModelChoice | null
  /** The batch's settings, pinned on every member alike. */
  requestedSettings: ActiveSettings
  batchExtractionId: string
  sourceDocumentId: string
  sourceRepresentationRevisionId: string
  preprocessId: string
}>

/** One durable member Extraction and its dispatch, in the batch's admission transaction. */
async function admitBatchMember(
  orm: DatabaseOrm,
  client: Parameters<ExtractionExecution['enqueue']>[0],
  execution: ExtractionExecution,
  member: BatchMemberAdmission,
): Promise<void> {
  const id = batchMemberExtractionId(member.batchExtractionId, member.sourceDocumentId)
  await orm.public.Extraction.create({
    id,
    sourceDocumentId: member.sourceDocumentId,
    sourceRepresentationRevisionId: member.sourceRepresentationRevisionId,
    schemaRevisionId: member.schemaRevisionId,
    strategy: member.strategy,
    requestedModels: member.requestedModels,
    requestedSettings: member.requestedSettings,
    batchExtractionId: member.batchExtractionId,
  })
  const schema = await orm.public.SchemaRevision.select('schemaTree').first({id:member.schemaRevisionId})
  if (!schema) throw new ExtractionError('invalid_extraction_pins','The selected Schema Revision is unavailable.')
  await initializeDurableExtraction(client,id,{...member,
    schemaTree:schema.schemaTree})
  await execution.enqueue(client,{workflowName:DURABLE_RECONCILE,workflowID:`durable-dispatch:${id}`,
    queueName:EXTRACTION_QUEUE,authenticatedUser:member.owner,attributes:extractionAttributes(member)},id)
}
