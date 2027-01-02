CREATE OR REPLACE FUNCTION extraction_runtime.valid_image_ref(ref jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(ref) = 'object'
    AND ref ?& ARRAY['page', 'dpi', 'format', 'crop_norm', 'width_px', 'height_px', 'sha256']
    AND ref - ARRAY['page', 'dpi', 'format', 'crop_norm', 'width_px', 'height_px', 'sha256'] = '{}'::jsonb
    AND jsonb_typeof(ref->'page') = 'number' AND (ref->>'page') ~ '^[1-9][0-9]{0,4}$'
    AND (ref->>'page')::integer BETWEEN 1 AND 10000
    AND jsonb_typeof(ref->'dpi') = 'number' AND (ref->>'dpi') ~ '^[1-9][0-9]{0,2}$'
    AND (ref->>'dpi')::integer BETWEEN 36 AND 600
    AND jsonb_typeof(ref->'format') = 'string' AND ref->>'format' IN ('png', 'jpeg')
    AND (jsonb_typeof(ref->'crop_norm') = 'null' OR (
      jsonb_typeof(ref->'crop_norm') = 'array'
      AND jsonb_array_length(ref->'crop_norm') = 4
      AND jsonb_typeof(ref->'crop_norm'->0) = 'number'
      AND jsonb_typeof(ref->'crop_norm'->1) = 'number'
      AND jsonb_typeof(ref->'crop_norm'->2) = 'number'
      AND jsonb_typeof(ref->'crop_norm'->3) = 'number'
      AND (ref->'crop_norm'->>0)::numeric >= 0
      AND (ref->'crop_norm'->>1)::numeric >= 0
      AND (ref->'crop_norm'->>2)::numeric > 0
      AND (ref->'crop_norm'->>3)::numeric > 0
      AND (ref->'crop_norm'->>0)::numeric + (ref->'crop_norm'->>2)::numeric <= 1
      AND (ref->'crop_norm'->>1)::numeric + (ref->'crop_norm'->>3)::numeric <= 1
    ))
    AND jsonb_typeof(ref->'width_px') = 'number' AND (ref->>'width_px') ~ '^[1-9][0-9]{0,4}$'
    AND (ref->>'width_px')::integer BETWEEN 1 AND 16384
    AND jsonb_typeof(ref->'height_px') = 'number' AND (ref->>'height_px') ~ '^[1-9][0-9]{0,4}$'
    AND (ref->>'height_px')::integer BETWEEN 1 AND 16384
    AND (ref->>'width_px')::bigint * (ref->>'height_px')::bigint <= 40000000
    AND jsonb_typeof(ref->'sha256') = 'string' AND ref->>'sha256' ~ '^[a-f0-9]{64}$', false)
$$;

ALTER FUNCTION extraction_runtime.valid_image_ref(jsonb) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.valid_image_ref(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION extraction_runtime.valid_image_ref(jsonb) TO free_extraction_runtime;

-- Restore the generation's logical windows and request digests, without
-- exposing any provider payload. A split remains a split on Resume.
CREATE OR REPLACE FUNCTION extraction_runtime.read_vision_windows(p_extraction uuid, p_attempt uuid, epoch integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE h extraction_runtime.head;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  RETURN coalesce((
    SELECT jsonb_object_agg(split_part(p.stage, ':', 2),
      CASE WHEN starts_with(p.stage, 'call:') THEN p.manifest #>> '{units,0,scope}' ELSE 'split' END)
    FROM extraction_runtime.plan p
    WHERE p."extractionId" = p_extraction AND p.generation = h.generation
      AND p.stage ~ '^(vision-split|call):[a-f0-9]{64}$'
  ), '{}'::jsonb);
END $$;

ALTER FUNCTION extraction_runtime.read_vision_windows(uuid,uuid,integer) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.read_vision_windows(uuid,uuid,integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION extraction_runtime.finalize_input(p_extraction uuid, p_attempt uuid, epoch integer,
  p_capture uuid, request jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE h extraction_runtime.head; c extraction_runtime.capture; i extraction_runtime.input; d text;
  policy text; framing numeric; image_budget numeric := 0; limits jsonb;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  SELECT * INTO c FROM extraction_runtime.capture WHERE id = p_capture AND "extractionId" = p_extraction;
  IF NOT FOUND OR c."reservationAttemptId" <> p_attempt OR c."reservationEpoch" <> epoch THEN
    RAISE EXCEPTION 'capture is not reserved' USING ERRCODE = '40001';
  END IF;
  IF jsonb_typeof(request) <> 'object' OR NOT (request ?& ARRAY['provider', 'composer', 'tokenizer', 'budget', 'examples', 'omissions', 'body'])
    OR (request - ARRAY['provider', 'composer', 'tokenizer', 'budget', 'examples', 'omissions', 'body']) <> '{}'::jsonb
    OR NOT extraction_runtime.valid_provider(request->'provider')
    OR request->'composer' NOT IN ('1'::jsonb, '2'::jsonb)
    OR jsonb_typeof(request->'tokenizer') IS DISTINCT FROM 'object'
    OR jsonb_typeof(request->'examples') IS DISTINCT FROM 'array' OR jsonb_typeof(request->'omissions') IS DISTINCT FROM 'array'
    OR jsonb_typeof(request->'body') IS DISTINCT FROM 'object'
    OR NOT (request->'budget' ?& ARRAY['counted','context','reserve'])
    OR coalesce(request->'budget'->>'counted','') !~ '^[0-9]+$'
    OR coalesce(request->'budget'->>'context','') !~ '^[1-9][0-9]*$'
    OR coalesce(request->'budget'->>'reserve','') !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'invalid finalized input' USING ERRCODE = '22023';
  END IF;
  IF (request->'budget')-ARRAY['counted','context','reserve']<>'{}'::jsonb
    OR (request->'provider'->>'adapter' NOT IN ('codex-cli','claude-code','openai-compatible') AND request->'tokenizer'->>'input_counting'='upper_bound')
    OR EXISTS (SELECT FROM jsonb_array_elements(request->'examples') example WHERE NOT EXISTS
      (SELECT FROM jsonb_array_elements(c.candidates) revision WHERE revision->'candidate'=example)) THEN
    RAISE EXCEPTION 'invalid captured guidance or budget' USING ERRCODE='22023';
  END IF;
  IF request->'composer' = '2'::jsonb THEN
    IF request->'provider'->>'adapter' NOT IN ('instruct', 'openai-compatible', 'codex-cli', 'claude-code')
      OR NOT (request->'body' ?& ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','imageRefs','httpRequest'])
      OR (request->'body')-ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','imageRefs','httpRequest','replyPolicy']<>'{}'::jsonb
      OR (request->'body' ? 'replyPolicy' AND (jsonb_typeof(request#>'{body,replyPolicy}') <> 'object'
        OR (request#>'{body,replyPolicy}')-ARRAY['missing','prior','synthesis','lineLimits']<>'{}'::jsonb))
      OR request->'body'->>'stage' IS DISTINCT FROM c.descriptor->>'stage'
      OR coalesce(request->'body'->>'stage', '') NOT IN ('extract', 'continue', 'verification')
      OR c.descriptor->>'role' IS DISTINCT FROM
        (CASE WHEN request->'body'->>'stage' = 'verification' THEN 'reasoning' ELSE 'fields' END)
      OR (request->'body'->>'stage' = 'verification' AND request->'examples' <> '[]'::jsonb)
      OR request->'body'->'record' IS DISTINCT FROM 'null'::jsonb
      OR request->'body'->'max_whitespace' IS DISTINCT FROM 'null'::jsonb
      OR jsonb_typeof(request->'body'->'system') IS DISTINCT FROM 'string'
      OR jsonb_typeof(request->'body'->'user') IS DISTINCT FROM 'string'
      OR jsonb_typeof(request->'body'->'imageRefs') IS DISTINCT FROM 'array'
      OR jsonb_array_length(request->'body'->'imageRefs') NOT BETWEEN 1 AND 4
      OR EXISTS (SELECT FROM jsonb_array_elements(request->'body'->'imageRefs') ref WHERE NOT extraction_runtime.valid_image_ref(ref))
      OR EXISTS (SELECT FROM jsonb_array_elements(request->'body'->'imageRefs') ref GROUP BY ref->'page' HAVING count(*) > 1)
      OR jsonb_typeof(request->'body'->'httpRequest') IS DISTINCT FROM 'object'
      OR (request->'body')::text ~* 'data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]{32,}'
      OR (request->'budget'->>'reserve')::numeric = 0 THEN
      RAISE EXCEPTION 'invalid vision composer=2 capture request' USING ERRCODE='22023';
    END IF;
    -- Continuations carry only the offered line counts, keyed by the exact physical pages.
    limits := request#>'{body,replyPolicy,lineLimits}';
    IF limits IS NOT NULL AND (jsonb_typeof(limits) <> 'object'
      OR limits - ARRAY(SELECT ref->>'page' FROM jsonb_array_elements(request#>'{body,imageRefs}') ref) <> '{}'::jsonb
      OR EXISTS (SELECT FROM jsonb_array_elements(request#>'{body,imageRefs}') ref
        WHERE jsonb_typeof(limits->(ref->>'page')) IS DISTINCT FROM 'number'
          OR limits->>(ref->>'page') !~ '^[0-9]{1,4}$')) THEN
      RAISE EXCEPTION 'invalid vision line limits' USING ERRCODE='22023';
    END IF;
    SELECT sum(greatest(1500, (ref->>'width_px')::bigint * (ref->>'height_px')::bigint / 784 + 128))
      INTO image_budget FROM jsonb_array_elements(request->'body'->'imageRefs') ref;
    IF (request->'budget'->>'counted')::numeric < image_budget THEN
      RAISE EXCEPTION 'invalid image budget' USING ERRCODE='22023';
    END IF;
  END IF;
  IF request->'composer' = '2'::jsonb AND request->'provider'->>'adapter' IN ('instruct', 'openai-compatible') THEN
    IF (request->'body'->'httpRequest')-ARRAY['model','temperature','max_tokens','messages','chat_template_kwargs','response_format']<>'{}'::jsonb
      OR request->'body'->'httpRequest'->'model' IS DISTINCT FROM request->'provider'->'model'
      OR request->'body'->'httpRequest'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR request->'body'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR jsonb_typeof(request->'body'->'httpRequest'->'messages') IS DISTINCT FROM 'array'
      OR jsonb_array_length(request#>'{body,httpRequest,messages}') IS DISTINCT FROM 2
      OR request#>>'{body,httpRequest,messages,0,role}' IS DISTINCT FROM 'system'
      OR request#>>'{body,httpRequest,messages,1,role}' IS DISTINCT FROM 'user'
      OR (request#>'{body,httpRequest,messages,0}')-ARRAY['role','content']<>'{}'::jsonb
      OR (request#>'{body,httpRequest,messages,1}')-ARRAY['role','content']<>'{}'::jsonb
      OR jsonb_typeof(request#>'{body,httpRequest,messages,0,content}') IS DISTINCT FROM 'string'
      OR jsonb_typeof(request#>'{body,httpRequest,messages,1,content}') IS DISTINCT FROM 'string'
      OR request#>'{body,httpRequest,messages,1,content}' IS DISTINCT FROM request#>'{body,user}'
      OR ((request#>'{body,httpRequest}') ? 'temperature' AND jsonb_typeof(request#>'{body,httpRequest,temperature}') IS DISTINCT FROM 'number')
      OR ((request#>'{body,httpRequest}') ? 'chat_template_kwargs' AND jsonb_typeof(request#>'{body,httpRequest,chat_template_kwargs}') IS DISTINCT FROM 'object')
      OR ((request#>'{body,httpRequest}') ? 'response_format' AND (
        jsonb_typeof(request#>'{body,httpRequest,response_format}') IS DISTINCT FROM 'object'
        OR (request#>'{body,httpRequest,response_format}')-ARRAY['type','json_schema']<>'{}'::jsonb
        OR jsonb_typeof(request#>'{body,httpRequest,response_format,type}') IS DISTINCT FROM 'string'
        OR coalesce(request#>>'{body,httpRequest,response_format,type}', '') NOT IN ('json_object','json_schema')
        OR (request#>>'{body,httpRequest,response_format,type}' = 'json_object'
            AND (request#>'{body,httpRequest,response_format}') ? 'json_schema')
        OR (request#>>'{body,httpRequest,response_format,type}' = 'json_schema'
            AND (jsonb_typeof(request#>'{body,httpRequest,response_format,json_schema}') IS DISTINCT FROM 'object'
                 OR NOT ((request#>'{body,httpRequest,response_format,json_schema}') ?& ARRAY['name','schema'])
                 OR jsonb_typeof(request#>'{body,httpRequest,response_format,json_schema,name}') IS DISTINCT FROM 'string'
                 OR jsonb_typeof(request#>'{body,httpRequest,response_format,json_schema,schema}') IS DISTINCT FROM 'object'))))
      OR (request->'provider'->>'adapter'='openai-compatible' AND (
        request->'tokenizer'->>'source' IS DISTINCT FROM 'openai-compatible:utf8-budget-v1'
        OR request->'tokenizer'->>'model' IS DISTINCT FROM request->'provider'->>'model'
        OR request->'tokenizer'->>'input_counting' IS DISTINCT FROM 'upper_bound'
        OR (request->'budget'->>'context')::numeric > (request->'provider'->>'contextTokens')::numeric
        OR (request->'budget'->>'counted')::numeric < 1024 + octet_length(request#>>'{body,system}') + octet_length(request#>>'{body,user}') + image_budget
        OR (request->'budget'->>'reserve')::numeric = 0
        OR (request#>'{body,httpRequest}') ? 'chat_template_kwargs')) THEN
      RAISE EXCEPTION 'invalid vision composer=2 capture request' USING ERRCODE='22023';
    END IF;
  ELSIF request->'body'->>'kind'='native' THEN
    IF NOT (request->'body' ?& ARRAY['kind','record','text','schema','identity','counted','context'])
      OR (request->'body')-ARRAY['kind','record','text','schema','identity','counted','context']<>'{}'::jsonb
      OR request->'provider'->>'adapter' IS DISTINCT FROM 'gliformer'
      OR request->'body'->'identity' IS DISTINCT FROM request->'provider'->'nativeInfo'->'identity' THEN
      RAISE EXCEPTION 'invalid captured native request' USING ERRCODE='22023';
    END IF;
  ELSIF request->'provider'->>'adapter' IN ('codex-cli','claude-code') THEN
    -- Each CLI transport has its own versioned policy and framing allowance; neither accepts the other's.
    policy := CASE request->'provider'->>'adapter' WHEN 'codex-cli' THEN 'codex:utf8-budget-v1' ELSE 'claude:utf8-budget-v1' END;
    framing := CASE request->'provider'->>'adapter' WHEN 'codex-cli' THEN 12288 ELSE 4096 END;
    -- The common composer 2 check above already validates the full body, including replyPolicy.
    IF (request->'composer' = '1'::jsonb AND (
        NOT (request->'body' ?& ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','httpRequest'])
        OR (request->'body')-ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','httpRequest']<>'{}'::jsonb))
      OR jsonb_typeof(request->'body'->'httpRequest') IS DISTINCT FROM 'object'
      OR request->'body'->>'stage' IS DISTINCT FROM c.descriptor->>'stage'
      OR jsonb_typeof(request->'body'->'system') IS DISTINCT FROM 'string'
      OR jsonb_typeof(request->'body'->'user') IS DISTINCT FROM 'string'
      OR (request->'body'->'httpRequest')-ARRAY['model','system','user','schema','max_tokens','policy']<>'{}'::jsonb
      OR request->'body'->'httpRequest'->'model' IS DISTINCT FROM request->'provider'->'model'
      OR request->'body'->'httpRequest'->'system' IS DISTINCT FROM request->'body'->'system'
      OR request->'body'->'httpRequest'->'user' IS DISTINCT FROM request->'body'->'user'
      OR request->'body'->'httpRequest'->'schema' IS DISTINCT FROM request->'body'->'schema'
      OR request->'body'->'httpRequest'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR request->'body'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR request->'body'->'max_whitespace' IS DISTINCT FROM 'null'::jsonb
      OR request->'body'->'httpRequest'->>'policy' IS DISTINCT FROM policy
      OR request->'tokenizer'->>'source' IS DISTINCT FROM policy
      OR request->'tokenizer'->>'model' IS DISTINCT FROM request->'provider'->>'model'
      OR request->'tokenizer'->>'input_counting' IS DISTINCT FROM 'upper_bound'
      OR (request->'budget'->>'context')::numeric > 65536
      OR (request->'budget'->>'counted')::numeric < framing + image_budget THEN
      RAISE EXCEPTION 'invalid captured CLI request or budget policy' USING ERRCODE='22023';
    END IF;
  ELSE
    -- Compatible HTTP keeps the ordinary chat envelope but requires a pinned context and budget policy.
    -- A bounded Article window can use less than the configured context.
    IF request->'provider'->>'adapter'='openai-compatible' AND (
      request->'tokenizer'->>'source' IS DISTINCT FROM 'openai-compatible:utf8-budget-v1'
      OR request->'tokenizer'->>'model' IS DISTINCT FROM request->'provider'->>'model'
      OR request->'tokenizer'->>'input_counting' IS DISTINCT FROM 'upper_bound'
      OR (request->'budget'->>'context')::numeric > (request->'provider'->>'contextTokens')::numeric
      OR (request->'budget'->>'counted')::numeric < 1024 + octet_length(request#>>'{body,system}') + octet_length(request#>>'{body,user}')
      OR (request->'budget'->>'reserve')::numeric = 0
      OR request->'body'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR request->'body'->'max_whitespace' IS DISTINCT FROM 'null'::jsonb
      OR (request#>'{body,httpRequest}') ?| ARRAY['chat_template_kwargs','structured_outputs']
      OR request#>>'{body,httpRequest,messages,0,role}' IS DISTINCT FROM 'system'
      OR request#>>'{body,httpRequest,messages,1,role}' IS DISTINCT FROM 'user'
      OR request#>'{body,httpRequest,messages,1,content}' IS DISTINCT FROM request#>'{body,user}'
      OR jsonb_array_length(request#>'{body,httpRequest,messages}') IS DISTINCT FROM 2) THEN
      RAISE EXCEPTION 'invalid compatible HTTP request or budget policy' USING ERRCODE='22023';
    END IF;
    IF NOT (request->'body' ?& ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','httpRequest'])
      OR (request->'body')-ARRAY['stage','record','system','user','schema','max_tokens','max_whitespace','httpRequest']<>'{}'::jsonb
      OR jsonb_typeof(request->'body'->'httpRequest') IS DISTINCT FROM 'object'
      OR request->'body'->>'stage' IS DISTINCT FROM c.descriptor->>'stage'
      OR jsonb_typeof(request->'body'->'system') IS DISTINCT FROM 'string'
      OR jsonb_typeof(request->'body'->'user') IS DISTINCT FROM 'string'
      OR request->'body'->'httpRequest'->'model' IS DISTINCT FROM request->'provider'->'model'
      OR (request->'body'->'httpRequest')-ARRAY['model','temperature','max_tokens','messages','chat_template_kwargs','response_format','structured_outputs','logprobs','top_logprobs']<>'{}'::jsonb
      OR ((request->'body'->'httpRequest') ?| ARRAY['logprobs','top_logprobs'] AND (
        request->'body'->>'stage' NOT IN ('document','record','entry')
        OR request->'provider'->>'adapter' IS DISTINCT FROM 'instruct'
        OR request->'provider'->>'model' IS DISTINCT FROM 'nvidia/Qwen3.8-27B-NVFP4'
        OR request#>'{body,httpRequest,logprobs}' IS DISTINCT FROM 'true'::jsonb
        OR request#>'{body,httpRequest,top_logprobs}' IS DISTINCT FROM '5'::jsonb
        OR NOT EXISTS (SELECT FROM extraction_runtime.effective e WHERE e.id=h."selectionId"
          AND e.configuration#>'{protocols,reviewToken}'='{"version":1,"model":"nvidia/Qwen3.8-27B-NVFP4","topLogprobs":5}'::jsonb)))
      OR request->'body'->'httpRequest'->'max_tokens' IS DISTINCT FROM request->'budget'->'reserve'
      OR EXISTS (SELECT FROM jsonb_array_elements(request->'body'->'httpRequest'->'messages') message
        WHERE message-ARRAY['role','content']<>'{}'::jsonb OR message->>'role' NOT IN ('system','user')
          OR jsonb_typeof(message->'content') IS DISTINCT FROM 'string') THEN
      RAISE EXCEPTION 'invalid captured chat request' USING ERRCODE='22023';
    END IF;
  END IF;
  IF (request->'budget'->>'counted')::numeric+(request->'budget'->>'reserve')::numeric > (request->'budget'->>'context')::numeric
    OR NOT EXISTS (SELECT FROM extraction_runtime.effective e WHERE e.id=h."selectionId"
      AND e.configuration->'models'->(c.descriptor->>'role')=request->'provider') THEN
    RAISE EXCEPTION 'unresolved provider or exceeded input budget' USING ERRCODE='22023';
  END IF;
  d := extraction_runtime.content_hash(request);
  SELECT * INTO i FROM extraction_runtime.input WHERE id = p_capture;
  IF FOUND THEN
    IF i.digest <> d THEN RAISE EXCEPTION 'immutable input conflict' USING ERRCODE = '23505'; END IF;
    RETURN to_jsonb(i);
  END IF;
  INSERT INTO extraction_runtime.input (id,digest,request) VALUES (p_capture, d, request) RETURNING * INTO i;
  RETURN to_jsonb(i);
END $$;
