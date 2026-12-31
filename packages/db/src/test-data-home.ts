import { isAbsolute, join } from 'node:path'

/**
 * env-paths uses a different data home on each OS. Apply only to the fixture
 * process before it imports the database, which constructs the package store.
 * The runner, browser installer and Docker CLI keep their normal profiles.
 */
export function studioTestHome(root: string, platform = process.platform): NodeJS.ProcessEnv {
  if (!isAbsolute(root)) throw new Error('Studio test storage must use an absolute path.')
  if (platform === 'win32') return { LOCALAPPDATA: root }
  if (platform === 'darwin') return { HOME: root }
  return { XDG_DATA_HOME: root }
}

/**
 * The browser worker needs to seed the same store as Vite without moving
 * Chrome's per-user install or the Docker CLI's configuration. Check this
 * layout against studioDataRoot() in an isolated Studio test on each OS.
 */
export function studioFixtureDirectory(root: string, platform = process.platform): string {
  if (!isAbsolute(root)) throw new Error('Studio test storage must use an absolute path.')
  const name = 'FREE Studio-nodejs'
  if (platform === 'win32') return join(root, name, 'Data')
  if (platform === 'darwin') return join(root, 'Library', 'Application Support', name)
  return join(root, name)
}
