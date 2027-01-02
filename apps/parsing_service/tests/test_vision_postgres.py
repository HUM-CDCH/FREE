"""Real PostgreSQL 17 behavioral tests for vision composer=2 captures, valid_image_ref ACLs,
truncated checkpoint commits, and retained publish_final -> publish_snapshot validation.
"""

from __future__ import annotations

import io
import json
from dataclasses import asdict, replace
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

from kei_exp.kie.extract import calls, llm, retained, run
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
from kei_exp.kie.extract.models import Router
from kei_exp.kie.passages import Evidence
from kei_exp.kie.vision import ImageRef, VisionOptions, index_pdf
from kei_exp.workflows.coordination import CoordinationPool, Lease
from kei_exp.workflows.durable_extract import chat_for

pytestmark = pytest.mark.postgres


def _make_pdf(pages: list[str]) -> bytes:
    writer = PdfWriter()
    for line in pages:
        page = writer.add_blank_page(width=400, height=200)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        font_ref = writer._add_object(font)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )
        content = StreamObject()
        content._data = b"BT /F1 12 Tf 40 150 Td (%s) Tj ET\n" % line.encode("latin-1")
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _seed_extraction(owner: psycopg.Connection, *, strategy: str, schema_tree: dict, provider: dict):
    extraction, project, selection, attempt, revision, source_revision = [str(uuid4()) for _ in range(6)]
    owner.execute(
        """INSERT INTO extraction_runtime.head
          (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"attemptId",fence,
           acknowledgement,"controlVersion","pendingResume","leaseEpoch",generation,"snapshotVersion",deleted)
          VALUES (%s,%s,%s,%s,%s,%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)""",
        (
            extraction,
            project,
            source_revision,
            Jsonb({"runId": "fixture", "generation": "g1", "sourceRevisionId": source_revision}),
            strategy,
            selection,
            attempt,
        ),
    )
    owner.execute(
        """INSERT INTO extraction_runtime.selection
          (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
          VALUES (%s,%s,1,%s,%s,%s,'{}','{}',%s)""",
        (selection, extraction, revision, "a" * 64, Jsonb(schema_tree), "a" * 64),
    )
    owner.execute(
        """INSERT INTO extraction_runtime.attempt
          (id,"extractionId","selectionId",fence,"workflowId") VALUES (%s,%s,%s,1,%s)""",
        (attempt, extraction, selection, "test:" + attempt),
    )
    owner.execute('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0)', [project])
    return extraction, selection, attempt, revision, source_revision


class _FakeCounter:
    def __init__(self, *, source: str, model: str, input_counting: str = "exact", context: int = 32768) -> None:
        self._source = source
        self._model = model
        self._input_counting = input_counting
        self.context_tokens = context

    def request_tokens(self, *_args) -> int:
        return 1200

    def identity(self) -> dict:
        return {"source": self._source, "model": self._model, "input_counting": self._input_counting}


def test_valid_image_ref_and_public_revoke(database, coordination_database) -> None:
    valid_ref = {
        "page": 1,
        "dpi": 150,
        "format": "jpeg",
        "crop_norm": None,
        "width_px": 800,
        "height_px": 600,
        "sha256": "a" * 64,
    }
    with psycopg.connect(database, autocommit=True) as owner:
        assert owner.execute("SELECT extraction_runtime.valid_image_ref(%s)", [Jsonb(valid_ref)]).fetchone()[0]
        assert owner.execute("SELECT extraction_runtime.valid_image_ref(%s)", [Jsonb({**valid_ref, "page": 10000})]).fetchone()[0]
        assert owner.execute(
            "SELECT extraction_runtime.valid_image_ref(%s)",
            [Jsonb({**valid_ref, "crop_norm": [0.1, 0.2, 0.5, 0.4]})],
        ).fetchone()[0]
        invalid_cases = [
            {**valid_ref, "page": 0},
            {**valid_ref, "dpi": 10},
            {**valid_ref, "format": "webp"},
            {**valid_ref, "crop_norm": [0.6, 0.0, 0.5, 0.5]},
            {**valid_ref, "width_px": 0},
            {**valid_ref, "height_px": 20000},
            {**valid_ref, "sha256": "BAD"},
            {**valid_ref, "extra": 1},
        ]
        for bad in invalid_cases:
            assert not owner.execute("SELECT extraction_runtime.valid_image_ref(%s)", [Jsonb(bad)]).fetchone()[0], bad
        assert not owner.execute(
            "SELECT has_function_privilege('public', 'extraction_runtime.valid_image_ref(jsonb)', 'EXECUTE')"
        ).fetchone()[0]


@pytest.mark.parametrize("adapter", ["instruct", "openai-compatible", "codex-cli", "claude-code"])
def test_composer2_capture_policy_and_truncated_checkpoint(database, coordination_database, adapter: str) -> None:
    provider = {
        "key": "fields",
        "adapterVersion": 1,
        "adapter": adapter,
        "model": "test-vision",
        "url": "https://gateway.test/v1/chat/completions",
        "timeout": 10,
        "maxTokens": 4096,
    }
    if adapter == "openai-compatible":
        provider["contextTokens"] = 32768
    if adapter in ("codex-cli", "claude-code"):
        provider.update(key="instruct", url="codex://local" if adapter == "codex-cli" else "claude://local")
    schema_tree = {
        "recordDescription": "Doc",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_name", "name": "name", "type": "string"}],
    }
    with psycopg.connect(database, autocommit=True) as owner:
        extraction, selection, attempt, _rev, _src = _seed_extraction(
            owner, strategy="ARTICLE", schema_tree=schema_tree, provider=provider
        )
    doc = index_pdf(_make_pdf(["Hello World"]), ocr_words=False)
    _, w, h, sha = doc.render_page(1, dpi=72, image_format="JPEG")
    ref = ImageRef(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=w, height_px=h, sha256=sha)
    reply_schema = {"type": "object", "properties": {}, "additionalProperties": False}
    pool = CoordinationPool(coordination_database)
    try:
        with Lease(pool, extraction, attempt) as lease:
            configuration = {
                "models": {"fields": provider, "reasoning": provider},
                "options": {"strategy": "article", "reader": "vision-v1"},
                "planner": 1,
                "protocols": {"calls": 1, "source": "document"},
            }
            lease.call("resolve_selection", configuration)
            lease.state["effective"] = configuration
            chat = chat_for(provider)
            lease.call(
                "publish_plan",
                str(uuid4()),
                "historical-coverage",
                {"plannerVersion": 1, "selectionId": selection, "sourceGeneration": "g1", "units": [], "coverage": {}},
            )
            counters = {}
            if adapter == "instruct":
                counter = _FakeCounter(source="fake-vllm", model="test-vision", input_counting="exact")
                counters = {"fields": counter, "reasoning": counter}
            planner = CapturePlanner(lease, counters=counters)

            # The index, unlike a model call key, stays pinned across restarts of this generation.
            planner.pin_vision_index(doc.index_digest)
            restored = CapturePlanner(lease, counters=counters)
            restored.pin_vision_index(doc.index_digest)
            with pytest.raises(psycopg.errors.UniqueViolation, match="plan publication conflict"):
                restored.pin_vision_index("f" * 64)
            assert not restored.pending

            # Valid extract call + idempotent replay.
            with pytest.raises(NeedsCall):
                planner.complete_vision(
                    chat, stage="extract", window_id="w1", pages=(1,), image_refs=(ref,),
                    system="Sys", user="Usr", schema=reply_schema, max_tokens=256,
                )
            (capture_ext,) = planner.pending
            saved = lease.call("read_call", capture_ext)["input"]
            req = saved["request"]
            assert req["composer"] == 2
            assert lease.call("finalize_input", capture_ext, req)["digest"] == saved["digest"]

            # The same reply policies must survive all four transports without joining the provider payload.
            for stage, window, policy in (
                ("continue", "p1-1:1", {"missing": [["name"]], "prior": ["a" * 64], "lineLimits": {"1": 1}}),
                ("verification", "p1-1:1", {"missing": [], "prior": ["b" * 64], "lineLimits": {"1": 0}}),
                ("extract", "p1-1:0:selected", {"synthesis": True}),
                ("verification", "p1-1:0:selected", {"synthesis": True}),
            ):
                planner.pending.clear()
                with pytest.raises(NeedsCall):
                    planner.complete_vision(
                        chat, stage=stage, window_id=window, pages=(1,), image_refs=(ref,),
                        system="Sys", user="Usr", schema=reply_schema, max_tokens=256, reply_policy=policy,
                    )
                (call,) = planner.pending
                captured = lease.call("read_call", call)["input"]
                body = captured["request"]["body"]
                assert body["replyPolicy"] == policy
                assert "replyPolicy" not in body["httpRequest"]
                assert lease.call("finalize_input", call, captured["request"])["digest"] == captured["digest"]
                if "prior" in policy:
                    missing_limits = {k: v for k, v in policy.items() if k != "lineLimits"}
                    invalid = [{**body, "replyPolicy": missing_limits}]
                    if stage == "continue":
                        invalid.extend([{**body, "replyPolicy": {}}, {k: v for k, v in body.items() if k != "replyPolicy"}])
                    for bad in invalid:
                        with pytest.raises(psycopg.errors.InvalidParameterValue, match="invalid vision line limits"):
                            lease.call("finalize_input", call, {**captured["request"], "body": bad})
                    for limits in (None, [], {}, {"1": -1}, {"1": True}, {"1": "1"}, {"1": 1.5},
                                   {"1": 10000}, {"2": 1}, {"1": 1, "2": 0}):
                        bad = {**body, "replyPolicy": {**policy, "lineLimits": limits}}
                        with pytest.raises(psycopg.errors.InvalidParameterValue):
                            lease.call("finalize_input", call, {**captured["request"], "body": bad})

            # Verification is an independent image reading on the reasoning role.
            planner.pending.clear()
            with pytest.raises(NeedsCall):
                planner.complete_vision(
                    chat, stage="verification", window_id="v1", pages=(1,), image_refs=(ref,),
                    system="Verify", user="Usr", schema=reply_schema, max_tokens=256,
                )
            (verification,) = planner.pending
            assert lease.call("read_call", verification)["input"]["request"]["body"]["stage"] == "verification"

            # A reference to the data URL syntax itself must remain valid source prose.
            planner.pending.clear()
            with pytest.raises(NeedsCall):
                planner.complete_vision(
                    chat, stage="extract", window_id="w-prose", pages=(1,), image_refs=(ref,),
                    system="Sys", user="Document explains data:image/png;base64, syntax.",
                    schema=reply_schema, max_tokens=256,
                )

            # Negative cases refused by finalize_input SQL guard.
            bad_bodies = [
                {**req, "body": {**req["body"], "replyPolicy": {"unexpected": True}}},
                {**req, "body": {**req["body"], "replyPolicy": []}},
                {**req, "body": {**req["body"], "imageRefs": []}},
                {**req, "body": {**req["body"], "imageRefs": [asdict(ref)] * 5}},
                {**req, "budget": {**req["budget"], "counted": 6000},
                 "body": {**req["body"], "imageRefs": [asdict(ref)] * 2}},
                {**req, "body": {**req["body"], "stage": "triage"}},
                {**req, "budget": {**req["budget"], "counted": 1400}},
                {
                    **req,
                    "body": {
                        **req["body"],
                        "httpRequest": {
                            **req["body"]["httpRequest"],
                            "messages": [
                                {"role": "system", "content": "Sys"},
                                {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,abc"}}]},
                            ],
                        },
                    },
                },
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "seed": 42}}},
                {**req, "body": {**req["body"], "imageRefs": [{**req["body"]["imageRefs"][0], "sha256": "BAD"}]}},
                {**req, "body": {**req["body"], "user": "leaked data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg", "httpRequest": {**req["body"]["httpRequest"], "messages": [{"role": "system", "content": "Sys"}, {"role": "user", "content": "leaked data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg"}]}}},
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "response_format": {"type": "bogus"}}}},
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "response_format": {}}}},
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "response_format": {"type": None}}}},
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "response_format": {"type": "json_schema"}}}},
                {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "response_format": {"type": "json_object", "json_schema": {}}}}},
                {**req, "provider": {**req["provider"], "adapter": "nuextract"}},
            ]
            if adapter == "openai-compatible":
                bad_bodies.append(
                    {**req, "body": {**req["body"], "httpRequest": {**req["body"]["httpRequest"], "chat_template_kwargs": {}}}}
                )
                bad_bodies.append({**req, "budget": {**req["budget"], "counted": 100}})
            for bad in bad_bodies:
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    lease.call("finalize_input", capture_ext, bad)

            # commit_output with truncated composer=2 reply stores checkpoint without pausing head.
            assert lease.call("begin_call", capture_ext) is True
            trunc_call = calls.Call(
                "extract", None, 200, 256, 0.5, "length", True, calls.TRUNCATED_REPLY,
                req["budget"]["counted"], req["budget"]["context"], req["budget"]["reserve"],
            )
            trunc_output = {"rawText": '{"data": {"name": "partial', "parsed": None, "calls": [asdict(trunc_call)]}
            committed = lease.call("commit_output", capture_ext, saved["digest"], trunc_output)
            assert committed["outputDigest"]

        # A fresh DBOS planning step recovers the checkpoint without asking the provider again.
        with Lease(pool, extraction, attempt) as recovered:
            recovered.state["effective"] = configuration
            replay = CapturePlanner(recovered, counters=counters)
            replay.pin_vision_index(doc.index_digest)
            previous = replay.complete_vision(
                chat, stage="extract", window_id="w1", pages=(1,), image_refs=(ref,),
                system="Sys", user="Usr", schema=reply_schema, max_tokens=256,
            )
            assert previous == trunc_output and not replay.pending

            # Same PDF, page index and logical window, different encoder. Neither
            # preflight nor replay may admit a differently keyed second charge.
            altered = index_pdf(doc.pdf_bytes, ocr_words=False)
            altered.jpeg_quality = 89
            assert altered.index_digest == doc.index_digest
            _, _, _, other_sha = altered.render_page(1, dpi=72, image_format="JPEG")
            assert other_sha != sha
            args = dict(stage="extract", window_id="w1", system="Sys", user="Usr", schema=reply_schema,
                        max_tokens=256, image_refs=(replace(ref, sha256=other_sha),))
            with pytest.raises(ValueError, match="PDF window changed"):
                replay.vision_fits_budget(chat, **args)
            with pytest.raises(ValueError, match="PDF window changed"):
                replay.complete_vision(chat, pages=(1,), **args)
            assert not replay.pending
            assert replay.vision_fits_budget(chat, **{**args, "image_refs": (ref,)})
        with psycopg.connect(database, autocommit=True) as owner:
            intent = owner.execute("SELECT intent FROM extraction_runtime.head WHERE id = %s", [extraction]).fetchone()[0]
            cp = owner.execute("SELECT count(*) FROM extraction_runtime.checkpoint WHERE id = %s", [capture_ext]).fetchone()[0]
            assert intent == "RUN"
            assert cp == 1
    finally:
        pool.close()


def test_publish_final_vision_article_and_catalog_real_postgres(database, coordination_database, tmp_path: Path) -> None:
    # 1. Article: grounded box + ungrounded abstention + cross-window Value Disagreement.
    (tmp_path / "input.pdf").write_bytes(_make_pdf(["Total: 100 Amber", "Total: 200 Amber"]))
    art_tree = {
        "recordDescription": "Article doc",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "f_total", "name": "total", "type": "number"},
            {"id": "f_ghost", "name": "ghost", "type": "string"},
            {"id": "f_all", "name": "all", "type": "array", "itemType": "string"},
            {"id": "f_once", "name": "once", "type": "array", "itemType": "string", "uniqueItems": True},
        ],
    }
    provider = {
        "key": "fields", "adapterVersion": 1, "adapter": "instruct", "model": "test-vision",
        "url": "https://gateway.test/v1/chat/completions", "timeout": 10, "maxTokens": 4096,
    }
    with psycopg.connect(database, autocommit=True) as owner:
        ext_a, _sel_a, att_a, _rev_a, _src_a = _seed_extraction(owner, strategy="ARTICLE", schema_tree=art_tree, provider=provider)
        ext_c, _sel_c, att_c, _rev_c, _src_c = _seed_extraction(
            owner,
            strategy="CATALOG",
            schema_tree={
                "recordDescription": "Catalog doc",
                "recordScope": "records",
                "schemaNodes": [
                    {"id": "f_sku", "name": "sku", "type": "string", "recordIdentity": True},
                    {"id": "f_color", "name": "color", "type": "string"},
                    {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
                    {"id": "f_file", "name": "filename", "type": "string", "valueSource": "source-filename"},
                ],
            },
            provider=provider,
        )

    art_replies = (
        llm.Reply(text=json.dumps({
            "data": {"total": total, "ghost": "Invented", "all": ["Amber"], "once": ["Amber"]},
            "refs": [[name, page, 1, 1] for name in ("total", "ghost", "all", "once")],
        }), input_tokens=30, output_tokens=20, finish="stop", seconds=0.1)
        for page, total in enumerate((100, 200), 1)
    )

    class _ArtChat:
        model = "test-vision"

        def complete(self, *, system, user, schema, max_tokens=None, images=None):
            return next(art_replies)

    art_req = run.ExtractRequest.model_validate({"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}})
    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="art.pdf", page_count=2, passages=())
    with patch("kei_exp.kie.vision.VisionOptions", return_value=VisionOptions(max_pages_per_window=1)):
        art_res = run.dispatch(tmp_path, ev, art_req, Router(_ArtChat(), _ArtChat()))

    pool = CoordinationPool(coordination_database)
    try:
        with Lease(pool, ext_a, att_a) as lease:
            lease.call("resolve_selection", {"models": {"fields": provider, "reasoning": provider}, "options": {"strategy": "article", "reader": "vision-v1"}, "planner": 1, "protocols": {"calls": 1, "source": "document"}})
            lease.call("publish_plan", str(uuid4()), "historical-coverage", {"plannerVersion": 1, "selectionId": lease.state["selection"]["id"], "sourceGeneration": "g1", "units": [], "coverage": {}})
            lease.state["recordScopes"] = art_res["record_scopes"]
            retained.publish_final(lease, art_res)
            snap = lease.call("read_latest_snapshot")
            by_fid = {v["fieldId"]: v for v in snap["values"]}
            assert by_fid["f_total"]["modelValue"] is None
            assert by_fid["f_total"]["processing"] == "saved"
            assert by_fid["f_total"]["grounding"] == "ungrounded"
            assert len(by_fid["f_total"]["disagreement"]) == 1
            assert by_fid["f_ghost"]["grounding"] == "ungrounded"
            # Both printings survive publication, even when they share one item.
            for name, indices in (("all", [0, 1]), ("once", [0, 0])):
                value = by_fid["f_" + name]
                assert value["modelValue"] == ["Amber"] * len(set(indices))
                assert [(e["producer"]["page"], e["producer"]["path"]) for e in value["evidence"]] == [
                    (page, ["records", 0, name, i]) for page, i in enumerate(indices, 1)
                ]
            # Forged disagreement attached to non-null value must be rejected by valid_disagreement().
            bad_val = {
                **by_fid["f_ghost"],
                "id": "forged-1",
                "disagreement": [{"path": [], "alternatives": [{"value": "a", "segments": ["p1"]}, {"value": "b", "segments": ["p2"]}]}],
            }
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                lease.call("publish_snapshot", str(uuid4()), lease.state["selection"]["id"], [bad_val], {"sourceGeneration": "g1"})

        # 2. Catalog: record-scoped disagreement + document-field disagreement + source-filename.
        cat_dir = tmp_path / "cat"
        cat_dir.mkdir()
        (cat_dir / "input.pdf").write_bytes(_make_pdf(["Batch: B-1 SKU: A1", "Batch: B-2 SKU: A1"]))
        cat_tree = {
            "recordDescription": "Catalog doc",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string", "recordIdentity": True},
                {"id": "f_color", "name": "color", "type": "string"},
                {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
                {"id": "f_file", "name": "filename", "type": "string", "valueSource": "source-filename"},
            ],
        }
        cat_replies = iter(
            [
                llm.Reply(text=json.dumps({"data": {"records": [{"sku": "A1", "color": "Red"}, {"sku": "B2", "color": "Green"}], "document": {"batch": "B-1"}}, "refs": [["records[0].sku", 1, 1, 1], ["document.batch", 1, 1, 1]]}), input_tokens=30, output_tokens=20, finish="stop", seconds=0.1),
                llm.Reply(text=json.dumps({"data": {"records": [{"sku": "A1", "color": "Blue"}], "document": {"batch": "B-2"}}, "refs": [["records[0].sku", 2, 1, 1], ["document.batch", 2, 1, 1]]}), input_tokens=30, output_tokens=20, finish="stop", seconds=0.1),
            ]
        )

        class _CatChat:
            model = "test-vision"

            def complete(self, *, system, user, schema, max_tokens=None, images=None):
                return next(cat_replies)

        cat_req = run.ExtractRequest.model_validate({"schema": cat_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}})
        cat_ev = Evidence(run_id="r2", generation="g1", digest="e" * 64, source_name="cat.pdf", page_count=2, passages=())
        with patch("kei_exp.kie.vision.VisionOptions", return_value=VisionOptions(max_pages_per_window=1)):
            cat_res = run.dispatch(cat_dir, cat_ev, cat_req, Router(_CatChat(), _CatChat()))

        with Lease(pool, ext_c, att_c) as lease:
            lease.call("resolve_selection", {"models": {"fields": provider, "reasoning": provider}, "options": {"strategy": "catalog", "reader": "vision-v1"}, "planner": 1, "protocols": {"calls": 1, "source": "document"}})
            lease.call("publish_plan", str(uuid4()), "historical-coverage", {"plannerVersion": 1, "selectionId": lease.state["selection"]["id"], "sourceGeneration": "g1", "units": [], "coverage": {}})
            lease.state["recordScopes"] = cat_res["record_scopes"]
            retained.publish_final(lease, cat_res)
            snap = lease.call("read_latest_snapshot")
            colors = {v["modelValue"]: v for v in snap["values"] if v["fieldId"] == "f_color"}
            assert None in colors and "disagreement" in colors[None]
            assert "Green" in colors and "disagreement" not in colors["Green"]
            batch_val = next(v for v in snap["values"] if v["fieldId"] == "f_batch")
            assert batch_val["modelValue"] is None and len(batch_val["disagreement"]) == 1
            assert snap["coverage"]["completedDocumentFields"][batch_val["id"]] is False
            file_val = next(v for v in snap["values"] if v["fieldId"] == "f_file")
            assert file_val["modelValue"] == "cat.pdf"
    finally:
        pool.close()


def test_historical_ordinal_remap_and_nested_doc_conflict_real_postgres(database, coordination_database) -> None:
    cat_tree = {
        "recordDescription": "Catalog doc",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string", "recordIdentity": True},
            {"id": "f_color", "name": "color", "type": "string"},
            {
                "id": "f_meta",
                "name": "meta",
                "type": "object",
                "valueSource": "document",
                "children": [{"id": "f_invoice", "name": "invoice", "type": "integer"}],
            },
        ],
    }
    provider = {
        "key": "fields", "adapterVersion": 1, "adapter": "instruct", "model": "test-vision",
        "url": "https://gateway.test/v1/chat/completions", "timeout": 10, "maxTokens": 4096,
    }
    with psycopg.connect(database, autocommit=True) as owner:
        ext, sel, att, rev, src = _seed_extraction(owner, strategy="CATALOG", schema_tree=cat_tree, provider=provider)
    pool = CoordinationPool(coordination_database)
    try:
        with Lease(pool, ext, att) as lease:
            lease.call(
                "resolve_selection",
                {"models": {"fields": provider, "reasoning": provider}, "options": {"strategy": "catalog", "reader": "vision-v1"}, "planner": 1, "protocols": {"calls": 1, "source": "document"}},
            )
            # Publish historical snapshot occupying ordinal 0 and meta.invoice = 99.
            old_scope = {"page": 9, "line": 1, "row": 0}
            old_rid = retained.record_identity(src, old_scope)
            doc_rid = retained.record_identity(src, "document-fields")
            old_vals = [
                {
                    "id": retained.digest([old_rid, "f_sku"]), "recordId": old_rid, "fieldId": "f_sku",
                    "path": ["records", 0, "sku"], "selectionId": sel, "schemaRevisionId": rev,
                    "node": cat_tree["schemaNodes"][0], "modelValue": "OLD", "evidence": [],
                    "grounding": "ungrounded", "processing": "saved", "lineage": [],
                },
                {
                    "id": retained.digest([doc_rid, "f_meta"]), "recordId": doc_rid, "fieldId": "f_meta",
                    "path": ["records", 0, "meta"], "selectionId": sel, "schemaRevisionId": rev,
                    "node": cat_tree["schemaNodes"][2], "modelValue": {"invoice": 99}, "evidence": [],
                    "grounding": "ungrounded", "processing": "saved", "lineage": [],
                },
            ]
            lease.call(
                "publish_plan", str(uuid4()), "historical-coverage",
                {"plannerVersion": 1, "selectionId": sel, "sourceGeneration": "g1", "units": [], "coverage": {}},
            )
            lease.call(
                "publish_snapshot", str(uuid4()), sel, old_vals,
                {"sourceGeneration": "g1", "completedDocumentFields": {}},
            )
            real_old = lease.call("read_latest_snapshot")
            old_snap = {**real_old, "values": old_vals, "coverage": {"completedDocumentFields": {}}}
            # Remap a new record with disagreement onto ordinal 1 and resolve nested document conflict to 99.
            new_scope = {"page": 1, "line": 1, "row": 0}
            lease.state["recordScopes"] = {0: new_scope}
            fresh_conflict = [{"path": ["f_meta", "f_invoice"], "alternatives": [{"value": 123, "segments": ["p1"]}, {"value": 456, "segments": ["p2"]}]}]
            cat_result = {
                "strategy": "catalog",
                "records": [{"sku": "NEW", "color": None}],
                "record_scopes": {0: new_scope},
                "document_values": {"meta": {"invoice": None}},
                "evidence": [],
                "disagreements": [{"record": 0, "path": ["f_color"], "alternatives": [{"value": "Red", "segments": ["p1"]}, {"value": "Blue", "segments": ["p2"]}]}],
                "document_disagreements": fresh_conflict,
                "incomplete_pages": [2],
                "completeness": {"processing": False},
                "calls": [],
            }
            with patch.object(lease, "call", wraps=lease.call) as wrapped:
                orig_call = wrapped._mock_wraps

                def _call(routine, *args):
                    if routine == "historical_coverage":
                        return {"snapshot": old_snap}
                    return orig_call(routine, *args)

                wrapped.side_effect = _call
                retained.publish_final(lease, cat_result)
            snap = lease.call("read_latest_snapshot")
            color_row = next(v for v in snap["values"] if v["fieldId"] == "f_color")
            assert color_row["path"] == ["records", 1, "color"]
            assert color_row["processing"] == "saved"
            assert len(color_row["disagreement"]) == 1
            meta_row = next(v for v in snap["values"] if v["fieldId"] == "f_meta")
            assert meta_row["modelValue"] == {"invoice": 99}
            assert "disagreement" not in meta_row
            assert snap["coverage"]["completedDocumentFields"][meta_row["id"]] is False
    finally:
        pool.close()


@pytest.mark.parametrize("scenario", [
    "continue", "cycle", "empty", "hole", "smaller", "larger", "echo", "length", "limit", "limit-later", "reground",
])
def test_worker_retries_only_the_failed_capture(database, coordination_database, tmp_path, scenario):
    """Plan, hydrate, commit, drain and replay real captures. Only the provider is simulated."""
    import inspect

    from kei_exp.kie.extract.durable import Boundary
    from kei_exp.workflows import durable_extract as worker

    pages = {"hole": 5, "smaller": 2, "larger": 2, "limit-later": 5}.get(scenario, 1)
    limited = scenario in ("limit", "limit-later")
    printed = "AAA BBB CCC DDD" if limited else "AAA BBB"
    if scenario == "reground":
        from tests.test_vision_engine import _make_multipage_pdf

        pdf = _make_multipage_pdf([["Zircon              1850", "Agate               1850", "Opal                 1855"]])
        fields = [{"id": "title", "name": "title", "type": "string"}, {"id": "year", "name": "year", "type": "integer"}]
    else:
        pdf = _make_pdf([printed] * 4 + ["EEE"] if scenario == "limit-later" else [printed] * pages)
        fields = [{"id": "code", "name": "code", "type": "string", "recordIdentity": True}]
    (tmp_path / "input.pdf").write_bytes(pdf)
    tree = {"recordDescription": "Parts", "recordScope": "records", "schemaNodes": fields}
    provider = {"key": "fields", "adapterVersion": 1, "adapter": "instruct", "model": "vision",
                "url": "https://gateway.test/v1/chat/completions", "timeout": 10, "maxTokens": 4096}
    config = {"models": {"fields": provider, "reasoning": provider},
              "options": {"strategy": "catalog", "reader": "vision-v1"}, "planner": 1,
              "protocols": {"calls": 1, "source": "document"}}
    ev = Evidence("fixture", "g1", "d" * 64, "cat.pdf", pages, ())
    request = run.ExtractRequest.model_validate({"schema": tree, "options": config["options"]})
    chat = chat_for(provider)
    with psycopg.connect(database, autocommit=True) as db:
        ext, sel, attempt, _, source = _seed_extraction(db, strategy="CATALOG", schema_tree=tree, provider=provider)
    pool = CoordinationPool(coordination_database)
    counter = _FakeCounter(source="fake", model="vision", context=8100 if scenario == "larger" else 14000)

    def plan():
        with Lease(pool, ext, attempt) as lease:
            lease.state["effective"] = config
            planner = CapturePlanner(lease, {"fields": counter})
            try:
                result = run.dispatch(tmp_path, ev, request, Router(chat, chat, planner), chunks=4)
            except (Boundary, NeedsCall):
                return list(planner.pending), lease.call("read_latest_snapshot")
            assert result["completeness"]["processing"] == (not limited)
            if scenario == "limit-later":
                assert result["incomplete_pages"] == [1, 2, 3, 4]
                assert result["completeness"]["read_pages"] == [1, 2, 3, 4, 5]
            assert not planner.pending
            lease.state["recordScopes"] = result["record_scopes"]
            retained.publish_final(lease, result)
            return [], lease.call("read_latest_snapshot")

    def invoke(capture, text, finish="stop"):
        with patch.object(worker, "coordinator", return_value=pool), patch.object(
            worker.runs, "directory_of", return_value=tmp_path
        ), patch.object(worker.CapturedChat, "complete", return_value=llm.Reply(
            text=text, input_tokens=100, output_tokens=20, finish=finish, seconds=0.1,
        )):
            return inspect.unwrap(worker.invoke_capture)(ext, attempt, capture)["ok"]

    row = '{"data":{"records":[{"code":"AAA"}]}}'
    try:
        with Lease(pool, ext, attempt) as lease:
            lease.call("resolve_selection", config)
            lease.call("publish_plan", str(uuid4()), "historical-coverage", {
                "plannerVersion": 1, "selectionId": sel, "sourceGeneration": "g1", "units": [], "coverage": {},
            })
        initial, _ = plan()
        assert len(initial) == (2 if scenario in ("larger", "hole", "limit-later") else 1)
        if scenario == "reground":
            # The second title disambiguates the first year's printing after a prefix was saved.
            assert invoke(initial[0], '{"data":{"records":[{"title":"Agate","year":1850}]},'
                                      '"refs":[["records[0]",1,1]],"more":true}')
            (continuation,), prefix = plan()
            old = {v["fieldId"]: v for v in prefix["values"]}
            assert invoke(continuation, '{"data":{"records":[{"title":"Opal","year":1855}]},'
                                        '"refs":[["records[0]",1,3]]}')
            pending, final = plan()
            assert not pending and len(final["values"]) == 4
            assert len({v["recordId"] for v in final["values"]}) == 2
            current = {v["fieldId"]: v for v in final["values"] if v["path"][1] == 0}
            assert {k: v["id"] for k, v in current.items()} == {k: v["id"] for k, v in old.items()}
            assert current["year"]["recordId"] == old["year"]["recordId"]

            def top(value):
                return value["evidence"][0]["producer"]["boxes_pt"][0][1]

            assert top(old["year"]) < top(current["year"]) == top(current["title"])
            return
        if limited:
            call = initial[0]
            if scenario == "limit-later":
                # Page five has already been paid for. Its ordinal will settle at the limit.
                assert invoke(initial[1], row.replace("AAA", "EEE"))
            codes = printed.split()
            for index, code in enumerate(codes):
                assert invoke(call, row.replace("AAA", code)[:-1] + ',"more":true}')
                pending, snapshot = plan()
                values = sorted(snapshot["values"], key=lambda v: v["path"][1])
                later = ["EEE"] if scenario == "limit-later" and index + 1 == len(codes) else []
                assert [v["modelValue"] for v in values] == codes[:index + 1] + later
                if index + 1 < len(codes):
                    assert snapshot["coverage"]["processingComplete"] is False
                    (call,) = pending
            assert not pending and snapshot["coverage"]["finalizedAttempt"]["complete"] is False
            pending, replayed = plan()
            assert not pending and replayed["values"] == snapshot["values"]
            return
        if scenario in ("smaller", "larger"):
            for key in initial:
                assert invoke(key, row)
        else:
            failed = initial[0]
            bad, finish = '{"data":{"records":[{"code":7}]}}', "stop"
            if scenario == "hole":
                # Page five has a paid reply before pages one to four fail.
                assert invoke(initial[1], row)
            elif scenario == "continue":
                assert invoke(initial[0], '{"data":{"records":[{"code":"AAA"},{"code":"BB', "length")
                (failed,), prefix = plan()
                assert [v["modelValue"] for v in prefix["values"]] == ["AAA"]
                bad = '{"data":{"records":[{}]}}'
            elif scenario == "cycle":
                bad = row[:-1] + ',"more":true,"cursor":"a"}'
                assert invoke(initial[0], bad)
                (failed,), prefix = plan()
                assert [v["modelValue"] for v in prefix["values"]] == ["AAA"]
            elif scenario == "empty":
                bad = '{"data":{"records":[{"code":null}]}}'
            elif scenario == "echo":
                bad = row.replace("AAA", r"data:image\u002fpng;base64,abc")
            elif scenario == "length":
                bad, finish = '{"data":{"records":[{"code":"AA', "length"
            assert not invoke(failed, bad, finish)
            _, drained = plan()
            if scenario == "hole":
                assert not drained or not drained["values"]
            attempt = str(uuid4())
            with psycopg.connect(database, autocommit=True) as db:
                saved, recoverable = db.execute(
                    'SELECT output, recoverable FROM extraction_runtime."callFailure" WHERE "captureId"=%s', [failed],
                ).fetchone()
                assert not recoverable and saved["rawText"] == "" and not saved["calls"][0]["ok"]
                db.execute('INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") '
                           'VALUES (%s,%s,%s,2,%s)', (attempt, ext, sel, "test:" + attempt))
                db.execute('UPDATE extraction_runtime.head SET intent=\'RUN\',"attemptId"=%s,fence=2,"leaseUntil"=NULL '
                           'WHERE id=%s', (attempt, ext))
            retry, _ = plan()
            assert retry == [failed]
            assert invoke(failed, row.replace("AAA", "BBB") if scenario in ("continue", "cycle") else row)
        if scenario == "smaller":
            from kei_exp.kie.vision import engine
            render = engine._render_refs

            def fail_parent(doc, pages, options):
                if pages == (1, 2):
                    raise ValueError("unavailable bitmap")
                return render(doc, pages, options)

            with patch.object(engine, "_render_refs", side_effect=fail_parent):
                with pytest.raises(ValueError, match="PDF window rendering failed"):
                    plan()
        counter.context_tokens = 14000 if scenario == "larger" else 8100
        with patch.object(counter, "request_tokens", side_effect=AssertionError("recount of paid request")):
            pending, snapshot = plan()
        assert not pending
        expected = ["AAA", "BBB"] if scenario in ("continue", "cycle") else ["AAA"]
        values = sorted(snapshot["values"], key=lambda v: v["path"][1])
        assert [v["modelValue"] for v in values] == expected
        assert values[0]["recordId"] == retained.record_identity(source, {"page": 1, "line": 1, "row": 0})
    finally:
        pool.close()


def test_catalog_prefix_adoption_persists_disagreements_lists_and_absences(database, coordination_database):
    """Two real selection generations with an interrupted first window and a later contradictory page."""
    from tests.test_vision_adoption import ARTICLE, CATALOG, _label_conflict, _row_box, anchor

    tree = {**CATALOG, "schemaNodes": [*CATALOG["schemaNodes"], *ARTICLE["schemaNodes"],
                                      {"id": "missing", "name": "missing", "type": "string"}]}
    provider = {"key": "fields", "adapterVersion": 1, "adapter": "instruct", "model": "test-vision",
                "url": "https://gateway.test/v1/chat/completions", "timeout": 10, "maxTokens": 4096}
    configuration = {"models": {"fields": provider, "reasoning": provider},
                     "options": {"strategy": "catalog", "reader": "vision-v1"}, "planner": 1,
                     "protocols": {"calls": 1, "source": "document"}}
    with psycopg.connect(database, autocommit=True) as db:
        ext, sel, att, revision, _ = _seed_extraction(db, strategy="CATALOG", schema_tree=tree, provider=provider)
    pool = CoordinationPool(coordination_database)
    first = {"strategy": "catalog", "record_scopes": {0: anchor(1)}, "incomplete_pages": [5],
             "completeness": {"processing": False}, "evidence": [_row_box(["label"]), _row_box(["codes", 0])],
             "records": [{"code": "A", "label": "red", "codes": ["red"], "missing": None}]}
    try:
        def prepare(lease, selection, coverage):
            lease.call("resolve_selection", configuration)
            lease.call("publish_plan", str(uuid4()), "historical-coverage", {
                "plannerVersion": 1, "selectionId": selection, "sourceGeneration": "g1", "units": [], "coverage": coverage,
            })
            lease.state["recordScopes"] = first["record_scopes"]

        with Lease(pool, ext, att) as lease:
            prepare(lease, sel, {})
            retained.publish_final(lease, first, interim=True)
            cut = lease.call("read_latest_snapshot")
            assert all(v["grounding"] == "provisional" for v in cut["values"])
            assert not cut["coverage"]["processingComplete"] and "finalizedAttempt" not in cut["coverage"]

        # Seed the next generation as the application does at a drained boundary.
        new, retry = str(uuid4()), str(uuid4())
        with psycopg.connect(database) as db:
            db.execute("""INSERT INTO extraction_runtime.selection
                (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
                VALUES (%s,%s,2,%s,%s,%s,'{}','{}',%s)""", (new, ext, revision, "a" * 64, Jsonb(tree), "b" * 64))
            db.execute("""INSERT INTO extraction_runtime.attempt
                (id,"extractionId","selectionId",fence,"workflowId") VALUES (%s,%s,%s,2,%s)""",
                       (retry, ext, new, "test:" + retry))
            db.execute("""UPDATE extraction_runtime.head SET generation=2, fence=2, "selectionId"=%s,
                "attemptId"=%s, acknowledgement='QUEUED', "leaseUntil"=NULL WHERE id=%s""", (new, retry, ext))

        with Lease(pool, ext, retry) as lease:
            prepare(lease, new, {"snapshotId": cut["id"]})
            full = {**first, "incomplete_pages": [], "completeness": {"processing": True},
                    "records": [{"code": "A", "label": None, "codes": ["red", "red", "blue"], "missing": None}],
                    "disagreements": [_label_conflict()], "evidence": [_row_box(["codes", i], 5) for i in range(3)]}
            retained.publish_final(lease, full)
            retained.publish_final(lease, full)
            snap = lease.call("read_latest_snapshot")
            rows = {v["fieldId"]: v for v in snap["values"]}
            assert snap["version"] == cut["version"] + 1 and len(rows) == len(snap["values"]) == 4
            assert rows["missing"]["processing"] == "absent"
            assert rows["label"]["disagreement"][0]["alternatives"] == _label_conflict()["alternatives"]
            assert rows["label"]["modelValue"] is None and not rows["label"]["evidence"]
            assert rows["codes"]["modelValue"] == ["red", "red", "blue"]
            assert len(rows["codes"]["evidence"]) == 3 and not snap["coverage"]["historicalProposals"]
            assert snap["coverage"]["finalizedAttempt"]["complete"]
    finally:
        pool.close()
