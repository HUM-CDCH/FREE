-- The ordinary plan API may not forge a Pi checkpoint or tool receipt. They are
-- immutable records in the admitted generation, deleted with its Extraction.
DO $migration$
DECLARE
  original text := pg_get_functiondef('extraction_runtime.publish_plan(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure);
  definition text;
BEGIN
  definition := replace(original, 'IF stage IS NULL OR length(stage)', 'IF starts_with(stage, ''pi-session:'') OR stage IS NULL OR length(stage)');
  IF definition = original THEN RAISE EXCEPTION 'expected ordinary plan validator'; END IF;
  EXECUTE definition;
END $migration$;

CREATE FUNCTION extraction_runtime.pi_session(p_extraction uuid, p_attempt uuid, epoch integer, action text, data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  h extraction_runtime.head;
  latest extraction_runtime.plan;
  previous jsonb;
  receipt jsonb;
  tool_call jsonb;
  tool_count bigint;
  saved_entry jsonb;
  delta jsonb;
  stage_name text;
  seq integer;
  base_turn integer;
  committed_turns integer;
  base_manifest jsonb;
BEGIN
  h := extraction_runtime.authorized(p_extraction, p_attempt, epoch);
  -- A failed attempt can have no admitted Pi session. Read just its publishable tool results,
  -- scoped by the authorized head, without materializing the SDK transcript or other tool output.
  IF action = 'proposals' THEN
    RETURN (SELECT coalesce(jsonb_agg(p.manifest#>'{receipt,result,value}' ORDER BY (p.manifest->>'seq')::integer), '[]'::jsonb)
      FROM extraction_runtime.plan p WHERE p."extractionId" = h.id AND p.generation = h.generation
        AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:tool:')
        AND p.manifest#>>'{receipt,name}' = 'propose' AND p.manifest#>'{receipt,result,ok}' = 'true'::jsonb);
  END IF;
  IF h.strategy <> 'ARTICLE' OR NOT EXISTS (
    SELECT FROM extraction_runtime.selection s WHERE s.id = h."selectionId" AND s."extractionId" = h.id
      AND s.method->'pi'->'version' = '1'::jsonb AND s.method->'pi'->>'sdk' = '1.7.0'
  ) THEN RAISE EXCEPTION 'selection did not admit Pi' USING ERRCODE = '22023'; END IF;

  IF action = 'planned_turn' THEN
    IF jsonb_typeof(data->'turn') IS DISTINCT FROM 'number' OR data - 'turn' <> '{}'::jsonb
      OR data->>'turn' !~ '^(0|[1-9][0-9]*)$' THEN
      RAISE EXCEPTION 'invalid Pi turn ordinal' USING ERRCODE='22023';
    END IF;
    RETURN (SELECT p.manifest#>'{coverage,purpose}' FROM extraction_runtime.plan p
      WHERE p."extractionId" = h.id AND p.generation = h.generation
        AND p.manifest->>'selectionId' = h."selectionId"::text AND p.stage = 'pi-turn:' || (data->>'turn'));
  END IF;

  IF action IN ('load', 'checkpoint') THEN
    SELECT p.* INTO latest FROM extraction_runtime.plan p
      WHERE p."extractionId" = h.id AND p.generation = h.generation
        AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:turn:')
      ORDER BY (p.manifest->>'turn')::integer DESC LIMIT 1;
    IF action = 'load' THEN
      RETURN jsonb_build_object(
        'turn', coalesce((latest.manifest->>'turn')::integer, 0), 'digest', latest.digest,
        'chunks', (SELECT coalesce(jsonb_agg(p.manifest->'entriesJson' ORDER BY (p.manifest->>'turn')::integer), '[]'::jsonb)
          FROM extraction_runtime.plan p WHERE p."extractionId" = h.id AND p.generation = h.generation
            AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:turn:')),
        'tools', (SELECT coalesce(jsonb_agg(p.manifest->'receipt' ORDER BY (p.manifest->>'seq')::integer), '[]'::jsonb)
          FROM extraction_runtime.plan p WHERE p."extractionId" = h.id AND p.generation = h.generation
            AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:tool:')));
    END IF;
    -- JSONB changes object key order. Pi serializes tool arguments into JSON
    -- strings when reconstructing the provider request: retain exact entry text.
    delta := (data->>'entriesJson')::jsonb;
    IF jsonb_typeof(data->'entriesJson') IS DISTINCT FROM 'string' OR jsonb_typeof(data->'turn') IS DISTINCT FROM 'number' OR NOT (data ? 'previous')
      OR NOT coalesce((data->>'turn') ~ '^[0-9]+$', false)
      OR jsonb_typeof(delta) IS DISTINCT FROM 'array'
      OR jsonb_array_length(delta) = 0
      OR EXISTS (SELECT FROM jsonb_array_elements(delta) entry WHERE jsonb_typeof(entry) <> 'object')
    THEN RAISE EXCEPTION 'invalid Pi session delta' USING ERRCODE = '22023'; END IF;
    seq := (data->>'turn')::integer;
    stage_name := 'pi-session:turn:' || seq;
    saved_entry := jsonb_build_object('turn', seq, 'entriesJson', data->'entriesJson', 'previous', data->'previous');
    IF seq = (latest.manifest->>'turn')::integer AND latest.manifest @> saved_entry THEN RETURN to_jsonb(latest.digest); END IF;
    base_turn := (latest.manifest->>'turn')::integer;
    IF (data->>'previous') IS DISTINCT FROM latest.digest OR seq <= coalesce(base_turn, -1)
      OR (base_turn IS NULL AND (seq <> 0 OR delta->0->>'type' IS DISTINCT FROM 'session'))
    THEN RAISE EXCEPTION 'stale or divergent Pi session checkpoint' USING ERRCODE = '40001'; END IF;
    IF base_turn IS NOT NULL THEN
      -- A split-turn compaction can capture multiple summaries before the SDK
      -- appends one compaction entry. Resume from its base until all have committed.
      SELECT count(*) INTO committed_turns FROM extraction_runtime.capture c
        JOIN extraction_runtime.input i ON i.id = c.id JOIN extraction_runtime.checkpoint o ON o.id = c.id
        WHERE c."extractionId" = h.id AND c.generation = h.generation AND c."selectionId" = h."selectionId"
          AND c.descriptor->>'stage' = 'pi-turn' AND c."unitKey" = 'pi-turn:' || (c.descriptor->>'ordinal')
          AND (c.descriptor->>'ordinal')::integer >= base_turn AND (c.descriptor->>'ordinal')::integer < seq
          AND i.request->'composer' = '2'::jsonb AND o.output#>'{calls,0,ok}' = 'true'::jsonb
          AND (seq = base_turn + 1 OR i.request->>'purpose' = 'compaction');
      IF committed_turns <> seq - base_turn OR (seq > base_turn + 1 AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(delta) entry WHERE entry->>'type' = 'compaction'
      )) THEN RAISE EXCEPTION 'session would skip an uncommitted Pi turn' USING ERRCODE = '40001'; END IF;
    END IF;
  ELSIF action IN ('lookup', 'tool') THEN
    IF jsonb_typeof(data->'args') IS DISTINCT FROM 'object' OR coalesce(data->>'name', '') = ''
      OR coalesce(data->>'callId', '') = '' THEN RAISE EXCEPTION 'invalid Pi tool invocation' USING ERRCODE = '22023'; END IF;
    stage_name := 'pi-session:tool:' || extraction_runtime.content_hash(jsonb_build_array(data->'capture', data->'callId'));
    SELECT p.manifest->'receipt' INTO previous FROM extraction_runtime.plan p
      WHERE p."extractionId" = h.id AND p.generation = h.generation AND p.stage = stage_name
        AND p.manifest->>'selectionId' = h."selectionId"::text;
    IF FOUND THEN
      IF (previous - 'result') IS DISTINCT FROM (data - 'result') THEN
        RAISE EXCEPTION 'Pi tool receipt identity conflict' USING ERRCODE = '23505';
      END IF;
      RETURN previous->'result';
    END IF;
    -- The wire response is already committed to FREE. Its tool ID, name and
    -- arguments authorize this exact mutation, including on a later attempt.
    SELECT tc INTO tool_call FROM extraction_runtime.capture c
      JOIN extraction_runtime.input i ON i.id = c.id
      JOIN extraction_runtime.checkpoint o ON o.id = c.id
      CROSS JOIN LATERAL jsonb_array_elements(o.output->'response'->'choices'->0->'message'->'tool_calls') tc
      WHERE c.id = (data->>'capture')::uuid AND c."extractionId" = h.id AND c.generation = h.generation
        AND c."selectionId" = h."selectionId" AND c.descriptor->>'stage' = 'pi-turn'
        AND (c.descriptor->>'ordinal')::integer = (
          SELECT max((p.manifest->>'turn')::integer) FROM extraction_runtime.plan p
          WHERE p."extractionId" = h.id AND p.generation = h.generation
            AND p.manifest->>'selectionId' = h."selectionId"::text AND starts_with(p.stage, 'pi-session:turn:'))
        AND i.request->'composer' = '2'::jsonb AND tc->>'id' = data->>'callId';
    IF tool_call->'function'->>'name' IS DISTINCT FROM data->>'name'
      OR (tool_call->'function'->>'arguments')::jsonb IS DISTINCT FROM data->'args'
    THEN RAISE EXCEPTION 'tool absent from committed Pi response' USING ERRCODE = '22023'; END IF;
    IF action = 'lookup' THEN RETURN NULL; END IF;
    receipt := data->'result';
    IF jsonb_typeof(receipt->'ok') IS DISTINCT FROM 'boolean'
      OR (receipt->'ok' = 'true'::jsonb AND jsonb_typeof(receipt->'value') IS DISTINCT FROM 'object')
      OR (receipt->'ok' = 'false'::jsonb AND jsonb_typeof(receipt->'error') IS DISTINCT FROM 'string')
    THEN RAISE EXCEPTION 'invalid Pi tool result' USING ERRCODE = '22023'; END IF;
    SELECT count(*) INTO tool_count FROM extraction_runtime.plan p WHERE p."extractionId" = h.id
      AND p.generation = h.generation AND starts_with(p.stage, 'pi-session:tool:');
    saved_entry := jsonb_build_object('seq', tool_count, 'receipt', data);
  ELSE RAISE EXCEPTION 'unknown Pi session action' USING ERRCODE = '22023';
  END IF;

  IF h.intent <> 'RUN' THEN RETURN NULL; END IF;
  base_manifest := jsonb_build_object('plannerVersion', 1, 'selectionId', h."selectionId",
    'sourceGeneration', h."sourcePin"->>'generation', 'units', '[]'::jsonb, 'coverage', '{}'::jsonb) || saved_entry;
  INSERT INTO extraction_runtime.plan (id, "extractionId", generation, stage, digest, manifest)
    VALUES (gen_random_uuid(), h.id, h.generation, stage_name, extraction_runtime.content_hash(base_manifest), base_manifest)
    RETURNING * INTO latest;
  RETURN CASE WHEN action = 'tool' THEN receipt ELSE to_jsonb(latest.digest) END;
END $$;
ALTER FUNCTION extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb) OWNER TO free_extraction_runtime;
REVOKE ALL ON FUNCTION extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb) FROM PUBLIC;
