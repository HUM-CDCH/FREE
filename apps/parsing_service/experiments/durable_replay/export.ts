/** Run from the repository root with tsx (or set M0_REPLAY_ROOT when running from evaluation scratch). */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { mock } from 'node:test'
import { pathToFileURL } from 'node:url'

type Cut = { snapshotVersion: number; feedbackVersion: number; assessmentVersion: number }
type Pin = { ownerId: string; extractionId: string; sourceSha256: string; sourceName: string; cuts?: Cut[] }

async function main() {
  const [mode, pinPath, output, ...extra] = process.argv.slice(2)
  if ((mode !== 'capture' && mode !== 'replay') || !pinPath || !output || extra.length)
    throw new Error('Usage: export.ts capture|replay PIN.json OUTPUT_DIR')
  const pin: Pin = JSON.parse(await readFile(pinPath, 'utf8'))
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
  if (!uuid.test(pin.ownerId) || !uuid.test(pin.extractionId) ||
      !/^[0-9a-f]{64}$/.test(pin.sourceSha256) || typeof pin.sourceName !== 'string' || !pin.sourceName)
    throw new Error('Expected a pinned synthetic owner, extraction, PDF SHA-256 and source name.')

  const root = process.env.M0_REPLAY_ROOT ?? process.cwd()
  const moduleUrl = (path: string) => pathToFileURL(resolve(root, path)).href
  const { validateDisposableTestDatabaseTarget } = await import(moduleUrl('packages/db/src/database-url.ts'))
  const connection = process.env.DATABASE_URL
  if (!connection) throw new Error('Set DATABASE_URL for the selected export mode.')
  if (mode === 'replay') validateDisposableTestDatabaseTarget(connection)
  const database = new URL(connection)
  database.searchParams.set('options', [database.searchParams.get('options'), '-c default_transaction_read_only=on']
    .filter(Boolean).join(' '))
  process.env.DATABASE_URL = database.toString()
  process.env.TZ = 'UTC'

  const { db, pool } = await import(moduleUrl('packages/db/src/prisma/db.ts')) as typeof import('../../../../packages/db/src/prisma/db')
  try {
    // Only the named synthetic extraction may supply export data on the evaluation stack.
    const source = await pool.query(`SELECT 1 FROM public.extraction e
      JOIN public."sourceDocument" d ON d.id=e."sourceDocumentId"
      JOIN public."projectContext" p ON p.id=d."projectContextId"
      WHERE e.id=$1 AND p."researcherAccountId"=$2 AND d."contentSha256"=$3 AND d."originalName"=$4`,
    [pin.extractionId, pin.ownerId, pin.sourceSha256, pin.sourceName])
    if (source.rowCount !== 1) throw new Error('Synthetic extraction did not match the pinned owner, document name and SHA-256.')

    const { createDurableRepository } = await import(moduleUrl('packages/extraction/src/durable-repository.ts')) as typeof import('../../../../packages/extraction/src/durable-repository')
    const { durableExportBlob, DEFAULT_EXPORT_CHOICES } = await import(moduleUrl('apps/studio/src/durableExport.ts')) as typeof import('../../../studio/src/durableExport')
    const repository = createDurableRepository(pin.ownerId, pool)
    const state = await repository.read(pin.extractionId)
    if (state.status !== 'COMPLETED' || state.snapshotVersion <= 0)
      throw new Error('Export requires a completed synthetic extraction with published snapshots.')

    // A fresh extraction has a meaningful cut before any review assessments or decisions.
    const cuts = mode === 'capture' && pin.cuts === undefined
      ? Array.from({ length: state.snapshotVersion }, (_, i) => ({ snapshotVersion: i + 1, feedbackVersion: 0, assessmentVersion: 0 }))
      : pin.cuts
    if (!Array.isArray(cuts) || cuts.length !== state.snapshotVersion || cuts.some((cut, i) =>
      cut.snapshotVersion !== i + 1 || !Number.isInteger(cut.feedbackVersion) || cut.feedbackVersion < 0 ||
      !Number.isInteger(cut.assessmentVersion) || cut.assessmentVersion < 0))
      throw new Error(`Expected exactly one named export cut for each of ${state.snapshotVersion} snapshots.`)

    await mkdir(output, { recursive: true })
    for (const cut of cuts) {
      let page = await repository.page(pin.extractionId, { ...cut, limit: 500 })
      const values = [...page.values]
      while (page.next) {
        page = await repository.page(pin.extractionId, page.next)
        values.push(...page.values)
      }
      if (page.total !== values.length) throw new Error(`Incomplete value pages for snapshot ${cut.snapshotVersion}.`)
      // Studio timestamps JSON and the workbook. fflate stamps both ZIP headers using local time.
      // Freeze only the writer's clock so PostgreSQL reads keep their normal Date objects.
      mock.timers.enable({ apis: ['Date'], now: Date.UTC(2025, 0, 2, 3, 4, 6) })
      try {
        for (const format of ['json', 'csv', 'xlsx'] as const) {
          const blob = await durableExportBlob({ state, page }, values, format, DEFAULT_EXPORT_CHOICES, pin.sourceName)
          await writeFile(resolve(output, `v${cut.snapshotVersion}.${format}`), Buffer.from(await blob.arrayBuffer()), { flag: 'wx' })
        }
      } finally {
        mock.timers.reset()
      }
    }
    const sealed = { ownerId: pin.ownerId, extractionId: pin.extractionId, sourceSha256: pin.sourceSha256, sourceName: pin.sourceName, cuts }
    await writeFile(resolve(output, 'cuts.json'), JSON.stringify(sealed, null, 2) + '\n', { flag: 'wx' })
  } finally {
    await db.close()
    await pool.end()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
