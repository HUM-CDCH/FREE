import { useMemo, useRef, useState } from 'react'

// Project Context IDs are unique across accounts, so one key serves every account in this browser profile.
const PINNED_KEY = 'free.pinnedProjects.v1'

function storedPins(unreadable: ReadonlySet<string> = new Set()): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PINNED_KEY) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  } catch {
    return unreadable
  }
}

export function useProjectPins<T extends { projectContextId: string }>(projects: T[]) {
  const [pinned, setPinned] = useState(storedPins)
  const pinsUnsaved = useRef(false)
  const togglePin = (projectContextId: string) => {
    // Another tab may have pinned since this one read: change only this project in what is stored now.
    const next = new Set(pinsUnsaved.current ? pinned : storedPins(pinned))
    if (pinned.has(projectContextId)) next.delete(projectContextId)
    else next.add(projectContextId)
    setPinned(next)
    try {
      localStorage.setItem(PINNED_KEY, JSON.stringify([...next]))
      pinsUnsaved.current = false
    } catch {
      pinsUnsaved.current = true // kept for this page only
    }
  }
  const orderedProjects = useMemo(
    () => projects.toSorted((a, b) => Number(pinned.has(b.projectContextId)) - Number(pinned.has(a.projectContextId))),
    [projects, pinned],
  )
  return { projects: orderedProjects, pinned, togglePin }
}
