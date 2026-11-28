CREATE OR REPLACE FUNCTION extraction_runtime.read_review_assessment(p_extraction uuid,p_version integer,p_lease uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('extractionId',h.id,'snapshotVersion',s.version,'strategy',h.strategy,'final',true,'lastAttempt',j.attempts>=8,
    'source',jsonb_build_object('runId',h."sourcePin"->'runId','generation',h."sourcePin"->'generation'),
    'values',s.values,'tokenSignals',coalesce(t.signals,'[]'::jsonb))
  FROM extraction_runtime.head h JOIN extraction_runtime.snapshot s ON s."extractionId"=h.id AND s.version=h."snapshotVersion"
    JOIN extraction_runtime."reviewJob" j ON j."snapshotId"=s.id
    LEFT JOIN extraction_runtime."reviewTokenStage" t ON t."snapshotId"=s.id AND t."attemptId"=(s.coverage#>>'{finalizedAttempt,attemptId}')::uuid
  WHERE h.id=p_extraction AND NOT h.deleted AND s.version=p_version AND j."leaseId"=p_lease AND j.state='running'
    AND j.available>clock_timestamp()
$$;

CREATE OR REPLACE FUNCTION extraction_runtime.finish_review_assessment(p_extraction uuid,p_version integer,p_lease uuid,judgments jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job extraction_runtime."reviewJob"; assessment uuid; result_digest text;
BEGIN
  job := extraction_runtime.lock_review_job(p_extraction,p_version,p_lease);
  IF job."snapshotId" IS NULL THEN RETURN false; END IF;
  result_digest := extraction_runtime.content_hash(judgments);
  IF job.state='done' THEN
    RETURN EXISTS (SELECT FROM extraction_runtime."reviewAssessment" WHERE "snapshotId"=job."snapshotId" AND digest=result_digest);
  END IF;
  IF job.state<>'running' OR job.available<=clock_timestamp() THEN RETURN false; END IF;
  IF jsonb_typeof(judgments) IS DISTINCT FROM 'array' OR EXISTS (SELECT FROM jsonb_array_elements(judgments) r
    WHERE jsonb_typeof(r) IS DISTINCT FROM 'object' OR jsonb_typeof(r->'path') IS DISTINCT FROM 'array'
      OR jsonb_typeof(r->'valueId') IS DISTINCT FROM 'string' OR NOT (r ?& ARRAY['status','label','technique'])
      OR CASE r->>'technique'
        WHEN 'support' THEN
          jsonb_typeof(r->'model') IS DISTINCT FROM 'object'
          OR EXISTS (SELECT FROM jsonb_each(CASE jsonb_typeof(r->'model') WHEN 'object' THEN r->'model' ELSE '{}'::jsonb END) m
            WHERE jsonb_typeof(m.value) <> 'string')
          OR coalesce(length(r#>>'{model,model}'),0) NOT BETWEEN 1 AND 512
          OR coalesce(length(r#>>'{model,revision}'),0) NOT BETWEEN 1 AND 512
          OR (r ? 'input' AND (jsonb_typeof(r->'input') <> 'string' OR r->>'input' !~ '^[0-9a-f]{64}$'))
          OR (r - ARRAY['valueId','technique','path','status','label','input','model']) <> '{}'::jsonb
          OR CASE r->>'status'
            WHEN 'ok' THEN r->'label' NOT IN ('0'::jsonb,'1'::jsonb) OR NOT (r ? 'input')
            WHEN 'input_limit' THEN r->'label' IS DISTINCT FROM 'null'::jsonb OR NOT (r ? 'input')
            WHEN 'no_evidence' THEN r->'label' IS DISTINCT FROM 'null'::jsonb
            WHEN 'unavailable' THEN r->'label' IS DISTINCT FROM 'null'::jsonb
            ELSE true END
        ELSE jsonb_typeof(r->'version') IS DISTINCT FROM 'string' OR coalesce(length(r->>'version'),0) NOT BETWEEN 1 AND 512
          OR CASE r->>'status'
            WHEN 'ok' THEN r->'label' NOT IN ('0'::jsonb,'1'::jsonb) OR jsonb_typeof(r->'score') IS DISTINCT FROM 'number'
              OR coalesce(r->>'inputDigest','') !~ '^[0-9a-f]{64}$'
            WHEN 'unavailable' THEN r->'label' IS DISTINCT FROM 'null'::jsonb OR jsonb_typeof(r->'reason') IS DISTINCT FROM 'string'
              OR coalesce(length(r->>'reason'),0) NOT BETWEEN 1 AND 512
            ELSE true END
        END) OR EXISTS (SELECT FROM jsonb_array_elements(judgments) r WHERE r->>'technique'='support'
          GROUP BY r->>'valueId' HAVING count(DISTINCT r->'model')<>1) THEN
    RAISE EXCEPTION 'invalid review judgment' USING ERRCODE='22023';
  END IF;
  -- The producer must publish exactly one terminal result for each enabled technique and each
  -- populated, saved scalar. JSON paths retain array index versus object key identity.
  IF EXISTS (
    WITH RECURSIVE leaves(value_id,path,item,support_eligible) AS (
      SELECT v->>'id',v->'path',v->'modelValue',
        h.strategy='CATALOG' AND v#>>'{node,valueSource}' IS DISTINCT FROM 'source-filename' AND v#>>'{check,protocol}' IS DISTINCT FROM '1'
        FROM extraction_runtime.snapshot s JOIN extraction_runtime.head h ON h.id=s."extractionId"
        CROSS JOIN LATERAL jsonb_array_elements(s.values) v
        WHERE s.id=job."snapshotId" AND v->>'processing'='saved'
      UNION ALL
      SELECT value_id,path||child.step,child.item,support_eligible FROM leaves l CROSS JOIN LATERAL (
        SELECT to_jsonb(key) AS step,value AS item FROM jsonb_each(CASE jsonb_typeof(l.item) WHEN 'object' THEN l.item ELSE '{}'::jsonb END)
        UNION ALL SELECT to_jsonb(ord-1),value FROM jsonb_array_elements(CASE jsonb_typeof(l.item) WHEN 'array' THEN l.item ELSE '[]'::jsonb END)
          WITH ORDINALITY a(value,ord)
      ) child
    ), populated AS (
      SELECT * FROM leaves WHERE jsonb_typeof(item) IN ('string','number','boolean') AND item<>'""'::jsonb
    ), expected AS (
      SELECT value_id,path,technique,1 AS n FROM populated CROSS JOIN (VALUES ('token'),('embedding')) t(technique)
      UNION ALL SELECT value_id,path,'support',1 FROM populated WHERE support_eligible
        AND EXISTS (SELECT FROM jsonb_array_elements(judgments) r WHERE r->>'technique'='support')
      UNION ALL SELECT r->>'valueId',r->'path',r->>'technique',-1 FROM jsonb_array_elements(judgments) r
    ) SELECT FROM expected GROUP BY value_id,path,technique HAVING sum(n)<>0
  ) THEN RAISE EXCEPTION 'incomplete review assessment or invalid scalar identity' USING ERRCODE='22023'; END IF;
  assessment := gen_random_uuid();
  INSERT INTO extraction_runtime."reviewAssessment" (id,"snapshotId",version,digest) VALUES (assessment,job."snapshotId",1,result_digest);
  INSERT INTO extraction_runtime."reviewJudgment" ("assessmentId","valueId",ordinal,judgment)
    SELECT assessment,r->>'valueId',ord::integer,r-'valueId' FROM jsonb_array_elements(judgments) WITH ORDINALITY a(r,ord);
  UPDATE extraction_runtime."reviewJob" SET state='done' WHERE "snapshotId"=job."snapshotId";
  RETURN true;
END $$;
