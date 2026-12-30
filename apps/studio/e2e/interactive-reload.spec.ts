import { expect, test, type Page } from '@playwright/test'
import { e2eStudioPath, loginResearcher } from './auth.js'
import { EDIT_INTENT, prepareInteractiveDocument, RENAME_TITLE, type InteractiveDocument } from './interactiveStack.js'
import { openRailView } from './rail.js'
import { schemaRevisionResponseSchema } from '../shared/schemaRevision.contract.js'

// One DBOS-backed Studio, one scripted model per test: the specs share the worker's database and run one at a time.
test.describe.configure({ mode: 'serial' })

const extractionDatabaseReady = () =>
  Boolean(process.env.EXTRACTION_TEST_DATABASE_URL) && process.env.DATABASE_URL === process.env.EXTRACTION_TEST_DATABASE_URL

const TEMPLATE = '{"_description":"One catalogue entry.","heading":"string","year_of_record":"integer"}'
const STILL_WORKING = (instruction: string) => `Still working on an earlier request: “${instruction}”`

let stack: InteractiveDocument | undefined

test.beforeEach(() => {
  test.skip(!extractionDatabaseReady(), 'DATABASE_URL must equal the disposable EXTRACTION_TEST_DATABASE_URL')
})

test.afterEach(async () => {
  stack?.model.release()
  await stack?.close()
  stack = undefined
})

/** Regenerates the open schema with one instruction, through the schema actions menu's Regenerate dialog. */
async function regenerate(page: Page, instruction: string) {
  await page.getByRole('button', { name: 'Template actions' }).click()
  await page.getByRole('menuitem', { name: 'Regenerate from the document…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Regenerate from the document' })
  const input = dialog.getByPlaceholder(/Add a generation instruction/)
  await input.fill(instruction)
  await input.press('Enter')
  await dialog.getByRole('button', { name: /Regenerate template/ }).click()
}

/** Asks the edit chat for one change. */
async function requestEdit(page: Page, instruction: string) {
  const input = page.getByPlaceholder(/^(Describe a change to the results or the template…|Describe a change to the template…|Something else\? Say what to do instead…|Or describe a change to the template…)$/)
  await input.fill(instruction)
  await input.press('Enter')
}

/** Edits the record description, which the workspace saves as a new revision after its debounce. */
async function describeRecord(page: Page, text: string) {
  await page.getByRole('button', { name: 'Edit description' }).click()
  const description = page.getByLabel('What one record is')
  await description.fill(text)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
}

const revisionCount = () => stack!.schemaRevisions().then((revisions) => revisions.length)

async function savedFields(page: Page) {
  const revision = (await stack!.schemaRevisions()).at(-1)!
  const response = await page.request.get(e2eStudioPath(
    `/api/schema-revisions/${revision.schemaRevisionId}?projectContextId=${stack!.projectContextId}&extractionSchemaId=${stack!.extractionSchemaId}`,
  ))
  expect(response.ok()).toBe(true)
  return schemaRevisionResponseSchema.parse(await response.json()).revision.schemaNodes
}

test('suggested note provenance survives saving, editing and reloading @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  const suggestion = 'The title suggested by the model.'
  const edited = 'Copy the complete printed title.'
  stack.model.reply({ text: JSON.stringify({
    template: { _description: 'One interactive record.', title: 'string' },
    fieldDescriptions: [{ path: ['title'], description: suggestion }],
  }) })
  await regenerate(page, 'Suggest the title')
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(2)

  const savedField = async () => (await savedFields(page))[0]
  expect(await savedField()).toMatchObject({ description: suggestion, descriptionSource: 'suggested' })

  await page.reload()
  await openRailView(page, 'Template')
  const title = page.getByRole('listitem', { name: 'title', exact: true })
  await expect(title.getByText(suggestion, { exact: true })).toBeVisible()
  await title.hover()
  await title.getByRole('button', { name: 'Add note to title', exact: true }).click()
  await page.getByRole('textbox', { name: 'Field notes' }).fill(edited)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(3)
  const field = await savedField()
  expect(field.description).toBe(edited)
  expect(field).not.toHaveProperty('descriptionSource')
})

test('regeneration keeps both notes until a rewrite is accepted, and reload preserves the choices @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  const field = (name: string) => page.getByRole('listitem', { name, exact: true })
  const title = 'Copy the short title.'
  const year = 'Use the year of publication.'
  const proposed = 'Copy the whole title and subtitle.'
  for (const [name, note, count] of [['title', title, 2], ['year', year, 3]] as const) {
    await field(name).hover()
    await field(name).getByRole('button', { name: `Add note to ${name}`, exact: true }).click()
    await page.getByRole('textbox', { name: 'Field notes' }).fill(note)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(revisionCount, { timeout: 20_000 }).toBe(count)
  }

  stack.model.reply({ text: JSON.stringify({
    template: { _description: 'One interactive record.', title: 'string', year: 'integer', place: 'string' },
    fieldDescriptions: [
      { path: ['title'], description: proposed },
      { path: ['year'], description: 'Use the year of the reprint.' },
    ],
  }) })
  await regenerate(page, 'Add a place and suggest updated notes.')
  const proposals = page.getByRole('region', { name: 'Suggested field notes' })
  await expect(proposals).toBeVisible({ timeout: 20_000 })
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(4)
  const originals = await savedFields(page)
  expect(originals.find(node => node.name === 'title')?.description).toBe(title)
  expect(originals.find(node => node.name === 'year')?.description).toBe(year)
  await proposals.getByRole('group', { name: 'year' }).getByRole('button', { name: 'Keep my note' }).click()
  expect(await revisionCount()).toBe(4)
  await proposals.getByRole('group', { name: 'title' }).getByRole('button', { name: 'Accept suggestion' }).click()
  await expect(proposals).toHaveCount(0)
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(5)
  const saved = await savedFields(page)
  const accepted = saved.find(node => node.name === 'title')
  expect(accepted?.description).toBe(proposed)
  expect(accepted).not.toHaveProperty('descriptionSource')
  expect(saved.find(node => node.name === 'year')?.description).toBe(year)

  await page.reload()
  await openRailView(page, 'Template')
  await expect(field('title').getByText(proposed, { exact: true })).toBeVisible()
  await expect(field('year').getByText(year, { exact: true })).toBeVisible()
  await expect(proposals).toHaveCount(0)
})

test('a scalar note edited through template chat is reviewed, saved and retained after reload @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  const title = page.getByRole('listitem', { name: 'title', exact: true })
  const oldNote = 'Copy the short title.'
  const newNote = 'Copy the complete heading exactly as written.'

  await title.hover()
  await title.getByRole('button', { name: 'Add note to title', exact: true }).click()
  const noteInput = page.getByRole('textbox', { name: 'Field notes' })
  await noteInput.fill(oldNote)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(title.getByText(oldNote, { exact: true })).toBeVisible()
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(2)
  stack.model.reply(EDIT_INTENT)
  stack.model.reply({ text: JSON.stringify({
    template: { _description: 'One interactive record.', title: 'string', year: 'integer' },
    fieldDescriptions: [{ path: ['title'], description: newNote }],
  }) })

  await requestEdit(page, 'Change the title note to: ' + newNote)
  const apply = page.getByRole('button', { name: 'Apply changes' })
  await expect(apply).toBeEnabled({ timeout: 20_000 })
  // The proposal is answered in the chat; its step opens the per-change review in the Template view (ADR 0026).
  await page.getByRole('button', { name: /^Review in the Template view/ }).click()
  await expect(title.getByLabel('Previous note')).toHaveText(oldNote)
  await expect(title.getByLabel('Proposed note')).toHaveText(newNote)
  expect(await revisionCount()).toBe(2)
  await apply.click()
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(3)

  const revisions = await stack.schemaRevisions()
  const saved = revisions.at(-1)!
  const response = await page.request.get(e2eStudioPath(
    `/api/schema-revisions/${saved.schemaRevisionId}?projectContextId=${stack.projectContextId}&extractionSchemaId=${stack.extractionSchemaId}`,
  ))
  expect(response.ok()).toBe(true)
  expect(schemaRevisionResponseSchema.parse(await response.json()).revision).toMatchObject({
    schemaRevisionId: saved.schemaRevisionId, revisionNumber: 3,
    recordDescription: 'One interactive record.', recordScope: 'document',
    schemaNodes: [{ id: 'title', name: 'title', type: 'string', description: newNote }, { id: 'year', name: 'year', type: 'integer' }],
  })

  await page.reload()
  await openRailView(page, 'Template')
  await expect(title.getByText(newNote, { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(title.getByText(oldNote, { exact: true })).toHaveCount(0)
  await expect(apply).toHaveCount(0)
  expect(await stack.schemaRevisions()).toEqual(revisions)
  expect(stack.model.calls()).toHaveLength(2)
})

test('a reload mid-suggestSchema finds the running generation and saves it onto its base @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  expect(await revisionCount()).toBe(1)
  stack.model.reply({ text: TEMPLATE, hold: true })

  await regenerate(page, 'Catalog entries')
  await stack.model.waitForCall(1, 30_000)
  await page.reload()

  // The reloaded page lands on the chat, whose conversation names the running request.
  await expect(page.getByText(STILL_WORKING('Catalog entries'))).toBeVisible({ timeout: 20_000 })
  stack.model.release()

  await expect(page.getByText(STILL_WORKING('Catalog entries'))).toHaveCount(0, { timeout: 20_000 })
  await openRailView(page, 'Template')
  await expect(page.getByText('heading', { exact: true }).first()).toBeVisible({ timeout: 20_000 })
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(2)
  expect(stack.model.calls()).toHaveLength(1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a reloaded page drops a finished generation when newer work exists @deterministic', async ({ browser, page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  stack.model.reply({ text: TEMPLATE, hold: true })
  await regenerate(page, 'Catalog entries')
  await stack.model.waitForCall(1, 30_000)
  await page.reload()
  await expect(page.getByText(STILL_WORKING('Catalog entries'))).toBeVisible({ timeout: 20_000 })

  // Newer work from another tab of the same account: a second revision lands while the generation runs.
  const otherContext = await browser.newContext()
  const other = await otherContext.newPage()
  await loginResearcher(other, stack.objectId)
  await stack.open(other)
  await openRailView(other, 'Template')
  await describeRecord(other, 'One edited record.')
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(2)
  await otherContext.close()

  stack.model.release()

  await expect(page.getByText(STILL_WORKING('Catalog entries'))).toHaveCount(0, { timeout: 20_000 })
  await openRailView(page, 'Template')
  // The generation's base moved: it is dropped, the page adopts the newer revision and shows no error.
  await expect(page.getByText('One edited record.', { exact: true })).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(3_000)
  expect(await revisionCount()).toBe(2)
  await expect(page.getByText('heading', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a surviving tab keeps saving and refuses a generation whose input changed @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  stack.model.reply({ text: TEMPLATE, hold: true })
  await regenerate(page, 'Catalog entries')
  await stack.model.waitForCall(1, 30_000)

  await describeRecord(page, 'One edited record.')
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(2)

  stack.model.release()

  await expect(page.getByRole('alert')).toContainText('The template changed during generation.')
  await expect(page.getByText('One edited record.', { exact: true })).toBeVisible()
  expect(await revisionCount()).toBe(2)
  await expect(page.getByText('heading', { exact: true })).toHaveCount(0)
  await describeRecord(page, 'Another edited record.')
  await expect.poll(revisionCount, { timeout: 20_000 }).toBe(3)
  await expect(page.getByText('The Current Template Revision changed elsewhere.')).toHaveCount(0)
  await expect(page.getByText('Another edited record.', { exact: true })).toBeVisible()
})

test('a reload mid-proposeSchemaEdit reopens the review bar; Discard persists across another reload @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  stack = await prepareInteractiveDocument(page, { hasKey: false })
  await stack.open()
  await openRailView(page, 'Template')
  stack.model.reply(EDIT_INTENT, { ...RENAME_TITLE, hold: true })

  await requestEdit(page, 'Rename title to heading')
  await stack.model.waitForCall(2, 30_000)
  await page.reload()

  await expect(page.getByText(STILL_WORKING('Rename title to heading'))).toBeVisible({ timeout: 20_000 })
  stack.model.release()

  await expect(page.getByRole('button', { name: 'Apply changes' })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: /^Review in the Template view/ }).click()
  await expect(page.getByText('heading', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByRole('button', { name: 'Apply changes' })).toHaveCount(0)

  await page.reload()
  await stack.open()
  await page.waitForTimeout(3_000)
  await expect(page.getByRole('button', { name: 'Apply changes' })).toHaveCount(0)
  await expect(page.getByText(STILL_WORKING('Rename title to heading'))).toHaveCount(0)
  expect(stack.model.calls()).toHaveLength(2)
})
