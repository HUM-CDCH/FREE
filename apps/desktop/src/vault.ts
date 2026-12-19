import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { backup, CURRENT_VERSION, location, migrate, pendingScrubbedKeyringAccounts, restore, validate } from './archive.ts'
import { deleteKeyringAccount } from './connections.ts'
import { flush } from './library.ts'
import { report } from './report.ts'

type Call = (method: string, params: unknown) => Promise<unknown>
export type AccessOptions = {
  deleteKeyringAccount?: (account: string) => Promise<void> | void
  backup?: typeof backup
}
const empty = z.strictObject({})
const name = z.string().regex(/^(?:original|archive-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/)
const selector = z.strictObject({ active: name, former: name.optional() }).refine(v => v.active !== v.former)
const safe = new Set([
  'unsupported_version', 'invalid_archive', 'migration_failed', 'compaction_failed',
  'backup_failed', 'restore_failed', 'archive_busy', 'keyring_unavailable',
])
function code(error: unknown, fallback: string) {
  return error instanceof Error && safe.has(error.message) ? error.message : fallback
}

function regular(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('invalid_archive')
  return stat
}

// An automatic pre-upgrade backup records the archive version and the file state it copied.
const automatic = /^FREE-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const upgradeRecord = 'upgrade.json'
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const upgrade = z.strictObject({ version: z.number().int().nonnegative(), source: sha256, archive: sha256 })

function small(file: string, limit: number) {
  const stat = regular(file)
  if (!stat || stat.size > limit) throw Error('invalid_archive')
  return readFileSync(file, 'utf8')
}

function digest(path: string) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024), fd = openSync(path, 'r')
  try {
    for (let n = readSync(fd, buffer); n; n = readSync(fd, buffer)) hash.update(buffer.subarray(0, n))
  } finally { closeSync(fd) }
  return hash.digest('hex')
}

// The database file and its write-ahead log hold the whole state, so equal bytes are an equal archive.
// A checkpoint after an unclean exit changes the bytes but not the content and costs one extra backup.
function fileState(database: string) {
  const wal = regular(database + '-wal')
  return createHash('sha256').update(digest(database) + (wal?.size ? ' ' + digest(database + '-wal') : '')).digest('hex')
}

export function access(
  root: string,
  open: (db: DatabaseSync, profile: string) => Call,
  options?: AccessOptions,
) {
  const marker = join(root, 'selector.json')
  const directory = (token: string) => token === 'original' ? root : join(root, token)
  const removeKeyring = options?.deleteKeyringAccount ?? deleteKeyringAccount
  const createBackup = options?.backup ?? backup
  let current: z.infer<typeof selector> = { active: 'original' }
  let original: string | undefined, db: DatabaseSync | undefined, workspace: Call | undefined
  let error: string | undefined, restart = false, moving = false, exiting = false, closed = false, pending = 0
  let ready: Promise<void> = Promise.resolve()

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
  function openHandle(token: string, mode: 'active' | 'restore' | 'verify' = 'active') {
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
        if (!['pdfs','runs','staging','ingestions'].includes(n) || !lstatSync(path).isDirectory() || readdirSync(path).length)
          throw Error('invalid_archive')
      }
    }
    const handle = new DatabaseSync(path, { readOnly, defensive: true })
    try {
      handle.exec('PRAGMA trusted_schema=OFF')
      if (!readOnly) {
        const populated = handle.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
        if (!populated && !first) throw Error('invalid_archive')
      }
      return { handle, profile, readOnly }
    } catch (reason) { handle.close(); throw reason }
  }

  // Reuse a pre-upgrade backup of the same version and file state only after checking it again:
  // its database against the SHA-256 recorded when it was saved, then every PDF and result it holds.
  function upgradeBackup(version: number, source: string) {
    const parent = dirname(root)
    let names: string[] = []
    try { names = readdirSync(parent) } catch { /* Nothing to reuse. */ }
    for (const name of names) {
      if (!automatic.test(name)) continue
      const folder = join(parent, name), copy = join(folder, 'archive.sqlite')
      try {
        if (!lstatSync(folder).isDirectory()) continue
        const recorded = upgrade.parse(JSON.parse(small(join(folder, upgradeRecord), 512)))
        if (recorded.version !== version || recorded.source !== source) continue
        if (small(join(folder, 'archive.sha256'), 64) !== recorded.archive || !regular(copy) || digest(copy) !== recorded.archive) continue
        const db = new DatabaseSync(copy, { readOnly: true, defensive: true })
        try {
          db.exec('PRAGMA trusted_schema=OFF')
          if (db.prepare('PRAGMA user_version').get()?.user_version !== version) continue
          validate(db, folder)
        } finally { db.close() }
        return true
      } catch { /* Not reusable. The folder stays as it is. */ }
    }
    return false
  }

  function recordUpgradeBackup(folder: string, version: number, source: string) {
    try {
      const archive = small(join(folder, 'archive.sha256'), 64)
      writeFileSync(join(folder, upgradeRecord), JSON.stringify(upgrade.parse({ version, source, archive })),
        { mode: 0o600, flag: 'wx', flush: true })
    } catch { /* The backup is complete. Without the record, a retry makes another one. */ }
  }

  function finalizeConnect(
    handle: DatabaseSync,
    profile: string,
    mode: 'active' | 'restore' | 'verify',
    deletedKeyringAccounts?: ReadonlySet<string>,
  ) {
    try {
      if (mode === 'verify') validate(handle, profile)
      else {
        const version = handle.prepare('PRAGMA user_version').get()?.user_version
        const populated = handle.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
        // A newly restored copy already has a verified backup at its source. A failed upgrade leaves
        // the archive unchanged, so a retry reuses the backup made for the same file state.
        if (mode === 'active' && populated && typeof version === 'number' && version >= 0 && version < CURRENT_VERSION) {
          let source: string | undefined
          try { source = fileState(join(profile, 'archive.sqlite')) } catch { /* Back up without reuse. */ }
          if (!source || !upgradeBackup(version, source)) {
            const destination = join(dirname(root), 'FREE-' + randomUUID())
            createBackup(handle, profile, destination)
            if (source) recordUpgradeBackup(destination, version, source)
          }
        }
        migrate(handle, deletedKeyringAccounts ? { deletedKeyringAccounts } : undefined)
      }
      return handle
    } catch (reason) { handle.close(); throw reason }
  }

  function connect(token: string, mode: 'active' | 'restore' | 'verify' = 'active', deletedKeyringAccounts?: ReadonlySet<string>) {
    const { handle, profile } = openHandle(token, mode)
    return finalizeConnect(handle, profile, mode, deletedKeyringAccounts)
  }

  try {
    original = readSelector()
    if (original !== undefined) {
      const parsed = selector.parse(JSON.parse(original))
      if (JSON.stringify(parsed) !== original) throw Error('invalid_archive')
      current = parsed
    }
    const opened = openHandle(current.active, 'active')
    let pendingKeyring: string[]
    try {
      pendingKeyring = pendingScrubbedKeyringAccounts(opened.handle)
    } catch (reason) {
      opened.handle.close()
      throw reason
    }
    if (pendingKeyring.length === 0) {
      db = finalizeConnect(opened.handle, opened.profile, 'active')
      workspace = open(db, opened.profile)
    } else {
      // Delete remembered OS keychain entries for disallowed auth connections BEFORE backup/migrate
      // modifies SQLite so a locked keychain never orphans credentials (#4).
      opened.handle.close()
      const activeToken = current.active
      ready = (async () => {
        try {
          const deleted = new Set<string>()
          for (const account of new Set(pendingKeyring)) {
            if (closed) return
            try { await removeKeyring(account) }
            catch { throw Error('keyring_unavailable') }
            deleted.add(account)
          }
          if (closed) return
          db = connect(activeToken, 'active', deleted)
          if (closed) {
            db.close()
            db = undefined
            return
          }
          workspace = open(db, directory(activeToken))
        } catch (reason) {
          db?.close()
          db = undefined
          workspace = undefined
          error = code(reason, 'invalid_archive')
        }
      })()
    }
  } catch (reason) {
    db?.close()
    db = undefined
    error = code(reason, 'invalid_archive')
  }

  function outside(path: string, create = false) {
    const external = location(path, create)
    const rel = relative(location(root), external)
    if (!rel.startsWith('..' + sep) && !isAbsolute(rel)) throw Error('invalid_archive')
    return external
  }

  const call: Call = async (method, params) => {
    await ready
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
      if ((method === 'pdf' || method === 'sourcePdfInfo' || method === 'markdown' || method === 'parsedDocument') && readSelector() !== original) throw Error('invalid_archive')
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
        connect(active, 'restore').close()
        // Keep the existing active archive reachable via "Open previous archive" when recovery
        // was caused by a recoverable open block (e.g. locked OS keychain, backup/migration/version block).
        const keepActiveAsFormer =
          Boolean(workspace) ||
          error === 'keyring_unavailable' ||
          error === 'backup_failed' ||
          error === 'migration_failed' ||
          error === 'compaction_failed' ||
          error === 'unsupported_version'
        publish({ active, former: keepActiveAsFormer ? current.active : current.former })
      } else {
        empty.parse(params)
        if (!current.former) throw Error('invalid_archive')
        connect(current.former, 'verify').close()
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
  return {
    call,
    ready,
    close: () => {
      closed = true
      if (db?.isOpen) db.close()
    },
  }
}
