import type { DatabaseSync } from 'node:sqlite'

const states = ['queued', 'running', 'interrupted', 'paused', 'stopped', 'complete', 'failed']
const counts = states.map(s => `count(*) FILTER (WHERE state COLLATE BINARY = ?) AS ${s}`)

export function report(db: DatabaseSync | undefined, status: { restart: boolean; error?: string }): string {
  const system = 'Sistema ' + process.platform + ' ' + process.arch +
    '\nNode ' + process.versions.node + ' · SQLite ' + process.versions.sqlite + '\nArchivio '
  if (status.restart) return system + 'riavvio'
  const recovery = system + 'recupero'
  if (!db) {
    const code = status.error
    return code && ['unsupported_version', 'migration_failed', 'invalid_archive'].includes(code)
      ? recovery + '\nErrore ' + code : recovery
  }

  try {
    // Only numeric aggregates leave SQLite. Any unrecognised state breaks the total.
    const row = db.prepare(`SELECT (SELECT user_version FROM pragma_user_version()) AS schema_version,
      count(*) AS total, ${counts.join(', ')} FROM main.job`).get(...states)
    const values = ['schema_version', ...states].map(key => row?.[key])
    if (!values.every((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return recovery
    const [version, ...jobs] = values
    if (jobs.reduce((sum, n) => sum + n, 0) !== row?.total) return recovery
    return [system + 'pronto', 'Schema ' + version, 'Lavori', ...states.map((s, i) => s + ' ' + jobs[i])].join('\n')
  } catch {
    return recovery
  }
}
