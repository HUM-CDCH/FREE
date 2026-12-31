import { beforeEach, describe, expect, it, vi } from 'vitest'

// One ordered record of what the process did, shared by the DBOS and pg mocks.
// DBOS is initialized from launch until shutdown, as the real SDK reports it.
const sdk = vi.hoisted(() => {
  const calls: string[] = []
  const state = { initialized: false }
  type FakeClient = {
    listWorkflows: ReturnType<typeof vi.fn>
    registerQueue: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
  }
  const clients: FakeClient[] = []
  const listWorkflows = vi.fn(async (): Promise<unknown[]> => {
    calls.push('stopped')
    return []
  })
  return {
    calls,
    listWorkflows,
    clients,
    state,
    DBOS: {
      setConfig: vi.fn(() => {
        calls.push('setConfig')
      }),
      launch: vi.fn(async () => {
        calls.push('launch')
        state.initialized = true
      }),
      isInitialized: vi.fn(() => state.initialized),
      registerQueue: vi.fn(async (name: string) => {
        calls.push(`registerQueue:${name}`)
      }),
      shutdown: vi.fn(async () => {
        calls.push('shutdown')
        state.initialized = false
      }),
    },
    create: vi.fn(async (options: Record<string, unknown>) => {
      calls.push(
        `client:${String(options.applicationName)}:${String(options.systemDatabaseSchemaName)}`,
      )
      const client: FakeClient = {
        listWorkflows,
        registerQueue: vi.fn(),
        destroy: vi.fn(async () => {
          calls.push(`destroy:${String(options.applicationName)}`)
        }),
      }
      clients.push(client)
      return client
    }),
  }
})

vi.mock('@dbos-inc/dbos-sdk', () => ({
  DBOS: sdk.DBOS,
  DBOSClient: { create: sdk.create },
}))

vi.mock('pg', () => {
  class Client {
    connect = vi.fn(async () => undefined)
    query = vi.fn(async () => {
      sdk.calls.push('clock')
      return { rows: [{ ms: '1789000000000' }] }
    })
    end = vi.fn(async () => undefined)
  }
  class Pool {}
  return { default: { Client, Pool }, Client, Pool }
})

const databaseUrls = {
  databaseUrl: 'postgresql://x',
  keiDatabaseUrl: 'postgresql://queue',
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  sdk.calls.length = 0
  sdk.clients.length = 0
  sdk.state.initialized = false
  // The launch record is process-global; each test starts from a process that never launched.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('free.studio.dbos')]
})

describe('Studio DBOS', () => {
  it('configures Studio\'s DBOS application: studio in schema dbos, version studio@1, executor studio, patching on', async () => {
    const { studioDbosConfig } = await import('./dbos.js')

    expect(studioDbosConfig(databaseUrls)).toEqual({
      name: 'studio',
      systemDatabaseUrl: databaseUrls.databaseUrl,
      systemDatabaseSchemaName: 'dbos',
      applicationVersion: 'studio@1',
      executorID: 'studio',
      systemDatabasePoolSize: 5,
      enablePatching: true,
      enableOTLP: false,
      logLevel: 'info',
    })
  })

  it('reads the boot clock, registers workflows, prepares clients, then launches and registers queues', async () => {
    const { launchStudioDbos } = await import('./dbos.js')
    const register = vi.fn(() => {
      sdk.calls.push('register')
    })

    const dbos = await launchStudioDbos({ ...databaseUrls, register })

    expect(sdk.calls).toEqual([
      'clock',
      'register',
      'setConfig',
      'client:studio:dbos',
      'client:kei:kei_dbos',
      'stopped',
      'launch',
      'registerQueue:studio',
      'registerQueue:suggest',
      'registerQueue:gc',
    ])
    expect(dbos.bootTimestampMs).toBe(1789000000000)
    expect(sdk.listWorkflows).toHaveBeenCalledExactlyOnceWith({
      status: ['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'], loadInput: false, loadOutput: false,
    })
  })

  it('protects prior stops from a changed timestamp and current stops from a backward clock step', async () => {
    const { launchStudioDbos, studioDbos } = await import('./dbos.js')
    const stopped = { workflowID: 'ingest:test', status: 'CANCELLED', updatedAt: 1788999999999 }
    sdk.listWorkflows.mockResolvedValueOnce([stopped])
    sdk.DBOS.launch.mockImplementationOnce(async () => {
      const boot = studioDbos()
      expect(boot.stoppedBeforeBoot(stopped)).toBe(true)
      expect(boot.stoppedBeforeBoot({ ...stopped, updatedAt: stopped.updatedAt - 1 })).toBe(false)
      expect(boot.stoppedBeforeBoot({ ...stopped, status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' })).toBe(false)
      expect(boot.stoppedBeforeBoot({ ...stopped, workflowID: 'ingest:new' })).toBe(false)
    })
    await launchStudioDbos({ ...databaseUrls, register: () => undefined })
  })

  it('starts conservatively on a fresh DBOS schema but surfaces other failures to read it', async () => {
    const { launchStudioDbos } = await import('./dbos.js')
    const options = { ...databaseUrls, register: () => undefined }
    sdk.listWorkflows.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: '08006' }))
    await expect(launchStudioDbos(options)).rejects.toThrow('offline')
    expect(sdk.DBOS.launch).not.toHaveBeenCalled()
    sdk.listWorkflows.mockRejectedValueOnce(Object.assign(new Error('not initialized'), { code: '42P01' }))
    const boot = await launchStudioDbos(options)
    expect(boot.stoppedBeforeBoot({ workflowID: 'ingest:test', status: 'CANCELLED', updatedAt: 0 })).toBe(false)
  })

  it('exposes both clients to recovered work dispatched during launch', async () => {
    const { launchStudioDbos, studioDbos } = await import('./dbos.js')
    sdk.DBOS.launch.mockImplementationOnce(async () => {
      expect(studioDbos()).toMatchObject({ admission: sdk.clients[0], kei: sdk.clients[1] })
      sdk.state.initialized = true
    })

    await launchStudioDbos({ ...databaseUrls, register: () => undefined })
  })

  it('registers the studio queue and one global slot each for suggest and gc', async () => {
    const { launchStudioDbos } = await import('./dbos.js')

    await launchStudioDbos({ ...databaseUrls, register: () => undefined })

    expect(sdk.DBOS.registerQueue.mock.calls).toEqual([
      ['studio', { minPollingIntervalMs: 100 }],
      ['suggest', { globalConcurrency: 1 }],
      ['gc', { globalConcurrency: 1 }],
    ])
  })

  it('applies schedules only when a host asks, after all queues exist', async () => {
    const { launchStudioDbos } = await import('./dbos.js')
    const schedule = vi.fn(async () => { sdk.calls.push('schedule') })
    await launchStudioDbos({ ...databaseUrls, register: () => undefined, schedule })
    expect(sdk.calls.slice(-2)).toEqual(['registerQueue:gc', 'schedule'])
    expect(schedule).toHaveBeenCalledOnce()
  })

  it('creates admission and kei clients on separate database URLs and schemas', async () => {
    const { launchStudioDbos, studioDbos } = await import('./dbos.js')
    expect(() => studioDbos()).toThrow('Studio has not launched DBOS in this process.')

    const dbos = await launchStudioDbos({ ...databaseUrls, register: () => undefined })

    expect(studioDbos()).toBe(dbos)
    expect(sdk.create.mock.calls).toEqual([
      [
        {
          systemDatabaseUrl: databaseUrls.databaseUrl,
          systemDatabaseSchemaName: 'dbos',
          systemDatabasePoolSize: 2,
          applicationName: 'studio',
        },
      ],
      [
        {
          systemDatabaseUrl: databaseUrls.keiDatabaseUrl,
          systemDatabaseSchemaName: 'kei_dbos',
          systemDatabasePoolSize: 4,
          applicationName: 'kei',
        },
      ],
    ])
    expect(dbos.admission).toBe(sdk.clients[0])
    expect(dbos.kei).toBe(sdk.clients[1])
    // kei owns its lanes: a client's registerQueue would overwrite their limits.
    for (const client of sdk.clients) expect(client.registerQueue).not.toHaveBeenCalled()
  })

  it('launches once per process: a second call returns the first launch and never launches again', async () => {
    const { launchStudioDbos } = await import('./dbos.js')
    const register = vi.fn()

    const first = launchStudioDbos({ ...databaseUrls, register })
    const second = launchStudioDbos({ ...databaseUrls, databaseUrl: 'postgresql://other', register })

    expect(second).toBe(first)
    await first
    expect(launchStudioDbos({ ...databaseUrls, register })).toBe(first)
    expect(sdk.DBOS.launch).toHaveBeenCalledOnce()
    expect(register).toHaveBeenCalledOnce()
  })

  it('every instance of this module shares the one launch: a reloaded module reuses it and never launches again', async () => {
    // Vite evaluates server/dbos.ts afresh after an edit to it and on every dev-server restart.
    const first = await import('./dbos.js')
    const register = vi.fn()
    const launched = await first.launchStudioDbos({ ...databaseUrls, register })
    vi.resetModules()
    const reloaded = await import('./dbos.js')
    expect(reloaded).not.toBe(first)

    await expect(
      reloaded.launchStudioDbos({ ...databaseUrls, register: vi.fn() }),
    ).resolves.toBe(launched)
    expect(reloaded.studioDbos()).toBe(launched)
    expect(sdk.DBOS.launch).toHaveBeenCalledOnce()
    expect(register).toHaveBeenCalledOnce()

    await reloaded.shutdownStudioDbos()
    expect(() => first.studioDbos()).toThrow('Studio has not launched DBOS in this process.')
    expect(sdk.DBOS.shutdown).toHaveBeenCalledOnce()
  })

  it('a client preparation failure closes the client it created, so a retry launches afresh', async () => {
    const { launchStudioDbos, studioDbos } = await import('./dbos.js')
    const unreachable = new Error('kei client failed')
    sdk.create
      .mockImplementationOnce(sdk.create.getMockImplementation()!)
      .mockRejectedValueOnce(unreachable)

    await expect(
      launchStudioDbos({ ...databaseUrls, register: () => undefined }),
    ).rejects.toBe(unreachable)
    expect(sdk.calls.slice(-3)).toEqual([
      'client:studio:dbos',
      'shutdown',
      'destroy:studio',
    ])
    expect(sdk.state.initialized).toBe(false)
    expect(() => studioDbos()).toThrow('Studio has not launched DBOS in this process.')

    const retried = await launchStudioDbos({ ...databaseUrls, register: () => undefined })
    expect(studioDbos()).toBe(retried)
    expect(sdk.DBOS.launch).toHaveBeenCalledOnce()
  })

  it('a post-launch queue failure withdraws exposed clients and closes both pools', async () => {
    const { launchStudioDbos, studioDbos } = await import('./dbos.js')
    const unavailable = new Error('queue registration failed')
    sdk.DBOS.registerQueue.mockRejectedValueOnce(unavailable)
    sdk.DBOS.shutdown.mockImplementationOnce(async () => {
      // A previously claimed workflow can still dispatch while shutdown drains queue polls.
      expect(studioDbos()).toMatchObject({ admission: sdk.clients[0], kei: sdk.clients[1] })
      sdk.state.initialized = false
    })

    await expect(launchStudioDbos({ ...databaseUrls, register: () => undefined })).rejects.toBe(unavailable)
    expect(() => studioDbos()).toThrow('Studio has not launched DBOS in this process.')
    expect(sdk.DBOS.shutdown).toHaveBeenCalledOnce()
    for (const client of sdk.clients) expect(client.destroy).toHaveBeenCalledOnce()
  })

  it('refuses to launch when DBOS was launched elsewhere in this process', async () => {
    const { launchStudioDbos } = await import('./dbos.js')
    sdk.DBOS.isInitialized.mockReturnValueOnce(true)
    const register = vi.fn()

    expect(() => launchStudioDbos({ ...databaseUrls, register })).toThrow(
      /launched outside launchStudioDbos/,
    )
    expect(sdk.DBOS.setConfig).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

  it('shutdown stops DBOS and destroys both clients once; a second shutdown does nothing', async () => {
    const { launchStudioDbos, shutdownStudioDbos, studioDbos } = await import('./dbos.js')
    await launchStudioDbos({ ...databaseUrls, register: () => undefined })
    sdk.calls.length = 0
    sdk.DBOS.shutdown.mockImplementationOnce(async () => {
      expect(studioDbos()).toMatchObject({ admission: sdk.clients[0], kei: sdk.clients[1] })
      sdk.calls.push('shutdown')
      sdk.state.initialized = false
    })

    await shutdownStudioDbos()
    await shutdownStudioDbos()

    expect(sdk.calls).toEqual(['shutdown', 'destroy:studio', 'destroy:kei'])
    expect(sdk.DBOS.shutdown).toHaveBeenCalledOnce()
    for (const client of sdk.clients) expect(client.destroy).toHaveBeenCalledOnce()
    expect(() => studioDbos()).toThrow('Studio has not launched DBOS in this process.')
  })

  it('a new launch waits for shutdown to finish before starting DBOS again', async () => {
    const { launchStudioDbos, shutdownStudioDbos, studioDbos } = await import('./dbos.js')
    await launchStudioDbos({ ...databaseUrls, register: () => undefined })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    sdk.DBOS.shutdown.mockImplementationOnce(async () => {
      expect(studioDbos()).toBeDefined()
      await held
      sdk.state.initialized = false
    })

    const stopping = shutdownStudioDbos()
    await vi.waitFor(() => expect(sdk.DBOS.shutdown).toHaveBeenCalledOnce())
    const restarting = launchStudioDbos({ ...databaseUrls, register: () => undefined })
    expect(sdk.DBOS.launch).toHaveBeenCalledOnce()
    release()
    await stopping
    await restarting
    expect(sdk.DBOS.launch).toHaveBeenCalledTimes(2)
  })

  it('shutdown closes both clients even when DBOS fails to stop', async () => {
    const { launchStudioDbos, shutdownStudioDbos } = await import('./dbos.js')
    await launchStudioDbos({ ...databaseUrls, register: () => undefined })
    const stuck = new Error('DBOS did not stop')
    sdk.DBOS.shutdown.mockRejectedValueOnce(stuck)

    await expect(shutdownStudioDbos()).rejects.toBe(stuck)

    for (const client of sdk.clients) expect(client.destroy).toHaveBeenCalledOnce()
  })
})
