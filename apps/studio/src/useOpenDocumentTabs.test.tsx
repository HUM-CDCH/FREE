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
