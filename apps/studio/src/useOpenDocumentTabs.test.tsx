// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import {
  useDocumentNavigation,
  useOpenDocumentTabs,
} from './useOpenDocumentTabs'
import type { Route } from './projectNavigation'
test('the tab to return to is correct even before the next React render', () => {
  const { result } = renderHook(() => useOpenDocumentTabs(), {
    wrapper: StrictMode,
  })
  const tabs = result.current
  act(() => {
    tabs.open('p', 'x', 'alpha')
    tabs.open('q', 'other', 'beta')
    tabs.open('p', 'y', 'gamma')
    tabs.open('p', 'z', 'delta')
    tabs.activate('p', 'y')
    expect(tabs.close('p', 'y')).toBe('z')
    expect(tabs.close('p', 'z')).toBe('x')
    expect(tabs.close('p', 'x')).toBeNull()
  })
  expect(result.current.tabsFor('p')).toHaveLength(0)
  expect(result.current.activeSourceDocumentIdFor('q')).toBe('other')
})

const doc = { sourceDocumentId: 'old', name: 'document.pdf' }
const fresh = { sourceDocumentId: 'new', name: doc.name }
const selected: Route = {
  kind: 'document',
  projectContextId: 'p',
  sourceDocumentId: 'old',
}
const project: Route = {
  kind: 'project',
  projectContextId: 'p',
  tab: 'sources',
}
function setup() {
  const onNavigate = vi.fn()
  const hook = renderHook(
    ({ route, documents }: { route: Route; documents: (typeof doc)[] }) => {
      const openedName = documents.find(
        (tab) =>
          route.kind === 'document' &&
          tab.sourceDocumentId === route.sourceDocumentId,
      )?.name
      return useDocumentNavigation(route, onNavigate, openedName, documents)
    },
    { initialProps: { route: selected as Route, documents: [doc] } },
  )
  return { ...hook, onNavigate }
}
test('a background refresh before navigation commits does not reopen a just closed document', () => {
  const { result, rerender, onNavigate } = setup()
  expect(result.current.tabBar?.tabs).toEqual([doc])
  act(() => result.current.tabBar!.onClose('old'))
  expect(onNavigate).toHaveBeenCalledWith(project)
  expect(result.current.tabBar).toBeNull()
  rerender({ route: selected, documents: [{ ...doc }] })
  expect(result.current.tabBar).toBeNull()
  expect(onNavigate).toHaveBeenCalledTimes(1)
})
test('retire a replaced source without leaving the project page', () => {
  const { result, rerender, onNavigate } = setup()
  rerender({ route: project, documents: [doc] })
  expect(result.current.tabBar?.activeSourceDocumentId).toBe('old')
  rerender({ route: project, documents: [fresh] })
  expect(result.current.tabBar).toBeNull()
  expect(onNavigate).not.toHaveBeenCalled()
  rerender({
    route: { ...selected, sourceDocumentId: 'new' },
    documents: [fresh],
  })
  expect(result.current.tabBar?.tabs).toEqual([fresh])
  expect(onNavigate).not.toHaveBeenCalled()
})

test('beforeNavigate guards tab activation, active tab close, and opening another document without desynchronizing the tab bar (Round 5 MEDIUM #7)', async () => {
  const docA = { sourceDocumentId: 'doc-a', name: 'a.pdf' }
  const docB = { sourceDocumentId: 'doc-b', name: 'b.pdf' }
  const docC = { sourceDocumentId: 'doc-c', name: 'c.pdf' }
  let allowNavigation = false
  const beforeNavigate = vi.fn(async () => allowNavigation)
  const onNavigate = vi.fn()
  const routeA: Route = { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-a' }

  const hook = renderHook(
    ({ route, documents }: { route: Route; documents: (typeof docA)[] }) => {
      const openedName = documents.find(
        (tab) => route.kind === 'document' && tab.sourceDocumentId === route.sourceDocumentId,
      )?.name
      return useDocumentNavigation(route, onNavigate, openedName, documents, beforeNavigate)
    },
    { initialProps: { route: routeA as Route, documents: [docA, docB, docC] } },
  )

  // Open B first while allowed so both A and B are in the tab bar, then switch back to A.
  allowNavigation = true
  await act(async () => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
    await Promise.resolve()
  })
  hook.rerender({ route: { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-b' }, documents: [docA, docB, docC] })
  await act(async () => {
    hook.result.current.tabBar!.onActivate('doc-a')
    await Promise.resolve()
  })
  hook.rerender({ route: routeA, documents: [docA, docB, docC] })
  onNavigate.mockClear()
  beforeNavigate.mockClear()

  // Reject navigation (e.g. unresolved template conflict on doc-a):
  allowNavigation = false
  await act(async () => {
    hook.result.current.tabBar!.onActivate('doc-b')
    await Promise.resolve()
  })
  expect(beforeNavigate).toHaveBeenCalledOnce()
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')

  await act(async () => {
    hook.result.current.tabBar!.onClose('doc-a')
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a', 'doc-b'])
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')

  await act(async () => {
    hook.result.current.openSourceDocument('p', 'doc-c', 'c.pdf')
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a', 'doc-b'])

  // Closing an inactive tab (doc-b) while staying on doc-a does NOT invoke beforeNavigate.
  beforeNavigate.mockClear()
  act(() => {
    hook.result.current.tabBar!.onClose('doc-b')
  })
  expect(beforeNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a'])

  // Once allowed again, closing active tab doc-a commits tab removal and navigates to project page.
  allowNavigation = true
  await act(async () => {
    hook.result.current.tabBar!.onClose('doc-a')
    await Promise.resolve()
  })
  expect(beforeNavigate).toHaveBeenCalledOnce()
  expect(hook.result.current.tabBar).toBeNull()
  expect(onNavigate).toHaveBeenCalledWith({ kind: 'project', projectContextId: 'p', tab: 'sources' })
})

test('closing a background tab while its activation awaits beforeNavigate does not reopen it (Round 11 #10)', async () => {
  const docA = { sourceDocumentId: 'doc-a', name: 'a.pdf' }
  const docB = { sourceDocumentId: 'doc-b', name: 'b.pdf' }
  let gate: ReturnType<typeof Promise.withResolvers<boolean>> | null = null
  const beforeNavigate = vi.fn(() => (gate ? gate.promise : true))
  const onNavigate = vi.fn()
  const routeA: Route = { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-a' }

  const hook = renderHook(
    ({ route, documents }: { route: Route; documents: (typeof docA)[] }) => {
      const openedName = documents.find(
        (tab) => route.kind === 'document' && tab.sourceDocumentId === route.sourceDocumentId,
      )?.name
      return useDocumentNavigation(route, onNavigate, openedName, documents, beforeNavigate)
    },
    { initialProps: { route: routeA as Route, documents: [docA, docB] } },
  )

  // Open B in background, then return to A so A is active and B is a background tab.
  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
  })
  hook.rerender({ route: { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-b' }, documents: [docA, docB] })
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  hook.rerender({ route: routeA, documents: [docA, docB] })
  onNavigate.mockClear()
  beforeNavigate.mockClear()

  // Activate background tab B during a slow beforeNavigate guard, then close B before the guard resolves.
  gate = Promise.withResolvers<boolean>()
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-b')
  })
  expect(beforeNavigate).toHaveBeenCalledOnce()
  act(() => {
    hook.result.current.tabBar!.onClose('doc-b')
  })
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a'])

  // Resolve the slow guard with true: B MUST stay closed and A MUST remain active (0 navigations to B).
  await act(async () => {
    gate!.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a'])
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')

  // Round 12 #13: Reopen B in background, then select B from the project sidebar (`openSourceDocument`)
  // while `beforeNavigate` is pending, and close B before the guard resolves -> B MUST stay closed!
  gate = null
  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
  })
  hook.rerender({ route: { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-b' }, documents: [docA, docB] })
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  hook.rerender({ route: routeA, documents: [docA, docB] })
  onNavigate.mockClear()
  beforeNavigate.mockClear()

  gate = Promise.withResolvers<boolean>()
  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
  })
  expect(beforeNavigate).toHaveBeenCalledOnce()
  act(() => {
    hook.result.current.tabBar!.onClose('doc-b')
  })
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a'])

  await act(async () => {
    gate!.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.tabs.map(t => t.sourceDocumentId)).toEqual(['doc-a'])
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')

  // Round 13 #13: Re-selecting active tab A via tab strip OR sidebar cancels a pending background activation of B.
  gate = null
  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
  })
  hook.rerender({ route: { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-b' }, documents: [docA, docB] })
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  hook.rerender({ route: routeA, documents: [docA, docB] })
  onNavigate.mockClear()
  beforeNavigate.mockClear()

  // (a) Click B -> re-click active tab A in tab strip before guard resolves -> stays on A.
  gate = Promise.withResolvers<boolean>()
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-b')
  })
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  await act(async () => {
    gate!.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')

  // (b) Click B -> re-select active doc A via sidebar (`openSourceDocument`) before guard resolves -> stays on A.
  gate = Promise.withResolvers<boolean>()
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-b')
  })
  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-a', 'a.pdf')
  })
  await act(async () => {
    gate!.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
  expect(hook.result.current.tabBar?.activeSourceDocumentId).toBe('doc-a')
})

test('notifies onSupersedeNavigation on active-tab reselect and cancels pending tab activation via cancelPendingNavigation (Round 14 #12)', async () => {
  const docA = { sourceDocumentId: 'doc-a', name: 'a.pdf' }
  const docB = { sourceDocumentId: 'doc-b', name: 'b.pdf' }
  let gate: ReturnType<typeof Promise.withResolvers<boolean>> | null = null
  const beforeNavigate = vi.fn(() => (gate ? gate.promise : true))
  const onNavigate = vi.fn()
  const onSupersedeNavigation = vi.fn()
  const routeA: Route = { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-a' }

  const hook = renderHook(
    ({ route, documents }: { route: Route; documents: (typeof docA)[] }) => {
      const openedName = documents.find(
        (tab) => route.kind === 'document' && tab.sourceDocumentId === route.sourceDocumentId,
      )?.name
      return useDocumentNavigation(route, onNavigate, openedName, documents, beforeNavigate, onSupersedeNavigation)
    },
    { initialProps: { route: routeA as Route, documents: [docA, docB] } },
  )

  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-b', 'b.pdf')
  })
  hook.rerender({ route: { kind: 'document', projectContextId: 'p', sourceDocumentId: 'doc-b' }, documents: [docA, docB] })
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  hook.rerender({ route: routeA, documents: [docA, docB] })
  onNavigate.mockClear()
  onSupersedeNavigation.mockClear()

  // Re-selecting active doc A via tab strip or sidebar MUST invoke onSupersedeNavigation (to cancel pending Shell.navigate).
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-a')
  })
  expect(onSupersedeNavigation).toHaveBeenCalledTimes(1)

  act(() => {
    hook.result.current.openSourceDocument('p', 'doc-a', 'a.pdf')
  })
  expect(onSupersedeNavigation).toHaveBeenCalledTimes(2)

  // Calling cancelPendingNavigation() (e.g. when Shell.navigate(Home) runs) cancels an in-flight tab activation of B.
  gate = Promise.withResolvers<boolean>()
  act(() => {
    hook.result.current.tabBar!.onActivate('doc-b')
  })
  act(() => {
    hook.result.current.cancelPendingNavigation()
  })
  await act(async () => {
    gate!.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(onNavigate).not.toHaveBeenCalled()
})
