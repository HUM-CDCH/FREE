import { normalizePath, type ViteDevServer } from 'vite'
import { relative } from 'node:path'
import { studioDatabaseUrls } from './config.js'
import { adoptDevelopmentProviders, detachDevelopmentProviders } from './developmentProviders.js'

const RELOAD_COALESCE_MS = 50

// A registered workflow keeps the module instances it was registered from (its
// ports included), and the
// running DBOS the configuration and queues it launched with, so
// recomposition cannot adopt an edit to one of these.
const RESTART_MODULE =
  /(^|\/)(api\/_[a-z_]*_workflow\.ts|api\/_extractions\.ts|server\/(dbos|workflowOutcome|workflows)\.ts|packages\/extraction\/src\/workflows\.ts)$/

// Vite restarts a dev server by configuring the new server, whose host adopts
// the running DBOS, before it closes the old one. Only the newest configured
// host shuts DBOS down, and the record is process-global because each restart
// evaluates this module afresh.
const DBOS_OWNER = Symbol.for('free.studio.dbos.developmentHost')
const developmentProcess = globalThis as { [DBOS_OWNER]?: object }

// Vite owns these runtime instances. Type-only imports keep the SSR contracts in sync.
type StudioDbosModule = typeof import('./dbos.js')
type StudioWorkflowsModule = typeof import('./workflows.js')

export type DevelopmentHost<T> = {
  composition(): Promise<T>
  close(): Promise<void>
}

// Owns process-wide development state: DBOS, launched once per process, the
// currently composed application, and adoption of changes in Vite's SSR
// module graph. The Vite plugin remains only the
// transport/composition adapter.
export async function createDevelopmentHost<T>(
  server: ViteDevServer,
  compose: () => Promise<T>,
): Promise<DevelopmentHost<T>> {
  let dbos: StudioDbosModule | null = null
  let launched: Promise<void> | null = null
  let current: Promise<T> | null = null
  let reload: ReturnType<typeof setTimeout> | null = null

  const reportError = (error: unknown) => {
    server.config.logger.error(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    )
  }

  // Loads the DBOS modules once and launches before the first composition. A
  // failed launch fails that composition, so the dev server does not start.
  const launchDbos = () => {
    launched ??= (async () => {
      if (!server.httpServer) return
      const databaseUrls = studioDatabaseUrls()
      const dbosModule = (await server.ssrLoadModule(
        '/server/dbos.ts',
      )) as StudioDbosModule
      const workflows = (await server.ssrLoadModule(
        '/server/workflows.ts',
      )) as StudioWorkflowsModule
      dbos = dbosModule
      await dbosModule.launchStudioDbos({
        ...databaseUrls,
        register: workflows.registerStudioWorkflows,
        schedule: workflows.applyStudioSchedules,
      })
    })()
    return launched
  }

  const stopDbos = async () => {
    try {
      await dbos?.shutdownStudioDbos()
    } catch (error) {
      reportError(error)
    }
  }

  const composition = () => {
    current ??= launchDbos()
      .then(compose)
      .catch((error) => {
        // A module that failed to evaluate must not become permanent: the next
        // request or file change gets another composition attempt.
        current = null
        throw error
      })
    return current
  }

  const scheduleRecomposition = (file: string) => {
    const ssr = server.environments.ssr.moduleGraph
    const changed = normalizePath(file)
    if (!ssr.getModulesByFile(changed)) return
    if (RESTART_MODULE.test(changed))
      server.config.logger.warn(
        'A DBOS workflow module changed: restart Studio to run the new workflow code (Compose restarts it on every server edit).',
      )
    ssr.onFileChange(changed)
    current = null
    if (reload) clearTimeout(reload)
    reload = setTimeout(() => {
      reload = null
      composition()
        .then(() =>
          server.config.logger.info(
            `server reloaded ${relative(server.config.root, changed)}`,
            { timestamp: true },
          ),
        )
        .catch(reportError)
    }, RELOAD_COALESCE_MS)
  }

  const recompose = (file: string) => {
    try {
      scheduleRecomposition(file)
    } catch (error) {
      reportError(error)
    }
  }
  server.watcher.on('change', recompose)
  server.watcher.on('unlink', recompose)
  const host = {}
  // DBOS recovery can resolve a model before the first request. A replacement
  // server adopts the same providers, including those held by old workflows.
  const providers = server.httpServer ? adoptDevelopmentProviders() : undefined
  if (providers?.stopping) {
    await providers.stopping
    throw new Error('The development server is shutting down.')
  }
  if (providers) developmentProcess[DBOS_OWNER] ??= host
  const stop = async () => {
    if (!providers) return
    try {
      await stopDbos()
      await Promise.all([...providers.active].map(async (provider) => {
        try {
          await provider.close()
        } catch (error) {
          reportError(error)
        }
      }))
    } finally {
      providers.active.clear()
      detachDevelopmentProviders(providers)
    }
  }
  const close = () => {
    if (reload) clearTimeout(reload)
    if (!providers) return Promise.resolve()
    // SIGTERM may reach both Vite servers during restart. Either one's
    // listener can exit the process, so both must wait for the same cleanup.
    if (providers.stopping) return providers.stopping
    if (developmentProcess[DBOS_OWNER] !== host) return Promise.resolve()
    delete developmentProcess[DBOS_OWNER]
    providers.stopping = Promise.resolve().then(stop)
    return providers.stopping
  }
  server.httpServer?.once('close', () => { void close() })

  // A failed restart leaves DBOS and the providers with the running server.
  try {
    await composition()
  } catch (error) {
    await close()
    throw error
  }
  if (providers && !providers.stopping) developmentProcess[DBOS_OWNER] = host
  return { composition, close }
}
