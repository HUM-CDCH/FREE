import { createContext, useContext } from 'react'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { Target } from '../src/connections.ts'
import type { HardwareReport } from '../src/hardware.ts'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'

export const providers = { 'codex-cli': 'Codex CLI', openai: 'OpenAI', 'openai-compatible': 'OpenAI compatible' }

const errors: Record<string, string> = {
  download_busy: 'A download is in progress. Check PDF models.',
  layout_missing: 'Open PDF models and download Layout before importing a PDF.',
  ocr_missing: 'Download the selected OCR model in PDF models or turn off local OCR.',
  conversion_failed: 'FREE could not read this PDF. Check that the file opens and try again.',
  invalid_pdf: 'Choose a valid PDF.',
  invalid_pdf_size: 'Choose a PDF within the 100 MB size limit.',
  project_busy: 'Wait for the project to finish its current work.',
  invalid_source: 'FREE could not verify the saved source. Check the original PDF.',
  source_changed: 'The local copy changed. Check the original PDF.',
  source_missing: 'The saved source is missing. Check the local archive.',
  source_incomplete: 'Some pages are incomplete. Check the listed pages and try reading with OCR.',
  cancelled: 'Cancelled.',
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
  provider_unavailable: 'The provider did not respond. Check the connection and try again.',
  incompatible_schema: 'The model could not return the required response format.',
  invalid_request: 'Check the entries and try again.',
  duplicate: 'Give each field a different name.',
  save_failed: 'Could not save your changes. Check the available disk space.',
  unknown_call: 'The last request may have been billed. Check before resuming.',
  review_changed: 'There are more recent decisions. Open the latest results.',
  invalid_schema: 'Check the field types, descriptions and names in the template.',
  sample_required: 'Complete a trial with this template revision before approving it.',
  schema_unapproved: 'Review the trial results and approve this template first.',
  invalid_edit: 'This value does not match the field type.',
  unreviewed_values: 'Check the remaining values before finalizing.',
  extraction_not_drained: 'Wait for the extraction to finish saving.',
  terminal_extraction: 'This extraction has ended.',
  xlsx_cell_too_long: 'A value exceeds the XLSX cell limit. Export as CSV or JSON.',
  export_failed: 'Choose a writable folder and the correct file extension.',
  service_unavailable: 'The local service is unavailable. Reopen FREE.',
  context_exceeded: 'The request exceeds the context size for this model.',
  reader_failed: 'Reading stopped. Check the PDF and resume from the last checkpoint.',
}
export const explain = (reason: unknown) => errors[reason instanceof Error ? reason.message : String(reason)] ?? 'Check the inputs and try again.'
export type Work = (label: string, operation: () => Promise<void | string>) => Promise<boolean>
export const Session = createContext<{
  data: WorkspaceState
  work: Work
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

/** A PDF whose extraction has not ended (running, paused, failed or interrupted) admits no other one. */
export const hasOpenJob = (jobs: readonly JobSummary[], sourceId: string) =>
  jobs.some(j => j.inputs.sourceRevisionId === sourceId && !jobControls(j).terminal)

export function isCodexRuntimeUsable(runtime: CodexRuntimeSnapshot | null | undefined): boolean {
  if (runtime == null) return true
  if (runtime.state === 'ready' || runtime.devFallbackAvailable === true) return true
  return runtime.state === 'verifying' && runtime.operation?.phase === 'verify' && !!runtime.installedVersion
}

export function isCodexTargetUnavailable(data: WorkspaceState, target: Target | undefined): boolean {
  return !!target && target.provider === 'codex-cli' && !isCodexRuntimeUsable(data.codexRuntime)
}

export function destination(data: WorkspaceState, role: keyof WorkspaceState['roles']) {
  const target = data.roles[role]
  if (
    target &&
    target.credential !== 'forgotten' &&
    !data.sessionMissing.includes(target.id) &&
    !isCodexTargetUnavailable(data, target)
  ) return target
}

export function formatBytes(bytes: number): string {
  if (bytes < 1e6) return bytes.toLocaleString('en-US') + ' bytes'
  const gb = bytes >= 1e9
  return (bytes / (gb ? 1e9 : 1e6)).toLocaleString('en-US', { maximumFractionDigits: 2 }) + (gb ? ' GB' : ' MB')
}

export function sameTarget(current: Target | undefined, target: Target) {
  return !!current && current.id === target.id && current.provider === target.provider && current.model === target.model &&
    current.baseUrl === target.baseUrl && current.credential === target.credential &&
    current.contextTokens === target.contextTokens && current.maxTokens === target.maxTokens
}
