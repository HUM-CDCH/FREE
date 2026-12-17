import { z } from 'zod'
import type { ComponentInventory } from './preparation.ts'
import type { WorkspacePreferences } from './workspace.ts'

/** Clean seam for Phase 1 ('cuda' | 'mps' | 'none') ready for a future Phase 2 Linux ROCm backend. */
export type AcceleratorId = 'cuda' | 'mps' | 'none'

export const GIB = 1024 ** 3
export const MIB = 1024 ** 2

/**
 * Centralized, versioned provisional memory & capability thresholds for local PDF model
 * recommendations. Calibrate against real hardware with `apps/desktop/test/measure_vram.py`.
 */
export const HARDWARE_THRESHOLDS = {
  version: 1,
  minCudaDriverApi: 13000,
  minCudaComputeMajor: 7,
  minCudaComputeMinor: 5,
  nvidiaVram: {
    cudaMinBytes: Math.round(3.5 * GIB),
    cudaRecommendBytes: Math.round(5.5 * GIB),
    graniteTightBytes: Math.round(7.5 * GIB),
    graniteFitsBytes: Math.round(11.5 * GIB),
    budgetSaturatedBytes: Math.round(2.5 * GIB),
  },
  appleUnified: {
    suryaMinBytes: 8 * GIB,
    graniteTightBytes: 16 * GIB,
    graniteFitsBytes: 24 * GIB,
  },
  systemRam: {
    lowBytes: 8 * GIB,
    comfortableBytes: 16 * GIB,
  },
} as const

export const HardwareIssueSchema = z.enum([
  'probe_timeout',
  'probe_failed',
  'probe_output_invalid',
  'base_probe_failed',
  'nvidia_probe_timeout',
  'nvidia_probe_failed',
  'nvidia_driver_missing',
  'nvidia_nouveau_driver',
  'wsl_dxg_detected',
  'adapter_limit_reached',
  'memory_unavailable',
])
export type HardwareIssue = z.infer<typeof HardwareIssueSchema>

export const DriverInfoSchema = z.strictObject({
  name: z.string().max(128),
  version: z.string().max(128).nullable(),
})

export const CudaInfoSchema = z.strictObject({
  driverApiVersion: z.int().nonnegative().nullable(),
  computeMajor: z.int().nonnegative().nullable(),
  computeMinor: z.int().nonnegative().nullable(),
  driverState: z.enum(['available', 'missing', 'unknown']),
})

export const RocmInfoSchema = z.strictObject({
  kfdAccessible: z.enum(['available', 'denied', 'missing', 'unknown']),
})

export const AdapterSchema = z.strictObject({
  vendor: z.enum(['nvidia', 'amd', 'intel', 'apple', 'microsoft', 'qualcomm', 'virtual', 'other']),
  kind: z.enum(['discrete', 'integrated', 'unified', 'software', 'virtual', 'unknown']),
  name: z.string().max(128),
  dedicatedBytes: z.int().nonnegative().nullable(),
  sharedBytes: z.int().nonnegative().nullable(),
  budgetRemainingBytes: z.int().nonnegative().nullable(),
  driver: DriverInfoSchema.nullable(),
  cuda: CudaInfoSchema.nullable(),
  rocm: RocmInfoSchema.nullable(),
})
export type HardwareAdapter = z.infer<typeof AdapterSchema>

export const HardwareReportSchema = z.strictObject({
  schema: z.literal(1),
  generation: z.int().nonnegative(),
  status: z.enum(['ok', 'partial', 'unavailable', 'timeout']),
  platform: z.enum(['windows', 'linux', 'macos']),
  arch: z.enum(['x86_64', 'aarch64', 'other']),
  memoryBytes: z.int().nonnegative().nullable(),
  unified: z.boolean(),
  virtualized: z.boolean().nullable(),
  adapters: z.array(AdapterSchema).max(8),
  issues: z.array(HardwareIssueSchema),
})
export type HardwareReport = z.infer<typeof HardwareReportSchema>

export function parseHardwareReport(raw: unknown): HardwareReport | null {
  const parsed = HardwareReportSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** Format binary RAM/VRAM sizes in GiB/MiB (distinct from decimal MB/GB download sizes). */
export function formatMemoryGiB(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null
  if (bytes < GIB) {
    const mib = Math.max(1, Math.round(bytes / MIB))
    return `${mib} MiB`
  }
  const gib = bytes / GIB
  const rounded = Math.round(gib * 10) / 10
  const formatted = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toLocaleString('en-US', { maximumFractionDigits: 1 })
  return `${formatted} GiB`
}

export const FALLBACK_REASONS: Record<string, string> = {
  cpu_only: 'This step ran on the CPU.',
  unsupported_device: 'The GPU was unavailable. The CPU was used instead.',
  gpu_oom: 'The GPU ran out of memory. This step ran again on the CPU.',
  gpu_low_memory: 'Not enough free GPU memory was available. This step ran on the CPU.',
}

export function explainFallback(code: string): string {
  return Object.hasOwn(FALLBACK_REASONS, code) ? FALLBACK_REASONS[code] : code
}

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'stale' | 'danger'
export type ModelFitBadge = { label: string; tone: BadgeTone; detail?: string }
export type CudaVerdict = 'recommended' | 'optional' | 'not_advised' | 'unavailable'

export type RecommendContext = {
  cudaOffered: boolean
  inventory?: readonly ComponentInventory[]
  preferences?: Pick<WorkspacePreferences, 'ocrModel' | 'ocrModelChosen'>
}

export type HardwareAdvice = {
  available: boolean
  accelerator: AcceleratorId
  summaryLine: string | null
  platformNotice: string | null
  cuda: {
    verdict: CudaVerdict
    preselect: boolean
    badge: ModelFitBadge | null
    note: string | null
  }
  models: {
    surya: {
      default: true
      badge: ModelFitBadge | null
    }
    ocr: {
      badge: ModelFitBadge | null
    }
  }
  primaryAdapter: HardwareAdapter | null
}

const NEUTRAL_ADVICE: HardwareAdvice = {
  available: false,
  accelerator: 'none',
  summaryLine: null,
  platformNotice: null,
  cuda: { verdict: 'unavailable', preselect: false, badge: null, note: null },
  models: {
    surya: { default: true, badge: null },
    ocr: { badge: null },
  },
  primaryAdapter: null,
}

function isComputeCapSupported(major: number, minor: number): boolean {
  return (
    major > HARDWARE_THRESHOLDS.minCudaComputeMajor ||
    (major === HARDWARE_THRESHOLDS.minCudaComputeMajor && minor >= HARDWARE_THRESHOLDS.minCudaComputeMinor)
  )
}

function pickBestNvidia(adapters: readonly HardwareAdapter[]): HardwareAdapter | null {
  const nvidia = adapters.filter(a => a.vendor === 'nvidia' && a.kind !== 'software')
  if (!nvidia.length) return null
  return [...nvidia].sort((a, b) => {
    const aScore = scoreNvidiaAdapter(a)
    const bScore = scoreNvidiaAdapter(b)
    if (aScore !== bScore) return bScore - aScore
    return (b.dedicatedBytes ?? 0) - (a.dedicatedBytes ?? 0)
  })[0]
}

function scoreNvidiaAdapter(a: HardwareAdapter): number {
  const cuda = a.cuda
  const isNouveau = a.driver?.name === 'nouveau'
  if (isNouveau) return 0
  const ccKnown = cuda?.computeMajor !== null && cuda?.computeMajor !== undefined && cuda?.computeMinor !== null && cuda?.computeMinor !== undefined
  const ccOk = ccKnown && isComputeCapSupported(cuda!.computeMajor!, cuda!.computeMinor!)
  const ccBad = ccKnown && !ccOk
  if (ccBad) return 1
  if (cuda?.driverState === 'available' && ccOk) return 4
  if (cuda?.driverState === 'available') return 3
  if (cuda?.driverState === 'unknown') return 2
  return 1
}

function pickPrimaryNonNvidia(adapters: readonly HardwareAdapter[]): HardwareAdapter | null {
  const usable = adapters.filter(a => a.kind !== 'software')
  if (!usable.length) return null
  const kindRank = (kind: HardwareAdapter['kind']) =>
    kind === 'unified' ? 4 : kind === 'discrete' ? 3 : kind === 'integrated' ? 2 : kind === 'virtual' ? 1 : 0
  const vendorRank = (vendor: HardwareAdapter['vendor']) =>
    vendor === 'apple' ? 4 : vendor === 'amd' ? 3 : vendor === 'intel' ? 2 : vendor === 'qualcomm' ? 1 : 0
  return [...usable].sort((a, b) => {
    const kDiff = kindRank(b.kind) - kindRank(a.kind)
    if (kDiff !== 0) return kDiff
    const mDiff = (b.dedicatedBytes ?? 0) - (a.dedicatedBytes ?? 0)
    if (mDiff !== 0) return mDiff
    return vendorRank(b.vendor) - vendorRank(a.vendor)
  })[0]
}

function cpuRamBadges(memoryBytes: number | null): { surya: ModelFitBadge; ocr: ModelFitBadge } {
  if (memoryBytes !== null && memoryBytes < HARDWARE_THRESHOLDS.systemRam.lowBytes) {
    return {
      surya: { label: 'Recommended', tone: 'accent', detail: 'Slower on CPU with limited system RAM.' },
      ocr: { label: 'Not recommended here', tone: 'danger' },
    }
  }
  if (memoryBytes !== null && memoryBytes < HARDWARE_THRESHOLDS.systemRam.comfortableBytes) {
    return {
      surya: { label: 'Recommended', tone: 'success' },
      ocr: { label: 'Runs on CPU (slower)', tone: 'stale' },
    }
  }
  return {
    surya: { label: 'Recommended', tone: 'success' },
    ocr: { label: 'Runs on CPU (slower)', tone: 'neutral' },
  }
}

function formatSummaryLine(report: HardwareReport, primary: HardwareAdapter | null): string {
  const parts: string[] = []
  if (primary) {
    if (primary.kind === 'unified') {
      const mem = formatMemoryGiB(report.memoryBytes)
      parts.push(mem ? `${primary.name} · ${mem} unified memory` : primary.name)
      return parts.join(' · ')
    }
    const vram = formatMemoryGiB(primary.dedicatedBytes)
    parts.push(vram ? `${primary.name} (${vram})` : primary.name)
  } else {
    parts.push('CPU only')
  }
  const ram = formatMemoryGiB(report.memoryBytes)
  if (ram) parts.push(`${ram} RAM`)
  return parts.join(' · ')
}

export function recommend(
  hardware: HardwareReport | null | undefined,
  context: RecommendContext,
): HardwareAdvice {
  if (!hardware || hardware.status === 'unavailable' || hardware.status === 'timeout') {
    return NEUTRAL_ADVICE
  }

  const { cudaOffered } = context
  const ramBadges = cpuRamBadges(hardware.memoryBytes)

  // 1. Apple Silicon unified memory (Metal/MPS built in)
  const appleAdapter = hardware.adapters.find(a => a.vendor === 'apple' && a.kind === 'unified')
  if (hardware.unified && appleAdapter) {
    const mem = hardware.memoryBytes
    let suryaBadge: ModelFitBadge = { label: 'Recommended', tone: 'success' }
    let graniteBadge: ModelFitBadge | null = null
    if (mem === null) {
      suryaBadge = { label: 'Recommended', tone: 'success' }
      graniteBadge = null
    } else if (mem >= HARDWARE_THRESHOLDS.appleUnified.graniteFitsBytes) {
      graniteBadge = { label: 'Fits this GPU', tone: 'success' }
    } else if (mem >= HARDWARE_THRESHOLDS.appleUnified.graniteTightBytes) {
      graniteBadge = { label: 'Tight on this GPU; dense pages may use CPU', tone: 'stale' }
    } else if (mem >= HARDWARE_THRESHOLDS.appleUnified.suryaMinBytes) {
      suryaBadge = { label: 'Recommended (tight)', tone: 'accent' }
      graniteBadge = { label: 'Not recommended here', tone: 'danger' }
    } else {
      suryaBadge = { label: 'Recommended', tone: 'accent' }
      graniteBadge = { label: 'Not recommended here', tone: 'danger' }
    }
    return {
      available: true,
      accelerator: 'mps',
      summaryLine: formatSummaryLine(hardware, appleAdapter),
      platformNotice: 'Apple Silicon GPU acceleration is built in — no download needed.',
      cuda: { verdict: 'unavailable', preselect: false, badge: null, note: null },
      models: {
        surya: { default: true, badge: suryaBadge },
        ocr: { badge: graniteBadge },
      },
      primaryAdapter: appleAdapter,
    }
  }

  // 2. NVIDIA GPU present
  const nvidia = pickBestNvidia(hardware.adapters)
  if (nvidia) {
    const summaryLine = formatSummaryLine(hardware, nvidia)
    if (!cudaOffered) {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: null,
        cuda: { verdict: 'unavailable', preselect: false, badge: null, note: null },
        models: { surya: { default: true, badge: ramBadges.surya }, ocr: { badge: ramBadges.ocr } },
        primaryAdapter: nvidia,
      }
    }
    const cuda = nvidia.cuda
    const isNouveau =
      nvidia.driver?.name === 'nouveau' ||
      (!nvidia.driver && hardware.issues.includes('nvidia_nouveau_driver'))
    const vram = nvidia.dedicatedBytes
    const ccMajor = cuda?.computeMajor ?? null
    const ccMinor = cuda?.computeMinor ?? null
    const ccKnown = ccMajor !== null && ccMinor !== null
    const ccSupported = ccKnown && isComputeCapSupported(ccMajor, ccMinor)
    const ccUnsupported = ccKnown && !ccSupported
    const driverApi = cuda?.driverApiVersion ?? null
    const apiKnown = driverApi !== null
    const apiSupported = apiKnown && driverApi >= HARDWARE_THRESHOLDS.minCudaDriverApi
    const apiOld = apiKnown && !apiSupported
    const driverState = cuda?.driverState ?? 'unknown'
    const budgetSaturated =
      nvidia.budgetRemainingBytes !== null &&
      nvidia.budgetRemainingBytes < HARDWARE_THRESHOLDS.nvidiaVram.budgetSaturatedBytes

    if (isNouveau) {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: 'Open-source nouveau driver detected — NVIDIA proprietary driver is required for CUDA.',
        cuda: {
          verdict: 'not_advised',
          preselect: false,
          badge: cudaOffered ? { label: 'Not recommended here', tone: 'stale' } : null,
          note: cudaOffered ? 'Install the proprietary NVIDIA driver before enabling CUDA.' : null,
        },
        models: { surya: { default: true, badge: ramBadges.surya }, ocr: { badge: ramBadges.ocr } },
        primaryAdapter: nvidia,
      }
    }

    if (ccUnsupported) {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: 'not_advised',
          preselect: false,
          badge: cudaOffered ? { label: 'Not recommended here', tone: 'danger' } : null,
          note: cudaOffered
            ? 'This NVIDIA GPU is older than Turing (compute capability 7.5 required for CUDA 13.0).'
            : null,
        },
        models: { surya: { default: true, badge: ramBadges.surya }, ocr: { badge: ramBadges.ocr } },
        primaryAdapter: nvidia,
      }
    }

    if (vram !== null && vram < HARDWARE_THRESHOLDS.nvidiaVram.cudaMinBytes) {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: 'not_advised',
          preselect: false,
          badge: cudaOffered ? { label: 'Not recommended here', tone: 'stale' } : null,
          note: cudaOffered ? 'Dedicated GPU memory is below 3.5 GiB; CPU processing is more reliable.' : null,
        },
        models: {
          surya: { default: true, badge: ramBadges.surya },
          ocr: { badge: { label: 'Not recommended here', tone: 'danger' } },
        },
        primaryAdapter: nvidia,
      }
    }

    if (driverState === 'missing') {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: 'optional',
          preselect: false,
          badge: cudaOffered ? { label: 'Driver check needed', tone: 'stale' } : null,
          note: cudaOffered ? 'NVIDIA GPU detected, but no compatible NVIDIA CUDA driver was found.' : null,
        },
        models: { surya: { default: true, badge: ramBadges.surya }, ocr: { badge: ramBadges.ocr } },
        primaryAdapter: nvidia,
      }
    }

    if (apiOld) {
      return {
        available: true,
        accelerator: 'none',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: 'optional',
          preselect: false,
          badge: cudaOffered ? { label: 'Driver update recommended', tone: 'stale' } : null,
          note: cudaOffered ? 'Update your NVIDIA driver to a CUDA 13.0-compatible release to use GPU acceleration.' : null,
        },
        models: { surya: { default: true, badge: ramBadges.surya }, ocr: { badge: ramBadges.ocr } },
        primaryAdapter: nvidia,
      }
    }

    // Driver or compute capability partially unknown (e.g., partial probe / NVIDIA helper timeout).
    if (driverState !== 'available' || !ccKnown || !apiKnown || vram === null) {
      const graniteBadge: ModelFitBadge =
        vram !== null && vram >= HARDWARE_THRESHOLDS.nvidiaVram.graniteFitsBytes
          ? { label: 'Fits this GPU', tone: 'success' }
          : vram !== null && vram >= HARDWARE_THRESHOLDS.nvidiaVram.graniteTightBytes
            ? { label: 'Tight on this GPU; dense pages may use CPU', tone: 'stale' }
            : ramBadges.ocr
      return {
        available: true,
        accelerator: 'cuda',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: cudaOffered ? 'optional' : 'unavailable',
          preselect: false,
          badge: cudaOffered ? { label: 'Optional', tone: 'neutral' } : null,
          note: cudaOffered
            ? 'Could not confirm full CUDA driver capability; FREE will test the GPU during setup.'
            : null,
        },
        models: {
          surya: { default: true, badge: { label: 'Recommended', tone: 'success' } },
          ocr: { badge: graniteBadge },
        },
        primaryAdapter: nvidia,
      }
    }

    // Fully verified compatible NVIDIA GPU with >= 3.5 GiB dedicated VRAM.
    if (vram < HARDWARE_THRESHOLDS.nvidiaVram.cudaRecommendBytes) {
      return {
        available: true,
        accelerator: 'cuda',
        summaryLine,
        platformNotice: null,
        cuda: {
          verdict: cudaOffered ? 'optional' : 'unavailable',
          preselect: false,
          badge: cudaOffered ? { label: 'Optional', tone: 'neutral' } : null,
          note: cudaOffered ? '4 GB-class GPU: Surya 2 can use CUDA, though dense pages may fall back to CPU.' : null,
        },
        models: {
          surya: { default: true, badge: { label: 'Recommended', tone: 'success' } },
          ocr: { badge: { label: 'Runs on CPU (slower)', tone: 'stale', detail: 'Too large for 4 GB-class VRAM; uses CPU.' } },
        },
        primaryAdapter: nvidia,
      }
    }

    // >= 5.5 GiB dedicated VRAM, compatible driver & compute capability.
    const graniteBadge: ModelFitBadge =
      vram >= HARDWARE_THRESHOLDS.nvidiaVram.graniteFitsBytes
        ? { label: 'Fits this GPU', tone: 'success' }
        : vram >= HARDWARE_THRESHOLDS.nvidiaVram.graniteTightBytes
          ? { label: 'Tight on this GPU; dense pages may use CPU', tone: 'stale' }
          : { label: 'Runs on CPU (slower)', tone: 'stale', detail: '6 GB-class VRAM fits Surya 2; Granite falls back to CPU.' }

    const canRecommendCuda = cudaOffered && !budgetSaturated
    return {
      available: true,
      accelerator: 'cuda',
      summaryLine,
      platformNotice: null,
      cuda: {
        verdict: !cudaOffered ? 'unavailable' : canRecommendCuda ? 'recommended' : 'optional',
        preselect: canRecommendCuda,
        badge: !cudaOffered
          ? null
          : canRecommendCuda
            ? { label: 'Recommended', tone: 'success' }
            : { label: 'Optional', tone: 'stale' },
        note: !cudaOffered
          ? null
          : budgetSaturated
            ? 'Other applications are currently using most of this GPU’s memory.'
            : null,
      },
      models: {
        surya: { default: true, badge: { label: 'Recommended', tone: 'success' } },
        ocr: { badge: graniteBadge },
      },
      primaryAdapter: nvidia,
    }
  }

  // 3. AMD, Intel, Virtual, or CPU-only
  const primary = pickPrimaryNonNvidia(hardware.adapters)
  const summaryLine = formatSummaryLine(hardware, primary)

  let platformNotice: string | null = null
  if (primary?.vendor === 'amd') {
    platformNotice = 'AMD GPU detected — FREE uses CPU processing on AMD GPUs in this release; Surya 2 is recommended.'
  } else if (primary?.vendor === 'intel') {
    platformNotice = 'Intel GPU detected — FREE uses CPU processing on Intel GPUs in this release; Surya 2 is recommended.'
  } else if (hardware.virtualized || primary?.kind === 'virtual') {
    platformNotice = 'Virtual GPU detected — FREE uses CPU processing here; Surya 2 is recommended.'
  }

  return {
    available: true,
    accelerator: 'none',
    summaryLine,
    platformNotice,
    cuda: {
      verdict: cudaOffered ? 'not_advised' : 'unavailable',
      preselect: false,
      badge: cudaOffered ? { label: 'Not recommended here', tone: 'neutral' } : null,
      note: cudaOffered ? 'CUDA acceleration requires a compatible NVIDIA GPU.' : null,
    },
    models: {
      surya: { default: true, badge: ramBadges.surya },
      ocr: { badge: ramBadges.ocr },
    },
    primaryAdapter: primary,
  }
}
