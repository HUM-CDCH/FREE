import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createGetDocumentReopen } from '../api/document_reopen.js'
import { createGetProjectContexts } from '../api/project_contexts.js'
import { projectContextFixture } from '../api/project_contexts.fixture.js'
import { gotoAuthenticated } from './auth.js'
import { activateWithKeyboard } from './accessibility.js'
import { openBundledDocument, routeBundledDocument } from './bundledDocument.js'
import { openRailView } from './rail.js'
import { DEPLOYMENT_CONNECTION_IDS } from '../shared/modelConfig.contract.js'

const sourcePdf = fileURLToPath(
  new URL('./fixtures/Beretning_Elmbrooke_8_13.pdf', import.meta.url),
)
const parsedDocument = await readFile(
  fileURLToPath(new URL('../src/assets/parsed_document.v2.json', import.meta.url)),
  'utf8',
)

const emptyExtractions = {
  async readDocumentExtractions() {
    return null
  },
}

const schemaResponse = {
  template: { _description: 'One grave record.', graves: [{ name: 'verbatim-string' }] },
  raw: '...',
  pages: 6,
}

test('bundled parsed document renders its page-scoped PDF @deterministic', async ({ page }) => {
  await routeBundledDocument(page)
  await gotoAuthenticated(page, '/')
  await openBundledDocument(page)
  await expect(page.locator('iframe[title="Pinned Source Document"]')).toHaveCount(0)
  await expect(page.locator('.pdfViewer .page')).toHaveCount(6)
})

test('template instruction editor retains clipboard ownership in a reopened Source Document @deterministic', async ({
  page,
}) => {
  const store = projectContextFixture()
  const projectContexts = createGetProjectContexts(store)
  const reopen = createGetDocumentReopen(store, emptyExtractions)
  await page.route('**/api/project-contexts**', async (route) => {
    const request = new Request(route.request().url())
    const response = await (new URL(request.url).pathname.endsWith('/reopen')
      ? reopen(request)
      : projectContexts(request))
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    })
  })
  await page.route(
    '**/api/project-contexts/*/source-representations/**',
    (route) => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/pdf'))
        return route.fulfill({ path: sourcePdf, contentType: 'application/pdf' })
      if (path.endsWith('/source'))
        return route.fulfill({
          body: parsedDocument,
          contentType: 'application/json',
        })
      return route.fulfill({
        body: '# Source Document\n\nUnit 7',
        contentType: 'text/markdown',
      })
    },
  )
  // Use two visible, distinct destinations. Only the intercepted chat and generation endpoints answer.
  const connectionId = DEPLOYMENT_CONNECTION_IDS.instruct
  await page.route('**/api/model_config', route => route.fulfill({ json: {
    config: { connections: [], routes: {
      interaction: { connectionId, modelId: 'test-assistant' }, schemaSuggestion: { connectionId, modelId: 'test-template' },
    }, extractionModels: {}, ingestionModels: {}, extractionSettings: {} },
    providers: [],
    deployment: { connections: [{ id: connectionId, name: 'Test models', provider: 'vllm',
      baseUrl: 'https://models.example/v1', hasKey: false }], defaultRoute: null },
  } }))
  await page.route('**/api/generate_schema', (route) =>
    route.fulfill({ json: schemaResponse }),
  )
  await page.route('**/api/schema_chat', (route) =>
    route.fulfill({ json: { kind: 'instruction' } }),
  )
  await page.route('**/api/schema-revisions', (route) => {
    const { recordDescription, recordScope, schemaNodes } = route.request().postDataJSON() as {
      recordDescription: string
      recordScope?: 'document' | 'records'
      schemaNodes: unknown[]
    }
    return route.fulfill({
      status: 201,
      json: {
        revision: {
          schemaRevisionId: '00000000-0000-4000-8000-0000000000e2',
          extractionSchemaId: '00000000-0000-4000-8000-0000000000e1',
          revisionNumber: 1,
          origin: 'suggestion',
          createdAt: '2026-08-12T10:00:00.000Z',
          recordDescription,
          recordScope: recordScope ?? null,
          schemaNodes,
        },
      },
    })
  })
  await gotoAuthenticated(page, '/')
  await activateWithKeyboard(
    page,
    page.getByRole('button', {
      name: /Source Documents in Elmbrooke, TAK 9355$/,
    }),
  )
  await activateWithKeyboard(
    page,
    page.getByRole('navigation', { name: 'Projects' }).getByRole('button', { name: 'Beretning_Elmbrooke_8_13.pdf' }),
  )
  await expect(page.getByText('/ 6', { exact: true })).toBeVisible({
    timeout: 15_000,
  })

  // Highlight-on-selection is disabled (HIGHLIGHT_ANNOTATIONS_ENABLED in
  // App.tsx) so native copy/paste works; selecting PDF text is a stale
  // selection that must not steal clipboard/keyboard ownership from the
  // app's own editors below.
  const text = page
    .locator('.textLayer span')
    .filter({ hasText: 'Unit 7' })
    .first()
  const box = await text.boundingBox()
  if (!box) throw new Error('PDF text was not rendered')
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, {
    steps: 8,
  })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain('Unit 7')

  // The composer's own hint, or the Generate template step's, whose card carries it.
  const chatInput = page.getByPlaceholder(
    /Add a generation instruction|Tell me what to focus on, or ask about the document…/,
  )
  const canceled = await chatInput.evaluate((target) =>
    ['copy', 'cut', 'paste'].map((type) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', 'clipboard text')
      const event = new ClipboardEvent(type, {
        bubbles: true,
        cancelable: true,
        clipboardData,
      })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }),
  )
  expect(canceled).toEqual([false, false, false])

  await expect(page.getByText(/Chat, PDF questions and corrections .*test-assistant/)).toBeVisible()
  await expect(page.getByText(/Template generation and edits .*test-template/)).toBeVisible()
  await chatInput.focus()
  await page.keyboard.type('Extract the grave name')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('note', { name: 'Instruction 1', exact: true })).toContainText('Extract the grave name')
  await activateWithKeyboard(
    page,
    page.getByRole('region', { name: 'One record or many?' }).getByRole('button', { name: /^One record per document/ }),
  )
  const generated = page.waitForRequest('**/api/generate_schema')
  await activateWithKeyboard(
    page,
    page.getByRole('button', { name: 'Generate template (1 instruction)', exact: true }),
  )
  expect((await generated).postData()).toContain('Extract the grave name')
  // The generated template's fields show in its view, opened from the chat (ADR 0026).
  await openRailView(page, 'Template')
  await expect(page.getByText('graves', { exact: true })).toBeVisible()

  await expect(page.locator('.highlightEditor')).toHaveCount(0)
})
