"""Live smoke check for experimental Pi Article extraction against PostgreSQL."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg.types.json import Jsonb

from kei_exp.kie.passages import load
from tests.helpers import postgres


def main(args) -> None:
    os.environ.update(KEI_EXTRACT_PROVIDER="vllm", KEI_EXTRACT_URL=args.endpoint, KEI_EXTRACT_MODEL=args.model)
    from kei_exp.kie.extract.durable import digest
    from kei_exp.kie.extract.pi_runtime import run_article
    from kei_exp.kie.extract.retained import processing_complete
    from kei_exp.workflows.coordination import CoordinationPool, Lease
    from kei_exp.workflows.durable_extract import effective

    run_dir = args.run.resolve()
    evidence, schema = load(run_dir), json.loads(args.schema.read_bytes())
    pin = {"version": 3, "sdk": "1.7.0", "contextTokens": args.context_tokens}
    models = {"fields": "instruct", "reasoning": "instruct"}
    method, resolved = {"models": models, "settings": {}, "pi": pin}, {"options": {"strategy": "article", "models": models}}
    ids = {k: str(uuid4()) for k in ("extraction", "project", "source", "selection", "attempt", "revision")}
    source = {"runId": run_dir.name, "generation": evidence.generation, "sourceRevisionId": ids["source"], "contentDigest": evidence.digest}
    owner = os.environ.get("PARSING_TEST_DATABASE_URL", "")
    postgres.checked_conninfo(owner)
    with contextmanager(postgres.fresh)(owner) as db, contextmanager(postgres.coordinated)(db) as worker_url, psycopg.connect(db, autocommit=True) as conn:
        with conn.transaction():
            conn.execute('INSERT INTO extraction_runtime.head (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"attemptId",fence,acknowledgement,"controlVersion","pendingResume","leaseEpoch",generation,"snapshotVersion",deleted) VALUES (%s,%s,%s,%s,\'ARTICLE\',%s,\'RUN\',%s,1,\'QUEUED\',0,false,0,1,0,false)', (ids["extraction"], ids["project"], ids["source"], Jsonb(source), ids["selection"], ids["attempt"]))
            conn.execute('INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest) VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)', (ids["selection"], ids["extraction"], ids["revision"], digest(schema), Jsonb(schema), Jsonb(method), Jsonb(resolved), digest([schema, method, resolved, source])))
            conn.execute('INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") VALUES (%s,%s,%s,1,%s)', (ids["attempt"], ids["extraction"], ids["selection"], f"kei-extract:{ids['attempt']}"))
            conn.execute('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0)', (ids["project"],))
            coverage = {"plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": evidence.generation, "units": [], "coverage": {"snapshotId": None, "reprocessValueIds": []}}
            conn.execute('INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest) VALUES (gen_random_uuid(),%s,1,\'historical-coverage\',extraction_runtime.content_hash(%s),%s)', (ids["extraction"], Jsonb(coverage), Jsonb(coverage)))
        pool = CoordinationPool(worker_url)
        try:
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                effective(lease)
                result = run_article(lease, evidence, lease.state["selection"], run_dir=run_dir)
                assert result is not None, "run_article stopped at boundary"
                complete = processing_complete(result)
                status = lease.call("acknowledge", complete, None if complete else {"code": "incomplete_processing"})
        finally:
            pool.close()
        snap = conn.execute('SELECT version,values,coverage FROM extraction_runtime.snapshot WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1', (ids["extraction"],)).fetchone()
        assert status == "COMPLETED" and snap and snap[2]["finalizedAttempt"]["complete"] is True
        if args.expect:
            assert any(v["processing"] == "saved" and v["grounding"] == "grounded" and v["modelValue"] == args.expect for v in snap[1])
        print(json.dumps({"extraction": ids["extraction"], "status": status, "snapshotVersion": snap[0], "values": snap[1]}, indent=2))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--run", type=Path, required=True)
    p.add_argument("--endpoint", required=True)
    p.add_argument("--model", required=True)
    p.add_argument("--schema", type=Path, default=Path(__file__).with_name("notice.schema.json"))
    p.add_argument("--context-tokens", type=int, default=32768)
    p.add_argument("--expect")
    main(p.parse_args())
