import { pool } from './prisma/db.js'

type SearchPage = {
  total: number
  documents: { projectContextId: string; projectName: string; sourceDocumentId: string; name: string }[]
}

export async function searchDocumentNames(accountId: string, query: string, page: number, size: number) {
  const result = await pool.query<SearchPage>(`
    WITH matches AS (
      SELECT p.id AS "projectContextId", p.name AS "projectName", d.id AS "sourceDocumentId",
             coalesce(d."originalName", 'Untitled source document') AS name,
             p."createdAt" AS project_created, d."createdAt" AS document_created
      FROM public."projectContext" p
      JOIN public."sourceDocument" d ON d."projectContextId" = p.id
      WHERE p."researcherAccountId" = $1
        AND strpos(lower(coalesce(d."originalName", 'Untitled source document')), lower($2)) > 0
    ), counted AS (SELECT count(*)::int AS total FROM matches)
    SELECT total, ARRAY(
      SELECT json_build_object('projectContextId', "projectContextId", 'projectName', "projectName",
                               'sourceDocumentId', "sourceDocumentId", 'name', name)
      FROM matches
      ORDER BY project_created DESC, "projectContextId" DESC, document_created, "sourceDocumentId"
      LIMIT $4::int OFFSET (SELECT least($3::bigint, greatest(total - 1, 0) / $4::int) * $4::int FROM counted)
    ) AS documents
    FROM counted
  `, [accountId, query, page, size])
  return result.rows[0]!
}
