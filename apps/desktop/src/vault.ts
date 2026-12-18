import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { backup, location, migrate, restore, validate } from './archive.ts'
import { flush } from './library.ts'
import { report } from './report.ts'

type Call = (method: string, params: unknown) => Promise<unknown>
const empty = z.strictObject({})
const name = z.string().regex(/^(?:original|archive-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/)
const selector = z.strictObject({ active: name, former: name.optional() }).refine(v => v.active !== v.former)
const safe = new Set(['unsupported_version','invalid_archive','migration_failed','backup_failed','restore_failed','archive_busy'])
function code(error: unknown, fallback: string) {
  return error instanceof Error && safe.has(error.message) ? error.message : fallback
}

function regular(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('invalid_archive')
  return stat
}

export function access(root: string, open: (db: DatabaseSync, profile: string, scrubbedKeyringAccounts: string[]) => Call) {
  const marker = join(root, 'selector.json')
  const directory = (token: string) => token === 'original' ? root : join(root, token)
  let current: z.infer<typeof selector> = { active: 'original' }
  let original: string | undefined, db: DatabaseSync | undefined, workspace: Call | undefined
  let error: string | undefined, restart = false, moving = false, exiting = false, pending = 0

  function readSelector() {
    location(root)
    const stat = regular(marker)
    if (stat) return stat.size > 256 ? '' : readFileSync(marker, 'utf8')
  }

  function publish(next: z.infer<typeof selector>) {
    if (readSelector() !== original) throw Error('invalid_archive')
    const temporary = join(root, '.selector-' + randomUUID())
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true })
    try { renameSync(temporary, marker) }
    catch (error) { unlinkSync(temporary); throw error }
    current = next
    restart = true
    flush(root, true)
  }

  // Never create a database in a selected archive. Only the original empty root may be new.
  function connect(token: string, mode: 'active' | 'restore' | 'verify' = 'active') {
    const first = mode === 'active' && original === undefined, readOnly = mode === 'verify'
    const profile = directory(token), path = join(profile, 'archive.sqlite')
    if (!lstatSync(profile).isDirectory()) throw Error('invalid_archive')
    const stat = regular(path)
    for (const suffix of ['-wal', '-shm', '-journal']) regular(path + suffix)
    if (!stat?.size) {
      if (!first) throw Error('invalid_archive')
      for (const n of readdirSync(profile)) {
        if (n === 'archive.lock' || n === 'archive.sqlite') continue
        const path = join(profile, n)
        if (!['pdfs','runs','staging'].includes(n) || !lstatSync(path).isDirectory() || readdirSync(path).length)
          throw Error('invalid_archive')
      }
    }
    const handle = new DatabaseSync(path, { readOnly, defensive: true })
    try {
      handle.exec('PRAGMA trusted_schema=OFF')
      let scrubbedKeyringAccounts: string[] = []
      if (readOnly) validate(handle, profile)
      else {
        const version = handle.prepare('PRAGMA user_version').get()?.user_version
        const populated = handle.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
        if (!populated && !first) throw Error('invalid_archive')
        // A newly restored copy already has a verified backup at its source.
        if (mode === 'active' && populated && (version === 0 || version === 1 || version === 2 || version === 3))
          backup(handle, profile, join(dirname(root), 'FREE-' + randomUUID()))
        scrubbedKeyringAccounts = migrate(handle).scrubbedKeyringAccounts
      }
      return { db: handle, scrubbedKeyringAccounts }
    } catch (reason) { handle.close(); throw reason }
  }

  try {
    original = readSelector()
    if (original !== undefined) {
      const parsed = selector.parse(JSON.parse(original))
      if (JSON.stringify(parsed) !== original) throw Error('invalid_archive')
      current = parsed
    }
    const opened = connect(current.active)
    db = opened.db
    workspace = open(db, directory(current.active), opened.scrubbedKeyringAccounts)
  } catch (reason) {
    db?.close()
    error = code(reason, 'invalid_archive')
  }

  function outside(path: string, create = false) {
    const external = location(path, create)
    const rel = relative(location(root), external)
    if (!rel.startsWith('..' + sep) && !isAbsolute(rel)) throw Error('invalid_archive')
    return external
  }

  const call: Call = async (method, params) => {
    if (method === 'report') {
      empty.parse(params)
      return report(workspace && !restart ? db : undefined, { restart, error })
    }
    if (method === 'archive') {
      empty.parse(params)
      return { recovery: !workspace && !restart, previous: !!current.former, restart, ...(!restart && error ? {error} : {}) }
    }
    if (moving) throw Error('archive_busy')
    if (restart || !workspace && method !== 'restore') {
      if (method === 'prepareExit') return false
      if (method === 'drain' || method === 'cancelExit') return null
      throw Error(restart ? 'restart_required' : 'recovery_required')
    }
    if (method !== 'restore' && method !== 'backup' && method !== 'rollback') {
      if ((method === 'pdf' || method === 'markdown') && readSelector() !== original) throw Error('invalid_archive')
      pending++
      try {
        const value = await workspace!(method, params)
        if (method === 'prepareExit' || method === 'drain') exiting = true
        if (method === 'cancelExit') exiting = false
        return value
      } finally { pending-- }
    }
    if (pending || exiting) throw Error('archive_busy')
    moving = true
    try {
      if (workspace && await workspace('prepareExit', {}) !== false) throw Error('archive_busy')
      if (readSelector() !== original) throw Error('invalid_archive')
      if (method === 'backup') {
        const {destination} = z.strictObject({destination: z.string()}).parse(params)
        backup(db!, directory(current.active), outside(destination, true))
      } else if (method === 'restore') {
        const {source} = z.strictObject({source: z.string()}).parse(params)
        const active = 'archive-' + randomUUID()
        restore(outside(source), directory(active))
        connect(active, 'restore').db.close()
        publish({ active, former: workspace ? current.active : current.former })
      } else {
        empty.parse(params)
        if (!current.former) throw Error('invalid_archive')
        connect(current.former, 'verify').db.close()
        publish({ active: current.former, former: current.active })
      }
      return null
    } catch (reason) {
      if (reason instanceof z.ZodError) throw Error('invalid_request')
      throw Error(code(reason, method === 'backup' ? 'backup_failed' : 'restore_failed'))
    } finally {
      try { if (workspace && !restart) await workspace('cancelExit', {}) }
      finally { moving = false }
    }
  }
  return { call, close: () => { if (db?.isOpen) db.close() } }
}
