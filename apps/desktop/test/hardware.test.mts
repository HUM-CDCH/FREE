import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  GIB,
  HARDWARE_THRESHOLDS,
  MIB,
  explainFallback,
  formatMemoryGiB,
  parseHardwareReport,
  recommend,
  type HardwareAdapter,
  type HardwareReport,
} from '../src/hardware.ts'

function makeAdapter(overrides: Partial<HardwareAdapter> = {}): HardwareAdapter {
  return {
    vendor: 'nvidia',
    kind: 'discrete',
    name: 'NVIDIA GeForce RTX 4070',
    dedicatedBytes: 12 * GIB,
    sharedBytes: 16 * GIB,
    budgetRemainingBytes: 11 * GIB,
    driver: { name: 'dxgi', version: '32.0.15.7012' },
    cuda: { driverApiVersion: 13000, computeMajor: 8, computeMinor: 9, driverState: 'available' },
    rocm: null,
    ...overrides,
  }
}

function makeReport(overrides: Partial<HardwareReport> = {}): HardwareReport {
  return {
    schema: 1,
    generation: 1,
    status: 'ok',
    platform: 'windows',
    arch: 'x86_64',
    memoryBytes: 32 * GIB,
    unified: false,
    virtualized: false,
    adapters: [makeAdapter()],
    issues: [],
    ...overrides,
  }
}

test('parseHardwareReport validates strict schema and rejects malformed/extra fields', () => {
  const valid = makeReport()
  assert.deepEqual(parseHardwareReport(valid), valid)

  assert.equal(parseHardwareReport(null), null)
  assert.equal(parseHardwareReport({}), null)
  assert.equal(parseHardwareReport({ ...valid, schema: 2 }), null)
  assert.equal(parseHardwareReport({ ...valid, extra: 'nope' }), null)
  assert.equal(parseHardwareReport({ ...valid, memoryBytes: -1 }), null)
  assert.equal(parseHardwareReport({ ...valid, issues: ['unknown_issue'] }), null)
  assert.equal(parseHardwareReport({ ...valid, adapters: Array(9).fill(makeAdapter()) }), null)
  assert.equal(
    parseHardwareReport({ ...valid, adapters: [{ ...makeAdapter(), uuid: 'GPU-123' }] }),
    null,
  )
  assert.equal(
    parseHardwareReport({ ...valid, adapters: [{ ...makeAdapter(), dedicatedBytes: -5 }] }),
    null,
  )
})

test('formatMemoryGiB formats binary GiB/MiB and handles null/zero/negative/non-finite', () => {
  assert.equal(formatMemoryGiB(null), null)
  assert.equal(formatMemoryGiB(undefined), null)
  assert.equal(formatMemoryGiB(0), null)
  assert.equal(formatMemoryGiB(-1024), null)
  assert.equal(formatMemoryGiB(Number.NaN), null)
  assert.equal(formatMemoryGiB(Number.POSITIVE_INFINITY), null)
  assert.equal(formatMemoryGiB(512 * MIB), '512 MiB')
  assert.equal(formatMemoryGiB(4 * GIB), '4 GiB')
  assert.equal(formatMemoryGiB(7.5 * GIB), '7.5 GiB')
  assert.equal(formatMemoryGiB(12 * GIB), '12 GiB')
  assert.equal(formatMemoryGiB(24 * GIB), '24 GiB')
})

test('explainFallback centralizes cpu_only, gpu_low_memory, gpu_oom, and unsupported_device', () => {
  assert.equal(explainFallback('cpu_only'), 'This step ran on the CPU.')
  assert.equal(explainFallback('gpu_low_memory'), 'Not enough free GPU memory was available. This step ran on the CPU.')
  assert.equal(explainFallback('gpu_oom'), 'The GPU ran out of memory. This step ran again on the CPU.')
  assert.equal(explainFallback('unsupported_device'), 'The GPU was unavailable. The CPU was used instead.')
  assert.equal(explainFallback('custom_code'), 'custom_code')
})

test('recommend returns neutral verdict when hardware is missing, unavailable, or timed out', () => {
  for (const input of [
    null,
    undefined,
    makeReport({ status: 'unavailable', adapters: [] }),
    makeReport({ status: 'timeout', adapters: [] }),
  ]) {
    const advice = recommend(input, { cudaOffered: true })
    assert.equal(advice.available, false)
    assert.equal(advice.accelerator, 'none')
    assert.equal(advice.summaryLine, null)
    assert.equal(advice.cuda.verdict, 'unavailable')
    assert.equal(advice.cuda.preselect, false)
    assert.equal(advice.models.surya.default, true)
    assert.equal(advice.models.surya.badge, null)
    assert.equal(advice.models.ocr.badge, null)
  }
})

test('recommend NVIDIA VRAM boundary matrix (threshold - 1, threshold, threshold + 1, null vs 0)', () => {
  const { cudaMinBytes, cudaRecommendBytes, graniteTightBytes, graniteFitsBytes } = HARDWARE_THRESHOLDS.nvidiaVram

  const runVram = (dedicatedBytes: number | null, cudaOffered = true, budgetRemainingBytes: number | null = 11 * GIB) =>
    recommend(
      makeReport({
        adapters: [makeAdapter({ dedicatedBytes, budgetRemainingBytes })],
      }),
      { cudaOffered },
    )

  // 0 bytes and cudaMinBytes - 1 -> not_advised
  for (const bytes of [0, cudaMinBytes - 1]) {
    const a = runVram(bytes)
    assert.equal(a.cuda.verdict, 'not_advised')
    assert.equal(a.cuda.preselect, false)
    assert.equal(a.models.ocr.badge?.label, 'Not recommended here')
  }

  // cudaMinBytes .. cudaRecommendBytes - 1 (4 GB class) -> CUDA optional, Granite CPU
  for (const bytes of [cudaMinBytes, cudaMinBytes + 1, cudaRecommendBytes - 1]) {
    const a = runVram(bytes)
    assert.equal(a.accelerator, 'cuda')
    assert.equal(a.cuda.verdict, 'optional')
    assert.equal(a.cuda.preselect, false)
    assert.equal(a.models.surya.default, true)
    assert.equal(a.models.ocr.badge?.label, 'Runs on CPU (slower)')
  }

  // cudaRecommendBytes .. graniteTightBytes - 1 (6 GB class) -> CUDA recommended & preselect, Granite CPU
  for (const bytes of [cudaRecommendBytes, cudaRecommendBytes + 1, graniteTightBytes - 1]) {
    const a = runVram(bytes)
    assert.equal(a.cuda.verdict, 'recommended')
    assert.equal(a.cuda.preselect, true)
    assert.equal(a.models.ocr.badge?.label, 'Runs on CPU (slower)')
  }

  // graniteTightBytes .. graniteFitsBytes - 1 (8–10 GB class) -> CUDA recommended, Granite tight
  for (const bytes of [graniteTightBytes, graniteTightBytes + 1, graniteFitsBytes - 1]) {
    const a = runVram(bytes)
    assert.equal(a.cuda.verdict, 'recommended')
    assert.equal(a.cuda.preselect, true)
    assert.equal(a.models.ocr.badge?.label, 'Tight on this GPU; dense pages may use CPU')
  }

  // >= graniteFitsBytes (12+ GB class) -> CUDA recommended, Granite fits, Surya still default
  for (const bytes of [graniteFitsBytes, graniteFitsBytes + 1]) {
    const a = runVram(bytes)
    assert.equal(a.cuda.verdict, 'recommended')
    assert.equal(a.cuda.preselect, true)
    assert.equal(a.models.surya.default, true)
    assert.equal(a.models.ocr.badge?.label, 'Fits this GPU')
  }

  // cudaOffered = false -> CPU-only verdict, never preselect CUDA or claim GPU fit
  const noOffer = runVram(12 * GIB, false)
  assert.equal(noOffer.accelerator, 'none')
  assert.equal(noOffer.cuda.verdict, 'unavailable')
  assert.equal(noOffer.cuda.preselect, false)
  assert.equal(noOffer.models.ocr.badge?.label, 'Runs on CPU (slower)')

  // Saturated GPU budget -> CUDA optional, not preselected
  const saturated = runVram(12 * GIB, true, 1 * GIB)
  assert.equal(saturated.cuda.verdict, 'optional')
  assert.equal(saturated.cuda.preselect, false)

  // Unknown dedicatedBytes (null) -> optional, not preselected
  const unknownVram = runVram(null, true)
  assert.equal(unknownVram.cuda.verdict, 'optional')
  assert.equal(unknownVram.cuda.preselect, false)
})

test('recommend handles NVIDIA compute capability, driver API, missing driver, nouveau, partial probe, and multi-GPU', () => {
  // Pre-Turing (6.1, 7.0, 7.4) -> not_advised
  for (const [major, minor] of [[6, 1], [7, 0], [7, 4]] as const) {
    const a = recommend(
      makeReport({
        adapters: [makeAdapter({ cuda: { driverApiVersion: 13000, computeMajor: major, computeMinor: minor, driverState: 'available' } })],
      }),
      { cudaOffered: true },
    )
    assert.equal(a.cuda.verdict, 'not_advised')
    assert.equal(a.cuda.preselect, false)
  }

  // Exact Turing boundary 7.5 + driver 13000 -> recommended
  const turing = recommend(
    makeReport({
      adapters: [makeAdapter({ cuda: { driverApiVersion: 13000, computeMajor: 7, computeMinor: 5, driverState: 'available' } })],
    }),
    { cudaOffered: true },
  )
  assert.equal(turing.cuda.verdict, 'recommended')
  assert.equal(turing.cuda.preselect, true)

  // Old driver (12999) -> optional with update advisory
  const oldDriver = recommend(
    makeReport({
      adapters: [makeAdapter({ cuda: { driverApiVersion: 12999, computeMajor: 8, computeMinor: 9, driverState: 'available' } })],
    }),
    { cudaOffered: true },
  )
  assert.equal(oldDriver.cuda.verdict, 'optional')
  assert.equal(oldDriver.cuda.preselect, false)
  assert.match(oldDriver.cuda.note ?? '', /CUDA 13\.0/)

  // Missing nvcuda / libcuda -> optional with driver missing note
  const missingDriver = recommend(
    makeReport({
      adapters: [makeAdapter({ cuda: { driverApiVersion: null, computeMajor: null, computeMinor: null, driverState: 'missing' } })],
    }),
    { cudaOffered: true },
  )
  assert.equal(missingDriver.cuda.verdict, 'optional')
  assert.equal(missingDriver.cuda.preselect, false)

  // Nouveau -> not_advised
  const nouveau = recommend(
    makeReport({
      platform: 'linux',
      adapters: [makeAdapter({ driver: { name: 'nouveau', version: null }, cuda: { driverApiVersion: null, computeMajor: null, computeMinor: null, driverState: 'missing' } })],
      issues: ['nvidia_nouveau_driver'],
    }),
    { cudaOffered: true },
  )
  assert.equal(nouveau.cuda.verdict, 'not_advised')
  assert.equal(nouveau.cuda.preselect, false)

  // Partial probe (NVIDIA timeout) preserves DXGI adapter and marks CUDA optional (not preselected)
  const partial = recommend(
    makeReport({
      status: 'partial',
      adapters: [makeAdapter({ cuda: { driverApiVersion: null, computeMajor: null, computeMinor: null, driverState: 'unknown' } })],
      issues: ['nvidia_probe_timeout'],
    }),
    { cudaOffered: true },
  )
  assert.equal(partial.available, true)
  assert.equal(partial.cuda.verdict, 'optional')
  assert.equal(partial.cuda.preselect, false)
  assert.equal(partial.models.ocr.badge?.label, 'Fits this GPU')

  // Multi-GPU: Intel iGPU + NVIDIA dGPU -> picks NVIDIA dGPU
  const hybrid = recommend(
    makeReport({
      adapters: [
        makeAdapter({ vendor: 'intel', kind: 'integrated', name: 'Intel UHD', dedicatedBytes: 128 * MIB, cuda: null }),
        makeAdapter({ vendor: 'nvidia', kind: 'discrete', name: 'NVIDIA RTX 4070', dedicatedBytes: 12 * GIB }),
      ],
    }),
    { cudaOffered: true },
  )
  assert.equal(hybrid.primaryAdapter?.name, 'NVIDIA RTX 4070')
  assert.equal(hybrid.cuda.preselect, true)

  // Multi-GPU Linux: one legacy nouveau GPU + one healthy proprietary nvidia GPU -> recommends CUDA for the healthy GPU
  const mixedLinux = recommend(
    makeReport({
      platform: 'linux',
      adapters: [
        makeAdapter({
          name: 'NVIDIA Legacy (nouveau)',
          dedicatedBytes: 2 * GIB,
          driver: { name: 'nouveau', version: null },
          cuda: { driverApiVersion: null, computeMajor: null, computeMinor: null, driverState: 'missing' },
        }),
        makeAdapter({
          name: 'NVIDIA RTX 4070',
          dedicatedBytes: 12 * GIB,
          driver: { name: 'nvidia', version: '570.12' },
          cuda: { driverApiVersion: 13000, computeMajor: 8, computeMinor: 9, driverState: 'available' },
        }),
      ],
      issues: ['nvidia_nouveau_driver'],
    }),
    { cudaOffered: true },
  )
  assert.equal(mixedLinux.primaryAdapter?.name, 'NVIDIA RTX 4070')
  assert.equal(mixedLinux.accelerator, 'cuda')
  assert.equal(mixedLinux.cuda.verdict, 'recommended')
  assert.equal(mixedLinux.cuda.preselect, true)
})

test('recommend handles AMD, Intel, Apple Silicon unified memory, and CPU-only profiles honestly', () => {
  // AMD Radeon 16 GiB
  const amd = recommend(
    makeReport({
      adapters: [makeAdapter({ vendor: 'amd', kind: 'discrete', name: 'AMD Radeon RX 7800 XT', dedicatedBytes: 16 * GIB, cuda: null })],
    }),
    { cudaOffered: true },
  )
  assert.equal(amd.accelerator, 'none')
  assert.equal(amd.cuda.verdict, 'not_advised')
  assert.equal(amd.cuda.preselect, false)
  assert.match(amd.platformNotice ?? '', /AMD GPU detected — FREE uses CPU processing on AMD GPUs in this release; Surya 2 is recommended/)

  // Intel Arc
  const intel = recommend(
    makeReport({
      adapters: [makeAdapter({ vendor: 'intel', kind: 'discrete', name: 'Intel Arc A770', dedicatedBytes: 16 * GIB, cuda: null })],
    }),
    { cudaOffered: true },
  )
  assert.equal(intel.accelerator, 'none')
  assert.equal(intel.cuda.preselect, false)
  assert.match(intel.platformNotice ?? '', /Intel GPU detected/)

  // Apple Silicon 8 / 16 / 24 GiB unified
  const makeMac = (ramGiB: number) =>
    recommend(
      makeReport({
        platform: 'macos',
        arch: 'aarch64',
        memoryBytes: ramGiB * GIB,
        unified: true,
        adapters: [
          makeAdapter({
            vendor: 'apple',
            kind: 'unified',
            name: 'Apple M3 Pro',
            dedicatedBytes: null,
            sharedBytes: null,
            budgetRemainingBytes: null,
            driver: { name: 'metal', version: null },
            cuda: null,
          }),
        ],
      }),
      { cudaOffered: false },
    )

  const mac8 = makeMac(8)
  assert.equal(mac8.accelerator, 'mps')
  assert.match(mac8.platformNotice ?? '', /Apple Silicon GPU acceleration is built in — no download needed/)
  assert.equal(mac8.models.ocr.badge?.label, 'Not recommended here')

  const mac16 = makeMac(16)
  assert.equal(mac16.models.ocr.badge?.label, 'Tight on this GPU; dense pages may use CPU')

  const mac24 = makeMac(24)
  assert.equal(mac24.models.ocr.badge?.label, 'Fits this GPU')
  assert.equal(mac24.models.surya.default, true)

  // Apple Silicon memoryBytes: null must not be conflated with 0 / < 8 GiB
  const macUnknownMem = recommend(
    makeReport({
      platform: 'macos',
      arch: 'aarch64',
      memoryBytes: null,
      unified: true,
      adapters: [
        makeAdapter({
          vendor: 'apple',
          kind: 'unified',
          name: 'Apple M3 Pro',
          dedicatedBytes: null,
          sharedBytes: null,
          budgetRemainingBytes: null,
          driver: { name: 'metal', version: null },
          cuda: null,
        }),
      ],
      issues: ['memory_unavailable'],
    }),
    { cudaOffered: false },
  )
  assert.equal(macUnknownMem.accelerator, 'mps')
  assert.equal(macUnknownMem.models.surya.badge?.label, 'Recommended')
  assert.equal(macUnknownMem.models.ocr.badge, null)
  assert.equal(makeMac(0).models.ocr.badge?.label, 'Not recommended here')

  // CPU-only RAM tiers
  const lowRam = recommend(makeReport({ adapters: [], memoryBytes: 8 * GIB - 1 }), { cudaOffered: false })
  assert.equal(lowRam.models.ocr.badge?.label, 'Not recommended here')
  const midRam = recommend(makeReport({ adapters: [], memoryBytes: 8 * GIB }), { cudaOffered: false })
  assert.equal(midRam.models.ocr.badge?.label, 'Runs on CPU (slower)')
  assert.equal(midRam.models.ocr.badge?.tone, 'stale')
  const highRam = recommend(makeReport({ adapters: [], memoryBytes: 16 * GIB }), { cudaOffered: false })
  assert.equal(highRam.models.ocr.badge?.label, 'Runs on CPU (slower)')
  assert.equal(highRam.models.ocr.badge?.tone, 'neutral')
})
