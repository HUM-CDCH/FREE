import { createContext, useContext, useState } from 'react'

/** One document or batch editor per shell. Even a same-project PDF switch
 * can unmount the workspace if the next document cannot be reopened. */
export function createTemplateExit() {
  let check: (() => boolean) | null = null
  return {
    register(callback: () => boolean) {
      check = callback
      return () => { if (check === callback) check = null }
    },
    canLeave: () => check?.() ?? true,
  }
}

export const TemplateExit = createContext<ReturnType<typeof createTemplateExit> | null>(null)

export function useTemplateExit() {
  const parent = useContext(TemplateExit)
  const [local] = useState(createTemplateExit)
  return parent ?? local
}
