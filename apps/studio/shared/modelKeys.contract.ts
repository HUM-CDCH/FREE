import { z } from 'zod'
import {
  modelKeySchema,
  providerKindSchema,
  uuidSchema,
  type ModelConnection,
  type ProviderKind,
} from './modelConnection.contract.js'

/** The provider and API base a key was saved or sent for. A key is used only while its connection still has both. */
export type ModelKeyAddress = Readonly<{ provider: ProviderKind; baseUrl: string | null }>

/** Whether a key held at `address` may be used for `connection`: never for another provider or another API base. */
export function sameModelKeyAddress(
  address: ModelKeyAddress,
  connection: Pick<ModelConnection, 'provider' | 'baseUrl'>,
): boolean {
  return address.provider === connection.provider && address.baseUrl === connection.baseUrl
}

/** Monotonic cross-tab per-connection credential revision (`<tsMs>:<seq>:<nonce>`). */
export const modelKeyRevisionSchema = z.string().regex(/^\d{1,16}:\d{1,16}:[A-Za-z0-9._-]{1,64}$/)

/** Total order over credential revisions (`tsMs`, then same-ms `seq`, then tie-breaker nonce). */
export function compareModelKeyRevisions(a: string, b: string): number {
  if (a === b) return 0
  const [aTsStr, aSeqStr] = a.split(':')
  const [bTsStr, bSeqStr] = b.split(':')
  const aTs = Number(aTsStr)
  const bTs = Number(bTsStr)
  if (Number.isFinite(aTs) && Number.isFinite(bTs) && aTs !== bTs) {
    return aTs < bTs ? -1 : 1
  }
  const aSeq = Number(aSeqStr)
  const bSeq = Number(bSeqStr)
  if (Number.isFinite(aSeq) && Number.isFinite(bSeq) && aSeq !== bSeq) {
    return aSeq < bSeq ? -1 : 1
  }
  return a < b ? -1 : 1
}

export const modelKeyEntrySchema = z
  .object({ provider: providerKindSchema, baseUrl: z.string().min(1).nullable(), key: modelKeySchema })
  .strict()

/**
 * `PUT /api/model-keys`: this browser's keys for `account`, each under its connection ID; `null` removes one.
 * Optional per-connection `revisions` fence out-of-order cross-tab removals from erasing newer replacements.
 */
export const modelKeysRequestSchema = z
  .object({
    account: uuidSchema,
    keys: z.record(uuidSchema, modelKeyEntrySchema.nullable()),
    revisions: z.record(uuidSchema, modelKeyRevisionSchema).optional(),
  })
  .strict()
