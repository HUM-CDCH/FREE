import { strFromU8, unzipSync } from 'fflate'
import { chromium } from '@playwright/test'
import { mkdirSync, mkdtempSync, readFileSync, copyFileSync, renameSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { resolve, join } from 'node:path'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
const run = promisify(execFile),
  script = join(import.meta.dirname, 'dialog.ps1')
const exe = resolve('src-tauri/target/debug/free-desktop.exe')
const mode = process.argv[2]
const model = process.env.FREE_TEST_MODEL
assert(process.platform === 'win32' && ['m1', 'quit', 'notray', 'advice'].includes(mode))
if (mode === 'notray' && process.argv[3] !== '--isolated') {
  execFileSync(
    resolve('python/.venv/Scripts/python.exe'),
    ['-IB', join(import.meta.dirname, 'notray.py'), process.execPath, import.meta.filename],
    { windowsHide: true, stdio: 'inherit' },
  )
  process.exit(0)
}
if (mode !== 'notray') assert(model, 'Set FREE_TEST_MODEL to run the synthetic PDFs against your signed-in Codex CLI.')
mkdirSync('.scratch', { recursive: true })
const root = mkdtempSync(resolve('.scratch', 'windows-'))
const archive = join(root, 'Archivio à con spazi')
const dbPath = join(archive, 'archive.sqlite')
console.log('Test profile', root)
const started = Date.now(),
  log = (...a) => console.log(Math.round((Date.now() - started) / 100) / 10, ...a)
let child, env, closed, browser, page
let sent = 0
const sentinel = createServer((req, res) => {
  sent++
  res.writeHead(401)
  res.end()
})
const port = async (server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return server.address().port
}
const url = 'http://127.0.0.1:' + (await port(sentinel)) + '/v1'
const fixture = resolve('.scratch/fixtures')
const button = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first()
const label = (name) => page.getByLabel(name, { exact: true }).filter({ visible: true }).first()
const byText = (s) => page.getByText(s, { exact: true }).filter({ visible: true }).first()
const right = () => page.getByRole('complementary', { name: 'Chat, template and results' })
async function owned() {
  const command =
    "function Find-FreeChild([int]$ParentId){Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$ParentId)|ForEach-Object{$_.ProcessId;Find-FreeChild $_.ProcessId}};Find-FreeChild " +
    child.pid
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    timeout: 16000,
  })
  return stdout
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((x) => x > 0)
}
async function gone(ids) {
  await until(
    () =>
      ids.every((id) => {
        try {
          process.kill(id, 0)
          return false
        } catch {
          return true
        }
      }),
    10000,
  )
  log('terminated descendants', ids.length)
}
const click = (name) => button(name).click()
const shot = async (n) => page.screenshot({ path: join(root, n + '.png'), animations: 'disabled', timeout: 8000 })
async function openDesktopAction(name) {
  const menu = page.locator('[aria-label="Desktop actions"]').getByRole('button', { name, exact: true })
  if (!(await menu.isVisible())) await click('Local archive')
  await menu.click()
}
const os = async (action, file = '') => {
  const result = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      script,
      '-TargetPid',
      String(child.pid),
      '-Action',
      action,
      ...(file ? ['-FileName', file] : []),
    ],
    { windowsHide: true, timeout: 22000 },
  )
  log(action, result.stdout.trim().slice(0, 170))
  return result.stdout.trim()
}
const query = (sql, ...args) => {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...args)
  } finally {
    db.close()
  }
}
const latest = () => query('SELECT id,state,version,epoch,intent,error FROM job ORDER BY rowid DESC LIMIT 1')[0]
const until = async (check, ms = 120000) => {
  const deadline = Date.now() + ms
  do {
    const result = await check()
    if (result) return result
    await wait(150)
  } while (Date.now() < deadline)
  throw Error('Timeout ' + check.toString().slice(0, 120))
}
async function boot(offline = false, recovery = false) {
  const tmp = createServer()
  const debug = await port(tmp)
  await new Promise((r) => tmp.close(r))
  env = {
    ...process.env,
    KEI_EXTRACT_URL: url + '/chat/completions',
    KEI_EXTRACT_MODEL: 'forbidden',
    FREE_DESKTOP_PROFILE: archive,
    WEBVIEW2_USER_DATA_FOLDER: join(root, 'WebView'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' +
      debug +
      ' --no-first-run --disable-background-networking --disable-sync --no-default-browser-check',
  }
  if (offline) {
    env.CODEX_HOME = join(root, 'signed-out')
    mkdirSync(env.CODEX_HOME, { recursive: true })
  }
  child = spawn(exe, [], { env, cwd: root, windowsHide: true, stdio: 'ignore' })
  closed = new Promise((r) => child.once('exit', r))
  log('start', child.pid)
  const address = 'http://127.0.0.1:' + debug
  await until(async () => {
    if (child.exitCode !== null) throw Error('native app exited ' + child.exitCode)
    try {
      const tabs = await (await fetch(address + '/json/list', { signal: AbortSignal.timeout(700) })).json()
      return tabs.some((t) => t.url.startsWith('http://tauri.localhost') && t.type === 'page')
    } catch {
      return false
    }
  }, 26000)
  browser = await chromium.connectOverCDP(address, { timeout: 15000 })
  page = await until(
    () =>
      browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().startsWith('http://tauri.localhost')),
    12000,
  )
  assert(page)
  page.setDefaultTimeout(13000)
  page.on('pageerror', (e) => log('webview error', e.message))
  page.on('console', (m) => {
    if (['warning', 'error'].includes(m.type())) log('console', m.text().slice(0, 130))
  })
  await button(recovery ? 'Restore from backup' : 'Local archive').waitFor()
  if (!recovery) {
    const wizard = page.getByRole('dialog', { name: 'Easy setup', exact: true })
    if (await wizard.isVisible().catch(() => false)) {
      await wizard.getByRole('button', { name: 'Skip for now', exact: true }).click()
      await wizard.getByRole('heading', { name: 'Step 2 of 2 · PDF parsing models', exact: true }).waitFor()
      await wizard.getByRole('button', { name: 'Skip for now', exact: true }).click()
      await wizard.waitFor({ state: 'hidden' })
    }
  }
  log('UI ready', page.url())
}
async function exit() {
  const direct = page.locator('main').getByRole('button', { name: 'Quit FREE', exact: true })
  if (await direct.isVisible()) await direct.click()
  else await openDesktopAction('Quit FREE')
  const code = await Promise.race([closed, wait(10000).then(() => -2)])
  assert.equal(code, 0)
  await browser.close().catch(() => {})
  log('exit', code)
  child = null
}
async function openProjectPage(name) {
  const back = page.getByRole('button', { name: 'Open project ' + name, exact: true })
  if (await back.isVisible()) {
    await back.click()
  } else if (!(await page.getByRole('region', { name: 'Project', exact: true }).isVisible())) {
    await page.getByRole('heading', { name, exact: true }).first().click()
  }
  await page.getByRole('region', { name: 'Project', exact: true }).waitFor()
}
async function openLatestRun(projectName) {
  await openProjectPage(projectName)
  const projectPanel = page.getByRole('region', { name: 'Project', exact: true })
  await projectPanel.getByRole('button', { name: 'Runs & exports', exact: true }).click()
  await projectPanel.getByRole('navigation', { name: 'Extractions' }).getByRole('button').first().click()
  await right().getByRole('region', { name: 'Extraction', exact: true }).waitFor()
}
async function project() {
  await click('Create your first project')
  await label('Project name').fill('Collezione cartografica')
  await click('Create')
  await page.getByRole('heading', { name: 'Collezione cartografica', exact: true }).first().waitFor()
  await openDesktopAction('Configure models')
  await page.locator('select[name="model"]').selectOption(model)
  await click('Save connection')
  await button('Test connection').waitFor()
  await click('Close')
  await shot('project')
  log('project + local Codex')
}
async function importFile(name, projectName = 'Collezione cartografica') {
  const path = join(root, name + '.pdf')
  copyFileSync(join(fixture, name + '.pdf'), path)
  log('import', name)
  await openProjectPage(projectName)
  await page.getByRole('button', { name: /Drop PDFs here or browse/i }).click()
  await os('file', path)
  const docButton = page.getByRole('region', { name: 'Documents' }).getByRole('button', { name: new RegExp('^' + name + '\\.pdf') })
  await docButton.waitFor({ timeout: 220000 })
  await docButton.click()
  await page.locator('canvas').first().waitFor({ timeout: 15000 })
  await wait(350)
  await shot('import-' + name)
  log('imported', name)
}
async function schema(article) {
  const viewTemplate = right().getByRole('button', { name: /^Open template:/ })
  if (await viewTemplate.isVisible()) await viewTemplate.click()
  await right().getByRole('button', { name: 'Create template', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Template', exact: true })
  await editor.waitFor()
  await editor.getByRole('combobox', { name: 'Record scope' }).selectOption(article ? 'document' : 'records')
  await editor.getByRole('textbox', { name: 'Description', exact: true }).fill(article ? 'Article' : 'Catalog entry')
  const addField = async (name, type, notes) => {
    await editor.getByRole('button', { name: '+ Add field', exact: true }).click()
    await editor.getByRole('textbox', { name: 'Field name', exact: true }).fill(name)
    await editor.getByRole('combobox', { name: 'Field type', exact: true }).selectOption(type)
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    if (notes) {
      await editor.getByRole('button', { name: 'Add note to ' + name, exact: true }).click()
      await editor.getByRole('textbox', { name: 'Field notes', exact: true }).fill(notes)
      await editor.getByRole('button', { name: 'Save', exact: true }).click()
    }
  }
  if (article) {
    await addField('title', 'string', 'Only the main title. Exclude subtitles and descriptive sentences.')
  } else {
    await addField('id', 'string')
    await addField('year', 'integer')
  }
  await editor.getByRole('button', { name: 'Save template', exact: true }).click()
  await editor.waitFor({ state: 'hidden' })
  await right().getByRole('button', { name: 'Try template', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Confirm extraction', exact: true })
  await dialog.waitFor()
  const confirm = await dialog.innerText()
  assert(confirm.includes(model) && confirm.includes(article ? 'article.pdf' : 'catalog.pdf'))
  await shot('consent-' + (article ? 'article' : 'catalog'))
  await dialog.getByRole('button', { name: 'Confirm send', exact: true }).click()
  await right().getByRole('button', { name: 'Pause', exact: true }).waitFor({ timeout: 20000 })
  log('send approved', latest())
}
async function restoreWindow() {
  const second = spawn(exe, [], { env, cwd: root, windowsHide: true, stdio: 'ignore' })
  assert.equal(await new Promise((r) => second.once('exit', r)), 0)
  assert.match(await os('status'), /visible=True minimized=False/)
  log('T7 second instance', second.pid, child.pid)
}
async function clickEvidence() {
  const view = await right().innerText()
  for (const value of ['A01', '1870', 'A02', '1891']) assert(view.includes(value), value)
  await right().getByText('1891', { exact: true }).first().click()
  await wait(660)
  await shot('evidence')
  assert.equal(await page.getByLabel('Current page').inputValue(), '2')
}
async function correctYear(nextValue = '1892') {
  const reviewPane = right().getByRole('region', { name: 'Review values', exact: true })
  await reviewPane.getByRole('button', { name: 'Edit', exact: true }).click()
  const input = reviewPane.locator('input:visible, textarea:visible').first()
  await input.fill(nextValue)
  await reviewPane.getByRole('button', { name: 'Save correction', exact: true }).click()
  await reviewPane.getByText(nextValue, { exact: true }).first().waitFor()
}
async function exportCsv() {
  const file = join(root, 'FREE.csv')
  assert(!existsSync(file))
  await click('Export')
  await os('file', file)
  await until(() => existsSync(file), 15000)
  const csv = readFileSync(file, 'utf8')
  log('T2', csv)
  assert.match(csv, /A01.*1870/)
  assert((await right().innerText()).includes('1891'))
  assert.match(csv, /A02.*1892/)
  assert.doesNotMatch(csv, /1891/)
}
async function verifyBackup() {
  const picked = join(root, 'Scelta à')
  mkdirSync(picked, { recursive: true })
  const original = 'Collezione cartografica'
  const originalJob = latest()
  assert.equal(query('pragma user_version')[0].user_version, 3)
  await openDesktopAction('Backup & updates')
  const archiveDialog = page.getByRole('dialog', { name: 'Backup & updates', exact: true })
  await archiveDialog.getByRole('button', { name: 'Create backup', exact: true }).click()
  await os('file', picked)
  const status = await archiveDialog.getByText(/^Backup verified in FREE-/).innerText()
  const name = status.match(/FREE-\d+/)[0]
  const path = join(picked, name)
  log('backup', name)
  assert(existsSync(join(path, 'archive.sha256')))
  await shot('backup')
  await archiveDialog.getByRole('button', { name: 'Close', exact: true }).click()
  await openProjectPage(original)
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  await label('Project name').fill('Revisione successiva')
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  await page.getByRole('heading', { name: 'Revisione successiva', exact: true }).first().waitFor()
  async function restore() {
    await click('Restore from backup')
    await os('file', path)
    await os('confirm')
    await page.getByRole('heading', { name: 'Archive ready', exact: true }).waitFor()
    await exit()
    await boot()
    await openLatestRun(original)
    await right().getByText('1892', { exact: true }).first().click()
    await page.locator('canvas').first().waitFor()
    await until(async () => (await page.getByLabel('Current page').inputValue()) === '2', 8000)
    assert((await right().innerText()).includes('1891'))
    const selected = JSON.parse(readFileSync(join(archive, 'selector.json'), 'utf8')).active
    const recovered = new DatabaseSync(join(archive, selected, 'archive.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(
        recovered.prepare('SELECT id,state,version,epoch,intent,error FROM job ORDER BY rowid DESC LIMIT 1').get(),
        originalJob,
      )
      assert.equal(recovered.prepare('SELECT count(*) n FROM connection').get().n, 0)
    } finally {
      recovered.close()
    }
    log('restore OK', selected)
  }
  await openDesktopAction('Backup & updates')
  await restore()
  await shot('restore')
  await exportCsv()
  await openDesktopAction('Backup & updates')
  await page.getByRole('dialog', { name: 'Backup & updates', exact: true }).getByRole('button', { name: 'Open previous archive', exact: true }).click()
  await os('confirm')
  await page.getByRole('heading', { name: 'Archive ready', exact: true }).waitFor()
  await exit()
  await boot()
  await page.getByRole('heading', { name: 'Revisione successiva', exact: true }).first().waitFor()
  await exit()
  log('rollback OK')
  const future = new DatabaseSync(dbPath)
  future.exec('PRAGMA user_version=101')
  future.close()
  await boot(true, true)
  await shot('recovery')
  assert.equal(await page.getByRole('button', { name: 'Local archive', exact: true }).count(), 0)
  await restore()
  await exit()
  assert.equal(query('PRAGMA user_version')[0].user_version, 101)
  log('blocked newer version, recovered')
}
async function suggestion() {
  const chat = process.env.FREE_TEST_CHAT_MODEL
  const schemaModel = process.env.FREE_TEST_SCHEMA_MODEL
  assert(
    chat && schemaModel && new Set([chat, schemaModel, model]).size === 3,
    'Set distinct FREE_TEST_CHAT_MODEL, FREE_TEST_SCHEMA_MODEL and FREE_TEST_MODEL',
  )
  await project()
  await importFile('catalog')
  await openDesktopAction('Configure models')
  const combo = (name) => page.getByRole('combobox', { name, exact: true })
  for (const name of [chat, schemaModel]) {
    await page.locator('select[name="model"]').selectOption(name)
    await click('Save connection')
    await combo('Extraction').locator('option').filter({ hasText: name }).waitFor({ state: 'attached' })
  }
  for (const [role, name] of [
    ['Chat', chat],
    ['Template suggestions', schemaModel],
    ['Extraction', model],
  ]) {
    const select = combo(role)
    const id = await select.locator('option').filter({ hasText: name }).getAttribute('value')
    await select.selectOption(id)
    await until(async () => (await select.inputValue()) === id)
  }
  await shot('roles')
  await click('Close')
  await page.evaluate(() => (document.documentElement.style.zoom = '136%'))
  const manyRecords = right().getByRole('button', { name: /Many records per document/i })
  if (await manyRecords.isVisible()) await manyRecords.click()
  else await right().getByRole('combobox', { name: 'Record scope' }).selectOption('records')
  for (const [i, [buttonName, target, question]] of [
    [
      'Ask',
      chat,
      'I want to extract the code and year of each catalog entry. Which field types do you recommend? Answer in one sentence.',
    ],
    [
      'Suggest template',
      schemaModel,
      'Propose exactly two fields for each catalog entry, in this order: id of type string for the entry code, year of type integer for the entry year.',
    ],
  ].entries()) {
    await right().getByRole('textbox', { name: 'Message', exact: true }).fill(question)
    await right().getByRole('button', { name: buttonName, exact: true }).click()
    await right().getByRole('button', { name: 'Confirm send', exact: true }).waitFor()
    const consent = await right().innerText()
    assert(consent.includes(target) && consent.includes('codex://local') && consent.includes(question))
    await right().getByRole('button', { name: 'Confirm send', exact: true }).click()
    await right().getByRole('log').locator('article').nth(i).waitFor({ timeout: 180000 })
    const rows = query('SELECT body FROM advice ORDER BY ordinal')
    assert.equal(rows.length, i + 1)
    assert.equal(JSON.parse(rows[i].body).target.model, target)
    assert.equal(query('SELECT * FROM schema_revision').length, 0)
    log('T5a', buttonName)
  }
  await shot('proposal')
  await right().getByRole('button', { name: 'Open draft', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Template', exact: true })
  await editor.waitFor()
  await editor.getByRole('textbox', { name: 'Description', exact: true }).fill('A single catalogue entry')
  await editor.getByRole('listitem', { name: 'id', exact: true }).waitFor()
  await editor.getByRole('listitem', { name: 'year', exact: true }).waitFor()
  await shot('draft')
  await editor.getByRole('button', { name: 'Save template', exact: true }).click()
  await editor.waitFor({ state: 'hidden' })
  await right().getByText('Draft', { exact: true }).waitFor()
  assert.equal(await right().getByRole('button', { name: 'Approve template', exact: true }).count(), 0)
  assert(await right().getByRole('button', { name: 'Run extraction', exact: true }).isDisabled())
  await right().getByRole('button', { name: 'Try template', exact: true }).click()
  const confirmDialog = page.getByRole('dialog', { name: 'Confirm extraction', exact: true })
  await confirmDialog.waitFor()
  assert((await confirmDialog.innerText()).includes(model))
  await confirmDialog.getByRole('button', { name: 'Confirm send', exact: true }).click()
  await right().getByRole('button', { name: 'Approve template', exact: true }).waitFor({ timeout: 200000 })
  assert.equal(latest().state, 'complete')
  await right().getByRole('button', { name: 'Approve template', exact: true }).click()
  await until(() => query('SELECT approved FROM schema_revision')[0].approved === 1)
  log('T5a approved sample', latest().version)
  await clickEvidence()
  await exit()
  renameSync(join(root, 'catalog.pdf'), join(root, 'catalog.pdf.moved'))
  await boot(true)
  await page.evaluate(() => (document.documentElement.style.zoom = '136%'))
  await openLatestRun('Collezione cartografica')
  await right().getByText('1891', { exact: true }).first().waitFor()
  await clickEvidence()
  await correctYear('1892')
  await shot('corrected')
  await exportCsv()
  for (const format of ['xlsx', 'json']) {
    const file = join(root, 'FREE.' + format)
    await right().getByRole('combobox', { name: 'Format', exact: true }).selectOption(format)
    await click('Export')
    await os('file', file)
    await until(() => existsSync(file))
  }
  const report = JSON.parse(readFileSync(join(root, 'FREE.json'), 'utf8'))
  assert.equal(report.version, latest().version)
  assert.equal(report.revision, 1)
  assert.deepEqual(report.records, [
    { id: 'A01', year: 1870 },
    { id: 'A02', year: 1892 },
  ])
  const book = unzipSync(readFileSync(join(root, 'FREE.xlsx')))
  assert.match(strFromU8(book['xl/worksheets/sheet1.xml']), /<v>1892<\/v>/)
  assert.match(strFromU8(book['xl/worksheets/sheet3.xml']), /<v>1891<\/v>/)
  await right().getByRole('button', { name: 'Back to chat', exact: true }).click()
  await right().getByRole('button', { name: 'Open draft', exact: true }).waitFor()
  assert.equal(await right().getByRole('log').locator('article').count(), 2)
  await exit()
  log('T5a corrected and exported', report.version, report.revision)
}

async function main() {
  await boot()
  await shot('start')
  if (mode === 'advice') return suggestion()
  if (mode === 'notray') {
    const configure = button('Configure Codex')
    await configure.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('select[name="provider"]').inputValue(), 'codex-cli')
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
    assert(await configure.evaluate((element) => document.activeElement === element))
    assert.equal(query('SELECT * FROM connection').length, 0)
    assert.match(await os('notray'), /visible=True minimized=True/)
    await restoreWindow()
    await openDesktopAction('Backup & updates')
    const archiveDialog = page.getByRole('dialog', { name: 'Backup & updates', exact: true })
    await archiveDialog.locator('summary').filter({ hasText: 'Local report' }).click()
    await archiveDialog.getByRole('button', { name: 'Generate report', exact: true }).click()
    const report = await archiveDialog.getByRole('textbox', { name: 'Local report', exact: true }).inputValue()
    assert.match(report, /^FREE [0-9.]+\nSystem win32 x64\n/)
    assert.match(report, /Archive ready\nSchema 3\n/)
    assert(!report.includes(root))
    await archiveDialog.locator('summary').filter({ hasText: 'Updates' }).click()
    await archiveDialog.getByRole('button', { name: 'Check for updates', exact: true }).click()
    await archiveDialog.getByText('Updates are not configured', { exact: false }).waitFor()
    assert.equal(await archiveDialog.getByRole('button', { name: /Download and install/ }).count(), 0)
    await archiveDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await exit()
    return
  }
  if (mode === 'quit') {
    await project()
    await importFile('catalog')
    await schema(false)
    const id = latest().id
    assert.match(await os('close'), /visible=False/)
    await restoreWindow()
    await openDesktopAction('Quit FREE')
    await os('cancel')
    await wait(400)
    assert(child.exitCode === null)
    log('T7 cancelled exit', latest())
    const ids = await owned()
    await openDesktopAction('Quit FREE')
    await os('confirm')
    assert.equal(await Promise.race([closed, wait(70000).then(() => -2)]), 0)
    await browser.close().catch(() => {})
    child = null
    await gone(ids)
    log('T7 confirmed exit', latest())
    await boot()
    assert.equal(latest().id, id)
    assert.equal(latest().state, 'paused')
    await exit()
    return
  }
  await project()
  await importFile('article')
  await schema(true)
  await right().getByText('Atlante', { exact: true }).first().waitFor({ timeout: 110000 })
  log('T1 Article', latest())
  await shot('article')
  await importFile('catalog')
  await schema(false)
  const catalog = latest().id
  assert.match(await os('close'), /visible=False/)
  await until(() => latest().version > 0, 140000)
  log('T7 saved while hidden', latest())
  assert.equal(latest().state, 'running')
  const ids = await owned()
  child.kill('SIGKILL')
  await closed
  await browser.close().catch(() => {})
  child = null
  await gone(ids)
  await boot(true)
  await openLatestRun('Collezione cartografica')
  await right().getByRole('button', { name: 'Resume', exact: true }).waitFor()
  assert.equal(latest().state, 'interrupted')
  log('T3 recovered', latest())
  await openDesktopAction('Configure models')
  await page
    .locator('select[name="provider"]')
    .selectOption('openai-compatible')
  await page.locator('input[name="model"]').fill('forbidden')
  await page.locator('input[name="url"]').fill(url)
  await click('Save connection')
  await page
    .getByText(/forbidden/)
    .first()
    .waitFor({ state: 'attached' })
  await click('Close')
  await right().getByRole('button', { name: 'Resume', exact: true }).click()
  const confirmDialog = page.getByRole('dialog', { name: 'Confirm extraction', exact: true })
  await confirmDialog.waitFor()
  await shot('resume')
  assert((await confirmDialog.innerText()).includes(model))
  const accept = confirmDialog.locator('input[type="checkbox"][required]')
  const sendBtn = confirmDialog.getByRole('button', { name: 'Confirm send', exact: true })
  const unknownBefore = query('SELECT count(*) n FROM call WHERE job=? AND answered=0', catalog)[0].n
  assert.equal(await accept.count(), unknownBefore > 0 ? 1 : 0)
  if (unknownBefore > 0) {
    assert(await sendBtn.isDisabled())
    assert.equal(latest().state, 'interrupted')
    await accept.check()
  }
  const previous = latest().version
  await sendBtn.click()
  await until(() => latest().state === 'failed', 55000)
  assert.equal(latest().id, catalog)
  assert.equal(latest().error, 'credential_rejected')
  assert.equal(latest().version, previous)
  assert.equal(sent, 0)
  log('T3 Codex disconnected', latest())
  await shot('signed-out')
  await exit()
  await boot()
  await openLatestRun('Collezione cartografica')
  await right().getByRole('button', { name: 'Resume', exact: true }).click()
  const resumeDialog = page.getByRole('dialog', { name: 'Confirm extraction', exact: true })
  await resumeDialog.waitFor()
  const pending = resumeDialog.locator('input[type="checkbox"][required]')
  const unknownAfter = query('SELECT count(*) n FROM call WHERE job=? AND answered=0', catalog)[0].n
  assert.equal(await pending.count(), unknownAfter > 0 ? 1 : 0)
  if (unknownAfter > 0) await pending.check()
  await resumeDialog.getByRole('button', { name: 'Confirm send', exact: true }).click()
  await right().getByText('1891', { exact: true }).first().waitFor({ timeout: 140000 })
  log('T1 Catalog', latest())
  assert.equal(latest().id, catalog)
  assert.equal(latest().state, 'complete')
  await clickEvidence()
  await correctYear('1892')
  await shot('correction')
  await exit()
  for (const name of ['article', 'catalog']) renameSync(join(root, name + '.pdf'), join(root, name + '.pdf.moved'))
  await boot()
  await openLatestRun('Collezione cartografica')
  await right().getByText('1892', { exact: true }).first().waitFor()
  await right().getByText('1892', { exact: true }).first().click()
  await page.locator('canvas').first().waitFor()
  await wait(500)
  await shot('reopened')
  await exportCsv()
  const first = join(root, 'First.csv')
  renameSync(join(root, 'FREE.csv'), first)
  await verifyBackup()
  assert.deepEqual(readFileSync(join(root, 'FREE.csv')), readFileSync(first))
}
try {
  await main()
  assert.equal(sent, 0)
  log('sentinel', sent)
} catch (e) {
  log(
    'FAIL',
    e.message,
    e.stdout || '',
    e.stderr?.slice(-250),
    e.stack
      .split('\n')
      .filter((l) => l.includes('windows.mjs'))
      .slice(-3),
  )
  if (page) {
    log(
      'view',
      (
        await page
          .locator('body')
          .innerText({ timeout: 2300 })
          .catch(() => '')
      ).slice(-750),
    )
    await shot('error').catch(() => {})
  }
  if (existsSync(dbPath)) {
    try {
      log('last job', latest())
    } catch {}
  }
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  if (child && child.exitCode === null) {
    child.kill('SIGKILL')
    await closed
  }
  sentinel.close()
  process.exit(process.exitCode ?? 0)
}
