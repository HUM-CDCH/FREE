/**
 * A temporary copy of this package's contract and migration history, planned forward by two migrations the way FREE
 * plans them: change the contract, emit it, `pnpm --filter db db:migration plan --from <db ref>`, then advance the
 * committed `db` ref to the new head. Nothing under `packages/db` is written.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { migrationDirectories } from './migration-snapshots.js'

const packageRoot = resolve(import.meta.dirname, '..')
// Run the pinned entry points through Node. The .bin shims are shell
// scripts on Unix and cannot be spawned directly on Windows.
const resolveTool = createRequire(import.meta.url).resolve
const tools = {
  'prisma-next': resolveTool('prisma-next/dist/cli.js'),
  tsx: resolveTool('tsx/cli'),
  tsc: resolveTool('typescript/bin/tsc'),
}

export type PlannedMigration = Readonly<{ directory: string; from: string; to: string }>

export function planTwoMigrations() {
  const packageDirectory = mkdtempSync(join(tmpdir(), 'free-migration-snapshots-'))
  const migrations = join(packageDirectory, 'migrations/app')
  // Emitting and planning only read the contract. The connection string is never dialled.
  const env = { ...process.env, DATABASE_URL: 'postgresql://contract:emit@127.0.0.1:5432/free' }
  const run = (tool: keyof typeof tools | 'node', args: string[]) =>
    execFileSync(process.execPath, tool === 'node' ? args : [tools[tool], ...args], {
      cwd: packageDirectory, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
  const contract = join(packageDirectory, 'src/prisma/contract.prisma')
  const refs = join(migrations, 'refs')
  const readRef = () => JSON.parse(readFileSync(join(refs, 'db.json'), 'utf8')) as { hash: string }
  /** Plans `column` through `pnpm --filter db db:migration plan`, or straight through prisma-next when `raw`. */
  const plan = (column: string, name: string, raw = false): PlannedMigration => {
    writeFileSync(contract, readFileSync(contract, 'utf8').replace(/model EvaluationRound \{\r?\n/, `model EvaluationRound {\n  ${column} String?\n`))
    run('prisma-next', ['contract', 'emit', '--no-color'])
    const before = new Set(migrationDirectories(migrations))
    // Plan from the scratch `db` ref's current hash, as local-development.md prescribes while a self-edge is the tip:
    // without `--from`, the ref's snapshot sends the planner looking for a history leaf, and the self-edges leave none
    // (`MIGRATION.NO_TARGET`).
    const head = readRef().hash
    const args = ['plan', '--name', name, '--from', head, '--no-color']
    if (raw) run('prisma-next', ['migration', ...args])
    else run('tsx', [join(packageRoot, 'src/migration-command.ts'), ...args])
    const directory = migrationDirectories(migrations).find((name) => !before.has(name))
    if (!directory) throw new Error(`Planning ${column} wrote no migration.`)
    const { from, to } = JSON.parse(readFileSync(join(migrations, directory, 'migration.json'), 'utf8'))
    run('prisma-next', ['ref', 'set', 'db', to, '--no-color'])
    return { directory, from, to }
  }
  const remove = () => rmSync(packageDirectory, { recursive: true, force: true })
  try {
    // A junction to all of node_modules breaks pnpm's relative symlinks on Windows.
    // Link the dependencies of the copied config, migrations and type check by their real paths.
    for (const name of ['dotenv', '@prisma-next/postgres', '@types/node']) {
      const link = join(packageDirectory, 'node_modules', name)
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(realpathSync(join(packageRoot, 'node_modules', name)), link, 'junction')
    }
    for (const path of ['prisma-next.config.ts', 'src/prisma/contract.prisma', 'migrations'])
      cpSync(join(packageRoot, path), join(packageDirectory, path), { recursive: true })

    // `migrate --advance-ref` and `db init`/`db update` leave an ignored snapshot of the `db` ref's contract beside the
    // ref, which a fresh checkout lacks. Emit the unchanged contract, the ref's own, as that snapshot, so planning meets
    // the same refs in every checkout.
    run('prisma-next', ['contract', 'emit', '--no-color'])
    const emitted = join(packageDirectory, 'src/prisma/contract')
    if (JSON.parse(readFileSync(`${emitted}.json`, 'utf8')).storage.storageHash !== readRef().hash)
      throw new Error('The committed contract is not the contract the db ref names.')
    copyFileSync(`${emitted}.json`, join(refs, 'db.contract.json'))
    copyFileSync(`${emitted}.d.ts`, join(refs, 'db.contract.d.ts'))
    const first = plan('snapshotProbeA', 'snapshot_probe_a')
    const second = plan('snapshotProbeB', 'snapshot_probe_b')
    return { packageDirectory, migrations, first, second, plan, run, remove }
  } catch (error) {
    remove()
    throw error
  }
}
