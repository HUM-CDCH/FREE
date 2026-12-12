"""Native Pi application progress uses the real publisher and its restricted authorization."""
from dataclasses import replace
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.pi_values import compile_record
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.test_durable_entry_reuse_postgres import seed
from tests.test_extract_stages import evidence, passages

pytestmark = pytest.mark.postgres
TREE = {"recordDescription": "Article", "recordScope": "document", "schemaNodes": [
    {"id": "t", "name": "title", "type": "string"},
    {"id": "u", "name": "unproduced", "type": "string"},
    {"id": "d", "name": "documentTitle", "type": "string", "valueSource": "document"},
]}


def admitted(database):
    ids = {name: str(uuid4()) for name in ("extraction", "project", "selection", "attempt", "revision", "source")}
    return seed(database, "fixture", ids=ids, strategy="ARTICLE", schema=TREE,
                method={"pi": {"version": 3, "sdk": "1.7.0", "contextTokens": 8192}},
                options={"strategy": "article"}, content_digest="d1")


def correction(db, ids, value, revision, included, *, value_id="value", decision=None):
    db.execute('''INSERT INTO extraction_runtime.correction
        (id,"projectId","extractionId","valueId",revision,"feedbackVersion","snapshotVersion","selectionId",decision,candidate,included)
        VALUES (gen_random_uuid(),%s,%s,%s,%s,%s,1,%s,%s,%s,%s)''',
        (ids["project"], ids["extraction"], value_id, revision, revision, ids["selection"],
         Jsonb(decision or {"action": "EDITED", "value": value}), Jsonb({"value": value}), included))


def test_current_guidance_scopes_latest_edits_and_rejects_stale_or_foreign_authority(database, coordination_database):
    own, foreign = admitted(database), admitted(database)
    with psycopg.connect(database, autocommit=True) as db:
        correction(db, own, "old", 1, True)
        correction(db, own, "current", 2, True)
        correction(db, foreign, "other project", 1, True)
        pool = CoordinationPool(coordination_database)
        try:
            with Lease(pool, own["extraction"], own["attempt"]) as lease:
                assert [item["candidate"]["value"] for item in lease.call("read_guidance")] == ["current"]
                with pytest.raises(psycopg.errors.SerializationFailure):
                    pool.call("read_guidance", own["extraction"], own["attempt"], lease.epoch + 1)
                with pytest.raises(psycopg.errors.SerializationFailure):
                    pool.call("read_guidance", foreign["extraction"], own["attempt"], lease.epoch)
                correction(db, own, "withdrawn", 3, False)
                assert lease.call("read_guidance") == []
            with psycopg.connect(coordination_database, autocommit=True) as restricted:
                with pytest.raises(psycopg.errors.InsufficientPrivilege):
                    restricted.execute("SELECT * FROM extraction_runtime.correction")
        finally:
            pool.close()


def test_mid_run_atomic_publication_survives_pause_without_finalizing_or_losing_corrections(database, coordination_database):
    ids = admitted(database)
    pool = CoordinationPool(coordination_database)
    try:
        with Lease(pool, ids["extraction"], ids["attempt"]) as lease, psycopg.connect(database, autocommit=True) as db:
            source = replace(evidence(passages(["A title"])), generation=lease.state["source"]["generation"])
            schema = Schema.model_validate(TREE)
            compiled = compile_record({"title": "A", "documentTitle": "B"}, schema, source)
            produced = compiled.record_field_ids | compiled.document_field_ids
            partial_fields = {n.name: compiled.fields[n.name] for n in schema.nodes if n.id in produced}
            progress = {"runtime": "pi-native-session-v3", "attemptId": lease.attempt,
                        "sourceName": source.source_name,
                        "pagesOpened": [1], "totalPages": [1], "state": compiled.raw}
            payload = {
                "strategy": "article",
                "records": [partial_fields],
                "evidence": compiled.links,
                "disagreements": [],
                "completeness": {"processing": False},
                "piProgress": progress,
            }
            publish_final(lease, payload, final=False)
            first = lease.call("read_latest_snapshot")
            assert "finalizedAttempt" not in first["coverage"]
            assert first["coverage"]["completedDocumentFields"] == {}
            assert first["coverage"]["incomplete"] is True
            assert {item["fieldId"]: (item["modelValue"], item["processing"]) for item in first["values"]} == {
                "t": ("A", "saved"),
                "d": ("B", "saved"),
            }
            assert db.execute("SELECT count(*) FROM extraction_runtime.\"reviewJob\"").fetchone()[0] == 0
            title_val = next(item for item in first["values"] if item["fieldId"] == "t")
            correction(db, ids, "Researcher reading", 1, False, value_id=title_val["id"])
            db.execute("UPDATE extraction_runtime.head SET intent='PAUSE' WHERE id=%s", (lease.extraction,))
            publish_final(lease, payload, final=False)
            replayed = lease.call("read_latest_snapshot")
            assert replayed["id"] == first["id"]
            assert replayed["coverage"]["diagnostics"]["piProgress"] == progress
            count = db.execute('SELECT count(*) FROM extraction_runtime.correction WHERE "extractionId"=%s',
                               (lease.extraction,)).fetchone()[0]
            assert count == 1
            assert lease.call("acknowledge", False, None) == "PAUSED"
    finally:
        pool.close()
