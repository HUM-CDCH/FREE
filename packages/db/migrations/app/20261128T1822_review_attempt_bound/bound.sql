CREATE OR REPLACE FUNCTION extraction_runtime.claim_review_assessment(p_lease uuid) RETURNS jsonb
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
    -- A process killed by its model cannot call fail_review_assessment. An expired lease
    -- consumes the same attempt as an explicit failure. Retire exhausted jobs under the
    -- same row locks used for takeover, then continue directly to the next eligible Catalog.
    LOOP
      SELECT s.id,s."extractionId",s.version,j.attempts INTO chosen FROM extraction_runtime."reviewJob" j
        JOIN extraction_runtime.snapshot s ON s.id=j."snapshotId" JOIN extraction_runtime.head h ON h.id=s."extractionId"
        WHERE j.state IN ('pending','running') AND j.available<=clock_timestamp()
          AND NOT h.deleted AND h."snapshotVersion"=s.version
        ORDER BY j.available,s.id LIMIT 1 FOR UPDATE OF h,j SKIP LOCKED;
      IF NOT FOUND THEN RETURN NULL; END IF;
      EXIT WHEN chosen.attempts<8;
      UPDATE extraction_runtime."reviewJob" SET state='failed' WHERE "snapshotId"=chosen.id;
    END LOOP;
    INSERT INTO extraction_runtime."reviewLease" (id,"snapshotId") VALUES (p_lease,chosen.id) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE extraction_runtime."reviewJob" SET state='running',attempts=attempts+1,"leaseId"=p_lease,
      available=clock_timestamp()+interval '3 minutes' WHERE "snapshotId"=chosen.id;
  END IF;
  RETURN jsonb_build_object('extractionId',chosen."extractionId",'snapshotVersion',chosen.version);
END $$;

CREATE OR REPLACE FUNCTION extraction_runtime.read_review_assessment(p_extraction uuid,p_version integer,p_lease uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('extractionId',h.id,'snapshotVersion',s.version,'strategy',h.strategy,'final',true,'lastAttempt',j.attempts>=8,
    'values',s.values,'tokenSignals',coalesce(t.signals,'[]'::jsonb))
  FROM extraction_runtime.head h JOIN extraction_runtime.snapshot s ON s."extractionId"=h.id AND s.version=h."snapshotVersion"
    JOIN extraction_runtime."reviewJob" j ON j."snapshotId"=s.id
    LEFT JOIN extraction_runtime."reviewTokenStage" t ON t."snapshotId"=s.id AND t."attemptId"=(s.coverage#>>'{finalizedAttempt,attemptId}')::uuid
  WHERE h.id=p_extraction AND NOT h.deleted AND s.version=p_version AND j."leaseId"=p_lease AND j.state='running'
    AND j.available>clock_timestamp()
$$;
