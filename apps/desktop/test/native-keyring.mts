// Opt-in T8. Uses only newly generated, test-specific entries, deleted on exit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Queue } from '../src/queue.ts'
import { Connections } from '../src/connections.ts'

const [directory, profile] = process.argv.slice(2)
function open(root: string, user: string) {
  const db = new DatabaseSync(join(root, 'test.sqlite'))
  const connections = new Connections(new Queue(db), user)
  return { db, connections }
}
if (directory) {
  const { db, connections } = open(directory, profile)
  const expected = readFileSync(0, 'utf8')
  const session = connections.current('chat')!
  const remembered = connections.current('extract')!
  await assert.rejects(connections.load(session), /credential_missing/)
  assert.ok((await connections.load(remembered)).apiKey === expected)
  await assert.rejects(connections.load({ ...remembered, baseUrl: 'https://other.invalid/v1' }))
  await connections.forget(remembered.id)
  await assert.rejects(connections.load(remembered))
  db.close()
} else {
  const root = mkdtempSync(join(tmpdir(), 'free-keyring-'))
  const user = randomUUID(),
    apiKey = 'test-' + randomUUID()
  const { db, connections } = open(root, user)
  try {
    assert.equal(await connections.availability(), 'available')
    const spec = {
      provider: 'openai-compatible' as const,
      model: 'test',
      baseUrl: 'https://example.invalid/v1',
      apiKey,
    }
    const session = await connections.add(spec)
    const remembered = await connections.add({ ...spec, remember: true })
    connections.assign({ chat: session.id, extract: remembered.id })
    db.close()
    const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), root, user], {
      input: apiKey,
    })
    assert.equal(result.status, 0, 'Keyring verification in new process failed')
    for (const name of readdirSync(root)) assert.ok(!readFileSync(join(root, name)).includes(apiKey))
    console.log('T8 session, remember, restart, URL binding and forget passed')
  } finally {
    if (db.isOpen) db.close()
    const { db: fresh, connections: saved } = open(root, user)
    for (const t of saved.list()) await saved.forget(t.id)
    fresh.close()
    rmSync(root, { recursive: true, force: true })
  }
}
