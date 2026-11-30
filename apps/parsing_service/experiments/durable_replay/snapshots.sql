-- psql -XqAt -v ON_ERROR_STOP=1 -v extraction=... -f snapshots.sql (UTF-8, one LF per row)
SELECT to_jsonb(s)::text FROM extraction_runtime.snapshot s
WHERE s."extractionId" = :'extraction'::uuid ORDER BY s.version
