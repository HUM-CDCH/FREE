# Pi Article pilot

Run this opt-in smoke check from `apps/parsing_service` with locked Python and Node dependencies on a POSIX host.

## Prerequisites
- `PARSING_TEST_DATABASE_URL`: PostgreSQL 17 `free_test_*` database as `postgres` on `localhost:5432`.
- Running vLLM/OpenAI-compatible endpoint supporting tool calling and at least `32768` context tokens.
- A sealed FREE parse run directory (`--run`) containing `input.pdf` and `result/`.

## Live Smoke Command
```bash
uv run --no-sync python -m experiments.pi_article.pilot \
  --run "$run_dir" \
  --endpoint "${MODEL_ENDPOINT:?set chat/completions URL}" \
  --model "${MODEL_TAG:?set served model ID}" \
  --schema experiments/pi_article/notice.schema.json \
  --expect "Sunshine Act Meetings"
```
