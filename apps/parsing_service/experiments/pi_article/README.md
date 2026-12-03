# Pi Article pilot

Run this opt-in experiment from `apps/parsing_service` with the locked Python and
Node dependencies and a local Ollama server on loopback port 11434. Set
`PARSING_TEST_DATABASE_URL` to an existing PostgreSQL 17 database accepted by
`tests.helpers.postgres.checked_conninfo`. Each run migrates a fresh database and
uses a restricted worker role. The experimental admission writes the coordination
head, first selection and attempt in one transaction. Repeating that admission in
the same database must return the same identities. This entry point exercises
the queue and worker. Studio admissions still use the published Article methods.

## Ingest the pilot document

The US National Science Foundation's public inspection copy of *Sunshine Act
Meetings* is a complete one-page source. The typeset Federal Register page is a
separate document with its own digest and layout. The command below exercises
real conversion, the HTTP result API and verification of every published page.
It retains the immutable run for extraction. Keep the output directory outside
the repository. Pytest creates its working directory under the new directory.
[Public inspection PDF](https://public-inspection.federalregister.gov/2024-04947.pdf)

```bash
pilot_dir=$(mktemp -d)
curl -fsSL https://public-inspection.federalregister.gov/2024-04947.pdf -o "$pilot_dir/notice.pdf"
echo "664605f5cad3bc2f721505aa49fa0d8163417371f0f69292874e43ac7e35b8c6  $pilot_dir/notice.pdf" | sha256sum --check
KEI_SMOKE_PDF="$pilot_dir/notice.pdf" uv run --no-sync pytest -q -o 'addopts=' \
  tests/test_service_smoke.py --basetemp="$pilot_dir/ingestion"
run_dir=$(dirname "$(find "$pilot_dir/ingestion" -path '*/runs/run-*/input.pdf' -print -quit)")
```

## Pin a local model and run the gate

Use `qwen2.5:7b-instruct-q4_K_M` for the Article pilot. The weights and
manifest occupy about 4.7 GB. Pull the tag if it is absent. The source manifest
in this experiment had digest
`845dbda0ea48ed749caafd9e6037047aa19acfcfd82e704d7ca97d631a0b697e`.
The smaller `qwen2.5:1.5b-instruct` model also completed the turn gate.
Pin a local tag with `PARAMETER num_ctx 32768`. The server's default context
can be shorter than the trained maximum. The commands use the new temporary directory's name so each run owns its tag.

```bash
export OLLAMA_HOST=127.0.0.1:11434
model="qwen2.5:free-pi-$(basename "$pilot_dir" | tr '[:upper:]' '[:lower:]')"
printf '%s\n' 'FROM qwen2.5:7b-instruct-q4_K_M' 'PARAMETER num_ctx 32768' > "$pilot_dir/Modelfile"
ollama create "$model" -f "$pilot_dir/Modelfile"
uv run --no-sync python -m experiments.pi_article.pilot \
  --gate article --model "$model" --run "$run_dir" \
  --schema experiments/pi_article/notice.schema.json --expect 'Sunshine Act Meetings' \
  --output "$pilot_dir/extraction"
ollama rm "$model"
```

`--gate turn` stops after the worker recovers a committed response, reads
canonical text and receives a response to a subsequent request that carried
that text. `--gate article` continues to the final saved snapshot. It requires a
grounded value with the expected reading and compares the underlying quote,
code-point ranges, producing capture and saved Evidence against the source.
Both gates require exactly one physical model attempt for the recovered capture.
The worker is killed after `commit_output` returns, before Pi sees the response.
The next worker takes the same slot and recovers through DBOS. The probe leaves
the lease expiration and the service's retry policy intact.

Inspect `turn-gate.json` for the first successful turn gate and `report.json`
for the latest state. The report includes the pinned runtime and model identity,
observed serving context, attempt counts, usage, capture and response digests,
requested tool names, and number of grounded saved values verified. Model
responses may legitimately stop early. An incomplete extraction fails the
Article gate even when the turn gate passes. `--gate diagnostic` records the
terminal status without injecting a crash. Its exit code indicates the diagnostic
finished. Check `head` and the value count to see what the model produced.
Worker logs and complete model responses stay in the private output directory
and can contain source text. Share the numeric report separately.
