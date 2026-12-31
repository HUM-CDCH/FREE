import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { studioTestHome } from './test-data-home.js'

// A project deletion can remove packages from the default store even when the
// test supplied its own writer. Isolate that store in each Node or Vitest fork.
if ((isMainThread && process.env.NODE_TEST_CONTEXT) || process.env.VITEST) {
  const root = mkdtempSync(join(tmpdir(), 'free-studio-test-'))
  delete process.env.FREE_SOURCE_INBOX
  Object.assign(process.env, studioTestHome(root))
  process.once('exit', () => rmSync(root, { force: true, recursive: true }))
}
