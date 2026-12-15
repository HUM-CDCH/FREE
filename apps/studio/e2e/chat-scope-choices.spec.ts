import { expect, test } from '@playwright/test'
import { prepareInteractiveDocument } from './interactiveStack.js'
import { openRailView, workspaceRail } from './rail.js'

for (const finish of ['Save', 'Cancel'] as const) {
  test(`unchosen chat scope waits for an unfinished edit and is enabled after ${finish} @deterministic`, async ({ page }) => {
    test.skip(!process.env.EXTRACTION_TEST_DATABASE_URL || process.env.DATABASE_URL !== process.env.EXTRACTION_TEST_DATABASE_URL,
      'Requires the disposable PostgreSQL stack.')
    const fixture = await prepareInteractiveDocument(page, { hasKey: false, recordScope: null })
    try {
      await fixture.open()
      await openRailView(page, 'Template')
      await page.getByRole('button', { name: 'Edit description', exact: true }).click()
      await page.getByLabel('What one record is').fill('An unfinished record description.')
      const folded = page.getByRole('region', { name: 'One record or many?', exact: true })
      await expect(folded.getByRole('button', { name: /^One record per document/ })).toHaveAccessibleDescription('Save or Cancel the open edit first.')
      await expect(folded.getByText('Save or Cancel the open edit first.')).toBeVisible()
      await workspaceRail(page).getByRole('button', { name: 'Back to chat' }).click()
      const card = page.getByRole('region', { name: 'One record or many?', exact: true })
      for (const name of [/^One record per document/, /^Many records per document/]) {
        const choice = card.getByRole('button', { name })
        await expect(choice).toBeDisabled()
        await expect(choice).toHaveAccessibleDescription('Save or Cancel the open edit first.')
      }
      await expect(card.getByText('Save or Cancel the open edit first.')).toBeVisible()
      await card.getByRole('button', { name: /^View template/ }).press('2')
      await expect(page.getByTitle('One record or many? · One record per document')).toHaveCount(0)
      expect(await fixture.schemaRevisions()).toHaveLength(1)

      await openRailView(page, 'Template')
      await page.getByRole('button', { name: finish, exact: true }).click()
      await workspaceRail(page).getByRole('button', { name: 'Back to chat' }).click()
      await expect(card.getByRole('button', { name: /^One record per document/ })).toBeEnabled()
      await expect(card.getByRole('button', { name: /^Many records per document/ })).toBeEnabled()
      await expect(card.getByText('Save or Cancel the open edit first.')).toHaveCount(0)
      await card.getByRole('button', { name: /^One record per document/ }).click()
      await expect(workspaceRail(page).getByRole('button', { name: /^Open template: .* · one record$/ })).toBeVisible()
      await expect.poll(async () => (await fixture.schemaRevisions()).length).toBeGreaterThan(1)
    } finally {
      await fixture.close()
    }
  })
}
