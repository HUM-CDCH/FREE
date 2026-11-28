-- Score only completed Catalog publications created after rollout. The final compiler publishes a
-- snapshot even for an empty delta. Its outbox row commits or rolls back with that snapshot.
CREATE FUNCTION extraction_runtime.enqueue_review_assessment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.coverage #> '{finalizedAttempt,complete}' = 'true'::jsonb AND EXISTS (
      SELECT FROM extraction_runtime.head WHERE id=NEW."extractionId" AND strategy='CATALOG' AND NOT deleted) THEN
    INSERT INTO extraction_runtime."reviewJob" ("snapshotId",state) VALUES (NEW.id,'pending');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER enqueue_review AFTER INSERT ON extraction_runtime.snapshot
  FOR EACH ROW EXECUTE FUNCTION extraction_runtime.enqueue_review_assessment();

CREATE FUNCTION extraction_runtime.stage_review_tokens(p_extraction uuid,p_attempt uuid,epoch integer,
  p_snapshot uuid,rows jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction,p_attempt,epoch);
  IF h.strategy <> 'CATALOG' OR p_snapshot IS NULL OR jsonb_typeof(rows) IS DISTINCT FROM 'array' THEN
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
    RAISE EXCEPTION 'token stage must precede publication' USING ERRCODE='55000';
  END IF;
  INSERT INTO extraction_runtime."reviewTokenStage" ("attemptId","snapshotId",signals) VALUES (p_attempt,p_snapshot,rows);
  RETURN true;
END $$;

CREATE FUNCTION extraction_runtime.claim_review_assessment(p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE chosen record;
BEGIN
  IF p_lease IS NULL THEN RAISE EXCEPTION 'missing lease identity' USING ERRCODE='22023'; END IF;
  -- Repeating an acknowledged or lost dispatch with the same identity cannot take another job.
  IF EXISTS (SELECT FROM extraction_runtime."reviewLease" WHERE id=p_lease) THEN
    SELECT s."extractionId",s.version INTO chosen FROM extraction_runtime."reviewJob" j
      JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId" JOIN extraction_runtime.head h ON h.id=s."extractionId"
      WHERE j."leaseId"=p_lease AND j.state='running' AND j.available>clock_timestamp()
        AND NOT h.deleted AND h."snapshotVersion"=s.version;
    IF NOT FOUND THEN RETURN NULL; END IF;
  ELSE
    SELECT s.id,s."extractionId",s.version INTO chosen FROM extraction_runtime."reviewJob" j
      JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId" JOIN extraction_runtime.head h ON h.id=s."extractionId"
      WHERE j.state IN ('pending','running') AND j.available<=clock_timestamp()
        AND NOT h.deleted AND h."snapshotVersion"=s.version
      ORDER BY j.available,s.id LIMIT 1 FOR UPDATE OF h,j SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO extraction_runtime."reviewLease" (id,"snapshotId") VALUES (p_lease,chosen.id) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE extraction_runtime."reviewJob" SET state='running',attempts=attempts+1,"leaseId"=p_lease,
      available=clock_timestamp()+interval '3 minutes' WHERE "snapshotId"=chosen.id;
  END IF;
  RETURN jsonb_build_object('extractionId',chosen."extractionId",'snapshotVersion',chosen.version);
END $$;

-- Serialize a published result or lease renewal with a new snapshot or a deletion fence.
CREATE FUNCTION extraction_runtime.lock_review_job(p_extraction uuid,p_version integer,p_lease uuid)
RETURNS extraction_runtime."reviewJob" LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE job extraction_runtime."reviewJob";
BEGIN
  PERFORM FROM extraction_runtime.head WHERE id=p_extraction AND NOT deleted AND "snapshotVersion"=p_version FOR SHARE;
  IF FOUND THEN
    SELECT j.* INTO job FROM extraction_runtime."reviewJob" j JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId"
      WHERE s."extractionId"=p_extraction AND s.version=p_version AND j."leaseId"=p_lease FOR UPDATE OF j;
  END IF;
  RETURN job;
END $$;

CREATE FUNCTION extraction_runtime.read_review_assessment(p_extraction uuid,p_version integer,p_lease uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('extractionId',h.id,'snapshotVersion',s.version,'strategy',h.strategy,'final',true,
    'values',s.values,'tokenSignals',coalesce(t.signals,'[]'::jsonb))
  FROM extraction_runtime.head h JOIN extraction_runtime.snapshot s ON s."extractionId"=h.id AND s.version=h."snapshotVersion"
    JOIN extraction_runtime."reviewJob" j ON j."snapshotId"=s.id
    LEFT JOIN extraction_runtime."reviewTokenStage" t ON t."snapshotId"=s.id AND t."attemptId"=(s.coverage#>>'{finalizedAttempt,attemptId}')::uuid
  WHERE h.id=p_extraction AND NOT h.deleted AND s.version=p_version AND j."leaseId"=p_lease AND j.state='running'
    AND j.available>clock_timestamp()
$$;

CREATE FUNCTION extraction_runtime.renew_review_assessment(p_extraction uuid,p_version integer,p_lease uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job extraction_runtime."reviewJob";
BEGIN
  job := extraction_runtime.lock_review_job(p_extraction,p_version,p_lease);
  IF job.state IS DISTINCT FROM 'running' OR job.available<=clock_timestamp() THEN RETURN false; END IF;
  UPDATE extraction_runtime."reviewJob" SET available=clock_timestamp()+interval '3 minutes' WHERE "snapshotId"=job."snapshotId";
  RETURN true;
END $$;

CREATE FUNCTION extraction_runtime.fail_review_assessment(p_extraction uuid,p_version integer,p_lease uuid,retryable boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job extraction_runtime."reviewJob";
BEGIN
  job := extraction_runtime.lock_review_job(p_extraction,p_version,p_lease);
  IF job.state IS DISTINCT FROM 'running' OR job.available<=clock_timestamp() THEN RETURN false; END IF;
  UPDATE extraction_runtime."reviewJob" SET state=CASE WHEN retryable AND attempts<8 THEN 'pending' ELSE 'failed' END,
    available=clock_timestamp()+interval '10 seconds'*least(30,attempts*attempts) WHERE "snapshotId"=job."snapshotId";
  RETURN true;
END $$;

CREATE FUNCTION extraction_runtime.finish_review_assessment(p_extraction uuid,p_version integer,p_lease uuid,judgments jsonb) RETURNS boolean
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
      OR jsonb_typeof(r->'valueId') IS DISTINCT FROM 'string' OR jsonb_typeof(r->'version') IS DISTINCT FROM 'string'
      OR coalesce(length(r->>'version'),0) NOT BETWEEN 1 AND 512 OR NOT (r ?& ARRAY['status','label','technique'])
      OR CASE r->>'status'
        WHEN 'ok' THEN r->'label' NOT IN ('0'::jsonb,'1'::jsonb) OR jsonb_typeof(r->'score') IS DISTINCT FROM 'number'
          OR coalesce(r->>'inputDigest','') !~ '^[0-9a-f]{64}$'
        WHEN 'unavailable' THEN r->'label' IS DISTINCT FROM 'null'::jsonb OR jsonb_typeof(r->'reason') IS DISTINCT FROM 'string'
          OR coalesce(length(r->>'reason'),0) NOT BETWEEN 1 AND 512
        ELSE true END) THEN
    RAISE EXCEPTION 'invalid review judgment' USING ERRCODE='22023';
  END IF;
  -- The producer must publish exactly one terminal result for each enabled technique and each
  -- populated, saved scalar. JSON paths retain array index versus object key identity.
  IF EXISTS (
    WITH RECURSIVE leaves(value_id,path,item) AS (
      SELECT v->>'id',v->'path',v->'modelValue' FROM extraction_runtime.snapshot s,jsonb_array_elements(s.values) v
        WHERE s.id=job."snapshotId" AND v->>'processing'='saved'
      UNION ALL
      SELECT value_id,path||child.step,child.item FROM leaves l CROSS JOIN LATERAL (
        SELECT to_jsonb(key) AS step,value AS item FROM jsonb_each(CASE jsonb_typeof(l.item) WHEN 'object' THEN l.item ELSE '{}'::jsonb END)
        UNION ALL SELECT to_jsonb(ord-1),value FROM jsonb_array_elements(CASE jsonb_typeof(l.item) WHEN 'array' THEN l.item ELSE '[]'::jsonb END)
          WITH ORDINALITY a(value,ord)
      ) child
    ), expected AS (
      SELECT value_id,path,technique,1 AS n FROM leaves CROSS JOIN (VALUES ('token'),('embedding')) t(technique)
        WHERE jsonb_typeof(item) IN ('string','number','boolean') AND item<>'""'::jsonb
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

CREATE OR REPLACE FUNCTION extraction_runtime.read_deleted_graph(p_extraction uuid,p_fence integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('attempts',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'workflowId',a."workflowId")) FROM extraction_runtime.attempt a WHERE a."extractionId"=h.id),'[]'::jsonb),
    'captures',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id)) FROM extraction_runtime.capture c WHERE c."extractionId"=h.id),'[]'::jsonb),
    'reviewWorkflows',coalesce((SELECT jsonb_agg('kei-review:'||l.id) FROM extraction_runtime."reviewLease" l
      JOIN extraction_runtime.snapshot s ON s.id=l."snapshotId" WHERE s."extractionId"=h.id),'[]'::jsonb))
  FROM extraction_runtime.head h WHERE h.id=p_extraction AND h.fence=p_fence AND h.deleted
    AND (h."leaseUntil" IS NULL OR h."leaseUntil"<clock_timestamp())
    AND NOT EXISTS (SELECT FROM extraction_runtime."reviewJob" j JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId"
      WHERE s."extractionId"=h.id AND j.state='running' AND j.available>clock_timestamp())
$$;

GRANT SELECT,INSERT ON extraction_runtime."reviewLease",extraction_runtime."reviewTokenStage",
  extraction_runtime."reviewAssessment",extraction_runtime."reviewJudgment" TO free_extraction_runtime;
GRANT SELECT,INSERT,UPDATE ON extraction_runtime."reviewJob" TO free_extraction_runtime;
CREATE TRIGGER review_token_immutable BEFORE UPDATE ON extraction_runtime."reviewTokenStage" FOR EACH ROW EXECUTE FUNCTION extraction_runtime.immutable_record();
CREATE TRIGGER review_assessment_immutable BEFORE UPDATE ON extraction_runtime."reviewAssessment" FOR EACH ROW EXECUTE FUNCTION extraction_runtime.immutable_record();
CREATE TRIGGER review_judgment_immutable BEFORE UPDATE ON extraction_runtime."reviewJudgment" FOR EACH ROW EXECUTE FUNCTION extraction_runtime.immutable_record();
CREATE TRIGGER review_lease_immutable BEFORE UPDATE ON extraction_runtime."reviewLease" FOR EACH ROW EXECUTE FUNCTION extraction_runtime.immutable_record();
DO $$ DECLARE routine regprocedure;
BEGIN
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='extraction_runtime' AND p.proname IN ('enqueue_review_assessment','stage_review_tokens','claim_review_assessment',
      'lock_review_job','read_review_assessment','finish_review_assessment','renew_review_assessment','fail_review_assessment') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO free_extraction_runtime',routine);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
  END LOOP;
END $$;
