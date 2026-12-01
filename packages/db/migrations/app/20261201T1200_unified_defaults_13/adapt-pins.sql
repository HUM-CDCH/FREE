-- Move executable Catalog pins and recompute the effective configuration digest.
UPDATE public.extraction SET "requestedSettings" = jsonb_set("requestedSettings", '{unified,defaults}', '13')
  WHERE strategy = 'CATALOG' AND "requestedSettings" #> '{unified,defaults}' = '12'::jsonb;
UPDATE public."batchExtraction" SET "requestedSettings" = jsonb_set("requestedSettings", '{unified,defaults}', '13')
  WHERE strategy = 'CATALOG' AND "requestedSettings" #> '{unified,defaults}' = '12'::jsonb;
-- Selections and resolved configurations are immutable to the runtime roles; this one rewrite lifts the guards inside
-- the migration's transaction.
ALTER TABLE extraction_runtime.selection DISABLE TRIGGER selection_immutable;
UPDATE extraction_runtime.selection s SET
    method = CASE WHEN method #> '{settings,unified,defaults}' = '12'::jsonb
      THEN jsonb_set(method, '{settings,unified,defaults}', '13') ELSE method END,
    resolved = CASE WHEN resolved #> '{options,unified,defaults}' = '12'::jsonb
      THEN jsonb_set(resolved, '{options,unified,defaults}', '13') ELSE resolved END
  FROM extraction_runtime.head h
  WHERE h.id = s."extractionId" AND h.strategy = 'CATALOG'
    AND (method #> '{settings,unified,defaults}' = '12'::jsonb OR resolved #> '{options,unified,defaults}' = '12'::jsonb);
ALTER TABLE extraction_runtime.selection ENABLE TRIGGER selection_immutable;
ALTER TABLE extraction_runtime.effective DISABLE TRIGGER effective_immutable;
UPDATE extraction_runtime.effective e SET
    configuration = jsonb_set(configuration, '{options,unified,defaults}', '13'),
    digest = extraction_runtime.content_hash(jsonb_set(configuration, '{options,unified,defaults}', '13'))
  FROM extraction_runtime.selection s JOIN extraction_runtime.head h ON h.id = s."extractionId"
  WHERE e.id = s.id AND h.strategy = 'CATALOG' AND configuration #> '{options,unified,defaults}' = '12'::jsonb;
ALTER TABLE extraction_runtime.effective ENABLE TRIGGER effective_immutable;
