import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Invoke, UpdateView } from '../ui/Archive.tsx'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub CSS imports pulled in by shared Studio UI primitives when testing in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { shortCircuit: true, format: 'module', source: '' }
    return nextLoad(url, context)
  },
})

const { default: Archive, createArchiveControl } = await import('../ui/Archive.tsx')

function setup(handler: Invoke) {
  const calls: Array<{ method: string; params?: object }> = []
  const lockEvents: boolean[] = []
  const busy: string[] = []
  const notices: string[] = []
  const errors: string[] = []
  const views: UpdateView[] = []
  let refreshed = 0

  const invoke: Invoke = async (method, params) => {
    calls.push({ method, params })
    return handler(method, params)
  }

  const control = createArchiveControl(invoke, (locked) => lockEvents.push(locked))
  const callbacks = (active = false) => ({
    active,
    setBusy: (value: string) => busy.push(value),
    setNotice: (value: string) => notices.push(value),
    setError: (value: string) => errors.push(value),
    refresh: () => { refreshed++ },
  })
  const show = (view: UpdateView) => views.push(view)

  return { control, callbacks, show, calls, lockEvents, busy, notices, errors, views, refreshed: () => refreshed }
}

test('same-tick backup blocks installUpdate, checkUpdate and dismissal before React renders', async () => {
  const gate = Promise.withResolvers<string>()
  const x = setup(async (method) => {
    assert.equal(method, 'backup')
    return gate.promise as never
  })

  // Trigger backup and installUpdate synchronously in the same tick before any re-render.
  const backupRun = x.control.archive('backup', x.callbacks())
  assert.equal(x.control.locked, true)
  const installRun = x.control.update('1.0.1', x.show)
  const checkRun = x.control.update(undefined, x.show)
  const restoreRun = x.control.archive('restore', x.callbacks())

  assert.equal(await installRun, false)
  assert.equal(await checkRun, false)
  assert.equal(await restoreRun, false)
  assert.deepEqual(x.calls.map((c) => c.method), ['backup'])
  assert.deepEqual(x.views, [])
  assert.deepEqual(x.lockEvents, [true])

  gate.resolve('FREE-88')
  assert.equal(await backupRun, true)
  assert.equal(x.control.locked, false)
  assert.deepEqual(x.lockEvents, [true, false])
  assert.equal(x.notices.at(-1), 'Backup verified in FREE-88.')
  assert.equal(x.busy.at(-1), '')
})

test('same-tick installUpdate blocks archive mutations and releases lock after failure', async () => {
  const gate = Promise.withResolvers<void>()
  let allowNext = false
  const x = setup(async (method, params) => {
    if (method === 'installUpdate') {
      assert.deepEqual(params, { version: '1.0.1' })
      return gate.promise as never
    }
    assert.equal(allowNext, true)
    assert.equal(method, 'restore')
    return true as never
  })

  const installRun = x.control.update('1.0.1', x.show)
  assert.equal(x.control.locked, true)
  const restoreRun = x.control.archive('restore', x.callbacks())
  const backupRun = x.control.archive('backup', x.callbacks())
  const rollbackRun = x.control.archive('rollback', x.callbacks())

  assert.equal(await restoreRun, false)
  assert.equal(await backupRun, false)
  assert.equal(await rollbackRun, false)
  assert.deepEqual(x.calls, [{ method: 'installUpdate', params: { version: '1.0.1' } }])
  assert.deepEqual(x.lockEvents, [true])

  gate.reject(new Error('update_changed'))
  assert.equal(await installRun, false)
  assert.equal(x.control.locked, false)
  assert.deepEqual(x.lockEvents, [true, false])
  assert.deepEqual(x.views.at(-1), { error: 'The available version has changed. Check for updates again.' })

  // After failure releases the lock, restore succeeds and triggers refresh.
  allowNext = true
  assert.equal(await x.control.archive('restore', x.callbacks()), true)
  assert.equal(x.refreshed(), 1)
  assert.equal(x.control.locked, false)
})

test('checkUpdate does not lock archive actions, while active work blocks backup but allows exit', async () => {
  const checkGate = Promise.withResolvers<{ installed: string; version: string | null; origin: string }>()
  const exitGate = Promise.withResolvers<boolean>()
  const x = setup(async (method) => {
    if (method === 'checkUpdate') return checkGate.promise as never
    if (method === 'exit') return exitGate.promise as never
    throw new Error('unexpected ' + method)
  })

  const checkRun = x.control.update(undefined, x.show)
  assert.equal(x.control.locked, false)
  // Duplicate checkUpdate in the same tick is ignored.
  assert.equal(await x.control.update(undefined, x.show), false)
  // Active work blocks backup without acquiring the lock.
  assert.equal(await x.control.archive('backup', x.callbacks(true)), false)
  assert.equal(x.control.locked, false)

  // Exit is still permitted while work is active and acquires the synchronous lock.
  const exitRun = x.control.archive('exit', x.callbacks(true))
  assert.equal(x.control.locked, true)
  assert.equal(await x.control.update('1.0.1', x.show), false)

  checkGate.resolve({ installed: '1.0.0', version: '1.0.1', origin: 'https://downloads.example.invalid' })
  assert.equal(await checkRun, true)
  // Lock stays held by exit until exit settles.
  assert.equal(x.control.locked, true)

  exitGate.resolve(false)
  assert.equal(await exitRun, true)
  assert.equal(x.control.locked, false)
  assert.deepEqual(x.calls.map((c) => c.method), ['checkUpdate', 'exit'])
})

test('cancelled folder choice and invalid backup name leave state clean and unlock controls', async () => {
  const replies: unknown[] = [false, '../escape', true]
  const x = setup(async () => replies.shift() as never)

  assert.equal(await x.control.archive('backup', x.callbacks()), true)
  assert.equal(x.notices.at(-1), '')
  assert.equal(x.errors.at(-1), '')
  assert.equal(x.refreshed(), 0)
  assert.equal(x.control.locked, false)

  assert.equal(await x.control.archive('backup', x.callbacks()), false)
  assert.equal(x.errors.at(-1), 'The operation failed. Try again or reopen FREE.')
  assert.equal(x.control.locked, false)

  assert.equal(await x.control.archive('rollback', x.callbacks()), true)
  assert.equal(x.refreshed(), 1)
  assert.equal(x.control.locked, false)
})

test('Archive renders English modal, recovery and restart screens without a project', () => {
  const noop = () => {}
  const recoveryHtml = renderToStaticMarkup(
    React.createElement(Archive, {
      status: { recovery: true, previous: false, restart: false, error: 'invalid_archive' },
      active: false,
      close: noop,
      refresh: noop,
    }),
  )
  assert.match(recoveryHtml, /<main[^>]*>.*Archive recovery.*<\/main>/)
  assert.ok(recoveryHtml.includes('Invalid archive. Choose a complete backup in a local folder without links.'))
  assert.ok(recoveryHtml.includes('Restore from backup'))
  assert.ok(recoveryHtml.includes('Quit FREE'))
  assert.ok(recoveryHtml.includes('Local report'))
  assert.ok(!recoveryHtml.includes('Create backup'))
  assert.ok(!recoveryHtml.includes('Check for updates'))

  const restartHtml = renderToStaticMarkup(
    React.createElement(Archive, {
      status: { recovery: false, previous: false, restart: true },
      active: false,
      close: noop,
      refresh: noop,
    }),
  )
  assert.match(restartHtml, /<main[^>]*>.*Archive ready.*<\/main>/)
  assert.ok(restartHtml.includes('Quit FREE'))
  assert.ok(!restartHtml.includes('Restore from backup'))

  const modalHtml = renderToStaticMarkup(
    React.createElement(Archive, {
      status: { recovery: false, previous: true, restart: false },
      active: false,
      close: noop,
      refresh: noop,
    }),
  )
  assert.ok(modalHtml.includes('Backup &amp; updates'))
  assert.ok(modalHtml.includes('Create backup'))
  assert.ok(modalHtml.includes('Restore from backup'))
  assert.ok(modalHtml.includes('Open previous archive'))
  assert.ok(modalHtml.includes('Updates'))
  assert.ok(modalHtml.includes('Local report'))
  assert.ok(modalHtml.includes('Close'))
})
