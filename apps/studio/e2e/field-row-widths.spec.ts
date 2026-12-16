import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { DEVELOPMENT_ENTRA_TENANT_ID } from '../server/entraIdentityProvider.js'
import { loginResearcher } from './auth.js'
import { openRailView } from './rail.js'

// §6 field rows at the rail's minimum (264px) and default (368px at the test viewport) widths, measured in a real browser: every row's name,
// pills and three 28px actions sit inside the schema list, nothing scrolls sideways, Tab reaches the actions, a pointer on
// a pill reaches the pill, and at rest the hidden actions take no hits. Also the panel's other narrow-rail surfaces: the
// record description's rows, the history preview banner and the Undo toast.

const SIX = (values: string) => values.split(' ')
const schemaNodes = [
  { id: 'title', name: 'title', type: 'string', description: 'The report title as printed on its cover page.' },
  { id: 'context', name: 'archaeological_context', type: 'string', allowedValues: SIX('grave settlement hoard ritual production unknown') },
  { id: 'sex', name: 'sex', type: 'string', allowedValues: SIX('f m unknown child adult elder') },
  { id: 'findings', name: 'findings', type: 'array', children: [
    { id: 'kind', name: 'kind', type: 'string', allowedValues: SIX('pottery bone metal glass stone wood') },
    { id: 'deposit', name: 'deposit', type: 'object', children: [
      { id: 'layer', name: 'layer', type: 'string', description: 'The layer named in the report.', allowedValues: SIX('topsoil fill floor cut natural unknown') },
    ] },
  ] },
] as const
/** Every field, root to depth 2; all groups start open. */
const rows = ['title', 'archaeological_context', 'sex', 'findings', 'kind', 'deposit', 'layer']

const pdfPath = fileURLToPath(new URL('./fixtures/Beretning_Elmbrooke_8_13.pdf', import.meta.url))
const parsedDocumentPath = fileURLToPath(new URL('../src/assets/parsed_document.v2.json', import.meta.url))

/** The disposable-stack gate the deterministic stack specs share. */
const withoutDatabase =
  !process.env.EXTRACTION_TEST_DATABASE_URL ||
  process.env.DATABASE_URL !== process.env.EXTRACTION_TEST_DATABASE_URL

const id = {
  account: randomUUID(), object: randomUUID(), project: randomUUID(), document: randomUUID(),
  representation: randomUUID(), schema: randomUUID(),
}

// Seeded once per worker process, as the ids above are: Playwright runs this file's beforeAll again in the same worker
// for another test group (the touch-screen tests' own fixtures, a repeat).
let seeded: Promise<void> | null = null
test.beforeAll(async () => {
  if (withoutDatabase) return
  seeded ??= seed()
  await seeded
})

async function seed() {
  const { db } = await import('../../../packages/db/src/prisma/db.js')
  await db.orm.public.ResearcherAccount.create({
    id: id.account, tenantId: DEVELOPMENT_ENTRA_TENANT_ID, objectId: id.object, displayName: 'Field Row Researcher',
  })
  await db.orm.public.ProjectContext.create({ id: id.project, researcherAccountId: id.account, name: 'Field row widths E2E' })
  await db.orm.public.SourceDocument.create({
    id: id.document, projectContextId: id.project, contentSha256: 'c'.repeat(64), mediaType: 'application/pdf',
    originalName: 'synthetic-scan.pdf',
  })
  await db.orm.public.SourceRepresentationRevision.create({
    id: id.representation, sourceDocumentId: id.document, revisionNumber: 1, artifactReference: 'field-row-widths-e2e',
    artifactSha256: 'd'.repeat(64), contractVersion: 'parsed_document.v2', preprocessId: 'field-row-widths-e2e',
    parserName: 'fixture', parserVersion: '1',
  })
  await db.orm.public.ExtractionSchema.create({ id: id.schema, projectContextId: id.project, name: 'Excavation report' })
  // Revision 1 is history to preview; revision 2, the highest, is the Current Schema Revision the rows show.
  await db.orm.public.SchemaRevision.create({
    id: randomUUID(), extractionSchemaId: id.schema, revisionNumber: 1, origin: 'RESEARCHER_EDIT', recordScope: 'document',
    schemaTree: { recordDescription: 'One excavation report.', schemaNodes: [schemaNodes[0]] },
  })
  await db.orm.public.SchemaRevision.create({
    id: randomUUID(), extractionSchemaId: id.schema, revisionNumber: 2, origin: 'RESEARCHER_EDIT', recordScope: 'document',
    schemaTree: {
      recordDescription: 'One excavation report and what it found, as the report itself describes the site and its finds.',
      schemaNodes,
    },
  })
}

async function openSchema(page: Page) {
  const [pdf, parsedDocument] = await Promise.all([readFile(pdfPath), readFile(parsedDocumentPath, 'utf8')])
  const representation = `**/api/project-contexts/${id.project}/source-representations/${id.representation}`
  await page.route(`${representation}/pdf**`, (route) => route.fulfill({ body: pdf, contentType: 'application/pdf' }))
  await page.route(`${representation}/markdown**`, (route) => route.fulfill({ body: '# Field rows', contentType: 'text/markdown' }))
  await page.route(`${representation}/source**`, (route) => route.fulfill({ body: parsedDocument, contentType: 'application/json' }))
  await loginResearcher(page, id.object)
  await page.goto(`/projects/${id.project}/documents/${id.document}`)
  await openRailView(page, 'Template')
  await expect(page.getByRole('listitem', { name: 'layer' })).toBeVisible({ timeout: 20_000 })
}

const rail = (page: Page) => page.getByRole('complementary', { name: 'Chat, template and results' })

async function resizeRail(page: Page, width: number) {
  // The rail's handle, not the project navigation's (that one is a separator).
  const handle = await page.locator('[title="Drag to resize"]:not([role="separator"])').boundingBox()
  const current = (await rail(page).boundingBox())!.width
  const x = handle!.x + handle!.width / 2, y = handle!.y + handle!.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  // The rail grows leftwards; the 264–560px clamp stops it at the minimum.
  await page.mouse.move(x + (current - width), y, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(width)
}

type Box = { x: number; y: number; width: number; height: number }
function expectInside(inner: Box | null, outer: Box, what: string) {
  expect(inner, what).not.toBeNull()
  expect(inner!.x, `${what}: left edge`).toBeGreaterThanOrEqual(outer.x - 0.5)
  expect(inner!.x + inner!.width, `${what}: right edge`).toBeLessThanOrEqual(outer.x + outer.width + 0.5)
  expect(inner!.y, `${what}: top edge`).toBeGreaterThanOrEqual(outer.y - 0.5)
  expect(inner!.y + inner!.height, `${what}: bottom edge`).toBeLessThanOrEqual(outer.y + outer.height + 0.5)
}
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

const actionsOf = (row: Locator, name: string) => [
  row.getByRole('button', { name: `Edit ${name}`, exact: true }),
  row.getByRole('button', { name: `Add note to ${name}`, exact: true }),
  row.getByRole('button', { name: `Delete ${name}`, exact: true }),
]
const opacity = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).opacity)

async function checkRows(page: Page, width: number) {
  const list = page.getByRole('list', { name: 'Template fields' })
  const listBox = (await list.boundingBox())!
  // Sideways only: the list scrolls vertically in the panel, and at 264px its wrapped rows run below the viewport.
  const railBox = (await rail(page).boundingBox())!
  expect(listBox.x, `${width}px: the template list in the rail: left edge`).toBeGreaterThanOrEqual(railBox.x - 0.5)
  expect(listBox.x + listBox.width, `${width}px: the template list in the rail: right edge`).toBeLessThanOrEqual(railBox.x + railBox.width + 0.5)
  // Neither the list nor the panel's scroll container scrolls sideways.
  const overflow = await list.evaluate((element) => ({
    list: [element.scrollWidth, element.clientWidth],
    scroller: [element.parentElement!.scrollWidth, element.parentElement!.clientWidth],
  }))
  expect(overflow.list[0], `${width}px: list scrollWidth <= clientWidth`).toBeLessThanOrEqual(overflow.list[1]!)
  expect(overflow.scroller[0], `${width}px: panel scrollWidth <= clientWidth`).toBeLessThanOrEqual(overflow.scroller[1]!)

  for (const name of rows) {
    const row = page.getByRole('listitem', { name, exact: true })
    await row.scrollIntoViewIfNeeded()
    await row.hover()
    // Measured again after the scroll, which moves the list.
    const listBox = (await list.boundingBox())!
    const what = `${width}px, ${name}`
    const nameBox = await row.getByText(name, { exact: true }).boundingBox()
    expectInside(nameBox, listBox, `${what}: name`)
    for (const pill of await row.locator('[data-row-pill]').all()) {
      const pillTitle = await pill.getAttribute('title')
      expectInside(await pill.boundingBox(), listBox, `${what}: pill ${pillTitle}`)
      // Never squeezed under its own width by the actions' zone.
      const cut = await pill.evaluate((element) => [element, ...element.querySelectorAll('*')]
        .some((part) => part.scrollWidth > part.clientWidth + 0.5))
      expect(cut, `${what}: pill ${pillTitle} shown in full`).toBe(false)
    }
    const actions = actionsOf(row, name)
    await expect.poll(() => opacity(actions[0]!.locator('..')), `${what}: actions shown on hover`).toBe('1')
    for (const action of actions) {
      const box = (await action.boundingBox())!
      expectInside(box, listBox, `${what}: ${await action.getAttribute('aria-label')}`)
      // Worded (decision 11): 28px tall, at least 28px wide.
      expect(box.height, `${what}: 28px action target`).toBe(28)
      expect(box.width, `${what}: action at least 28px wide`).toBeGreaterThanOrEqual(28)
    }
  }
  // A name is never truncated by its own metadata: its pills wrap under it instead.
  const longName = page.getByRole('listitem', { name: 'archaeological_context' }).getByText('archaeological_context', { exact: true })
  const truncated = await longName.evaluate((element) => element.scrollWidth > element.clientWidth)
  expect(truncated, `${width}px: archaeological_context shown in full`).toBe(false)
  if (width < 344) {
    // A row line under 240px puts its actions on their own line below the pills: hovered, a nested row's name and a long
    // name stay fully in view, none of the actions over them, and the disclosure is clear (decision 11 follow-up).
    for (const name of ['kind', 'archaeological_context', 'deposit']) {
      const row = page.getByRole('listitem', { name, exact: true })
      await row.scrollIntoViewIfNeeded()
      await row.hover()
      const actions = actionsOf(row, name)
      await expect.poll(() => opacity(actions[0]!.locator('..')), `${width}px, ${name}: actions shown on hover`).toBe('1')
      const nameBox = (await row.getByText(name, { exact: true }).boundingBox())!
      expectInside(nameBox, (await row.boundingBox())!, `${width}px, ${name}: the hovered name in its row`)
      const nameText = await row.getByText(name, { exact: true }).evaluate((element) => element.scrollWidth <= element.clientWidth)
      expect(nameText, `${width}px, ${name}: the hovered name in full`).toBe(true)
      const pills = await Promise.all((await row.locator('[data-row-pill]').all()).map((pill) => pill.boundingBox()))
      const controls = [nameBox, ...pills.filter((box): box is Box => box !== null)]
      const disclosure = row.getByRole('button', { name: /^(Collapse|Expand) / })
      if (await disclosure.count()) controls.push((await disclosure.boundingBox())!)
      for (const action of actions) {
        const box = (await action.boundingBox())!
        for (const control of controls)
          expect(overlaps(box, control), `${width}px, ${name}: ${await action.getAttribute('aria-label')} clear of the name, pills and disclosure`).toBe(false)
        expect(box.y, `${width}px, ${name}: actions below the pills`).toBeGreaterThanOrEqual(Math.max(...controls.map((control) => control.y + control.height)) - 0.5)
      }
    }
    // From the keyboard: Tab from a focused nested row's last pill reaches its in-flow Edit, and the actions show while
    // focus is within the row.
    await page.mouse.move(0, 0)
    const kind = page.getByRole('listitem', { name: 'kind', exact: true })
    const kindActions = actionsOf(kind, 'kind')
    await kind.focus()
    await page.keyboard.press('Tab')
    await expect(kind.getByRole('button', { name: 'Move kind' })).toBeFocused()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await expect(kind.getByTitle(/^Allowed values/), `${width}px, kind: its last pill focused`).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(kindActions[0]!, `${width}px, kind: Tab from the last pill reaches Edit`).toBeFocused()
    await expect.poll(() => opacity(kindActions[0]!.locator('..')), `${width}px, kind: actions shown while focused`).toBe('1')
    const editBox = (await kindActions[0]!.boundingBox())!
    expectInside(editBox, (await kind.boundingBox())!, `${width}px, kind: the focused Edit inside its row`)
    expect(editBox.height, `${width}px, kind: the focused Edit 28px tall`).toBe(28)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    // A row line under 296px would leave its pills under 110px beside the name: at 264px every row's pills start on the
    // line below the name, at its left edge, and the name's line holds the name alone.
    for (const name of rows) {
      const row = page.getByRole('listitem', { name, exact: true })
      const nameBox = (await row.getByText(name, { exact: true }).boundingBox())!
      const first = (await row.locator('[data-row-pill]').first().boundingBox())!
      expect(first.y, `${width}px, ${name}: pills below the name`).toBeGreaterThanOrEqual(nameBox.y + nameBox.height - 0.5)
      expect(Math.abs(first.x - nameBox.x), `${width}px, ${name}: pills start under the name`).toBeLessThanOrEqual(0.5)
    }
  }
}

/** Every row's type and values pills, clicked at their right edge with the row hovered, as a pointer would: the click
 *  reaches the pill and opens the edit form focused on the name or the allowed values; never an action (no note form, no
 *  delete). */
async function clickPillEdges(page: Page, width: number) {
  const pills = [
    { title: /^Type: /, focused: () => page.getByPlaceholder('field_name') },
    { title: /^Allowed values/, focused: () => page.getByLabel('Add allowed value') },
  ]
  for (const name of rows) {
    const row = page.getByRole('listitem', { name, exact: true })
    for (const { title, focused } of pills) {
      const pill = row.getByTitle(title)
      if (await pill.count() === 0) continue
      const what = `${width}px, ${name}: ${title.source} pill's right edge`
      await row.scrollIntoViewIfNeeded()
      await row.hover()
      await expect.poll(() => opacity(actionsOf(row, name)[0]!.locator('..')), `${what}: actions shown on hover`).toBe('1')
      const box = (await pill.boundingBox())!
      // Playwright refuses a click another element would intercept, naming that element.
      await pill.click({ position: { x: box.width - 2, y: box.height / 2 }, timeout: 3_000 })
      await expect(focused(), `${what}: the edit form's focus`).toBeFocused()
      await expect(page.getByPlaceholder(/^(Describe this field|Add another note)/), `${what}: no note form`).toHaveCount(0)
      await expect(page.getByText('Field removed'), `${what}: nothing deleted`).toHaveCount(0)
      await page.getByRole('button', { name: 'Cancel field edit' }).click()
      await expect(row, `${what}: the row is back`).toBeVisible()
    }
  }
}

/** At rest, with no pointer over the rows and no focus in them, the hidden actions take no hits: a tap where Delete
 *  sits (the right end of the first line) reaches the row, never Delete. */
async function checkRestingHits(page: Page, width: number) {
  for (const name of rows) {
    const row = page.getByRole('listitem', { name, exact: true })
    await row.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    const remove = actionsOf(row, name)[2]!
    await expect.poll(() => opacity(remove.locator('..')), `${width}px, ${name}: actions hidden at rest`).toBe('0')
    const box = (await remove.boundingBox())!
    const hit = await page.evaluate(([x, y]) => {
      const element = document.elementFromPoint(x!, y!)
      return element?.closest('[data-row-actions]') ? element.getAttribute('aria-label') ?? element.tagName : null
    }, [box.x + box.width / 2, box.y + box.height / 2])
    expect(hit, `${width}px, ${name}: at rest, a tap where Delete sits reaches no action`).toBeNull()
  }
}

async function checkKeyboard(page: Page, width: number) {
  // At rest: no pointer over the rows and no focus in them (the rail's resize keeps focus where it was).
  await page.mouse.move(0, 0)
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  const row = page.getByRole('listitem', { name: 'archaeological_context' })
  const actions = actionsOf(row, 'archaeological_context')
  await expect.poll(() => opacity(actions[0]!.locator('..')), `${width}px: actions hidden at rest`).toBe('0')
  await row.focus()
  const valuesPill = row.getByTitle(/^Allowed values/)
  const reached: string[] = []
  for (let press = 0; press < 6 && !reached.includes('Edit archaeological_context'); press += 1) {
    await page.keyboard.press('Tab')
    const focused = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null
      return element?.getAttribute('aria-label') ?? element?.getAttribute('title') ?? ''
    })
    reached.push(focused)
    // A pill with keyboard focus is never covered by the actions.
    if (focused.startsWith('Allowed values')) {
      const pillBox = (await valuesPill.boundingBox())!
      await expect.poll(async () => (await opacity(actions[0]!.locator('..'))) !== '0' &&
        (await Promise.all(actions.map((action) => action.boundingBox()))).some((box) => box !== null && overlaps(box, pillBox)),
      `${width}px: the focused values pill is not covered by the actions`).toBe(false)
      expect(await actions[0]!.locator('..').evaluate((element) => getComputedStyle(element).pointerEvents),
        `${width}px: the stepped-aside actions take no hits`).toBe('none')
    }
  }
  expect(reached, `${width}px: Tab order from the row`).toEqual([
    'Move archaeological_context', expect.stringMatching(/^Type: string/), expect.stringMatching(/^Allowed values/), 'Edit archaeological_context',
  ])
  await expect(actions[0]!).toBeFocused()
  await expect.poll(() => opacity(actions[0]!.locator('..')), `${width}px: actions shown on focus`).toBe('1')
  expectInside(await actions[0]!.boundingBox(), (await page.getByRole('list', { name: 'Template fields' }).boundingBox())!,
    `${width}px: focused Edit`)
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(actions[2]!).toBeFocused()
  expectInside(await actions[2]!.boundingBox(), (await page.getByRole('list', { name: 'Template fields' }).boundingBox())!,
    `${width}px: focused Delete`)
}

test('field rows fit the rail at 368px and 264px @deterministic', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
  await checkRows(page, 368)
  await checkKeyboard(page, 368)
  await page.screenshot({ path: testInfo.outputPath('field-rows-368px.png') })
  await resizeRail(page, 264)
  await checkRows(page, 264)
  await checkKeyboard(page, 264)
  await page.screenshot({ path: testInfo.outputPath('field-rows-264px.png') })
  // A collapsed group's "· n fields" pill fits too.
  await page.getByRole('button', { name: 'Collapse findings' }).click()
  const findings = page.getByRole('listitem', { name: 'findings' })
  await findings.hover()
  const listBox = (await page.getByRole('list', { name: 'Template fields' }).boundingBox())!
  expectInside(await findings.getByTitle('Type: list of objects · 2 fields — click to edit').boundingBox(), listBox, '264px: collapsed findings pill')
  for (const action of actionsOf(findings, 'findings')) expectInside(await action.boundingBox(), listBox, '264px: collapsed findings action')
})

test('a field note fits beside its type or wraps under its name, and expands in full @deterministic', async ({ page }) => {
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  const title = page.getByRole('listitem', { name: 'title', exact: true })
  const type = title.getByTitle(/^Type:/)
  const note = title.getByRole('button', { name: 'The report title as printed on its cover page.' })
  const starts = new Map<number, {x: number; y: number}>()

  for (const width of [344, 264, 560]) {
    await resizeRail(page, width)
    await expect(note).toHaveAttribute('aria-expanded', 'false')
    const preview = (await note.boundingBox())!
    const pill = (await type.boundingBox())!
    const lineHeight = await note.evaluate((element) => parseFloat(getComputedStyle(element).lineHeight))
    expect(preview.height, `${width}px: a single preview line`).toBeCloseTo(lineHeight)
    expectInside(preview, (await title.boundingBox())!, `${width}px: closed note inside the row`)
    expect(preview.x, `${width}px: note follows the type pill`).toBeGreaterThanOrEqual(pill.x + pill.width)
    expect(preview.y + preview.height / 2, `${width}px: note shares the pill's line`).toBeGreaterThan(pill.y)
    expect(preview.y + preview.height / 2, `${width}px: note shares the pill's line`).toBeLessThan(pill.y + pill.height)
    starts.set(width, {x: preview.x - pill.x, y: preview.y - pill.y})
    if (width === 264) {
      const layer = page.getByRole('listitem', { name: 'layer', exact: true })
      const wrapped = (await layer.getByRole('button', { name: 'The layer named in the report.' }).boundingBox())!
      const values = (await layer.getByTitle(/^Allowed values/).boundingBox())!
      expect(wrapped.y, '264px: nested note wraps below the pills').toBeGreaterThanOrEqual(values.y + values.height)
      expect(wrapped.x, '264px: wrapped note starts under the field name').toBeCloseTo((await layer.getByText('layer', {exact:true}).boundingBox())!.x)
    }
  }

  await note.click()
  await expect(note).toHaveAttribute('aria-expanded', 'true')
  for (const [width, start] of starts) {
    await resizeRail(page, width)
    expect(await note.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
      `${width}px: full note displayed without clipping`).toBe(true)
    const box = (await note.boundingBox())!
    const pill = (await type.boundingBox())!
    expect(box.x - pill.x, `${width}px: expanded note keeps its horizontal position`).toBeCloseTo(start.x)
    expect(box.y - pill.y, `${width}px: expanded note keeps its first line`).toBeCloseTo(start.y)
    expectInside(box, (await title.boundingBox())!, `${width}px: expanded note inside the row`)
  }
})

test('a pointer on a pill\'s right edge reaches the pill, never the actions, at 368px and 264px @deterministic', async ({ page }) => {
  test.setTimeout(120_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
  await clickPillEdges(page, 368)
  // Reproduce a wide fallback font even when the host happens to have the design font.
  const font = await page.addStyleTag({ content: '[data-row-actions] button { font: 600 19px monospace !important }' })
  const field = page.getByRole('listitem', { name: 'sex', exact: true })
  await field.hover()
  await expect.poll(() => field.getByTitle(/^Allowed values/).evaluate(pill => {
    const box = pill.getBoundingClientRect()
    return pill.contains(document.elementFromPoint(box.right - 2, box.top + box.height / 2))
  })).toBe(true)
  await font.evaluate(node => node.parentNode?.removeChild(node))
  await resizeRail(page, 264)
  await clickPillEdges(page, 264)
})

/** On a row line from 240px to under 296px (the nested rows at the 344px rail) the pills start on the line below the
 *  name while the actions still overlay the first line: the name's line is as tall as the overlay, so each pill's whole
 *  target sits below it and a pointer at a pill's top edge reaches the pill, never Note or Delete. */
test('a nested row\'s pills sit below the actions overlay, and a click at a pill\'s top edge reaches the pill, at 344px @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await resizeRail(page, 344)
  const pills = [
    { title: /^Type: /, focused: () => page.getByPlaceholder('field_name') },
    { title: /^Allowed values/, focused: () => page.getByLabel('Add allowed value') },
  ]
  for (const name of ['kind', 'deposit', 'layer']) {
    const row = page.getByRole('listitem', { name, exact: true })
    await row.scrollIntoViewIfNeeded()
    const line = (await row.locator('> div').first().boundingBox())!.width
    expect(line, `344px, ${name}: a row line from 240px to under 296px`).toBeGreaterThanOrEqual(240)
    expect(line, `344px, ${name}: a row line from 240px to under 296px`).toBeLessThan(296)
    for (const { title, focused } of pills) {
      const pill = row.getByTitle(title)
      if (await pill.count() === 0) continue
      const what = `344px, ${name}: ${title.source} pill`
      await row.hover()
      const actions = row.locator('[data-row-actions]')
      await expect.poll(() => opacity(actions), `${what}: actions shown on hover`).toBe('1')
      const actionsBox = (await actions.boundingBox())!
      const box = (await pill.boundingBox())!
      expect(box.y, `${what}: its top below the actions' bottom`).toBeGreaterThanOrEqual(actionsBox.y + actionsBox.height - 0.5)
      for (const action of actionsOf(row, name))
        expect(overlaps(box, (await action.boundingBox())!), `${what} clear of ${await action.getAttribute('aria-label')}`).toBe(false)
      // At its top edge (1px down, between its round end caps): under the actions' horizontal reach where the pill
      // extends there, else at its centre. Unforced and with no hit check of its own, the click lands on whatever is
      // drawn there.
      const x = Math.min(box.x + box.width - box.height / 2 - 1, Math.max(box.x + box.width / 2, actionsBox.x + 2))
      // Edit opens the same form as the type pill, so the point itself is checked too: it is the pill's.
      expect(await pill.evaluate((element, [x, y]) => element.contains(document.elementFromPoint(x!, y!)), [x, box.y + 1]),
        `${what}: the point at its top edge is the pill's`).toBe(true)
      await page.mouse.click(x, box.y + 1)
      await expect(focused(), `${what}: the edit form's focus`).toBeFocused()
      await expect(page.getByPlaceholder('field_name'), `${what}: the edit form is this field's`).toHaveValue(name)
      await expect(page.getByPlaceholder(/^(Describe this field|Add another note)/), `${what}: no note form`).toHaveCount(0)
      await expect(page.getByText('Field removed'), `${what}: nothing deleted`).toHaveCount(0)
      await page.getByRole('button', { name: 'Cancel field edit' }).click()
      await expect(row, `${what}: the row is back`).toBeVisible()
    }
  }
  // A name longer than its line wraps and shows in full, never ellipsized: a copy of layer's name, made long, in the
  // same line and with the same classes.
  const layerName = page.getByRole('listitem', { name: 'layer', exact: true }).getByText('layer', { exact: true })
  const long = await layerName.evaluate((element) => {
    const copy = element.cloneNode() as HTMLElement
    copy.textContent = 'stratigraphic_layer_description_as_the_excavators_recorded_it'
    element.after(copy)
    const style = getComputedStyle(copy)
    const reading = {
      textOverflow: style.textOverflow, whiteSpace: style.whiteSpace,
      clipped: copy.scrollWidth > copy.clientWidth,
      inside: copy.getBoundingClientRect().right <= element.parentElement!.getBoundingClientRect().right + 0.5,
      wrapped: copy.getBoundingClientRect().height > 28,
    }
    copy.remove()
    return reading
  })
  expect(long).toEqual({ textOverflow: 'clip', whiteSpace: 'normal', clipped: false, inside: true, wrapped: true })
})

test('at rest the hidden row actions take no hits, at 368px and 264px @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
  await checkRestingHits(page, 368)
  await resizeRail(page, 264)
  await checkRestingHits(page, 264)
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })
  test('a tap at rest where Delete sits focuses the row and deletes nothing, at 368px and 264px @deterministic', async ({ page }) => {
    test.setTimeout(90_000)
    test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
    await openSchema(page)
    await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
    for (const width of [368, 264]) {
      if (width !== 368) await resizeRail(page, width)
      const row = page.getByRole('listitem', { name: 'sex', exact: true })
      await row.scrollIntoViewIfNeeded()
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      const remove = actionsOf(row, 'sex')[2]!
      await expect.poll(() => opacity(remove.locator('..')), `${width}px: actions hidden at rest`).toBe('0')
      // Where Delete sits: in the overlay (368px), or on the actions' own line below the pills (264px).
      const box = (await remove.boundingBox())!
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
      // The tap lands on the row, which takes focus and so reveals its actions for a second tap; nothing is deleted.
      await expect(row, `${width}px: the tap focused the row`).toBeFocused()
      await expect(page.getByText('Field removed'), `${width}px: nothing deleted`).toHaveCount(0)
      await expect.poll(() => opacity(remove.locator('..')), `${width}px: the actions shown after the tap`).toBe('1')
      await remove.tap({ trial: true })
    }
  })
})

test('the record description grows with its text, and the code view scrolls long lines sideways at 264px @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await resizeRail(page, 264)
  // §5: two rows at rest, growing with its wrapped text (not only its line breaks) to six, without hiding any of it.
  await page.getByRole('button', { name: 'Edit description' }).click()
  const description = page.getByLabel('What one record is')
  const fit = () => description.evaluate((element: HTMLTextAreaElement) =>
    ({ rows: element.rows, hidden: element.scrollHeight > element.clientHeight + 1 }))
  await description.fill('One grave.')
  expect(await fit()).toEqual({ rows: 2, hidden: false })
  await description.fill('One excavation report and what it found, as the report itself describes the site, its layers and its finds, with the dates the excavators gave them.')
  const grown = await fit()
  expect(grown.rows).toBeGreaterThan(2)
  expect(grown.rows).toBeLessThanOrEqual(6)
  expect(grown.hidden).toBe(false)
  await description.fill('One grave. '.repeat(60))
  expect((await fit()).rows).toBe(6)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Code', exact: true }).click()
  const code = rail(page).locator('pre')
  const reading = await code.evaluate((element) => ({
    overflowX: getComputedStyle(element).overflowX, whiteSpace: getComputedStyle(element).whiteSpace,
    scrolls: element.scrollWidth > element.clientWidth,
  }))
  expect(reading).toEqual({ overflowX: 'auto', whiteSpace: 'pre', scrolls: true })
  // The code view's commands are the shared Button, at least 24px tall (§10).
  expect((await rail(page).getByRole('button', { name: 'Edit', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(24)
  await page.getByRole('button', { name: 'Template actions' }).click()
  await page.getByRole('menuitem', { name: 'Edit as code' }).click()
  const editor = page.getByRole('textbox', { name: 'Template code' })
  const editing = await editor.evaluate((element) => ({
    overflowX: getComputedStyle(element).overflowX, whiteSpace: getComputedStyle(element).whiteSpace,
    scrolls: element.scrollWidth > element.clientWidth,
  }))
  expect(editing).toEqual({ overflowX: 'auto', whiteSpace: 'pre', scrolls: true })
  for (const name of ['Save', 'Cancel'])
    expect((await rail(page).getByRole('button', { name, exact: true }).boundingBox())!.height, name).toBeGreaterThanOrEqual(24)
  const input = await editor.inputValue()
  await editor.fill(input + ' ')
  await editor.press('Escape')
  await expect(editor).toBeVisible()
  await expect(editor).toHaveValue(input + ' ')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Template actions' })).toBeFocused()
  const panel = await rail(page).evaluate((element) => [element.scrollWidth, element.clientWidth])
  expect(panel[0]).toBeLessThanOrEqual(panel[1]!)
})

test('the record description re-measures its rows when the rail is resized or the Template tab is shown again @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
  await page.getByRole('button', { name: 'Edit description' }).click()
  const description = page.getByLabel('What one record is')
  const fit = () => description.evaluate((element: HTMLTextAreaElement) =>
    ({ rows: element.rows, hidden: element.scrollHeight > element.clientHeight + 1 }))
  // Filled wide; no keystroke after this.
  await description.fill('One excavation report and what it found, as the report itself describes the site, its layers and its finds. Include the date and depth of every find.')
  const wide = (await fit()).rows
  expect(wide).toBeGreaterThanOrEqual(2)
  await resizeRail(page, 264)
  await expect.poll(async () => (await fit()).rows, 'narrowed: more rows').toBeGreaterThan(wide)
  const narrow = await fit()
  expect(narrow.rows).toBeLessThanOrEqual(6)
  expect(narrow.hidden, 'narrowed: no text hidden').toBe(false)
  await resizeRail(page, 368)
  await expect.poll(async () => (await fit()).rows, 'widened: back to its rows').toBe(wide)
  await expect(page.getByRole('combobox', { name: 'Record scope' })).toBeDisabled()
  await rail(page).getByRole('button', { name: 'Back to chat' }).click()
  await expect(rail(page).getByRole('button', { name: 'Extract this document', exact: true })).toBeDisabled()
  await expect(rail(page).getByRole('button', { name: 'Generate the template again from the document', exact: true })).toBeDisabled()
  // Narrowed while the Schema view is hidden: measured once it shows again.
  await openRailView(page, 'Results')
  await resizeRail(page, 264)
  await openRailView(page, 'Template')
  await expect.poll(async () => (await fit()).rows, 'shown again: narrow rows').toBe(narrow.rows)
  expect((await fit()).hidden).toBe(false)
})

test('a history preview at 264px reads across the panel, its commands beneath and inside it @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await resizeRail(page, 264)
  await page.getByRole('button', { name: 'Template actions' }).click()
  await page.getByRole('menuitem', { name: 'History' }).click()
  await page.getByRole('dialog', { name: 'Template history' }).getByRole('button', { name: /^Revision 1/ }).click()
  const banner = rail(page).getByRole('status').filter({ hasText: 'Viewing historical Template Revision 1' })
  await expect(banner).toBeVisible()
  const railBox = (await rail(page).boundingBox())!
  const bannerBox = (await banner.boundingBox())!
  expectInside(bannerBox, railBox, '264px: the banner in the rail')
  const text = banner.getByText(/^Viewing historical Template Revision 1/)
  const textBox = (await text.boundingBox())!
  expectInside(textBox, bannerBox, '264px: the banner text')
  // Its whole width, not a word a line beside the commands.
  const inner = await banner.evaluate((element) => {
    const style = getComputedStyle(element)
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  })
  expect(textBox.width, '264px: the banner text spans the banner').toBeGreaterThanOrEqual(inner - 1)
  for (const name of ['Close preview', 'Create Current Template Revision']) {
    const box = (await banner.getByRole('button', { name }).boundingBox())!
    expectInside(box, bannerBox, `264px: ${name}`)
    expect(box.y, `264px: ${name} beneath the text`).toBeGreaterThanOrEqual(textBox.y + textBox.height)
  }
  const overflow = await rail(page).evaluate((element) => [element.scrollWidth, element.clientWidth])
  expect(overflow[0]).toBeLessThanOrEqual(overflow[1]!)
  const code = rail(page).getByRole('button', { name: 'Code', exact: true })
  await expect(code, 'History shares the panel presentation selector').toHaveCount(1)
  await code.click()
  await expect(rail(page).locator('pre')).toContainText('One excavation report.')
  await expect(rail(page).getByRole('list', { name: 'Template fields' })).toHaveCount(0)
  await rail(page).getByRole('button', { name: 'Fields', exact: true }).click()
  await expect(rail(page).getByRole('listitem', { name: 'title', exact: true })).toBeVisible()
})

test('the workspace refuses a project pilot while its description input is unfinished @deterministic', async ({ page }) => {
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  let admissions = 0
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/api/batch-extractions')) admissions += 1
  })
  await openSchema(page)
  await page.getByRole('button', { name: 'Edit description', exact: true }).click()
  await page.getByLabel('What one record is').fill('Unfinished description to retain.')
  await rail(page).getByRole('button', { name: 'Back to chat' }).click()
  await expect(rail(page).getByRole('button', { name: 'Try on 1 document', exact: true })).toBeDisabled()
  await expect(rail(page).getByRole('status').filter({ hasText: 'Save or Cancel the open edit first.' })).toBeVisible()
  await openRailView(page, 'Template')
  await expect(page.getByLabel('What one record is')).toHaveValue('Unfinished description to retain.')
  expect(admissions).toBe(0)
})

test('Move chooses one parent and position at the minimum rail width @deterministic', async ({ page }, testInfo) => {
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await resizeRail(page, 264)
  const grip = page.getByRole('button', { name: 'Move sex', exact: true })
  await expect(grip).toHaveText('⠿')
  expect((await grip.boundingBox())!.width).toBeGreaterThanOrEqual(24)
  await grip.focus()
  await grip.press('Enter')
  const moveDialog = page.getByRole('dialog', { name: 'Move field', exact: true })
  const parent = moveDialog.getByLabel('Destination parent')
  await expect(parent).toBeFocused()
  const parentBox = (await parent.boundingBox())!
  const positionBox = (await moveDialog.getByLabel('Insertion position').boundingBox())!
  expect(positionBox.y).toBeGreaterThan(parentBox.y + parentBox.height)
  expect((await moveDialog.getByRole('button', { name: 'Cancel' }).boundingBox())!.y).toBeGreaterThan(positionBox.y + positionBox.height)
  await page.screenshot({ path: testInfo.outputPath('move-dialog.png') })
  await parent.press('Escape')
  await expect(moveDialog).toBeHidden()
  await expect(grip).toBeFocused()
  const order = () => page.getByRole('list', { name: 'Template fields' }).getByRole('listitem').evaluateAll(
    elements => elements.map(element => element.getAttribute('aria-label')),
  )
  for (const [position, expected] of [
    ['Before title', ['sex', 'title', 'archaeological_context', 'findings', 'kind', 'deposit', 'layer']],
    ['Before findings', rows],
  ] as const) {
    await page.getByRole('button', { name: 'Move sex', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Move field', exact: true })
    await expect(dialog).toHaveCount(1)
    await dialog.getByLabel('Destination parent').selectOption({ label: 'Root' })
    await dialog.getByLabel('Insertion position').selectOption({ label: position })
    await dialog.getByRole('button', { name: 'Move', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(order).toEqual(expected)
  }
})

test('field and note edits stay beside their fields and return focus after Cancel @deterministic', async ({ page }) => {
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await resizeRail(page, 264)
  const layer = page.getByRole('listitem', { name: 'layer', exact: true })
  await layer.hover()
  await layer.getByRole('button', { name: 'Edit layer', exact: true }).click()
  const field = page.getByRole('textbox', { name: 'Field name', exact: true })
  await expect(field).toBeFocused()
  await expect(page.locator('[data-schema-node-id="layer"]').getByRole('textbox', { name: 'Field name', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel field edit' }).click()
  await expect(layer).toBeFocused()
  const title = page.getByRole('listitem', { name: 'title', exact: true })
  await title.hover()
  await title.getByRole('button', { name: 'Add note to title', exact: true }).click()
  await expect(page.locator('[data-schema-node-id="title"]').getByRole('textbox', { name: 'Field notes' })).toBeFocused()
  await expect(field).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(title).toBeFocused()
})

test('batch preparation blocks Strategy and Run while an edit is unfinished @deterministic', async ({ page }) => {
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await loginResearcher(page, id.object)
  await page.goto(`/projects/${id.project}/extractions`)
  await page.getByRole('button', { name: 'Custom Batch Extraction', exact: true }).click()
  const strategy = page.getByRole('combobox', { name: 'Batch extraction strategy', exact: true })
  const run = page.getByRole('button', { name: 'Run 1 Source Document', exact: true })
  await expect(strategy).toBeEnabled()
  await expect(run).toBeEnabled()
  const editor = page.getByRole('region', { name: 'Extraction Template fields', exact: true })
  await editor.getByRole('button', { name: 'Edit description', exact: true }).click()
  await expect(strategy).toBeDisabled()
  await expect(run).toBeDisabled()
  await expect(strategy).toHaveAccessibleDescription('Save or Cancel the open edit first.')
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(strategy).toBeEnabled()
  await expect(run).toBeEnabled()
})

test('the Undo toast sits clear of the composer and the footer at 368px and 264px @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  await openSchema(page)
  await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(368)
  for (const width of [368, 264]) {
    if (width !== 368) await resizeRail(page, width)
    const row = page.getByRole('listitem', { name: 'sex', exact: true })
    await row.hover()
    await row.getByRole('button', { name: 'Delete sex', exact: true }).click()
    const toast = page.getByText('Field removed').locator('..')
    await expect(toast).toBeVisible()
    const toastBox = (await toast.boundingBox())!
    const composer = (await page.getByPlaceholder(/^(Describe a change to the results or the template…|Describe a change to the template…|Something else\? Say what to do instead…|Or describe a change to the template…)$/).locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " chat-composer ")][1]').boundingBox())!
    const footer = (await rail(page).locator('footer').boundingBox())!
    expect(overlaps(toastBox, composer), `${width}px: the toast clear of the composer`).toBe(false)
    expect(overlaps(toastBox, footer), `${width}px: the toast clear of the footer`).toBe(false)
    expectInside(toastBox, (await rail(page).boundingBox())!, `${width}px: the toast in the rail`)
    // The seed is shared with the other tests: put the field back.
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(page.getByRole('listitem', { name: 'sex', exact: true })).toBeVisible()
  }
})

/** Every row's box and its actions span's box and visibility, by field name, in document order. */
async function rowGeometry(page: Page) {
  return page.getByRole('list', { name: 'Template fields' }).evaluate((list) =>
    Array.from(list.querySelectorAll<HTMLElement>('[role="listitem"]')).map((row) => {
      const box = row.getBoundingClientRect()
      const actions = row.querySelector<HTMLElement>('[data-row-actions]')
      const actionsBox = actions?.getBoundingClientRect()
      return {
        name: row.getAttribute('aria-label')!, y: box.y, height: box.height,
        actions: actions && actionsBox
          ? { y: actionsBox.y, height: actionsBox.height, visibility: getComputedStyle(actions).visibility, inert: actions.inert }
          : null,
      }
    }))
}
type RowGeometry = Awaited<ReturnType<typeof rowGeometry>>

function expectRowsInPlace(now: RowGeometry, rest: RowGeometry, what: string, only?: readonly string[]) {
  for (const before of rest) {
    if (only && !only.includes(before.name)) continue
    const after = now.find((row) => row.name === before.name)!
    expect(after, `${what}, ${before.name}: still rendered`).toBeDefined()
    expect(Math.abs(after.y - before.y), `${what}, ${before.name}: top unchanged (${before.y} → ${after.y})`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(after.height - before.height), `${what}, ${before.name}: height unchanged (${before.height} → ${after.height})`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(after.actions!.y - before.actions!.y), `${what}, ${before.name}: actions line unchanged`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(after.actions!.height - before.actions!.height), `${what}, ${before.name}: actions line height unchanged`).toBeLessThanOrEqual(0.5)
  }
}

/** Presses `name`'s grip, moves straight up onto the slot above `above` (no sideways move: no indent or outdent) and
 *  releases there, checking on the way that the rows above `name` never move and that, on the slot, every row is where
 *  it was at rest. */
async function dragAbove(page: Page, name: string, above: string, rest: RowGeometry) {
  const order = rest.map((row) => row.name)
  const before = order.slice(0, order.indexOf(name))
  const grip = (await page.getByRole('listitem', { name, exact: true }).getByRole('button', { name: `Move ${name}`, exact: true }).boundingBox())!
  // The slot above a row is the first child of the row's wrapper.
  const slot = (await page.locator(`[data-schema-node-id="${idOf(above)}"] > div`).first().boundingBox())!
  const x = grip.x + grip.width / 2
  await page.mouse.move(x, grip.y + grip.height / 2)
  await page.mouse.down()
  // Pressed, not yet moved: every row and every actions line exactly where it was, the actions hidden and inert.
  const pressed = await rowGeometry(page)
  expectRowsInPlace(pressed, rest, `264px, ${name}'s grip pressed`)
  for (const row of pressed) {
    expect(row.actions!.visibility, `264px, ${name}'s grip pressed: ${row.name}'s actions hidden`).toBe('hidden')
    expect(row.actions!.inert, `264px, ${name}'s grip pressed: ${row.name}'s actions inert`).toBe(true)
  }
  await expect(page.getByRole('list', { name: 'Template fields' }).getByRole('button', { name: /^(Edit|Add note to|Delete) / }), 'no row action is in the accessibility tree during a drag')
    .toHaveCount(0)
  const targetY = slot.y + slot.height / 2
  const startY = grip.y + grip.height / 2
  const steps = 8
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.move(x, startY + ((targetY - startY) * step) / steps)
    // The rows above the pressed one never move at any point of the gesture.
    expectRowsInPlace(await rowGeometry(page), rest, `264px, ${name} dragged, step ${step}`, before.filter((row) => row !== above))
  }
  // On the destination slot: every row where it was at rest, so the slot chosen is the slot under the pointer.
  await expect.poll(async () => {
    try { expectRowsInPlace(await rowGeometry(page), rest, `264px, ${name} over the slot above ${above}`); return true } catch { return false }
  }, `264px, ${name} over the slot above ${above}: every row in place`).toBe(true)
  await page.mouse.up()
}
const idOf = (name: string) => {
  const find = (nodes: readonly { id: string; name: string; children?: readonly unknown[] }[]): string | undefined => {
    for (const node of nodes) {
      if (node.name === name) return node.id
      const nested = node.children && find(node.children as never)
      if (nested) return nested
    }
    return undefined
  }
  return find(schemaNodes as never)!
}

test('pressing and dragging a grip at 264px moves no row, and the drop lands where the pointer was @deterministic', async ({ page }) => {
  test.setTimeout(90_000)
  test.skip(withoutDatabase, 'Requires the disposable PostgreSQL stack.')
  // Room for the gesture: at 720px the rail chat below the list leaves sex's grip under it or within the list's 60px
  // auto-scroll edge, and a scroll moves every row.
  await page.setViewportSize({ width: 1280, height: 1000 })
  await openSchema(page)
  await resizeRail(page, 264)
  // A pointer held within 60px of the fields' scroll box's top or bottom edge scrolls the list 7px a frame from the
  // press on, which moves every row by design. So bring sex's grip to the middle of the box before measuring the rows at
  // rest, and check that both gestures start and end clear of those edges.
  const grip = (name: string) => page.getByRole('listitem', { name, exact: true }).getByRole('button', { name: `Move ${name}`, exact: true })
  await grip('sex').evaluate((element) => element.scrollIntoView({ block: 'center' }))
  const scroller = await page.getByRole('list', { name: 'Template fields' }).evaluate((list) => {
    let element = list.parentElement
    while (element && getComputedStyle(element).overflowY !== 'auto') element = element.parentElement
    const box = element!.getBoundingClientRect()
    return { top: box.top, bottom: box.bottom }
  })
  const expectClearOfScrollEdges = async (name: string, above: string) => {
    const pressed = (await grip(name).boundingBox())!
    const slot = (await page.locator(`[data-schema-node-id="${idOf(above)}"] > div`).first().boundingBox())!
    for (const [what, y] of [[`${name}'s grip`, pressed.y + pressed.height / 2], [`the slot above ${above}`, slot.y + slot.height / 2]] as const) {
      expect(y, `264px: ${what} clear of the scroll box's top edge`).toBeGreaterThan(scroller.top + 60)
      expect(y, `264px: ${what} clear of the scroll box's bottom edge`).toBeLessThan(scroller.bottom - 60)
    }
  }
  await page.mouse.move(0, 0)
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  const rest = await rowGeometry(page)
  expect(rest.map((row) => row.name)).toEqual(rows)
  for (const row of rest) {
    expect(row.actions, `264px, ${row.name}: an actions line`).not.toBeNull()
    expect(row.actions!.visibility, `264px, ${row.name}: actions laid out at rest`).toBe('visible')
    expect(row.actions!.inert, `264px, ${row.name}: actions not inert at rest`).toBe(false)
  }

  await expectClearOfScrollEdges('sex', 'archaeological_context')
  await dragAbove(page, 'sex', 'archaeological_context', rest)
  const moved = ['title', 'sex', 'archaeological_context', 'findings', 'kind', 'deposit', 'layer']
  await expect.poll(async () => (await rowGeometry(page)).map((row) => row.name), 'sex dropped above archaeological_context').toEqual(moved)
  const after = await rowGeometry(page)
  const at = (geometry: RowGeometry, name: string) => geometry.find((row) => row.name === name)!
  // Every row keeps its height; the two rows swap places within the space the pair took, and every other row stays put.
  for (const row of rest) {
    expect(Math.abs(at(after, row.name).height - row.height), `after the drop, ${row.name}: height unchanged`).toBeLessThanOrEqual(0.5)
    expect(at(after, row.name).actions!.visibility, `after the drop, ${row.name}: actions laid out`).toBe('visible')
    expect(at(after, row.name).actions!.inert, `after the drop, ${row.name}: actions not inert`).toBe(false)
  }
  const gap = at(rest, 'sex').y - (at(rest, 'archaeological_context').y + at(rest, 'archaeological_context').height)
  expect(Math.abs(at(after, 'sex').y - at(rest, 'archaeological_context').y), 'sex takes archaeological_context\'s place').toBeLessThanOrEqual(0.5)
  expect(Math.abs(at(after, 'archaeological_context').y - (at(after, 'sex').y + at(after, 'sex').height + gap)),
    'archaeological_context follows sex').toBeLessThanOrEqual(0.5)
  expectRowsInPlace(after, rest, 'after the drop', ['title', 'findings', 'kind', 'deposit', 'layer'])

  // The seed is shared with the other tests: put the field back, by the same gesture.
  await page.mouse.move(0, 0)
  await expectClearOfScrollEdges('archaeological_context', 'sex')
  await dragAbove(page, 'archaeological_context', 'sex', after)
  await expect.poll(async () => (await rowGeometry(page)).map((row) => row.name), 'the original order restored').toEqual(rows)
})
