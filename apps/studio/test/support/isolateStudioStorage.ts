import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { studioTestHome } from 'db/test-data-home'
import { inject } from 'vitest'

// Set the platform data home before any test imports the database package.
const root = mkdtempSync(join(inject('studioTestRoot'), 'worker-'))
delete process.env.FREE_SOURCE_INBOX
Object.assign(process.env, studioTestHome(root))
