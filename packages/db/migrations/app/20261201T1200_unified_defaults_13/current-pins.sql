WITH selected AS (
  SELECT s.* FROM extraction_runtime.selection s
  JOIN extraction_runtime.head h ON h.id = s."extractionId" WHERE h.strategy = 'CATALOG'
), effective AS (
  SELECT e.* FROM extraction_runtime.effective e JOIN selected s ON s.id = e.id
), pins(value) AS (
  SELECT "requestedSettings"->'unified' FROM public.extraction WHERE strategy = 'CATALOG'
  UNION ALL SELECT "requestedSettings"->'unified' FROM public."batchExtraction" WHERE strategy = 'CATALOG'
  UNION ALL SELECT method #> '{settings,unified}' FROM selected
  UNION ALL SELECT resolved #> '{options,unified}' FROM selected
  UNION ALL SELECT configuration #> '{options,unified}' FROM effective
)
SELECT NOT EXISTS (SELECT FROM pins WHERE jsonb_typeof(value) = 'object' AND value->'defaults' IS DISTINCT FROM '13'::jsonb)
  AND NOT EXISTS (SELECT FROM effective WHERE digest IS DISTINCT FROM extraction_runtime.content_hash(configuration))
  AND (SELECT count(*) = 2 FROM pg_trigger WHERE tgenabled = 'O' AND
    ((tgrelid = 'extraction_runtime.selection'::regclass AND tgname = 'selection_immutable') OR
     (tgrelid = 'extraction_runtime.effective'::regclass AND tgname = 'effective_immutable'))) AS ok
