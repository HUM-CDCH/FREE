import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { durableValueSchema, type ValueCheck } from 'extraction/durable-contract'
import { isRecord } from 'extraction/schema'
import { modelFolder, type Preparation } from './preparation.ts'
import type { Packet } from './queue.ts'

type Kind = 'embedding' | 'support'
type Directories = Partial<Record<Kind, string>>
export type ReviewModels = (kinds: Kind[], signal: AbortSignal) => Promise<Directories>

export const verifiedReviewModels = (preparation: Preparation): ReviewModels => async (kinds, signal) => {
  const directories: Directories = {}
  for (const kind of kinds) {
    signal.throwIfAborted()
    try {
      if ((await preparation.verify(kind, signal)).valid) {
        directories[kind] = modelFolder(preparation.local.root, kind)
      }
    } catch { /* Missing, busy or invalid components abstain independently. */ }
  }
  return directories
}

// Only the optional second frame can run CPU classifiers. Keep its failure independent
// of the completed extraction and its immutable answers, even if a native library exits.
export async function readReviewChecks(
  snapshot: Packet['snapshot'], requested: unknown, resolve: ReviewModels | undefined,
  child: ChildProcessWithoutNullStreams, output: AsyncIterator<Buffer>, signal: AbortSignal, kill: () => void,
): Promise<Record<string, ValueCheck> | undefined> {
  if (!Array.isArray(requested)) return
  const kinds = (['embedding', 'support'] as const).filter(kind => requested.includes(kind))
  const timeout = setTimeout(kill, 120_000)
  try {
    const reviewModels = await resolve?.(kinds, signal) ?? {}
    if (signal.aborted || child.stdout.readableLength) return
    child.stdin.write(JSON.stringify({ reviewModels }) + '\n')
    const chunks: Buffer[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await output.next()
      if (done || (bytes += value.length) > 32 * 1024 * 1024) return
      chunks.push(value)
      const newline = value.indexOf(10)
      if (newline < 0) continue
      if (newline !== value.length - 1) return
      const { reviewChecks } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
      if (!isRecord(reviewChecks)) return
      const checked: Record<string, ValueCheck> = Object.create(null)
      for (const item of snapshot.values) {
        if (!Object.hasOwn(reviewChecks, item.id)) continue
        const parsed = durableValueSchema.safeParse({ ...item, check: reviewChecks[item.id] })
        if (parsed.success && parsed.data.check?.protocol === 2) checked[item.id] = parsed.data.check
      }
      return Object.keys(checked).length ? checked : undefined
    }
  } catch {
    return
  } finally { clearTimeout(timeout) }
}
