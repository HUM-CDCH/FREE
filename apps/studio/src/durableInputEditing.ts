import { getDefaultDurableApi, type DurableApi } from './durableApi'

export type InputEditingApi = Pick<DurableApi, 'readHead' | 'control'>

/** Acknowledgement precedes the local edit. This also cancels an earlier
 * pending Resume when the researcher returns to an input editor. The receipt's
 * version fences the edit session's Save; the draft starts from the read it
 * acknowledged, whose inputs editing keeps. */
export async function beginDurableInputEdit(id: string, api?: InputEditingApi) {
  const client = api ?? getDefaultDurableApi()
  const state = await client.readHead(id)
  const receipt = await client.control(id, {
    id: crypto.randomUUID(),
    expectedVersion: state.controlVersion,
    action: 'editing',
  })
  return { controlVersion: receipt.controlVersion, read: state }
}
