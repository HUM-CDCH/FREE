-- Admission is restricted to the pinned Article deployment and its tokenizer policy. The wire is immutable UTF-8 so
-- replay retains tool schemas, assistant messages, call IDs and the exact bytes counted at admission.
CREATE FUNCTION extraction_runtime.validate_pi_turn(h extraction_runtime.head, c extraction_runtime.capture, r jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE pin jsonb; provider jsonb; body jsonb; msg jsonb; tool jsonb; budget jsonb := r->'budget';
  -- These ASCII components match pi_method.py. A numeric prerelease identifier
  -- cannot have leading zeroes; identifiers in build metadata can.
  numeric_id CONSTANT text := '(?:0|[1-9][0-9]*)';
  release CONSTANT text := numeric_id || '\.' || numeric_id || '\.' || numeric_id;
  prerelease_id CONSTANT text := '(?:' || numeric_id || '|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)';
  semver CONSTANT text := release || '(?:-' || prerelease_id || '(?:\.' || prerelease_id || ')*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?';
BEGIN
  SELECT s.method->'pi',e.configuration#>'{models,fields}' INTO pin,provider
    FROM extraction_runtime.selection s JOIN extraction_runtime.effective e USING(id) WHERE s.id=h."selectionId";
  IF h.strategy IS DISTINCT FROM 'ARTICLE' OR c.descriptor->>'stage' IS DISTINCT FROM 'pi-turn'
    OR c.descriptor->>'role' IS DISTINCT FROM 'fields' OR pin IS NULL OR jsonb_typeof(pin) IS DISTINCT FROM 'object'
    OR pin-ARRAY['version','sdk','tokenizer','contextTokens','maxAttempts','maxTokens','resources']<>'{}'::jsonb
    OR jsonb_typeof(pin->'resources') IS DISTINCT FROM 'object'
    OR coalesce(pin#>>'{resources,modelDigest}','') !~ '^[a-f0-9]{64}$'
    OR coalesce(pin#>>'{resources,runnerDigest}','') !~ '^[a-f0-9]{64}$'
    OR coalesce(pin#>>'{resources,nodeVersion}','') COLLATE "C" !~ ('^v' || release || '$')
    OR coalesce(pin#>>'{resources,serverVersion}','') COLLATE "C" !~ ('^' || semver || '$')
    OR EXISTS (SELECT FROM jsonb_each(pin->'resources') resource WHERE jsonb_typeof(resource.value) IS DISTINCT FROM 'string')
    OR pin->'version' IS DISTINCT FROM '1'::jsonb OR pin->>'sdk' IS DISTINCT FROM '1.7.0'
    OR coalesce(pin->>'tokenizer','') NOT IN ('ollama:qwen2.5:utf8-v1','vllm:chat-template-v1')
    OR r->'tokenizer' IS DISTINCT FROM pin->'tokenizer'
    OR EXISTS (SELECT FROM unnest(ARRAY['contextTokens','maxAttempts','maxTokens']) k
      WHERE jsonb_typeof(pin->k) IS DISTINCT FROM 'number' OR pin->>k !~ '^[1-9][0-9]{0,8}$')
    OR provider IS NULL OR r->'provider' IS DISTINCT FROM provider OR provider->>'adapter' IS DISTINCT FROM 'instruct'
    OR provider->>'url' !~ '^http://(127\.0\.0\.1|\[::1\]|localhost)(:[0-9]+)?/v1/chat/completions$'
    OR r->'composer' IS DISTINCT FROM '2'::jsonb
    OR coalesce(r->>'purpose','') NOT IN ('turn','repair','compaction') OR r-ARRAY['composer','purpose','tokenizer','provider','wire','budget','baseDigest','examples','omissions']<>'{}'::jsonb
    OR r->'baseDigest' IS DISTINCT FROM c.descriptor->'scope' OR jsonb_typeof(r->'examples') IS DISTINCT FROM 'array'
    OR jsonb_typeof(r->'omissions') IS DISTINCT FROM 'array'
    OR jsonb_typeof(r->'wire') IS DISTINCT FROM 'string' OR jsonb_typeof(budget) IS DISTINCT FROM 'object'
    OR budget-ARRAY['counted','context','reserve']<>'{}'::jsonb OR budget->'context' IS DISTINCT FROM pin->'contextTokens'
    OR EXISTS (SELECT FROM unnest(ARRAY['counted','reserve']) k WHERE jsonb_typeof(budget->k) IS DISTINCT FROM 'number'
      OR budget->>k !~ '^[1-9][0-9]{0,8}$') THEN
    RAISE EXCEPTION 'invalid Pi selection, provider or budget' USING ERRCODE='22023';
  END IF;
  -- The feedback cutoff belongs to capture_unit. Every included revision must be represented once, either as
  -- its exact project candidate or as an identified omission. Compaction cannot import project examples.
  IF jsonb_array_length(r->'examples') + jsonb_array_length(r->'omissions') <> jsonb_array_length(c.candidates)
    OR EXISTS (SELECT FROM jsonb_array_elements(r->'examples') e WHERE NOT EXISTS
        (SELECT FROM jsonb_array_elements(c.candidates) v WHERE v->'candidate'=e))
    OR EXISTS (SELECT FROM jsonb_array_elements(r->'omissions') o WHERE jsonb_typeof(o) IS DISTINCT FROM 'object'
        OR o-ARRAY['id','reason']<>'{}'::jsonb OR coalesce(o->>'reason','') NOT IN ('budget','incompatible','stage')
        OR (o->>'reason'='stage') IS DISTINCT FROM (r->>'purpose'='compaction')
        OR NOT EXISTS (SELECT FROM jsonb_array_elements(c.candidates) v WHERE v->'id'=o->'id'))
    OR (r->>'purpose'='compaction' AND jsonb_array_length(r->'examples')<>0)
    OR EXISTS (SELECT FROM jsonb_array_elements(c.candidates) v WHERE
        (SELECT count(*) FROM jsonb_array_elements(r->'examples') e WHERE e=v->'candidate') +
        (SELECT count(*) FROM jsonb_array_elements(r->'omissions') o WHERE o->'id'=v->'id') <> 1) THEN
    RAISE EXCEPTION 'invalid Pi captured guidance' USING ERRCODE='22023';
  END IF;
  IF pin->>'tokenizer'='vllm:chat-template-v1' THEN
    IF (pin->'resources')-ARRAY['modelDigest','serverVersion','runnerDigest','nodeVersion','serverImage','modelRevision','templateDigest']<>'{}'::jsonb
      OR jsonb_typeof(pin#>'{resources,modelRevision}') IS DISTINCT FROM 'string'
      OR (pin#>>'{resources,modelRevision}') COLLATE "C" !~ '^[0-9a-f]{40}$'
      OR coalesce(pin#>>'{resources,serverImage}','') !~ '^sha256:[0-9a-f]{64}$'
      OR coalesce(pin#>>'{resources,templateDigest}','') !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'invalid vLLM deployment identity' USING ERRCODE='22023';
    END IF;
  ELSIF (pin->'resources')-ARRAY['modelDigest','serverVersion','runnerDigest','nodeVersion']<>'{}'::jsonb
    OR provider->>'model' !~ '^qwen2\.5(:[A-Za-z0-9_.-]+)?$' THEN
    RAISE EXCEPTION 'invalid Ollama deployment identity' USING ERRCODE='22023';
  END IF;
  body := (r->>'wire')::jsonb;
  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR body-ARRAY['model','messages','tools','max_tokens','temperature','tool_choice','stream']<>'{}'::jsonb
    OR body->'model' IS DISTINCT FROM provider->'model' OR body->'max_tokens' IS DISTINCT FROM budget->'reserve'
    OR (body ? 'stream' AND body->'stream' IS DISTINCT FROM 'false'::jsonb)
    OR (body ? 'tool_choice' AND body->>'tool_choice' NOT IN ('auto','none','required'))
    OR (body ? 'temperature' AND jsonb_typeof(body->'temperature') IS DISTINCT FROM 'number')
    OR jsonb_typeof(body->'messages') IS DISTINCT FROM 'array' OR jsonb_array_length(body->'messages')=0
    OR (body ? 'tools' AND jsonb_typeof(body->'tools') IS DISTINCT FROM 'array')
    OR (pin->>'tokenizer'='ollama:qwen2.5:utf8-v1' AND
        (budget->>'counted')::numeric <> octet_length(r->>'wire') + 512 + 64 * jsonb_array_length(body->'messages'))
    OR (budget->>'counted')::numeric+(budget->>'reserve')::numeric > (pin->>'contextTokens')::numeric
    OR (budget->>'reserve')::numeric > (provider->>'maxTokens')::numeric THEN
    RAISE EXCEPTION 'invalid Pi wire request or token reservation' USING ERRCODE='22023';
  END IF;
  FOR msg IN SELECT value FROM jsonb_array_elements(body->'messages') LOOP
    IF jsonb_typeof(msg) IS DISTINCT FROM 'object' OR coalesce(msg->>'role','') NOT IN ('system','user','assistant','tool') OR
      (CASE msg->>'role'
      WHEN 'assistant' THEN msg-ARRAY['role','content','tool_calls','reasoning_content']<>'{}'::jsonb
        OR (msg ? 'content' AND jsonb_typeof(msg->'content') NOT IN ('string','null'))
        OR (msg ? 'reasoning_content' AND jsonb_typeof(msg->'reasoning_content') IS DISTINCT FROM 'string')
        OR (msg ? 'tool_calls' AND jsonb_typeof(msg->'tool_calls') IS DISTINCT FROM 'array')
      WHEN 'tool' THEN msg-ARRAY['role','content','tool_call_id','name']<>'{}'::jsonb
        OR jsonb_typeof(msg->'content') IS DISTINCT FROM 'string' OR coalesce(msg->>'tool_call_id','')=''
      ELSE msg-ARRAY['role','content']<>'{}'::jsonb OR jsonb_typeof(msg->'content') IS DISTINCT FROM 'string' END) THEN
      RAISE EXCEPTION 'invalid Pi message' USING ERRCODE='22023';
    END IF;
    FOR tool IN SELECT value FROM jsonb_array_elements(msg->'tool_calls') LOOP
      IF tool-ARRAY['id','type','function']<>'{}'::jsonb OR tool->>'type' IS DISTINCT FROM 'function'
        OR coalesce(tool->>'id','')='' OR (tool->'function')-ARRAY['name','arguments']<>'{}'::jsonb
        OR coalesce(tool#>>'{function,name}','')='' OR jsonb_typeof(tool#>'{function,arguments}') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'invalid Pi tool call' USING ERRCODE='22023';
      END IF;
    END LOOP;
  END LOOP;
  FOR tool IN SELECT value FROM jsonb_array_elements(body->'tools') LOOP
    IF tool-ARRAY['type','function']<>'{}'::jsonb OR tool->>'type' IS DISTINCT FROM 'function'
      OR (tool->'function')-ARRAY['name','description','parameters','strict']<>'{}'::jsonb
      OR coalesce(tool#>>'{function,name}','')='' OR jsonb_typeof(tool#>'{function,parameters}') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'invalid Pi tool declaration' USING ERRCODE='22023';
    END IF;
  END LOOP;
END $$;
ALTER FUNCTION extraction_runtime.validate_pi_turn(extraction_runtime.head,extraction_runtime.capture,jsonb) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.validate_pi_turn(extraction_runtime.head,extraction_runtime.capture,jsonb) FROM PUBLIC;

-- Every physical admission, including a retry after the lease expires, reserves the entire possible cost.
-- An abandoned call retains its full charge. A committed, matching attempt releases its unused reservation.
CREATE FUNCTION extraction_runtime.reserve_pi_turn(h extraction_runtime.head, c extraction_runtime.capture, r jsonb, a uuid, epoch integer)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE pin jsonb; n bigint; spent numeric; required numeric; manifest jsonb; receipt jsonb;
BEGIN
  SELECT method->'pi' INTO pin FROM extraction_runtime.selection WHERE id=h."selectionId";
  required := (r#>>'{budget,counted}')::numeric + (r#>>'{budget,reserve}')::numeric;
  SELECT count(*), coalesce(sum(CASE WHEN result.output->'piAttempt'=p.manifest#>'{coverage,attempt}'
      AND result.output#>>'{calls,0,input_tokens}' ~ '^[1-9][0-9]*$' AND result.output#>>'{calls,0,output_tokens}' ~ '^[0-9]+$'
      AND (admitted.request->>'tokenizer'<>'vllm:chat-template-v1' OR
           result.output#>'{calls,0,input_tokens}'=admitted.request#>'{budget,counted}' OR
           (result.output#>>'{calls,0,input_tokens}')::numeric+(result.output#>>'{calls,0,output_tokens}')::numeric
             >= (p.manifest#>>'{coverage,reserved}')::numeric)
      AND result.output#>'{response,model}'=r#>'{provider,model}' AND coalesce(result.output#>>'{response,usage,total_tokens}','') ~ '^[0-9]+$'
      AND (result.output#>>'{response,usage,total_tokens}')::numeric = (result.output#>>'{calls,0,input_tokens}')::numeric+(result.output#>>'{calls,0,output_tokens}')::numeric
    THEN (result.output#>>'{calls,0,input_tokens}')::numeric+(result.output#>>'{calls,0,output_tokens}')::numeric
    ELSE greatest(0,(p.manifest#>>'{coverage,reserved}')::numeric) END),0) INTO n,spent
    FROM extraction_runtime.plan p
    LEFT JOIN extraction_runtime.input admitted ON admitted.id::text=p.manifest#>>'{coverage,capture}'
    LEFT JOIN extraction_runtime.checkpoint ok ON ok.id::text=p.manifest#>>'{coverage,capture}'
    LEFT JOIN extraction_runtime."callFailure" err ON err."captureId"::text=p.manifest#>>'{coverage,capture}'
      AND err."attemptId"::text=p.manifest#>>'{coverage,attempt,0}'
    CROSS JOIN LATERAL (SELECT coalesce(err.output,ok.output) AS output) result
    WHERE p."extractionId"=h.id AND p.generation=h.generation AND p.stage LIKE 'pi-admission:%';
  IF n >= (pin->>'maxAttempts')::numeric OR required+spent > (pin->>'maxTokens')::numeric THEN
    RAISE EXCEPTION 'global Pi model budget exhausted' USING ERRCODE='54000';
  END IF;
  receipt := jsonb_build_object('capture',c.id,'attempt',jsonb_build_array(a,epoch),'reserved',required);
  manifest := jsonb_build_object('plannerVersion',1,'selectionId',h."selectionId",
    'sourceGeneration',h."sourcePin"->'generation','units','[]'::jsonb,'coverage',receipt);
  INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest) VALUES
    (gen_random_uuid(),h.id,h.generation,'pi-admission:'||(n+1),extraction_runtime.content_hash(manifest),manifest);
END $$;
ALTER FUNCTION extraction_runtime.reserve_pi_turn(extraction_runtime.head,extraction_runtime.capture,jsonb,uuid,integer) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.reserve_pi_turn(extraction_runtime.head,extraction_runtime.capture,jsonb,uuid,integer) FROM PUBLIC;

-- Share the existing fenced immutable input, in-flight reservation, checkpoint, failure and retry paths.
DO $migration$
DECLARE original text; revised text;
BEGIN
  original := pg_get_functiondef('extraction_runtime.finalize_input(uuid,uuid,integer,uuid,jsonb)'::regprocedure);
  revised := replace(original, '  IF jsonb_typeof(request) <> ''object''', $branch$  IF request->'composer'='2'::jsonb THEN
    PERFORM extraction_runtime.validate_pi_turn(h,c,request);
  ELSIF EXISTS (SELECT FROM extraction_runtime.selection s WHERE s.id=h."selectionId" AND s.method ? 'pi') THEN
    RAISE EXCEPTION 'Pi uses only composer 2' USING ERRCODE='22023';
  ELSE
  IF jsonb_typeof(request) <> 'object'$branch$);
  IF revised=original THEN RAISE EXCEPTION 'expected composer validation'; END IF;
  original := revised;
  revised := replace(original,'  d := extraction_runtime.content_hash(request);',E'  END IF;\n  d := extraction_runtime.content_hash(request);');
  IF revised=original THEN RAISE EXCEPTION 'expected immutable capture'; END IF;
  EXECUTE revised;
  original := pg_get_functiondef('extraction_runtime.begin_call(uuid,uuid,integer,uuid)'::regprocedure);
  revised := replace(original, '  UPDATE extraction_runtime.capture SET "inFlight" = true', $branch$  PERFORM extraction_runtime.reserve_pi_turn(h,c,i.request,p_attempt,epoch)
    FROM extraction_runtime.input i WHERE i.id=p_capture AND i.request->'composer'='2'::jsonb;
  UPDATE extraction_runtime.capture SET "inFlight" = true$branch$);
  IF revised=original THEN RAISE EXCEPTION 'expected call admission'; END IF;
  EXECUTE revised;
  original := pg_get_functiondef('extraction_runtime.commit_output(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  revised := replace(original, '  d := extraction_runtime.content_hash(output);', $branch$  IF EXISTS (SELECT FROM extraction_runtime.input i WHERE i.id=p_capture AND i.request->'composer'='2'::jsonb) THEN
    IF jsonb_typeof(output->'calls') IS DISTINCT FROM 'array' OR jsonb_array_length(output->'calls')<>1
      OR output->'piAttempt' IS DISTINCT FROM jsonb_build_array(p_attempt,epoch)
      OR output#>>'{calls,0,stage}' IS DISTINCT FROM 'pi-turn'
      OR jsonb_typeof(output#>'{calls,0,ok}') IS DISTINCT FROM 'boolean'
      OR output#>'{calls,0,recovered}' IS DISTINCT FROM 'false'::jsonb OR output ? 'formatRefused'
      OR (output#>'{calls,0,ok}'='true'::jsonb AND (
        jsonb_typeof(output#>'{response,usage,prompt_tokens}') IS DISTINCT FROM 'number'
        OR jsonb_typeof(output#>'{response,usage,completion_tokens}') IS DISTINCT FROM 'number'
        OR output#>'{response,usage,prompt_tokens}' IS DISTINCT FROM output#>'{calls,0,input_tokens}'
        OR output#>'{response,usage,completion_tokens}' IS DISTINCT FROM output#>'{calls,0,output_tokens}'
        OR coalesce(output#>>'{response,choices,0,finish_reason}','') NOT IN ('stop','tool_calls')
        OR EXISTS (SELECT FROM extraction_runtime.input i WHERE i.id=p_capture AND
          ((i.request->>'purpose'='repair' AND output#>>'{response,choices,0,finish_reason}' IS DISTINCT FROM 'tool_calls')
           OR (i.request->>'tokenizer'='vllm:chat-template-v1' AND
               output#>'{response,usage,prompt_tokens}' IS DISTINCT FROM i.request#>'{budget,counted}')))
        OR output#>>'{response,choices,0,message,role}' IS DISTINCT FROM 'assistant')) THEN
      RAISE EXCEPTION 'invalid Pi checkpoint' USING ERRCODE='22023';
    END IF;
  END IF;
  d := extraction_runtime.content_hash(output);$branch$);
  IF revised=original THEN RAISE EXCEPTION 'expected output hashing'; END IF;
  EXECUTE revised;
  original := pg_get_functiondef('extraction_runtime.publish_plan(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  revised := replace(original, '  d := extraction_runtime.content_hash(manifest);', $branch$  IF starts_with(stage,'pi-admission:') THEN
    RAISE EXCEPTION 'reserved Pi admission namespace' USING ERRCODE='22023';
  END IF;
  d := extraction_runtime.content_hash(manifest);$branch$);
  IF revised=original THEN RAISE EXCEPTION 'expected plan hashing'; END IF;
  EXECUTE revised;
END $migration$;
