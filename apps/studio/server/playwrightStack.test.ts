import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { studioFixtureDirectory } from 'db/test-data-home'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquirePlaywrightPortLeaseForTest,
  configurePlaywrightStack,
  consumeViteCrashForTest,
  acquirePlaywrightProjectLeaseForTest,
  projectLeasePortForTest,
  playwrightViteArgumentsForTest,
  playwrightPackageRoot,
  recoverPlaywrightStackForTest,
  retryWhilePortIsHeldForTest,
  spawnSupervisedProcessForTest,
  superviseViteForTest,
  teardownPlaywrightStackForTest,
  type PlaywrightPortLease,
  type RunningViteForTest,
  type ViteExitForTest,
} from '../e2e/playwrightStack.js'

const temporaryDirectories: string[] = []
const leases: PlaywrightPortLease[] = []

async function temporaryLifecycleDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'free-playwright-lifecycle-'))
  temporaryDirectories.push(directory)
  return directory
}

async function unusedLoopbackPort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  server.close()
  await once(server, 'close')
  return port
}

function uniqueComposeProject(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

function trackLease(lease: PlaywrightPortLease): PlaywrightPortLease {
  leases.push(lease)
  return lease
}

async function writeLifecycleState(
  directory: string,
  lifecycleId: string,
): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'lifecycle.json'),
    JSON.stringify({ lifecycleId, wrapperPid: process.pid }),
    'utf8',
  )
}

async function writeCompletionMarker(
  directory: string,
  lifecycleId: string,
): Promise<void> {
  const completionDirectory = `${directory}-completions`
  await mkdir(completionDirectory, { recursive: true })
  await writeFile(
    join(completionDirectory, `${lifecycleId}.json`),
    JSON.stringify({ lifecycleId }),
    'utf8',
  )
}

async function waitForTeardownRequest(
  directory: string,
  lifecycleId: string,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const request: unknown = JSON.parse(
        await readFile(join(directory, 'teardown-request.json'), 'utf8'),
      )
      expect(request).toEqual({ lifecycleId })
    },
    { interval: 10, timeout: 1_000 },
  )
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await Promise.all(leases.splice(0).map((lease) => lease.release()))
  await Promise.all(
    temporaryDirectories.splice(0).flatMap((directory) => [
      rm(directory, { force: true, recursive: true }),
      rm(`${directory}-completions`, { force: true, recursive: true }),
    ]),
  )
})

describe('Playwright test storage', () => {
  it('pins packages and uploads to this lifecycle, ignoring a profile or inbox inherited from another run', async () => {
    const inherited = await temporaryLifecycleDirectory()
    const keys = ['PORT', 'COMPOSE_PROJECT', 'DATABASE_NAME', 'LIFECYCLE_ID', 'OIDC_PORT', 'POSTGRES_PORT', 'SOURCE_INBOX']
    try {
      for (const key of keys) vi.stubEnv('FREE_PLAYWRIGHT_' + key, undefined)
      for (const key of ['DATABASE_URL', 'EXTRACTION_TEST_DATABASE_URL', 'FREE_KEI_QUEUE_DATABASE_URL'])
        vi.stubEnv(key, undefined)
      vi.stubEnv('TEST_WORKER_INDEX', '0')
      vi.stubEnv('FREE_PLAYWRIGHT_SOURCE_INBOX', inherited)
      vi.stubEnv('FREE_SOURCE_INBOX', inherited)
      vi.stubEnv('FREE_PLAYWRIGHT_STUDIO_LOG', join(inherited, 'log'))
      const homeKey = process.platform === 'win32' ? 'LOCALAPPDATA' : process.platform === 'darwin' ? 'HOME' : 'XDG_DATA_HOME'
      vi.stubEnv(homeKey, inherited)
      const defaults = {
        applicationPort: 30771, oidcPort: 30772, postgresPort: 31436,
        databaseName: 'free_test_studio_recovery', composeProject: 'free-studio-recovery-e2e',
      } as const
      const stack = configurePlaywrightStack(defaults)
      const root = join(tmpdir(), 'free-playwright-' + stack.lifecycleId)
      expect(process.env.FREE_PLAYWRIGHT_SOURCE_INBOX).toBe(join(root, 'source-inbox'))
      expect(process.env.FREE_SOURCE_INBOX).toBe(stack.sourceInbox)
      expect(process.env.FREE_PLAYWRIGHT_STUDIO_LOG).toBeUndefined()
      expect(process.env[homeKey]).toBe(inherited)
      const packages = playwrightPackageRoot()
      expect(packages).toBe(join(studioFixtureDirectory(root), 'source-representations'))
      expect(configurePlaywrightStack(defaults).lifecycleId).toBe(stack.lifecycleId)
      expect(playwrightPackageRoot()).toBe(packages)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('never removes an inherited inbox during teardown, even if stack cleanup fails', async () => {
    const inbox = await temporaryLifecycleDirectory()
    const sentinel = join(inbox, 'unrelated.txt')
    await writeFile(sentinel, 'keep')
    vi.stubEnv('FREE_PLAYWRIGHT_SOURCE_INBOX', inbox)
    vi.doMock('../e2e/playwrightStack.js', () => ({
      teardownPlaywrightStack: vi.fn().mockRejectedValue(new Error('stack failed')),
    }))
    try {
      const { default: teardown } = await import('../e2e/globalTeardown.js')
      await expect(teardown()).rejects.toThrow('stack failed')
      expect(await readFile(sentinel, 'utf8')).toBe('keep')
    } finally {
      vi.doUnmock('../e2e/playwrightStack.js')
      vi.unstubAllEnvs()
    }
  })
})

describe('Playwright stack leases', () => {
  it('reserves project lease ports below every default dynamic client-port range', () => {
    for (const project of ['free-studio-e2e', 'free-studio-recovery-e2e', 'free-durable-extraction-e2e', 'free-studio-service-e2e', 'liveux-browser-unified']) {
      expect(projectLeasePortForTest(project)).toBeGreaterThanOrEqual(20_000)
      expect(projectLeasePortForTest(project)).toBeLessThan(32_768)
    }
  })

  it('allows exactly one concurrent holder for the configured application port', async () => {
    const port = await unusedLoopbackPort()
    const attempts = await Promise.allSettled([
      acquirePlaywrightPortLeaseForTest(port),
      acquirePlaywrightPortLeaseForTest(port),
    ])
    const holders = attempts
      .filter(
        (attempt): attempt is PromiseFulfilledResult<PlaywrightPortLease> =>
          attempt.status === 'fulfilled',
      )
      .map((attempt) => trackLease(attempt.value))

    expect(holders).toHaveLength(1)
    expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(
      1,
    )
    await expect(acquirePlaywrightPortLeaseForTest(port)).rejects.toThrow(
      /startup lease/,
    )

    await holders[0].release()
    expect(
      trackLease(await acquirePlaywrightPortLeaseForTest(port)),
    ).toBeDefined()
  })

  it('releases after an accepted readiness connection without waiting on its socket', async () => {
    const port = await unusedLoopbackPort()
    const lease = trackLease(await acquirePlaywrightPortLeaseForTest(port))
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.on('error', () => undefined)
    const closed = once(socket, 'close', {
      signal: AbortSignal.timeout(1_000),
    })

    try {
      await once(socket, 'connect')
      const released = lease.release()
      await closed
      await expect(released).resolves.toBeUndefined()
    } finally {
      socket.destroy()
    }
  })

  it('serializes one Compose project independently of application-port choices', async () => {
    const composeProject = uniqueComposeProject('lease_project')
    trackLease(await acquirePlaywrightProjectLeaseForTest(composeProject))

    await expect(
      acquirePlaywrightProjectLeaseForTest(composeProject),
    ).rejects.toThrow(/project lease/)
  })
})

describe('Playwright stack Compose up', () => {
  it('retries once when Docker still holds the port, and not on other failures', async () => {
    const held = new Error('Error response from daemon: driver failed programming external connectivity on endpoint')
    const flaky = vi.fn().mockRejectedValueOnce(held).mockResolvedValueOnce(undefined)
    await retryWhilePortIsHeldForTest(flaky, 0)
    expect(flaky).toHaveBeenCalledTimes(2)
    const stillHeld = vi.fn().mockRejectedValue(held)
    await expect(retryWhilePortIsHeldForTest(stillHeld, 0)).rejects.toBe(held)
    expect(stillHeld).toHaveBeenCalledTimes(2)
    const unhealthy = vi.fn().mockRejectedValue(new Error('container postgres is unhealthy'))
    await expect(retryWhilePortIsHeldForTest(unhealthy, 0)).rejects.toThrow('unhealthy')
    expect(unhealthy).toHaveBeenCalledTimes(1)
  })
})

describe('Playwright stack recovery', () => {
  it('clears recognized stale markers after corrupt-state recovery', async () => {
    const directory = await temporaryLifecycleDirectory()
    const lifecycleId = 'recovery-lifecycle-0001'
    const priorLifecycleId = 'prior-recovery-lifecycle-0002'
    await writeFile(join(directory, 'lifecycle.json'), '{not-json', 'utf8')
    await writeCompletionMarker(directory, lifecycleId)
    await writeCompletionMarker(directory, priorLifecycleId)
    await writeFile(
      join(`${directory}-completions`, 'unrecognized.json'),
      JSON.stringify({ lifecycleId: 'not-this-file' }),
      'utf8',
    )
    const composeDown = vi.fn(async () => undefined)

    trackLease(
      await recoverPlaywrightStackForTest({
        composeDown,
        composeProject: uniqueComposeProject('recovery_project'),
        directory,
        port: await unusedLoopbackPort(),
      }),
    )

    expect(composeDown).toHaveBeenCalledOnce()
    await expect(readFile(join(directory, 'lifecycle.json'), 'utf8')).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    await expect(
      readFile(
        join(`${directory}-completions`, `${lifecycleId}.json`),
        'utf8',
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      readFile(
        join(`${directory}-completions`, `${priorLifecycleId}.json`),
        'utf8',
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      readFile(join(`${directory}-completions`, 'unrecognized.json'), 'utf8'),
    ).resolves.toBeTruthy()
  })

  it('does not signal a live numeric PID loaded from lifecycle metadata', async () => {
    const directory = await temporaryLifecycleDirectory()
    await writeFile(
      join(directory, 'lifecycle.json'),
      JSON.stringify({
        lifecycleId: 'unverified-lifecycle-0001',
        vitePid: process.pid,
        wrapperPid: process.pid,
      }),
      'utf8',
    )
    await writeCompletionMarker(directory, 'unverified-lifecycle-0001')
    const signalProcess = vi.spyOn(process, 'kill')

    trackLease(
      await recoverPlaywrightStackForTest({
        composeDown: async () => undefined,
        composeProject: uniqueComposeProject('pid_recovery_project'),
        directory,
        port: await unusedLoopbackPort(),
      }),
    )

    expect(signalProcess).not.toHaveBeenCalled()
    await expect(readFile(join(directory, 'lifecycle.json'), 'utf8')).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    await expect(
      readFile(
        join(
          `${directory}-completions`,
          'unverified-lifecycle-0001.json',
        ),
        'utf8',
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('Playwright stack teardown', () => {
  it('waits for the exact generation even when its lifecycle directory is removed and recreated', async () => {
    const directory = await temporaryLifecycleDirectory()
    const composeProject = uniqueComposeProject('generation_project')
    const lifecycleId = 'completed-lifecycle-0001'
    const nextLifecycleId = 'replacement-lifecycle-0002'
    await writeLifecycleState(directory, lifecycleId)
    trackLease(await acquirePlaywrightProjectLeaseForTest(composeProject))
    const composeDown = vi.fn(async () => undefined)
    vi.useFakeTimers()
    const teardown = teardownPlaywrightStackForTest({
      composeDown,
      composeProject,
      directory,
      lifecycleId,
      // Far beyond the fake time this test advances, so only the completion marker ends the wait.
      timeoutMs: 60_000,
    })
    let teardownSettled = false
    void teardown.then(
      () => {
        teardownSettled = true
      },
      () => {
        teardownSettled = true
      },
    )
    await waitForTeardownRequest(directory, lifecycleId)

    await rm(directory, { force: true, recursive: true })
    await vi.advanceTimersByTimeAsync(100)
    expect(teardownSettled).toBe(false)
    await writeLifecycleState(directory, nextLifecycleId)
    await writeCompletionMarker(directory, nextLifecycleId)
    await vi.advanceTimersByTimeAsync(100)
    expect(teardownSettled).toBe(false)
    await writeCompletionMarker(directory, lifecycleId)
    // The poll reads the marker with real file I/O between fake-timer sleeps. A read still in flight when one
    // advance returns schedules its next sleep after it, so keep the clock moving until the teardown settles.
    await vi.waitFor(
      async () => {
        await vi.advanceTimersByTimeAsync(50)
        expect(teardownSettled).toBe(true)
      },
      { interval: 20, timeout: 2_000 },
    )

    await expect(teardown).resolves.toBeUndefined()
    expect(composeDown).not.toHaveBeenCalled()
  })

  it('returns after successful cooperative cleanup without fallback Compose down', async () => {
    const directory = await temporaryLifecycleDirectory()
    const composeProject = uniqueComposeProject('cooperative_project')
    const lifecycleId = 'cooperative-lifecycle-0001'
    await writeLifecycleState(directory, lifecycleId)
    trackLease(await acquirePlaywrightProjectLeaseForTest(composeProject))
    const composeDown = vi.fn(async () => undefined)
    const teardown = teardownPlaywrightStackForTest({
      composeDown,
      composeProject,
      directory,
      lifecycleId,
    })
    await waitForTeardownRequest(directory, lifecycleId)

    await rm(directory, { force: true, recursive: true })
    await writeCompletionMarker(directory, lifecycleId)

    await expect(teardown).resolves.toBeUndefined()
    expect(composeDown).not.toHaveBeenCalled()
  })

  it('holds the project lease before running fallback Compose down', async () => {
    const directory = await temporaryLifecycleDirectory()
    const composeProject = uniqueComposeProject('fallback_project')
    const lifecycleId = 'fallback-lifecycle-0001'
    const composeDown = vi.fn(async () => {
      const [attempt] = await Promise.allSettled([
        acquirePlaywrightProjectLeaseForTest(composeProject),
      ])
      if (attempt.status === 'fulfilled') trackLease(attempt.value)
      expect(attempt.status).toBe('rejected')
    })

    await expect(
      teardownPlaywrightStackForTest({
        composeDown,
        composeProject,
        directory,
        lifecycleId,
      }),
    ).resolves.toBeUndefined()
    expect(composeDown).toHaveBeenCalledOnce()
  })

  it('preserves state when cooperative cleanup times out under a held project lease', async () => {
    const directory = await temporaryLifecycleDirectory()
    const composeProject = uniqueComposeProject('active_project')
    const lifecycleId = 'active-lifecycle-0001'
    await writeLifecycleState(directory, lifecycleId)
    trackLease(await acquirePlaywrightProjectLeaseForTest(composeProject))
    const composeDown = vi.fn(async () => undefined)
    const teardown = teardownPlaywrightStackForTest({
      composeDown,
      composeProject,
      directory,
      lifecycleId,
      timeoutMs: 25,
    })
    await waitForTeardownRequest(directory, lifecycleId)
    const rejection = expect(teardown).rejects.toThrow(
      /fallback Compose teardown was refused/,
    )
    await rejection
    expect(composeDown).not.toHaveBeenCalled()
    await expect(readFile(join(directory, 'lifecycle.json'), 'utf8')).resolves.toBeTruthy()
  })
})

describe('Playwright Vite ownership', () => {
  it('starts Vite with strict port ownership', () => {
    expect(playwrightViteArgumentsForTest(47_001).slice(1)).toEqual([
      '--port',
      '47001',
      '--strictPort',
    ])
  })
})

describe('Playwright Vite supervision', () => {
  /** A fake Vite whose exit the test decides. */
  function fakeVite(pid: number): RunningViteForTest & { exit: (exit: ViteExitForTest) => void } {
    const exited = Promise.withResolvers<ViteExitForTest>()
    return {
      child: { exitCode: null, signalCode: null } as RunningViteForTest['child'],
      exited: exited.promise,
      pid,
      exit: exited.resolve,
    }
  }

  it('retries a busy Windows crash marker on the next poll and never signals before claiming it', async () => {
    const directory = await temporaryLifecycleDirectory()
    const kill = vi.fn(() => true)
    const vite = fakeVite(11)
    vite.child.kill = kill
    await mkdir(join(directory, `crash-${process.pid}-11`))
    const busy = Object.assign(new Error('marker still open'), { code: 'EBUSY' })
    await consumeViteCrashForTest(directory, vite, async () => { throw busy })
    expect(kill).not.toHaveBeenCalled()
    const unexpected = Object.assign(new Error('unexpected contents'), { code: 'ENOTEMPTY' })
    await expect(consumeViteCrashForTest(directory, vite, async () => { throw unexpected })).rejects.toBe(unexpected)
    expect(kill).not.toHaveBeenCalled()
    await consumeViteCrashForTest(directory, vite)
    await consumeViteCrashForTest(directory, vite)
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  })

  it('consumes only the current Windows crash request once, using the owned child handle', async () => {
    const directory = await temporaryLifecycleDirectory()
    const kill = vi.fn(() => true)
    const vite = fakeVite(11)
    vite.child.kill = kill
    await mkdir(join(directory, `crash-${process.pid + 1}-11`))
    await mkdir(join(directory, `crash-${process.pid}-12`))
    await consumeViteCrashForTest(directory, vite)
    expect(kill).not.toHaveBeenCalled()
    await mkdir(join(directory, `crash-${process.pid}-11`))
    await consumeViteCrashForTest(directory, vite)
    await consumeViteCrashForTest(directory, vite)
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  })

  it('a restartable web server respawns Vite after a SIGKILL and records its new PID', async () => {
    const vites = [fakeVite(11), fakeVite(22)]
    const spawn = vi.fn(async () => vites[spawn.mock.calls.length - 1]!)
    const recorded: number[] = []
    const teardown = Promise.withResolvers<void>()

    const outcome = superviseViteForTest({
      spawn,
      restartable: true,
      recordVite: async (pid) => { recorded.push(pid) },
      teardown: teardown.promise,
    })
    await vi.waitFor(() => expect(recorded).toEqual([11]))
    vites[0]!.exit({ code: null, signal: 'SIGKILL' })
    await vi.waitFor(() => expect(recorded).toEqual([11, 22]))
    expect(spawn).toHaveBeenCalledTimes(2)

    teardown.resolve()
    await expect(outcome).resolves.toEqual({ type: 'teardown', vite: vites[1] })
  })

  it('any other Vite exit still fails the web server, and so does a SIGKILL when not restartable', async () => {
    const crashed = fakeVite(11)
    const spawn = vi.fn(async () => crashed)
    const outcome = superviseViteForTest({
      spawn, restartable: true, recordVite: async () => {}, teardown: new Promise<void>(() => {}),
    })
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
    crashed.exit({ code: 1, signal: null })
    await expect(outcome).resolves.toEqual({ type: 'exit', exit: { code: 1, signal: null } })
    expect(spawn).toHaveBeenCalledTimes(1)

    const killed = fakeVite(12)
    const once = vi.fn(async () => killed)
    const plain = superviseViteForTest({
      spawn: once, restartable: false, recordVite: async () => {}, teardown: new Promise<void>(() => {}),
    })
    await vi.waitFor(() => expect(once).toHaveBeenCalledTimes(1))
    killed.exit({ code: null, signal: 'SIGKILL' })
    await expect(plain).resolves.toEqual({ type: 'exit', exit: { code: null, signal: 'SIGKILL' } })
    expect(once).toHaveBeenCalledTimes(1)
  })

  it('a respawn whose lifecycle write fails stops the new Vite before the wrapper cleans up', async () => {
    const vites = [fakeVite(11), fakeVite(22)]
    const spawn = vi.fn(async () => vites[spawn.mock.calls.length - 1]!)
    const stopped: number[] = []
    let writes = 0
    const outcome = superviseViteForTest({
      spawn,
      restartable: true,
      recordVite: async () => {
        writes += 1
        if (writes === 2) throw new Error('disk full')
      },
      teardown: new Promise<void>(() => {}),
      stop: async (vite) => { stopped.push(vite.pid) },
    })
    await vi.waitFor(() => expect(writes).toBe(1))
    vites[0]!.exit({ code: null, signal: 'SIGKILL' })

    await expect(outcome).rejects.toThrow('disk full')
    expect(stopped).toEqual([22])
  })

  it("Vite's output is appended to the Studio log when one is named", async () => {
    const directory = await temporaryLifecycleDirectory()
    const log = join(directory, 'studio.log')
    await writeFile(log, 'earlier line\n', 'utf8')

    const child = await spawnSupervisedProcessForTest(
      process.execPath,
      ['-e', "console.log('hello from stdout'); console.error('hello from stderr')"],
      { cwd: directory, log },
    )
    await expect(child.exited).resolves.toEqual({ code: 0, signal: null })

    await vi.waitFor(async () => {
      const contents = await readFile(log, 'utf8')
      expect(contents).toContain('earlier line')
      expect(contents).toContain('hello from stdout')
      expect(contents).toContain('hello from stderr')
    })
  })
})
