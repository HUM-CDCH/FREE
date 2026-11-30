"""Replay one or more sealed Studio extractions in individually migrated, disposable PostgreSQL databases."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import inspect
import json
import os
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import psycopg
from psycopg import sql

HERE = Path(__file__).resolve().parent
FIXTURES = HERE.parents[1] / "tests/fixtures/durable-replay"
MODEL_ALIASES = {"instruct": "instruction", "nuextract": "fields"}
ADMISSION_TABLES = (
    "public.researcherAccount", "public.projectContext", "public.sourceDocument",
    "public.sourceRepresentationRevision", "public.extractionSchema", "public.schemaRevision",
    "public.extraction", "extraction_runtime.head", "extraction_runtime.selection",
    "extraction_runtime.feedbackHead", "extraction_runtime.attempt", "extraction_runtime.dispatch",
    "extraction_runtime.artifactReference", "extraction_runtime.plan",
)


def load_json(path):
    return json.loads(path.read_bytes())


def save_json(path, value):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def restore(connection, admission):
    """Restore complete admission rows in FK order. The allowlist excludes every publication and call output."""
    if set(admission) != set(ADMISSION_TABLES) or any(len(admission[t] or []) != 1 for t in ADMISSION_TABLES):
        raise ValueError("expected exactly one row per table for a single synthetic Studio admission")
    head, = admission["extraction_runtime.head"]
    plan, = admission["extraction_runtime.plan"]
    if (head["snapshotVersion"], head["generation"], head["leaseEpoch"], head["acknowledgement"],
        head["intent"], plan["stage"]) != (0, 1, 0, "QUEUED", "RUN", "historical-coverage"):
        raise ValueError("admission already contains execution state")
    if (admission["extraction_runtime.attempt"][0]["outcome"] is not None
            or plan["manifest"]["coverage"]["snapshotId"] is not None):
        raise ValueError("expected an untouched first attempt")
    for name in ADMISSION_TABLES:
        table = sql.Identifier(*name.split("."))
        connection.execute(sql.SQL("INSERT INTO {t} SELECT * FROM jsonb_populate_recordset(NULL::{t}, %s::jsonb)")
                           .format(t=table), (json.dumps(admission[name], ensure_ascii=False),))
    return head


def pin_selection(worker, directory, extraction, attempt, mode):
    from kei_exp.kie.extract import models
    from kei_exp.workflows.coordination import Lease
    from .tape import alias_url

    path = directory / "effective.json"
    if mode == "record":
        registry = {key: replace(model, url=alias_url(MODEL_ALIASES[key]))
                    for key, model in models.EXTRACT_MODELS.items() if key in MODEL_ALIASES}
    else:
        # Recreate the capture deployment. The saved effective selection is the comparison output.
        registry = models.registry({
            "KEI_EXTRACT_URL": alias_url("instruction"), "KEI_EXTRACT_MODEL": "nvidia/Qwen3.8-27B-NVFP4",
            "KEI_NUEXTRACT_URL": alias_url("fields"), "KEI_NUEXTRACT_MODEL": "numind/NuExtract3-FP8",
        })
    with Lease(worker.coordinator(), extraction, attempt) as lease:
        if lease.call("resolve_selection", None) is not None:
            raise ValueError("selection was already resolved before capture/replay")
        with (patch.dict(models.EXTRACT_MODELS, registry, clear=True),
              patch.dict(models.DEFAULTS, models.defaults(registry), clear=True)):
            worker.effective(lease)
        resolved = lease.call("resolve_selection", None)
        if mode == "record":
            save_json(path, resolved)
        elif resolved != load_json(path):
            raise ValueError("first-run selection differs from the captured effective configuration")


def drive(connection_url, case_directory, extraction_id, attempt_id, mode, routes=None):
    """Run the worker steps serially on a Studio-admitted extraction. Live routes are used only by Tape."""
    from kei_exp.kie.extract import tokens
    from kei_exp.kie.extract.models import ROLES
    from kei_exp.kie.extract.retained import processing_complete
    from kei_exp.workflows import config, durable_extract as worker
    from .tape import Tape, alias_url

    if mode not in {"record", "replay"}:
        raise ValueError(f"unknown mode {mode!r}")
    directory = Path(case_directory)
    ids = str(extraction_id), str(attempt_id)
    admission = load_json(directory / "admission.json")
    head, = admission["extraction_runtime.head"]
    if ids != (head["id"], head["attemptId"]):
        raise ValueError("requested extraction or attempt differs from the captured admission")
    plan, invoke, publish, acknowledge = map(inspect.unwrap, (
        worker.plan_next, worker.invoke_capture, worker.publish_result, worker.acknowledge))
    trace_path = directory / "steps.json"
    expected = load_json(trace_path) if mode == "replay" else None
    events, invoked = [], set()

    def event(op, **data):
        row = {"op": op, **data}
        if expected is not None and (len(events) >= len(expected) or row != expected[len(events)]):
            raise ValueError(f"{directory.name}: durable step {len(events) + 1} changed ({op})")
        events.append(row)

    if mode == "record":
        for path in (trace_path, directory / "effective.json"):
            if path.exists(follow_symlinks=False):
                raise FileExistsError(path)
        selection, = admission["extraction_runtime.selection"]
        options = worker.Options.model_validate(selection["resolved"]["options"])
        for key in worker.routes(options).values():
            if MODEL_ALIASES.get(key) not in (routes or {}):
                raise ValueError(f"no evaluation route for selected model {key!r}")
        priority_roles = sorted(role for role, url in (routes or {}).items() if url in config.PRIORITY_URLS)
    else:
        priority_roles = expected[0]["priorityRoles"]
    if not set(priority_roles).issubset({"instruction", "fields"}):
        raise ValueError("unknown priority scheduling route")
    event("schedule", chunks=1, priorityRoles=priority_roles)
    priority_urls = frozenset(alias_url(role) for role in priority_roles)
    try:
        with (Tape(directory, mode=mode, routes=routes or {}) as tape,
              patch.object(config, "CATALOG_CHUNKS", 1), patch.object(config, "PRIORITY_URLS", priority_urls),
              patch.object(worker, "show", lambda *_: None)):
            worker.configure(connection_url)
            pin_selection(worker, directory, *ids, mode)
            while True:
                work = plan(*ids)
                pending = work.get("pending", [])
                event("plan", pending=pending)
                if "result" in work:
                    if not processing_complete(work["result"]):
                        raise ValueError(f"{directory.name}: incomplete extraction")
                    publish(*ids, work["result"], work["scopes"])
                    event("publish")
                    status = acknowledge(*ids, True, None)
                    event("acknowledge", status=status)
                    if status != "COMPLETED":
                        raise ValueError(f"{directory.name}: terminal status {status}")
                    break
                if not pending or pending[0] in invoked:
                    raise ValueError(f"{directory.name}: worker made no progress")
                # Production looks up a scheduling role for every pending capture before waiting.
                if any(work["roles"][capture] not in ROLES for capture in pending):
                    raise ValueError(f"{directory.name}: unknown role in pending captures")
                capture = pending[0]
                priority = work["priorities"].get(capture, 0)
                event("invoke", capture=capture, priority=priority)
                if not invoke(*ids, capture, priority).get("ok"):
                    raise ValueError(f"{directory.name}: worker failed to checkpoint capture {capture}")
                invoked.add(capture)
        if expected is None:
            save_json(trace_path, events)
        elif len(events) != len(expected):
            raise ValueError(f"{directory.name}: {len(expected) - len(events)} unconsumed durable steps")
        return tape.measurements
    finally:
        tokens.forget("/".join(ids))
        worker.close_coordination()


def write_pg_bytes(connection, query_name, extraction, destination):
    # Read the same SELECT as the psql reference collector. No PostgreSQL COPY escaping or Python JSON conversion.
    template = (HERE / query_name).read_text()
    query = "\n".join(line for line in template.splitlines() if not line.startswith("--"))
    query = query.replace(":'extraction'", "%(extraction)s")
    with destination.open("xb") as stream:
        for (row,) in connection.execute(query, {"extraction": extraction}):
            stream.write(row.encode("utf-8") + b"\n")


def compare(reference, output, path):
    expected = reference / path
    if not expected.is_file():
        compressed = expected.with_name(expected.name + ".gz")
        if not compressed.is_file():
            raise FileNotFoundError(f"missing fixture reference {expected}")
        expected = output / ("expected-" + path)
        with gzip.open(compressed, "rb") as src, expected.open("xb") as dst:
            shutil.copyfileobj(src, dst)
    subprocess.run(["cmp", str(expected), str(output / path)], check=True)


def prepare_representation(case, inputs, admission, run_root):
    for path, expected in inputs["sha256"].items():
        if hashlib.sha256((case / path).read_bytes()).hexdigest() != expected:
            raise ValueError(f"{case.name}: changed pinned file {path}")
    stored, = admission["public.sourceRepresentationRevision"]
    package = gzip.decompress((case / "representation.zip.gz").read_bytes())
    if hashlib.sha256(package).hexdigest() != stored["artifactSha256"]:
        raise ValueError(f"{case.name}: canonical representation differs from the admitted revision")
    pdf = case / inputs["pdf"]
    source, = admission["public.sourceDocument"]
    if hashlib.sha256(pdf.read_bytes()).hexdigest() != source["contentSha256"]:
        raise ValueError(f"{case.name}: PDF differs from the admitted source")
    head, = admission["extraction_runtime.head"]
    from kei_exp import runs
    run_id = head["sourcePin"]["runId"]
    if not runs.COMPONENT.fullmatch(run_id):
        raise ValueError("invalid pinned run ID")
    directory = run_root / run_id
    shutil.copytree(case / "parsing", directory)
    shutil.copyfile(pdf, directory / "input.pdf")


def replay(case):
    from tests.helpers import postgres
    from kei_exp import runs

    root = HERE.parents[3]
    case = Path(case).resolve()
    reference = case / "reference"
    if not (case / "admission.json").is_file():
        raise FileNotFoundError(f"{case.name}: missing capture from Studio admission")
    admission = load_json(case / "admission.json")
    inputs = load_json(FIXTURES / "inputs.json")["cases"][case.name]
    maintenance = os.environ.get("PARSING_TEST_DATABASE_URL", "")
    if not maintenance:
        raise ValueError("set PARSING_TEST_DATABASE_URL to the guarded disposable PostgreSQL 17 test database")
    with contextmanager(postgres.fresh)(maintenance) as owner, contextmanager(postgres.coordinated)(owner) as worker:
        with psycopg.connect(owner) as connection:
            if connection.info.server_version // 10000 != 17:
                raise ValueError("snapshot byte contract requires PostgreSQL 17")
            head = restore(connection, admission)
        extraction = head["id"]
        with tempfile.TemporaryDirectory(prefix="durable-replay-") as tmp:
            output = Path(tmp)
            prepare_representation(case, inputs, admission, output)
            with patch.object(runs, "RUNS", output):
                drive(worker, case, extraction, head["attemptId"], "replay")
            # The tape checks each decompressed entity at consumption. Also seal
            # the gzip containers so changing even an unused header byte is visible.
            packed = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (case / "transport").glob("*.gz")}
            if packed != inputs["transportGzipSha256"]:
                raise ValueError(f"{case.name}: compressed transport bytes differ from their pins")
            with psycopg.connect(owner) as connection:
                connection.execute("SET LOCAL TIME ZONE 'UTC'")
                write_pg_bytes(connection, "snapshots.sql", extraction, output / "snapshots.jsonl")
                write_pg_bytes(connection, "history.sql", extraction, output / "history.json")
            for filename in ("snapshots.jsonl", "history.json"):
                compare(reference, output, filename)
            cuts = reference / "cuts.json"
            subprocess.run(["pnpm", "--filter", "studio", "exec", "tsx", str(HERE / "export.ts"),
                            "replay", str(cuts), str(output)], cwd=root, check=True,
                           env={**os.environ, "DATABASE_URL": postgres.url(owner), "M0_REPLAY_ROOT": str(root)})
            compare(reference, output, "cuts.json")
            for cut in load_json(cuts)["cuts"]:
                for extension in ("json", "csv", "xlsx"):
                    compare(reference, output, f"v{cut['snapshotVersion']}.{extension}")
    print(f"{case.name}: durable history, snapshots and all versioned exports match")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=Path, nargs="*", help="default: every case named in inputs.json")
    for case in parser.parse_args().cases or [FIXTURES / name for name in load_json(FIXTURES / "inputs.json")["cases"]]:
        replay(case)
