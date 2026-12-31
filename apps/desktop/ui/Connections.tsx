import { type RefObject, useContext, useEffect, useId, useRef, useState } from 'react'
import { providerDescriptors } from '../../studio/shared/providerCatalog.ts'
import { PROVIDER_FIXED_BASE_URLS } from '../src/provider-url.ts'
import { ConnectionField, FIELD_CLASS } from '../../studio/src/providerConfig/ConnectionField'
import ProviderConfigPage from '../../studio/src/providerConfig/ProviderConfigPage'
import { ProviderConfigApiContext } from '../../studio/src/providerConfigApi'
import { Button, Pill } from '../../studio/src/ui'
import type {
  CodexCancelResult,
  CodexRemoveResult,
  CodexRuntimePhase,
  CodexRuntimeSnapshot,
  CodexVerifyResult,
} from '../src/codex-runtime.ts'
import type { Role, Spec, Target } from '../src/connections.ts'
import type {
  CodexAuthErrorCode,
  CodexAuthStatus,
  CodexCatalogResult,
  CodexLoginStartResult,
} from '../src/transport.ts'
import { call } from './native.ts'
import {
  effectiveRoleSource,
  explain,
  formatBytes,
  formatConnectionIdentity,
  isCodexRuntimeUsable,
  providers,
  roleFallbackSource,
  useSession,
} from './session.ts'

const roles = { chat: 'Chat', schema: 'Template suggestions', extract: 'Extraction' }
const credentials = { none: 'No API key', session: 'Session only', remembered: 'System keychain', forgotten: 'Removal pending' }
const keyProps = { type: 'password', autoComplete: 'off', spellCheck: false, maxLength: 4096, className: FIELD_CLASS }

export type CodexAuthState = CodexAuthStatus['state']
export type { CodexAuthErrorCode, CodexAuthStatus, CodexLoginStartResult }

export type CodexCatalogState =
  | { phase: 'loading' }
  | { phase: 'done'; result: CodexCatalogResult }
  | { phase: 'error' }

export type HttpModelsState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'done'; models: { id: string }[] }
  | { phase: 'error'; message: string }

type Invoke = <T>(method: string, params?: object) => Promise<T>

const AUTH_ERROR_CODES = new Set<CodexAuthErrorCode>([
  'codex_login_failed',
  'codex_platform_blocked',
  'keyring_unavailable',
  'provider_unavailable',
  'credential_rejected',
  'cancelled',
])

function extractAuthErrorCode(reason: unknown, fallback: CodexAuthErrorCode = 'provider_unavailable'): CodexAuthErrorCode {
  const code = reason instanceof Error ? reason.message : String(reason)
  return AUTH_ERROR_CODES.has(code as CodexAuthErrorCode) ? (code as CodexAuthErrorCode) : fallback
}

export function deriveInitialCodexAuth(
  initialCatalog?: CodexCatalogState,
  initialAuth?: CodexAuthStatus,
): CodexAuthStatus {
  if (initialAuth) return initialAuth
  if (!initialCatalog || initialCatalog.phase === 'loading') return { state: 'unauthenticated' }
  if (initialCatalog.phase === 'error') return { state: 'error', errorCode: 'provider_unavailable' }
  switch (initialCatalog.result.status) {
    case 'not_installed': return { state: 'not_installed' }
    case 'unauthenticated': return { state: 'unauthenticated' }
    case 'ready': return { state: 'authenticated' }
    case 'error': return { state: 'error', errorCode: 'provider_unavailable' }
  }
}

export function resolveCodexSelection(current: string, result: CodexCatalogResult): string {
  if (result.status !== 'ready' || !result.models.length) return ''
  if (current && result.models.some(m => m.id === current)) return current
  return result.models.find(m => m.isDefault)?.id ?? result.models[0].id
}

export function codexCatalogMessage(state: CodexCatalogState): { tone: 'status' | 'alert'; text: string } | null {
  if (state.phase === 'loading') return { tone: 'status', text: 'Checking available Codex models…' }
  if (state.phase === 'error') {
    return { tone: 'alert', text: 'Could not read available Codex models. Check your Codex sign-in and click Refresh models.' }
  }
  const { status, models } = state.result
  if (status === 'not_installed') {
    return { tone: 'alert', text: 'Codex CLI is not installed. Download Codex CLI above or use an OpenAI or OpenAI-compatible API connection.' }
  }
  if (status === 'unauthenticated') {
    return { tone: 'alert', text: 'Not signed in to Codex. Click Sign in with Codex below, then click Refresh models.' }
  }
  if (status === 'error') {
    return { tone: 'alert', text: 'Could not load Codex models. Check your Codex sign-in and click Refresh models.' }
  }
  if (!models.length) {
    return { tone: 'status', text: 'No compatible Codex models were returned. Sign in with Codex again or click Refresh models.' }
  }
  return null
}

export function isCodexRuntimeBusy(runtime: CodexRuntimeSnapshot | null | undefined): boolean {
  return runtime?.state === 'downloading' || runtime?.state === 'verifying' || !!runtime?.operation
}

export function codexOperationLabel(phase?: CodexRuntimePhase): string {
  switch (phase) {
    case 'download': return 'Downloading Codex CLI…'
    case 'verify_archive': return 'Verifying archive SHA-256…'
    case 'extract': return 'Extracting and verifying files…'
    case 'publish': return 'Finalizing installation…'
    case 'remove': return 'Removing Codex CLI…'
    case 'verify': return 'Verifying Codex CLI…'
    default: return 'Verifying Codex CLI…'
  }
}

export function codexRuntimeStatusMeta(
  runtime: CodexRuntimeSnapshot,
): { label: string; tone: 'neutral' | 'accent' | 'success' | 'stale' | 'danger' } {
  if (!runtime.supported) return { label: 'Unsupported', tone: 'danger' }
  if (runtime.operation?.phase === 'remove') return { label: 'Removing', tone: 'accent' }
  switch (runtime.state) {
    case 'ready':
      return { label: 'Installed', tone: 'success' }
    case 'downloading': {
      const phase = runtime.operation?.phase
      if (phase === 'extract') return { label: 'Installing', tone: 'accent' }
      if (phase === 'verify_archive') return { label: 'Verifying', tone: 'accent' }
      if (phase === 'publish') return { label: 'Finalizing', tone: 'accent' }
      return { label: 'Downloading', tone: 'accent' }
    }
    case 'verifying': {
      const phase = runtime.operation?.phase
      if (phase === 'extract') return { label: 'Installing', tone: 'accent' }
      if (phase === 'publish') return { label: 'Finalizing', tone: 'accent' }
      return { label: 'Verifying', tone: 'accent' }
    }
    case 'update_required':
      return { label: 'Update required', tone: 'stale' }
    case 'corrupted':
      return { label: 'Integrity error', tone: 'danger' }
    case 'error':
      return { label: 'Error', tone: 'danger' }
    case 'not_installed':
      return runtime.partialBytes > 0
        ? { label: `Partial (${formatBytes(runtime.partialBytes)})`, tone: 'stale' }
        : { label: 'Not installed', tone: 'neutral' }
    default:
      return { label: 'Unavailable', tone: 'danger' }
  }
}

export function codexInstallActionLabel(runtime: CodexRuntimeSnapshot): string {
  switch (runtime.state) {
    case 'update_required': return 'Update Codex CLI'
    case 'corrupted': return 'Repair Codex CLI'
    case 'error':
      if (runtime.errorCode === 'codex_unsafe_path' || runtime.errorCode === 'codex_platform_blocked') {
        return 'Reinstall Codex CLI'
      }
      return runtime.partialBytes > 0 ? 'Resume Codex CLI download' : 'Retry Codex CLI download'
    default: return runtime.partialBytes > 0 ? 'Resume Codex CLI download' : 'Download Codex CLI'
  }
}

export function savedCodexRuntimeBadge(
  runtime: CodexRuntimeSnapshot | null | undefined,
): { label: string; tone: 'stale' | 'danger' | 'accent' } | null {
  if (!runtime || isCodexRuntimeUsable(runtime)) return null
  if (!runtime.supported) return { label: 'Unsupported platform', tone: 'danger' }
  switch (runtime.state) {
    case 'not_installed': return { label: 'Runtime not installed', tone: 'stale' }
    case 'update_required': return { label: 'Runtime update required', tone: 'stale' }
    case 'corrupted': return { label: 'Runtime integrity error', tone: 'danger' }
    case 'downloading':
    case 'verifying': return { label: 'Runtime busy', tone: 'accent' }
    case 'error': return { label: 'Runtime unavailable', tone: 'danger' }
    default: return { label: 'Runtime unavailable', tone: 'danger' }
  }
}

export function canSubmitConnection(
  provider: Spec['provider'],
  codexState: CodexCatalogState,
  codexModel: string,
  codexRuntimeReady = true,
  codexAuthState: CodexAuthState = 'authenticated',
  authBusy = false,
): boolean {
  if (provider !== 'codex-cli') return true
  if (!codexRuntimeReady || codexAuthState !== 'authenticated' || authBusy) return false
  return codexState.phase === 'done' &&
    codexState.result.status === 'ready' &&
    codexState.result.models.some(m => m.id === codexModel)
}

export async function installCodexRuntimeFlow(
  invoke: Invoke,
  offerId: string,
  applySnapshot?: (snapshot: CodexRuntimeSnapshot) => void,
): Promise<CodexRuntimeSnapshot> {
  const snapshot = await invoke<CodexRuntimeSnapshot>('codexRuntimeInstall', { offerId, confirmed: true })
  if (snapshot) applySnapshot?.(snapshot)
  return snapshot
}

export async function cancelCodexRuntimeFlow(
  invoke: Invoke,
): Promise<{ cancelled: boolean; notice: string }> {
  const res = await invoke<CodexCancelResult>('codexRuntimeCancel', {})
  const cancelled = !!res?.cancelled
  return {
    cancelled,
    notice: cancelled
      ? 'Cancelling Codex CLI download…'
      : 'Codex CLI installation is finalizing and could not be cancelled.',
  }
}

export async function verifyCodexRuntimeFlow(
  invoke: Invoke,
): Promise<{ result: CodexVerifyResult; feedback: { tone: 'status' | 'alert'; text: string } }> {
  const result = await invoke<CodexVerifyResult>('codexRuntimeVerify', {})
  if (result?.valid) {
    return {
      result,
      feedback: { tone: 'status', text: 'Codex CLI integrity verified (SHA-256 matched).' },
    }
  }
  const reason = result?.errorCode ?? (result?.state === 'not_installed' ? 'codex_not_installed' : 'codex_corrupted')
  return {
    result: result ?? { valid: false, state: 'corrupted', errorCode: 'codex_corrupted' },
    feedback: { tone: 'alert', text: explain(reason) },
  }
}

export async function removeCodexRuntimeFlow(
  invoke: Invoke,
  options: {
    signOut?: boolean
    onSignedOut?: () => void
    onRemoved?: () => void
  } = {},
): Promise<{ removed: boolean; signedOut: boolean; notice: string }> {
  let signedOut = false
  if (options.signOut) {
    await invoke<{ state: 'unauthenticated' }>('codexLogout', {})
    signedOut = true
    options.onSignedOut?.()
  }
  try {
    const res = await invoke<CodexRemoveResult>('codexRuntimeRemove', { confirmed: true })
    const removed = !!res?.removed
    options.onRemoved?.()
    if (signedOut) {
      return {
        removed,
        signedOut: true,
        notice: removed ? 'Signed out and removed Codex CLI.' : 'Signed out of Codex. No local binaries were present.',
      }
    }
    return {
      removed,
      signedOut: false,
      notice: removed ? 'Codex CLI removed.' : 'No local Codex CLI files were present.',
    }
  } catch (reason) {
    if (signedOut) {
      throw Error(reason instanceof Error ? reason.message : String(reason))
    }
    throw reason
  }
}

export async function fetchCodexModels(
  invoke: Invoke,
  currentModel: string,
): Promise<{ state: CodexCatalogState; model: string }> {
  try {
    const result = await invoke<CodexCatalogResult>('codexModels', {})
    return {
      state: { phase: 'done', result },
      model: resolveCodexSelection(currentModel, result),
    }
  } catch {
    return { state: { phase: 'error' }, model: '' }
  }
}

export async function fetchCodexAuthStatus(invoke: Invoke): Promise<CodexAuthStatus> {
  try {
    return await invoke<CodexAuthStatus>('codexAuthStatus', {})
  } catch (reason) {
    return { state: 'error', errorCode: extractAuthErrorCode(reason) }
  }
}

export async function startCodexLoginFlow(
  invoke: Invoke,
  isStale?: () => boolean,
): Promise<{ status: CodexAuthStatus; browserOpened: boolean }> {
  try {
    const started = await invoke<CodexLoginStartResult>('codexLoginStart', {})
    if (isStale?.()) {
      await cancelCodexLoginFlow(invoke)
      return { status: { state: 'unauthenticated' }, browserOpened: false }
    }
    const status: CodexAuthStatus = {
      state: 'pending',
      loginId: started.loginId,
      authUrl: started.authUrl,
    }
    let browserOpened = false
    if (started.authUrl) {
      try {
        await invoke<null>('openCodexLoginUrl', { url: started.authUrl })
        browserOpened = true
      } catch {
        browserOpened = false
      }
      if (isStale?.()) {
        await cancelCodexLoginFlow(invoke)
        return { status: { state: 'unauthenticated' }, browserOpened: false }
      }
    }
    return { status, browserOpened }
  } catch (reason) {
    return {
      status: { state: 'error', errorCode: extractAuthErrorCode(reason, 'codex_login_failed') },
      browserOpened: false,
    }
  }
}

export async function cancelCodexLoginFlow(invoke: Invoke): Promise<CodexAuthStatus> {
  try {
    await invoke<{ cancelled: boolean }>('codexLoginCancel', {})
  } catch {
    // Cancel is best-effort cleanup when closing or resetting.
  }
  return { state: 'unauthenticated' }
}

export async function logoutCodexFlow(
  invoke: Invoke,
  currentModel = '',
): Promise<{ auth: CodexAuthStatus; catalog: CodexCatalogState; model: string }> {
  try {
    await invoke<{ state: 'unauthenticated' }>('codexLogout', {})
  } catch (reason) {
    return {
      auth: { state: 'error', errorCode: extractAuthErrorCode(reason) },
      catalog: { phase: 'error' },
      model: currentModel,
    }
  }
  const refreshed = await fetchCodexModels(invoke, '')
  return {
    auth: { state: 'unauthenticated' },
    catalog: refreshed.state,
    model: '',
  }
}

export async function pollCodexAuthStatus(
  invoke: Invoke,
  currentModel: string,
): Promise<{ auth: CodexAuthStatus; catalog?: CodexCatalogState; model?: string }> {
  const auth = await fetchCodexAuthStatus(invoke)
  if (auth.state === 'authenticated') {
    const refreshed = await fetchCodexModels(invoke, currentModel)
    return { auth, catalog: refreshed.state, model: refreshed.model }
  }
  return { auth }
}

export function resetEndpointCredentialsAndModels(handles: {
  password: { value: string } | null
  remember: { checked: boolean } | null
  keyTargetUrl: { current: string }
  httpModelsGen: { current: number }
  setHttpModels: (next: HttpModelsState) => void
  setHttpModel: (next: string) => void
  setManualModelMode: (next: boolean) => void
  clearModel?: boolean
}) {
  if (handles.password) handles.password.value = ''
  if (handles.remember) handles.remember.checked = false
  handles.keyTargetUrl.current = ''
  handles.httpModelsGen.current += 1
  handles.setHttpModels({ phase: 'idle' })
  if (handles.clearModel !== false) {
    handles.setHttpModel('')
  }
  handles.setManualModelMode(false)
}

export function resolveEndpointApiKey(
  provider: Spec['provider'],
  baseUrl: string | undefined,
  keyTargetUrl: string,
  rawApiKey: string | undefined,
): string | undefined {
  const trimmed = rawApiKey?.trim()
  if (!trimmed) return undefined
  if (
    providerDescriptors[provider].transport === 'http' && !PROVIDER_FIXED_BASE_URLS[provider] &&
    (baseUrl?.trim() ?? '') !== keyTargetUrl.trim()
  ) {
    return undefined
  }
  return trimmed
}

export function resolveHttpDropdownModel(
  discovered: readonly { id: string }[],
  currentModel: string,
): string {
  if (discovered.length === 0) return currentModel
  return discovered.some(m => m.id === currentModel) ? currentModel : discovered[0]!.id
}

/**
 * Reconciles an HTTP model discovery completion against concurrent manual model edits:
 * never overwrites a model ID the user typed while discovery was in-flight, and never
 * restores a stale captured model ID when discovery returns empty or fails.
 */
export function applyHttpDiscoveryResult(options: {
  state: HttpModelsState
  discoveredModel: string
  currentModel: string
  userEditedDuringFetch: boolean
}): {
  nextModel: string | null
  manualMode: boolean
} {
  const { state, discoveredModel, currentModel, userEditedDuringFetch } = options
  const hasModels = state.phase === 'done' && state.models.length > 0
  if (userEditedDuringFetch) {
    const matchesDiscovered = hasModels && state.models.some(m => m.id === currentModel)
    return { nextModel: null, manualMode: !matchesDiscovered }
  }
  if (!hasModels) {
    return { nextModel: null, manualMode: true }
  }
  return {
    nextModel: discoveredModel || state.models[0]!.id,
    manualMode: false,
  }
}

export async function fetchHttpModels(
  invoke: Invoke,
  params: { providerId: Exclude<Spec['provider'], 'codex-cli'>; baseUrl?: string; apiKey?: string },
  currentModel: string,
): Promise<{ state: HttpModelsState; model: string }> {
  try {
    const models = await invoke<{ id: string }[]>('listModels', {
      providerId: params.providerId,
      ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
      ...(params.apiKey?.trim() ? { apiKey: params.apiKey.trim() } : {}),
    })
    if (!Array.isArray(models) || models.length === 0) {
      return { state: { phase: 'done', models: [] }, model: currentModel }
    }
    const selected = currentModel && models.some(m => m.id === currentModel)
      ? currentModel
      : models[0]!.id
    return { state: { phase: 'done', models }, model: selected }
  } catch (reason) {
    return {
      state: { phase: 'error', message: explain(reason) },
      model: currentModel,
    }
  }
}

export function hasSeparateReasoningRoute(
  existingRoles?: Partial<Record<Role | 'fields' | 'reasoning', Target | undefined>>,
): boolean {
  if (!existingRoles) return false
  const fieldsTarget = existingRoles.fields ?? existingRoles.extract
  const reasoningTarget = existingRoles.reasoning
  return Boolean(
    reasoningTarget &&
      (!fieldsTarget ||
        reasoningTarget.id !== fieldsTarget.id ||
        reasoningTarget.model !== fieldsTarget.model),
  )
}

export async function saveAndAssignConnection(
  invoke: Invoke,
  spec: Spec,
  existingRoles?: Partial<Record<Role | 'fields' | 'reasoning', Target | undefined>>,
): Promise<Target> {
  const target = await invoke<Target>('addConnection', spec)
  const preserveSeparateReasoning = hasSeparateReasoningRoute(existingRoles)
  const onlyIfUnset: Array<'chat' | 'schema'> = []
  const assignment: Partial<Record<Role, string>> & { onlyIfUnset?: Array<'chat' | 'schema' | 'extract'> } = {
    ...(!preserveSeparateReasoning ? { extract: target.id } : {}),
    ...(!existingRoles?.chat ? { chat: target.id } : {}),
    ...(!existingRoles?.chat && !existingRoles?.schema ? { schema: target.id } : {}),
  }
  if (assignment.chat) onlyIfUnset.push('chat')
  if (assignment.schema) onlyIfUnset.push('schema')
  if (onlyIfUnset.length > 0) assignment.onlyIfUnset = onlyIfUnset
  if (Object.keys(assignment).length > 0) {
    await invoke('assign', assignment)
  }
  return target
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false
  const previousFocus = document.activeElement as HTMLElement | null
  const field = document.createElement('textarea')
  field.value = text
  field.setAttribute('readonly', '')
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0'
  document.body.append(field)
  field.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    field.remove()
    previousFocus?.focus?.({ preventScroll: true })
  }
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to legacy selection copy when async clipboard is denied or unavailable.
  }
  return legacyCopy(text)
}

export type CodexRuntimeCardProps = {
  runtime: CodexRuntimeSnapshot
  headingLevel?: 'h3' | 'h4'
  authInUse?: boolean
  initialConfirmInstall?: boolean
  initialConfirmRemove?: boolean
  initialVerifyResult?: 'valid' | 'invalid' | null
  onSignedOut?: () => void
  onRemoved?: () => void
}

export function CodexRuntimeCard({
  runtime,
  headingLevel = 'h4',
  authInUse = false,
  initialConfirmInstall = false,
  initialConfirmRemove = false,
  initialVerifyResult = null,
  onSignedOut,
  onRemoved,
}: CodexRuntimeCardProps) {
  const session = useSession()
  const busy = session?.busy ?? ''
  const work = session?.work ?? (async (_label: string, op: () => Promise<void | string>) => {
    try {
      await op()
      return true
    } catch {
      return false
    }
  })
  const applyCodexRuntime = session?.applyCodexRuntime
  const [confirmOfferId, setConfirmOfferId] = useState<string | null>(
    initialConfirmInstall ? (runtime.offer?.id ?? null) : null,
  )
  const [confirmRemove, setConfirmRemove] = useState(initialConfirmRemove)
  const [verifyFeedback, setVerifyFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(
    initialVerifyResult === 'valid'
      ? { tone: 'status', text: 'Codex CLI integrity verified (SHA-256 matched).' }
      : initialVerifyResult === 'invalid'
        ? { tone: 'alert', text: explain('codex_corrupted') }
        : null,
  )

  const installTriggerRef = useRef<HTMLButtonElement>(null)
  const removeTriggerRef = useRef<HTMLButtonElement>(null)
  const installCancelRef = useRef<HTMLButtonElement>(null)
  const removeCancelRef = useRef<HTMLButtonElement>(null)
  const restoreFocusRef = useRef<'install' | 'remove' | null>(null)

  const runtimeBusy = isCodexRuntimeBusy(runtime)
  const effectiveInUse = runtime.inUse || authInUse
  useEffect(() => {
    if (runtimeBusy) {
      setConfirmOfferId(null)
      setConfirmRemove(false)
      if (runtime.state === 'downloading') setVerifyFeedback(null)
    }
  }, [runtimeBusy, runtime.state])

  useEffect(() => {
    if (confirmOfferId && runtime.offer?.id !== confirmOfferId) {
      setConfirmOfferId(null)
    }
  }, [confirmOfferId, runtime.offer?.id])

  const status = codexRuntimeStatusMeta(runtime)
  const offer = runtime.offer
  const confirmingInstall = !!confirmOfferId && !!offer && offer.id === confirmOfferId && !runtimeBusy
  const hasPartialOnly = runtime.state === 'not_installed' && runtime.partialBytes > 0
  const canRemove = runtime.supported && !runtimeBusy && (
    runtime.state === 'ready' ||
    runtime.state === 'update_required' ||
    runtime.state === 'corrupted' ||
    hasPartialOnly ||
    (runtime.state === 'error' && (!!runtime.installedVersion || runtime.partialBytes > 0 || runtime.errorCode === 'codex_remove_failed'))
  )
  const confirmingRemove = confirmRemove && canRemove
  const canVerify = runtime.supported && !runtimeBusy && (
    runtime.state === 'ready' ||
    runtime.state === 'corrupted' ||
    (runtime.state === 'error' && (!!runtime.installedVersion || runtime.errorCode === 'codex_unsafe_path' || runtime.errorCode === 'codex_platform_blocked'))
  )
  const showInstallOffer = runtime.supported && !!offer && !runtimeBusy && runtime.state !== 'ready' && runtime.errorCode !== 'codex_remove_failed'
  const phase = runtime.operation?.phase
  const opBytes = runtime.operation?.bytes ?? 0
  const opTotal = runtime.operation?.total ?? 0
  const determinateDownload = runtime.state === 'downloading' && phase === 'download' && opTotal > 0
  const percent = determinateDownload ? Math.min(100, Math.round((opBytes / opTotal) * 100)) : null
  const canCancelOp = runtime.operation?.canCancel ?? (runtime.state === 'downloading' && phase !== 'publish')
  const showCancelButton = runtimeBusy && (phase === 'download' || phase === 'extract' || phase === 'verify_archive' || phase === 'publish')
  const Heading = headingLevel

  useEffect(() => {
    if (confirmingInstall) {
      installCancelRef.current?.focus()
    } else if (confirmingRemove) {
      removeCancelRef.current?.focus()
    } else if (restoreFocusRef.current === 'install') {
      restoreFocusRef.current = null
      installTriggerRef.current?.focus()
    } else if (restoreFocusRef.current === 'remove') {
      restoreFocusRef.current = null
      removeTriggerRef.current?.focus()
    }
  }, [confirmingInstall, confirmingRemove])

  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Heading className="font-semibold text-ink">Codex CLI runtime</Heading>
        <Pill tone={status.tone}>{status.label}</Pill>
        {runtime.requiredVersion && <Pill>v{runtime.requiredVersion}</Pill>}
        {runtime.state === 'update_required' && runtime.installedVersion && (
          <Pill tone="stale">Installed v{runtime.installedVersion}</Pill>
        )}
        {runtime.devFallbackAvailable && runtime.state !== 'ready' && (
          <Pill tone="accent">Dev fallback active</Pill>
        )}
      </div>

      {!runtime.supported && (
        <p role="alert" className="text-danger">
          {explain('codex_unsupported_target')}
        </p>
      )}

      {runtime.supported && runtime.state === 'not_installed' && (
        <p className="text-ink-muted">
          Codex CLI is optional and not bundled with FREE. Download it to sign in with a ChatGPT or OpenAI Codex account. OpenAI and OpenAI-compatible API connections work without it.
        </p>
      )}

      {runtime.supported && runtime.state === 'update_required' && (
        <p className="text-ink-muted">
          Installed Codex CLI ({runtime.installedVersion ? `v${runtime.installedVersion}` : 'older version'}) does not match the version required by this release (v{runtime.requiredVersion}). Update Codex CLI to use Codex connections.
        </p>
      )}

      {runtime.supported && runtime.state === 'corrupted' && (
        <p role="alert" className="text-danger">
          {explain(runtime.errorCode ?? 'codex_corrupted')}
        </p>
      )}

      {runtime.supported && runtime.state === 'error' && (
        <p role="alert" className="text-danger">
          {explain(runtime.errorCode ?? 'codex_download_failed')}
        </p>
      )}

      {runtime.supported && runtime.state === 'ready' && (
        <p role="status" className="text-ink-muted">
          Codex CLI v{runtime.installedVersion ?? runtime.requiredVersion} is installed and verified locally.
        </p>
      )}

      {effectiveInUse && (
        <p className="text-ink-muted">
          Codex CLI is currently in use by an active task or sign-in flow and cannot be modified until it finishes.
        </p>
      )}

      {verifyFeedback && (
        <p
          role={verifyFeedback.tone}
          className={verifyFeedback.tone === 'alert' ? 'text-danger' : 'font-semibold text-ink'}
        >
          {verifyFeedback.text}
        </p>
      )}

      {runtimeBusy && (
        <div className="space-y-2 border-t border-line pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">{codexOperationLabel(phase)}</span>
            {determinateDownload && (
              <span>
                {formatBytes(opBytes)} of {formatBytes(opTotal)} ({percent}%)
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {determinateDownload ? (
              <progress
                className="min-w-0 flex-1 accent-green"
                aria-label="Codex CLI download progress"
                value={opBytes}
                max={opTotal}
              />
            ) : (
              <progress
                className="min-w-0 flex-1 accent-green"
                aria-label={codexOperationLabel(phase)}
              />
            )}
            {showCancelButton && (
              <Button
                type="button"
                size="sm"
                variant="outline-danger"
                disabled={!!busy || !canCancelOp}
                onClick={() => void work('Cancelling Codex download…', async () => {
                  const res = await cancelCodexRuntimeFlow(call)
                  return res.notice
                })}
              >
                Cancel download
              </Button>
            )}
          </div>
        </div>
      )}

      {!runtimeBusy && !confirmingInstall && !confirmingRemove && runtime.supported && (
        <div className="flex flex-wrap items-center gap-2">
          {showInstallOffer && (
            <Button
              ref={installTriggerRef}
              type="button"
              size="sm"
              variant="primary"
              disabled={!!busy || effectiveInUse}
              onClick={() => {
                setConfirmRemove(false)
                setVerifyFeedback(null)
                setConfirmOfferId(offer.id)
              }}
            >
              {codexInstallActionLabel(runtime)}
            </Button>
          )}
          {canVerify && (
            <Button
              type="button"
              size="sm"
              disabled={!!busy || effectiveInUse}
              onClick={() => void work('Verifying Codex CLI…', async () => {
                const { result, feedback } = await verifyCodexRuntimeFlow(call)
                setVerifyFeedback(feedback)
                if (!result.valid) {
                  throw Error(result.errorCode ?? 'codex_corrupted')
                }
                return 'Codex CLI verified.'
              })}
            >
              Verify Codex CLI
            </Button>
          )}
          {canRemove && (
            <Button
              ref={removeTriggerRef}
              type="button"
              size="sm"
              variant="outline-danger"
              disabled={!!busy || effectiveInUse}
              onClick={() => {
                setConfirmOfferId(null)
                setConfirmRemove(true)
              }}
            >
              {hasPartialOnly ? 'Discard partial download' : 'Remove Codex CLI'}
            </Button>
          )}
        </div>
      )}

      {confirmingInstall && offer && (
        <div role="group" aria-label="Confirm optional Codex CLI download" className="space-y-2 border-t border-line pt-2">
          <p className="font-semibold text-ink">Confirm optional Codex CLI download</p>
          <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2 text-compact">
            <div>
              <dt className="inline font-semibold text-ink">Version: </dt>
              <dd className="inline"><code>v{runtime.requiredVersion}</code></dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">Source: </dt>
              <dd className="inline text-ink">{offer.sourceLabel}</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">Download size: </dt>
              <dd className="inline">{formatBytes(offer.archiveBytes)} ({offer.archiveBytes.toLocaleString('en-US')} bytes)</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">Installed size: </dt>
              <dd className="inline">{formatBytes(offer.installedBytes)}</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">Free space required: </dt>
              <dd className="inline">{formatBytes(offer.requiredFreeBytes)}</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">Licenses: </dt>
              <dd className="inline">Codex CLI ({offer.license}) · ripgrep ({offer.ripgrepLicense})</dd>
            </div>
          </dl>
          <p>
            Files are downloaded from official GitHub Releases and verified locally with SHA-256 before use. Installing Codex CLI does not open a sign-in flow or send any documents (any previously saved system keychain session remains separate unless you sign out).
          </p>
          {runtime.partialBytes > 0 && (
            <p>
              FREE will verify and resume from {formatBytes(runtime.partialBytes)} already downloaded.
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={installCancelRef}
              type="button"
              size="sm"
              disabled={!!busy}
              onClick={() => {
                restoreFocusRef.current = 'install'
                setConfirmOfferId(null)
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant="positive"
              disabled={!!busy || effectiveInUse}
              onClick={() => void work('Starting Codex CLI download…', async () => {
                const offerId = offer.id
                setConfirmOfferId(null)
                await installCodexRuntimeFlow(call, offerId, applyCodexRuntime)
              })}
            >
              Confirm download
            </Button>
          </div>
        </div>
      )}

      {confirmingRemove && (
        <div role="group" aria-label="Confirm Codex CLI removal" className="space-y-2 border-t border-line pt-2">
          <p className="text-ink">
            {hasPartialOnly
              ? 'Discard the partial Codex CLI download from this device?'
              : 'Remove the local Codex CLI binaries from this device? Saved Codex connections and your system keychain sign-in remain separate unless you also sign out.'}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={removeCancelRef}
              type="button"
              size="sm"
              disabled={!!busy}
              onClick={() => {
                restoreFocusRef.current = 'remove'
                setConfirmRemove(false)
              }}
            >
              Cancel
            </Button>
            {runtime.state === 'ready' && (
              <Button
                type="button"
                size="sm"
                variant="outline-danger"
                disabled={!!busy || effectiveInUse}
                onClick={() => void work('Signing out and removing Codex CLI…', async () => {
                  const res = await removeCodexRuntimeFlow(call, { signOut: true, onSignedOut, onRemoved })
                  setConfirmRemove(false)
                  setVerifyFeedback(null)
                  return res.notice
                })}
              >
                Sign out and remove
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="danger"
              disabled={!!busy || effectiveInUse}
              onClick={() => void work(hasPartialOnly ? 'Discarding partial download…' : 'Removing Codex CLI…', async () => {
                const res = await removeCodexRuntimeFlow(call, { signOut: false, onRemoved })
                setConfirmRemove(false)
                setVerifyFeedback(null)
                return res.notice
              })}
            >
              {hasPartialOnly ? 'Discard download' : 'Remove binaries'}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export function CodexRuntimeSection() {
  const { data: { codexRuntime } } = useSession()
  if (!codexRuntime) return null
  return (
    <section className="space-y-2 border-t border-line pt-3">
      <h3 className="text-content font-bold text-ink">Optional Codex CLI runtime</h3>
      <CodexRuntimeCard runtime={codexRuntime} headingLevel="h4" />
    </section>
  )
}

export type CodexAuthSectionProps = {
  auth: CodexAuthStatus
  busy?: boolean
  browserLaunchFailed?: boolean
  copiedState?: 'idle' | 'copied' | 'failed'
  copiedToggle?: boolean
  onStartLogin: () => void
  onOpenBrowser: () => void
  onCopyUrl: () => void
  onCancelLogin: () => void
  onLogout: () => void
  onSwitchAccount?: () => void
}

export function CodexAuthSection({
  auth,
  busy = false,
  browserLaunchFailed = false,
  copiedState = 'idle',
  copiedToggle = false,
  onStartLogin,
  onOpenBrowser,
  onCopyUrl,
  onCancelLogin,
  onLogout,
  onSwitchAccount,
}: CodexAuthSectionProps) {
  const urlInputId = useId()
  const pill = auth.state === 'authenticated'
    ? { tone: 'success' as const, label: 'Signed in' }
    : auth.state === 'pending'
      ? { tone: 'accent' as const, label: 'Waiting for sign-in' }
      : auth.state === 'error' || auth.state === 'not_installed'
        ? { tone: 'danger' as const, label: auth.state === 'not_installed' ? 'Not installed' : 'Sign-in error' }
        : { tone: 'neutral' as const, label: 'Not signed in' }

  const copyFeedback = copiedState === 'copied'
    ? (copiedToggle ? 'Copied\u00A0' : 'Copied')
    : copiedState === 'failed'
      ? (copiedToggle ? 'Copy failed\u00A0' : 'Copy failed')
      : ''

  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-ink">Codex account (ChatGPT/OpenAI)</span>
        <Pill tone={pill.tone}>{pill.label}</Pill>
      </div>

      {auth.state === 'not_installed' && (
        <p className="text-ink-muted">
          Codex CLI is not installed. Download Codex CLI above or use an OpenAI or OpenAI-compatible API connection.
        </p>
      )}

      {auth.state === 'unauthenticated' && (
        <>
          <p className="text-ink-muted">
            Not signed in to Codex (ChatGPT/OpenAI). Sign in via your browser; credentials stay in your system keychain.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={onStartLogin}>
              Sign in with Codex
            </Button>
          </div>
        </>
      )}

      {auth.state === 'pending' && (
        <>
          <p role="status" className="font-semibold text-ink">Waiting for browser sign-in…</p>
          {browserLaunchFailed && (
            <p role="alert" className="text-danger">
              Could not open your browser automatically. Use Open browser or copy the sign-in link below.
            </p>
          )}
          {auth.authUrl && (
            <div className="space-y-1">
              <label htmlFor={urlInputId} className="block text-[11px] font-semibold text-ink-muted">
                Sign-in link
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id={urlInputId}
                  type="url"
                  readOnly
                  value={auth.authUrl}
                  onFocus={event => event.currentTarget.select()}
                  className={`${FIELD_CLASS} min-w-0 flex-1 font-mono`}
                />
                <Button type="button" size="sm" onClick={onCopyUrl}>Copy link</Button>
                <span role="status" className="text-compact text-ink-muted">{copyFeedback}</span>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {auth.authUrl && (
              <Button type="button" size="sm" disabled={busy} onClick={onOpenBrowser}>Open browser</Button>
            )}
            <Button type="button" size="sm" variant="outline-danger" onClick={onCancelLogin}>Cancel</Button>
          </div>
        </>
      )}

      {auth.state === 'authenticated' && (
        <>
          <p className="text-ink-muted">Signed in to Codex (ChatGPT/OpenAI).</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={onLogout}>Sign out</Button>
            <Button type="button" size="sm" disabled={busy} onClick={onSwitchAccount ?? onLogout}>
              Use another account
            </Button>
          </div>
        </>
      )}

      {auth.state === 'error' && (
        <>
          <p role="alert" className="text-danger">{explain(auth.errorCode ?? 'codex_login_failed')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={onStartLogin}>
              Try again
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export type NewConnectionProps = {
  initialProvider?: Spec['provider']
  controlledProvider?: Spec['provider']
  initialCatalog?: CodexCatalogState
  initialHttpModels?: HttpModelsState
  initialModel?: string
  initialAuth?: CodexAuthStatus
  title?: string
  submitLabel?: string
  onSaved?: (target: Target) => void
  onProviderChange?: (provider: Spec['provider']) => void
}

export function NewConnection({
  initialProvider = 'codex-cli',
  controlledProvider,
  initialCatalog = { phase: 'loading' },
  initialHttpModels = { phase: 'idle' },
  initialModel = '',
  initialAuth,
  title = 'New connection',
  submitLabel = 'Save connection',
  onSaved,
  onProviderChange,
}: NewConnectionProps = {}) {
  const { data, busy, work } = useSession()
  const formId = useId()
  const codexRuntime = data.codexRuntime
  const codexRuntimeReady = isCodexRuntimeUsable(codexRuntime)
  const [uncontrolledProvider, setUncontrolledProvider] = useState<Spec['provider']>(initialProvider)
  const provider = controlledProvider ?? uncontrolledProvider
  const descriptor = providerDescriptors[provider]
  const fixedBase = PROVIDER_FIXED_BASE_URLS[provider]
  const usesCustomBaseUrl = descriptor.transport === 'http' && !fixedBase
  const needsKey = descriptor.authentication === 'managed'
  const [ring, setRing] = useState('checking'), [attempt, retry] = useState(0)
  const [codexState, setCodexState] = useState<CodexCatalogState>(initialCatalog)
  const [codexModel, setCodexModel] = useState(initialModel)
  const [httpModels, setHttpModels] = useState<HttpModelsState>(initialHttpModels)
  const [httpModel, setHttpModel] = useState(initialModel)
  const [manualModelMode, setManualModelMode] = useState(false)
  const [codexAttempt, setCodexAttempt] = useState(0)
  const [codexAuth, setCodexAuth] = useState<CodexAuthStatus>(() => deriveInitialCodexAuth(initialCatalog, initialAuth))
  const [authBusy, setAuthBusy] = useState(false)
  const [browserLaunchFailed, setBrowserLaunchFailed] = useState(false)
  const [copiedState, setCopiedState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [copiedToggle, setCopiedToggle] = useState(false)

  const codexModelRef = useRef(codexModel)
  codexModelRef.current = codexModel
  const httpModelRef = useRef(httpModel)
  httpModelRef.current = httpModel
  const mountedRef = useRef(true)
  const loginInFlightRef = useRef(false)
  const pendingLoginRef = useRef(codexAuth.state === 'pending')
  pendingLoginRef.current = provider === 'codex-cli' && (codexAuth.state === 'pending' || loginInFlightRef.current)
  const authGenerationRef = useRef(0)
  const catalogGenerationRef = useRef(0)
  const httpModelsGenRef = useRef(0)
  const httpModelEditGenRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const baseUrlInput = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null), remember = useRef<HTMLInputElement>(null)
  const keyTargetUrlRef = useRef('')
  const modelFromDiscoveryRef = useRef(false)
  const prevProviderRef = useRef(provider)
  function clear() {
    if (password.current) password.current.value = ''
    if (remember.current) remember.current.checked = false
    keyTargetUrlRef.current = ''
    httpModelsGenRef.current += 1
    setHttpModels(current => (current.phase === 'idle' ? current : { phase: 'idle' }))
  }
  function handleBaseUrlChange() {
    const clearModel = modelFromDiscoveryRef.current
    modelFromDiscoveryRef.current = false
    resetEndpointCredentialsAndModels({
      password: password.current,
      remember: remember.current,
      keyTargetUrl: keyTargetUrlRef,
      httpModelsGen: httpModelsGenRef,
      setHttpModels,
      setHttpModel,
      setManualModelMode,
      clearModel,
    })
  }
  useEffect(() => {
    if (prevProviderRef.current === provider) return
    prevProviderRef.current = provider
    modelFromDiscoveryRef.current = false
    resetEndpointCredentialsAndModels({
      password: password.current,
      remember: remember.current,
      keyTargetUrl: keyTargetUrlRef,
      httpModelsGen: httpModelsGenRef,
      setHttpModels,
      setHttpModel,
      setManualModelMode,
    })
  }, [provider])

  function invalidateCodexSession(nextAuth: CodexAuthStatus, catalogStatus: 'unauthenticated' | 'not_installed') {
    authGenerationRef.current += 1
    catalogGenerationRef.current += 1
    loginInFlightRef.current = false
    pendingLoginRef.current = false
    setAuthBusy(false)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexAuth(nextAuth)
    setCodexState({ phase: 'done', result: { status: catalogStatus, models: [] } })
    setCodexModel('')
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      authGenerationRef.current += 1
      catalogGenerationRef.current += 1
      clearTimeout(copyTimerRef.current)
      if (pendingLoginRef.current) {
        loginInFlightRef.current = false
        pendingLoginRef.current = false
        void call('codexLoginCancel', {}).catch(() => {})
      }
    }
  }, [])

  useEffect(() => {
    if (provider === 'codex-cli') return
    let current = true
    void call<string>('keyring').catch(() => 'missing').then(value => { if (current) setRing(value) })
    return () => { current = false }
  }, [provider, attempt])

  useEffect(() => {
    if (provider !== 'codex-cli') return
    if (!codexRuntimeReady) {
      const generation = ++authGenerationRef.current
      catalogGenerationRef.current += 1
      const hadPending = pendingLoginRef.current
      loginInFlightRef.current = false
      pendingLoginRef.current = false
      setAuthBusy(false)
      setBrowserLaunchFailed(false)
      setCopiedState('idle')
      setCodexAuth({ state: 'not_installed' })
      if (hadPending) {
        void cancelCodexLoginFlow(call).then(() => {
          if (mountedRef.current && authGenerationRef.current === generation) {
            setCodexAuth({ state: 'not_installed' })
          }
        })
      }
      return
    }
    let current = true
    const generation = ++authGenerationRef.current
    void fetchCodexAuthStatus(call).then(status => {
      if (!current || !mountedRef.current || authGenerationRef.current !== generation) return
      setCodexAuth(status)
    })
    return () => { current = false }
  }, [provider, codexRuntimeReady])

  useEffect(() => {
    if (provider !== 'codex-cli') return
    if (!codexRuntimeReady) {
      catalogGenerationRef.current += 1
      setCodexState({ phase: 'done', result: { status: 'not_installed', models: [] } })
      setCodexModel('')
      return
    }
    let current = true
    const catalogGen = ++catalogGenerationRef.current
    const authGen = authGenerationRef.current
    setCodexState({ phase: 'loading' })
    void fetchCodexModels(call, codexModelRef.current).then(({ state, model }) => {
      if (
        !current ||
        !mountedRef.current ||
        catalogGenerationRef.current !== catalogGen ||
        authGenerationRef.current !== authGen
      ) return
      setCodexState(state)
      setCodexModel(model)
    })
    return () => { current = false }
  }, [provider, codexAttempt, codexRuntimeReady])

  useEffect(() => {
    if (provider !== 'codex-cli' || !codexRuntimeReady || codexAuth.state !== 'pending') return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const generation = authGenerationRef.current
    async function poll() {
      const next = await fetchCodexAuthStatus(call)
      if (!active || authGenerationRef.current !== generation) return
      setCodexAuth(next)
      if (next.state === 'authenticated') {
        setBrowserLaunchFailed(false)
        setCodexState({ phase: 'loading' })
        setCodexAttempt(n => n + 1)
        return
      }
      if (next.state === 'pending') {
        timer = setTimeout(() => { void poll() }, 1000)
      }
    }
    timer = setTimeout(() => { void poll() }, 1000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [provider, codexRuntimeReady, codexAuth.state, codexAuth.loginId])

  async function beginCodexLogin() {
    const generation = ++authGenerationRef.current
    catalogGenerationRef.current += 1
    const isStale = () => !mountedRef.current || authGenerationRef.current !== generation
    loginInFlightRef.current = true
    pendingLoginRef.current = true
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexState({ phase: 'done', result: { status: 'unauthenticated', models: [] } })
    setCodexModel('')
    try {
      const { status, browserOpened } = await startCodexLoginFlow(call, isStale)
      if (isStale()) return
      setCodexAuth(status)
      if (status.state === 'pending') {
        setBrowserLaunchFailed(!browserOpened)
      }
    } finally {
      if (authGenerationRef.current === generation) {
        loginInFlightRef.current = false
        if (mountedRef.current) setAuthBusy(false)
      }
    }
  }

  async function openCodexBrowser() {
    if (!codexAuth.authUrl) return
    const generation = authGenerationRef.current
    setBrowserLaunchFailed(false)
    try {
      await call<null>('openCodexLoginUrl', { url: codexAuth.authUrl })
    } catch {
      if (mountedRef.current && authGenerationRef.current === generation) {
        setBrowserLaunchFailed(true)
      }
    }
  }

  async function copyCodexUrl() {
    if (!codexAuth.authUrl) return
    const ok = await copyText(codexAuth.authUrl)
    if (!mountedRef.current) return
    clearTimeout(copyTimerRef.current)
    setCopiedState(ok ? 'copied' : 'failed')
    setCopiedToggle(t => !t)
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedState('idle')
    }, 2000)
  }

  async function cancelCodexLogin() {
    const generation = ++authGenerationRef.current
    catalogGenerationRef.current += 1
    loginInFlightRef.current = false
    pendingLoginRef.current = false
    setAuthBusy(false)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexAuth({ state: 'unauthenticated' })
    const status = await cancelCodexLoginFlow(call)
    if (!mountedRef.current || authGenerationRef.current !== generation) return
    setCodexAuth(status)
  }

  async function logoutCodex() {
    const generation = ++authGenerationRef.current
    catalogGenerationRef.current += 1
    loginInFlightRef.current = false
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexState({ phase: 'done', result: { status: 'unauthenticated', models: [] } })
    setCodexModel('')
    try {
      const { auth, catalog, model } = await logoutCodexFlow(call, '')
      if (!mountedRef.current || authGenerationRef.current !== generation) return
      setCodexAuth(auth)
      setCodexState(catalog)
      setCodexModel(model)
    } finally {
      if (mountedRef.current && authGenerationRef.current === generation) setAuthBusy(false)
    }
  }

  async function switchCodexAccount() {
    const generation = ++authGenerationRef.current
    catalogGenerationRef.current += 1
    const isStale = () => !mountedRef.current || authGenerationRef.current !== generation
    loginInFlightRef.current = true
    pendingLoginRef.current = true
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexAuth({ state: 'unauthenticated' })
    setCodexState({ phase: 'done', result: { status: 'unauthenticated', models: [] } })
    setCodexModel('')
    try {
      const { auth, catalog, model } = await logoutCodexFlow(call, '')
      if (isStale()) return
      setCodexState(catalog)
      setCodexModel(model)
      if (auth.state === 'error') {
        setCodexAuth(auth)
        return
      }
      const { status, browserOpened } = await startCodexLoginFlow(call, isStale)
      if (isStale()) return
      setCodexAuth(status)
      if (status.state === 'pending') {
        setBrowserLaunchFailed(!browserOpened)
      }
    } finally {
      if (authGenerationRef.current === generation) {
        loginInFlightRef.current = false
        if (mountedRef.current) setAuthBusy(false)
      }
    }
  }

  const codexLoading = codexRuntimeReady && codexState.phase === 'loading'
  const codexModels = codexRuntimeReady && codexState.phase === 'done' && codexState.result.status === 'ready' ? codexState.result.models : []
  const codexMessage = provider === 'codex-cli' && codexRuntimeReady ? codexCatalogMessage(codexState) : null
  const submitEnabled = canSubmitConnection(provider, codexState, codexModel, codexRuntimeReady, codexAuth.state, authBusy)
  const httpDiscovered = httpModels.phase === 'done' ? httpModels.models : []
  const useHttpDropdown = provider !== 'codex-cli' && !manualModelMode && httpDiscovered.length > 0
  const selectedHttpDropdownModel = useHttpDropdown
    ? resolveHttpDropdownModel(httpDiscovered, httpModel)
    : httpModel

  async function loadHttpModels() {
    if (provider === 'codex-cli') return
    const baseUrl = usesCustomBaseUrl ? baseUrlInput.current?.value.trim() : undefined
    const apiKey =
      provider === 'claude-code'
        ? undefined
        : resolveEndpointApiKey(provider, baseUrl, keyTargetUrlRef.current, password.current?.value)?.trim() || undefined
    if (provider !== 'claude-code' && !apiKey && password.current?.value) clear()
    const generation = ++httpModelsGenRef.current
    const editGenAtStart = httpModelEditGenRef.current
    setHttpModels({ phase: 'loading' })
    const { state, model } = await fetchHttpModels(
      call,
      { providerId: provider, baseUrl, apiKey },
      httpModelRef.current,
    )
    if (!mountedRef.current || httpModelsGenRef.current !== generation) return
    setHttpModels(state)
    const outcome = applyHttpDiscoveryResult({
      state,
      discoveredModel: model,
      currentModel: httpModelRef.current,
      userEditedDuringFetch: httpModelEditGenRef.current !== editGenAtStart,
    })
    setManualModelMode(outcome.manualMode)
    if (outcome.nextModel !== null) {
      modelFromDiscoveryRef.current = true
      setHttpModel(outcome.nextModel)
    }
  }
  const codexSelectPlaceholder = !codexRuntimeReady
    ? (!codexRuntime?.supported
      ? 'Codex CLI unavailable on this platform'
      : isCodexRuntimeBusy(codexRuntime)
        ? 'Preparing Codex CLI…'
        : codexRuntime?.state === 'update_required'
          ? 'Update Codex CLI first'
          : codexRuntime?.state === 'corrupted'
            ? 'Repair Codex CLI first'
            : 'Install Codex CLI first')
    : (codexLoading ? 'Loading Codex models…' : 'No models available')

  return <div className="space-y-2.5">
    <h3 className="text-content font-bold text-ink">{title}</h3>
    <form id={formId} className="space-y-2.5" autoComplete="off" onInvalid={clear} onSubmit={event => {
      event.preventDefault()
      if (!canSubmitConnection(provider, codexState, codexModel, codexRuntimeReady, codexAuth.state, authBusy)) return
      const form = event.currentTarget
      const fields = new FormData(form)
      const baseUrl = fields.get('url') ? String(fields.get('url')) : undefined
      const apiKey = resolveEndpointApiKey(provider, baseUrl, keyTargetUrlRef.current, password.current?.value)
      const persist = ring === 'available' && !!remember.current?.checked
      clear()
      const model = provider === 'codex-cli'
        ? codexModel
        : (useHttpDropdown ? selectedHttpDropdownModel : (httpModel.trim() || String(fields.get('model') ?? '').trim()))
      void work('Saving connection…', async () => {
        const saved = await saveAndAssignConnection(call, { provider, model, baseUrl, apiKey, remember: persist }, data.roles)
        // form.reset() also reverts the controlled provider to the first option.
        modelFromDiscoveryRef.current = false
        setHttpModel('')
        for (const input of form.querySelectorAll<HTMLInputElement>('input[name=model], input[name=url]')) input.value = ''
        onSaved?.(saved)
        return 'Connection saved.'
      })
    }}>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <ConnectionField label="Provider">
          <select className={FIELD_CLASS} name="provider" value={provider} onChange={event => {
            const next = event.target.value as Spec['provider']
            if (next !== provider) {
              const generation = ++authGenerationRef.current
              catalogGenerationRef.current += 1
              if (provider === 'codex-cli') {
                const hadPending = pendingLoginRef.current
                loginInFlightRef.current = false
                pendingLoginRef.current = false
                setAuthBusy(false)
                setBrowserLaunchFailed(false)
                setCopiedState('idle')
                setCodexAuth({ state: 'unauthenticated' })
                if (hadPending) {
                  void cancelCodexLoginFlow(call).then(status => {
                    if (mountedRef.current && authGenerationRef.current === generation) setCodexAuth(status)
                  })
                }
              }
            }
            clear()
            modelFromDiscoveryRef.current = false
            httpModelsGenRef.current += 1
            setHttpModels({ phase: 'idle' })
            setHttpModel('')
            setManualModelMode(false)
            setRing('checking')
            if (controlledProvider === undefined) setUncontrolledProvider(next)
            onProviderChange?.(next)
          }}>
            {Object.entries(providers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </ConnectionField>
        {provider === 'codex-cli' ? (
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <ConnectionField label="Model">
                <select
                  className={FIELD_CLASS}
                  name="model"
                  aria-label="Model"
                  value={codexModel}
                  onChange={event => setCodexModel(event.target.value)}
                  required
                  disabled={!codexRuntimeReady || codexLoading || codexModels.length === 0}
                >
                  {codexModels.length === 0 ? (
                    <option value="">{codexSelectPlaceholder}</option>
                  ) : codexModels.map(m => (
                    <option key={m.id} value={m.id}>{m.label === m.id ? m.id : `${m.label} (${m.id})`}</option>
                  ))}
                </select>
              </ConnectionField>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!codexRuntimeReady || codexLoading}
              onClick={() => {
                setCodexState({ phase: 'loading' })
                setCodexAttempt(n => n + 1)
              }}
            >
              Refresh models
            </Button>
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <ConnectionField label="Model">
                {useHttpDropdown ? (
                  <select
                    className={FIELD_CLASS}
                    name="model"
                    aria-label="Model"
                    value={selectedHttpDropdownModel}
                    onChange={event => {
                      httpModelEditGenRef.current += 1
                      modelFromDiscoveryRef.current = true
                      setHttpModel(event.target.value)
                    }}
                    required
                  >
                    {httpDiscovered.map(m => (
                      <option key={m.id} value={m.id}>{m.id}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    key={provider}
                    className={FIELD_CLASS}
                    name="model"
                    placeholder="Model ID"
                    value={httpModel}
                    onChange={event => {
                      httpModelEditGenRef.current += 1
                      modelFromDiscoveryRef.current = false
                      setHttpModel(event.target.value)
                    }}
                    required
                    spellCheck={false}
                    maxLength={256}
                  />
                )}
              </ConnectionField>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={httpModels.phase === 'loading'}
              onClick={() => void loadHttpModels()}
            >
              {httpModels.phase === 'loading' ? 'Loading…' : 'Fetch models'}
            </Button>
            {httpDiscovered.length > 0 && (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (manualModelMode) {
                    modelFromDiscoveryRef.current = true
                    setHttpModel(current => resolveHttpDropdownModel(httpDiscovered, current))
                  }
                  setManualModelMode(mode => !mode)
                }}
              >
                {manualModelMode ? 'Choose from list' : 'Enter manually'}
              </Button>
            )}
          </div>
        )}
      </div>
      {provider !== 'codex-cli' && httpModels.phase === 'loading' && (
        <p role="status" className="text-ink-muted">
          {provider === 'claude-code' ? 'Checking available Claude Code models…' : 'Checking available models from /models…'}
        </p>
      )}
      {provider !== 'codex-cli' && httpModels.phase === 'error' && (
        <p role="alert" className="text-danger">{httpModels.message} Enter the model ID manually.</p>
      )}
      {provider !== 'codex-cli' && httpModels.phase === 'done' && httpDiscovered.length === 0 && (
        <p role="status" className="text-ink-muted">
          {provider === 'claude-code'
            ? 'No models returned by Claude Code. Enter the model ID manually.'
            : 'No models returned by /models. Enter the model ID manually.'}
        </p>
      )}
      {descriptor.transport === 'http' && (
        <div key={provider} className="space-y-2.5">
          {usesCustomBaseUrl ? (
            <ConnectionField label="Base URL">
              <input
                ref={baseUrlInput}
                name="url"
                type="url"
                className={FIELD_CLASS}
                placeholder={descriptor.defaultBaseUrl ?? 'https://…/v1'}
                spellCheck={false}
                maxLength={2048}
                required={!descriptor.defaultBaseUrl}
                onChange={handleBaseUrlChange}
              />
            </ConnectionField>
          ) : (
            <p>{descriptor.label} · <code>{fixedBase}{provider === 'openai' ? '/chat/completions' : ''}</code></p>
          )}
          <ConnectionField label={needsKey ? 'API key' : 'API key (optional)'}>
            <input {...keyProps} ref={password} name="key" required={needsKey} data-1p-ignore onChange={() => {
              keyTargetUrlRef.current = baseUrlInput.current?.value.trim() ?? ''
              httpModelsGenRef.current += 1
              setHttpModels(current => (current.phase === 'idle' ? current : { phase: 'idle' }))
            }} />
          </ConnectionField>
          <label className="flex items-center gap-2 font-semibold text-ink">
            <input ref={remember} name="remember" type="checkbox" className="accent-accent" disabled={ring !== 'available'} />
            Remember in system keychain
          </label>
          <p>By default, the key stays in memory for this session only.</p>
          {ring === 'checking' && <p role="status">Checking the system keychain…</p>}
          {(ring === 'locked' || ring === 'missing') && <div role="status" className="flex flex-wrap items-center gap-2 text-stale-ink">
            {ring === 'locked' ? 'Unlock your system keychain and try again.' : 'The system keychain is unavailable.'}
            <Button type="button" onClick={() => { setRing('checking'); retry(n => n + 1) }}>Retry</Button>
          </div>}
        </div>
      )}
    </form>
    {provider === 'codex-cli' && <>
      {codexRuntime && (
        <CodexRuntimeCard
          runtime={codexRuntime}
          authInUse={authBusy || codexAuth.state === 'pending'}
          onSignedOut={() => invalidateCodexSession({ state: 'unauthenticated' }, 'unauthenticated')}
          onRemoved={() => invalidateCodexSession({ state: 'not_installed' }, 'not_installed')}
        />
      )}
      {codexRuntimeReady && codexMessage && <p role={codexMessage.tone} className={codexMessage.tone === 'alert' ? 'text-danger' : 'text-ink-muted'}>{codexMessage.text}</p>}
      {codexRuntimeReady && (
        <CodexAuthSection
          auth={codexAuth}
          busy={authBusy}
          browserLaunchFailed={browserLaunchFailed}
          copiedState={copiedState}
          copiedToggle={copiedToggle}
          onStartLogin={() => void beginCodexLogin()}
          onOpenBrowser={() => void openCodexBrowser()}
          onCopyUrl={() => void copyCodexUrl()}
          onCancelLogin={() => void cancelCodexLogin()}
          onLogout={() => void logoutCodex()}
          onSwitchAccount={() => void switchCodexAccount()}
        />
      )}
    </>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" form={formId} variant="positive" disabled={!submitEnabled || !!busy}>{submitLabel}</Button>
      <p>
        {hasSeparateReasoningRoute(data.roles)
          ? 'Saving adds this connection without overwriting your separate Extraction and Reasoning routes. Manage extraction routes in Configure models.'
          : 'Saving sets this model for extraction.'}
        {!data.roles.chat && ' It also sets the Assistant for chat.'}
        {!data.roles.schema && ' Template suggestions and edits use the Assistant.'}
      </p>
    </div>
  </div>
}

export function RoleAssignmentsSection() {
  const { data, busy, work, connect } = useSession()
  const { connections, connectionRecords, roles: assigned } = data
  if (!connections.length) return null
  const fieldsTarget = assigned.fields ?? assigned.extract
  const reasoningTarget = assigned.reasoning
  const hasSeparateReasoning = hasSeparateReasoningRoute(assigned)
  const assign = (
    changes: Partial<Record<Role, string | null>> & { replaceSeparateReasoning?: boolean },
  ) => work('Updating models…', () => call('assign', changes))
  return (
    <section className="space-y-2 border-t border-line pt-3">
      <h3 className="text-content font-bold text-ink">Models for new work</h3>
      <div className="grid gap-2.5 sm:grid-cols-3">
        {(Object.keys(roles) as Role[]).map(role => {
          const assignedTarget = role === 'extract' ? fieldsTarget : assigned[role]
          const source = effectiveRoleSource(data, role)
          const fallback = roleFallbackSource(data, role)
          const emptyLabel = fallback.kind === 'chat' ? 'Follows Chat' : 'None'
          const matchedIndex = assignedTarget ? connections.findIndex(t => t.id === assignedTarget.id) : -1
          const matchedConn = matchedIndex >= 0 ? connections[matchedIndex] : undefined
          const isCustomRoleModel = Boolean(
            assignedTarget &&
              (!matchedConn ||
                matchedConn.credential === 'forgotten' ||
                matchedConn.model.trim().length === 0 ||
                (assignedTarget.model.trim().length > 0 && assignedTarget.model !== matchedConn.model)),
          )
          const customValue = isCustomRoleModel && assignedTarget ? `__role__:${role}:${assignedTarget.id}` : ''
          const selectValue = isCustomRoleModel ? customValue : (assignedTarget?.id ?? '')
          const lockedBySeparateReasoning = role === 'extract' && hasSeparateReasoning
          return (
            <div key={role} className="min-w-0">
              <ConnectionField label={roles[role]}>
                <select className={FIELD_CLASS} aria-label={roles[role]} value={selectValue}
                  disabled={!!busy || lockedBySeparateReasoning}
                  onChange={event => {
                    const next = event.target.value
                    if (customValue && next === customValue) return
                    void assign({ [role]: next || null })
                  }}>
                  <option value="">{emptyLabel}</option>
                  {isCustomRoleModel && assignedTarget && (
                    <option value={customValue}>
                      {matchedIndex >= 0 ? `${matchedIndex + 1} · ` : ''}
                      {formatConnectionIdentity(assignedTarget.id, connectionRecords)
                        ? `${formatConnectionIdentity(assignedTarget.id, connectionRecords)} · `
                        : ''}
                      {assignedTarget.model} · {assignedTarget.baseUrl}
                    </option>
                  )}
                  {connections.map((t, i) => {
                    if (t.credential === 'forgotten' || t.model.trim().length === 0) return null
                    const accountLabel = formatConnectionIdentity(t.id, connectionRecords)
                    return (
                      <option value={t.id} key={t.id}>
                        {i + 1} · {accountLabel ? `${accountLabel} · ` : ''}{t.model} · {t.baseUrl}
                      </option>
                    )
                  })}
                </select>
              </ConnectionField>
              {!assignedTarget && source.kind !== 'none' && source.target && (
                <p className="mt-1 truncate text-[11px] text-ink-muted" title={`${emptyLabel} (${source.target.model})`}>
                  {emptyLabel} · {source.target.model}
                </p>
              )}
            </div>
          )
        })}
      </div>
      {hasSeparateReasoning && reasoningTarget && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface-muted/60 px-3 py-2 text-[11.5px] text-ink-muted">
          <span>
            Separate Reasoning model active:{' '}
            <strong className="text-ink">
              {formatConnectionIdentity(reasoningTarget.id, connectionRecords)
                ? `${formatConnectionIdentity(reasoningTarget.id, connectionRecords)} · `
                : ''}
              {reasoningTarget.model}
            </strong>{' '}
            ({reasoningTarget.baseUrl}). Edit Extraction and Reasoning routes in Configure models so Reasoning is not overwritten.
          </span>
          {typeof connect === 'function' && (
            <Button type="button" size="sm" variant="secondary" disabled={!!busy} onClick={connect}>
              Configure models
            </Button>
          )}
        </div>
      )}
      <p>Chat uses the Assistant model for questions and corrections. Template suggestions and edits follow Chat unless you choose another model. Existing runs keep their original settings.</p>
    </section>
  )
}

export function SavedConnectionsSection() {
  const { data: { connections, connectionRecords, sessionMissing, codexRuntime }, busy, work } = useSession()
  const [removing, setRemoving] = useState('')
  if (!connections.length) return null
  const assign = (
    changes: Partial<Record<Role, string | null>> & { replaceSeparateReasoning?: boolean },
  ) => work('Updating models…', () => call('assign', changes))
  return (
    <section className="space-y-2 border-t border-line pt-3">
      <h3 className="text-content font-bold text-ink">Saved connections</h3>
      <p>Testing sends “Title: Atlante” and a JSON schema with a random code. FREE saves and reads back the result in memory. PDFs stay on this device.</p>
      {connections.map((target, i) => {
        const { id, model, baseUrl, provider, credential } = target
        const hasModel = model.trim().length > 0
        const missing = credential === 'session' && sessionMissing.includes(id)
        const codexBadge = provider === 'codex-cli' ? savedCodexRuntimeBadge(codexRuntime) : null
        const accountLabel = formatConnectionIdentity(id, connectionRecords)
        const identity = JSON.stringify([id, provider, model, baseUrl])
        return <section key={identity} className="space-y-2 rounded-xl border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-bold text-ink">
              {i + 1} · {providers[provider]} · {hasModel ? model : 'No model selected'}{accountLabel ? ` · ${accountLabel}` : ''}
            </h4>
            <div className="flex flex-wrap items-center gap-1.5">
              {codexBadge && <Pill tone={codexBadge.tone}>{codexBadge.label}</Pill>}
              {!hasModel && <Pill tone="stale">Model not selected</Pill>}
              <Pill tone={missing || credential === 'forgotten' ? 'stale' : 'neutral'}>
                {missing ? 'Session key missing' : credentials[credential]}
              </Pill>
            </div>
          </div>
          <p className="font-mono">
            {provider === 'codex-cli'
              ? `${baseUrl} · ChatGPT account`
              : provider === 'claude-code'
                ? `${baseUrl} · Claude Code CLI`
                : provider === 'ollama'
                  ? baseUrl
                  : provider === 'anthropic'
                    ? `${baseUrl.replace(/\/+$/, '')}/messages`
                    : provider === 'google'
                      ? `${baseUrl.replace(/\/+$/, '')}${hasModel ? `/models/${model}:generateContent` : '/models'}`
                      : `${baseUrl.replace(/\/+$/, '')}/chat/completions`}
          </p>
          {!hasModel && (
            <p className="text-ink-muted">
              Choose a model for this connection in Configure models before assigning or testing it.
            </p>
          )}
          {codexBadge && (
            <p className="text-ink-muted">
              {!codexRuntime?.supported
                ? explain('codex_unsupported_target')
                : isCodexRuntimeBusy(codexRuntime)
                  ? 'Wait for the Codex CLI operation to finish before testing or running extractions with this connection.'
                  : 'Install, update, or repair Codex CLI to test or run extractions with this connection.'}
            </p>
          )}
          {missing && removing !== identity && <form className="flex flex-wrap items-end gap-2" autoComplete="off" onSubmit={event => {
            event.preventDefault()
            const form = event.currentTarget
            const rawSessionKey = new FormData(form).get('sessionKey')
            const apiKey = typeof rawSessionKey === 'string' ? rawSessionKey.trim() : ''
            void work('Restoring session…', async () => {
              await call(
                'reauthorize',
                hasModel
                  ? { target, apiKey }
                  : { connectionId: id, apiKey, expectedProvider: provider, expectedBaseUrl: baseUrl },
              )
              form.reset()
              return 'The key is available for this session.'
            })
          }}>
            <ConnectionField label={'Session key for ' + (hasModel ? model : providers[provider])}>
              <input {...keyProps} name="sessionKey" data-1p-ignore required disabled={!!busy} />
            </ConnectionField>
            <Button type="submit" disabled={!!busy}>Restore session</Button>
          </form>}
          <div className="flex flex-wrap items-center gap-2">
            {removing === identity ? <>
              <p>{credential === 'none' ? 'Remove this connection?' : 'Remove this connection and its key?'}</p>
              <Button type="button" disabled={!!busy} onClick={() => setRemoving('')}>Cancel</Button>
              <Button type="button" variant="danger" disabled={!!busy} onClick={() => work('Removing connection…', () => call('forget', { id }))}>Confirm removal</Button>
            </> : <>
              {credential !== 'forgotten' && <>
                <Button type="button" disabled={!hasModel || !!busy} onClick={() => assign({ chat: id, schema: id, extract: id, replaceSeparateReasoning: true })}>Use for all</Button>
                <Button type="button" disabled={!hasModel || missing || !!codexBadge || !!busy} onClick={() => work('Testing connection…', async () => {
                  await call('probe', { id })
                  return 'Connection tested successfully with ' + model + '.'
                })}>Test connection</Button>
              </>}
              <Button type="button" variant="outline-danger" className="ml-auto" disabled={!!busy} onClick={() => setRemoving(identity)}>Forget</Button>
            </>}
          </div>
        </section>
      })}
    </section>
  )
}

/**
 * Managed Codex CLI runtime & OAuth sign-in panel rendered inside Studio's `ConnectionsTab`
 * `renderProviderRuntime('codex-cli')` slot.
 */
export function CodexProviderRuntimePanel({
  initialRuntime = null,
  invoke = call,
  onRefreshModels,
  onInvalidateModels,
  onAuthStateObserved,
}: {
  initialRuntime?: CodexRuntimeSnapshot | null
  invoke?: Invoke
  onRefreshModels?: () => void
  onInvalidateModels?: () => void
  onAuthStateObserved?: (status: CodexAuthStatus) => void
} = {}) {
  const session = useSession()
  const codexRuntime = session?.data?.codexRuntime ?? initialRuntime
  const codexRuntimeReady = isCodexRuntimeUsable(codexRuntime)
  const [codexAuth, setCodexAuth] = useState<CodexAuthStatus>(() =>
    codexRuntimeReady ? { state: 'unauthenticated' } : { state: 'not_installed' },
  )
  const [authBusy, setAuthBusy] = useState(false)
  const [browserLaunchFailed, setBrowserLaunchFailed] = useState(false)
  const [copiedState, setCopiedState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [copiedToggle, setCopiedToggle] = useState(false)
  const mountedRef = useRef(true)
  const authGenRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onRefreshModelsRef = useRef(onRefreshModels)
  onRefreshModelsRef.current = onRefreshModels
  const onInvalidateModelsRef = useRef(onInvalidateModels)
  onInvalidateModelsRef.current = onInvalidateModels
  const onAuthStateObservedRef = useRef(onAuthStateObserved)
  onAuthStateObservedRef.current = onAuthStateObserved
  const prevRuntimeReadyRef = useRef(codexRuntimeReady)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const wasReady = prevRuntimeReadyRef.current
    prevRuntimeReadyRef.current = codexRuntimeReady
    if (!codexRuntimeReady) {
      authGenRef.current += 1
      const next: CodexAuthStatus = { state: 'not_installed' }
      setCodexAuth(next)
      setAuthBusy(false)
      onAuthStateObservedRef.current?.(next)
      if (wasReady && !onAuthStateObservedRef.current) onRefreshModelsRef.current?.()
      return
    }
    let active = true
    const gen = ++authGenRef.current
    void fetchCodexAuthStatus(invoke).then(status => {
      if (active && mountedRef.current && authGenRef.current === gen) {
        setCodexAuth(status)
        onAuthStateObservedRef.current?.(status)
        if (!wasReady && !onAuthStateObservedRef.current) onRefreshModelsRef.current?.()
      }
    })
    return () => { active = false }
  }, [codexRuntimeReady, invoke])

  useEffect(() => {
    if (!codexRuntimeReady || codexAuth.state !== 'pending') return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const gen = authGenRef.current
    async function poll() {
      const next = await fetchCodexAuthStatus(invoke)
      if (!active || !mountedRef.current || authGenRef.current !== gen) return
      setCodexAuth(next)
      onAuthStateObservedRef.current?.(next)
      if (next.state === 'authenticated') {
        setBrowserLaunchFailed(false)
        if (!onAuthStateObservedRef.current) onRefreshModelsRef.current?.()
        return
      }
      if (next.state === 'pending') {
        timer = setTimeout(() => { void poll() }, 1000)
      }
    }
    timer = setTimeout(() => { void poll() }, 1000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [codexRuntimeReady, codexAuth.state, codexAuth.loginId, invoke])

  async function beginLogin() {
    const gen = ++authGenRef.current
    const isStale = () => !mountedRef.current || authGenRef.current !== gen
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    try {
      const { status, browserOpened } = await startCodexLoginFlow(invoke, isStale)
      if (isStale()) return
      setCodexAuth(status)
      onAuthStateObservedRef.current?.(status)
      if (status.state === 'pending') setBrowserLaunchFailed(!browserOpened)
      if (status.state === 'authenticated' && !onAuthStateObservedRef.current) onRefreshModelsRef.current?.()
    } finally {
      if (authGenRef.current === gen && mountedRef.current) setAuthBusy(false)
    }
  }

  async function openBrowser() {
    if (!codexAuth.authUrl) return
    const gen = authGenRef.current
    setBrowserLaunchFailed(false)
    try {
      await invoke<null>('openCodexLoginUrl', { url: codexAuth.authUrl })
    } catch {
      if (mountedRef.current && authGenRef.current === gen) setBrowserLaunchFailed(true)
    }
  }

  async function copyUrl() {
    if (!codexAuth.authUrl) return
    const ok = await copyText(codexAuth.authUrl)
    if (!mountedRef.current) return
    clearTimeout(copyTimerRef.current)
    setCopiedState(ok ? 'copied' : 'failed')
    setCopiedToggle(t => !t)
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedState('idle')
    }, 2000)
  }

  async function cancelLogin() {
    const gen = ++authGenRef.current
    setAuthBusy(false)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexAuth({ state: 'unauthenticated' })
    const status = await cancelCodexLoginFlow(invoke)
    if (mountedRef.current && authGenRef.current === gen) {
      setCodexAuth(status)
      onAuthStateObservedRef.current?.(status)
    }
  }

  async function logout() {
    const gen = ++authGenRef.current
    // Immediately invalidate every Codex catalog BEFORE awaiting logout so switching tabs mid-logout never exposes stale models.
    onInvalidateModelsRef.current?.()
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    try {
      const { auth } = await logoutCodexFlow(invoke, '')
      // Deliver auth completion & provider-wide refresh to the editor independently of this child's mount lifetime.
      onAuthStateObservedRef.current?.(auth)
      onRefreshModelsRef.current?.()
      if (mountedRef.current && authGenRef.current === gen) {
        setCodexAuth(auth)
      }
    } finally {
      if (mountedRef.current && authGenRef.current === gen) setAuthBusy(false)
    }
  }

  async function switchAccount() {
    const gen = ++authGenRef.current
    const isStale = () => !mountedRef.current || authGenRef.current !== gen
    // Immediately invalidate every Codex catalog BEFORE awaiting account replacement.
    onInvalidateModelsRef.current?.()
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    setCodexAuth({ state: 'unauthenticated' })
    try {
      const { auth } = await logoutCodexFlow(invoke, '')
      onAuthStateObservedRef.current?.(auth)
      if (auth.state === 'error' || isStale()) {
        onRefreshModelsRef.current?.()
        if (mountedRef.current && authGenRef.current === gen) setCodexAuth(auth)
        return
      }
      const { status, browserOpened } = await startCodexLoginFlow(invoke, isStale)
      onAuthStateObservedRef.current?.(status)
      onRefreshModelsRef.current?.()
      if (isStale()) return
      setCodexAuth(status)
      if (status.state === 'pending') setBrowserLaunchFailed(!browserOpened)
    } finally {
      if (mountedRef.current && authGenRef.current === gen) setAuthBusy(false)
    }
  }

  return (
    <div className="space-y-2.5" data-testid="desktop-codex-runtime">
      {codexRuntime && (
        <CodexRuntimeCard
          runtime={codexRuntime}
          authInUse={authBusy || codexAuth.state === 'pending'}
          onSignedOut={() => {
            authGenRef.current += 1
            setAuthBusy(false)
            const next: CodexAuthStatus = { state: 'unauthenticated' }
            setCodexAuth(next)
            onAuthStateObservedRef.current?.(next)
            onRefreshModelsRef.current?.()
          }}
          onRemoved={() => {
            authGenRef.current += 1
            setAuthBusy(false)
            const next: CodexAuthStatus = { state: 'not_installed' }
            setCodexAuth(next)
            onAuthStateObservedRef.current?.(next)
            onRefreshModelsRef.current?.()
          }}
        />
      )}
      {codexRuntimeReady && (
        <CodexAuthSection
          auth={codexAuth}
          busy={authBusy}
          browserLaunchFailed={browserLaunchFailed}
          copiedState={copiedState}
          copiedToggle={copiedToggle}
          onStartLogin={() => void beginLogin()}
          onOpenBrowser={() => void openBrowser()}
          onCopyUrl={() => void copyUrl()}
          onCancelLogin={() => void cancelLogin()}
          onLogout={() => void logout()}
          onSwitchAccount={() => void switchAccount()}
        />
      )}
    </div>
  )
}

export default function Connections({
  onClose,
  initialFocusRef,
  initialProvider,
  onBusyChange,
}: {
  onClose?: () => void
  initialFocusRef?: RefObject<HTMLButtonElement | null>
  initialProvider?: Spec['provider']
  onBusyChange?: (busy: boolean) => void
} = {}) {
  const providerConfigApi = useContext(ProviderConfigApiContext)
  const [provider, setProvider] = useState<Spec['provider']>(initialProvider ?? 'codex-cli')
  if (providerConfigApi) {
    return (
      <ProviderConfigPage
        initialProvider={initialProvider}
        onClose={onClose ?? (() => {})}
        initialFocusRef={initialFocusRef}
        onBusyChange={onBusyChange}
      />
    )
  }
  return <div className="space-y-4 text-compact text-ink-muted [overflow-wrap:anywhere]">
    <NewConnection controlledProvider={provider} onProviderChange={setProvider} />
    <RoleAssignmentsSection />
    <SavedConnectionsSection />
    {provider !== 'codex-cli' && <CodexRuntimeSection />}
  </div>
}
