-- One byte-verifiable execution history, including rejected calls and zero-row histories.
-- psql -XqAt -v ON_ERROR_STOP=1 -v extraction=... -f history.sql
WITH plans AS (SELECT p.* FROM extraction_runtime.plan p WHERE p."extractionId" = :'extraction'::uuid),
captures AS (SELECT c.* FROM extraction_runtime.capture c WHERE c."extractionId" = :'extraction'::uuid)
SELECT jsonb_build_object(
  'plans', coalesce((SELECT jsonb_agg(p ORDER BY p.stage) FROM plans p), '[]'),
  'captures', coalesce((SELECT jsonb_agg(c ORDER BY c."unitKey") FROM captures c), '[]'),
  'inputs', coalesce((SELECT jsonb_agg(i ORDER BY i.id) FROM extraction_runtime.input i JOIN captures c USING (id)), '[]'),
  'checkpoints', coalesce((SELECT jsonb_agg(k ORDER BY k.id) FROM extraction_runtime.checkpoint k JOIN captures c USING (id)), '[]'),
  'failures', coalesce((SELECT jsonb_agg(f ORDER BY f."captureId", f."attemptId") FROM extraction_runtime."callFailure" f JOIN captures c ON c.id = f."captureId"), '[]'),
  'reviewTokenStages', coalesce((SELECT jsonb_agg(t ORDER BY t."attemptId", t."snapshotId")
                                  FROM extraction_runtime."reviewTokenStage" t JOIN extraction_runtime.attempt a ON a.id = t."attemptId"
                                  WHERE a."extractionId" = :'extraction'::uuid), '[]')
)::text
