import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { ModelConfig } from '../shared/modelConfig.contract.js'
import { E2E_ORIGIN, loginResearcher } from './auth.js'
import { activateWithKeyboard, expectOperableInViewport, REQUIRED_VIEWPORTS } from './accessibility.js'

/** Catalog configuration in a real browser against Studio and PostgreSQL. */
test.describe.configure({ mode: 'serial' })

async function signIn(page: Page): Promise<void> {
  await loginResearcher(page, randomUUID())
  await expect(page.getByRole('navigation', { name: 'Projects' })).toBeVisible()
}

async function openPdfSettings(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Configure models' }).click()
  const dialog = page.getByRole('dialog', { name: 'Model configuration' })
  await expect(dialog.getByRole('tab', { name: 'Models' })).toBeVisible({ timeout: 15_000 })
  await expect(dialog.getByRole('tab', { name: 'Advanced' })).toHaveCount(0)
  const extraction = dialog.getByRole('region', { name: 'Extracting data' })
  await activateWithKeyboard(page, extraction.getByRole('button', { name: 'Change' }))
  await expect(extraction.getByRole('button', { name: 'Reasoning' })).toBeVisible()
  await expect(extraction.getByText('Both models can receive PDF page images. Reasoning checks derived values independently.')).toBeVisible()
  return dialog
}

async function stored(page: Page): Promise<ModelConfig> {
  const response = await page.request.get('/api/model_config')
  expect(response.ok()).toBe(true)
  return ((await response.json()) as { config: ModelConfig }).config
}

test('the PDF model picker opens by keyboard with historical Catalog preferences', async ({ page }) => {
  await signIn(page)
  const current = await stored(page)
  const extractionSettings = { catalog: { unified: { overlap: 0 } } }
  const seeded = await page.request.put('/api/model_config', {
    data: { config: { ...current, extractionSettings } }, headers: { origin: E2E_ORIGIN },
  })
  expect(seeded.ok(), await seeded.text()).toBe(true)
  await page.reload()
  const dialog = await openPdfSettings(page)
  for (const name of ['Field values', 'Reasoning']) {
    const button = dialog.getByRole('button', { name })
    await activateWithKeyboard(page, button)
    await expect(dialog.getByRole('combobox', { name: 'Search ' + name })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(button).toBeFocused()
  }
  expect((await stored(page)).extractionSettings).toEqual(extractionSettings)
})

test('retired Catalog preferences are refused without changing saved settings', async ({ page }) => {
  await signIn(page)
  const current = await stored(page)
  for (const catalog of [{ generic: { record_chars: 30_000 } }, { recipe: { input_tokens: 4096 } }, { unified: { verification: true } }]) {
    const put = await page.request.put('/api/model_config', {
      data: { config: { ...current, extractionSettings: { catalog } } }, headers: { origin: E2E_ORIGIN },
    })
    expect(put.status()).toBe(400)
    expect(await stored(page)).toEqual(current)
  }
})

test('the PDF model picker reflows without horizontal scrolling at 360 px, required viewports and 200% zoom', async ({ page }) => {
  await signIn(page)
  for (const viewport of [{ width: 360, height: 800 }, ...REQUIRED_VIEWPORTS, { width: 640, height: 400 }]) {
    await page.setViewportSize(viewport)
    if (viewport.width < 860) {
      await expect(page.getByRole('button', { name: 'Configure models' })).toHaveCount(0)
      await activateWithKeyboard(page, page.getByRole('button', { name: 'Expand projects' }))
    }
    const dialog = await openPdfSettings(page)
    for (const name of ['Field values', 'Reasoning']) {
      await expectOperableInViewport(page, dialog.getByRole('button', { name }))
    }
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth), `dialog at ${viewport.width}px`).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  }
})
