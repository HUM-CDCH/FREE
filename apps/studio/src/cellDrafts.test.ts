import { expect, it } from 'vitest'
import { createCellDrafts, draftScope } from './cellDrafts'

it('keeps a draft by Extraction, result snapshot and cell', () => {
  const drafts = createCellDrafts(), here = draftScope('extraction', 1)
  drafts.set(here, 'cell', 'Molar')
  expect(drafts.get(here, 'cell')).toBe('Molar')
  expect(drafts.has(draftScope('extraction', 2), 'cell')).toBe(false)
  expect(drafts.has(draftScope('other', 1), 'cell')).toBe(false)
  expect(drafts.has(here, 'other cell')).toBe(false)
})

it('lets a save drop only the text it submitted', () => {
  const drafts = createCellDrafts(), here = draftScope('extraction', 1)
  drafts.set(here, 'cell', 'Molar')
  const submitted = drafts.token(here, 'cell')
  drafts.set(here, 'cell', 'Upper molar')
  drafts.drop(here, 'cell', submitted)
  expect(drafts.get(here, 'cell')).toBe('Upper molar')
  drafts.drop(here, 'cell', drafts.set(here, 'cell', 'Incisor'))
  expect(drafts.has(here, 'cell')).toBe(false)
})

it('drops whatever is typed on Cancel or the choice of another cell', () => {
  const drafts = createCellDrafts(), here = draftScope('extraction', 1)
  drafts.set(here, 'cell', undefined)
  expect(drafts.has(here, 'cell')).toBe(true)
  drafts.drop(here, 'cell')
  expect(drafts.has(here, 'cell')).toBe(false)
})
