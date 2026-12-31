import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    studioTestRoot: string
  }
}

// Vitest can terminate its workers without running exit handlers, notably on
// Windows. The coordinator owns cleanup even when a test file fails to load.
export default async function studioTestStorage(project: TestProject) {
  const root = await mkdtemp(join(tmpdir(), 'free-studio-test-'))
  const dispose = async () => {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      // Vitest reports teardown failures on stderr but can still exit successfully.
      if (!process.exitCode) process.exitCode = 1
      throw error
    }
  }
  try {
    project.provide('studioTestRoot', root)
    return dispose
  } catch (error) {
    await dispose()
    throw error
  }
}
