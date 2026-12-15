DO $migration$
DECLARE
  original text := pg_get_functiondef('extraction_runtime.commit_output(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  definition text;
BEGIN
  -- Article may read a truncated context again in smaller, whole-passage units.
  -- Its whitespace recovery remains first, and a failed bounded-grammar retry still pauses.
  definition := replace(original, 'recover := recovery IS NOT NULL OR', $policy$
    recover := (h.strategy='ARTICLE' AND c.descriptor->>'stage'='record'
      AND EXISTS (SELECT FROM extraction_runtime.input i WHERE i.id=p_capture
        AND i.request->'body'->>'stage'='record')
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(output->'calls') call
        WHERE call->>'ok'='false' AND coalesce(call->>'recovered','false')<>'true'
          AND (call->>'stage' IS DISTINCT FROM 'record' OR call->>'finish' IS DISTINCT FROM 'length'
            OR call->>'error' IS DISTINCT FROM 'the reply was cut off (finish_reason length)')))
      OR recovery IS NOT NULL OR$policy$);
  IF definition=original THEN RAISE EXCEPTION 'expected commit_output recovery policy'; END IF;
  EXECUTE definition;
END $migration$;
