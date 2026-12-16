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
  await button(recovery ? 'Ripristina da backup' : 'Nuovo progetto').waitFor()
  log('UI ready', page.url())
}
async function exit() {
  await click('Esci')
  const code = await Promise.race([closed, wait(10000).then(() => -2)])
  assert.equal(code, 0)
  await browser.close().catch(() => {})
  log('exit', code)
  child = null
}
async function project() {
  await click('Nuovo progetto')
  await label('Nome progetto').fill('Collezione cartografica')
  await click('Crea progetto')
  await click('Connessioni')
  await page.locator('input[name="model"]').fill(model)
  await click('Salva connessione')
  await button('Prova connessione').waitFor()
  await click('Chiudi')
  await shot('project')
  log('project + local Codex')
}
async function importFile(name) {
  const path = join(root, name + '.pdf')
  copyFileSync(join(fixture, name + '.pdf'), path)
  log('import', name)
  await click('Importa PDF')
  await os('file', path)
  await page
    .getByText(name + '.pdf')
    .first()
    .waitFor({ state: 'attached', timeout: 220000 })
  await page.locator('canvas').first().waitFor({ timeout: 15000 })
  await wait(350)
  await shot('import-' + name)
  log('imported', name)
}
async function schema(article) {
  await click('Nuovo schema')
  const select = page
    .locator('select')
    .filter({ has: page.locator('option[value="records"]') })
    .first()
  await select.selectOption(article ? 'document' : 'records')
  await page.getByRole('textbox', { name: 'Descrizione', exact: true }).fill(article ? 'Article' : 'Catalog entry')
  const fields = page.getByLabel('Nome campo', { exact: true })
  const types = page.locator('select').filter({ has: page.locator('option[value="integer"]') })
  await fields.first().fill(article ? 'title' : 'id')
  await types.first().selectOption('string')
  if (!article) {
    await click('Aggiungi campo')
    await fields.nth(1).fill('year')
    await types.nth(1).selectOption('integer')
  } else
    await label('Indicazioni per il campo').fill('Only the main title. Exclude subtitles and descriptive sentences.')
  await click('Salva schema')
  await click('Prova schema')
  await button('Conferma invio').waitFor()
  const confirm = await page.locator('body').innerText()
  assert(confirm.includes(model) && confirm.includes(article ? 'article.pdf' : 'catalog.pdf'))
  await shot('consent-' + (article ? 'article' : 'catalog'))
  await click('Conferma invio')
  await button('Pausa').waitFor({ timeout: 20000 })
  log('send approved', latest())
}
async function restoreWindow() {
  const second = spawn(exe, [], { env, cwd: root, windowsHide: true, stdio: 'ignore' })
  assert.equal(await new Promise((r) => second.once('exit', r)), 0)
  assert.match(await os('status'), /visible=True minimized=False/)
  log('T7 second instance', second.pid, child.pid)
}
async function clickEvidence() {
  const view = await page.locator('body').innerText()
  for (const value of ['A01', '1870', 'A02', '1891']) assert(view.includes(value), value)
  await byText('1891').click()
  await wait(660)
  await shot('evidence')
  assert((await page.locator('body').innerText()).includes('Pagina 2 / 2'))
}
async function exportCsv() {
  const file = join(root, 'FREE.csv')
  assert(!existsSync(file))
  await click('Esporta')
  await os('file', file)
  await until(() => existsSync(file), 15000)
  const csv = readFileSync(file, 'utf8')
  log('T2', csv)
  assert.match(csv, /A01.*1870/)
  assert((await page.locator('body').innerText()).includes('1891'))
  assert.match(csv, /A02.*1892/)
  assert.doesNotMatch(csv, /1891/)
}
async function verifyBackup() {
  const picked = join(root, 'Scelta à')
  mkdirSync(picked, { recursive: true })
  const projectName = async () => await label('Progetto').locator('option:checked').innerText()
  const original = await projectName()
  const originalJob = latest()
  assert.equal(query('pragma user_version')[0].user_version, 2)
  await click('Archivio')
  await click('Crea backup')
  await os('file', picked)
  const status = await page.getByText(/^Backup verificato nella cartella/).innerText()
  const name = status.match(/FREE-\d+/)[0]
  const path = join(picked, name)
  log('backup', name)
  assert(existsSync(join(path, 'archive.sha256')))
  await shot('backup')
  await click('Chiudi')
  await click('Gestisci progetto')
  await label('Nome progetto').fill('Revisione successiva')
  await click('Rinomina progetto')
  await until(async () => (await projectName()) === 'Revisione successiva', 5000)
  async function restore() {
    await click('Ripristina da backup')
    await os('file', path)
    await os('confirm')
    await byText('Archivio pronto').waitFor()
    await exit()
    await boot()
    assert.equal(await projectName(), original)
    await byText('1892').click()
    await page.locator('canvas').first().waitFor()
    await page.getByText('Pagina 2 / 2', { exact: false }).first().waitFor()
    assert((await page.locator('body').innerText()).includes('1891'))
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
  await click('Archivio')
  await restore()
  await shot('restore')
  await exportCsv()
  await click('Archivio')
  await click('Torna all’archivio precedente')
  await os('confirm')
  await byText('Archivio pronto').waitFor()
  await exit()
  await boot()
  assert.equal(await projectName(), 'Revisione successiva')
  await exit()
  log('rollback OK')
  const future = new DatabaseSync(dbPath)
  future.exec('PRAGMA user_version=101')
  future.close()
  await boot(true, true)
  await shot('recovery')
  assert.equal(await button('Nuovo progetto').count(), 0)
  await restore()
  await exit()
  assert.equal(query('PRAGMA user_version')[0].user_version, 101)
  log('blocked newer version, recovered')
}
async function suggestion() {
  const chat = process.env.FREE_TEST_CHAT_MODEL
  const schema = process.env.FREE_TEST_SCHEMA_MODEL
  assert(
    chat && schema && new Set([chat, schema, model]).size === 3,
    'Set distinct FREE_TEST_CHAT_MODEL, FREE_TEST_SCHEMA_MODEL and FREE_TEST_MODEL',
  )
  await project()
  await importFile('catalog')
  await click('Connessioni')
  const combo = (name) => page.getByRole('combobox', { name, exact: true })
  for (const name of [chat, schema]) {
    await page.locator('input[name="model"]').fill(name)
    await click('Salva connessione')
    await combo('Estrazione').locator('option').filter({ hasText: name }).waitFor({ state: 'attached' })
  }
  for (const [role, name] of [
    ['Chat', chat],
    ['Suggerimento schema', schema],
    ['Estrazione', model],
  ]) {
    const select = combo(role)
    const id = await select.locator('option').filter({ hasText: name }).getAttribute('value')
    await select.selectOption(id)
    await until(async () => (await select.inputValue()) === id)
  }
  await shot('roles')
  await click('Chiudi')
  await page.evaluate(() => (document.documentElement.style.zoom = '136%'))
  await click('Chat e suggerimenti')
  await combo('Tipo di schema').selectOption('records')
  for (const [i, [buttonName, target, question]] of [
    [
      'Invia alla chat',
      chat,
      'Voglio estrarre il codice e l’anno di ciascuna scheda di un catalogo. Quali tipi di campo consigli? Rispondi in una frase.',
    ],
    [
      'Suggerisci schema',
      schema,
      'Proponi esattamente due campi per ogni scheda di catalogo, in questo ordine. id di tipo string per il codice della voce, year di tipo integer per l’anno della voce.',
    ],
  ].entries()) {
    await label('Messaggio').fill(question)
    await button(buttonName).press('Enter')
    await button('Conferma invio').waitFor()
    const consent = await page.getByRole('dialog').innerText()
    assert(consent.includes(target) && consent.includes('codex://local') && consent.includes(question))
    await button('Conferma invio').press('Enter')
    await page.getByRole('log').locator('article').nth(i).waitFor({ timeout: 180000 })
    const rows = query('SELECT body FROM advice ORDER BY ordinal')
    assert.equal(rows.length, i + 1)
    assert.equal(JSON.parse(rows[i].body).target.model, target)
    assert.equal(query('SELECT * FROM schema_revision').length, 0)
    log('T5a', buttonName)
  }
  await shot('proposal')
  await button('Apri bozza').press('Enter')
  await page.getByRole('textbox', { name: 'Descrizione', exact: true }).fill('A single catalogue entry')
  const names = page.getByLabel('Nome campo', { exact: true })
  assert.deepEqual(await names.evaluateAll((nodes) => nodes.map((i) => i.value)), ['id', 'year'])
  await shot('draft')
  await button('Salva schema').press('Enter')
  await byText('Bozza').waitFor()
  assert.equal(await button('Approva schema').count(), 0)
  assert(await button('Estrai').isDisabled())
  await button('Prova schema').press('Enter')
  await button('Conferma invio').waitFor()
  assert((await page.getByRole('dialog').innerText()).includes(model))
  await button('Conferma invio').press('Enter')
  await button('Approva schema').waitFor({ timeout: 200000 })
  assert.equal(latest().state, 'complete')
  await button('Approva schema').press('Enter')
  await until(() => query('SELECT approved FROM schema_revision')[0].approved === 1)
  log('T5a approved sample', latest().version)
  await clickEvidence()
  await exit()
  renameSync(join(root, 'catalog.pdf'), join(root, 'catalog.pdf.moved'))
  await boot(true)
  await page.evaluate(() => (document.documentElement.style.zoom = '136%'))
  await byText('1891').waitFor()
  await clickEvidence()
  await button('Correggi').press('Enter')
  await label('Nuovo valore').fill('1892')
  await button('Salva correzione').press('Enter')
  await byText('1892').waitFor()
  await shot('corrected')
  await exportCsv()
  for (const format of ['xlsx', 'json']) {
    const file = join(root, 'FREE.' + format)
    await combo('Formato').selectOption(format)
    await button('Esporta').press('Enter')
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
  await click('Schema')
  await click('Chat e suggerimenti')
  await button('Apri bozza').waitFor()
  assert.equal(await page.getByRole('log').locator('article').count(), 2)
  await click('Chiudi')
  await exit()
  log('T5a corrected and exported', report.version, report.revision)
}

async function main() {
  await boot()
  await shot('start')
  if (mode === 'advice') return suggestion()
  if (mode === 'notray') {
    const configure = button('Configura Codex')
    await configure.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('select[name="provider"]').inputValue(), 'codex-cli')
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
    assert(await configure.evaluate((element) => document.activeElement === element))
    assert.equal(query('SELECT * FROM connection').length, 0)
    assert.match(await os('notray'), /visible=True minimized=True/)
    await restoreWindow()
    await click('Archivio')
    await byText('Rapporto locale').click()
    await click('Genera rapporto')
    const report = await label('Rapporto locale').inputValue()
    assert.match(report, /^FREE [0-9.]+\nSistema win32 x64\n/)
    assert.match(report, /Archivio pronto\nSchema 2\n/)
    assert(!report.includes(root))
    await byText('Aggiornamenti').click()
    await click('Verifica aggiornamenti')
    await page.getByText('Gli aggiornamenti non sono configurati', { exact: false }).waitFor()
    assert.equal(await page.getByRole('button', { name: /Scarica e installa/ }).count(), 0)
    await click('Chiudi')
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
    await click('Esci')
    await os('cancel')
    await wait(400)
    assert(child.exitCode === null)
    log('T7 cancelled exit', latest())
    const ids = await owned()
    await click('Esci')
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
  await byText('Atlante').waitFor({ timeout: 110000 })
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
  await button('Riprendi').waitFor()
  assert.equal(latest().state, 'interrupted')
  log('T3 recovered', latest())
  await click('Connessioni')
  await page
    .locator('select')
    .filter({ has: page.locator('option[value="openai-compatible"]') })
    .first()
    .selectOption('openai-compatible')
  await page.locator('input[name="model"]').fill('forbidden')
  await page.locator('input[name="url"]').fill(url)
  await click('Salva connessione')
  await page
    .getByText(/forbidden/)
    .first()
    .waitFor({ state: 'attached' })
  await click('Chiudi')
  await click('Riprendi')
  await button('Conferma invio').waitFor()
  await shot('resume')
  assert((await page.locator('body').innerText()).includes(model))
  const accept = page.getByRole('checkbox', { name: /Accetto il possibile/ })
  if (await accept.count()) {
    await click('Conferma invio')
    assert.equal(latest().state, 'interrupted')
    await accept.check()
  }
  const previous = latest().version
  await click('Conferma invio')
  await until(() => latest().state === 'failed', 55000)
  assert.equal(latest().id, catalog)
  assert.equal(latest().error, 'credential_rejected')
  assert.equal(latest().version, previous)
  assert.equal(sent, 0)
  log('T3 Codex disconnected', latest())
  await shot('signed-out')
  await exit()
  await boot()
  await click('Riprendi')
  await button('Conferma invio').waitFor()
  const pending = page.getByRole('checkbox', { name: /Accetto il possibile/ })
  if (await pending.count()) await pending.check()
  await click('Conferma invio')
  await byText('1891').waitFor({ timeout: 140000 })
  log('T1 Catalog', latest())
  assert.equal(latest().id, catalog)
  assert.equal(latest().state, 'complete')
  await clickEvidence()
  await click('Correggi')
  await label('Nuovo valore').fill('1892')
  await click('Salva correzione')
  await byText('1892').waitFor()
  await shot('correction')
  await exit()
  for (const name of ['article', 'catalog']) renameSync(join(root, name + '.pdf'), join(root, name + '.pdf.moved'))
  await boot()
  await byText('1892').waitFor()
  await byText('1892').click()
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
