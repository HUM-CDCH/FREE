import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, loadEnv, normalizePath, type Plugin } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentDevelopmentProviders } from './server/developmentProviders.js'
import studioConfig, {
  apiFunctions,
  developmentStudioOrigin,
  localHttps,
  pdfjsWasmAssets,
} from './vite.config.js'

const temporaryDirectories: string[] = []
const closeTestServers: Array<() => void> = []

vi.mock('vite', async (importOriginal) => {
  const vite = await importOriginal<typeof import('vite')>()
  return { ...vite, loadEnv: vi.fn(vite.loadEnv) }
})

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, cpSync: vi.fn(fs.cpSync), renameSync: vi.fn(fs.renameSync) }
})

it.each(['serve', 'build'] as const)('resolves %s config without copying assets', async (command) => {
  vi.stubEnv('VITEST', undefined)
  vi.mocked(cpSync).mockClear()
  await studioConfig({ command, mode: 'development' })
  expect(cpSync).not.toHaveBeenCalled()
})

it('keeps absent host database URLs unset when the root environment has no values', async () => {
  vi.stubEnv('DATABASE_URL', undefined)
  vi.stubEnv('FREE_KEI_QUEUE_DATABASE_URL', undefined)
  vi.mocked(loadEnv).mockReturnValueOnce({}).mockReturnValueOnce({})
  await studioConfig({ command: 'serve', mode: 'development' })
  expect(process.env.DATABASE_URL).toBeUndefined()
  expect(process.env.FREE_KEI_QUEUE_DATABASE_URL).toBeUndefined()
})

describe('PDF.js assets', () => {
  function fixture() {
    const root = temporaryDirectory()
    const source = join(root, 'node_modules/pdfjs-dist/wasm')
    const destination = join(root, 'public/assets/pdfjs-wasm')
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, 'decoder.wasm'), 'decoder')
    return { root, source, destination }
  }

  it('serves the decoder from the public URL on first startup', async () => {
    const { root } = fixture()
    mkdirSync(join(root, 'public'))
    writeFileSync(join(root, 'index.html'), '<html>Studio</html>')
    const server = await createServer({
      root,
      base: '/free/',
      configFile: false,
      plugins: [pdfjsWasmAssets('serve', root)],
      server: { middlewareMode: true, watch: null, ws: false },
    })
    const httpServer = createHttpServer(server.middlewares)
    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const address = httpServer.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
      const response = await fetch(`http://127.0.0.1:${address.port}/free/assets/pdfjs-wasm/decoder.wasm`)
      expect(response.headers.get('content-type')).toBe('application/wasm')
      expect(await response.text()).toBe('decoder')
    } finally {
      httpServer.close()
      await server.close()
    }
  })

  it('copies at server startup and leaves existing assets untouched', () => {
    const { root, destination } = fixture()
    expect(existsSync(destination)).toBe(false)
    prepareDecoderAssets(root)
    expect(readFileSync(join(destination, 'decoder.wasm'), 'utf8')).toBe('decoder')
    vi.mocked(cpSync).mockClear()
    prepareDecoderAssets(root)
    expect(cpSync).not.toHaveBeenCalled()
  })

  it('copies at build start', async () => {
    const { root, destination } = fixture()
    const hook = pdfjsWasmAssets('build', root).buildStart
    if (typeof hook !== 'function') throw new Error('Expected buildStart hook')
    await hook.call({} as never, {} as never)
    expect(readFileSync(join(destination, 'decoder.wasm'), 'utf8')).toBe('decoder')
  })

  it('does not write when the install is missing', () => {
    const root = temporaryDirectory()
    prepareDecoderAssets(root)
    expect(readdirSync(root)).toEqual([])
  })

  it('accepts another process publishing first and removes its temporary copy', () => {
    const { root, source, destination } = fixture()
    vi.mocked(renameSync).mockImplementationOnce(() => {
      cpSync(source, destination, { recursive: true })
      throw Object.assign(new Error('Already published'), { code: 'EEXIST' })
    })
    prepareDecoderAssets(root)
    expect(readdirSync(join(root, 'public/assets'))).toEqual(['pdfjs-wasm'])
    expect(readFileSync(join(destination, 'decoder.wasm'), 'utf8')).toBe('decoder')
  })

  it('propagates copy failures without publishing partial assets', () => {
    const { root, destination } = fixture()
    vi.mocked(cpSync).mockImplementationOnce(() => { throw new Error('Copy failed') })
    expect(() => prepareDecoderAssets(root)).toThrow('Copy failed')
    expect(existsSync(destination)).toBe(false)
    expect(readdirSync(join(root, 'public/assets'))).toEqual([])
  })

  it('omits asset preparation under Vitest', async () => {
    vi.stubEnv('VITEST', 'true')
    const config = await studioConfig({ command: 'serve', mode: 'test' })
    expect(config.plugins).not.toContainEqual(expect.objectContaining({ name: 'free-pdfjs-wasm' }))
  })
})

function prepareDecoderAssets(root: string) {
  const hook = pdfjsWasmAssets('serve', root).config
  if (typeof hook !== 'function') throw new Error('Expected config hook')
  return hook.call({} as never, {}, { command: 'serve', mode: 'development' })
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'free-studio-vite-'))
  temporaryDirectories.push(directory)
  return directory
}

// The composition consults process.env before any .env file, so a shell that
// exported the repository .env would otherwise steer these tests.
const AMBIENT_STUDIO_ENVIRONMENT = [
  'STUDIO_ORIGIN',
  'STUDIO_BASE_PATH',
  'FREE_SESSION_SECRET',
  'FREE_ENTRA_REAL',
  'FREE_ENTRA_MOCK_BROWSER_ISSUER',
]

// A synthetic URL: the stubbed DBOS module never connects to it.
const DEVELOPMENT_DATABASE_URL =
  'postgresql://postgres@127.0.0.1:5432/free_test_development_host'
const DEVELOPMENT_QUEUE_URL =
  'postgresql://free_kei_queue@127.0.0.1:5432/free_test_development_host'

beforeEach(() => {
  for (const name of AMBIENT_STUDIO_ENVIRONMENT) vi.stubEnv(name, undefined)
  vi.stubEnv('FREE_ENTRA_MOCK_ISSUER', 'http://mock-oidc:8080/dev')
  vi.stubEnv('DATABASE_URL', DEVELOPMENT_DATABASE_URL)
  vi.stubEnv('FREE_KEI_QUEUE_DATABASE_URL', DEVELOPMENT_QUEUE_URL)
})

afterEach(async () => {
  vi.useRealTimers()
  try {
    for (const close of closeTestServers.splice(0)) close()
    await vi.waitFor(() => expect(currentDevelopmentProviders()).toBeUndefined(), { interval: 5 })
  } finally {
    vi.unstubAllEnvs()
    for (const directory of temporaryDirectories.splice(0))
      rmSync(directory, { recursive: true, force: true })
  }
})

type StudioDbosModule = {
  launchStudioDbos: ReturnType<typeof vi.fn>
  shutdownStudioDbos: ReturnType<typeof vi.fn>
}

function studioDbosModule(): StudioDbosModule {
  return {
    launchStudioDbos: vi.fn(async () => ({})),
    shutdownStudioDbos: vi.fn(async () => undefined),
  }
}

// One fake Vite development server: the SSR loader under test, the watcher it
// subscribes to, and the SSR module graph that decides whether a changed file
// is server code. It serves the DBOS modules itself, so every composition runs
// after a (stubbed) launch as it does in development.
function developmentServer(options: {
  mode?: string
  server?: Record<string, unknown>
  httpServer?: boolean
  dbos?: StudioDbosModule
  ssrLoadModule: (path: string) => Promise<Record<string, unknown>>
}) {
  const watched = new Map<string, (file: string) => void>()
  const httpServerListeners = new Map<string, () => void>()
  const closeHttpServer = () => httpServerListeners.get('close')?.()
  closeTestServers.push(closeHttpServer)
  const close = vi.fn(async () => undefined)
  const serverModules = new Set<string>()
  const onFileChange = vi.fn()
  const use = vi.fn()
  const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() }
  const dbos = options.dbos ?? studioDbosModule()
  const workflows = { registerStudioWorkflows: vi.fn(), applyStudioSchedules: vi.fn(async () => undefined) }
  const ssrLoadModule = vi.fn(async (path: string) => {
    if (path === '/server/dbos.ts') return dbos
    if (path === '/server/workflows.ts') return workflows
    return options.ssrLoadModule(path)
  })
  return {
    serverModules,
    onFileChange,
    ssrLoadModule,
    logger,
    dbos,
    workflows,
    loaded: (path: string) =>
      ssrLoadModule.mock.calls.filter(([loaded]) => loaded === path).length,
    change: (file: string) => watched.get('change')?.(file),
    close,
    closeHttpServer,
    middleware: () =>
      use.mock.calls[0]![0] as (
        request: IncomingMessage,
        response: ServerResponse,
        next: (error?: Error) => void,
      ) => Promise<void>,
    server: {
      close,
      config: {
        mode: options.mode ?? 'development',
        root: temporaryDirectory(),
        server: options.server ?? { https: false },
        logger,
      },
      httpServer:
        options.httpServer === false
          ? undefined
          : {
              once: (event: string, listener: () => void) => {
                httpServerListeners.set(event, listener)
              },
            },
      middlewares: { use },
      ssrLoadModule,
      watcher: {
        on: (event: string, listener: (file: string) => void) => {
          watched.set(event, listener)
        },
      },
      environments: {
        ssr: {
          moduleGraph: {
            getModulesByFile: (file: string) =>
              serverModules.has(file) ? new Set([{ file }]) : undefined,
            onFileChange,
          },
        },
      },
    } as never,
  }
}

function studioModules(parts: {
  createStudioApp: (options: Record<string, unknown>) => Promise<unknown>
  viteClientFallback?: () => Response
  handleStudioNodeRequest?: () => Promise<boolean>
}) {
  return async () => ({
    createStudioApp: parts.createStudioApp,
    viteClientFallback: parts.viteClientFallback ?? vi.fn(),
    handleStudioNodeRequest: parts.handleStudioNodeRequest ?? vi.fn(),
  })
}

function configureServerHook(plugin: Plugin) {
  if (typeof plugin.configureServer !== 'function')
    throw new Error('Expected a Vite configureServer hook.')
  return plugin.configureServer.bind({} as never)
}

describe('Vite Hono integration', () => {
  async function createSsrFixture() {
    const dbos = studioDbosModule()
    const stub = developmentServer({
      dbos,
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })
    // Exercise Vite's own closeBundle and SSR loader. No database or model call.
    const server = await createServer({
      configFile: false, publicDir: false, envFile: false,
      root: import.meta.dirname, cacheDir: temporaryDirectory(),
      server: { host: '127.0.0.1', watch: null, ws: false, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [{
        name: 'stub-studio-composition', enforce: 'pre',
        configureServer(vite) {
          const load = vite.ssrLoadModule.bind(vite)
          vite.ssrLoadModule = (path, ...args) => path.startsWith('/server/')
            ? stub.ssrLoadModule(path)
            : load(path, ...args)
        },
      }, apiFunctions('/')],
    })
    return { server, dbos }
  }

  it('keeps key handoffs, logout and rotation in sync with already registered workflows on SSR reload', async () => {
    const { server } = await createSsrFixture()
    const account = 'researcher'
    const address = { provider: 'openai-compatible', baseUrl: 'https://model.example/v1' } as const
    const connection = { id: 'connection', ...address }
    const loadKeys = async () =>
      await server.ssrLoadModule('/api/_model_keys.ts') as typeof import('./api/_model_keys.js')
    try {
      const first = await loadKeys()
      const workflow = first.studioProcess
      const old = workflow.keys.handoff(account)
      workflow.keys.put(account, connection.id, address, 'first')
      server.environments.ssr.moduleGraph.onFileChange(normalizePath(join(import.meta.dirname, 'shared/modelKeys.contract.ts')))
      const second = await loadKeys()
      expect(second).not.toBe(first)
      const http = second.studioProcess
      http.keys.forgetAccount(account)
      expect(workflow.keys.read(account, connection)).toBeNull()
      expect(old.put(connection.id, address, 'late')).toBe(false)
      expect(http).toBe(workflow)

      const waiting = workflow.keys.wait(account, connection, undefined, 1_000)
      http.keys.put(account, connection.id, address, 'replacement')
      expect(await waiting).toBe('replacement')
      server.environments.ssr.moduleGraph.onFileChange(normalizePath(join(import.meta.dirname, 'api/_model_keys.ts')))
      const third = await loadKeys()
      expect(third).not.toBe(second)
      expect(third.studioProcess).toBe(workflow)
      third.studioProcess.keys.remove(account, connection.id)
      expect(workflow.keys.read(account, connection)).toBeNull()
      const pending = http.keys.handoff(account)
      http.keys.put(account, connection.id, address, 'last')
      await server.close()
      expect(workflow.keys.read(account, connection)).toBeNull()
      expect(pending.put(connection.id, address, 'after shutdown')).toBe(false)
    } finally {
      await server.close()
    }
  }, 20_000)

  it('awaits the real SSR Codex provider when Vite closes, even before listen', async () => {
    const { server, dbos } = await createSsrFixture()
    const gate = Promise.withResolvers<void>()
    let provider: typeof import('./api/_provider.js') | undefined
    try {
      provider = await server.ssrLoadModule('/api/_provider.ts') as typeof import('./api/_provider.js')
      const close = provider.closeProviderRuntime
      const closing = vi.spyOn(provider.providerRuntime, 'close').mockImplementation(async () => {
        await gate.promise
        await close()
      })
      const resolveTarget = () => provider!.providerTable['codex-cli'].createModel({
        id: 'test', name: 'Codex', provider: 'codex-cli', baseUrl: null, hasKey: false,
      }, 'manual/model')
      resolveTarget()
      let done = false
      const stopped = server.close().then(() => { done = true })
      await vi.waitFor(() => expect(closing).toHaveBeenCalledOnce())
      expect(dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
      expect(done).toBe(false)
      expect(resolveTarget).toThrow(/shutting down/)
      gate.resolve()
      await stopped
      expect(resolveTarget).toThrow(/shutting down/)
      expect(closing).toHaveBeenCalledOnce()
    } finally {
      gate.resolve()
      await server.close()
      await provider?.closeProviderRuntime()
    }
  }, 20_000)

  it.each([
    {
      reason: 'noncanonical base64',
      value: Buffer.alloc(32, 11).toString('base64').slice(0, -1),
      error: /canonical base64/,
    },
    {
      reason: 'a decoded value below 32 bytes',
      value: Buffer.alloc(31, 11).toString('base64'),
      error: /at least 32 bytes/,
    },
  ])(
    'rejects a configured session secret with $reason',
    async ({ value, error }) => {
      vi.stubEnv('FREE_SESSION_SECRET', value)
      const createStudioApp = vi.fn(async () => ({}))
      const development = developmentServer({
        ssrLoadModule: studioModules({ createStudioApp }),
      })

      await expect(
        configureServerHook(apiFunctions('/'))(development.server),
      ).rejects.toThrow(error)
      expect(createStudioApp).not.toHaveBeenCalled()
    },
  )

  it.each([32, 33])(
    'accepts a configured session secret of %i bytes',
    async (byteLength) => {
      const secret = Buffer.alloc(byteLength, 11)
      vi.stubEnv('FREE_SESSION_SECRET', secret.toString('base64'))
      const createStudioApp = vi.fn(async () => ({}))
      const development = developmentServer({
        ssrLoadModule: studioModules({ createStudioApp }),
      })

      await configureServerHook(apiFunctions('/'))(development.server)

      expect(createStudioApp).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionSecret: new Uint8Array(secret),
        }),
      )
    },
  )

  it('loads /server/dbos.ts and /server/workflows.ts once and launches DBOS before the first composition', async () => {
    const order: string[] = []
    const dbos = studioDbosModule()
    dbos.launchStudioDbos.mockImplementation(async () => {
      await Promise.resolve()
      order.push('dbos launched')
      return {}
    })
    const createStudioApp = vi.fn(async () => {
      order.push('composed')
      return {}
    })
    const development = developmentServer({
      dbos,
      ssrLoadModule: studioModules({ createStudioApp }),
    })

    await configureServerHook(apiFunctions('/free'))(development.server)
    await development.middleware()(
      {} as IncomingMessage,
      {} as ServerResponse,
      vi.fn(),
    )

    expect(development.loaded('/server/dbos.ts')).toBe(1)
    expect(development.loaded('/server/workflows.ts')).toBe(1)
    expect(dbos.launchStudioDbos).toHaveBeenCalledOnce()
    expect(dbos.launchStudioDbos).toHaveBeenCalledWith({
      databaseUrl: DEVELOPMENT_DATABASE_URL,
      keiDatabaseUrl: DEVELOPMENT_QUEUE_URL,
      register: development.workflows.registerStudioWorkflows,
      schedule: development.workflows.applyStudioSchedules,
    })
    expect(order).toEqual(['dbos launched', 'composed'])
  })

  it('loads one shared application root and delegates every request to it', async () => {
    const app = {}
    const clientFallback = vi.fn(() => new Response(null))
    const createStudioApp = vi.fn<(options: Record<string, unknown>) => Promise<unknown>>(async () => app)
    const handleStudioNodeRequest = vi.fn(async () => true)
    const development = developmentServer({
      ssrLoadModule: studioModules({
        createStudioApp,
        viteClientFallback: clientFallback,
        handleStudioNodeRequest,
      }),
    })
    const plugin = apiFunctions('/free')

    await configureServerHook(plugin)(development.server)
    expect(development.ssrLoadModule).toHaveBeenCalledWith('/server/app.ts')
    expect(createStudioApp).toHaveBeenCalledWith(expect.objectContaining({
      studioOrigin: 'http://127.0.0.1:5173',
      basePath: '/free',
      sessionSecret: expect.any(Uint8Array),
      identityProvider: expect.objectContaining({
        authorizationUrl: expect.any(Function),
        redeemAuthorizationCode: expect.any(Function),
        logoutUrl: expect.any(Function),
      }),
      clientHandler: clientFallback,
      viteDevelopmentAssets: true,
    }))
    const identityProvider = createStudioApp.mock.calls[0][0]
      .identityProvider as {
        authorizationUrl(input: {
          redirectUri: string
          state: string
          nonce: string
          codeChallenge: string
        }): Promise<string>
      }
    await expect(
      identityProvider.authorizationUrl({
        redirectUri: 'http://127.0.0.1:5173/free/auth/callback',
        state: 'state',
        nonce: 'nonce',
        codeChallenge: 'challenge',
      }),
    ).resolves.toMatch(/^http:\/\/mock-oidc:8080\/dev\/authorize\?/)

    const middleware = development.middleware()
    const request = {} as IncomingMessage
    const response = {} as ServerResponse
    const next = vi.fn()
    await middleware(request, response, next)
    expect(handleStudioNodeRequest).toHaveBeenCalledWith(
      app,
      'http://127.0.0.1:5173',
      request,
      response,
    )
    expect(next).not.toHaveBeenCalled()

    handleStudioNodeRequest.mockResolvedValueOnce(false)
    await middleware(request, response, next)
    expect(next).toHaveBeenCalledOnce()
  })

  it('recomposes the application after a server module changes without launching DBOS again', async () => {
    vi.useFakeTimers()
    const apps = [{ generation: 1 }, { generation: 2 }]
    const createStudioApp = vi.fn(async () => apps[createStudioApp.mock.calls.length - 1])
    const handleStudioNodeRequest = vi.fn(async () => true)
    const development = developmentServer({
      ssrLoadModule: studioModules({
        createStudioApp,
        handleStudioNodeRequest,
      }),
    })
    development.serverModules.add('/workspace/apps/studio/server/app.ts')
    const plugin = apiFunctions('/free')

    await configureServerHook(plugin)(development.server)
    expect(createStudioApp).toHaveBeenCalledOnce()

    // A client module is not part of the server graph, so it recomposes nothing.
    development.change('/workspace/apps/studio/src/App.tsx')
    await vi.advanceTimersByTimeAsync(100)
    expect(createStudioApp).toHaveBeenCalledOnce()
    expect(development.onFileChange).not.toHaveBeenCalled()

    development.change('/workspace/apps/studio/server/app.ts')
    await vi.advanceTimersByTimeAsync(100)
    expect(development.onFileChange).toHaveBeenCalledWith(
      '/workspace/apps/studio/server/app.ts',
    )
    expect(createStudioApp).toHaveBeenCalledTimes(2)
    expect(development.logger.info).toHaveBeenCalledWith(
      expect.stringContaining('server reloaded'),
      { timestamp: true },
    )

    // The recomposed application, not the replaced one, serves the next request.
    const next = vi.fn()
    await development.middleware()(
      {} as IncomingMessage,
      {} as ServerResponse,
      next,
    )
    expect(handleStudioNodeRequest).toHaveBeenCalledWith(
      apps[1],
      'http://127.0.0.1:5173',
      expect.anything(),
      expect.anything(),
    )
    expect(createStudioApp).toHaveBeenCalledTimes(2)
    // DBOS launches once per process: recomposition re-evaluates handlers only.
    expect(development.loaded('/server/dbos.ts')).toBe(1)
    expect(development.loaded('/server/workflows.ts')).toBe(1)
    expect(development.dbos.launchStudioDbos).toHaveBeenCalledOnce()
    expect(development.dbos.shutdownStudioDbos).not.toHaveBeenCalled()
    expect(development.logger.warn).not.toHaveBeenCalled()
  })

  it('logs a restart hint once when a workflow module changes', async () => {
    vi.useFakeTimers()
    const createStudioApp = vi.fn(async () => ({}))
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp }),
    })
    const workflowModule =
      '/workspace/apps/studio/api/_ingestion_workflow.ts'
    development.serverModules.add(workflowModule)
    development.serverModules.add('/workspace/apps/studio/server/app.ts')

    await configureServerHook(apiFunctions('/free'))(development.server)
    development.change(workflowModule)
    await vi.advanceTimersByTimeAsync(100)

    expect(development.logger.warn).toHaveBeenCalledOnce()
    expect(development.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('restart Studio'),
    )
    // The handlers still recompose; only the registered workflow code is stale.
    expect(createStudioApp).toHaveBeenCalledTimes(2)

    development.change('/workspace/apps/studio/server/app.ts')
    await vi.advanceTimersByTimeAsync(100)
    expect(development.logger.warn).toHaveBeenCalledOnce()
    expect(development.dbos.launchStudioDbos).toHaveBeenCalledOnce()

    // The running DBOS keeps the configuration and queues it launched with.
    const dbosModule = '/workspace/apps/studio/server/dbos.ts'
    development.serverModules.add(dbosModule)
    development.change(dbosModule)
    await vi.advanceTimersByTimeAsync(100)
    expect(development.logger.warn).toHaveBeenCalledTimes(2)
    expect(development.logger.warn).toHaveBeenLastCalledWith(
      expect.stringContaining('restart Studio'),
    )

    // runExtraction was registered with the ports this module built.
    const portsModule = '/workspace/apps/studio/api/_extractions.ts'
    development.serverModules.add(portsModule)
    development.change(portsModule)
    await vi.advanceTimersByTimeAsync(100)
    expect(development.logger.warn).toHaveBeenCalledTimes(3)

    // Both handlers and registered workflows keep the original model key cache.
    for (const file of ['api/_model_keys.ts', 'shared/modelKeys.contract.ts']) {
      const keysModule = `/workspace/apps/studio/${file}`
      development.serverModules.add(keysModule)
      development.change(keysModule)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(development.logger.warn).toHaveBeenCalledTimes(5)
  })

  it('a restarted dev server adopts the running DBOS, and closing the server it replaced leaves DBOS running', async () => {
    // Vite restarts by configuring the new server before it closes the old one.
    const dbos = studioDbosModule()
    const replaced = developmentServer({
      dbos,
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })
    await configureServerHook(apiFunctions('/free'))(replaced.server)
    const previous = { close: vi.fn(async () => undefined) }
    const providers = currentDevelopmentProviders()!
    providers.active.add(previous)
    const restarted = developmentServer({
      dbos,
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })
    await configureServerHook(apiFunctions('/free'))(restarted.server)
    expect(currentDevelopmentProviders()).toBe(providers)
    const latest = { close: vi.fn(async () => undefined) }
    providers.active.add(latest)

    replaced.closeHttpServer()
    await new Promise((resolve) => setImmediate(resolve))
    expect(dbos.shutdownStudioDbos).not.toHaveBeenCalled()

    expect(previous.close).not.toHaveBeenCalled()
    expect(latest.close).not.toHaveBeenCalled()
    restarted.closeHttpServer()
    await vi.waitFor(() => expect(currentDevelopmentProviders()).toBeUndefined())
    expect(dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
    expect(previous.close).toHaveBeenCalledOnce()
    expect(latest.close).toHaveBeenCalledOnce()
  })

  it('a restart that fails to configure leaves DBOS to the server that keeps running', async () => {
    const dbos = studioDbosModule()
    const running = developmentServer({
      dbos,
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })
    await configureServerHook(apiFunctions('/free'))(running.server)
    const retained = { close: vi.fn(async () => undefined) }
    currentDevelopmentProviders()!.active.add(retained)
    const failed = developmentServer({
      dbos,
      ssrLoadModule: studioModules({
        createStudioApp: vi.fn(async () => {
          throw new Error('Unexpected token')
        }),
      }),
    })
    await expect(
      configureServerHook(apiFunctions('/free'))(failed.server),
    ).rejects.toThrow('Unexpected token')

    expect(failed.close).toHaveBeenCalledOnce()
    expect(running.close).not.toHaveBeenCalled()
    expect(retained.close).not.toHaveBeenCalled()
    running.closeHttpServer()
    await vi.waitFor(() => expect(retained.close).toHaveBeenCalledOnce())
    expect(dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
  })

  it.each([true, false])('both hosts await the same shutdown during restart (composition succeeds: %s)', async (succeeds) => {
    const dbos = studioDbosModule()
    const original = developmentServer({
      dbos, ssrLoadModule: studioModules({ createStudioApp: async () => ({}) }),
    })
    await configureServerHook(apiFunctions('/free'))(original.server)
    const stopping = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const provider = { close: vi.fn(async () => {
      stopping.resolve()
      await release.promise
    }) }
    currentDevelopmentProviders()!.active.add(provider)
    const composing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const replacement = developmentServer({
      dbos, ssrLoadModule: studioModules({ createStudioApp: async () => {
        composing.resolve()
        await resume.promise
        if (!succeeds) throw new Error('incomplete restart')
        return {}
      } }),
    })
    const plugin = apiFunctions('/free')
    const started = Promise.resolve(configureServerHook(plugin)(replacement.server)).then(
      () => true,
      (error: Error) => { expect(error.message).toBe('incomplete restart'); return false },
    )
    await composing.promise
    original.closeHttpServer()
    await stopping.promise
    const { environments } = replacement.server as { environments: { ssr: object } }
    if (typeof plugin.closeBundle !== 'function') throw new Error('Expected a closeBundle hook.')
    let finished = false
    const closed = Promise.resolve(plugin.closeBundle.call({ environment: environments.ssr } as never))
      .then(() => { finished = true })
    resume.resolve()
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(finished).toBe(false)
    } finally {
      release.resolve()
      await closed
    }
    expect(await started).toBe(succeeds)
    expect(dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
    expect(provider.close).toHaveBeenCalledOnce()
  })

  it('cleans up a provider acquired before the first composition fails', async () => {
    expect(currentDevelopmentProviders()).toBeUndefined()
    const provider = { close: vi.fn(async () => undefined) }
    const failed = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp: async () => {
        currentDevelopmentProviders()!.active.add(provider)
        throw new Error('incomplete startup')
      } }),
    })
    await expect(configureServerHook(apiFunctions('/free'))(failed.server)).rejects.toThrow('incomplete startup')
    expect(failed.dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
    expect(provider.close).toHaveBeenCalledOnce()
    expect(failed.close).toHaveBeenCalledOnce()
    expect(currentDevelopmentProviders()).toBeUndefined()
  })

  it('awaits shutdown requested while the first composition is still loading', async () => {
    const composing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const provider = { close: vi.fn(async () => undefined) }
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp: async () => {
        currentDevelopmentProviders()!.active.add(provider)
        composing.resolve()
        await resume.promise
        return {}
      } }),
    })
    const plugin = apiFunctions('/free')
    const pending = configureServerHook(plugin)(development.server)
    await composing.promise
    const { environments } = development.server as { environments: { ssr: object } }
    if (typeof plugin.closeBundle !== 'function') throw new Error('Expected a closeBundle hook.')
    const closing = plugin.closeBundle.call({ environment: environments.ssr } as never)
    resume.resolve()
    await pending
    await closing
    expect(development.dbos.shutdownStudioDbos).toHaveBeenCalledOnce()
    expect(provider.close).toHaveBeenCalledOnce()
  })

  it('closes providers acquired during recovery and recomposition even if another shutdown fails', async () => {
    const dbos = studioDbosModule()
    const first = { close: vi.fn(async () => { throw new Error('first provider failed') }) }
    const second = { close: vi.fn(async () => undefined) }
    dbos.launchStudioDbos.mockImplementation(async () => currentDevelopmentProviders()!.active.add(first))
    dbos.shutdownStudioDbos.mockRejectedValueOnce(new Error('DBOS shutdown failed'))
    const compose = vi.fn(async () => ({}))
    const server = developmentServer({ dbos, ssrLoadModule: studioModules({ createStudioApp: compose }) })
    await configureServerHook(apiFunctions('/free'))(server.server)
    const path = '/workspace/apps/studio/server/app.ts'
    server.serverModules.add(path)
    server.change(path)
    await vi.waitFor(() => expect(compose).toHaveBeenCalledTimes(2))
    expect(first.close).not.toHaveBeenCalled()
    currentDevelopmentProviders()!.active.add(second)
    server.closeHttpServer()
    await vi.waitFor(() => expect(currentDevelopmentProviders()).toBeUndefined())
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledOnce()
    expect(server.logger.error).toHaveBeenCalledWith(expect.stringContaining('first provider failed'))
    expect(server.logger.error).toHaveBeenCalledWith(expect.stringContaining('DBOS shutdown failed'))
  })

  it('shuts DBOS down when the HTTP server closes', async () => {
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })

    await configureServerHook(apiFunctions('/free'))(development.server)
    expect(development.dbos.shutdownStudioDbos).not.toHaveBeenCalled()
    development.closeHttpServer()

    await vi.waitFor(() =>
      expect(development.dbos.shutdownStudioDbos).toHaveBeenCalledOnce(),
    )
    expect(development.logger.error).not.toHaveBeenCalled()
  })

  it.each([
    ['DATABASE_URL', "DATABASE_URL must name Studio's database."],
    ['FREE_KEI_QUEUE_DATABASE_URL', "FREE_KEI_QUEUE_DATABASE_URL must name Studio's Parsing Service queue connection."],
  ])('fails startup without %s', async (name, message) => {
    vi.stubEnv(name, undefined)
    const createStudioApp = vi.fn(async () => ({}))
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp }),
    })

    await expect(
      configureServerHook(apiFunctions('/free'))(development.server),
    ).rejects.toThrow(message)
    expect(development.dbos.launchStudioDbos).not.toHaveBeenCalled()
    expect(createStudioApp).not.toHaveBeenCalled()
  })

  it('recomposes after a server module fails to evaluate', async () => {
    vi.useFakeTimers()
    const createStudioApp = vi.fn(async () => ({}))
    let broken = false
    const development = developmentServer({
      ssrLoadModule: async () => {
        if (broken) throw new Error('Unexpected token')
        return {
          createStudioApp,
          viteClientFallback: vi.fn(),
          handleStudioNodeRequest: vi.fn(async () => true),
        }
      },
    })
    development.serverModules.add('/workspace/apps/studio/server/app.ts')
    const plugin = apiFunctions('/free')

    await configureServerHook(plugin)(development.server)

    broken = true
    development.change('/workspace/apps/studio/server/app.ts')
    await vi.advanceTimersByTimeAsync(100)
    expect(development.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Unexpected token'),
    )
    const next = vi.fn()
    await development.middleware()(
      {} as IncomingMessage,
      {} as ServerResponse,
      next,
    )
    expect(next).toHaveBeenCalledWith(expect.any(Error))

    broken = false
    development.change('/workspace/apps/studio/server/app.ts')
    await vi.advanceTimersByTimeAsync(100)
    const recomposed = vi.fn()
    await development.middleware()(
      {} as IncomingMessage,
      {} as ServerResponse,
      recomposed,
    )
    expect(recomposed).not.toHaveBeenCalled()
  })

  it('reports a failing watcher change instead of taking the server down', async () => {
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp: vi.fn(async () => ({})) }),
    })
    development.serverModules.add('/workspace/apps/studio/server/app.ts')
    development.onFileChange.mockImplementation(() => {
      throw new Error('module graph unavailable')
    })
    const plugin = apiFunctions('/free')

    await configureServerHook(plugin)(development.server)

    expect(() =>
      development.change('/workspace/apps/studio/server/app.ts'),
    ).not.toThrow()
    expect(development.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('module graph unavailable'),
    )
  })

  it('uses real Entra only after explicit HTTPS opt-in', async () => {
    vi.stubEnv('FREE_ENTRA_REAL', '1')
    const createStudioApp = vi.fn()
    const development = developmentServer({
      httpServer: false,
      ssrLoadModule: studioModules({ createStudioApp }),
    })
    const plugin = apiFunctions('/')

    await expect(
      configureServerHook(plugin)(development.server),
    ).rejects.toThrow('Real Entra development requires an HTTPS Studio origin.')
    expect(createStudioApp).not.toHaveBeenCalled()
  })

  it('requires a mock OIDC issuer when real Entra is not selected', async () => {
    vi.stubEnv('FREE_ENTRA_MOCK_ISSUER', '')
    const createStudioApp = vi.fn(async () => ({}))
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp }),
    })
    const plugin = apiFunctions('/')

    await expect(
      configureServerHook(plugin)(development.server),
    ).rejects.toThrow(
      'FREE_ENTRA_MOCK_ISSUER is required for development sign-in.',
    )
    expect(createStudioApp).not.toHaveBeenCalled()
  })

  it('drives development sign-in through the mock OIDC issuer when configured', async () => {
    vi.stubEnv('FREE_ENTRA_MOCK_ISSUER', 'http://mock-oidc:8080/dev')
    vi.stubEnv('FREE_ENTRA_MOCK_BROWSER_ISSUER', 'http://localhost:8444/dev')
    const createStudioApp = vi.fn<(options: Record<string, unknown>) => Promise<unknown>>(async () => ({}))
    const development = developmentServer({
      ssrLoadModule: studioModules({ createStudioApp }),
    })
    const plugin = apiFunctions('/free')

    await configureServerHook(plugin)(development.server)

    const identityProvider = createStudioApp.mock.calls[0]![0]!
      .identityProvider as {
        authorizationUrl(input: {
          redirectUri: string
          state: string
          nonce: string
          codeChallenge: string
        }): Promise<string>
        logoutUrl(postLogoutRedirectUri: string): string
      }
    await expect(
      identityProvider.authorizationUrl({
        redirectUri: 'https://localhost:8443/free/auth/callback',
        state: 'state',
        nonce: 'nonce',
        codeChallenge: 'challenge',
      }),
    ).resolves.toMatch(/^http:\/\/localhost:8444\/dev\/authorize\?/)
    expect(
      identityProvider.logoutUrl(
        'https://localhost:8443/free/auth/signed-out',
      ),
    ).toMatch(/^http:\/\/localhost:8444\/dev\/endsession\?/)
  })

})

describe('Vite HTTPS mode', () => {
  it('fails clearly when certificate files are missing', () => {
    expect(() => localHttps(temporaryDirectory())).toThrowError(
      /HTTPS mode requires readable certificate files.*mkcert.*for HTTP/,
    )
  })

  it('fails clearly when a certificate file is unreadable', () => {
    const certificates = temporaryDirectory()
    writeFileSync(join(certificates, 'studio.pem'), 'certificate')
    mkdirSync(join(certificates, 'studio-key.pem'))

    expect(() => localHttps(certificates)).toThrowError(
      /HTTPS mode requires readable certificate files.*mkcert.*for HTTP/,
    )
  })

  it('loads existing certificate files', () => {
    const certificates = temporaryDirectory()
    writeFileSync(join(certificates, 'studio.pem'), 'certificate')
    writeFileSync(join(certificates, 'studio-key.pem'), 'key')

    expect(localHttps(certificates)).toEqual({
      https: {
        cert: Buffer.from('certificate'),
        key: Buffer.from('key'),
      },
    })
  })

  it('derives the exact configured port and localhost HTTPS origin', () => {
    expect(
      developmentStudioOrigin({
        https: false,
        host: '127.0.0.1',
        port: 41739,
      }),
    ).toBe('http://127.0.0.1:41739')
    expect(
      developmentStudioOrigin({
        https: true,
        host: '0.0.0.0',
        port: 5173,
      }),
    ).toBe('https://localhost:5173')
  })

  it('leaves ordinary development mode on HTTP', async () => {
    const config = await studioConfig({
      command: 'serve',
      mode: 'development',
      isSsrBuild: false,
      isPreview: false,
    })

    expect(config.server).toEqual({
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    })
  })

  it('serves a configured path prefix and keeps production assets relocatable', async () => {
    vi.stubEnv('STUDIO_BASE_PATH', '/free')
    const development = await studioConfig({
      command: 'serve',
      mode: 'development',
      isSsrBuild: false,
      isPreview: false,
    })
    const production = await studioConfig({
      command: 'build',
      mode: 'production',
      isSsrBuild: false,
      isPreview: false,
    })

    expect(development.base).toBe('/free/')
    expect(production.base).toBe('./')
  })
})
