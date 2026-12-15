-- psql -XqAt -v ON_ERROR_STOP=1 -v extraction=... -v owner=... -v source_hash=... -f admission.sql
-- Run in the evaluation database immediately after single-document Studio admission.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL m0.extraction = :'extraction';
SET LOCAL m0.owner = :'owner';
SET LOCAL m0.source_hash = :'source_hash';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM extraction_runtime.head h
    JOIN public.extraction e ON e.id = h.id
    JOIN public."sourceDocument" d ON d.id = e."sourceDocumentId"
    JOIN public."projectContext" p ON p.id = h."projectId" AND p.id = d."projectContextId"
    JOIN extraction_runtime.attempt a ON a.id = h."attemptId" AND a."extractionId" = h.id
    JOIN extraction_runtime."feedbackHead" f ON f.id = p.id
    WHERE h.id = current_setting('m0.extraction')::uuid AND h.intent = 'RUN'
      AND e."batchExtractionId" IS NULL AND d."contentSha256" = current_setting('m0.source_hash')
      AND p."researcherAccountId" = current_setting('m0.owner')::uuid
      AND h.acknowledgement = 'QUEUED' AND h."snapshotVersion" = 0 AND h."leaseEpoch" = 0
      AND h.generation = 1 AND h.fence = 1 AND f.version = 0 AND a.outcome IS NULL
      AND NOT EXISTS (SELECT FROM extraction_runtime.capture c WHERE c."extractionId" = h.id)
      AND NOT EXISTS (SELECT FROM extraction_runtime.snapshot s WHERE s."extractionId" = h.id)
  ) THEN RAISE EXCEPTION 'expected the named synthetic document and owner at an untouched admission'; END IF;
END $$;
WITH h AS (SELECT * FROM extraction_runtime.head WHERE id = :'extraction'::uuid),
e AS (SELECT * FROM public.extraction WHERE id = :'extraction'::uuid),
p AS (SELECT t.* FROM public."projectContext" t JOIN h ON h."projectId" = t.id),
d AS (SELECT t.* FROM public."sourceDocument" t JOIN e ON e."sourceDocumentId" = t.id),
r AS (SELECT t.* FROM public."schemaRevision" t JOIN e ON e."schemaRevisionId" = t.id),
a AS (SELECT t.* FROM extraction_runtime.attempt t JOIN h ON h."attemptId" = t.id)
SELECT jsonb_build_object(
  -- Only the internal owner UUID joins the extraction. Emit fixed fixture claims at collection time.
  'public.researcherAccount', (SELECT jsonb_agg(to_jsonb(t) || jsonb_build_object(
    'displayName', 'Fixture Researcher', 'tenantId', '00000000-0000-0000-0000-000000000001',
    'objectId', '00000000-0000-0000-0000-000000000002'))
    FROM public."researcherAccount" t JOIN p ON p."researcherAccountId" = t.id),
  'public.projectContext', (SELECT jsonb_agg(p) FROM p),
  'public.sourceDocument', (SELECT jsonb_agg(d) FROM d),
  'public.sourceRepresentationRevision', (SELECT jsonb_agg(t) FROM public."sourceRepresentationRevision" t JOIN e ON e."sourceRepresentationRevisionId" = t.id),
  'public.extractionSchema', (SELECT jsonb_agg(t) FROM public."extractionSchema" t JOIN r ON r."extractionSchemaId" = t.id),
  'public.schemaRevision', (SELECT jsonb_agg(r) FROM r),
  'public.extraction', (SELECT jsonb_agg(e) FROM e),
  'extraction_runtime.head', (SELECT jsonb_agg(h) FROM h),
  'extraction_runtime.selection', (SELECT jsonb_agg(t) FROM extraction_runtime.selection t JOIN h ON h."selectionId" = t.id),
  'extraction_runtime.feedbackHead', (SELECT jsonb_agg(t) FROM extraction_runtime."feedbackHead" t JOIN p ON t.id = p.id),
  'extraction_runtime.attempt', (SELECT jsonb_agg(a) FROM a),
  'extraction_runtime.dispatch', (SELECT jsonb_agg(t) FROM extraction_runtime.dispatch t JOIN a ON a.id = t.id),
  'extraction_runtime.artifactReference', (SELECT jsonb_agg(t) FROM extraction_runtime."artifactReference" t JOIN h ON h.id = t."extractionId" WHERE t.kind = 'source'),
  'extraction_runtime.plan', (SELECT jsonb_agg(t) FROM extraction_runtime.plan t JOIN h ON h.id = t."extractionId" WHERE t.stage = 'historical-coverage')
);
COMMIT;
