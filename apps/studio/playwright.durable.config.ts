import { defineConfig } from '@playwright/test'
import { configurePlaywrightStack,playwrightWebServerCommand } from './e2e/playwrightStack.js'

const stack=configurePlaywrightStack({applicationPort:30789,composeProject:'free-durable-extraction-e2e',databaseName:'free_test_durable_browser',oidcPort:30788,postgresPort:31439})
const origin=`http://localhost:${stack.applicationPort}`
const browser=process.env.FREE_DURABLE_E2E_BROWSER??'chromium'
if(!['chromium','chrome'].includes(browser))throw new Error('Choose chromium or chrome for durable browser verification.')
export default defineConfig({testDir:'./e2e',testMatch:'durable-extraction.spec.ts',workers:1,timeout:120_000,
  forbidOnly:Boolean(process.env.CI),
  globalTeardown:'./e2e/globalTeardown.ts',use:{baseURL:origin,channel:browser==='chrome'?'chrome':undefined,trace:'retain-on-failure',actionTimeout:15_000},
  webServer:{command:playwrightWebServerCommand,url:origin,timeout:180_000,env:{DATABASE_URL:stack.databaseUrl,
    KEI_EXP_URL:'http://127.0.0.1:29789',FREE_SOURCE_INBOX:stack.sourceInbox,
    FREE_PLAYWRIGHT_LIFECYCLE_ID:stack.lifecycleId,STUDIO_ORIGIN:origin,STUDIO_BASE_PATH:'/',FREE_ENTRA_REAL:'0',
    FREE_ENTRA_MOCK_ISSUER:stack.oidcIssuer,FREE_ENTRA_MOCK_BROWSER_ISSUER:stack.oidcIssuer}}})
