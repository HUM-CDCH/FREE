-- Alternatives carry readings, never a verification verdict. Fail closed on missing JSON members.
CREATE OR REPLACE FUNCTION extraction_runtime.valid_disagreement(node jsonb, value jsonb, disagreement jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog
AS $$
DECLARE entry jsonb; leaf jsonb; at_value jsonb; child_id jsonb; child jsonb; alternative jsonb;
  seen_paths jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(disagreement) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(disagreement)=0 THEN RETURN false; END IF;
  FOR entry IN SELECT * FROM jsonb_array_elements(disagreement) LOOP
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    IF NOT (entry ?& ARRAY['path','alternatives']) OR entry-ARRAY['path','alternatives']<>'{}'::jsonb
      OR jsonb_typeof(entry->'path') IS DISTINCT FROM 'array'
      OR jsonb_typeof(entry->'alternatives') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(seen_paths) p WHERE p=entry->'path') THEN RETURN false; END IF;
    seen_paths := seen_paths || jsonb_build_array(entry->'path');
    leaf := node; at_value := value;
    FOR child_id IN SELECT * FROM jsonb_array_elements(entry->'path') LOOP
      IF leaf->>'type' = 'array' THEN
        IF jsonb_typeof(at_value) IS DISTINCT FROM 'array' OR jsonb_typeof(child_id) IS DISTINCT FROM 'string'
          OR (child_id #>> '{}') !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN false; END IF;
        at_value := at_value->((child_id #>> '{}')::integer);
        leaf := CASE WHEN leaf ? 'children' THEN jsonb_build_object('type','object','children',leaf->'children')
                     ELSE jsonb_build_object('type',leaf->'itemType') END;
        CONTINUE;
      END IF;
      IF jsonb_typeof(child_id) IS DISTINCT FROM 'string' OR leaf->>'type' IS DISTINCT FROM 'object'
        OR jsonb_typeof(leaf->'children') IS DISTINCT FROM 'array'
        OR jsonb_typeof(at_value) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
      SELECT n INTO child FROM jsonb_array_elements(leaf->'children') n WHERE n->'id'=child_id;
      IF child IS NULL THEN RETURN false; END IF;
      at_value := at_value->(child->>'name'); leaf := child;
    END LOOP;
    IF at_value IS DISTINCT FROM 'null'::jsonb OR jsonb_array_length(entry->'alternatives')<2
      OR (SELECT count(DISTINCT a->'value') FROM jsonb_array_elements(entry->'alternatives') a)<>jsonb_array_length(entry->'alternatives')
      THEN RETURN false; END IF;
    FOR alternative IN SELECT * FROM jsonb_array_elements(entry->'alternatives') LOOP
      IF jsonb_typeof(alternative) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
      IF NOT (alternative ?& ARRAY['value','segments']) OR alternative-ARRAY['value','segments']<>'{}'::jsonb
        OR alternative->'value' IS NOT DISTINCT FROM 'null'::jsonb
        OR NOT coalesce(extraction_runtime.valid_value(leaf,alternative->'value'),false)
        OR jsonb_typeof(alternative->'segments') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      IF jsonb_array_length(alternative->'segments')=0 OR EXISTS (SELECT FROM jsonb_array_elements(alternative->'segments') segment
        WHERE jsonb_typeof(segment) IS DISTINCT FROM 'string' OR segment #>> '{}'='') THEN RETURN false; END IF;
    END LOOP;
  END LOOP;
  RETURN true;
END $$;

-- The current Extraction fixes Project ownership; the worker cannot name another Project.
-- One statement reads the latest corrections. No model request or transcript is duplicated here.
CREATE OR REPLACE FUNCTION extraction_runtime.read_guidance(p_extraction uuid, p_attempt uuid, epoch integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('id', active.id, 'candidate', active.candidate) ORDER BY active."feedbackVersion" DESC, active.id), '[]'::jsonb)
    FROM (
      SELECT DISTINCT ON (r."extractionId", r."valueId") r.*
      FROM extraction_runtime.correction r WHERE r."projectId" = h."projectId"
      ORDER BY r."extractionId", r."valueId", r.revision DESC
    ) active WHERE active.included);
END $$;
ALTER FUNCTION extraction_runtime.read_guidance(uuid,uuid,integer) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.read_guidance(uuid,uuid,integer) FROM PUBLIC;
