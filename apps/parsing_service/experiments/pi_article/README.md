# Pi Article pilot

Run this opt-in smoke check from `apps/parsing_service` with locked Python and Node dependencies on a POSIX host.

## Prerequisites
- `PARSING_TEST_DATABASE_URL`: PostgreSQL 17 `free_test_*` database as `postgres` on `localhost:5432`.
- Running vLLM/OpenAI-compatible endpoint supporting tool calling (`--enable-auto-tool-choice --tool-call-parser qwen3_coder`) and at least `32768` context tokens.
- Node 24 (`node`), `rg` (`ripgrep`), and `packages/pi-extraction` dependencies installed (`PI_OFFLINE=1` supported).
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

Runs require method pin `version: 3` (`sdk: "1.7.0"`).
