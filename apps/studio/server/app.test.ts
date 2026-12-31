import { describe, expect, it, vi } from 'vitest'
import type {
  ResearcherAccountRecord,
  ResearcherAccountStore,
  ResearcherProjectStore,
} from 'db'
import { createStudioApp, type StudioApp, type StudioAppOptions } from './app.js'
import { STUDIO_BOOT_HEADER } from '../shared/studioBoot.js'
import type { EntraIdentityProvider } from './entraIdentityProvider.js'
import { createInMemoryEntraIdentityProvider } from '../test/support/inMemoryEntraIdentityProvider.js'
import { createSessionManager } from './session.js'

const ORIGIN = 'https://studio.example'
const NOW = Date.parse('2026-08-26T18:00:00.000Z')
const SECRET = new TextEncoder().encode(
  '0123456789abcdef0123456789abcdef',
)
const ACCOUNT_ID = '10000000-0000-4000-8000-000000000001'
const REQUESTED_OBJECT_ID = '20000000-0000-4000-8000-000000000002'

type Fixture = {
  app: StudioApp
  accountStore: ResearcherAccountStore
  findOrCreate: ReturnType<typeof vi.fn>
  dispatcher: ReturnType<typeof vi.fn>
}

function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  return headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? '']
}

function cookie(response: Response, name: string): string {
  const serialized = setCookies(response).find((value) =>
    value.startsWith(`${name}=`),
  )
  if (!serialized) throw new Error(`Missing ${name} cookie.`)
  return serialized.split(';', 1)[0]
}

async function fixture(options: {
  basePath?: string
  identityProvider?: EntraIdentityProvider
  viteDevelopmentAssets?: boolean
  modelKeys?: StudioAppOptions['modelKeys']
} = {}): Promise<Fixture> {
  let account: ResearcherAccountRecord | null = null
  const findOrCreate = vi.fn(async (identity) => {
    const timestamp = new Date(NOW)
    account = {
      id: ACCOUNT_ID,
      tenantId: identity.tenantId,
      objectId: identity.objectId,
      displayName: identity.displayName,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    return account
  })
  const revoked = new Set<string>()
  const accountStore: ResearcherAccountStore = {
    findOrCreate,
    findById: vi.fn(async (id) => (account?.id === id ? account : null)),
    revokeSession: vi.fn(async (digest) => { revoked.add(digest) }),
    isSessionRevoked: vi.fn(async (digest) => revoked.has(digest)),
  }
  const dispatcher = vi.fn(async (_request, store: ResearcherProjectStore) =>
    Response.json({
      researcherAccountId: (store as unknown as { id: string }).id,
    }),
  )
  const app = await createStudioApp({
    studioOrigin: ORIGIN,
    basePath: options.basePath ?? '/',
    sessionSecret: SECRET,
    now: () => NOW,
    accountStore,
    identityProvider:
      options.identityProvider ??
      createInMemoryEntraIdentityProvider({ now: () => NOW }),
    viteDevelopmentAssets: options.viteDevelopmentAssets,
    modelKeys: options.modelKeys,
    apiDispatcher: dispatcher,
    researcherProjectStore: (id) => ({ id }) as unknown as ResearcherProjectStore,
    clientHandler: (request) =>
      new Response(`client:${new URL(request.url).pathname}`, {
        headers: { 'content-type': 'text/plain' },
      }),
  })
  return { app, accountStore, findOrCreate, dispatcher }
}

async function signIn(
  test: Fixture,
  returnTo = '/projects/20000000-0000-4000-8000-000000000001?tab=source#selection',
  basePath = '',
  loginParameters: Record<string, string> = {},
) {
  const login = await test.app.request(
    `${ORIGIN}${basePath}/auth/login?${new URLSearchParams({
      returnTo,
      fragmentCaptured: '1',
      ...loginParameters,
    })}`,
  )
  expect(login.status).toBe(302)
  const transactionCookie = cookie(login, 'free_entra_transaction')
  const callback = await test.app.request(login.headers.get('location')!, {
    headers: { cookie: transactionCookie },
  })
  return {
    login,
    callback,
    transactionCookie,
    sessionCookie:
      callback.status === 302 ? cookie(callback, 'free_session') : null,
  }
}

describe('Source Document request admission', () => {
  it('admits a 100 MiB PDF multipart upload under /free and rejects an oversized envelope', async () => {
    const test = await fixture({ basePath: '/free' })
    const { sessionCookie } = await signIn(test, '/free', '/free')
    const url = `${ORIGIN}/free/api/project-contexts/${ACCOUNT_ID}/source-documents`
    const form = new FormData()
    form.append('file', new File(
      ['%PDF-', new Uint8Array(100 * 1024 * 1024 - 5)],
      'boundary.pdf',
      { type: 'application/pdf' },
    ))
    const accepted = await test.app.request(url, {
      method: 'POST',
      headers: { cookie: sessionCookie!, origin: ORIGIN },
      body: form,
    })
    expect(accepted.status).toBe(200)
    await expect(accepted.json()).resolves.toEqual({ researcherAccountId: ACCOUNT_ID })

    const rejected = await test.app.request(url, {
      method: 'POST',
      headers: {
        cookie: sessionCookie!,
        origin: ORIGIN,
        'content-length': String(101 * 1024 * 1024 + 1),
        'content-type': 'multipart/form-data; boundary=test',
      },
      body: '',
    })
    expect(rejected.status).toBe(413)
  })
})

describe('Microsoft Entra authentication routes', () => {
  it('completes state/PKCE/nonce sign-in, JIT provisions, and creates a fixed session', async () => {
    const test = await fixture()
    const result = await signIn(test)

    expect(result.callback.status).toBe(302)
    expect(result.callback.headers.get('location')).toBe(
      '/projects/20000000-0000-4000-8000-000000000001?tab=source#selection',
    )
    expect(test.findOrCreate).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: '00000000-0000-4000-8000-000000000001',
      objectId: '00000000-0000-4000-8000-000000000002',
      displayName: 'Development Researcher',
    }))

    const session = await test.app.request(`${ORIGIN}/api/auth/session`, {
      headers: { cookie: result.sessionCookie! },
    })
    expect(await session.json()).toEqual({
      authenticated: true,
      account: { id: ACCOUNT_ID, displayName: 'Development Researcher' },
      expiresAt: new Date(NOW + 8 * 60 * 60 * 1_000).toISOString(),
    })
    expect(session.headers.get('set-cookie')).toBeNull()

    const protectedRequest = await test.app.request(`${ORIGIN}/api/example`, {
      headers: { cookie: result.sessionCookie! },
    })
    expect(protectedRequest.status).toBe(200)
    expect(protectedRequest.headers.get('set-cookie')).toBeNull()
    expect(await protectedRequest.json()).toEqual({
      researcherAccountId: ACCOUNT_ID,
    })
  })

  it('ignores request-selected identities and uses the configured provider', async () => {
    const test = await fixture()
    await signIn(test, '/projects', '', {
      testIdentity: REQUESTED_OBJECT_ID,
    })

    expect(test.findOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        objectId: '00000000-0000-4000-8000-000000000002',
      }),
    )
  })

  it('compares the returned nonce itself and refuses callback replay without the transaction', async () => {
    const delegate = createInMemoryEntraIdentityProvider({ now: () => NOW })
    const wrongNonce: EntraIdentityProvider = {
      ...delegate,
      async redeemAuthorizationCode(input) {
        return { ...(await delegate.redeemAuthorizationCode(input)), nonce: 'wrong' }
      },
    }
    const mismatch = await fixture({ identityProvider: wrongNonce })
    const rejected = await signIn(mismatch)
    expect(rejected.callback.status).toBe(400)
    expect(mismatch.findOrCreate).not.toHaveBeenCalled()

    const test = await fixture()
    const accepted = await signIn(test)
    const replay = await test.app.request(
      accepted.login.headers.get('location')!,
      { headers: { cookie: accepted.transactionCookie } },
    )
    expect(replay.status).toBe(400)
    expect(test.findOrCreate).toHaveBeenCalledTimes(1)
  })

  it('does not create a local account when Entra denies authorization', async () => {
    const test = await fixture()
    const login = await test.app.request(
      `${ORIGIN}/auth/login?fragmentCaptured=1`,
    )
    const denied = new URL(login.headers.get('location')!)
    denied.searchParams.set('error', 'access_denied')

    const callback = await test.app.request(denied, {
      headers: { cookie: cookie(login, 'free_entra_transaction') },
    })

    expect(callback.status).toBe(400)
    expect(test.findOrCreate).not.toHaveBeenCalled()
  })

  it('relays the browser fragment into returnTo before leaving for Entra', async () => {
    const test = await fixture()
    const response = await test.app.request(
      `${ORIGIN}/auth/login?${new URLSearchParams({
        returnTo: '/projects',
      })}`,
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toMatch(
      /script-src 'sha256-[A-Za-z0-9+/=]+'/,
    )
    const page = await response.text()
    expect(page).toContain("returnTo + location.hash")
    expect(page).toContain("url.searchParams.set('fragmentCaptured', '1')")
    expect(page).toContain('<noscript>')
    expect(page).toContain(
      '/auth/login?returnTo=%2Fprojects&amp;fragmentCaptured=1',
    )
  })

  it('fails closed to /projects for unsafe and retired return targets', async () => {
    for (const returnTo of [
      'https://evil.example/',
      '//evil.example/',
      '/auth/signed-out?next=/projects',
      '/login?returnTo=/projects',
      '/free/projects',
    ]) {
      const test = await fixture()
      const result = await signIn(test, returnTo)
      expect(result.callback.headers.get('location')).toBe('/projects')
    }
  })

  it('clears the local session before redirecting through Entra logout', async () => {
    const test = await fixture()
    const signedIn = await signIn(test)
    const response = await test.app.request(`${ORIGIN}/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: signedIn.sessionCookie! },
    })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/signed-out`)
    expect(setCookies(response)).toEqual([
      'free_entra_transaction=; Max-Age=0; Path=/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
      'free_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
      'free_signed_out=1; Path=/; HttpOnly; Secure; SameSite=Lax',
    ])
    const signedOutMarker = cookie(response, 'free_signed_out')
    expect(signedOutMarker).toBe('free_signed_out=1')
    const back = await test.app.request(`${ORIGIN}/projects`, {
      headers: { cookie: signedOutMarker },
    })
    expect(back.headers.get('location')).toBe('/auth/signed-out#')
  })
})

describe('oversized HTTP requests', () => {
  const size = 1024 * 1024 + 1
  const post = (context: Fixture, cookie: string, body: ReadableStream<Uint8Array>, length: number) => {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', body, duplex: 'half',
      headers: { cookie, origin: ORIGIN, 'content-length': String(length) },
    }
    return context.app.fetch(new Request(`${ORIGIN}/api/example`, init))
  }

  it('discards a declared excess in chunks before responding, without dispatching', async () => {
    const context = await fixture()
    const { sessionCookie } = await signIn(context)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const bytes = Math.min(16 * 1024, size - sent)
        controller.enqueue(new Uint8Array(bytes))
        sent += bytes
        if (sent === size) controller.close()
      },
    }, { highWaterMark: 0 })
    const response = await post(context, sessionCookie!, body, size)
    expect(response.status).toBe(413)
    expect(sent).toBe(size)
    expect(body.locked).toBe(false)
    expect(context.dispatcher).not.toHaveBeenCalled()
  })

  it('does not pull an untrusted or excessively large declared body', async () => {
    const context = await fixture()
    const { sessionCookie } = await signIn(context)
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => controller.close())
    const body = () => new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 })
    expect((await post(context, '', body(), size)).status).toBe(401)
    expect((await post(context, sessionCookie!, body(), 64 * 1024 * 1024 + 1)).status).toBe(413)
    expect(pull).not.toHaveBeenCalled()
    expect(context.dispatcher).not.toHaveBeenCalled()
  })

  it.each(['stalled', 'broken'])('keeps the rejection and releases a %s stream without cancelling the socket', async kind => {
    const context = await fixture()
    const { sessionCookie } = await signIn(context)
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (kind === 'broken') controller.error(new Error('Client disconnected'))
    })
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    expect((await post(context, sessionCookie!, body, size)).status).toBe(413)
    expect(pull).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
    expect(body.locked).toBe(false)
    expect(context.dispatcher).not.toHaveBeenCalled()
  })
})

describe('authentication gate and route contract', () => {
  it.each(['', '/free'])('keeps schema import behind authentication/origin checks with its bounded body at %s', async (basePath) => {
    const test = await fixture({ basePath: basePath || '/' })
    const path = `${ORIGIN}${basePath}/api/schema_import_preview`
    expect((await test.app.request(path, { method: 'POST', headers: { origin: ORIGIN }, body: 'workbook' })).status).toBe(401)
    const signedIn = await signIn(test, '/projects', basePath)
    const headers = { origin: ORIGIN, cookie: signedIn.sessionCookie! }
    expect((await test.app.request(path, { method: 'POST', headers: { ...headers, origin: 'https://other.example' }, body: 'workbook' })).status).toBe(403)
    expect((await test.app.request(path, { method: 'POST', headers, body: new Uint8Array(5 * 1024 * 1024) })).status).toBe(200)
    expect((await test.app.request(path, { method: 'POST', headers, body: new Uint8Array(5 * 1024 * 1024 + 1) })).status).toBe(413)
    expect((await test.app.request(`${ORIGIN}${basePath}/api/example`, { method: 'POST', headers, body: new Uint8Array(1024 * 1024 + 1) })).status).toBe(413)
  })

  it.each(['', '/free'])('admits project workbooks and wide templates only at their authenticated endpoints at %s', async basePath => {
    const test = await fixture({ basePath: basePath || '/' })
    const api = `${ORIGIN}${basePath}/api`
    const sheet = `${api}/project-spreadsheets`
    const headers = { origin: ORIGIN, cookie: (await signIn(test, '/projects', basePath)).sessionCookie! }
    const mib = 1024 * 1024
    const form = () => {
      const body = new FormData()
      body.append('file', new File([new Uint8Array(5 * mib)], 'large.xlsx'))
      body.append('projectContextId', ACCOUNT_ID)
      return body
    }
    expect((await test.app.request(sheet, { method: 'POST', headers: { origin: ORIGIN }, body: form() })).status).toBe(401)
    expect((await test.app.request(sheet, { method: 'POST', headers: { ...headers, origin: 'https://other.example' }, body: form() })).status).toBe(403)
    expect((await test.app.request(sheet, { method: 'POST', headers, body: form() })).status).toBe(200)
    const send = async (path: string, bytes: number, method = 'POST') =>
      test.app.request(path, { method, headers, body: new Uint8Array(bytes) })
    const tooBig = await send(sheet, 5 * mib + 64 * 1024 + 1)
    expect(tooBig.status).toBe(413)
    expect(await tooBig.text()).toContain('5 MiB')
    expect((await send(sheet + '/other', mib + 1)).status).toBe(413)
    for (const route of ['/schema-revisions', '/extraction-schemas']) {
      const path = api + route
      expect((await send(path, 4 * mib + 64 * 1024)).status).toBe(200)
      expect((await send(path, 4 * mib + 64 * 1024 + 1)).status).toBe(413)
      expect((await send(path, mib + 1, 'PATCH')).status).toBe(413)
    }
  })

  it('redirects protected pages, denies protected APIs, and keeps signed-out public', async () => {
    const test = await fixture()
    const page = await test.app.request(
      `${ORIGIN}/projects/abc?tab=source#selection`,
    )
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe(
      '/auth/login?returnTo=%2Fprojects%2Fabc%3Ftab%3Dsource',
    )

    const api = await test.app.request(`${ORIGIN}/api/example`)
    expect(api.status).toBe(401)
    expect(await api.json()).toMatchObject({
      error: { code: 'authentication_required' },
    })

    const signedOut = await test.app.request(`${ORIGIN}/auth/signed-out`)
    expect(signedOut.status).toBe(200)
    expect(await signedOut.text()).toBe('client:/auth/signed-out')
  })

  it('does not retain password-era pages or APIs', async () => {
    const test = await fixture()
    const signedIn = await signIn(test)
    for (const path of ['/login', '/change-password'])
      expect((await test.app.request(`${ORIGIN}${path}`)).status).toBe(404)
    for (const path of ['/api/auth/login', '/api/auth/password'])
      expect(
        (
          await test.app.request(`${ORIGIN}${path}`, {
            headers: { cookie: signedIn.sessionCookie! },
          })
        ).status,
      ).toBe(404)
    expect((await test.app.request(`${ORIGIN}/auth/logout`)).status).toBe(405)
  })

  it('keeps the signed-out authentication module graph public in Vite development', async () => {
    const test = await fixture({ viteDevelopmentAssets: true })

    const recoveryModule = await test.app.request(
      `${ORIGIN}/src/auth/sessionRecovery.ts`,
    )

    expect(recoveryModule.status).toBe(200)
    expect(recoveryModule.headers.get('location')).toBeNull()
    const returnPathModule = await test.app.request(
      `${ORIGIN}/shared/returnPath.ts`,
    )
    expect(returnPathModule.status).toBe(200)
    expect(returnPathModule.headers.get('location')).toBeNull()
    const studioBootModule = await test.app.request(
      `${ORIGIN}/shared/studioBoot.ts`,
    )
    expect(studioBootModule.status).toBe(200)
    expect(studioBootModule.headers.get('location')).toBeNull()
    // AuthApplication and the sign-out form reach the model key handoff and store.
    for (const path of [
      '/src/modelKeys/modelKeyHandoff.ts',
      '/src/modelKeys/modelKeyStore.ts',
      '/shared/modelKeys.contract.ts',
      '/shared/modelConnection.contract.ts',
    ]) {
      const module = await test.app.request(`${ORIGIN}${path}`)
      expect(module.status, path).toBe(200)
      expect(module.headers.get('location'), path).toBeNull()
    }
  })

  it('uses exact base-path callback and post-logout redirect URIs', async () => {
    const test = await fixture({ basePath: '/free' })
    const projectPath =
      '/projects/20000000-0000-4000-8000-000000000001'
    const signedIn = await signIn(test, projectPath, '/free')
    expect(new URL(signedIn.login.headers.get('location')!).pathname).toBe(
      '/free/auth/callback',
    )
    expect(signedIn.callback.headers.get('location')).toBe(
      `/free${projectPath}`,
    )
    const prefixed = await signIn(test, '/free/projects', '/free')
    expect(prefixed.callback.headers.get('location')).toBe('/free/projects')
    const logout = await test.app.request(`${ORIGIN}/free/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: signedIn.sessionCookie! },
    })
    expect(logout.headers.get('location')).toBe(
      `${ORIGIN}/free/auth/signed-out`,
    )
  })
})

describe('Studio key custody', () => {
  const LOGOUT_COOKIES = [
    'free_entra_transaction=; Max-Age=0; Path=/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
    'free_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
    'free_signed_out=1; Path=/; HttpOnly; Secure; SameSite=Lax',
  ]
  const custody = () => ({ bootId: 'boot-1', keys: { forgetAccount: vi.fn() } })

  it('every API response carries the boot header, including 401 and 404', async () => {
    const test = await fixture({ modelKeys: custody() })
    const denied = await test.app.request(`${ORIGIN}/api/example`)
    expect(denied.status).toBe(401)
    expect(denied.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')

    const { sessionCookie } = await signIn(test)
    const headers = { cookie: sessionCookie! }
    const answered = await test.app.request(`${ORIGIN}/api/example`, { headers })
    expect(answered.status).toBe(200)
    expect(answered.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')
    const missing = await test.app.request(`${ORIGIN}/api/auth/unknown`, { headers })
    expect(missing.status).toBe(404)
    expect(missing.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')
    const session = await test.app.request(`${ORIGIN}/api/auth/session`, { headers })
    expect(session.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')
    test.dispatcher.mockRejectedValueOnce(new Error('unexpected'))
    const failed = await test.app.request(`${ORIGIN}/api/example`, { headers })
    expect(failed.status).toBe(500)
    expect(failed.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')

    const page = await test.app.request(`${ORIGIN}/auth/signed-out`)
    expect(page.headers.get(STUDIO_BOOT_HEADER)).toBeNull()
  })

  it('stamps API responses under a base path', async () => {
    const test = await fixture({ basePath: '/free', modelKeys: custody() })
    const denied = await test.app.request(`${ORIGIN}/free/api/example`)
    expect(denied.status).toBe(401)
    expect(denied.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')
  })

  it("sign-out evicts the signed-in account's keys", async () => {
    const modelKeys = custody()
    const test = await fixture({ modelKeys })
    const signedIn = await signIn(test)
    const response = await test.app.request(`${ORIGIN}/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: signedIn.sessionCookie! },
    })

    expect(modelKeys.keys.forgetAccount).toHaveBeenCalledExactlyOnceWith(ACCOUNT_ID)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/signed-out`)
    expect(setCookies(response)).toEqual(LOGOUT_COOKIES)
  })

  it("sign-out evicts the account's keys from the signed cookie alone, with the account store down", async () => {
    const modelKeys = custody()
    const test = await fixture({ modelKeys })
    const signedIn = await signIn(test)
    vi.mocked(test.accountStore.findById).mockRejectedValue(new Error('database unavailable'))

    const response = await test.app.request(`${ORIGIN}/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: signedIn.sessionCookie! },
    })

    expect(modelKeys.keys.forgetAccount).toHaveBeenCalledExactlyOnceWith(ACCOUNT_ID)
    expect(response.status).toBe(302)
    expect(setCookies(response)).toEqual(LOGOUT_COOKIES)
  })

  it('a signed-out session hands off no more keys; another session of the account still does', async () => {
    const modelKeys = custody()
    const test = await fixture({ modelKeys })
    const signedOut = (await signIn(test)).sessionCookie!
    // Another browser of the same account, signed in a minute earlier.
    const earlier = createSessionManager(SECRET, () => NOW - 60_000)
    const other = earlier.serialize(earlier.issue(ACCOUNT_ID, NOW + 60 * 60 * 1_000)!).split(';', 1)[0]
    const handoff = (cookie: string) => test.app.request(`${ORIGIN}/api/model-keys`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ account: ACCOUNT_ID, keys: {} }),
    })
    await test.app.request(`${ORIGIN}/auth/logout`, { method: 'POST', headers: { origin: ORIGIN, cookie: signedOut } })

    // A handoff the signed-out page sent before its sign-out, arriving after it.
    const late = await handoff(signedOut)
    expect(late.status).toBe(401)
    await expect(late.json()).resolves.toMatchObject({ error: { code: 'authentication_required' } })
    expect(late.headers.get(STUDIO_BOOT_HEADER)).toBe('boot-1')
    // The late answer clears no cookie: the browser may already hold a newer session.
    expect(setCookies(late)).toEqual([])
    expect(test.dispatcher).not.toHaveBeenCalled()

    expect((await handoff(other)).status).toBe(200)
    expect(test.dispatcher).toHaveBeenCalledOnce()
  })

  it('sign-out without a session evicts nothing and still clears cookies', async () => {
    const modelKeys = custody()
    const test = await fixture({ modelKeys })
    const response = await test.app.request(`${ORIGIN}/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: 'free_session=forged' },
    })

    expect(modelKeys.keys.forgetAccount).not.toHaveBeenCalled()
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/signed-out`)
    expect(setCookies(response)).toEqual(LOGOUT_COOKIES)
  })
})

describe('durable sign-out', () => {
  const custody = () => ({ bootId: 'boot-1', keys: { forgetAccount: vi.fn() } })
  const logout = (test: Fixture, cookie: string) =>
    test.app.request(`${ORIGIN}/auth/logout`, { method: 'POST', headers: { origin: ORIGIN, cookie } })

  it('refuses a copied cookie on every protected path after sign-out, and clears no newer session', async () => {
    const test = await fixture({ modelKeys: custody() })
    const copied = (await signIn(test)).sessionCookie!
    expect((await test.app.request(`${ORIGIN}/api/example`, { headers: { cookie: copied } })).status).toBe(200)
    test.dispatcher.mockClear()
    expect((await logout(test, copied)).status).toBe(302)

    const read = await test.app.request(`${ORIGIN}/api/example`, { headers: { cookie: copied } })
    const write = await test.app.request(`${ORIGIN}/api/example`, {
      method: 'POST',
      headers: { cookie: copied, origin: ORIGIN, 'content-type': 'application/json' },
      body: '{}',
    })
    const handoff = await test.app.request(`${ORIGIN}/api/model-keys`, {
      method: 'PUT',
      headers: { cookie: copied, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ account: ACCOUNT_ID, keys: {} }),
    })
    for (const denied of [read, write, handoff]) {
      expect(denied.status).toBe(401)
      await expect(denied.json()).resolves.toMatchObject({ error: { code: 'authentication_required' } })
      expect(setCookies(denied)).toEqual([])
    }
    const session = await test.app.request(`${ORIGIN}/api/auth/session`, { headers: { cookie: copied } })
    await expect(session.json()).resolves.toEqual({ authenticated: false })
    expect(setCookies(session)).toEqual([])
    const page = await test.app.request(`${ORIGIN}/projects`, { headers: { cookie: copied } })
    expect(page.status).toBe(302)
    expect(page.headers.get('location')).toBe('/auth/login?returnTo=%2Fprojects')
    expect(setCookies(page)).toEqual([])
    expect(test.dispatcher).not.toHaveBeenCalled()
  })

  it('gives sessions signed in at the same instant their own cookies, and signs out only the one that leaves', async () => {
    const test = await fixture({ modelKeys: custody() })
    const first = (await signIn(test)).sessionCookie!
    const second = (await signIn(test)).sessionCookie!
    expect(first).not.toBe(second)

    await logout(test, first)
    const api = (cookie: string) => test.app.request(`${ORIGIN}/api/example`, { headers: { cookie } })
    expect((await api(first)).status).toBe(401)
    expect((await api(second)).status).toBe(200)
    const again = (await signIn(test)).sessionCookie!
    expect((await api(again)).status).toBe(200)
  })

  it('evicts keys and clears cookies when the sign-out cannot be saved, and says it was not recorded', async () => {
    const modelKeys = custody()
    const test = await fixture({ modelKeys })
    const copied = (await signIn(test)).sessionCookie!
    const other = (await signIn(test)).sessionCookie!
    vi.mocked(test.accountStore.revokeSession).mockRejectedValueOnce(new Error('database unavailable'))

    const response = await logout(test, copied)
    expect(modelKeys.keys.forgetAccount).toHaveBeenCalledExactlyOnceWith(ACCOUNT_ID)
    expect(response.status).toBe(503)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(setCookies(response)).toEqual([
      'free_entra_transaction=; Max-Age=0; Path=/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
      'free_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
      'free_signed_out=1; Path=/; HttpOnly; Secure; SameSite=Lax',
    ])
    const page = await response.text()
    expect(page).toContain('could not record the sign-out')
    expect(page).toContain(new Date(NOW + 8 * 60 * 60 * 1_000).toUTCString())

    // This process still refuses the copy; with the database down, any other session fails closed.
    expect((await test.app.request(`${ORIGIN}/api/example`, { headers: { cookie: copied } })).status).toBe(401)
    vi.mocked(test.accountStore.isSessionRevoked).mockRejectedValue(new Error('database unavailable'))
    expect((await test.app.request(`${ORIGIN}/api/example`, { headers: { cookie: other } })).status).toBe(503)
    expect((await test.app.request(`${ORIGIN}/api/example`, { headers: { cookie: copied } })).status).toBe(401)
  })
})

describe('sign-out during a key handoff', () => {
  it('refuses a handoff whose session signed out while its authentication waited on the database', async () => {
    const test = await fixture({ modelKeys: { bootId: 'boot-1', keys: { forgetAccount: vi.fn() } } })
    const cookie = (await signIn(test)).sessionCookie!
    const lookup = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    const isSessionRevoked = vi.mocked(test.accountStore.isSessionRevoked)
    isSessionRevoked.mockImplementationOnce(async () => {
      waiting.resolve()
      await lookup.promise
      return false
    })

    const handoff = test.app.request(`${ORIGIN}/api/model-keys`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ account: ACCOUNT_ID, keys: {} }),
    })
    await waiting.promise
    const logout = await test.app.request(`${ORIGIN}/auth/logout`, { method: 'POST', headers: { origin: ORIGIN, cookie } })
    expect(logout.status).toBe(302)
    lookup.resolve()

    const late = await handoff
    expect(late.status).toBe(401)
    expect(setCookies(late)).toEqual([])
    expect(test.dispatcher).not.toHaveBeenCalled()
  })
})
