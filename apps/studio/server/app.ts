import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import {
  createResearcherProjectStore,
  workflowStatusesOf,
  type ResearcherAccountStore,
  type ResearcherProjectStore,
} from 'db'
import { createHash } from 'node:crypto'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { IMPORT_LIMITS, PROJECT_SHEET_LIMITS } from '../shared/schemaImport.js'
import { MAX_SCHEMA_DEFINITION_BYTES } from 'extraction/schema'
import {
  canonicalStudioBasePath,
  canonicalStudioOrigin,
} from 'studio-configuration'
import {
  ApiError,
  apiErrorResponse,
} from '../api/_http.js'
import { GET as healthResponse } from '../api/healthz.js'
import { studioProcess, type ModelKeyCache } from '../api/_model_keys.js'
import {
  dispatchApiRequest,
  isSourceDocumentIngestionPath,
  SOURCE_DOCUMENT_INGESTION_REQUEST_LIMIT,
  type ApiDispatcher,
} from './api-dispatcher.js'
import {
  createAuthenticationBackend,
  type AuthenticatedState,
} from './auth.js'
import {
  type EntraIdentityProvider,
} from './entraIdentityProvider.js'
import { studioDbos } from './dbos.js'
import { createEntraTransactionManager } from './entraTransaction.js'
import { enforceCanonicalOrigin } from './origin.js'
import { normalizeClientAddress } from './request-address.js'
import { createSessionManager } from './session.js'
import { createSessionGate } from './sessionGate.js'
import { clearAuthCookie, serializeAuthCookie } from './authCookie.js'
import { readSingleCookie } from './signedCookie.js'
import { timingSafeStringEqual } from './timingSafeStringEqual.js'
import {
  studioPath,
  stripStudioBasePath,
} from '../shared/studioBasePath.js'
import {
  DEFAULT_RETURN_PATH,
  validateLocalReturnPath,
} from '../shared/returnPath.js'
import { STUDIO_BOOT_HEADER } from '../shared/studioBoot.js'
export const VITE_CLIENT_FALLBACK_HEADER = 'x-free-vite-client-fallback'
export const GENERAL_API_REQUEST_LIMIT = 1024 * 1024
const SIGNED_OUT_COOKIE_NAME = 'free_signed_out'

const AUTH_METHOD: Readonly<Record<string, string>> = {
  login: 'GET',
  callback: 'GET',
  logout: 'POST',
  'signed-out': 'GET, HEAD',
}
const PUBLIC_BUILD_ASSET_PREFIXES = ['/assets/'] as const
const VITE_DEVELOPMENT_DEPENDENCY_PREFIXES = [
  '/@vite/',
  '/node_modules/.vite/deps/',
] as const
const PUBLIC_ASSETS: Readonly<Record<string, true>> = {
  '/favicon.png': true,
  '/free-logo.png': true,
  '/--free-logo.png': true,
}
export const VITE_DEVELOPMENT_ASSETS: Readonly<Record<string, true>> = {
  '/@react-refresh': true,
  '/src/main.tsx': true,
  '/src/zodWithoutEval.ts': true,
  '/src/index.css': true,
  '/src/pdf-viewer.css': true,
  '/src/auth/AuthApplication.tsx': true,
  '/src/auth/AuthForms.tsx': true,
  '/src/auth/authApi.ts': true,
  '/src/auth/authenticatedFetch.ts': true,
  '/src/auth/returnPath.ts': true,
  '/src/auth/sessionContext.ts': true,
  '/src/auth/sessionRecovery.ts': true,
  '/src/studioUrl.ts': true,
  '/shared/studioBasePath.ts': true,
  '/shared/authSession.contract.ts': true,
  '/shared/returnPath.ts': true,
  '/shared/studioBoot.ts': true,
  // The model key handoff: AuthApplication hands the keys over, and sign-out clears this browser's copy.
  '/src/modelKeys/modelKeyHandoff.ts': true,
  '/src/modelKeys/modelKeyStore.ts': true,
  '/src/providerConfigGuard.ts': true,
  '/shared/modelKeys.contract.ts': true,
  '/shared/modelConnection.contract.ts': true,
  '/src/ui/Button.tsx': true,
}

function viteDependencyAsset(pathname: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }
  if (
    /%[0-9a-f]{2}/i.test(decoded) ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.split('/').some((segment) => segment === '.' || segment === '..')
  )
    return false
  if (
    VITE_DEVELOPMENT_DEPENDENCY_PREFIXES.some((prefix) =>
      decoded.startsWith(prefix),
    )
  )
    return true
  if (!decoded.startsWith('/@fs/')) return false
  return decoded.includes('/node_modules/')
}

export type StudioBindings = {
  incoming?: IncomingMessage
  outgoing?: ServerResponse
  clientAddress?: string
}
type StudioVariables = {
  authentication: AuthenticatedState
}
type StudioEnvironment = {
  Bindings: StudioBindings
  Variables: StudioVariables
}

export type StudioApp = Hono<StudioEnvironment>
export type ClientHandler = (request: Request) => Response | Promise<Response>

export type StudioAppOptions = {
  studioOrigin: string
  basePath: string
  sessionSecret: Uint8Array
  identityProvider: EntraIdentityProvider
  accountStore?: ResearcherAccountStore
  now?: () => number
  apiDispatcher?: ApiDispatcher
  researcherProjectStore?: (
    researcherAccountId: string,
  ) => ResearcherProjectStore
  clientHandler?: ClientHandler
  viteDevelopmentAssets?: boolean
  requestPeer?: (bindings: StudioBindings) => void
  /** This process's key cache and its boot ID; the process-wide `studioProcess` when omitted. */
  modelKeys?: { bootId: string; keys: Pick<ModelKeyCache, 'forgetAccount'> }
}

function withCookie(response: Response, cookie: string): Response {
  const headers = new Headers(response.headers)
  headers.append('Set-Cookie', cookie)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function signedOutCookie(basePath: string, clear = false): string {
  return clear
    ? clearAuthCookie(SIGNED_OUT_COOKIE_NAME, basePath)
    : serializeAuthCookie(SIGNED_OUT_COOKIE_NAME, '1', { path: basePath })
}

function hasSignedOutCookie(request: Request): boolean {
  return readSingleCookie(request, SIGNED_OUT_COOKIE_NAME).value === '1'
}

function noStoreResponse(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', 'no-store')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function authenticationRequired(clearCookie?: string): Response {
  const response = noStoreResponse(
    apiErrorResponse(
      new ApiError(
        401,
        'authentication_required',
        'Authentication is required.',
      ),
    ),
  )
  return clearCookie ? withCookie(response, clearCookie) : response
}

function methodNotAllowed(allow: string): Response {
  const response = apiErrorResponse(
    new ApiError(
      405,
      'method_not_allowed',
      'The requested method is not supported.',
    ),
  )
  response.headers.set('Allow', allow)
  return response
}

function authErrorResponse(error: unknown): Response {
  return noStoreResponse(apiErrorResponse(error))
}

// Hono can reject a declared length before reading any bytes. Closing the socket while a client
// is still uploading can hide the 413, especially on Windows. Use the Node adapter's discard
// budgets, only after rejection. Never buffer the discarded chunks or call the route handler.
const MAX_DISCARD_BYTES = 64 * 1024 * 1024
const DISCARD_TIMEOUT_MS = 500

async function discardRejectedBody(request: Request): Promise<boolean> {
  const { body, headers } = request
  let remaining = Number(headers.get('content-length'))
  if (!body || body.locked || request.bodyUsed || headers.has('transfer-encoding') ||
    !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > MAX_DISCARD_BYTES) return false

  const reader = body.getReader()
  const deadline = performance.now() + DISCARD_TIMEOUT_MS
  // Releasing rejects a pending read. Cancelling would destroy the incoming socket before the reply.
  const timeout = setTimeout(() => reader.releaseLock(), DISCARD_TIMEOUT_MS)
  try {
    while (remaining > 0 && performance.now() < deadline) {
      const chunk = await reader.read()
      if (chunk.done) return false
      remaining -= chunk.value.byteLength
    }
    return remaining === 0
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
    reader.releaseLock()
  }
}

function limitedBody(maxSize: number, message = 'The request body is too large.'): MiddlewareHandler<StudioEnvironment> {
  return bodyLimit({
    maxSize,
    async onError(context) {
      const response = noStoreResponse(apiErrorResponse(new ApiError(413, 'invalid_request', message)))
      const drained = context.get('authentication') && await discardRejectedBody(context.req.raw)
      if (!drained && context.env?.incoming?.httpVersionMajor === 1)
        response.headers.set('Connection', 'close')
      return response
    },
  })
}

function publicAsset(
  request: Request,
  allowViteDevelopmentAssets: boolean,
): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  const pathname = new URL(request.url).pathname
  if (
    PUBLIC_ASSETS[pathname] === true ||
    PUBLIC_BUILD_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  )
    return true
  return (
    allowViteDevelopmentAssets &&
    (request.headers.get('upgrade')?.toLowerCase() === 'websocket' ||
      VITE_DEVELOPMENT_ASSETS[pathname] === true ||
      viteDependencyAsset(pathname))
  )
}

function redirect(
  basePath: string,
  location: string,
  cookie?: string,
): Response {
  const response = new Response(null, {
    status: 302,
    headers: {
      Location: studioPath(basePath, location),
      'Cache-Control': 'no-store',
    },
  })
  return cookie ? withCookie(response, cookie) : response
}

function externalRedirect(location: string, cookies: readonly string[] = []) {
  let response = new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
  })
  for (const cookie of cookies) response = withCookie(response, cookie)
  return response
}

const FRAGMENT_RELAY_SCRIPT = `const url = new URL(location.href)
const returnTo = url.searchParams.get('returnTo') ?? '${DEFAULT_RETURN_PATH}'
if (location.hash) url.searchParams.set('returnTo', returnTo + location.hash)
url.searchParams.set('fragmentCaptured', '1')
url.hash = ''
location.replace(url)`
const FRAGMENT_RELAY_SCRIPT_HASH = createHash('sha256')
  .update(FRAGMENT_RELAY_SCRIPT)
  .digest('base64')

function htmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function fragmentRelayPage(request: Request): Response {
  const fallback = new URL(request.url)
  fallback.searchParams.set('fragmentCaptured', '1')
  fallback.hash = ''
  const fallbackLocation = htmlAttribute(`${fallback.pathname}${fallback.search}`)
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continuing sign-in</title><script>${FRAGMENT_RELAY_SCRIPT}</script><noscript><meta http-equiv="refresh" content="0;url=${fallbackLocation}"><p><a href="${fallbackLocation}">Continue sign-in</a></p></noscript>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          `default-src 'none'; script-src 'sha256-${FRAGMENT_RELAY_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`,
      },
    },
  )
}

function authenticationFailurePage(
  basePath: string,
  clearTransactionCookie: string,
  status = 400,
): Response {
  const loginPath = studioPath(basePath, '/auth/login')
  return withCookie(
    new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-in failed</title><body><main><h1>Sign-in failed</h1><p>FREE Studio could not complete Microsoft Entra sign-in.</p><p><a href="${loginPath}">Try again</a></p></main></body></html>`,
      {
        status,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        },
      },
    ),
    clearTransactionCookie,
  )
}

function signOutNotRecordedPage(
  logoutUrl: string,
  expiresAt: number,
  cookies: readonly string[],
): Response {
  let response = new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-out not recorded</title><body><main><h1>Sign-out not recorded</h1><p>FREE Studio signed you out in this browser and dropped its copy of your model keys, but could not record the sign-out on the server. A copy of this session could still be used until ${new Date(expiresAt).toUTCString()}.</p><p><a href="${htmlAttribute(logoutUrl)}">Continue signing out of Microsoft</a></p></main></body></html>`,
    {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    },
  )
  for (const cookie of cookies) response = withCookie(response, cookie)
  return response
}

function defaultClientHandler(): Response {
  return apiErrorResponse(new ApiError(404, 'not_found', 'Page not found.'))
}

export function viteClientFallback(): Response {
  return new Response(null, {
    status: 204,
    headers: { [VITE_CLIENT_FALLBACK_HEADER]: '1' },
  })
}

export async function createStudioApp(
  options: StudioAppOptions,
): Promise<StudioApp> {
  const studioOrigin = canonicalStudioOrigin(options.studioOrigin)
  const basePath = canonicalStudioBasePath(options.basePath)
  const sessions = createSessionManager(
    options.sessionSecret,
    options.now,
    basePath,
  )
  const transactions = createEntraTransactionManager(
    options.sessionSecret,
    basePath,
    options.now,
  )
  const backend = createAuthenticationBackend({
    store: options.accountStore,
    sessions,
    now: options.now,
  })
  const identityProvider = options.identityProvider
  const callbackUri = new URL(
    studioPath(basePath, '/auth/callback'),
    studioOrigin,
  ).href
  const signedOutUri = new URL(
    studioPath(basePath, '/auth/signed-out'),
    studioOrigin,
  ).href
  const allowViteDevelopmentAssets = options.viteDevelopmentAssets ?? false
  const dispatcher = options.apiDispatcher ?? dispatchApiRequest
  const researcherProjectStore =
    options.researcherProjectStore ??
    ((researcherAccountId: string) =>
      createResearcherProjectStore(researcherAccountId, undefined, {
        // Resolved per read: an application built without a launched DBOS (its tests) never reads a status.
        workflowStatuses: (workflowIds) =>
          workflowStatusesOf((input) =>
            studioDbos().admission.listWorkflows(input),
          )(workflowIds),
        // A suggestion attempt's workflow, written in its admission transaction; resolved per admission like reads.
        enqueue: (client, workflow, input) =>
          studioDbos()
            .admission.enqueueInTransaction(
              client,
              { ...workflow, attributes: { ...workflow.attributes } },
              input,
            )
            .then(() => undefined),
      }))
  const clientHandler = options.clientHandler ?? defaultClientHandler
  const verifyRequestPeer = options.requestPeer
  const custody = options.modelKeys ?? studioProcess
  const gate = createSessionGate({
    backend,
    clearSessionCookie: () => sessions.clear(),
  })
  const app = new Hono<StudioEnvironment>()

  app.onError((error) => authErrorResponse(error))

  app.use('*', async (context, next) => {
    verifyRequestPeer?.(context.env)
    enforceCanonicalOrigin(context.req.raw, studioOrigin)
    await next()
  })

  const stampBoot: MiddlewareHandler<StudioEnvironment> = async (
    context,
    next,
  ) => {
    await next()
    // Every API response names this process's key cache, so a page resends its keys after a restart.
    try {
      context.res.headers.set(STUDIO_BOOT_HEADER, custody.bootId)
    } catch {
      context.res = new Response(context.res.body, context.res)
      context.res.headers.set(STUDIO_BOOT_HEADER, custody.bootId)
    }
  }
  app.use('/api', stampBoot)
  app.use('/api/*', stampBoot)

  const authGuard: MiddlewareHandler<StudioEnvironment> = async (
    context,
    next,
  ) => {
    const decision = await gate.api(context.req.raw)
    if (decision.verdict === 'bypass') {
      await next()
      return
    }
    if (decision.verdict === 'deny')
      return authenticationRequired(decision.setCookie)

    context.set('authentication', decision.authentication)
    await next()
  }
  app.use('/api', authGuard)
  app.use('/api/*', authGuard)

  const generalBodyLimit = limitedBody(GENERAL_API_REQUEST_LIMIT)
  const ingestionBodyLimit = limitedBody(SOURCE_DOCUMENT_INGESTION_REQUEST_LIMIT)
  const importBodyLimit = limitedBody(IMPORT_LIMITS.compressed)
  // Multipart boundaries, file names and the project or revision identity are
  // outside the payload measured by the owning handler.
  const envelope = 64 * 1024
  const projectSheetBodyLimit = limitedBody(
    PROJECT_SHEET_LIMITS.compressed + envelope,
    'Spreadsheet requests allow a 5 MiB workbook plus 64 KiB of form data.',
  )
  const templateBodyLimit = limitedBody(
    MAX_SCHEMA_DEFINITION_BYTES + envelope,
    'Template requests allow a 4 MiB definition plus 64 KiB of request data.',
  )
  const apiBodyLimit: MiddlewareHandler<StudioEnvironment> = (context, next) => {
    const { pathname } = new URL(context.req.url)
    if (isSourceDocumentIngestionPath(pathname)) return ingestionBodyLimit(context, next)
    if (context.req.method === 'POST') {
      if (pathname === '/api/schema_import_preview') return importBodyLimit(context, next)
      if (pathname === '/api/project-spreadsheets') return projectSheetBodyLimit(context, next)
      if (pathname === '/api/schema-revisions' || pathname === '/api/extraction-schemas') return templateBodyLimit(context, next)
    }
    return generalBodyLimit(context, next)
  }
  app.use('/api', apiBodyLimit)
  app.use('/api/*', apiBodyLimit)

  // The guard above refused sessions signed out before it ran; a sign-out while it waited on the database must not
  // let a handoff put the account's keys back after their eviction.
  const refuseSignedOutHandoff: MiddlewareHandler<StudioEnvironment> = async (
    context,
    next,
  ) => {
    const { value } = sessions.read(context.req.raw)
    // No cookie is cleared: this answer can arrive after the browser signed in again and holds a newer session.
    if (value && backend.revokedHere(value)) return authenticationRequired()
    // Nothing awaits between this check and the handoff's start (`keys.handoff` in api/model_keys.ts), and a
    // sign-out after that start voids the handoff's writes, so no key comes back either way.
    await next()
  }
  app.use('/api/model-keys', refuseSignedOutHandoff)

  app.get('/api/auth/session', async (context) => {
    const inspected = await gate.session(context.req.raw)
    const response = noStoreResponse(Response.json(inspected.view))
    return inspected.setCookie
      ? withCookie(response, inspected.setCookie)
      : response
  })

  app.get('/api/healthz', () => healthResponse())

  app.all('/api/auth/:operation', (context) => {
    const operation = context.req.param('operation')
    return operation === 'session'
      ? methodNotAllowed('GET')
      : apiErrorResponse(new ApiError(404, 'not_found', 'API route not found.'))
  })

  app.get('/auth/login', async (context) => {
    if (context.req.query('fragmentCaptured') !== '1')
      return fragmentRelayPage(context.req.raw)
    const returnTo =
      validateLocalReturnPath(context.req.query('returnTo') ?? null) ??
      DEFAULT_RETURN_PATH
    const created = transactions.create(returnTo)
    try {
      const location = await identityProvider.authorizationUrl({
        redirectUri: callbackUri,
        state: created.transaction.state,
        nonce: created.transaction.nonce,
        codeChallenge: created.codeChallenge,
      })
      return externalRedirect(location, [
        created.setCookie,
        signedOutCookie(basePath, true),
      ])
    } catch {
      return authenticationFailurePage(
        basePath,
        transactions.clear(),
        503,
      )
    }
  })

  app.get('/auth/callback', async (context) => {
    const url = new URL(context.req.url)
    const stateValues = url.searchParams.getAll('state')
    const codeValues = url.searchParams.getAll('code')
    const transaction =
      stateValues.length === 1 && codeValues.length === 1
        ? transactions.verify(context.req.raw, stateValues[0])
        : null
    if (
      !transaction ||
      codeValues[0] === '' ||
      url.searchParams.has('error')
    )
      return authenticationFailurePage(basePath, transactions.clear())

    try {
      const identity = await identityProvider.redeemAuthorizationCode({
        redirectUri: callbackUri,
        code: codeValues[0],
        codeVerifier: transaction.codeVerifier,
      })
      // FREE owns nonce validation. Token redemption alone is not authority
      // for binding this response to the initiating browser transaction.
      if (!timingSafeStringEqual(transaction.nonce, identity.nonce))
        return authenticationFailurePage(basePath, transactions.clear())
      const result = await backend.signIn(identity)
      return externalRedirect(studioPath(basePath, transaction.returnTo), [
        transactions.clear(),
        signedOutCookie(basePath, true),
        result.sessionCookie,
      ])
    } catch (error) {
      return authenticationFailurePage(
        basePath,
        transactions.clear(),
        error instanceof ApiError && error.status === 503 ? 503 : 400,
      )
    }
  })

  app.post('/auth/logout', async (context) => {
    // Sign-out evicts Studio's in-memory copy of this account's keys; the page attempts to clear its browser
    // copy and persists a suppression marker if local storage cannot be cleared. The signed cookie alone names
    // the account, so eviction, the cookies and this process's refusal of the session hold with the database
    // down; only the saved refusal, which outlives a restart, needs it.
    const cookies = [
      transactions.clear(),
      sessions.clear(),
      signedOutCookie(basePath),
    ]
    const { value } = sessions.read(context.req.raw)
    const session = value ? sessions.verify(value) : null
    if (value && session) {
      custody.keys.forgetAccount(session.accountId)
      try {
        await backend.revoke(value, session)
      } catch {
        return signOutNotRecordedPage(
          identityProvider.logoutUrl(signedOutUri),
          session.expiresAt,
          cookies,
        )
      }
    }
    return externalRedirect(identityProvider.logoutUrl(signedOutUri), cookies)
  })

  app.on(['GET', 'HEAD'], '/auth/signed-out', (context) =>
    clientHandler(context.req.raw),
  )

  app.all('/auth/:operation', (context) => {
    const operation = context.req.param('operation')
    const allow = AUTH_METHOD[operation]
    return allow
      ? methodNotAllowed(allow)
      : apiErrorResponse(new ApiError(404, 'not_found', 'Page not found.'))
  })

  const scopedDispatch = (context: Context<StudioEnvironment>) => {
    const state = context.get('authentication')
    return dispatcher(
      context.req.raw,
      researcherProjectStore(state.account.id),
    )
  }
  app.all('/api', scopedDispatch)
  app.all('/api/*', scopedDispatch)

  app.all('*', async (context) => {
    const request = context.req.raw
    const url = new URL(request.url)
    if (url.pathname === '/login' || url.pathname === '/change-password')
      return apiErrorResponse(new ApiError(404, 'not_found', 'Page not found.'))
    if (
      publicAsset(request, allowViteDevelopmentAssets) ||
      url.pathname === '/auth/signed-out'
    )
      return clientHandler(request)
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return apiErrorResponse(new ApiError(404, 'not_found', 'Page not found.'))

    const decision = await gate.page(request)
    if (decision.verdict === 'deny') {
      // Network Back reaches the server before the signed-out SPA can run.
      if (hasSignedOutCookie(request))
        return redirect(basePath, '/auth/signed-out#', decision.setCookie)
      const { path, returnTo } = decision.redirectTo
      return redirect(
        basePath,
        returnTo === undefined
          ? path
          : `${path}?${new URLSearchParams({ returnTo })}`,
        decision.setCookie,
      )
    }
    return clientHandler(request)
  })

  if (basePath === '/') return app

  const publicApp = new Hono<StudioEnvironment>()
  publicApp.onError((error) => authErrorResponse(error))
  publicApp.all('*', (context) => {
    const request = internalStudioRequest(context.req.raw, basePath)
    return request
      ? app.fetch(request, context.env)
      : apiErrorResponse(new ApiError(404, 'not_found', 'Page not found.'))
  })
  return publicApp
}

function internalStudioRequest(
  request: Request,
  basePath: string,
): Request | null {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) return null
  const pathname = stripStudioBasePath(basePath, url.pathname)
  if (pathname === null) return null
  url.pathname = pathname

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body
    init.duplex = 'half'
  }
  return new Request(url, init)
}

function nodeRequest(request: IncomingMessage, studioOrigin: string): Request {
  const headers = new Headers()
  for (const [key, values] of Object.entries(request.headers)) {
    if (key.startsWith(':')) continue
    for (const value of Array.isArray(values)
      ? values
      : values === undefined
        ? []
        : [values])
      headers.append(key, value)
  }

  const method = request.method ?? 'GET'
  const init: RequestInit & { duplex?: 'half' } = { method, headers }
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(request) as unknown as RequestInit['body']
    init.duplex = 'half'
  }
  return new Request(new URL(request.url ?? '/', studioOrigin), init)
}

export async function sendNodeResponse(
  response: Response,
  outgoing: ServerResponse,
): Promise<void> {
  outgoing.statusCode = response.status
  response.headers.forEach((value, key) => {
    if (key !== 'set-cookie') outgoing.setHeader(key, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length) outgoing.setHeader('set-cookie', cookies)
  if (!response.body) {
    outgoing.end()
    return
  }

  await new Promise<void>((resolve, reject) => {
    const stream = Readable.fromWeb(
      response.body as NodeReadableStream<Uint8Array>,
    )
    stream.once('error', reject)
    outgoing.once('finish', resolve)
    outgoing.once('error', reject)
    stream.pipe(outgoing)
  })
}

export async function handleStudioNodeRequest(
  app: StudioApp,
  studioOrigin: string,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<boolean> {
  const response = await app.fetch(nodeRequest(incoming, studioOrigin), {
    incoming,
    outgoing,
    clientAddress: normalizeClientAddress(incoming.socket.remoteAddress),
  })
  if (response.headers.get(VITE_CLIENT_FALLBACK_HEADER) === '1') return false
  await sendNodeResponse(response, outgoing)
  return true
}
