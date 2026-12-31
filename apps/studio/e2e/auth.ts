import {
  expect,
  type Page,
  type Request,
  type Response,
} from '@playwright/test'
import { normalizeCanonicalUuid } from 'studio-configuration'
import {
  DEVELOPMENT_ENTRA_OBJECT_ID,
  DEVELOPMENT_ENTRA_TENANT_ID,
} from '../server/entraIdentityProvider.js'

const e2ePort = Number(process.env.FREE_PLAYWRIGHT_PORT ?? 30749)
export const E2E_ORIGIN = `http://localhost:${e2ePort}`
export const E2E_BASE_PATH = process.env.FREE_PLAYWRIGHT_BASE_PATH ?? '/'
export const SECOND_E2E_ENTRA_OBJECT_ID =
  '70000000-0000-4000-8000-000000000003'

export function e2eStudioPath(internalPath: string): string {
  if (!internalPath.startsWith('/') || internalPath.startsWith('//'))
    throw new Error('An E2E Studio path must start with one slash.')
  return E2E_BASE_PATH === '/'
    ? internalPath
    : `${E2E_BASE_PATH}${internalPath}`
}

const authenticatedPages = new WeakSet<Page>()

function responseSummary(response: Response): string {
  const { pathname } = new URL(response.url())
  const location = response.headers().location
  return `${response.status()} ${pathname}${location ? ` -> ${location}` : ''}`
}

export async function gotoAuthenticated(
  page: Page,
  path: string,
): Promise<void> {
  if (!authenticatedPages.has(page)) {
    authenticatedPages.add(page)
    await loginResearcher(page)
    // Broad API fixtures must not replace the real session lookup: the lazy
    // Research workspace module is protected by that same server session.
    await page.route(`**${e2eStudioPath('/api/auth/session')}`, (route) =>
      route.continue(),
    )
  }

  const workspaceResponses: string[] = []
  const failedRequests: string[] = []
  const recordResponse = (response: Response) => {
    const pathname = new URL(response.url()).pathname
    if (
      pathname === '/src/ProjectNavigation.tsx' ||
      response.status() >= 400
    )
      workspaceResponses.push(responseSummary(response))
  }
  const recordFailure = (request: Request) => {
    const failure = request.failure()
    failedRequests.push(
      `${request.method()} ${new URL(request.url()).pathname}: ${failure?.errorText ?? 'request failed'}`,
    )
  }
  page.on('response', recordResponse)
  page.on('requestfailed', recordFailure)
  const routedPath = e2eStudioPath(path)
  await page.goto(routedPath)
  try {
    await expect(page).toHaveURL(
      new RegExp(
        `${routedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[?#]|$)`,
      ),
    )
    await expect(
      page.getByRole('navigation', { name: 'Projects' }),
    ).toBeVisible()
  } catch (cause) {
    const diagnostics = [...workspaceResponses, ...failedRequests].join('\n')
    throw new Error(
      `Authenticated workspace bootstrap failed.${diagnostics ? `\n${diagnostics}` : ''}`,
      { cause },
    )
  } finally {
    page.off('response', recordResponse)
    page.off('requestfailed', recordFailure)
  }
}

type E2eIdentity = {
  objectId: string
  displayName: string
}

function e2eIdentity(objectId: string): E2eIdentity {
  const canonicalObjectId = normalizeCanonicalUuid(objectId)
  if (canonicalObjectId === null)
    throw new Error(`Invalid E2E Entra identity ${objectId}.`)
  return {
    objectId: canonicalObjectId,
    displayName:
      canonicalObjectId === DEVELOPMENT_ENTRA_OBJECT_ID
        ? 'Development Researcher'
        : `Test Researcher ${canonicalObjectId.slice(0, 8)}`,
  }
}

export async function loginFrom(
  page: Page,
  path: string,
  objectId: string = DEVELOPMENT_ENTRA_OBJECT_ID,
): Promise<void> {
  const selected = e2eIdentity(objectId)
  const entry = new URL(path, E2E_ORIGIN)
  if (entry.origin !== E2E_ORIGIN) throw new Error('Expected a local Studio URL.')
  const destination = entry.pathname === e2eStudioPath('/auth/login')
    ? e2eStudioPath('/projects')
    : entry.pathname
  // The mock server's interactive form links to Google Fonts. Keep the form,
  // both redirects and Studio's own asset requests on their normal paths.
  const fontHost = (url: URL) => url.hostname === 'fonts.googleapis.com'
  await page.route(fontHost, (route) => {
    const request = route.request()
    if (request.resourceType() !== 'stylesheet' ||
        new URL(request.frame().url()).pathname !== '/dev/authorize')
      return route.fallback()
    return route.fulfill({ contentType: 'text/css', body: '' })
  })
  try {
    await page.goto(entry.href)
    await page.locator('input[name="username"]').fill(selected.displayName)
  } finally {
    if (!page.isClosed()) await page.unroute(fontHost)
  }
  await page.locator('textarea[name="claims"]').fill(
    JSON.stringify({
      tid: DEVELOPMENT_ENTRA_TENANT_ID,
      oid: selected.objectId,
      name: selected.displayName,
    }),
  )
  const [callback] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().isNavigationRequest() &&
        response.request().method() === 'GET' && url.origin === E2E_ORIGIN &&
        url.pathname === e2eStudioPath('/auth/callback')
    }),
    page.locator('input[type="submit"]').click(),
  ])
  expect(callback.status(), 'Studio sign-in callback must redirect').toBe(302)
  await page.waitForURL((url) => url.origin === E2E_ORIGIN && url.pathname === destination)
}
export async function loginResearcher(
  page: Page,
  objectId: string = DEVELOPMENT_ENTRA_OBJECT_ID,
): Promise<void> {
  await loginFrom(
    page,
    `${e2eStudioPath('/auth/login')}?${new URLSearchParams({
      fragmentCaptured: '1',
    })}`,
    objectId,
  )
}
