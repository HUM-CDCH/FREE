-- Only a future completed publication enqueues an assessment for either strategy.
CREATE OR REPLACE FUNCTION extraction_runtime.enqueue_review_assessment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.coverage #> '{finalizedAttempt,complete}' = 'true'::jsonb AND EXISTS (
      SELECT FROM extraction_runtime.head WHERE id=NEW."extractionId" AND strategy IN ('ARTICLE','CATALOG') AND NOT deleted) THEN
    INSERT INTO extraction_runtime."reviewJob" ("snapshotId",state) VALUES (NEW.id,'pending');
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION extraction_runtime.stage_review_tokens(p_extraction uuid,p_attempt uuid,epoch integer,
  p_snapshot uuid,rows jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction,p_attempt,epoch);
  IF h.strategy NOT IN ('ARTICLE','CATALOG') OR p_snapshot IS NULL OR jsonb_typeof(rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid token assessment stage' USING ERRCODE='22023';
  END IF;
  -- Each cited checkpoint belongs to this Extraction and its immutable input. The producer
  -- already matched the token ranges; a display string cannot authorize a cross-run reference.
  IF EXISTS (SELECT FROM jsonb_array_elements(rows) r WHERE jsonb_typeof(r->'path') IS DISTINCT FROM 'array'
      OR jsonb_typeof(r->'valueId') IS DISTINCT FROM 'string' OR NOT (r ? 'modelValue')
      OR jsonb_typeof(r->'sources') IS DISTINCT FROM 'array'
      OR (jsonb_typeof(r->'score')='number' AND r->'sources'='[]'::jsonb))
    OR EXISTS (SELECT FROM jsonb_array_elements(rows) r, jsonb_array_elements(r->'sources') source
      WHERE NOT EXISTS (SELECT FROM extraction_runtime.capture c JOIN extraction_runtime.checkpoint k ON k.id=c.id
        WHERE c."extractionId"=p_extraction AND c.id=(source->>'captureId')::uuid AND k."inputDigest"=source->>'inputDigest')) THEN
    RAISE EXCEPTION 'invalid token assessment origin' USING ERRCODE='22023';
  END IF;
  -- Idempotent staging may be replayed even after publication. First-time staging may never
  -- change the inputs of a snapshot that is already visible.
  IF EXISTS (SELECT FROM extraction_runtime."reviewTokenStage" WHERE "attemptId"=p_attempt AND "snapshotId"=p_snapshot AND signals=rows) THEN
    RETURN true;
  END IF;
  IF EXISTS (SELECT FROM extraction_runtime.snapshot WHERE id=p_snapshot) THEN
    -- An older worker may already have published this attempt's final without a stage.
    -- Its replay acknowledges the publication without adding inputs to a visible snapshot.
    IF NOT EXISTS (SELECT FROM extraction_runtime."reviewTokenStage" WHERE "attemptId"=p_attempt AND "snapshotId"=p_snapshot)
      AND EXISTS (SELECT FROM extraction_runtime.snapshot s WHERE s.id=p_snapshot AND s."extractionId"=p_extraction
        AND s."selectionId"=h."selectionId"
        AND s.coverage->'finalizedAttempt' @> jsonb_build_object('attemptId',p_attempt,'selectionId',h."selectionId",'generation',h.generation)
        AND jsonb_typeof(s.coverage#>'{finalizedAttempt,complete}')='boolean') THEN
      RETURN true;
    END IF;
    RAISE EXCEPTION 'token stage must precede publication' USING ERRCODE='55000';
  END IF;
  INSERT INTO extraction_runtime."reviewTokenStage" ("attemptId","snapshotId",signals) VALUES (p_attempt,p_snapshot,rows);
  RETURN true;
END $$;
