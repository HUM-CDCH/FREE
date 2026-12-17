import { z } from 'zod'
import rawCatalog from './codex-release-catalog.json' with { type: 'json' }

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const relPathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.endsWith('/') &&
      !/[:\\\x00-\x1f\x7f]/.test(p) &&
      p.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !/[ .]$/.test(seg)),
  )

export const codexCatalogFileSchema = z.strictObject({
  path: relPathSchema,
  size: z.int().nonnegative(),
  sha256: sha256Schema,
  executable: z.boolean(),
})

export const codexTargetManifestSchema = z.strictObject({
  layoutVersion: z.literal(1),
  entrypoint: relPathSchema,
  execServer: relPathSchema,
  pathDir: relPathSchema,
  resourcesDir: relPathSchema.optional(),
})

export const codexTargetReleaseSchema = z.strictObject({
  target: z.string().regex(/^[\w.-]+$/),
  archive: z.strictObject({
    name: z.string().regex(/^codex-app-server-package-[\w.-]+\.tar\.gz$/),
    size: z.int().positive(),
    sha256: sha256Schema,
    expandedSize: z.int().positive(),
  }),
  manifest: codexTargetManifestSchema,
  files: z.array(codexCatalogFileSchema).min(1),
})

export const codexReleaseCatalogSchema = z.strictObject({
  format: z.literal('free-codex-runtime-1'),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/),
  tag: z.string().regex(/^rust-v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/),
  variant: z.literal('codex-app-server'),
  licenses: z.strictObject({
    codex: z.literal('Apache-2.0'),
    ripgrep: z.literal('MIT OR Unlicense'),
    ripgrepVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  }),
  targets: z.strictObject({
    'win32:x64': codexTargetReleaseSchema,
    'win32:arm64': codexTargetReleaseSchema,
    'darwin:arm64': codexTargetReleaseSchema,
    'darwin:x64': codexTargetReleaseSchema,
    'linux:x64': codexTargetReleaseSchema,
    'linux:arm64': codexTargetReleaseSchema,
  }),
})

export type CodexPlatformKey = keyof z.infer<typeof codexReleaseCatalogSchema>['targets']
export type CodexReleaseCatalog = z.infer<typeof codexReleaseCatalogSchema>
export type CodexTargetEntry = z.infer<typeof codexTargetReleaseSchema>

export type CodexTargetRelease = CodexTargetEntry & {
  readonly format: CodexReleaseCatalog['format']
  readonly version: CodexReleaseCatalog['version']
  readonly tag: CodexReleaseCatalog['tag']
  readonly variant: CodexReleaseCatalog['variant']
  readonly licenses: CodexReleaseCatalog['licenses']
  readonly platformKey: CodexPlatformKey
}

export const CODEX_RELEASE_SOURCE_LABEL = 'OpenAI · GitHub Releases'

export const CODEX_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
])

export const CODEX_FREE_SPACE_MARGIN_BYTES = 128 * 1024 * 1024 // 128 MiB

export function parseCodexReleaseCatalog(input: unknown): CodexReleaseCatalog {
  const catalog = codexReleaseCatalogSchema.parse(input)
  for (const [platformKey, entry] of Object.entries(catalog.targets) as Array<[CodexPlatformKey, CodexTargetEntry]>) {
    const seen = new Set<string>()
    let sum = 0
    for (const file of entry.files) {
      const folded = file.path.toLowerCase()
      if (seen.has(folded)) throw Error(`Duplicate catalog file entry for ${platformKey}: ${file.path}`)
      seen.add(folded)
      sum += file.size
    }
    if (sum !== entry.archive.expandedSize) {
      throw Error(`Catalog expandedSize mismatch for ${platformKey}: expected ${entry.archive.expandedSize}, summed ${sum}`)
    }
    const filePaths = new Set(entry.files.map((f) => f.path))
    for (const required of ['codex-package.json', entry.manifest.entrypoint, entry.manifest.execServer]) {
      if (!filePaths.has(required)) {
        throw Error(`Catalog missing required file ${required} for ${platformKey}`)
      }
    }
    if (entry.target.includes('windows') && !entry.manifest.resourcesDir) {
      throw Error(`Windows target ${platformKey} missing resourcesDir in catalog`)
    }
  }
  return catalog
}

export const codexReleaseCatalog: CodexReleaseCatalog = parseCodexReleaseCatalog(rawCatalog)

export function isCodexPlatformKey(value: string): value is CodexPlatformKey {
  return Object.prototype.hasOwnProperty.call(codexReleaseCatalog.targets, value)
}

export function resolveCodexRelease(
  platform: string = process.platform,
  arch: string = process.arch,
  catalog: CodexReleaseCatalog = codexReleaseCatalog,
): CodexTargetRelease | null {
  const key = `${platform}:${arch}`
  if (!Object.prototype.hasOwnProperty.call(catalog.targets, key)) return null
  const platformKey = key as CodexPlatformKey
  const entry = catalog.targets[platformKey]
  return {
    ...entry,
    format: catalog.format,
    version: catalog.version,
    tag: catalog.tag,
    variant: catalog.variant,
    licenses: catalog.licenses,
    platformKey,
  }
}

export function codexInstallDirName(release: Pick<CodexTargetRelease, 'version' | 'archive'>): string {
  return `${release.version}-${release.archive.sha256.slice(0, 12)}`
}

export function codexOfferId(release: Pick<CodexTargetRelease, 'version' | 'target' | 'archive'>): string {
  return `codex-${release.version}-${release.target}-${release.archive.sha256.slice(0, 12)}`
}

export function codexArchiveUrl(release: Pick<CodexTargetRelease, 'tag' | 'archive'>): string {
  return `https://github.com/openai/codex/releases/download/${release.tag}/${release.archive.name}`
}

export function codexRequiredFreeBytes(
  release: Pick<CodexTargetRelease, 'archive'>,
  partialBytes = 0,
): number {
  const remainingDownload = Math.max(0, release.archive.size - Math.max(0, partialBytes))
  return remainingDownload + release.archive.expandedSize + CODEX_FREE_SPACE_MARGIN_BYTES
}

export function isAllowedCodexDownloadUrl(input: string | URL, isInitialHop: boolean): boolean {
  let url: URL
  if (typeof input === 'string') {
    if (!input || /[\s\\]/.test(input)) return false
    try {
      url = new URL(input)
    } catch {
      return false
    }
    const afterScheme = input.slice('https://'.length)
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? ''
    if (!input.startsWith('https://') || authority.includes(':') || authority.includes('@')) {
      return false
    }
  } else {
    url = input
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
    return false
  }
  const host = url.hostname.toLowerCase()
  if (isInitialHop) {
    return host === 'github.com' && url.pathname.startsWith('/openai/codex/releases/download/')
  }
  return host === 'release-assets.githubusercontent.com' || host === 'objects.githubusercontent.com'
}
