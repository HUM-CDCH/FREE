import { useEffect, useId, useRef, useState } from 'react'
import { Button, ModalDialog, Panel, Pill } from '../../studio/src/ui'
import type { Spec } from '../src/connections.ts'
import { recommend, type HardwareAdvice } from '../src/hardware.ts'
import { COMPONENT_KINDS, MODEL_KINDS, OCR_MODEL_LABELS, OCR_MODELS, models, type OcrModel } from '../src/models.ts'
import type { ComponentInventory, ComponentKind, QueueItemStatus, Status } from '../src/preparation.ts'
import { rapidocr, rapidocrVersion } from '../src/rapidocr.ts'
import {
  CodexRuntimeCard,
  NewConnection,
  RoleAssignmentsSection,
  SavedConnectionsSection,
  isCodexRuntimeBusy,
  type CodexAuthStatus,
  type CodexCatalogState,
} from './Connections.tsx'
import { call } from './native.ts'
import { formatBytes, useSession, type DesktopWorkspaceState } from './session.ts'

export { formatBytes }

export type WizardStep = 'account' | 'select' | 'progress'
export type WizardSelection = Record<ComponentKind, boolean>
export type DownloadItem = { kind: ComponentKind; revision: string }

export const WIZARD_ORDER: readonly ComponentKind[] = COMPONENT_KINDS

const CARD_META: Record<ComponentKind, { title: string; role: string; description: string }> = {
  layout: {
    title: 'Layout Detection — Heron-101',
    role: 'Required for PDFs',
    description: 'Reads document structure, columns, tables, and reading order locally.',
  },
  table: {
    title: 'Native tables — TableFormer',
    role: 'Optional',
    description: 'Read individual cells in text-based PDF tables. Without this model, tables may need OCR.',
  },
  embedding: {
    title: 'Unusual values — Multilingual E5',
    role: 'Optional review',
    description: 'Flag unusual values locally using the CPU.',
  },
  support: {
    title: 'Catalog evidence — mDeBERTa',
    role: 'Optional review',
    description: 'Check Catalog values against their source passages locally using the CPU.',
  },
  surya: {
    title: 'OCR — Surya 2',
    role: 'OCR',
    description: 'Recommended local OCR engine for scanned pages and missing text.',
  },
  ocr: {
    title: 'OCR — Granite Docling v2 2B',
    role: 'OCR',
    description: 'Alternative local OCR engine for scanned pages and dense layouts.',
  },
  rapidocr: {
    title: 'Word highlights on scans — RapidOCR',
    role: 'Optional',
    description: 'Locate words on scans offline. The PDF reader works without this download. Your OCR engine for imports stays the same.',
  },
  cuda: {
    title: 'NVIDIA GPU Acceleration (CUDA)',
    role: 'GPU Accelerator',
    description: 'Optional acceleration for compatible NVIDIA GPUs. CPU parsing works without it.',
  },
}

export function isKindInstalled(inventory: readonly ComponentInventory[], kind: ComponentKind): boolean {
  return inventory.some(item => item.kind === kind && item.installed)
}

export function initialWizardSelection(
  inventory: readonly ComponentInventory[],
  preferredOcr?: OcrModel,
  advice?: HardwareAdvice | null,
): WizardSelection {
  const layoutInstalled = isKindInstalled(inventory, 'layout')
  const suryaInstalled = isKindInstalled(inventory, 'surya')
  const ocrInstalled = isKindInstalled(inventory, 'ocr')
  const cudaOffered = inventory.some(item => item.kind === 'cuda')
  const cudaInstalled = isKindInstalled(inventory, 'cuda')
  return {
    layout: !layoutInstalled,
    table: false,
    embedding: false,
    support: false,
    surya: !suryaInstalled && !ocrInstalled,
    ocr: ocrInstalled || preferredOcr === 'granite_docling_v2_2b',
    rapidocr: false,
    cuda: !cudaInstalled && cudaOffered && !!advice?.cuda.preselect,
  }
}

export function applyLateHardwareAdvice(
  selected: WizardSelection,
  touched: Partial<Record<ComponentKind, boolean>>,
  inventory: readonly ComponentInventory[],
  advice: HardwareAdvice | null | undefined,
): WizardSelection {
  if (!advice?.cuda.preselect || touched.cuda) return selected
  if (!inventory.some(item => item.kind === 'cuda') || isKindInstalled(inventory, 'cuda')) return selected
  if (selected.cuda) return selected
  return { ...selected, cuda: true }
}

export function showWizardOcrSelector(
  selected: WizardSelection,
  inventory: readonly ComponentInventory[],
): boolean {
  const suryaActive = selected.surya || isKindInstalled(inventory, 'surya')
  const ocrActive = selected.ocr || isKindInstalled(inventory, 'ocr')
  return suryaActive && ocrActive
}

export function resolveWizardOcrModel(
  selected: WizardSelection,
  inventory: readonly ComponentInventory[],
  chosen: OcrModel,
): OcrModel | undefined {
  // A download choice is independent of the default OCR engine. Without a
  // picker, preserve any saved choice or keep following the installed models.
  return showWizardOcrSelector(selected, inventory) ? chosen : undefined
}

export function wizardDownloadItems(
  selected: WizardSelection,
  inventory: readonly ComponentInventory[],
): DownloadItem[] {
  const items: DownloadItem[] = []
  for (const kind of WIZARD_ORDER) {
    if (!selected[kind]) continue
    const inv = inventory.find(entry => entry.kind === kind)
    if (!inv || inv.installed) continue
    items.push({ kind, revision: inv.revision })
  }
  return items
}

export function wizardMissingTotalBytes(
  selected: WizardSelection,
  inventory: readonly ComponentInventory[],
): number {
  let total = 0
  for (const kind of WIZARD_ORDER) {
    if (!selected[kind]) continue
    const inv = inventory.find(entry => entry.kind === kind)
    if (!inv || inv.installed) continue
    total += inv.size
  }
  return total
}

export function remainingQueueItems(
  preparation: Status | null | undefined,
  inventory: readonly ComponentInventory[],
  fallbackItems: readonly DownloadItem[],
): DownloadItem[] {
  if (preparation?.queue?.length) {
    const remaining: DownloadItem[] = []
    for (const item of preparation.queue) {
      if (item.state === 'ready') continue
      const inv = inventory.find(entry => entry.kind === item.kind)
      const revision = inv?.revision ?? (item.kind !== 'cuda' && item.kind !== 'rapidocr' ? models[item.kind].revision : undefined)
      if (revision) remaining.push({ kind: item.kind, revision })
    }
    return remaining
  }
  if (fallbackItems.length) {
    return fallbackItems.filter(item => !isKindInstalled(inventory, item.kind))
  }
  if (preparation && preparation.state !== 'ready' && !isKindInstalled(inventory, preparation.kind)) {
    const inv = inventory.find(entry => entry.kind === preparation.kind)
    const revision = inv?.revision ?? (preparation.kind !== 'cuda' && preparation.kind !== 'rapidocr' ? models[preparation.kind].revision : undefined)
    if (revision) return [{ kind: preparation.kind, revision }]
  }
  return []
}

export function isWizardDismissDisabled(
  downloading: boolean,
  starting: boolean,
  busy: string,
  codexBusy = false,
): boolean {
  return downloading || starting || !!busy || codexBusy
}

export function pendingQueueItems(
  submittedItems: readonly DownloadItem[],
  inventory: readonly ComponentInventory[],
): QueueItemStatus[] {
  return submittedItems.map(({ kind }) => {
    const inv = inventory.find(entry => entry.kind === kind)
    return { kind, state: 'pending', bytes: 0, total: inv?.size ?? 0 }
  })
}

export function queueRowStatus(item: QueueItemStatus): { label: string; tone: 'neutral' | 'accent' | 'success' | 'stale' | 'danger' } {
  switch (item.state) {
    case 'pending': return { label: 'Pending', tone: 'neutral' }
    case 'downloading':
      if (item.kind === 'cuda' && item.bytes === item.total) {
        return { label: 'Verifying & installing…', tone: 'accent' }
      }
      return { label: `Downloading ${formatBytes(item.bytes)} / ${formatBytes(item.total)}`, tone: 'accent' }
    case 'ready': return { label: 'Ready', tone: 'success' }
    case 'cancelled': return { label: 'Cancelled', tone: 'stale' }
    case 'failed': return { label: 'Failed', tone: 'danger' }
  }
}

export function componentSource(item: ComponentInventory) {
  return item.kind === 'rapidocr' ? `PyPI · RapidOCR ${rapidocrVersion} (${item.repo})` : item.repo
}

export function fallbackInventory(cuda: { repo: string; revision: string; size: number; expanded: number; installed: boolean } | null): ComponentInventory[] {
  const base: ComponentInventory[] = MODEL_KINDS.map(kind => ({
    kind,
    repo: models[kind].repo,
    revision: models[kind].revision,
    size: models[kind].files.reduce((sum, f) => sum + f.size, 0),
    installed: false,
    partialBytes: 0,
  }))
  base.push({
    kind: 'rapidocr',
    repo: rapidocr.repo,
    revision: rapidocr.revision,
    size: rapidocr.files[0].size,
    installed: false,
    partialBytes: 0,
  })
  if (cuda) {
    base.push({
      kind: 'cuda',
      repo: cuda.repo,
      revision: cuda.revision,
      size: cuda.size,
      expanded: cuda.expanded,
      installed: cuda.installed,
      partialBytes: 0,
    })
  }
  return base
}

type SetupWizardProps = {
  onClose: () => void
  initialStep?: WizardStep
  initialSelected?: Partial<WizardSelection>
  initialOcrModel?: OcrModel
  initialStarting?: boolean
  initialProvider?: Spec['provider']
  initialCatalog?: CodexCatalogState
  initialModel?: string
  initialAuth?: CodexAuthStatus
}

export default function SetupWizard({
  onClose,
  initialStep,
  initialSelected,
  initialOcrModel,
  initialStarting = false,
  initialProvider,
  initialCatalog,
  initialModel,
  initialAuth,
}: SetupWizardProps) {
  const { data, busy, error, notice, work, hardware, hardwareLoading } = useSession()
  const { preparation, cuda, preferences, connections } = data
  const inventory = data.modelInventory.length ? data.modelInventory : fallbackInventory(cuda)
  const advice = recommend(hardware, {
    cudaOffered: inventory.some(item => item.kind === 'cuda'),
    inventory,
    preferences,
  })
  const idPrefix = useId()

  const [step, setStep] = useState<WizardStep>(
    initialStep ?? (preparation?.state === 'downloading' ? 'progress' : 'account'),
  )
  const [accountProvider, setAccountProvider] = useState<Spec['provider']>(initialProvider ?? 'codex-cli')
  const codexBusyReasonId = `${idPrefix}-codex-busy`
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  const prevStepRef = useRef<WizardStep>(step)
  useEffect(() => {
    if (prevStepRef.current !== step) {
      prevStepRef.current = step
      stepHeadingRef.current?.focus()
    }
  }, [step])
  const [touched, setTouched] = useState<Partial<Record<ComponentKind, boolean>>>(() => ({
    ...(initialSelected?.cuda !== undefined ? { cuda: true } : {}),
  }))
  const [selected, setSelected] = useState<WizardSelection>(() => ({
    ...initialWizardSelection(inventory, preferences.ocrModel, advice),
    ...initialSelected,
  }))
  useEffect(() => {
    setSelected(prev => applyLateHardwareAdvice(prev, touched, inventory, advice))
  }, [advice.cuda.preselect, inventory, touched])
  const [ocrChoice, setOcrChoice] = useState<OcrModel>(initialOcrModel ?? preferences.ocrModel)
  const [submittedItems, setSubmittedItems] = useState<DownloadItem[]>([])
  const [pendingRefreshFrom, setPendingRefreshFrom] = useState<DesktopWorkspaceState>()

  useEffect(() => {
    if (pendingRefreshFrom && data !== pendingRefreshFrom) {
      setPendingRefreshFrom(undefined)
    }
  }, [data, pendingRefreshFrom])

  const downloading = preparation?.state === 'downloading'
  const starting = initialStarting || (!!pendingRefreshFrom && data === pendingRefreshFrom && !downloading)
  const codexBusy = isCodexRuntimeBusy(data.codexRuntime)
  const dismissDisabled = isWizardDismissDisabled(downloading, starting, busy, codexBusy)
  const itemsToDownload = wizardDownloadItems(selected, inventory)
  const missingBytes = wizardMissingTotalBytes(selected, inventory)
  const showOcrPicker = showWizardOcrSelector(selected, inventory)
  const ocrPreference = resolveWizardOcrModel(selected, inventory, ocrChoice)

  const pendingQueue = pendingQueueItems(
    submittedItems.length ? submittedItems : itemsToDownload,
    inventory,
  )
  const queue: QueueItemStatus[] = starting
    ? pendingQueue
    : preparation?.queue?.length
      ? preparation.queue
      : preparation
        ? [{ kind: preparation.kind, state: preparation.state, bytes: preparation.bytes, total: preparation.total }]
        : []

  const overallBytes = starting ? 0 : (preparation?.overallBytes ?? preparation?.bytes ?? 0)
  const overallTotal = starting
    ? pendingQueue.reduce((sum, item) => sum + item.total, 0)
    : (preparation?.overallTotal ?? preparation?.total ?? 0)
  const installingCuda = !starting && downloading && preparation?.kind === 'cuda' && preparation.bytes === preparation.total

  async function skipWizard() {
    const ok = await work('Saving preferences…', async () => {
      await call('setPreferences', { setupWizard: { skipped: true } })
    })
    if (ok) onClose()
  }

  function dismissWizard() {
    if (dismissDisabled) return
    if (!preferences.setupWizard.completed && !preferences.setupWizard.skipped) {
      void skipWizard()
      return
    }
    onClose()
  }

  async function startDownload() {
    if (!itemsToDownload.length) {
      const ok = await work('Saving preferences…', async () => {
        await call('setPreferences', {
          setupWizard: { completed: true, skipped: false },
          ...(ocrPreference ? { ocrModel: ocrPreference } : {}),
        })
      })
      if (ok) onClose()
      return
    }
    setSubmittedItems(itemsToDownload)
    setPendingRefreshFrom(data)
    const ok = await work('Starting download…', async () => {
      await call('downloadWeights', { items: itemsToDownload })
    })
    if (ok) setStep('progress')
    else setPendingRefreshFrom(undefined)
  }

  async function finishWizard() {
    const ok = await work('Saving preferences…', async () => {
      await call('setPreferences', {
        setupWizard: { completed: true, skipped: false },
        ...(ocrPreference ? { ocrModel: ocrPreference } : {}),
      })
    })
    if (ok) onClose()
  }

  async function retryRemaining() {
    const remaining = remainingQueueItems(preparation, inventory, submittedItems)
    if (!remaining.length) {
      await finishWizard()
      return
    }
    setSubmittedItems(remaining)
    setPendingRefreshFrom(data)
    const ok = await work('Retrying download…', async () => {
      await call('downloadWeights', { items: remaining })
    })
    if (!ok) setPendingRefreshFrom(undefined)
  }

  const isAccountStep = step === 'account'

  return (
    <ModalDialog
      ariaLabel="Easy setup"
      onDismiss={dismissWizard}
      dismissDisabled={dismissDisabled}
      className="m-auto w-[min(94vw,44rem)] overflow-hidden rounded-card border border-line bg-surface text-ink shadow-lift backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
    >
      <Panel
        className="max-h-[90dvh]"
        header={<>
          <h2 className="text-content font-semibold">Easy setup</h2>
          <Button type="button" disabled={dismissDisabled} onClick={dismissWizard}>Close</Button>
        </>}
        footer={(busy || error || notice) && (
          <p className={`text-secondary ${error ? 'text-danger' : 'text-ink-muted'}`} role={error ? 'alert' : 'status'}>
            {busy || error || notice}
          </p>
        )}
      >
        <div className="space-y-4 text-compact text-ink-muted [overflow-wrap:anywhere]">
          <nav aria-label="Setup steps" className="border-b border-line pb-3">
            <ol className="flex flex-wrap items-center gap-2 text-compact">
              <li aria-current={isAccountStep ? 'step' : undefined}>
                <Pill tone={isAccountStep ? 'accent' : 'success'}>
                  1. Account &amp; AI model
                </Pill>
              </li>
              <li aria-hidden="true" className="text-ink-muted">→</li>
              <li aria-current={!isAccountStep ? 'step' : undefined}>
                <Pill tone={!isAccountStep ? 'accent' : 'neutral'}>
                  2. PDF parsing models
                </Pill>
              </li>
            </ol>
            <h3 ref={stepHeadingRef} tabIndex={-1} className="mt-2 text-secondary font-bold text-ink focus:outline-none">
              {isAccountStep ? 'Step 1 of 2 · Account & AI model' : 'Step 2 of 2 · PDF parsing models'}
            </h3>
          </nav>

          {codexBusy && data.codexRuntime && (step !== 'account' || accountProvider !== 'codex-cli') && (
            <CodexRuntimeCard runtime={data.codexRuntime} />
          )}
          {codexBusy && (
            <p id={codexBusyReasonId} role="status" className="text-ink-muted">
              Finish or cancel the Codex CLI operation before closing or leaving this step.
            </p>
          )}

          {step === 'account' ? (
            <div className="space-y-4">
              <p>
                Connect any supported provider — Codex CLI (optional download, sign in with ChatGPT/OpenAI), Claude Code, hosted API keys (OpenAI, Anthropic, Google), or a local/custom server (Ollama, vLLM, or OpenAI compatible).
                You can add and keep multiple connections, or skip for now and configure models later in Configure models.
              </p>

              <NewConnection
                controlledProvider={accountProvider}
                onProviderChange={setAccountProvider}
                initialCatalog={initialCatalog}
                initialModel={initialModel}
                initialAuth={initialAuth}
                title={connections.length > 0 ? 'Add another connection' : 'Connect an AI model'}
              />

              {connections.length > 0 && (
                <>
                  <RoleAssignmentsSection />
                  <SavedConnectionsSection />
                </>
              )}

              {connections.length === 0 && (
                <p className="text-ink-muted">
                  Save a connection above, or choose Skip for now to configure models later.
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                <Button
                  type="button"
                  disabled={!!busy || codexBusy}
                  aria-describedby={codexBusy ? codexBusyReasonId : undefined}
                  onClick={() => setStep('select')}
                >
                  Skip for now
                </Button>
                <Button
                  type="button"
                  variant="positive"
                  disabled={!!busy || codexBusy || connections.length === 0}
                  aria-describedby={codexBusy ? codexBusyReasonId : undefined}
                  onClick={() => setStep('select')}
                >
                  Continue
                </Button>
              </div>
            </div>
          ) : step === 'select' ? (
            <div className="space-y-4">
              <p>
                Choose which local PDF and review components to download. You can also manage, verify, or remove models later in PDF models.
              </p>
              {(advice.available || hardwareLoading) && (
                <div className="space-y-1 rounded-xl border border-line bg-surface-muted p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">This computer</span>
                    <span className="text-ink-muted">Checked locally only</span>
                  </div>
                  <p className="text-ink">
                    {advice.summaryLine ?? 'Checking local GPU and memory…'}
                  </p>
                  {advice.platformNotice && <p>{advice.platformNotice}</p>}
                </div>
              )}
              <div className="space-y-2.5">
                {WIZARD_ORDER.map(kind => {
                  const inv = inventory.find(entry => entry.kind === kind)
                  if (!inv) return null
                  const meta = CARD_META[kind]
                  const statusLabel = inv.installed
                    ? 'Installed'
                    : inv.partialBytes > 0
                      ? `Partial (${formatBytes(inv.partialBytes)})`
                      : 'Not installed'
                  const statusTone = inv.installed ? 'success' : inv.partialBytes > 0 ? 'stale' : 'neutral'
                  const fitBadge = kind === 'surya'
                    ? advice.models.surya.badge
                    : kind === 'ocr'
                      ? advice.models.ocr.badge
                      : kind === 'cuda'
                        ? advice.cuda.badge
                        : null
                  const checkboxId = `${idPrefix}-${kind}`
                  return (
                    <div
                      key={kind}
                      className="rounded-xl border border-line bg-surface p-3 hover:border-line-strong"
                    >
                      <div className="flex items-start gap-3">
                        <input
                          id={checkboxId}
                          type="checkbox"
                          className="mt-1 accent-accent"
                          checked={selected[kind]}
                          disabled={!!busy}
                          onChange={event => {
                            setTouched(prev => ({ ...prev, [kind]: true }))
                            setSelected(prev => ({ ...prev, [kind]: event.target.checked }))
                          }}
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <label htmlFor={checkboxId} className="block cursor-pointer space-y-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="text-secondary font-bold text-ink">{meta.title}</span>
                              <Pill tone="accent">{meta.role}</Pill>
                              <Pill>{formatBytes(inv.size)}</Pill>
                              <Pill tone={statusTone}>{statusLabel}</Pill>
                              {fitBadge && <Pill tone={fitBadge.tone}>{fitBadge.label}</Pill>}
                            </span>
                            <span className="block">{meta.description}</span>
                          </label>
                          {kind === 'cuda' && advice.cuda.note && <p>{advice.cuda.note}</p>}
                          {inv.expanded && (
                            <p>Requires {formatBytes(inv.size)} to download and {formatBytes(inv.expanded)} installed.</p>
                          )}
                          <details className="pt-1">
                            <summary className="cursor-pointer font-semibold text-ink hover:text-accent">
                              Source &amp; version details
                            </summary>
                            <dl className="mt-1 space-y-0.5 text-compact">
                              <div>
                                <dt className="inline font-semibold text-ink">Repository: </dt>
                                <dd className="inline font-mono text-ink">{componentSource(inv)}</dd>
                              </div>
                              <div>
                                <dt className="inline font-semibold text-ink">Revision: </dt>
                                <dd className="inline"><code>{inv.revision}</code></dd>
                              </div>
                              <div>
                                <dt className="inline font-semibold text-ink">Download size: </dt>
                                <dd className="inline">{formatBytes(inv.size)}</dd>
                              </div>
                              {inv.expanded && (
                                <div>
                                  <dt className="inline font-semibold text-ink">Installed size: </dt>
                                  <dd className="inline">{formatBytes(inv.expanded)}</dd>
                                </div>
                              )}
                            </dl>
                          </details>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>

              {showOcrPicker && (
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <label className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">Default OCR engine</span>
                    <select
                      aria-label="Default OCR engine"
                      className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
                      value={ocrChoice}
                      disabled={!!busy}
                      onChange={event => setOcrChoice(event.target.value as OcrModel)}
                    >
                      {OCR_MODELS.map(id => (
                        <option key={id} value={id}>{OCR_MODEL_LABELS[id]}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <div className="space-y-1 rounded-xl border border-line bg-surface p-3">
                <p className="font-semibold text-ink">
                  Total download size for missing selected items: {formatBytes(missingBytes)}
                </p>
                <p>
                  FREE downloads the selected components from Hugging Face or PyPI only when you confirm. It verifies each download locally with SHA-256. No PDF content is sent during setup.
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  disabled={!!busy || codexBusy}
                  aria-describedby={codexBusy ? codexBusyReasonId : undefined}
                  onClick={() => setStep('account')}
                >
                  Back
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    disabled={!!busy || codexBusy}
                    aria-describedby={codexBusy ? codexBusyReasonId : undefined}
                    onClick={() => void skipWizard()}
                  >
                    Skip for now
                  </Button>
                  <Button
                    type="button"
                    variant="positive"
                    disabled={!!busy || codexBusy}
                    aria-describedby={codexBusy ? codexBusyReasonId : undefined}
                    onClick={() => void startDownload()}
                  >
                    Download selected
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-secondary font-bold text-ink">Overall progress</span>
                  <span>{formatBytes(overallBytes)} of {formatBytes(overallTotal)}</span>
                </div>
                <progress
                  className="w-full accent-green"
                  aria-label="Overall download progress"
                  value={overallBytes}
                  max={overallTotal || 1}
                />
                {installingCuda && (
                  <p role="status" className="font-bold text-ink">
                    Verifying and installing CUDA. This can take several minutes.
                  </p>
                )}
              </div>

              <div className="space-y-2">
                {queue.map(item => {
                  const row = queueRowStatus(item)
                  return (
                    <div
                      key={item.kind}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface p-3"
                    >
                      <span className="font-semibold text-ink">{CARD_META[item.kind].title}</span>
                      <Pill tone={row.tone}>{row.label}</Pill>
                    </div>
                  )
                })}
              </div>

              {starting && (
                <p role="status" className="font-bold text-ink">Starting download…</p>
              )}
              {!starting && preparation?.state === 'failed' && (
                <p role="alert" className="text-danger">
                  Download failed. Check your connection and disk space, then retry remaining items or skip for now.
                </p>
              )}
              {!starting && preparation?.state === 'cancelled' && (
                <p role="status">Download cancelled. You can resume remaining items or skip for now.</p>
              )}
              {!starting && preparation?.state === 'ready' && (
                <p role="status" className="font-bold text-ink">
                  All selected components downloaded and verified.
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                {starting ? (
                  <Button type="button" variant="outline-danger" disabled>
                    Cancel
                  </Button>
                ) : downloading ? (
                  <Button
                    type="button"
                    variant="outline-danger"
                    disabled={!!busy}
                    onClick={() => void work('Cancelling…', () => call('cancelDownload', {}))}
                  >
                    Cancel
                  </Button>
                ) : preparation?.state === 'ready' ? (
                  <Button type="button" variant="positive" disabled={!!busy || codexBusy} onClick={() => void finishWizard()}>
                    Done
                  </Button>
                ) : (
                  <>
                    <Button type="button" disabled={!!busy || codexBusy} onClick={() => void skipWizard()}>
                      Skip for now
                    </Button>
                    <Button type="button" variant="positive" disabled={!!busy || codexBusy} onClick={() => void retryRemaining()}>
                      Retry remaining
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </Panel>
    </ModalDialog>
  )
}
