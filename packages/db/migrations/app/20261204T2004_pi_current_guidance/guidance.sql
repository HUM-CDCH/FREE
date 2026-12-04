-- The current Extraction fixes Project ownership; the worker cannot name another Project.
-- One statement reads the latest corrections. No model request or transcript is duplicated here.
CREATE FUNCTION extraction_runtime.read_guidance(p_extraction uuid, p_attempt uuid, epoch integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  RETURN (SELECT coalesce(jsonb_agg(to_jsonb(active) ORDER BY active."feedbackVersion" DESC, active.id), '[]'::jsonb)
    FROM (
      SELECT DISTINCT ON (r."extractionId", r."valueId") r.*
      FROM extraction_runtime.correction r WHERE r."projectId" = h."projectId"
      ORDER BY r."extractionId", r."valueId", r.revision DESC
    ) active WHERE active.included);
END $$;
ALTER FUNCTION extraction_runtime.read_guidance(uuid,uuid,integer) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.read_guidance(uuid,uuid,integer) FROM PUBLIC;

-- Retain persisted proposals, but retire the experimental transcript/checkpoint writer.
CREATE OR REPLACE FUNCTION extraction_runtime.pi_session(p_extraction uuid, p_attempt uuid, epoch integer, action text, data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  IF action IS DISTINCT FROM 'proposals' THEN
    RAISE EXCEPTION 'Pi session storage is native; only historical proposals can be read' USING ERRCODE = '22023';
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(p.manifest#>'{receipt,result,value}' ORDER BY (p.manifest->>'seq')::integer), '[]'::jsonb)
    FROM extraction_runtime.plan p WHERE p."extractionId" = h.id AND p.generation = h.generation
      AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:tool:')
      AND p.manifest#>>'{receipt,name}' = 'propose' AND p.manifest#>'{receipt,result,ok}' = 'true'::jsonb);
END $$;
ALTER FUNCTION extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb) FROM PUBLIC;
