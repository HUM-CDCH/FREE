import { useEffect, useId, useRef, useState } from 'react'
import { ConnectionField, FIELD_CLASS } from '../../studio/src/providerConfig/ConnectionField'
import { Button, Pill } from '../../studio/src/ui'
import type { Role, Spec, Target } from '../src/connections.ts'
import type {
  CodexAuthErrorCode,
  CodexAuthStatus,
  CodexCatalogResult,
  CodexLoginStartResult,
} from '../src/transport.ts'
import { call } from './native.ts'
import { explain, providers, useSession } from './session.ts'

const roles = { chat: 'Chat', schema: 'Template suggestions', extract: 'Extraction' }
const credentials = { none: 'No API key', session: 'Session only', remembered: 'System keychain', forgotten: 'Removal pending' }
const keyProps = { type: 'password', autoComplete: 'off', spellCheck: false, maxLength: 4096, className: FIELD_CLASS }

export type CodexAuthState = CodexAuthStatus['state']
export type { CodexAuthErrorCode, CodexAuthStatus, CodexLoginStartResult }

export type CodexCatalogState =
  | { phase: 'loading' }
  | { phase: 'done'; result: CodexCatalogResult }
  | { phase: 'error' }

type Invoke = <T>(method: string, params?: object) => Promise<T>

const AUTH_ERROR_CODES = new Set<CodexAuthErrorCode>([
  'codex_login_failed',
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
    return { tone: 'alert', text: 'Codex CLI was not found. Reinstall FREE or configure an API key connection instead.' }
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

export function canSubmitConnection(
  provider: Spec['provider'],
  codexState: CodexCatalogState,
  codexModel: string,
): boolean {
  if (provider !== 'codex-cli') return true
  return codexState.phase === 'done' &&
    codexState.result.status === 'ready' &&
    codexState.result.models.some(m => m.id === codexModel)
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

export async function saveAndAssignConnection(
  invoke: Invoke,
  spec: Spec,
): Promise<Target> {
  const target = await invoke<Target>('addConnection', spec)
  await invoke('assign', { extract: target.id })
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
          Bundled Codex runtime is unavailable. Reinstall FREE or switch Provider above to OpenAI or OpenAI compatible.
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
  initialCatalog?: CodexCatalogState
  initialModel?: string
  initialAuth?: CodexAuthStatus
  title?: string
  submitLabel?: string
  onSaved?: (target: Target) => void
}

export function NewConnection({
  initialProvider = 'codex-cli',
  initialCatalog = { phase: 'loading' },
  initialModel = '',
  initialAuth,
  title = 'New connection',
  submitLabel = 'Save connection',
  onSaved,
}: NewConnectionProps = {}) {
  const { busy, work } = useSession()
  const [provider, setProvider] = useState<Spec['provider']>(initialProvider)
  const [ring, setRing] = useState('checking'), [attempt, retry] = useState(0)
  const [codexState, setCodexState] = useState<CodexCatalogState>(initialCatalog)
  const [codexModel, setCodexModel] = useState(initialModel)
  const [codexAttempt, setCodexAttempt] = useState(0)
  const [codexAuth, setCodexAuth] = useState<CodexAuthStatus>(() => deriveInitialCodexAuth(initialCatalog, initialAuth))
  const [authBusy, setAuthBusy] = useState(false)
  const [browserLaunchFailed, setBrowserLaunchFailed] = useState(false)
  const [copiedState, setCopiedState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [copiedToggle, setCopiedToggle] = useState(false)

  const codexModelRef = useRef(codexModel)
  codexModelRef.current = codexModel
  const mountedRef = useRef(true)
  const loginInFlightRef = useRef(false)
  const pendingLoginRef = useRef(codexAuth.state === 'pending')
  pendingLoginRef.current = provider === 'codex-cli' && (codexAuth.state === 'pending' || loginInFlightRef.current)
  const authGenerationRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const password = useRef<HTMLInputElement>(null), remember = useRef<HTMLInputElement>(null)
  function clear() {
    if (password.current) password.current.value = ''
    if (remember.current) remember.current.checked = false
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      authGenerationRef.current += 1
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
    let current = true
    const generation = ++authGenerationRef.current
    void fetchCodexAuthStatus(call).then(status => {
      if (!current || !mountedRef.current || authGenerationRef.current !== generation) return
      setCodexAuth(status)
    })
    return () => { current = false }
  }, [provider])

  useEffect(() => {
    if (provider !== 'codex-cli') return
    let current = true
    setCodexState({ phase: 'loading' })
    void fetchCodexModels(call, codexModelRef.current).then(({ state, model }) => {
      if (!current) return
      setCodexState(state)
      setCodexModel(model)
    })
    return () => { current = false }
  }, [provider, codexAttempt])

  useEffect(() => {
    if (provider !== 'codex-cli' || codexAuth.state !== 'pending') return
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
  }, [provider, codexAuth.state, codexAuth.loginId])

  async function beginCodexLogin() {
    const generation = ++authGenerationRef.current
    const isStale = () => !mountedRef.current || authGenerationRef.current !== generation
    loginInFlightRef.current = true
    pendingLoginRef.current = true
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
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
    loginInFlightRef.current = false
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    try {
      const { auth, catalog, model } = await logoutCodexFlow(call, codexModelRef.current)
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
    const isStale = () => !mountedRef.current || authGenerationRef.current !== generation
    loginInFlightRef.current = true
    pendingLoginRef.current = true
    setAuthBusy(true)
    setBrowserLaunchFailed(false)
    setCopiedState('idle')
    try {
      const { auth, catalog, model } = await logoutCodexFlow(call, codexModelRef.current)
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

  const codexLoading = codexState.phase === 'loading'
  const codexModels = codexState.phase === 'done' && codexState.result.status === 'ready' ? codexState.result.models : []
  const codexMessage = provider === 'codex-cli' ? codexCatalogMessage(codexState) : null
  const submitEnabled = canSubmitConnection(provider, codexState, codexModel)

  return <form className="space-y-2.5" autoComplete="off" onInvalid={clear} onSubmit={event => {
    event.preventDefault()
    if (!canSubmitConnection(provider, codexState, codexModel)) return
    const form = event.currentTarget
    const apiKey = password.current?.value || undefined
    const persist = ring === 'available' && !!remember.current?.checked
    clear()
    const fields = new FormData(form)
    const model = provider === 'codex-cli' ? codexModel : String(fields.get('model') ?? '').trim()
    const baseUrl = fields.get('url') ? String(fields.get('url')) : undefined
    void work('Saving connection…', async () => {
      const saved = await saveAndAssignConnection(call, { provider, model, baseUrl, apiKey, remember: persist })
      // form.reset() also reverts the controlled provider to the first option.
      for (const input of form.querySelectorAll<HTMLInputElement>('input[name=model], input[name=url]')) input.value = ''
      onSaved?.(saved)
      return 'Connection saved for new extractions.'
    })
  }}>
    <h3 className="text-content font-bold text-ink">{title}</h3>
    <div className="grid gap-2.5 sm:grid-cols-2">
      <ConnectionField label="Provider">
        <select className={FIELD_CLASS} name="provider" value={provider} onChange={event => {
          const next = event.target.value as Spec['provider']
          if (next !== provider) {
            const generation = ++authGenerationRef.current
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
          setRing('checking')
          setProvider(next)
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
                disabled={codexLoading || codexModels.length === 0}
              >
                {codexModels.length === 0 ? (
                  <option value="">{codexLoading ? 'Loading Codex models…' : 'No models available'}</option>
                ) : codexModels.map(m => (
                  <option key={m.id} value={m.id}>{m.label === m.id ? m.id : `${m.label} (${m.id})`}</option>
                ))}
              </select>
            </ConnectionField>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={codexLoading}
            onClick={() => {
              setCodexState({ phase: 'loading' })
              setCodexAttempt(n => n + 1)
            }}
          >
            Refresh models
          </Button>
        </div>
      ) : (
        <ConnectionField label="Model">
          <input key={provider} className={FIELD_CLASS} name="model" placeholder="Model ID" required spellCheck={false} maxLength={256} onChange={clear} />
        </ConnectionField>
      )}
    </div>
    {provider === 'codex-cli' ? <>
      {codexMessage && <p role={codexMessage.tone} className={codexMessage.tone === 'alert' ? 'text-danger' : 'text-ink-muted'}>{codexMessage.text}</p>}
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
    </> :
      <div key={provider} className="space-y-2.5">
        {provider === 'openai-compatible' ?
          <ConnectionField label="Base URL">
            <input name="url" type="url" className={FIELD_CLASS} placeholder="https://…/v1" spellCheck={false} maxLength={2048} required onChange={clear} />
          </ConnectionField> :
          <p>OpenAI · <code>https://api.openai.com/v1/chat/completions</code></p>}
        <ConnectionField label={provider === 'openai' ? 'API key' : 'API key (optional)'}>
          <input {...keyProps} ref={password} name="key" required={provider === 'openai'} data-1p-ignore />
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
      </div>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" variant="positive" disabled={!submitEnabled || !!busy}>{submitLabel}</Button>
      <p>Saving sets this model for new extractions.</p>
    </div>
  </form>
}

export function RoleAssignmentsSection() {
  const { data: { connections, roles: assigned }, busy, work } = useSession()
  if (!connections.length) return null
  const assign = (changes: Partial<Record<Role, string | null>>) =>
    work('Updating models…', () => call('assign', changes))
  return (
    <section className="space-y-2 border-t border-line pt-3">
      <h3 className="text-content font-bold text-ink">Models for new work</h3>
      <div className="grid gap-2.5 sm:grid-cols-3">
        {(Object.keys(roles) as Role[]).map(role => <ConnectionField key={role} label={roles[role]}>
          <select className={FIELD_CLASS} aria-label={roles[role]} value={assigned[role]?.id ?? ''}
            disabled={!!busy}
            onChange={event => assign({ [role]: event.target.value || null })}>
            <option value="">None</option>
            {connections.map((t, i) => t.credential !== 'forgotten' &&
              <option value={t.id} key={t.id}>{i + 1} · {t.model} · {t.baseUrl}</option>)}
          </select>
        </ConnectionField>)}
      </div>
      <p>Existing runs keep their original settings.</p>
    </section>
  )
}

export function SavedConnectionsSection() {
  const { data: { connections, sessionMissing }, busy, work } = useSession()
  const [removing, setRemoving] = useState('')
  if (!connections.length) return null
  const assign = (changes: Partial<Record<Role, string | null>>) =>
    work('Updating models…', () => call('assign', changes))
  return (
    <section className="space-y-2 border-t border-line pt-3">
      <h3 className="text-content font-bold text-ink">Saved connections</h3>
      <p>Testing sends “Title: Atlante” and a JSON schema with a random code. FREE saves and reads back the result in memory. PDFs stay on this device.</p>
      {connections.map((target, i) => {
        const { id, model, baseUrl, provider, credential } = target
        const missing = credential === 'session' && sessionMissing.includes(id)
        const identity = JSON.stringify([id, provider, model, baseUrl])
        return <section key={identity} className="space-y-2 rounded-xl border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-bold text-ink">{i + 1} · {providers[provider]} · {model}</h4>
            <Pill tone={missing || credential === 'forgotten' ? 'stale' : 'neutral'}>
              {missing ? 'Session key missing' : credentials[credential]}
            </Pill>
          </div>
          <p className="font-mono">{baseUrl}{provider === 'codex-cli' ? ' · ChatGPT account' : '/chat/completions'}</p>
          {missing && removing !== identity && <form className="flex flex-wrap items-end gap-2" autoComplete="off" onSubmit={event => {
            event.preventDefault()
            const apiKey = new FormData(event.currentTarget).get('sessionKey')
            event.currentTarget.reset()
            void work('Restoring session…', async () => {
              await call('reauthorize', { target, apiKey })
              return 'The key is available for this session.'
            })
          }}>
            <ConnectionField label={'Session key for ' + model}>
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
                <Button type="button" disabled={!!busy} onClick={() => assign({ chat: id, schema: id, extract: id })}>Use for all</Button>
                <Button type="button" disabled={missing || !!busy} onClick={() => work('Testing connection…', async () => {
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

export default function Connections() {
  return <div className="space-y-4 text-compact text-ink-muted [overflow-wrap:anywhere]">
    <NewConnection />
    <RoleAssignmentsSection />
    <SavedConnectionsSection />
  </div>
}
