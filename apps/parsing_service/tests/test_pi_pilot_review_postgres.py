"""Public application Review and JSON export for the live pilot, using a sealed PDF and a deterministic reading."""
import hashlib
import shutil
from pathlib import Path

import psycopg
import pytest

from tests.helpers.pi_app import admit, app_fixture, grounded_readings, review_export_counts
from kei_exp.kie.extract.pi_values import compile_record
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.value_mark import place_links
from kei_exp.kie.passages import load
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.test_pi_session_postgres import PIN, TREE

pytestmark = pytest.mark.postgres


def _proposal_record(run, field_id, value, link):
    spans = (link.get("location") or {}).get("spans") or link.get("context") or []
    return {
        "path": [field_id],
        "value": value,
        "sourceRef": {
            "generation": run.generation,
            "sourceDigest": run.digest,
            "offsetUnit": "unicode-code-point",
            "spans": spans,
        },
        "evidence": link,
    }


def test_pilot_registers_the_actual_pdf_and_exports_the_grounded_field(database, coordination_database, tmp_path):
    sealed = Path(__file__).parent / "fixtures/durable-replay/article-small"
    run_dir = tmp_path / "run-pilot"
    shutil.copytree(sealed / "parsing", run_dir)
    shutil.copyfile(sealed / "source.pdf", run_dir / "input.pdf")
    run = load(run_dir)
    package_directory = tmp_path / "packages"
    package = app_fixture(database, "package", runDirectory=str(run_dir), generation=run.generation,
                          packageDirectory=str(package_directory))
    archive, = package_directory.rglob("*.zip")
    package_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    pdf_sha = hashlib.sha256((run_dir / "input.pdf").read_bytes()).hexdigest()
    with psycopg.connect(database, autocommit=True) as db:
        ids = admit(db, run_dir, TREE, PIN, package)
        assert admit(db, run_dir, TREE, PIN, package) == ids
        assert db.execute('''SELECT d."contentSha256",r."artifactSha256",r."artifactReference",r."preprocessId",
            a.digest,a.generation FROM public.extraction e JOIN public."sourceDocument" d ON d.id=e."sourceDocumentId"
            JOIN public."sourceRepresentationRevision" r ON r.id=e."sourceRepresentationRevisionId"
            JOIN extraction_runtime."artifactReference" a ON a."extractionId"=e.id WHERE e.id=%s''',
                          (ids["extraction"],)).fetchall() == [
                              (pdf_sha, package_sha, package_sha, f"kei-exp:{run_dir.name}:{run.generation}", package_sha, run.generation)]
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids["extraction"], ids["attempt"])
        idx, passage = next((i, p) for i, p in enumerate(run.passages, 1) if p.text.strip())
        reading = passage.text
        compiled = compile_record({"title": f"@{idx}"}, Schema.model_validate(TREE), run)
        place_links(compiled.links, run.passages, run_dir / "input.pdf")
        publish_final(lease, {
            "strategy": "article",
            "records": [compiled.fields],
            "evidence": compiled.links,
            "disagreements": [],
            "completeness": {"processing": True},
        })
        value, = lease.call("read_latest_snapshot")["values"]
        candidate = _proposal_record(run, "t", reading, compiled.links[0])
        validated = grounded_readings(run, [candidate], [value])
        assert len(validated) == 1
        page = app_fixture(database, "page", owner=ids["account"], extraction=ids["extraction"])
        reviewed, = page["values"]
        assert reviewed["modelValue"] == reading
        assert reviewed["grounding"] == "grounded"
        assert reviewed["evidence"][0]["producer"]["location"] == {"raw": reading, "spans": candidate["sourceRef"]["spans"]}
        assert page["exported"]["records"] == [{"title": reading}]
        assert review_export_counts(database, ids, validated, PIN, reading, "t") == {
            "appReviewExpectedGroundedValues": 1, "appExportExpectedGroundedValues": 1}
        assert review_export_counts(database, ids, validated, PIN, reading, "another-field") == {
            "appReviewExpectedGroundedValues": 0, "appExportExpectedGroundedValues": 0}
    finally:
        pool.close()


def test_coarse_typed_values_survive_review_and_export(database, coordination_database):
    from dataclasses import replace
    from tests.helpers import catalogue
    from tests.test_durable_entry_reuse_postgres import seed
    from tests.test_extract_stages import evidence, passages

    tree = {"recordScope": "document", "recordDescription": "One observation", "schemaNodes": [
        {"id": "flag", "name": "flag", "type": "boolean"}, {"id": "count", "name": "count", "type": "integer"}]}
    models = {"fields": "instruct", "reasoning": "instruct"}
    passage, = passages(["observed: true; count: 7"])
    source = replace(evidence([replace(passage, extent="input")]), generation=catalogue.GENERATION)
    fixture = app_fixture(database, "prepare", tree=tree, pin=PIN, models=models,
                          preprocessId=f"kei-exp:{source.run_id}:{source.generation}")
    ids = seed(database, source.run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest,
               strategy="ARTICLE", method={"pi": PIN, "models": models}, options={"strategy": "article", "models": models})
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids["extraction"], ids["attempt"])
        compiled = compile_record({"flag": "@1|true", "count": "@1|7"}, Schema.model_validate(tree), source)
        publish_final(lease, {
            "strategy": "article",
            "records": [compiled.fields],
            "evidence": compiled.links,
            "disagreements": [],
            "completeness": {"processing": True},
        })
        retained = lease.call("read_latest_snapshot")["values"]
        proposals = [
            _proposal_record(source, "flag", True, compiled.links[0]),
            _proposal_record(source, "count", 7, compiled.links[1]),
        ]
        verified = grounded_readings(source, proposals, retained)
        assert len(verified) == 2
        owner = {**ids, "account": fixture["owner"]}
        page = app_fixture(database, "page", owner=fixture["owner"], extraction=ids["extraction"])
        record, = page["exported"]["records"]
        assert record["flag"] is True and type(record["count"]) is int and record["count"] == 7
        for candidate in verified:
            saved, = [v for v in page["values"] if v["id"] == candidate["valueId"]]
            producer, = (e["producer"] for e in saved["evidence"])
            assert producer["precision"] == "input" and "location" not in producer and producer["context"] == candidate["spans"]
            assert review_export_counts(database, owner, verified, PIN, candidate["reading"], candidate["fieldId"]) == {
                "appReviewExpectedGroundedValues": 1, "appExportExpectedGroundedValues": 1}
    finally:
        pool.close()


def test_full_article_schema_flows_through_postgres_review_and_json_export(database, coordination_database):
    from dataclasses import replace
    from tests.helpers import catalogue
    from tests.test_durable_entry_reuse_postgres import seed
    from tests.test_extract_stages import evidence, passages

    tree = {
        "recordScope": "document",
        "recordDescription": "Complete archaeological report",
        "schemaNodes": [
            {"id": "summary", "name": "summary_text", "type": "verbatim-string"},
            {"id": "kind", "name": "kind", "type": "string", "allowedValues": ["amphora", "bowl"]},
            {"id": "dated", "name": "dated", "type": "date"},
            {"id": "count", "name": "count", "type": "integer"},
            {"id": "weight", "name": "weight", "type": "number"},
            {"id": "intact", "name": "intact", "type": "boolean"},
            {
                "id": "meta",
                "name": "meta",
                "type": "object",
                "children": [
                    {"id": "site", "name": "site", "type": "string"},
                    {"id": "inspector", "name": "inspector", "type": "string"},
                ],
            },
            {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
            {
                "id": "finds",
                "name": "finds",
                "type": "array",
                "children": [
                    {"id": "label", "name": "label", "type": "string"},
                    {"id": "subtags", "name": "subtags", "type": "array", "itemType": "string"},
                ],
            },
            {"id": "delta", "name": "delta", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
            {"id": "synthesis", "name": "synthesis", "type": "string", "evidencePolicy": "derived"},
            {"id": "curator_note", "name": "curator_note", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_label", "name": "doc_label", "type": "string", "valueSource": "document"},
            {"id": "source_file", "name": "source_file", "type": "string", "valueSource": "source-filename"},
        ],
    }
    models = {"fields": "instruct", "reasoning": "instruct"}
    p1, p2 = passages([
        "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
        "Count 12. Opening 30 closing 45. Site Ostia, Inspector A. Tag clay.",
        "Second line continuation. Vessel is completely preserved. Find Jar-1 subtag rim.",
    ])
    source = replace(evidence([p1, p2]), generation=catalogue.GENERATION, source_name="ostia-excavation.pdf")
    fixture = app_fixture(
        database, "prepare", tree=tree, pin=PIN, models=models,
        preprocessId=f"kei-exp:{source.run_id}:{source.generation}",
    )
    ids = seed(
        database, source.run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest,
        strategy="ARTICLE", method={"pi": PIN, "models": models}, options={"strategy": "article", "models": models},
    )
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids["extraction"], ids["attempt"])
        lease.call("resolve_selection", {
            "models": {"fields": {"key": "instruct", "adapter": "instruct", "adapterVersion": 1, "model": "qwen2.5:7b",
                                  "maxTokens": 64, "timeout": 1, "url": "http://127.0.0.1:1/v1/chat/completions"},
                       "reasoning": {'key': 'instruct', 'adapter': 'instruct', 'adapterVersion': 1, 'model': 'qwen2.5:7b',
                                     'maxTokens': 64, 'timeout': 1, 'url': 'http://127.0.0.1:1/v1/chat/completions'}},
            "planner": 1, "options": {"strategy": "article", "models": models}, "protocols": {"calls": 1, "source": "document"},
        })
        schema = Schema.model_validate(tree)
        raw_input = {
            "summary_text": "@1..2|Long description|continuation.",
            "kind": "@1|Amphora",
            "dated": "@1|8 marzo 2024",
            "count": "@1|12",
            "weight": "@1|1,25",
            "intact": {"value": True, "sources": ["@2|completely preserved"]},
            "meta": {"site": "@1|Ostia", "inspector": "@1|Inspector A"},
            "tags": ["@1|clay", "@2|Jar-1"],
            "finds": [{"label": "@2|Jar-1", "subtags": ["@2|rim"]}],
            "delta": {"left": "@1|45", "right": "@1|30"},
            "synthesis": {"value": "Delta is +15 units.", "sources": ["@1|30", "@1|45"]},
            "curator_note": "Unverified field note.",
            "doc_label": "Doc Heading",
        }
        partial = compile_record({"summary_text": raw_input["summary_text"]}, schema, source, source_name=source.source_name)
        produced = partial.record_field_ids | partial.document_field_ids
        partial_fields = {n.name: partial.fields[n.name] for n in schema.nodes if n.id in produced}
        progress = {"runtime": "pi-native-session-v3", "attemptId": lease.attempt,
                    "sourceName": source.source_name,
                    "pagesOpened": [1, 2], "totalPages": [1], "state": partial.raw}
        publish_final(lease, {
            "strategy": "article", "records": [partial_fields], "evidence": partial.links,
            "disagreements": [], "completeness": {"processing": False}, "piProgress": progress,
        }, final=False)
        before_snap = lease.call("read_latest_snapshot")
        assert "finalizedAttempt" not in before_snap["coverage"]
        assert before_snap["coverage"]["completedDocumentFields"] == {}
        assert any(v["fieldId"] == "source_file" and v["modelValue"] == source.source_name for v in before_snap["values"])

        final = compile_record(raw_input, schema, source, source_name=source.source_name)
        assert not final.leaf_errors
        publish_final(lease, {
            "strategy": "article", "records": [final.fields], "evidence": final.links,
            "disagreements": [], "completeness": {"processing": True},
        }, final=True)

        page = app_fixture(database, "page", owner=fixture["owner"], extraction=ids["extraction"])
        assert page["exported"]["document"] == {"doc_label": "Doc Heading", "source_file": "ostia-excavation.pdf"}
        assert page["exported"]["records"] == [{
            "summary_text": "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
                            "Count 12. Opening 30 closing 45. Site Ostia, Inspector A. Tag clay.\n"
                            "Second line continuation.",
            "kind": "amphora",
            "dated": "2024-03-08",
            "count": 12,
            "weight": 1.25,
            "intact": True,
            "meta": {"site": "Ostia", "inspector": "Inspector A"},
            "tags": ["clay", "Jar-1"],
            "finds": [{"label": "Jar-1", "subtags": ["rim"]}],
            "delta": 15,
            "synthesis": "Delta is +15 units.",
            "curator_note": "Unverified field note.",
        }]
        by_field = {value["fieldId"]: value for value in page["values"]}
        for field in ("delta", "synthesis"):
            producer, = (item["producer"] for item in by_field[field]["evidence"])
            assert producer["verbatim"] is False and "location" not in producer
            assert len(producer["context"]) == 2
        assert by_field["curator_note"]["evidence"] == []
        assert by_field["curator_note"]["grounding"] == "ungrounded"

        curator_val = next(v for v in page["values"] if v["fieldId"] == "curator_note")
        app_fixture(
            database, "edit", owner=fixture["owner"], extraction=ids["extraction"],
            valueId=curator_val["id"],
            decision={"expectedRevision": 0, "snapshotVersion": page["snapshotVersion"],
                      "action": "EDITED", "value": "Reviewed curator note.", "evidence": [], "included": True},
        )
        after_edit = app_fixture(database, "page", owner=fixture["owner"], extraction=ids["extraction"])
        assert after_edit["exported"]["records"][0]["curator_note"] == "Reviewed curator note."
    finally:
        pool.close()
