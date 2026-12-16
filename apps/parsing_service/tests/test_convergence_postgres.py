"""Real PostgreSQL 17 integration tests for the convergence durable invariants (Round 8/9 Section 6).

Exercises the actual `extraction_runtime` PostgreSQL SQL functions (`publish_plan`, `capture_unit`,
`finalize_input`, `begin_call`, `commit_output`, `publish_snapshot`, `stage_review_tokens`,
`historical_coverage`, `read_latest_snapshot`, `acknowledge`) via `CoordinationPool` + `Lease`
on disposable `free_test_parsing_*` databases:
1. Four-generation split adoption (`A -> B,C -> reread B -> select C`) across real shallow JSONB merges.
2. Legacy overlapping coverage replay via `resolve_selection` + real filtered discovery without `23505`.
3. Metadata scalar & composite conflict restoration (including failed sibling batch, interrupted prefix, and
   intermediate mixed provisional protection) through real `publish_snapshot` + `publish_final` + `acknowledge`.
4. Simultaneous document + shifted Catalog record review-token staging backed by real production checkpoints.
5. Persisted baseline overlapping 8-window + multi-row native output recovery and v13 reprocessing on PostgreSQL 17.
6. Comprehensive negative SQL contract checks (cross-extraction checkpoint rejection, mismatched inputDigest,
   unauthorized selection, in-flight finalization, bad proof fields, post-publication stage ordering & eligible
   final acknowledgement, nontrivial merged snapshot `content_hash`, duplicate UUID recovery after head advance,
   and preserved `head.attemptId` after `acknowledge`).
"""
from __future__ import annotations

from contextlib import closing, contextmanager
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from kei_exp.kie.extract import discovery
from kei_exp.kie.extract.durable import CapturePlanner, digest
from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.helpers import catalogue
from tests.helpers import postgres as postgres_helper

pytestmark = pytest.mark.postgres

_PROVIDER_FIELDS = {
    "key": "instruct", "url": "http://fields.invalid/v1/chat/completions", "model": "fake/fields",
    "adapter": "instruct", "timeout": 60.0, "maxTokens": 8192, "adapterVersion": 1,
}
_PROVIDER_REASONING = {
    "key": "instruct", "url": "http://reasoning.invalid/v1/chat/completions", "model": "fake/reasoning",
    "adapter": "instruct", "timeout": 60.0, "maxTokens": 8192, "adapterVersion": 1,
}


@contextmanager
def migrated(postgres):
    fresh = postgres_helper.fresh(postgres)
    owner = next(fresh)
    coordinated = postgres_helper.coordinated(owner)
    try:
        yield owner, next(coordinated)
    finally:
        for each in (coordinated, fresh):
            next(each, None)


def _effective_config(options: dict) -> dict:
    return {
        "models": {"fields": _PROVIDER_FIELDS, "reasoning": _PROVIDER_REASONING},
        "options": options,
        "planner": 1,
        "protocols": {"calls": 1, "source": "records" if options.get("strategy") == "catalog" else "document"},
    }


def _seed_extraction(owner, *, strategy: str, schema: dict, options: dict, source_rev: str | None = None):
    ids = {
        "extraction": str(uuid4()),
        "project": str(uuid4()),
        "selection": str(uuid4()),
        "attempt": str(uuid4()),
        "revision": str(uuid4()),
        "source": source_rev or str(uuid4()),
    }
    pin = {"runId": f"run-{ids['extraction'][:8]}", "generation": catalogue.GENERATION, "sourceRevisionId": ids["source"]}
    eff_cfg = _effective_config(options)
    with psycopg.connect(owner, autocommit=True) as conn:
        conn.execute(
            '''INSERT INTO extraction_runtime.head
               (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"attemptId",fence,
                acknowledgement,"controlVersion","pendingResume","leaseEpoch",generation,"snapshotVersion",deleted)
               VALUES (%s,%s,%s,%s,%s,%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)''',
            (ids["extraction"], ids["project"], ids["source"], Jsonb(pin), strategy, ids["selection"], ids["attempt"]),
        )
        conn.execute(
            '''INSERT INTO extraction_runtime.selection
               (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
               VALUES (%s,%s,1,%s,%s,%s,'{}',%s,%s)''',
            (ids["selection"], ids["extraction"], ids["revision"], "a" * 64, Jsonb(schema),
             Jsonb({"options": options}), "a" * 64),
        )
        conn.execute(
            '''INSERT INTO extraction_runtime.effective (id,digest,configuration)
               VALUES (%s,extraction_runtime.content_hash(%s),%s)''',
            (ids["selection"], Jsonb(eff_cfg), Jsonb(eff_cfg)),
        )
        conn.execute(
            '''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
               VALUES (%s,%s,%s,1,%s)''',
            (ids["attempt"], ids["extraction"], ids["selection"], f"kei-extract:{ids['attempt']}"),
        )
        conn.execute(
            'INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0) ON CONFLICT DO NOTHING',
            (ids["project"],),
        )
        manifest = {
            "plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": catalogue.GENERATION,
            "units": [], "coverage": {"snapshotId": None, "reprocessValueIds": []},
        }
        conn.execute(
            '''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
               VALUES (gen_random_uuid(),%s,1,'historical-coverage',extraction_runtime.content_hash(%s),%s)''',
            (ids["extraction"], Jsonb(manifest), Jsonb(manifest)),
        )
    return ids


def _adopt_generation(owner, ids: dict, *, generation: int, schema: dict, options: dict,
                      snapshot_id: str, reprocess_value_ids: list[str]):
    new_sel = str(uuid4())
    new_att = str(uuid4())
    eff_cfg = _effective_config(options)
    with psycopg.connect(owner, autocommit=True) as conn:
        conn.execute(
            '''INSERT INTO extraction_runtime.selection
               (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
               VALUES (%s,%s,%s,%s,%s,%s,'{}',%s,%s)''',
            (new_sel, ids["extraction"], generation, ids["revision"], "a" * 64, Jsonb(schema),
             Jsonb({"options": options}), digest([new_sel, generation])),
        )
        conn.execute(
            '''INSERT INTO extraction_runtime.effective (id,digest,configuration)
               VALUES (%s,extraction_runtime.content_hash(%s),%s)''',
            (new_sel, Jsonb(eff_cfg), Jsonb(eff_cfg)),
        )
        conn.execute(
            '''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
               VALUES (%s,%s,%s,%s,%s)''',
            (new_att, ids["extraction"], new_sel, generation, f"kei-extract:{new_att}"),
        )
        conn.execute(
            '''UPDATE extraction_runtime.head
               SET "selectionId"=%s,"attemptId"=%s,fence=%s,generation=%s,intent='RUN',acknowledgement='QUEUED'
               WHERE id=%s''',
            (new_sel, new_att, generation, generation, ids["extraction"]),
        )
        manifest = {
            "plannerVersion": 1, "selectionId": new_sel, "sourceGeneration": catalogue.GENERATION,
            "units": [], "coverage": {"snapshotId": snapshot_id, "reprocessValueIds": reprocess_value_ids},
        }
        conn.execute(
            '''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
               VALUES (gen_random_uuid(),%s,%s,'historical-coverage',extraction_runtime.content_hash(%s),%s)''',
            (ids["extraction"], generation, Jsonb(manifest), Jsonb(manifest)),
        )
    ids["selection"] = new_sel
    ids["attempt"] = new_att
    return ids


def _attach_effective(lease, options: dict) -> None:
    """Attach the pinned effective configuration on `lease.state` via `resolve_selection`."""
    cfg = lease.call("resolve_selection", _effective_config(options))
    assert isinstance(cfg, dict) and isinstance(cfg.get("configuration"), dict)
    lease.state["effective"] = cfg["configuration"]


def _create_real_checkpoint(lease, *, unit_key: str = "u-real-1", leave_in_flight: bool = False) -> tuple[str, str]:
    """Create an authentic capture -> finalized input -> begin_call -> commit_output through real SQL routines."""
    plan_manifest = {
        "plannerVersion": 1, "selectionId": lease.state["selection"]["id"],
        "sourceGeneration": lease.state["source"]["generation"],
        "units": [{"key": unit_key}], "coverage": {},
    }
    plan = lease.call("publish_plan", str(uuid4()), f"stage:{unit_key}", plan_manifest)
    cap = lease.call("capture_unit", str(uuid4()), unit_key, {
        "stage": "entry", "scope": "scope-1", "ordinal": 0, "planDigest": plan["digest"], "role": "fields",
    })
    request_body = {
        "provider": _PROVIDER_FIELDS, "composer": 1, "tokenizer": {"kind": "fake"},
        "budget": {"counted": 10, "context": 8192, "reserve": 128},
        "examples": [], "omissions": [],
        "body": {
            "stage": "entry", "record": 0, "system": "sys", "user": "usr",
            "schema": {"type": "object"}, "max_tokens": 128, "max_whitespace": None,
            "httpRequest": {
                "model": _PROVIDER_FIELDS["model"], "temperature": 0, "max_tokens": 128,
                "messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "usr"}],
            },
        },
    }
    inp = lease.call("finalize_input", cap["id"], request_body)
    assert lease.call("begin_call", cap["id"]) is True
    if not leave_in_flight:
        lease.call("commit_output", cap["id"], inp["digest"], {"parsed": {"site": "Hill"}, "calls": []})
    return cap["id"], inp["digest"]


def _text_evidence(text: str) -> Evidence:
    return Evidence(
        run_id="run-pg-conv",
        generation=catalogue.GENERATION,
        digest="d" * 64,
        source_name="test.pdf",
        passages=(Passage(id="p1_s0", page=1, index=0, text=text, label="Text",
                          bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),),
        page_count=1,
    )


def test_pg_r8_01_four_generation_split_adoption_through_real_postgres(postgres):
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    opts_v13 = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}}
    src = _text_evidence("Hill Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 9}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]

    with migrated(postgres) as (owner, worker_url):
        ids = _seed_extraction(owner, strategy="CATALOG", schema=site_schema, options=opts_v13)
        with closing(CoordinationPool(worker_url)) as pool:
            # Gen 1: publish A completed.
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v13)
                snap1 = publish_values(lease, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
                val_a_id = snap1["values"][0]["id"]
            # Gen 2: adopt selecting A, split into B and C, verify LIVE ancestor membership BEFORE finalize, then finalize.
            _adopt_generation(owner, ids, generation=2, schema=site_schema, options=opts_v13,
                              snapshot_id=snap1["id"], reprocess_value_ids=[val_a_id])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v13)
                publish_values(lease, {"site": "Hill"}, scope_b, record=1, primary=scope_b, complete=True)
                publish_values(lease, {"site": "Lake"}, scope_c, record=2, primary=scope_c, complete=True)
                live_snap2 = lease.call("read_latest_snapshot")
                # R9-06: even BEFORE publish_final, ancestor A retains BOTH B and C!
                assert {digest(s) for s in live_snap2["coverage"]["completedScopes"][digest(scope_a)]["scopes"]} == {
                    digest(scope_a), digest(scope_b), digest(scope_c),
                }
                lease.state["recordScopes"] = {0: scope_b, 1: scope_c}
                publish_final(lease, {"strategy": "catalog", "records": [{"site": "Hill"}, {"site": "Lake"}], "calls": [], "issues": []})
                snap2 = lease.call("read_latest_snapshot")
            by_val = {v["modelValue"]: v["id"] for v in snap2["values"]}
            cs2 = snap2["coverage"]["completedScopes"]
            assert {digest(s) for s in cs2[digest(scope_a)]["scopes"]} == {digest(scope_a), digest(scope_b), digest(scope_c)}
            assert {digest(s) for s in cs2[digest(scope_b)]["scopes"]} == {digest(scope_b), digest(scope_a)}
            assert {digest(s) for s in cs2[digest(scope_c)]["scopes"]} == {digest(scope_c), digest(scope_a)}
            # Gen 3: adopt selecting B alone, reread and finalize B.
            _adopt_generation(owner, ids, generation=3, schema=site_schema, options=opts_v13,
                              snapshot_id=snap2["id"], reprocess_value_ids=[by_val["Hill"]])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v13)
                filt3 = CapturePlanner(lease).filter_evidence(src)
                assert filt3.passages and "Hill" in filt3.passages[0].text and "Lake" not in filt3.passages[0].text
                publish_values(lease, {"site": "Hill"}, scope_b, record=1, primary=scope_b, complete=True)
                lease.state["recordScopes"] = {0: scope_b}
                publish_final(lease, {"strategy": "catalog", "records": [{"site": "Hill"}], "calls": [], "issues": []})
                snap3 = lease.call("read_latest_snapshot")
            # Gen 4: adopt selecting C alone -> MUST expose ONLY "Lake" (disjoint sibling B stays masked)!
            _adopt_generation(owner, ids, generation=4, schema=site_schema, options=opts_v13,
                              snapshot_id=snap3["id"], reprocess_value_ids=[by_val["Lake"]])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v13)
                filt4 = CapturePlanner(lease).filter_evidence(src)
                assert filt4.passages and "Lake" in filt4.passages[0].text and "Hill" not in filt4.passages[0].text


def test_pg_r8_02_legacy_overlapping_coverage_plan_replay_through_real_postgres(postgres):
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    opts_v12 = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 12}}
    src = _text_evidence("0. Keep\n1. Hill")
    whole_scope = [{"segment": "p1_s0", "start": 0, "end": 15}]
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]

    with migrated(postgres) as (owner, worker_url):
        ids = _seed_extraction(owner, strategy="CATALOG", schema=site_schema, options=opts_v12)
        sr = ids["source"]
        r_whole, r_keep = record_identity(sr, whole_scope), record_identity(sr, keep_scope)
        v_whole = digest([r_whole, "s"])
        legacy_snap_id = str(uuid4())
        legacy_values = [
            {"id": v_whole, "recordId": r_whole, "fieldId": "s", "path": ["records", 0, "site"],
             "selectionId": ids["selection"], "schemaRevisionId": ids["revision"], "node": site_schema["schemaNodes"][0],
             "modelValue": "OldWhole", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
            {"id": digest([r_keep, "s"]), "recordId": r_keep, "fieldId": "s", "path": ["records", 1, "site"],
             "selectionId": ids["selection"], "schemaRevisionId": ids["revision"], "node": site_schema["schemaNodes"][0],
             "modelValue": "Keep", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
        ]
        legacy_cov = {
            "completedScopes": {
                digest(whole_scope): {"scope": whole_scope, "primary": whole_scope},
                digest(keep_scope): {"scope": keep_scope, "primary": keep_scope},
            },
            "completedDocumentFields": {},
        }
        with psycopg.connect(owner, autocommit=True) as conn:
            conn.execute(
                '''INSERT INTO extraction_runtime.snapshot (id,"extractionId",version,"selectionId",digest,values,coverage)
                   VALUES (%s,%s,1,%s,extraction_runtime.content_hash(jsonb_build_object('values',%s::jsonb,'coverage',%s::jsonb)),%s,%s)''',
                (legacy_snap_id, ids["extraction"], ids["selection"], Jsonb(legacy_values), Jsonb(legacy_cov),
                 Jsonb(legacy_values), Jsonb(legacy_cov)),
            )
            conn.execute('UPDATE extraction_runtime.head SET "snapshotVersion"=1 WHERE id=%s', (ids["extraction"],))
        _adopt_generation(owner, ids, generation=2, schema=site_schema, options=opts_v12,
                          snapshot_id=legacy_snap_id, reprocess_value_ids=[v_whole])
        base_manifest = {
            "plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": catalogue.GENERATION,
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": legacy_snap_id},
        }
        with psycopg.connect(owner, autocommit=True) as conn:
            conn.execute(
                '''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
                   VALUES (gen_random_uuid(),%s,2,'unified-records',extraction_runtime.content_hash(%s),%s)''',
                (ids["extraction"], Jsonb(base_manifest), Jsonb(base_manifest)),
            )
        with closing(CoordinationPool(worker_url)) as pool:
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v12)
                planner = CapturePlanner(lease)
                filt = planner.filter_evidence(src)
                assert filt.passages[0].text == "       \n1. Hill"
                # Derive discovered entry scopes from actual filtered discovery (not hardcoded)!
                def _ask_hill(_rec, _sys, user, _schema, _calls, _issues):
                    label = next(line.split()[0].strip("[]") for line in user.splitlines() if "1. Hill" in line)
                    return {"places": [[label, "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
                found = discovery.discover(filt, "One site.", lambda *_: True, _ask_hill, overlap=0, splits=0)
                discovered_scopes = [entry["ranges"] for entry in found["entries"]]
                assert discovered_scopes == [hill_scope]
                planner.plan_records("unified-records", discovered_scopes)


def test_pg_r8_04_r9_04_and_r8_10_metadata_conflict_and_mixed_provisional_through_real_postgres(postgres):
    doc_schema = {
        "recordDescription": "Metadata",
        "schemaNodes": [
            {"id": "dt", "name": "title", "type": "string", "valueSource": "document"},
            {"id": "da", "name": "abstract", "type": "string", "valueSource": "document"},
            {"id": "dm", "name": "meta", "type": "object", "valueSource": "document", "children": [
                {"id": "mc", "name": "caption", "type": "string"},
                {"id": "ms", "name": "subtitle", "type": "string"},
            ]},
        ],
    }
    opts = {"strategy": "article", "article": {"context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2}}

    with migrated(postgres) as (owner, worker_url):
        ids = _seed_extraction(owner, strategy="ARTICLE", schema=doc_schema, options=opts)
        with closing(CoordinationPool(worker_url)) as pool:
            # Gen 1: provisional scalar title & composite meta.
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts)
                snap1 = publish_values(
                    lease, {"title": "Annual Report", "meta": {"caption": "Annual Caption", "subtitle": None}},
                    "document-fields", complete=False, field_ids={"dt", "dm"},
                )
            # Gen 2: interim provisional displaces both; then completed conflicts restore scalar & nested caption
            # while preserving updated non-conflicted sibling `subtitle`!
            _adopt_generation(owner, ids, generation=2, schema=doc_schema, options=opts,
                              snapshot_id=snap1["id"], reprocess_value_ids=[])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts)
                publish_values(
                    lease, {"title": "First", "meta": {"caption": "FirstCap", "subtitle": "Vol 2"}},
                    "document-fields", complete=False, field_ids={"dt", "dm"},
                )
                # R11-03: Interrupted 3-window prefix (`complete=False`) with known conflict immediately restores
                # historical caption on the paused snapshot before any finalization or subsequent adoption!
                paused_conflict_snap = publish_values(
                    lease, {"title": None, "meta": {"caption": None, "subtitle": "Vol 2"}},
                    "document-fields", complete=False, field_ids={"dt", "dm"},
                    document_conflicts=[
                        {"path": ["title"], "values": ["First", "Second"]},
                        {"path": ["meta", "caption"], "values": ["FirstCap", "SecondCap"]},
                    ],
                )
                by_fid_paused = {v["fieldId"]: v for v in paused_conflict_snap["values"]}
                assert by_fid_paused["dt"]["modelValue"] == "Annual Report" and by_fid_paused["dt"]["grounding"] == "provisional"
                assert by_fid_paused["dm"]["modelValue"] == {"caption": "Annual Caption", "subtitle": "Vol 2"}
                assert by_fid_paused["dm"]["grounding"] == "provisional"
                assert paused_conflict_snap["coverage"]["completedDocumentFields"].get(by_fid_paused["dm"]["id"]) is False
                publish_values(
                    lease, {"title": None, "meta": {"caption": None, "subtitle": "Vol 2"}},
                    "document-fields", complete=True, field_ids={"dt", "dm"},
                    document_conflicts=[
                        {"path": ["title"], "values": ["First", "Second"]},
                        {"path": ["meta", "caption"], "values": ["FirstCap", "SecondCap"]},
                    ],
                )
                head_after_conflict = lease.call("read_latest_snapshot")
                by_fid = {v["fieldId"]: v for v in head_after_conflict["values"]}
                assert by_fid["dt"]["modelValue"] == "Annual Report" and by_fid["dt"]["grounding"] == "provisional"
                assert by_fid["dm"]["modelValue"] == {"caption": "Annual Caption", "subtitle": "Vol 2"}
                assert by_fid["dm"]["grounding"] == "provisional"
                assert not head_after_conflict["coverage"]["completedDocumentFields"].get(by_fid["dt"]["id"])
                assert not head_after_conflict["coverage"]["completedDocumentFields"].get(by_fid["dm"]["id"])
                # R8-10: completing `title` then sending mixed provisional `{title: None, abstract: "A"}` keeps `title`.
                publish_values(lease, {"title": "Final Report"}, "document-fields", complete=True, field_ids={"dt"})
                publish_values(lease, {"title": None, "abstract": "A"}, "document-fields", complete=False, field_ids={"dt", "da"})
                head_after_mixed = lease.call("read_latest_snapshot")
                by_fid_m = {v["fieldId"]: v for v in head_after_mixed["values"]}
                assert by_fid_m["dt"]["modelValue"] == "Final Report" and by_fid_m["dt"]["grounding"] == "ungrounded"
                assert head_after_mixed["coverage"]["completedDocumentFields"][by_fid_m["dt"]["id"]] is True
                assert by_fid_m["da"]["modelValue"] == "A" and by_fid_m["da"]["grounding"] == "provisional"
                # R10-02 + R11-07: publish_final with a failed sibling document batch (`da` failed, `dm` completed with conflict)
                # preserves restored caption="Annual Caption" & updated subtitle="Vol 2", clears `dm` completion marker to False,
                # and acknowledges as incomplete (`FAILED`) matching `processing_complete(res) == False`.
                mixed_res = {
                    "strategy": "article",
                    "records": [{"title": "Final Report", "abstract": None, "meta": {"caption": None, "subtitle": "Vol 2"}}],
                    "conflicts": {"document": [{"path": ["meta", "caption"], "values": ["FirstCap", "SecondCap"]}], "records": []},
                    "completedDocumentFieldIds": ["dt", "dm"],
                    "calls": [{"stage": "document", "ok": True}, {"stage": "document", "ok": False}],
                    "issues": [{"code": "call_failed", "detail": "oversized sibling"}],
                }
                publish_final(lease, mixed_res)
                head_after_final = lease.call("read_latest_snapshot")
                by_fid_f = {v["fieldId"]: v for v in head_after_final["values"]}
                assert by_fid_f["dm"]["modelValue"] == {"caption": "Annual Caption", "subtitle": "Vol 2"}
                assert by_fid_f["dm"]["grounding"] == "provisional"
                assert head_after_final["coverage"]["completedDocumentFields"].get(by_fid_f["dm"]["id"]) is False
                assert by_fid_f["dt"]["modelValue"] == "Final Report"
                assert head_after_final["coverage"]["completedDocumentFields"][by_fid_f["dt"]["id"]] is True
                assert lease.call("acknowledge", False, {"code": "incomplete_processing"}) == "FAILED"


def test_pg_r7_08_token_staging_with_real_checkpoint_provenance_through_real_postgres(postgres):
    mixed_schema = {
        "recordDescription": "Catalog with document field",
        "schemaNodes": [
            {"id": "s", "name": "site", "type": "string"},
            {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
        ],
    }
    opts = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}}
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    new_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]

    with migrated(postgres) as (owner, worker_url):
        ids = _seed_extraction(owner, strategy="CATALOG", schema=mixed_schema, options=opts)
        sr = ids["source"]
        with closing(CoordinationPool(worker_url)) as pool:
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts)
                snap1 = publish_values(lease, {"site": "Keep"}, keep_scope, record=0, primary=keep_scope, complete=True)
            _adopt_generation(owner, ids, generation=2, schema=mixed_schema, options=opts,
                              snapshot_id=snap1["id"], reprocess_value_ids=[])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts)
                cap_id, input_digest = _create_real_checkpoint(lease, unit_key="u-tok-real")
                lease.state["recordScopes"] = {0: new_scope}
                signals = [
                    {"path": ("records", 0, "site"), "modelValue": "Hill", "score": -0.1,
                     "sources": [{"captureId": cap_id, "inputDigest": input_digest}]},
                    {"path": ("records", 0, "title"), "modelValue": "Report", "score": -0.2,
                     "sources": [{"captureId": cap_id, "inputDigest": input_digest}]},
                ]
                publish_final(lease, {
                    "strategy": "catalog", "records": [{"site": "Hill", "title": "Report"}],
                    "calls": [], "issues": [], "reviewTokenSignals": signals,
                })
        with psycopg.connect(owner, autocommit=True) as conn:
            staged = conn.execute(
                'SELECT signals FROM extraction_runtime."reviewTokenStage" WHERE "attemptId"=%s',
                (ids["attempt"],),
            ).fetchone()[0]
        by_path = {tuple(row["path"]): row["valueId"] for row in staged}
        assert by_path == {
            ("records", 1, "site"): digest([record_identity(sr, new_scope), "s"]),
            ("records", 0, "title"): digest([record_identity(sr, "document-fields"), "t"]),
        }


def test_pg_r9_13_negative_sql_contracts_through_real_postgres(postgres):
    """Comprehensive negative SQL contract verification against real PostgreSQL 17."""
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    opts = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}}

    with migrated(postgres) as (owner, worker_url):
        ids_a = _seed_extraction(owner, strategy="CATALOG", schema=site_schema, options=opts)
        ids_b = _seed_extraction(owner, strategy="CATALOG", schema=site_schema, options=opts)
        with closing(CoordinationPool(worker_url)) as pool:
            # Create a genuine checkpoint on extraction B (for cross-extraction rejection test).
            with Lease(pool, ids_b["extraction"], ids_b["attempt"]) as lease_b:
                _attach_effective(lease_b, opts)
                cap_b, dig_b = _create_real_checkpoint(lease_b, unit_key="u-other-ext")

            with Lease(pool, ids_a["extraction"], ids_a["attempt"]) as lease_a:
                _attach_effective(lease_a, opts)
                cap_a, dig_a = _create_real_checkpoint(lease_a, unit_key="u-own-ext")
                # 1) Unauthorized selection publication -> 22023.
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease_a.call("publish_snapshot", str(uuid4()), str(uuid4()), [], {})
                # 2) Malformed retained value -> 22023.
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease_a.call("publish_snapshot", str(uuid4()), ids_a["selection"], [{"id": "x"}], {})
                # 3) Bad finalizedAttempt proofs (wrong attemptId, wrong generation, extra property) -> 22023.
                valid_proof = {"attemptId": ids_a["attempt"], "selectionId": ids_a["selection"], "generation": 1, "complete": True}
                for bad_proof in (
                    {},
                    {**valid_proof, "attemptId": str(uuid4())},
                    {**valid_proof, "generation": 99},
                    {**valid_proof, "extra": True},
                ):
                    with pytest.raises(psycopg.errors.InvalidParameterValue):
                        lease_a.call("publish_snapshot", str(uuid4()), ids_a["selection"], [], {"finalizedAttempt": bad_proof})
                # 4) Cross-extraction checkpoint & mismatched inputDigest in stage_review_tokens -> 22023.
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease_a.call("stage_review_tokens", str(uuid4()), [{
                        "path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
                        "sources": [{"captureId": cap_b, "inputDigest": dig_b}],
                    }])
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease_a.call("stage_review_tokens", str(uuid4()), [{
                        "path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
                        "sources": [{"captureId": cap_a, "inputDigest": "0" * 64}],
                    }])
                # 5) Duplicate UUID recovery AFTER a later snapshot advances head + conflicting UUID -> 23505
                #    + exact merged snapshot content_hash digest verification over NON-EMPTY merged retained values!
                scope_1 = [{"segment": "p1_s0", "start": 0, "end": 4}]
                scope_2 = [{"segment": "p1_s0", "start": 5, "end": 9}]
                rid_1 = record_identity(ids_a["source"], scope_1)
                rid_2 = record_identity(ids_a["source"], scope_2)
                row_1 = {
                    "id": digest([rid_1, "s"]), "recordId": rid_1, "fieldId": "s", "path": ["records", 0, "site"],
                    "selectionId": ids_a["selection"], "schemaRevisionId": ids_a["revision"],
                    "node": site_schema["schemaNodes"][0], "modelValue": "First", "evidence": [],
                    "grounding": "ungrounded", "processing": "saved", "lineage": [],
                }
                row_2 = {
                    "id": digest([rid_2, "s"]), "recordId": rid_2, "fieldId": "s", "path": ["records", 1, "site"],
                    "selectionId": ids_a["selection"], "schemaRevisionId": ids_a["revision"],
                    "node": site_schema["schemaNodes"][0], "modelValue": "Second", "evidence": [],
                    "grounding": "ungrounded", "processing": "saved", "lineage": [],
                }
                snap1_id = str(uuid4())
                snap1 = lease_a.call("publish_snapshot", snap1_id, ids_a["selection"], [row_1], {"completedScopes": {}})
                snap2_id = str(uuid4())
                snap2 = lease_a.call(
                    "publish_snapshot", snap2_id, ids_a["selection"], [row_2],
                    {"completedScopes": {"k": {"scope": scope_2, "primary": scope_2}}},
                )
                assert snap1["version"] == 1 and snap2["version"] == 2
                assert len(snap2["values"]) == 2
                # Replay snap1_id AFTER head advanced to v2: returns snap1 (version 1) without rewinding head!
                replayed = lease_a.call("publish_snapshot", snap1_id, ids_a["selection"], [row_1], {"completedScopes": {}})
                assert replayed["version"] == 1
                assert lease_a.call("read_latest_snapshot")["version"] == 2
                with pytest.raises(psycopg.errors.UniqueViolation):
                    lease_a.call("publish_snapshot", snap1_id, ids_a["selection"], [row_1], {"completedScopes": {"diff": True}})
                with psycopg.connect(owner, autocommit=True) as conn:
                    stored_digest, recomputed, stored_count = conn.execute(
                        '''SELECT digest, extraction_runtime.content_hash(jsonb_build_object('values',values,'coverage',coverage)),
                                  jsonb_array_length(values)
                           FROM extraction_runtime.snapshot WHERE id=%s''',
                        (snap2_id,),
                    ).fetchone()
                    assert stored_count == 2 and stored_digest == recomputed
                # 6) Finalization while a capture is still in-flight -> 22023.
                in_flight_id, in_flight_dig = _create_real_checkpoint(lease_a, unit_key="u-inflight", leave_in_flight=True)
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease_a.call("publish_snapshot", str(uuid4()), ids_a["selection"], [], {"finalizedAttempt": valid_proof})
                lease_a.call("commit_output", in_flight_id, in_flight_dig, {"parsed": {}, "calls": []})
                # 7) Post-publication token stage rules:
                #    (a) First stage against an eligible already-published final snapshot acknowledges (True) without inserting!
                final_no_stage_id = str(uuid4())
                lease_a.call("publish_snapshot", final_no_stage_id, ids_a["selection"], [], {"finalizedAttempt": valid_proof})
                good_rows = [{
                    "path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
                    "sources": [{"captureId": cap_a, "inputDigest": dig_a}],
                }]
                assert lease_a.call("stage_review_tokens", final_no_stage_id, good_rows) is True
                with psycopg.connect(owner, autocommit=True) as conn:
                    assert conn.execute(
                        'SELECT count(*) FROM extraction_runtime."reviewTokenStage" WHERE "snapshotId"=%s',
                        (final_no_stage_id,),
                    ).fetchone()[0] == 0
                #    (b) Modifying previously staged rows after snapshot publication raises 55000!
                staged_final_id = str(uuid4())
                assert lease_a.call("stage_review_tokens", staged_final_id, good_rows) is True
                lease_a.call("publish_snapshot", staged_final_id, ids_a["selection"], [], {"finalizedAttempt": valid_proof})
                # Identical replay still succeeds; modified rows fail with 55000 (ObjectNotInPrerequisiteState)!
                assert lease_a.call("stage_review_tokens", staged_final_id, good_rows) is True
                changed_rows = [{**good_rows[0], "modelValue": "Changed"}]
                with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
                    lease_a.call("stage_review_tokens", staged_final_id, changed_rows)
                # 8) Real SQL acknowledge() settles attempt and preserves acknowledged `head.attemptId`.
                assert lease_a.call("acknowledge", True, None) == "COMPLETED"
                with psycopg.connect(owner, autocommit=True) as conn:
                    head_att, ack = conn.execute(
                        'SELECT "attemptId"::text, acknowledgement FROM extraction_runtime.head WHERE id=%s',
                        (ids_a["extraction"],),
                    ).fetchone()
                    assert head_att == ids_a["attempt"] and ack == "COMPLETED"


def test_pg_r11_04_r11_05_persisted_baseline_native_overlapping_and_multirow_through_real_postgres(postgres):
    """R11-04 & R11-05 through real PostgreSQL 17: persisted pre-upgrade overlapping 8-window native results
    preserve all 8 unique records, reconcile the pre-upgrade discovery placeholder without collision, write
    complete canonical coverage, and support independent v13 reprocessing of any emitted window or sibling row."""
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    opts_v12 = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 12}}
    opts_v13 = {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}}
    eight_lines = "\n".join(f"L{i} tok{i} alpha beta" for i in range(8))
    src8 = _text_evidence(eight_lines)
    units = []
    pos = 0
    for line in eight_lines.splitlines():
        units.append({"segment": "p1_s0", "start": pos, "end": pos + len(line)})
        pos += len(line) + 1
    baseline_windows = [
        {"entry": 0, "ranges": [units[0], units[1]], "record_start": 0, "record_count": 1, "output": {"record": [{"site": "tok0"}]}},
        {"entry": 0, "ranges": [units[0], units[1]], "record_start": 1, "record_count": 1, "output": {"record": [{"site": "tok1"}]}},
        *[
            {"entry": 0, "ranges": [units[i - 1], units[i]], "record_start": i, "record_count": 1,
             "output": {"record": [{"site": f"tok{i}"}]}}
            for i in range(2, 8)
        ],
    ]
    persisted_eight = {
        "strategy": "catalog",
        "records": [{"site": f"tok{i}"} for i in range(8)],
        "discovery": {"entries": [{"id": 0, "ranges": units}]},
        "native_fields": {"backend": "gliformer", "windows": baseline_windows},
        "calls": [], "issues": [], "completeness": {"processing": True},
    }

    with migrated(postgres) as (owner, worker_url):
        ids = _seed_extraction(owner, strategy="CATALOG", schema=site_schema, options=opts_v12)
        sr = ids["source"]
        with closing(CoordinationPool(worker_url)) as pool:
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                _attach_effective(lease, opts_v12)
                # Pre-upgrade discovery placeholder keyed to all 8 lines.
                publish_values(lease, {}, units, record=0, primary=units)
                lease.state["recordScopes"] = {0: units}
                publish_final(lease, persisted_eight)
                publish_final(lease, persisted_eight)  # idempotent retry through real PG17!
                snap1 = lease.call("read_latest_snapshot")
                assert lease.call("acknowledge", True, None) == "COMPLETED"
            saved = [v for v in snap1["values"] if v["processing"] == "saved"]
            assert len(saved) == 8
            by_tok = {v["modelValue"]: v for v in saved}
            for i in range(8):
                assert by_tok[f"tok{i}"]["recordId"] == record_identity(sr, [units[i]])
            # Adopt into v13 selecting tok2 alone -> real PG17 historical_coverage + filter_evidence exposes ONLY tok2!
            _adopt_generation(owner, ids, generation=2, schema=site_schema, options=opts_v13,
                              snapshot_id=snap1["id"], reprocess_value_ids=[by_tok["tok2"]["id"]])
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease2:
                _attach_effective(lease2, opts_v13)
                filt = CapturePlanner(lease2).filter_evidence(src8)
                assert filt.passages and "tok2" in filt.passages[0].text
                assert "tok0" not in filt.passages[0].text and "tok3" not in filt.passages[0].text
