DO $migration$
DECLARE
  definition text;
  original text;
BEGIN
  original := pg_get_functiondef('extraction_runtime.commit_output(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  definition := replace(original, 'recover := recovery IS NOT NULL OR', $policy$
    IF recovery IS NULL AND h.strategy='ARTICLE' AND c.descriptor->>'stage'='record'
       AND jsonb_typeof(output->'parsed'->'fields')='object'
       AND jsonb_typeof(output->'parsed'->'partialPaths')='array'
       AND jsonb_typeof(output->'parsed'->'openArray') IN ('string','null')
       AND EXISTS (SELECT FROM extraction_runtime.input i WHERE i.id=p_capture AND i.request->'body'->>'stage'='record')
       AND NOT EXISTS (SELECT FROM jsonb_array_elements(output->'calls') call
         WHERE call->>'ok'='false' AND coalesce(call->>'recovered','false')<>'true'
           AND (call->>'stage' IS DISTINCT FROM 'record' OR call->>'finish' IS DISTINCT FROM 'length'
             OR call->>'error' IS DISTINCT FROM 'the reply was cut off (finish_reason length)'))
    THEN recovery := 'article-length'; END IF;
    recover := recovery IS NOT NULL OR$policy$);
  IF definition=original THEN RAISE EXCEPTION 'expected commit_output policy'; END IF;
  EXECUTE definition;
  original := pg_get_functiondef('extraction_runtime.capture_unit(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  definition := replace(original, $old$f."captureId"=c.id AND f.recovery='whitespace'$old$,
                                 $new$f."captureId"=c.id AND f.recovery IN ('whitespace','article-length')$new$);
  IF definition=original THEN RAISE EXCEPTION 'expected capture_unit recovery read'; END IF;
  EXECUTE definition;
END $migration$;
