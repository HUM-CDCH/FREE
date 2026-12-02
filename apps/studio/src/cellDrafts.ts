/** What is typed for a cell before its save succeeds, by Extraction and result snapshot (`draftScope`) and by cell: held
 *  above Results, which a save, a reload, a refused save and History all mount anew. Nothing clears it but the save
 *  that submitted the text, Cancel in the cell's shown editor, and the choice of another cell. */
export type CellDrafts = ReturnType<typeof createCellDrafts>
export const draftScope = (extractionId: string, snapshotVersion: number) => `${extractionId}:${snapshotVersion}`

export function createCellDrafts() {
  const typed = new Map<string, { value: unknown; token: number }>()
  let tokens = 0
  const at = (scope: string, key: string) => `${scope}\n${key}`
  return {
    has: (scope: string, key: string) => typed.has(at(scope, key)),
    get: (scope: string, key: string) => typed.get(at(scope, key))?.value,
    /** Returns this text's token: the save that submits it drops it by that, so text typed since stays. */
    set(scope: string, key: string, value: unknown) { typed.set(at(scope, key), { value, token: ++tokens }); return tokens },
    drop(scope: string, key: string, token?: number) { if (token === undefined || typed.get(at(scope, key))?.token === token) typed.delete(at(scope, key)) },
  }
}
