import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { extractionSchemaListResponseSchema } from '../shared/schemaRevision.contract.js'
import { E2E_ORIGIN, e2eStudioPath, loginResearcher } from './auth.js'

test('the chosen template survives a reload beyond the first page and falls back on deletion @database', async ({ page }) => {
  test.skip(!process.env.EXTRACTION_TEST_DATABASE_URL || process.env.DATABASE_URL !== process.env.EXTRACTION_TEST_DATABASE_URL,
    'Requires the disposable PostgreSQL stack.')
  await loginResearcher(page, randomUUID())
  const headers = { Origin: E2E_ORIGIN }
  const created = await page.request.post(e2eStudioPath('/api/project-contexts'), {
    headers, data: { name: 'Template selection' },
  })
  expect(created.status()).toBe(201)
  const projectContextId = (await created.json()).projectContext.projectContextId as string
  const schemas = e2eStudioPath('/api/extraction-schemas')
  for (let index = 0; index < 22; index++) {
    const saved = await page.request.post(schemas, {
      headers,
      data: {
        projectContextId, name: `Draft #${index}`, recordDescription: 'One title.',
        schemaNodes: [{ id: 'title', name: 'title', type: 'string' }],
      },
    })
    expect(saved.status()).toBe(201)
  }
  // The database orders by creation and breaks equal timestamps by ID.
  const list = await page.request.get(`${schemas}?projectContextId=${projectContextId}&limit=50`)
  const { extractionSchemas } = extractionSchemaListResponseSchema.parse(await list.json())
  expect(extractionSchemas).toHaveLength(22)
  const newest = extractionSchemas[0]!
  const chosen = extractionSchemas[21]!
  await page.goto(e2eStudioPath(`/projects/${projectContextId}`))
  const selector = page.getByRole('combobox', { name: 'Active template' })
  await expect(selector).toHaveValue(newest.extractionSchemaId)
  await selector.selectOption(chosen.extractionSchemaId)
  await expect(selector).toHaveValue(chosen.extractionSchemaId)
  await page.reload()
  await expect(selector).toHaveValue(chosen.extractionSchemaId)
  await page.getByRole('button', { name: 'Template', exact: true }).click()
  const row = page.getByRole('listitem').filter({ has: page.getByText(chosen.name, { exact: true }) })
  await expect(row.getByText('Active', { exact: true })).toBeVisible()

  const removed = await page.request.delete(
    `${schemas}/${chosen.extractionSchemaId}?projectContextId=${projectContextId}`, { headers },
  )
  expect(removed.status()).toBe(204)
  await page.reload()
  await expect(selector).toHaveValue(newest.extractionSchemaId)
  await expect(selector.getByRole('option')).toHaveCount(21)
})
