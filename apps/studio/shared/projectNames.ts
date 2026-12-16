import { z } from 'zod'

export const documentSearchPageSize = 20

/**
 * One name contract for creating and renaming a Project Context. The durable
 * limit lives in `ResearcherProjectStore`; the module-load guard in
 * `api/project_contexts.ts` fails if the two ever disagree.
 */
export const projectContextNameLimit = 512
export const projectContextNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(projectContextNameLimit)
