import type { ReactNode } from 'react'
import { ProjectApiContext, type ProjectApi } from './projectApi'

export function ProjectApiProvider({
  api,
  children,
}: {
  api: ProjectApi
  children: ReactNode
}) {
  return <ProjectApiContext.Provider value={api}>{children}</ProjectApiContext.Provider>
}

export default ProjectApiProvider
