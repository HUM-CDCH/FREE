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
