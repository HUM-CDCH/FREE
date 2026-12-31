import { randomUUID } from 'node:crypto'
import { DBOSClient } from '@dbos-inc/dbos-sdk'
import { expect, test, type Page } from '@playwright/test'
import { spawnKeiStandIn, type KeiStandInProcess } from 'extraction/kei-stand-in-client'
import pg from 'pg'
import { STUDIO_APPLICATION, STUDIO_SCHEMA } from '../server/dbos.js'
import { blankPdf } from '../test/support/pdf.js'
import { E2E_ORIGIN, e2eStudioPath, loginResearcher } from './auth.js'
import { admit, settle } from './sourceIngestion.js'
import { killStudio } from './studioRestart.js'

// One restartable Studio (playwright.recovery.config.ts): the specs kill it under an open page, one at a time.
test.describe.configure({ mode: 'serial' })

const headers = { Origin: E2E_ORIGIN }
const databaseReady = () =>
  Boolean(process.env.EXTRACTION_TEST_DATABASE_URL) && process.env.DATABASE_URL === process.env.EXTRACTION_TEST_DATABASE_URL

// kei on DBOS, played by the stand-in on the port Studio's KEI_EXP_URL names, in kei's schema of this stack's database.
let standIn: KeiStandInProcess | undefined
test.beforeAll(async () => {
  if (!databaseReady()) return
  standIn = await spawnKeiStandIn({
    databaseUrl: process.env.DATABASE_URL!,
    schema: 'kei_dbos',
    port: Number(new URL(process.env.FREE_PLAYWRIGHT_KEI_EXP_URL!).port),
  })
})
test.afterEach(async () => {
  if (!standIn) return
  await standIn.policy({ convert: 'auto' })
  for (const work of await standIn.held()) await standIn.answer(work.workflowId, { convert: 'auto' })
})
test.afterAll(async () => {
  await standIn?.stop()
})
test.beforeEach(() => {
  test.skip(!databaseReady(), 'DATABASE_URL must equal the disposable EXTRACTION_TEST_DATABASE_URL')
})

async function createProject(page: Page, name: string): Promise<string> {
  await loginResearcher(page)
  const response = await page.request.post('/api/project-contexts', { headers, data: { name } })
  expect(response.status(), await response.text()).toBe(201)
  return (await response.json()).projectContext.projectContextId as string
}
const heldConversions = async () => (await standIn!.held()).filter((work) => work.workflow === 'convert')

test('an admitted upload survives a Studio kill, stays on the page, and publishes once', async ({ page }) => {
  test.setTimeout(240_000)
  const project = await createProject(page, `Restart ingestion ${randomUUID()}`)
  await standIn!.policy({ convert: 'hold' })
  const workflowId = await admit(page, project, Buffer.from(blankPdf(3, randomUUID())), 'restart.pdf')
  await expect.poll(async () => (await heldConversions()).length, { timeout: 60_000 }).toBe(1)
  await page.goto(e2eStudioPath(`/projects/${project}`))
  await expect(page.getByRole('region', { name: 'Project' }).getByText('restart.pdf', { exact: true })).toBeVisible()

  const projectUrl = page.url()
  const originalPage = await page.evaluate(() => performance.timeOrigin)
  await killStudio()
  // Vite can already be reloading on reconnect. A simultaneous manual reload
  // aborts one of the navigations. Require a fresh document at the same URL.
  await expect(async () => {
    if (await page.evaluate(() => performance.timeOrigin) === originalPage) {
      await page.reload({ waitUntil: 'commit' })
    }
    expect(page.url()).toBe(projectUrl)
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(originalPage)
  }).toPass({ timeout: 30_000 })
  await expect(page.getByRole('region', { name: 'Project' }).getByText('restart.pdf', { exact: true })).toBeVisible({ timeout: 30_000 })
  for (const work of await heldConversions()) await standIn!.answer(work.workflowId, { convert: 'auto' })

  expect(await settle(page, project, workflowId, 120_000)).toMatchObject({ status: 'succeeded' })
  const opened = await page.request.get(`/api/project-contexts/${project}`)
  expect(opened.ok(), await opened.text()).toBeTruthy()
  expect((await opened.json()).sourceDocuments.map((document: { name: string }) => document.name)).toEqual(['restart.pdf'])
})

// Move only this test's cancelled row. DBOS uses PostgreSQL time, which can step
// backwards between the cancellation and the next Studio process.
async function dateCancellation(workflowId: string, offsetMs: number) {
  const connectionString = process.env.DATABASE_URL!
  const url = new URL(connectionString)
  if (!databaseReady() || url.hostname !== '127.0.0.1' || url.username !== 'free_e2e' || url.search ||
      url.port !== process.env.FREE_PLAYWRIGHT_POSTGRES_PORT ||
      url.pathname !== `/${process.env.FREE_PLAYWRIGHT_DATABASE_NAME}` || !/^\/free_test_[a-z0-9_]+$/.test(url.pathname))
    throw new Error('Expected the disposable Playwright database.')
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const { rowCount } = await client.query(
      `UPDATE dbos.workflow_status
       SET updated_at = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $2::bigint
       WHERE current_database() ~ '^free_test_[a-z0-9_]+$' AND workflow_uuid = $1 AND status = 'CANCELLED'`,
      [workflowId, offsetMs],
    )
    expect(rowCount).toBe(1)
  } finally {
    await client.end()
  }
}

test('a stopped upload needs a Studio boot later than its cancellation before dismissal', async ({ page }) => {
  test.setTimeout(240_000)
  const project = await createProject(page, `Restart dismissal ${randomUUID()}`)
  await standIn!.policy({ convert: 'hold' })
  const workflowId = await admit(page, project, Buffer.from(blankPdf(3, randomUUID())), 'stopped.pdf')
  await expect.poll(async () => (await heldConversions()).length, { timeout: 60_000 }).toBe(1)
  // Nothing in the product cancels an upload of a surviving project; a test-side client stands in for an operator.
  const studio = await DBOSClient.create({
    systemDatabaseUrl: process.env.DATABASE_URL!, systemDatabaseSchemaName: STUDIO_SCHEMA, applicationName: STUDIO_APPLICATION,
  })
  try {
    await studio.cancelWorkflow(workflowId)
  } finally {
    await studio.destroy()
  }
  expect(await settle(page, project, workflowId)).toMatchObject({ status: 'failed' })
  const dismiss = () => page.request.delete(
    `/api/project-contexts/${project}/source-ingestions/${encodeURIComponent(workflowId)}`, { headers })

  const expectProtected = async () => {
    const refused = await dismiss()
    expect(refused.status(), await refused.text()).toBe(409)
    expect((await refused.json()).error.code).toBe('ingestion_stopping')
  }
  await expectProtected()

  // A new PID alone is insufficient if its database clock was behind the stop.
  await dateCancellation(workflowId, 300_000)
  await killStudio()
  await expectProtected()

  // An old timestamp alone is also insufficient without a matching boot snapshot.
  await dateCancellation(workflowId, -300_000)
  await expectProtected()
  await killStudio()
  const dismissed = await dismiss()
  expect(dismissed.status(), await dismissed.text()).toBe(204)
  const listed = await page.request.get(`/api/project-contexts/${project}/source-ingestions?workflowId=${encodeURIComponent(workflowId)}`)
  expect(await listed.json()).toEqual({ ingestions: [], absent: [workflowId] })
})
