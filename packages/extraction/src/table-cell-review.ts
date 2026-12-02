import { isRecord, type SchemaNode } from './schema.js'
import type { DurableValue, ResultPath } from './durable-contract.js'

/** Original populated scalar cells, using the immutable producing value's paths. */
export function tableCellReview(value: Pick<DurableValue, 'node' | 'modelValue' | 'path' | 'processing' | 'disagreement'>) {
  const paths: ResultPath[] = []
  let otherParts = 0
  const visit = (node: SchemaNode, model: unknown, path: ResultPath, cell = false) => {
    if (model === null || model === undefined || model === '') return
    if (node.type === 'object' && isRecord(model)) {
      for (const child of node.children) {
        const modelField = Object.hasOwn(model, child.name) ? model[child.name] : undefined
        visit(child, modelField, [...path, child.name])
      }
      return
    }
    if (node.type === 'array' && Array.isArray(model)) {
      const columns = node.children
      if (!columns) {
        if (model.some(item => item !== null && item !== undefined && item !== '')) otherParts++
        return
      }
      model.forEach((row, index) => {
        if (!isRecord(row)) return
        for (const column of columns) {
          const modelCell = Object.hasOwn(row, column.name) ? row[column.name] : undefined
          visit(column, modelCell, [...path, index, column.name], true)
        }
      })
      return
    }
    if (cell && node.type !== 'object' && node.type !== 'array'
      && (typeof model === 'string' || typeof model === 'boolean' || typeof model === 'number')) paths.push(path)
    else otherParts++
  }
  if (value.processing === 'saved') visit(value.node, value.modelValue, value.path)
  return { paths, wholeValue: paths.length > 0 && otherParts === 0 && !value.disagreement }
}

/** A researcher's own value for one original cell, named by the cell's result path. */
export type CellEdit = { readonly path: readonly (string | number)[]; readonly value: string | number | boolean }

/** The schema node of the part at `relative`, a path inside `node`'s own value: a row index stays on its table. */
export const cellNode = (node: SchemaNode, relative: readonly (string | number)[]): SchemaNode | undefined =>
  relative.reduce<SchemaNode | undefined>((at, step) => typeof step === 'number' ? at : at?.children?.find(child => child.name === step), node)

const edited = new WeakMap<readonly CellEdit[], WeakMap<object, unknown>>()
/** `model` with each edited cell's value in place of the one read there; `root` is the value's own result path. */
export function withCellEdits(model: unknown, root: readonly (string | number)[], edits: readonly CellEdit[] | undefined): unknown {
  if (!edits?.length || model === null || typeof model !== 'object') return model
  // Review reads a value once per cell: one copy per saved list of edits and value they are read over (the model's,
  // or the readings chosen at a Value Disagreement).
  let copies = edited.get(edits)
  if (!copies) edited.set(edits, copies = new WeakMap())
  if (copies.has(model)) return copies.get(model)
  const copy = structuredClone(model)
  for (const edit of edits) {
    const steps = edit.path.slice(root.length)
    let at: unknown = copy
    for (const step of steps.slice(0, -1)) at = at !== null && typeof at === 'object' ? (at as Record<string | number, unknown>)[step] : undefined
    if (at !== null && typeof at === 'object') (at as Record<string | number, unknown>)[steps.at(-1)!] = edit.value
  }
  copies.set(model, copy)
  return copy
}
