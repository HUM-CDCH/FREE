import { createContext, useContext } from 'react'
import type { ExtractionSettings } from 'extraction/extraction-method'
import { PROVIDER_LABELS, supportsReasoning, VLLM_RECOVERY_NOTICE } from '../../studio/shared/providerCatalog.ts'
import { SOURCE_DOCUMENT_FILENAME_TOO_LONG } from '../../studio/shared/sourceDocumentFilename.ts'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { Role, Target } from '../src/connections.ts'
import type { HardwareReport } from '../src/hardware.ts'
import { OCR_MODEL_LABELS, ocrModelKind, type OcrModel } from '../src/models.ts'
import { sameCompatBaseUrl } from '../src/provider-url.ts'
import { batchMemberState } from '../src/template-progress.ts'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'

// Keep the familiar spelling in existing Desktop connection and history labels.
export const providers = { ...PROVIDER_LABELS, 'openai-compatible': 'OpenAI compatible' }

export type DesktopProject = Omit<WorkspaceState['projects'][number], 'createdAt' | 'pinned' | 'pinnedAt'> & {
  createdAt?: string
  pinned?: boolean
  pinnedAt?: string | null
}

export type DesktopProjectSource = Omit<WorkspaceState['projectSources'][number], 'createdAt' | 'pageCount'> & {
  documentId?: string
  createdAt?: string
  pageCount?: number | null
}

export type DesktopSource = Omit<WorkspaceState['sources'][number], 'createdAt' | 'pageCount'> & {
  createdAt?: string
  pageCount?: number | null
}

export type DesktopJobSummary = JobSummary & {
  controlVersion?: number
  reviewed?: boolean
  extractionSchemaId?: string | null
  schemaRevisionNumber?: number | null
  schemaRecordScope?: 'document' | 'records' | null
  schemaRecordDescription?: string | null
  schemaName?: string | null
}

export type DesktopExtractionSchemaSummary = {
  id: string
  projectContextId: string
  name: string
  createdAt: string
  latestRevisionId: string | null
  latestRevisionNumber: number | null
  latestOrigin: 'suggestion' | 'researcher-edit' | 'model-edit' | null
  latestSummary: string | null
  latestCreatedAt: string | null
  latestRevisionCreatedAt?: string | null
  latestRevisionOrdinal?: number | null
  latestStabilisedAt: string | null
  latestFieldCount: number
  hasStabilisedRevision: boolean
  extractionCount: number
}

export type DesktopSchemaRecord = Omit<WorkspaceState['schemas'][number], 'definition'> & {
  definition?: unknown
  extractionSchemaId?: string
  revisionNumber?: number
  origin?: 'suggestion' | 'researcher-edit' | 'model-edit'
  summary?: string
  createdAt?: string
  stabilisedAt?: string | null
  sourceCoverage?: SourceCoverage | null
}

/**
 * Additive view of WorkspaceState carrying Wave 2 P1 fields (`projectSources[].documentId`,
 * `extractionSchemas`, `effectiveRoles`, and v4 `schemas` metadata) while remaining 100%
 * compatible with the base `WorkspaceState` type.
 */
export type DesktopWorkspaceState = Omit<
  WorkspaceState,
  'recentActivity' | 'projects' | 'projectSources' | 'sources' | 'schemas' | 'jobs' | 'roles' | 'connectionRecords' | 'routes' | 'keyStates' | 'extractionSettings' | 'credentialGenerations'
> & {
  recentActivity?: WorkspaceState['recentActivity']
  projects: DesktopProject[]
  projectSources: DesktopProjectSource[]
  sources: DesktopSource[]
  schemas: DesktopSchemaRecord[]
  jobs: DesktopJobSummary[]
  roles: Partial<Record<Role | 'fields' | 'reasoning', Target | undefined>>
  connectionRecords?: WorkspaceState['connectionRecords']
  routes?: WorkspaceState['routes']
  keyStates?: WorkspaceState['keyStates']
  extractionSettings?: ExtractionSettings
  extractionSchemas?: DesktopExtractionSchemaSummary[]
  effectiveRoles?: Partial<Record<Role, string | null>>
  credentialGenerations?: Record<string, number>
}

const errors: Record<string, string> = {
  download_busy: 'A download is in progress. Check PDF models.',
  layout_missing: 'Open PDF models and download Layout before importing a PDF.',
  ocr_missing: 'Download the selected OCR model in PDF models or turn off local OCR.',
  conversion_failed: 'FREE could not read this PDF. Check that the file opens and try again.',
  invalid_pdf: 'Choose a valid PDF.',
  invalid_ticket: 'A selected PDF is no longer available. Select it again.',
  filename_too_long: SOURCE_DOCUMENT_FILENAME_TOO_LONG,
  invalid_pdf_size: 'Choose a PDF within the 100 MB size limit.',
  project_busy: 'Wait for the project to finish its current work.',
  unknown_project: 'This project is no longer available. Return to the project list and choose a project.',
  invalid_source: 'FREE could not verify the saved source. Check the original PDF.',
  source_changed: 'The local copy changed. Check the original PDF.',
  interrupted: 'Reading was interrupted. Open the project to retry.',
  source_missing: 'The saved source is missing. Check the local archive.',
  source_incomplete: incompleteSourceHelp([]).summary,
  cancelled: 'Cancelled.',
  reasoning_model_required: 'NuExtract can read fields. Choose a separate instruction model for Reasoning.',
  connection_missing: 'Choose a connection before sending.',
  invalid_connection: 'Check the base URL, model ID and API key.',
  credential_missing: 'The API key is missing. Configure this model again.',
  credential_rejected: 'Access denied. Check the API key or sign in to Codex again.',
  codex_login_failed: 'Could not complete Codex sign-in. Try signing in again.',
  codex_not_installed: 'Codex CLI is not installed. Download Codex CLI or choose another provider.',
  codex_update_required: 'Your installed Codex CLI version needs an update before it can be used.',
  codex_corrupted: 'The local Codex CLI files failed integrity verification. Repair or reinstall Codex CLI.',
  codex_unsupported_target: 'Codex CLI is not available for this operating system or architecture. Use an OpenAI or OpenAI-compatible connection instead.',
  codex_runtime_busy: 'Wait for active Codex tasks, sign-in, or runtime operations to finish and try again.',
  codex_offer_changed: 'The Codex CLI download offer changed. Review the updated details and confirm again.',
  codex_download_failed: 'Could not download Codex CLI from GitHub Releases. Check your internet connection and try again.',
  codex_download_timeout: 'The Codex CLI download timed out. Check your internet connection and try again to resume.',
  codex_source_rejected: 'The Codex CLI download URL was rejected by the security policy.',
  codex_integrity_failed: 'The downloaded Codex CLI archive failed SHA-256 verification. Try downloading again.',
  codex_archive_invalid: 'The downloaded Codex CLI archive is invalid or incomplete. Try downloading again.',
  codex_disk_full: 'Not enough free disk space to download and install Codex CLI. Free up space and try again.',
  codex_unsafe_path: 'FREE refused to use an unsafe Codex runtime folder. Check local folder permissions or links.',
  codex_platform_blocked: 'Your operating system blocked Codex CLI execution. Check security settings or use an API key connection.',
  codex_remove_failed: 'Could not remove Codex CLI files. Make sure no Codex process is running and try again.',
  keyring_unavailable: 'Unlock the system keychain or use a key for this session.',
  model_not_found: 'This provider does not offer the selected model.',
  connection_changed: 'The connection changed. Check the model and destination.',
  inference_timeout: 'No new response data for 30 minutes. The provider may have processed the request. Retrying may cost you again.',
  provider_unavailable: 'The provider did not respond. Check the connection and try again.',
  incompatible_schema: 'The model could not return the required response format.',
  vision_unsupported: 'Choose an extraction model that accepts PDF page images in Configure models.',
  invalid_request: 'Check the entries and try again.',
  request_conflict: 'This request was already used with different inputs. Check the existing work before starting a new request.',
  draining: 'FREE is closing. Reopen FREE and check the project before trying again.',
  secret_in_message: 'Remove the API key from your message before sending.',
  duplicate: 'Give each field a different name.',
  save_failed: 'Could not save your changes. Check the available disk space.',
  unknown_call: 'The last request may have been billed. Check before resuming.',
  review_changed: 'There are more recent decisions. Open the latest results.',
  invalid_schema: 'Check the field types, descriptions and names in the template.',
  unknown_schema: 'This template revision is no longer available. Reopen Templates and choose an available revision.',
  schema_too_large: 'This template exceeds the 4 MiB size limit. Shorten long field descriptions or reduce the number of fields.',
  request_too_large: 'This request exceeds the 16 MB size limit. Shorten the text and try again.',
  result_too_large: 'This result is too large to open. Try a smaller selection.',
  missing_scope: 'Choose whether this template extracts one record per document or many records per document.',
  sample_required: 'Complete a trial with this template revision before approving it.',
  schema_unapproved: 'Review the trial results and approve this template first.',
  schema_not_ready_to_stabilise: 'Complete and finalize a review on this template revision before approving it.',
  revision_conflict: 'The template changed elsewhere. Reload the latest template and try again.',
  stale_schema: 'This template has a newer revision. Reload the latest template before starting a run.',
  extraction_schema_has_extractions: 'This template has extractions and cannot be deleted while those extractions exist.',
  merge_input_too_large: 'The document is too large to combine into one template suggestion. Try a shorter document or fewer documents.',
  model_output_truncated: 'The model response was cut off before finishing. Try a model with a larger output limit or simpler instructions.',
  invalid_model_output: 'The model returned an unexpected response format. Try again or choose another model.',
  schema_import_failed: 'Could not read this Excel workbook. Check that it is a valid .xlsx file without macros or encryption.',
  invalid_selection: 'Check the selected PDFs and their revisions before trying again.',
  attempt_conflict: 'The suggestion has changed. Check its current status before trying again.',
  operation_not_ready: 'Wait for the suggested fields before saving a template.',
  not_found: 'This suggestion is no longer available.',
  invalid_spreadsheet: 'Choose an ordinary .xlsx workbook with distinct column headers in the first row of the first sheet.',
  spreadsheet_no_fields: 'Add at least one field column besides filename to create a template.',
  spreadsheet_depth: 'A column exceeds 60 levels after splitting. Shorten the path or change the separator.',
  spreadsheet_conflict_reserved: 'A column contains an empty or reserved field name. Rename it or change the separator.',
  spreadsheet_conflict: 'Some columns overlap or name both a field and a group. Change the separator or rename the columns.',
  spreadsheet_changed: 'The current spreadsheet changed. Reopen Templates to check the latest revision and try again.',
  unknown_operation: 'This operation is no longer running.',
  invalid_edit: 'This value does not match the field type.',
  control_conflict: 'Another action changed this extraction. Reload and try again.',
  config_conflict: 'Model configuration changed elsewhere. Close and reopen Configure models to review the latest settings before applying.',
  selection_pending: 'Apply or discard staged input changes before resuming.',
  selection_stale: 'The extraction inputs changed while confirming. Reload and try again.',
  method_changed: 'Extraction settings changed. Review the current settings and start again.',
  invalid_extraction_method: 'Calculations require one record per document with full context, plain rendering and semantic verification.',
  selection_invalid: 'Check the revised inputs and try again.',
  parsed_document_unavailable: 'Structured source text is not available for this PDF yet.',
  unreviewed_values: 'Check the remaining values before finalizing.',
  unknown_extraction: 'This extraction or result is no longer available. Reopen the project and check the latest results.',
  extraction_not_drained: 'Wait for the extraction to finish saving.',
  terminal_extraction: 'This extraction has ended.',
  xlsx_cell_too_long: 'A value exceeds the XLSX cell limit. Export as CSV or JSON.',
  service_unavailable: 'The local service is unavailable. Reopen FREE.',
  restart_required: 'Restart FREE to open the restored archive.',
  recovery_required: 'Recover the local archive before continuing.',
  context_exceeded: 'The request exceeds the context size for this model.',
  invalid_command: 'This action is unavailable for the current extraction. Reload its status and try again.',
  invalid_budget: 'The model’s token count or context limit changed. Check the connection and token limits before resuming.',
  invalid_answer: 'The model response did not match the template. Check the extraction inputs before retrying.',
  stale_source: 'The saved source has changed. Check the document revision before resuming.',
  reader_failed: 'Reading stopped. Check the PDF and resume from the last checkpoint.',
  invalid_batch_selection: 'One or more selected documents or template revisions are no longer valid. Review the selection and try again.',
  document_busy: 'This PDF is in use or its work changed. Wait for any import, reread or template suggestion to finish and try again.',
  unknown_batch: 'That batch extraction is no longer available.',
  unknown_ingestion: 'That document import entry is no longer available.',
  claude_not_installed: 'Claude Code CLI is not installed. Install Claude Code and run "claude auth login", or choose another provider.',
  compaction_failed: 'Archive compaction was interrupted after upgrade. Free disk space and reopen FREE to finish compacting.',
}

export function errorCodeOf(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

export function explain(reason: unknown): string {
  const code = errorCodeOf(reason)
  return Object.hasOwn(errors, code) ? errors[code]! : 'Check the inputs and try again.'
}

export function sourceFailureHelp(
  job: DesktopJobSummary | undefined,
  currentRevisionId?: string,
  currentIncompletePages?: readonly number[],
) {
  if (job?.state !== 'failed' || job.error !== 'source_incomplete') return undefined
  const historical = currentRevisionId && currentRevisionId !== job.inputs.sourceRevisionId
  return incompleteSourceHelp(job.inputs.incompletePages, historical ? { incompletePages: currentIncompletePages } : undefined)
}

// The workspace already resolves a saved preference or the installed-engine default.
// Do not silently substitute another model when the selected one is absent.
export function pdfReadingSettings(
  data: Pick<DesktopWorkspaceState, 'modelInventory' | 'preferences'>,
  ocrModel: OcrModel = data.preferences.ocrModel,
  override?: boolean,
) {
  const available = new Set(data.modelInventory.filter(model => model.installed).map(model => model.kind))
  const installed = available.has(ocrModelKind(ocrModel))
  const missing = []
  if (!available.has('layout')) missing.push('Layout (required)')
  if (!installed) missing.push(OCR_MODEL_LABELS[ocrModel])
  if (!available.has('table')) missing.push('TableFormer')
  return { ocr: override ?? installed, ocrModel, missing }
}

export function incompleteSourceHelp(pages: readonly number[], newer?: { incompletePages?: readonly number[] }) {
  const affected = pages.length === 1 ? `page ${pages[0]}` : `pages ${pages.join(', ')}`
  const scope = !pages.length ? 'this PDF' : pages.length > 10 ? `${pages.length} pages` : affected
  let steps = 'In the project, choose Reprocess from the PDF menu, enable Local OCR, then start a new extraction.'
  if (newer) {
    if (!newer.incompletePages) steps = 'Check the current PDF revision in the project before starting a new extraction.'
    else if (!newer.incompletePages.length) steps = 'Start a new extraction using the current PDF revision.'
    else steps = `The current PDF revision also has unread pages. ${steps}`
  }
  return {
    code: 'source_incomplete',
    summary: `${newer ? 'This extraction used an earlier PDF revision. ' : ''}FREE could not fully read ${scope}. ${steps}`,
    detail: (pages.length > 10 ? `Check ${affected}. ` : '')
      + 'Retry and Resume use the same incomplete PDF revision. Your saved values and review decisions are kept.',
  }
}

/** IPC rejects with code strings. Preserve human-readable validation errors from local UI code. */
export function explainDesktopError(reason: unknown): string {
  if (reason instanceof Error && reason.message && !/^[a-z0-9_]+$/.test(reason.message)) {
    return reason.message
  }
  return explain(reason)
}

export type Work = (label: string, operation: () => Promise<void | string>) => Promise<boolean>

export const Session = createContext<{
  data: DesktopWorkspaceState
  work: Work
  refresh?: () => void
  busy: string
  error: string
  notice: string
  connect: () => void
  applyCodexRuntime?: (snapshot: CodexRuntimeSnapshot) => void
  hardware?: HardwareReport | null
  hardwareLoading?: boolean
  refreshHardware?: () => Promise<void>
}>(null!)

export const useSession = () => useContext(Session)

const states = {
  queued: 'QUEUED', running: 'RUNNING', interrupted: 'INTERRUPTED',
  paused: 'PAUSED', stopped: 'STOPPED', complete: 'COMPLETED', failed: 'FAILED',
} as const

export function jobStatus({ state, intent }: JobSummary) {
  if (state === 'running' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSING' : 'STOPPING'
  if (state === 'queued' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSED' : 'STOPPED'
  return states[state]
}

export function jobControls(job: Pick<JobSummary, 'state' | 'intent'>) {
  const status = jobStatus(job as JobSummary)
  const terminal = job.state === 'complete' || job.state === 'stopped'
  return {
    status,
    running: job.state === 'running' || job.state === 'queued',
    terminal,
    canPause: status === 'RUNNING' || status === 'QUEUED',
    canResume: status === 'PAUSED' || status === 'FAILED' || status === 'INTERRUPTED',
    canStop: !terminal && job.intent !== 'STOP',
  }
}

/** Jobs are newest first. Only the latest attempt on this revision gates a single run. */
export function hasOpenJob(jobs: readonly JobSummary[], sourceId: string): boolean {
  const latest = jobs.find(j => j.inputs.sourceRevisionId === sourceId)
  return !!latest && !jobControls(latest).terminal
}

export function isCodexRuntimeUsable(runtime: CodexRuntimeSnapshot | null | undefined): boolean {
  if (runtime == null) return true
  if (runtime.state === 'ready' || runtime.devFallbackAvailable === true) return true
  return runtime.state === 'verifying' && runtime.operation?.phase === 'verify' && !!runtime.installedVersion
}

export function isCodexTargetUnavailable(data: DesktopWorkspaceState, target: Target | undefined): boolean {
  return !!target && target.provider === 'codex-cli' && !isCodexRuntimeUsable(data.codexRuntime)
}

/** Only Template follows Assistant. Older extraction snapshots can still resolve their stored Fields ID. */
export function effectiveRoleTarget(data: DesktopWorkspaceState, role: Role): Target | undefined {
  if (role === 'chat') return data.roles.chat
  if (role === 'schema') return data.roles.schema ?? data.roles.chat
  const extractTarget = data.roles.fields ?? data.roles.extract
  if (extractTarget) return extractTarget
  const effectiveId = data.effectiveRoles?.[role]
  if (effectiveId) {
    const matched = data.connections.find(t => t.id === effectiveId)
    if (matched) return matched
  }
  return undefined
}

/** Describes the fallback target a role inherits when its own explicit assignment is cleared. */
export function roleFallbackSource(
  data: DesktopWorkspaceState,
  role: Role,
): { kind: 'chat' | 'none'; target?: Target } {
  return role === 'schema' && data.roles.chat ? { kind: 'chat', target: data.roles.chat } : { kind: 'none' }
}

/** Only Template may follow the Assistant when its own route is unset. */
export function effectiveRoleSource(
  data: DesktopWorkspaceState,
  role: Role,
): { kind: 'explicit' | 'chat' | 'none'; target?: Target } {
  const explicit = data.roles[role]
  if (explicit) return { kind: 'explicit', target: explicit }
  return roleFallbackSource(data, role)
}

/**
 * Resolves the saved active assignment for a role matching backend `Connections.effective(role)`
 * (excluding forgotten connections, without filtering on local Codex runtime availability or
 * `sessionMissing`, so an unavailable Extraction provider never breaks unrelated HTTP chat/schema calls).
 */
export function assignedTarget(data: DesktopWorkspaceState, role: Role): Target | null {
  const target = effectiveRoleTarget(data, role)
  if (target && target.credential !== 'forgotten') return target
  return null
}

/**
 * Resolves the saved active assignment for `reasoning` matching backend `effectiveRouteTarget('reasoning')`
 * (explicit `reasoning`, falling back to `fields` / `extract`, excluding forgotten connections).
 */
export function assignedReasoningTarget(data: DesktopWorkspaceState): Target | null {
  const target = data.roles.reasoning ?? data.roles.fields ?? effectiveRoleTarget(data, 'extract')
  if (target && target.credential !== 'forgotten') return target
  return null
}

export function destination(data: DesktopWorkspaceState, role: Role) {
  const target = role === 'extract'
    ? (data.roles.fields ?? effectiveRoleTarget(data, 'extract'))
    : effectiveRoleTarget(data, role)
  if (
    target &&
    target.credential !== 'forgotten' &&
    !data.sessionMissing.includes(target.id) &&
    !isCodexTargetUnavailable(data, target)
  ) return target
}

/**
 * Resolves the active `reasoning` extraction destination (falling back to the `fields` / `extract`
 * destination when `reasoning` is not assigned separately).
 */
export function reasoningDestination(data: DesktopWorkspaceState): Target | undefined {
  const target = data.roles.reasoning ?? data.roles.fields ?? effectiveRoleTarget(data, 'extract')
  if (
    target &&
    target.credential !== 'forgotten' &&
    !data.sessionMissing.includes(target.id) &&
    !isCodexTargetUnavailable(data, target)
  ) return target
}

/**
 * Resolves the extraction `fields` target and optional distinct `reasoning` target for dual-role
 * admission, batch opening, and consent disclosure.
 */
export function extractDestinations(data: DesktopWorkspaceState): {
  fields: Target | undefined
  reasoning: Target | undefined
} {
  const fields = destination(data, 'extract')
  const rawReasoning = reasoningDestination(data)
  const reasoning = rawReasoning && (!fields || !sameTarget(fields, rawReasoning)) ? rawReasoning : undefined
  return { fields, reasoning }
}

/** Keep the offered Fields and Reasoning pair stable through chat, Stop and admission.
 * Only public target metadata and the credential generation are in the binding. */
export function extractionModelBinding(data: DesktopWorkspaceState): string {
  const identity = (target: Target | undefined) => target && [
    target.id, target.provider, target.model, target.baseUrl, target.credential,
    target.contextTokens, target.maxTokens, data.credentialGenerations?.[target.id] ?? null,
  ]
  return JSON.stringify([identity(destination(data, 'extract')), identity(reasoningDestination(data))])
}

/** Names the destinations a new extraction or an explicit restart would use. */
export function extractionDestinationsLabel(data: DesktopWorkspaceState): string {
  const name = (target: Target | undefined) => target
    ? `${formatConnectionIdentity(target.id, data.connectionRecords)} · ${target.model} (${target.provider})`
    : 'Unavailable'
  const fields = destination(data, 'extract')
  const reasoning = reasoningDestination(data)
  const recipients = `Field values: ${name(fields)} · Reasoning: ${fields && reasoning && sameTarget(fields, reasoning) ? 'same as field values' : name(reasoning)}`
  return fields?.provider === 'vllm' && supportsReasoning(fields.provider, fields.model)
    ? `${recipients} · ${VLLM_RECOVERY_NOTICE}` : recipients
}

/**
 * Reports whether an explicitly assigned distinct `reasoning` route is blocked by a missing
 * session key or unavailable Codex runtime, so admission surfaces a clear reason instead of
 * silently omitting `reasoningTarget`.
 */
export function blockedReasoningDestinationReason(
  data: DesktopWorkspaceState,
): 'codex' | 'session' | null {
  const fields = data.roles.fields ?? data.roles.extract
  const reasoning = data.roles.reasoning
  if (!reasoning || reasoning.credential === 'forgotten') return null
  if (fields && sameTarget(fields, reasoning)) return null
  if (isCodexTargetUnavailable(data, reasoning)) return 'codex'
  if (data.sessionMissing.includes(reasoning.id)) return 'session'
  return null
}

/** Stable `document.id` for a project source entry (falls back gracefully before Wave 2 adds `documentId`). */
export function projectSourceDocumentId(
  source: DesktopProjectSource,
  revisionToDocumentId?: ReadonlyMap<string, string>,
): string {
  return source.documentId ?? revisionToDocumentId?.get(source.id) ?? source.id
}

export function formatBytes(bytes: number): string {
  if (bytes < 1e6) return bytes.toLocaleString('en-US') + ' bytes'
  const gb = bytes >= 1e9
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString('en-US', { maximumFractionDigits: 2 }) + (gb ? ' GB' : ' MB')
}

export function sameTarget(current: Target | undefined, target: Target) {
  return !!current && current.id === target.id && current.provider === target.provider && current.model === target.model &&
    sameCompatBaseUrl(target.provider, current.baseUrl, target.baseUrl) && current.credential === target.credential &&
    current.contextTokens === target.contextTokens && current.maxTokens === target.maxTokens
}

export function distinctReasoningTarget(fields: Target | undefined, reasoning: Target | undefined): Target | undefined {
  return reasoning && (!fields || !sameTarget(fields, reasoning)) ? reasoning : undefined
}

export function isTargetRecoverable(workspace: DesktopWorkspaceState, jobTarget: Target): boolean {
  const { fields, reasoning } = extractDestinations(workspace)
  if (sameTarget(fields, jobTarget) || sameTarget(reasoning, jobTarget)) return true
  if (workspace.sessionMissing.includes(jobTarget.id)) return false
  if (workspace.connectionRecords?.length) {
    return workspace.connectionRecords.some(
      c =>
        c.state === 'active'
        && c.id === jobTarget.id
        && c.provider === jobTarget.provider
        && sameCompatBaseUrl(jobTarget.provider, c.baseUrl, jobTarget.baseUrl)
        && c.credential === jobTarget.credential,
    )
  }
  return workspace.connections.some(
    t => t.credential !== 'forgotten' && sameTarget(t, jobTarget),
  )
}

export function jobTargetsMatchLive(
  inputs: { target: Target; reasoningTarget?: Target },
  currentFields: Target | undefined,
  currentReasoning?: Target | undefined,
): boolean {
  if (!sameTarget(currentFields, inputs.target)) return false
  const jobReasoning = distinctReasoningTarget(inputs.target, inputs.reasoningTarget)
  const liveReasoning = distinctReasoningTarget(currentFields, currentReasoning)
  if (jobReasoning) {
    return sameTarget(liveReasoning ?? currentFields, jobReasoning)
  }
  return !liveReasoning
}

/**
 * Prefer the newest working batch, then the newest paused one, as in the directory.
 * Once selected, Stop also ends its paused members (including interrupted
 * jobs, exposed as PAUSED in the shared grid). Failed jobs keep Retry.
 */
export function stoppableActiveBatchJobs(jobs: readonly DesktopJobSummary[], batchId?: string): DesktopJobSummary[] {
  const members = jobs.filter(j =>
    (j.inputs.mode === 'batch' || j.inputs.mode === 'sample' || Boolean(j.inputs.batchId))
    && jobControls(j).canStop && j.state !== 'failed',
  )
  const lead = batchId === undefined
    ? members.find(j => batchMemberState(j.state, j.intent) === 'working') ?? members[0]
    : undefined
  const selected = batchId ?? lead?.inputs.batchId ?? lead?.id
  return selected ? members.filter(j => (j.inputs.batchId ?? j.id) === selected) : []
}

/**
 * Stops every unfinished job in the active batch/pilot. If one member transitioned to a terminal
 * state (`terminal_extraction`) between the last poll and Stop, ignores that error and continues
 * stopping all remaining jobs; surfaces any genuine non-terminal error after attempting every job.
 */
export async function stopActiveBatchJobs(
  jobs: readonly DesktopJobSummary[],
  stopJob: (id: string) => Promise<unknown>,
  batchId?: string,
): Promise<void> {
  const runningBatchJobs = stoppableActiveBatchJobs(jobs, batchId)
  let firstError: unknown = null
  let hasError = false
  for (const batchJob of runningBatchJobs) {
    try {
      await stopJob(batchJob.id)
    } catch (reason) {
      if (errorCodeOf(reason) === 'terminal_extraction') continue
      if (!hasError) {
        hasError = true
        firstError = reason
      }
    }
  }
  if (hasError) throw firstError
}

export type NamedConnectionRecord = { id: string; name?: string | null }

/** Short stable 8-character identifier prefix for a connection ID (P4R8-11). */
export function shortConnectionId(id: string | null | undefined): string {
  const trimmed = id?.trim() ?? ''
  if (!trimmed) return ''
  return `#${trimmed.slice(0, 8)}`
}

/**
 * Formats a connection's display identity from live `connectionRecords` (or optional `fallbackName`),
 * appending a short stable connection ID (`#a1b2c3d4`) whenever multiple connections share a name
 * or the connection is historical / missing from live `connectionRecords` (P4R8-11).
 */
export function formatConnectionIdentity(
  connectionId: string | null | undefined,
  connectionRecords?: readonly NamedConnectionRecord[] | null,
  fallbackName?: string | null,
): string {
  const id = connectionId?.trim() ?? ''
  const shortId = shortConnectionId(id)
  const records = connectionRecords ?? []
  const live = id ? records.find(record => record.id === id) : undefined
  const liveName = live?.name?.trim() || ''
  const name = liveName || fallbackName?.trim() || ''
  if (!name) return shortId ? `Connection (${shortId})` : ''
  const normalized = name.toLowerCase()
  const duplicateName =
    records.filter(record => (record.name?.trim().toLowerCase() ?? '') === normalized).length > 1
  const historicalOrUnknown = Boolean(id && records.length > 0 && !live)
  return (duplicateName || historicalOrUnknown) && shortId ? `${name} (${shortId})` : name
}
