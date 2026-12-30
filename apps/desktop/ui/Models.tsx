import { useState } from 'react'
import { Button, Pill } from '../../studio/src/ui'
import { recommend } from '../src/hardware.ts'
import { COMPONENT_KINDS, OCR_MODEL_LABELS, OCR_MODELS, models, ocrModelKind, type OcrModel } from '../src/models.ts'
import type { ComponentInventory, ComponentKind, Status } from '../src/preparation.ts'
import { fallbackInventory, formatBytes } from './SetupWizard.tsx'
import { call } from './native.ts'
import { useSession, type DesktopSource, type pdfReadingSettings } from './session.ts'

const LABELS: Record<ComponentKind, string> = {
  layout: 'Layout · Heron-101',
  table: 'Tables · TableFormer',
  embedding: 'Review · Multilingual E5',
  support: 'Review · mDeBERTa',
  surya: 'OCR · Surya 2',
  ocr: 'OCR · Granite Docling v2 2B',
  tesseract: 'Word highlights on scans · Tesseract 5',
  cuda: 'CUDA',
}

const PURPOSE: Record<ComponentKind, string> = {
  layout: 'Docling uses Heron-101 to read text and page layout.',
  table: 'Reads cells in text-based tables automatically when installed. Reprocess existing PDFs to use it.',
  embedding: 'Optional. Flag unusual values for review on this computer using the CPU.',
  support: 'Optional. Check Catalog values against their source passages locally using the CPU.',
  surya: 'Surya 2 reads scans and missing text locally (recommended OCR engine).',
  ocr: 'Granite Docling v2 2B reads scans and missing text locally. OCR is optional.',
  tesseract: 'Locate words on scans in English, Danish, German and French. FREE can also use a verified system installation. If positioning fails, the original block stays highlighted.',
  cuda: 'Optional acceleration for layout and OCR on compatible NVIDIA GPUs. You can continue using the CPU.',
}

export function isComponentDownloading(item: ComponentInventory, preparation: Status | null | undefined): boolean {
  if (!preparation || preparation.state !== 'downloading') return false
  if (preparation.queue?.length) {
    return preparation.queue.some(q => q.kind === item.kind && q.state === 'downloading')
  }
  return preparation.kind === item.kind
}

export function componentStatus(
  item: ComponentInventory,
  preparation: Status | null | undefined,
): { label: string; tone: 'neutral' | 'accent' | 'success' | 'stale' } {
  if (isComponentDownloading(item, preparation)) return { label: 'Downloading', tone: 'accent' }
  if (item.installed) return { label: 'Installed', tone: 'success' }
  if (item.partialBytes > 0) return { label: `Partial (${formatBytes(item.partialBytes)})`, tone: 'stale' }
  return { label: 'Not installed', tone: 'neutral' }
}

export function downloadButtonLabel(item: ComponentInventory): string {
  return item.partialBytes > 0 ? `Resume ${LABELS[item.kind]}` : `Download ${LABELS[item.kind]}`
}

export function ocrEngineOptions(inventory: readonly ComponentInventory[]) {
  return OCR_MODELS.map(id => {
    const kind = ocrModelKind(id)
    const installed = inventory.some(item => item.kind === kind && item.installed)
    return {
      id,
      label: installed ? OCR_MODEL_LABELS[id] : `${OCR_MODEL_LABELS[id]} (not downloaded)`,
      installed,
    }
  })
}

export function PdfReadingControls({
  inventory, reading, onOcrChange, onModelChange,
}: {
  inventory: readonly ComponentInventory[]
  reading: ReturnType<typeof pdfReadingSettings>
  onOcrChange: (enabled: boolean) => void
  onModelChange: (model: OcrModel) => void
}) {
  const options = ocrEngineOptions(inventory)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex cursor-pointer items-center gap-1.5">
          <input type="checkbox" className="accent-accent" checked={reading.ocr}
            onChange={event => onOcrChange(event.target.checked)} />
          Local OCR
        </label>
        {(reading.ocr || options.some(option => option.installed)) && (
          <select
            aria-label="OCR model"
            className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
            value={reading.ocrModel}
            onChange={event => onModelChange(event.target.value as OcrModel)}
          >
            {options.map(opt => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
          </select>
        )}
      </div>
      {reading.missing.length > 0 && (
        <p role="status" className="max-w-sm text-compact text-ink-muted">
          Missing PDF models — {reading.missing.join(', ')}. Manage them in PDF models.
        </p>
      )}
    </div>
  )
}

export function shouldSuggestSuryaFallback(
  sources: readonly Pick<DesktopSource, 'info'>[],
  activeOcrModel: OcrModel,
): boolean {
  if (activeOcrModel !== 'granite_docling_v2_2b') return false
  return sources.some(source => {
    const ocr = source.info.ocr
    return ocr?.model === models.ocr.repo && (ocr.fallback === 'gpu_oom' || ocr.fallback === 'gpu_low_memory')
  })
}

type ModelsProps = {
  onOpenWizard?: () => void
  initialConfirm?: { kind: ComponentKind; revision: string }
  initialRemoving?: ComponentKind
  initialVerification?: Partial<Record<ComponentKind, 'valid' | 'invalid'>>
}

export default function Models({
  onOpenWizard,
  initialConfirm,
  initialRemoving,
  initialVerification,
}: ModelsProps = {}) {
  const { data, busy, work, connect, hardware, hardwareLoading, refreshHardware } = useSession()
  const { preparation, cuda, preferences } = data
  const inventory = data.modelInventory.length ? data.modelInventory : fallbackInventory(cuda)
  const advice = recommend(hardware, {
    cudaOffered: inventory.some(item => item.kind === 'cuda'),
    inventory,
    preferences,
  })
  const suggestSurya = shouldSuggestSuryaFallback(data.sources, preferences.ocrModel)

  const [preview, select] = useState<{ kind: ComponentKind; revision: string } | undefined>(initialConfirm)
  const [removing, setRemoving] = useState<ComponentKind | undefined>(initialRemoving)
  const [verified, setVerified] = useState<Partial<Record<ComponentKind, 'valid' | 'invalid'>>>(initialVerification ?? {})

  const active = preparation?.state === 'downloading' ? preparation : null
  const confirm = preview && inventory.some(item => item.kind === preview.kind && item.revision === preview.revision)
    ? preview
    : undefined
  const confirmItem = confirm ? inventory.find(item => item.kind === confirm.kind) : undefined
  const checkingCuda = active?.kind === 'cuda' && active.bytes === active.total
  const ocrOptions = ocrEngineOptions(inventory)

  return (
    <section className="space-y-3 text-compact text-ink-muted [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1">
          FREE reads PDFs on this device. Downloads come from Hugging Face, PyPI or GitHub only when you confirm. Your PDFs stay here.
        </p>
        {onOpenWizard && (
          <Button type="button" size="sm" disabled={!!active || !!busy} onClick={onOpenWizard}>
            Open setup wizard
          </Button>
        )}
      </div>

      <section className="space-y-1.5 rounded-xl border border-line bg-surface-muted p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-secondary font-bold text-ink">This computer</h3>
          <div className="flex flex-wrap items-center gap-2">
            <span>Checked locally only</span>
            {refreshHardware && (
              <Button
                type="button"
                size="sm"
                disabled={!!busy || !!hardwareLoading}
                onClick={() => void refreshHardware()}
              >
                Check again
              </Button>
            )}
          </div>
        </div>
        <p className="text-ink">
          {hardwareLoading
            ? 'Checking local GPU and memory…'
            : advice.summaryLine ?? 'Hardware details unavailable.'}
        </p>
        {advice.platformNotice && <p>{advice.platformNotice}</p>}
      </section>

      <div className="rounded-xl border border-line bg-surface p-3">
        <label className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-ink">Active OCR engine</span>
          <select
            aria-label="Active OCR engine"
            className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
            value={preferences.ocrModel}
            disabled={!!busy}
            onChange={event => {
              const ocrModel = event.target.value as OcrModel
              void work('Saving OCR engine…', async () => {
                await call('setPreferences', { ocrModel })
                return `Active OCR engine set to ${OCR_MODEL_LABELS[ocrModel]}.`
              })
            }}
          >
            {ocrOptions.map(opt => (
              <option key={opt.id} value={opt.id}>{opt.label}</option>
            ))}
          </select>
        </label>
        {suggestSurya && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
            <p className="min-w-0 flex-1">
              Recent OCR runs fell back to CPU due to limited GPU memory with Granite Docling v2 2B. Surya 2 uses less GPU memory.
            </p>
            <Button
              type="button"
              size="sm"
              disabled={!!busy}
              onClick={() => void work('Saving OCR engine…', async () => {
                await call('setPreferences', { ocrModel: 'surya' })
                return `Active OCR engine set to ${OCR_MODEL_LABELS.surya}.`
              })}
            >
              Switch to Surya 2
            </Button>
          </div>
        )}
      </div>

      {COMPONENT_KINDS.map(kind => {
        const item = inventory.find(entry => entry.kind === kind)
        if (!item) return null
        const status = componentStatus(item, preparation)
        const fitBadge = kind === 'surya'
          ? advice.models.surya.badge
          : kind === 'ocr'
            ? advice.models.ocr.badge
            : kind === 'cuda'
              ? advice.cuda.badge
              : null
        const isConfirming = confirm?.kind === kind
        const isRemoving = removing === kind
        const verifyState = verified[kind]
        const last = preparation?.kind === kind && !active ? preparation.state : null
        const itemQueueLast = !active && preparation?.queue?.find(q => q.kind === kind)?.state

        return (
          <section key={kind} className="space-y-2 rounded-xl border border-line bg-surface p-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-secondary font-bold text-ink">{LABELS[kind]}</h3>
              <Pill tone={status.tone}>{status.label}</Pill>
              <Pill>{formatBytes(item.size)}</Pill>
              {fitBadge && <Pill tone={fitBadge.tone}>{fitBadge.label}</Pill>}
              {!active && !isConfirming && !isRemoving && (
                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                  {!item.installed && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={!!busy}
                      onClick={() => {
                        setRemoving(undefined)
                        select({ kind, revision: item.revision })
                      }}
                    >
                      {downloadButtonLabel(item)}
                    </Button>
                  )}
                  {item.installed && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        disabled={!!busy}
                        onClick={() => void work(`Verifying ${LABELS[kind]}…`, async () => {
                          const res = await call<{ kind: ComponentKind; valid: boolean }>('verifyWeights', { kind })
                          setVerified(prev => ({ ...prev, [kind]: res.valid ? 'valid' : 'invalid' }))
                          return res.valid ? `${LABELS[kind]} verified.` : `${LABELS[kind]} failed verification.`
                        })}
                      >
                        Verify
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline-danger"
                        disabled={!!busy}
                        onClick={() => {
                          select(undefined)
                          setRemoving(kind)
                        }}
                      >
                        Remove
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>

            <p>{PURPOSE[kind]}</p>
            {kind === 'cuda' && advice.cuda.note && <p>{advice.cuda.note}</p>}
            <p className="font-mono text-ink">{kind === 'tesseract' && 'PyPI tesserocr 2.13.0 + GitHub '}{item.repo}</p>
            <p>Revision <code>{item.revision}</code></p>
            {item.expanded && (
              <p>Allow {formatBytes(item.size)} for the archive and {formatBytes(item.expanded)} for installed files.</p>
            )}
            {kind === 'cuda' && item.installed && !active && (
              <p>CUDA is installed. FREE checks it before each reading.</p>
            )}

            {verifyState === 'valid' && (
              <p role="status" className="font-semibold text-ink">Verification passed (SHA-256 matched).</p>
            )}
            {verifyState === 'invalid' && (
              <p role="alert" className="text-danger">Verification failed. Remove and download again.</p>
            )}

            {isRemoving && !active && (
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-2">
                <p className="mr-auto text-ink">Remove {LABELS[kind]} from this device?</p>
                <Button type="button" size="sm" onClick={() => setRemoving(undefined)}>Cancel</Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  disabled={!!busy}
                  onClick={() => void work(`Removing ${LABELS[kind]}…`, async () => {
                    await call('deleteWeights', { kind })
                    setRemoving(undefined)
                    setVerified(prev => {
                      const next = { ...prev }
                      delete next[kind]
                      return next
                    })
                    return `${LABELS[kind]} removed.`
                  })}
                >
                  Confirm removal
                </Button>
              </div>
            )}

            {isConfirming && confirmItem && !active && (
              <div className="space-y-2 border-t border-line pt-2">
                <p>Up to {confirmItem.size.toLocaleString('en-US')} bytes. FREE verifies and reuses local files.</p>
                {kind === 'cuda' && (
                  <p>Confirming also installs CUDA. FREE verifies the component and tests the GPU before activation.</p>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" autoFocus onClick={() => select(undefined)}>Cancel</Button>
                  <Button
                    type="button"
                    variant="positive"
                    disabled={!!busy}
                    onClick={() => void work('Starting download…', async () => {
                      const req = confirm
                      select(undefined)
                      await call('downloadWeights', req)
                    })}
                  >
                    Confirm download
                  </Button>
                </div>
              </div>
            )}

            {(last === 'failed' || itemQueueLast === 'failed') && (
              <p role="alert" className="text-danger">
                {kind === 'cuda'
                  ? 'CUDA setup failed. You can use the CPU. Check the connection, disk space and NVIDIA driver before retrying.'
                  : 'Download failed. Check the connection and disk space before retrying.'}
              </p>
            )}
            {(last === 'cancelled' || itemQueueLast === 'cancelled') && (
              <p role="status">{kind === 'cuda' ? 'CUDA setup cancelled.' : 'Download cancelled.'}</p>
            )}
            {(last === 'ready' || itemQueueLast === 'ready') && (
              <p role="status" className="font-bold text-ink">
                {kind === 'cuda' && !item.installed ? 'CUDA is missing. Download it again.' : 'Download complete and verified.'}
              </p>
            )}
          </section>
        )
      })}

      {active && (
        <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
          {checkingCuda && (
            <p role="status" className="font-bold text-ink">Verifying and installing CUDA. This can take several minutes.</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <progress
              className="min-w-0 flex-1 accent-green"
              aria-label={'Download ' + LABELS[active.kind]}
              value={active.bytes}
              max={active.total || 1}
            />
            <span>{formatBytes(active.bytes)} of {formatBytes(active.total)}</span>
            <Button
              type="button"
              variant="outline-danger"
              disabled={!!busy}
              onClick={() => void work('Cancelling…', () => call('cancelDownload', {}))}
            >
              Cancel download
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-muted p-3">
        <p className="min-w-0 flex-1">
          Optional Codex CLI runtime is managed separately in Configure models.
        </p>
        <Button type="button" size="sm" disabled={!!busy} onClick={connect}>
          Configure models
        </Button>
      </div>

      <p>To resume an interrupted download, choose the same component again.</p>
    </section>
  )
}
