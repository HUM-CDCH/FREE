import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  defaultHttpProjectApi,
  readLocalStoragePins,
  useProjectApi,
  writeLocalStoragePins,
  type ProjectApi,
} from '../projectApi'

export type ProjectPinsStore = Pick<ProjectApi, 'readPins' | 'togglePin'>

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof (value as PromiseLike<T>).then === 'function'
}

export function useProjectPins<T extends { projectContextId: string }>(
  projects: T[],
  store?: ProjectPinsStore,
) {
  const contextApi = useProjectApi()
  const activeStore: ProjectPinsStore = store ?? contextApi
  const isDefaultLocalStorage = store === undefined && contextApi === defaultHttpProjectApi

  const [pinned, setPinned] = useState<ReadonlySet<string>>(() => {
    if (isDefaultLocalStorage) return readLocalStoragePins()
    try {
      const initial = activeStore.readPins()
      return isPromiseLike(initial) ? new Set() : new Set(initial)
    } catch {
      return new Set()
    }
  })
  const pinnedRef = useRef(pinned)
  const pinsUnsaved = useRef(false)
  const version = useRef(0)

  useEffect(() => {
    pinnedRef.current = pinned
  }, [pinned])

  useEffect(() => {
    if (isDefaultLocalStorage) return
    let active = true
    const loadVersion = ++version.current
    try {
      const result = activeStore.readPins()
      if (!isPromiseLike(result)) {
        const next = new Set(result)
        pinnedRef.current = next
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setPinned(next)
        return
      }
      void result.then(
        (loaded) => {
          if (!active || loadVersion !== version.current) return
          const next = new Set(loaded)
          pinnedRef.current = next
          setPinned(next)
        },
        () => {},
      )
    } catch {
      // Unreadable pin store leaves pins empty until the next successful read or toggle.
    }
    return () => {
      active = false
    }
  }, [activeStore, isDefaultLocalStorage])

  const togglePin = useCallback(
    (projectContextId: string) => {
      if (isDefaultLocalStorage) {
        // Another tab may have pinned since this one read: change only this project in what is stored now.
        const current = pinnedRef.current
        const next = new Set(pinsUnsaved.current ? current : readLocalStoragePins(current))
        if (current.has(projectContextId)) next.delete(projectContextId)
        else next.add(projectContextId)
        pinnedRef.current = next
        setPinned(next)
        pinsUnsaved.current = !writeLocalStoragePins(next)
        return
      }

      const prev = pinnedRef.current
      const optimistic = new Set(prev)
      if (optimistic.has(projectContextId)) optimistic.delete(projectContextId)
      else optimistic.add(projectContextId)
      const toggleVersion = ++version.current
      pinnedRef.current = optimistic
      setPinned(optimistic)

      try {
        const result = activeStore.togglePin(projectContextId)
        if (!isPromiseLike(result)) {
          const confirmed = new Set(result)
          pinnedRef.current = confirmed
          setPinned(confirmed)
          return
        }
        void result.then(
          (confirmed) => {
            if (toggleVersion !== version.current) return
            const next = new Set(confirmed)
            pinnedRef.current = next
            setPinned(next)
          },
          () => {
            if (toggleVersion !== version.current) return
            pinnedRef.current = prev
            setPinned(prev)
          },
        )
      } catch {
        pinnedRef.current = prev
        setPinned(prev)
      }
    },
    [activeStore, isDefaultLocalStorage],
  )

  const orderedProjects = useMemo(
    () =>
      projects.toSorted(
        (a, b) => Number(pinned.has(b.projectContextId)) - Number(pinned.has(a.projectContextId)),
      ),
    [projects, pinned],
  )
  return { projects: orderedProjects, pinned, togglePin }
}
