import { expect, test } from '@playwright/test'
import { gotoAuthenticated } from './auth.js'
import { openBundledDocument, routeBundledDocument } from './bundledDocument.js'

// The e2e server is Vite, so this runs under the development <meta> policy; the production header derives from the
// same directive table and is pinned by server/contentSecurityPolicy.test.ts and server/static.test.ts.
test('the app shell policy runs the PDF viewer and its worker, and refuses inline script @deterministic', async ({ page }) => {
  await page.addInitScript(() => {
    const violations: string[] = []
    Object.assign(window, { __cspViolations: violations })
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.effectiveDirective} ${event.blockedURI}`))
  })
  await routeBundledDocument(page)
  await gotoAuthenticated(page, '/')
  const missingFonts = await page.evaluate(async () => {
    const variants = [
      ['Albert Sans Variable', 500, 'normal'],
      ['Source Serif 4 Variable', 600, 'normal'],
      ['Source Serif 4 Variable', 400, 'italic'],
      ['IBM Plex Mono', 400, 'normal'],
      ['IBM Plex Mono', 500, 'normal'],
      ['IBM Plex Mono', 600, 'normal'],
    ] as const
    const missing: string[] = []
    for (const [family, weight, style] of variants) {
      const font = `${style} ${weight} 16px "${family}"`
      const faces = await document.fonts.load(font, 'Studio')
      // load() may return the nearest weight or a non-italic substitute.
      if (!faces.some((face) => {
        const [min, max = min] = face.weight.split(' ').map(Number)
        return face.status === 'loaded' && face.style === style && min <= weight && weight <= max
      })) missing.push(font)
    }
    return missing
  })
  expect(missingFonts).toEqual([])
  await openBundledDocument(page)
  await expect(page.locator('.pdfViewer .page')).toHaveCount(6)
  await expect(page.locator('.pdfViewer .page canvas').first()).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)).toEqual([])

  await page.addScriptTag({ content: 'window.__freeInlineScriptRan = true' }).catch(() => undefined)
  expect(await page.evaluate(() => (window as { __freeInlineScriptRan?: boolean }).__freeInlineScriptRan)).toBeUndefined()
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __cspViolations: string[] }).__cspViolations.some((entry) => entry.startsWith('script-src')))).toBe(true)
})
