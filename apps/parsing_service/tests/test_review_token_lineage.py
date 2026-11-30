"""The review score follows the raw scalar occurrence through extraction, replay and final publication."""
import base64
import hashlib
import inspect
import json
import zlib
from contextlib import closing, nullcontext
from json import dumps

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.token_lineage import MODEL, capability, capture_evidence, checkpoint_answer, conformed_reading
from kei_exp.workflows import durable_extract as worker
from tests.test_durable_extraction import Counter, MemoryLease
from tests.test_unified_catalog import Model, evidence, request as catalog_request


def probabilities(text):
    return [{"bytes": [byte], "logprob": -(index + 1) / 100,
             "top_logprobs": [{"bytes": [byte], "logprob": -0.1}, {"bytes": [9], "logprob": -2}]}
            for index, byte in enumerate(text.encode())]


def response(data):
    class Response:
        status_code = 200
        headers = {"content-type": "application/json"}
        def raise_for_status(self):
            pass

        def json(self):
            return data

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass
    return Response()


def test_captured_unicode_duplicate_keys_and_storage_rewrites():
    text = '{"items":["",null,"Résumé","Résumé"],"n\\u0000":5,"x":5,"x":6}'
    content = probabilities(text) + [{"bytes": [0], "logprob": 0, "top_logprobs": []}]
    raw = capture_evidence(text, {"content": content})
    data = zlib.decompress(base64.b64decode(raw["zlibBase64"]))
    assert hashlib.sha256(data).hexdigest() == raw["responseDigest"]
    assert json.loads(data) == [text, content]
    from kei_exp.workflows.coordination import _storable
    answer = checkpoint_answer(_storable({"id": "capture", "checkpoint": {"inputDigest": "f" * 64,
        "output": {"parsed": json.loads(text), "tokenLogprobs": raw}}}))
    reading = conformed_reading(answer, {"items": ["Résumé", "Résumé"], "x": 6, "n\ufffd": 5})
    a, b = (reading.sources[("items", index)][0] for index in range(2))
    assert a["path"] == ["items", 2] and b["path"] == ["items", 3]
    assert a["mean"] < b["mean"] and a["margin"] is not None and a["maximum"] > a["mean"]
    assert reading.sources[("x",)][0]["reason"] == "duplicate_key"
    assert reading.sources[("n\ufffd",)][0]["reason"] == "coerced"
    assert capability({"adapter": "instruct", "model": MODEL})
    assert capability({"adapter": "instruct", "model": "another/Qwen"}) is None
    assert capture_evidence(text, {"content": content[1:]})["reason"] == "unspelled"


@pytest.mark.parametrize("method", ["catalog", "article"])
def test_durable_capture_compilation_and_retry(monkeypatch, method):
    tree = {"recordDescription": "A numbered entry", "schemaNodes": [
        {"id": "s", "name": "site", "type": "string"}, {"id": "g", "name": "gilded", "type": "boolean"}]}
    source = evidence("1. Adorf. Gilded.")
    request = catalog_request(tree) if method == "catalog" else run.ExtractRequest.model_validate({
        "schema": tree, "options": {"strategy": "article", "article": {"grounding": "off"}}})
    model = Model(source) if method == "catalog" else lambda *_: {"site": "Adorf", "gilded": True}
    client = OpenAIChat(url="http://test/v1/chat/completions", model=MODEL)
    provider = {"url": client.url, "model": MODEL, "timeout": 10, "maxTokens": client.max_tokens,
                "adapter": "instruct", "adapterVersion": 1, "key": "instruct"}

    class Lease(MemoryLease):
        def call(self, name, *args):
            if name == "read_call":
                self.active = next(u for u in self.units.values() if u["id"] == args[0])
                return {**self.active, "intent": "RUN"}
            if name == "begin_call":
                return True
            if name == "commit_output":
                identity, digest, output = args
                self.active["checkpoint"] = {"output": output, "inputDigest": digest}
                return self.active["checkpoint"]
            if name == "stage_review_tokens":
                snapshot, signals = args
                if snapshot in self.publications:
                    assert self.token_rows[snapshot] == signals
                self.token_rows[snapshot] = signals
                return None
            return super().call(name, *args)

    lease = Lease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    lease.token_rows = {}
    lease.state["effective"].update(models={role: provider for role in ("fields", "reasoning")},
                                    protocols={"reviewToken": capability(provider)})
    sent = []
    def post(url, *, json=None, **kwargs):
        payload = json
        logical = lease.active["input"]["request"]
        body = logical["body"]
        assert payload.get("logprobs") is (True if body["stage"] in ("document", "entry", "record") else None)
        assert payload.get("top_logprobs") == (5 if payload.get("logprobs") else None)
        raw = dumps(model(body["system"], body["user"], body["schema"]))
        sent.append(body["stage"])
        return response({"choices": [{"message": {"content": raw}, "finish_reason": "stop",
            **({"logprobs": {"content": probabilities(raw)}} if payload.get("logprobs") else {})}],
            "usage": {"prompt_tokens": logical["budget"]["counted"], "completion_tokens": len(raw)}})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr("requests.post", post)
    invoke = inspect.unwrap(worker.invoke_capture)
    for _ in range(25):
        count = Counter()
        counters = {role: count for role in ("fields", "reasoning")}
        planner = CapturePlanner(lease, counters)
        try:
            result = run.dispatch(None, source, request, Router(client, client, planner), counter=counters)
        except NeedsCall:
            for capture in planner.pending:
                assert invoke("extract", lease.attempt, capture)["ok"]
                assert invoke("extract", lease.attempt, capture)["ok"]
            continue
        break
    else:
        pytest.fail("planning never completed")
    assert sent.count("entry" if method == "catalog" else "record") == 1
    assert result["records"] == [{"site": "Adorf", "gilded": True}]
    rows = {row["path"][-1]: row for row in result["reviewTokenSignals"]}
    for name, row in rows.items():
        assert row["score"] > 0 and row["maxNll"] >= row["score"] and row["margin"] > 0
        origin, = row["sources"]
        assert len(origin["inputDigest"]) == len(origin["responseDigest"]) == len(row["inputDigest"]) == 64
        assert origin["path"] == ([name, "value"] if method == "catalog" else [name])
    assert set(rows) == {"site", "gilded"}
    lease.state["recordScopes"] = planner.scopes
    live = set(lease.publications)
    publish_final(lease, result)
    snapshot, = lease.token_rows
    assert set(lease.publications) - live == {snapshot}
    final = lease.publications[snapshot]
    assert final["coverage"]["finalizedAttempt"]["attemptId"] == lease.attempt
    ids = {tuple(value["path"]): value["id"] for value in final["values"]}
    assert set(ids) == {tuple(row["path"]) for row in result["reviewTokenSignals"]}
    assert lease.token_rows[snapshot] == [
        {**row, "valueId": ids[tuple(row["path"])]} for row in result["reviewTokenSignals"]]
    publish_final(lease, result)
    assert list(lease.token_rows) == [snapshot]
    assert all("reviewTokenSignals" not in str(publication) for publication in lease.publications.values())


@pytest.mark.postgres
def test_staged_tokens_keep_both_record_paths_when_catalog_scopes_collide(database, coordination_database):
    import psycopg
    from kei_exp.kie.extract.durable import digest
    from kei_exp.kie.extract.token_lineage import signal_row
    from kei_exp.workflows.coordination import CoordinationPool, Lease
    from tests.test_durable_entry_reuse_postgres import seed

    ids = seed(database, "fixture")
    scope = [{"segment": "p1_s0", "start": 0, "end": 8}]
    records = [{"site": "First"}, {"site": "Last"}]
    signals = [signal_row(("records", i, "site"), record["site"], []) for i, record in enumerate(records)]
    with (closing(CoordinationPool(coordination_database)) as pool,
          Lease(pool, ids["extraction"], ids["attempt"]) as lease):
        lease.state["recordScopes"] = {"0": scope, "1": scope}
        publish_final(lease, {"strategy": "catalog", "records": records, "reviewTokenSignals": signals})
        final = lease.call("read_latest_snapshot")

    assert final["version"] == 1
    assert final["coverage"]["finalizedAttempt"]["attemptId"] == ids["attempt"]
    site, = (value for value in final["values"] if value["fieldId"] == "s")
    site_id = digest([digest(["record", ids["source"], scope]), "s"])
    assert (site["id"], site["path"], site["modelValue"]) == (site_id, ["records", 1, "site"], "Last")
    with psycopg.connect(database) as db:
        staged = db.execute('''SELECT "snapshotId"::text, "attemptId"::text, signals
            FROM extraction_runtime."reviewTokenStage"''').fetchall()
    assert staged == [(final["id"], ids["attempt"], [{**row, "valueId": site_id} for row in signals])]


@pytest.mark.parametrize("admitted_without_capture", [False, True])
def test_admitted_selection_keeps_its_capture_capability_across_recovery(monkeypatch, admitted_without_capture):
    from copy import deepcopy
    from kei_exp.kie.extract import models
    monkeypatch.setitem(models.EXTRACT_MODELS, "instruct", models.ExtractModel(
        "instruct", MODEL, "http://localhost:8002/v1/chat/completions", "instruct", frozenset({"fields", "reasoning"})))
    class Lease:
        saved = None
        state = {"selection": {"schemaTree": {"recordDescription": "One work", "recordScope": "document",
            "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]},
            "resolved": {"options": {"strategy": "article", "models": {"fields": "instruct", "reasoning": "instruct"}}}}}

        def call(self, routine, value):
            assert routine == "resolve_selection"
            if value is not None:
                assert self.saved is None
                self.saved = {"configuration": deepcopy(value)}
            return deepcopy(self.saved)

    lease = Lease()
    worker.effective(lease)
    if admitted_without_capture:
        # Admitted before capture became automatic: recovery must not change its replayed requests.
        del lease.saved["configuration"]["protocols"]["reviewToken"]
    admitted = deepcopy(lease.saved["configuration"]["protocols"])
    assert ("reviewToken" in admitted) != admitted_without_capture
    worker.effective(lease)
    assert lease.state["effective"]["protocols"] == admitted


@pytest.mark.parametrize("fallback", [False, True])
def test_replayed_token_scores_require_an_accepted_reply(fallback):
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.token_lineage import CapturedAnswer

    lease = MemoryLease({"recordDescription": "A document", "schemaNodes": []})
    chat = OpenAIChat(model=MODEL, max_tokens=32)
    args = dict(stage="record", record=0, system="Read", user="Title in source", schema={"type": "object"})

    def read():
        return CapturePlanner(lease, {"fields": Counter()}).complete(chat, **args)

    with pytest.raises(NeedsCall):
        read()
    capture, = lease.units.values()
    if fallback:
        refused = Call("record", 0, None, None, 0.0, None, False, "format refused", recovered=True)
        capture["checkpoint"] = {"outputDigest": "refusal", "output": {
            "formatRefused": True, "calls": [asdict(refused)], "parsed": None}}
        with pytest.raises(NeedsCall):
            read()
        capture = next(unit for unit in lease.units.values() if unit["descriptor"].get("derivedFrom"))

    text = '{"title":"Read title"}'
    output = {"parsed": json.loads(text), "tokenLogprobs": capture_evidence(text, {"content": probabilities(text)})}
    refused = Call("record", 0, 999, 8, 0.0, "stop", False, "prompt-count mismatch")
    capture["failures"][lease.attempt] = {"inputDigest": capture["input"]["digest"],
                                        "output": {**output, "calls": [asdict(refused)]}}
    answer, attempts = read()
    assert answer is None and not attempts[-1].ok

    accepted = Call("record", 0, 12, 8, 0.0, "stop", True)
    capture["checkpoint"] = {"inputDigest": capture["input"]["digest"],
                             "output": {**output, "calls": [asdict(accepted)]}}
    answer, attempts = read()
    assert attempts[-1].ok and isinstance(answer, CapturedAnswer)
    origin = answer.source(("title",), "Read title")
    assert origin["captureId"] == capture["id"] and origin["mean"] > 0


@pytest.mark.parametrize("history,score_titles", [
    ("provisional", True), ("completed", False), ("changed", True), ("reprocess", True),
])
def test_catalog_scores_only_freshly_published_occurrences_and_unique_proposals(history, score_titles):
    """An identical reading confirms a provisional document value, but a completed one is carried.
    Two equal array items have different raw locations and scores. An uncited scalar proposal enters the
    publication when its single typed candidate is retained."""
    from copy import deepcopy
    from uuid import uuid4
    from kei_exp.kie.extract.retained import publish_values
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, signal_row

    class Lease(MemoryLease):
        # Production returns the full cumulative snapshot including values carried by an earlier request.
        def call(self, name, *args):
            if name == "stage_review_tokens":
                self.signals = args[1]
                return True
            reply = super().call(name, *args)
            if name == "publish_snapshot":
                for value in args[2]:
                    self.latest[value["id"]] = value
                return {"values": list(self.latest.values())}
            return reply

    tree = {"recordDescription": "Entry", "schemaNodes": [
        {"id": "titles", "name": "titles", "type": "array", "itemType": "string", "valueSource": "document"},
        {"id": "reference", "name": "ref", "type": "string"}]}
    lease = Lease(tree)
    lease.latest = {}
    old_titles = ["Earlier"] if history == "changed" else ["Echo", "Echo"]
    prior = publish_values(lease, {"titles": old_titles}, "document-fields", field_ids={"titles"},
                           complete=history != "provisional")
    old_value, = prior["values"]
    old_id = old_value["id"]
    lease.historical = {"snapshot": {"id": str(uuid4()), "values": deepcopy(prior["values"]),
        "coverage": {"completedDocumentFields": {old_id: True} if history != "provisional" else {}}},
        "manifest": {"coverage": {"reprocessValueIds": [old_id] if history == "reprocess" else []}}}
    lease.state["selection"]["id"] = str(uuid4())
    lease.state["recordScopes"] = {"0": [{"segment": "s1", "start": 0, "end": 8}]}

    raw = {"titles": [{"value": "Echo"}, {"value": "Echo"}], "ref": {"value": "T42"}}
    text = json.dumps(raw)
    captured = CapturedAnswer(raw, str(uuid4()), capture_evidence(text, {"content": probabilities(text)}), "b" * 64)
    def reading(path, source, value):
        return signal_row(("records", 0, *path), value, [captured.source(source, value)])
    signals = [reading(("titles", i), ("titles", i, "value"), "Echo") for i in range(2)]
    signals.append(reading(("ref",), ("ref", "value"), "T42"))
    # Identical spelling cannot attach a score to an occurrence absent from the published list.
    signals.append(reading(("titles", 2), ("titles", 0, "value"), "Echo"))
    result = {"strategy": "catalog", "records": [{"titles": ["Echo", "Echo"], "ref": None}],
              "proposed": [{"path": ["records", 0, "ref"], "value": "T42"}], "reviewTokenSignals": signals}
    publish_final(lease, result)
    by_path = {tuple(row["path"][2:]): row for row in lease.signals}
    ref = by_path.pop(("ref",))
    assert ref["score"] > 0 and lease.latest[ref["valueId"]]["modelValue"] == "T42"
    assert lease.latest[ref["valueId"]]["evidence"] == []
    if score_titles:
        assert set(by_path) == {("titles", 0), ("titles", 1)}
        first, second = (by_path[("titles", i)] for i in range(2))
        assert first["valueId"] == second["valueId"] == old_id and first["score"] != second["score"]
        assert [first["sources"][0]["path"], second["sources"][0]["path"]] == [
            ["titles", 0, "value"], ["titles", 1, "value"]]
        assert lease.latest[old_id]["selectionId"] == lease.state["selection"]["id"]
    else:
        assert not by_path and lease.latest[old_id]["selectionId"] == old_value["selectionId"]


def test_article_stages_only_fresh_subtrees_after_historical_adoption():
    """The first new copy of an equal list item follows the historical prefix. An identical scalar,
    a historical conflict, and a held Value Disagreement retain none of that new reading's probabilities."""
    from uuid import uuid4
    from kei_exp.kie.extract.retained import publish_values
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, conformed_reading, reading_rows

    tree = {"recordDescription": "A document", "recordScope": "document", "schemaNodes": [
        {"id": "section-id", "name": "section", "type": "object", "children": [
            {"id": name + "-id", "name": name, "type": "string"} for name in ("same", "conflict", "fresh", "held")
        ] + [{"id": "items-id", "name": "items", "type": "array", "children": [
            {"id": "labels-id", "name": "labels", "type": "array", "itemType": "string"}]}]}]}
    class Lease(MemoryLease):
        def call(self, name, *args):
            if name == "stage_review_tokens":
                self.rows = args[1]
                return True
            return super().call(name, *args)
    lease = Lease(tree)
    past = {"same": "Stable", "conflict": "Old", "fresh": None, "held": None,
            "items": [{"labels": ["Repeat", "Repeat"]}]}
    current = {"same": "Stable", "conflict": "Different", "fresh": "New", "held": "Choice",
               "items": [{"labels": ["Repeat", "Repeat"]}, {"labels": ["Tail"]}]}
    earlier = publish_values(lease, {"section": past}, "document", complete=True, disagreements=[
        {"path": ["section-id", "held-id"], "alternatives": [{"value": "Choice"}, {"value": "Alternate"}]}])
    old, = earlier["values"]
    lease.historical = {"snapshot": {"id": str(uuid4()), "values": [old]}}
    lease.state["selection"]["id"] = str(uuid4())
    raw = {"section": current}
    text = json.dumps(raw)
    captured = CapturedAnswer(raw, str(uuid4()), capture_evidence(text, {"content": probabilities(text)}), "f" * 64)
    signals = reading_rows(conformed_reading(captured, raw), 0)
    result = {"strategy": "article", "records": [raw], "calls": [], "issues": [], "reviewTokenSignals": signals}
    publish_final(lease, result)
    observed = {tuple(r["path"][3:]): r for r in lease.rows}
    assert set(observed) == {("fresh",), ("items", 1, "labels", 0), ("items", 1, "labels", 1), ("items", 2, "labels", 0)}
    for published_index, local_index, label in ((1, 0, 0), (1, 0, 1), (2, 1, 0)):
        staged = observed[("items", published_index, "labels", label)]
        source = ["section", "items", local_index, "labels", label]
        original = next(r for r in signals if r["path"][2:] == source)
        assert staged["valueId"] == old["id"] and staged["sources"][0]["path"] == source
        assert staged["inputDigest"] == original["inputDigest"] and staged["score"] == original["score"]
    saved = [value for publication in lease.publications.values() for value in publication["values"]][-1]
    assert saved["modelValue"]["items"] == [*past["items"], *current["items"]]
    assert saved["modelValue"]["held"] is None and saved["modelValue"]["conflict"] == "Old"

    lease.attempt = str(uuid4())
    lease.state["selection"]["id"] = str(uuid4())
    lease.historical["manifest"] = {"coverage": {"reprocessValueIds": [old["id"]]}}
    publish_final(lease, result)
    assert lease.rows == [{**r, "valueId": old["id"]} for r in signals]


def test_article_arbitration_drops_the_first_equal_item_and_scores_the_kept_capture():
    from uuid import uuid4
    from tests.test_article_resolution import ITEM, assembled, labelling, valid
    from kei_exp.kie.extract.routing import value_origins
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, conformed_reading, merged_reading, reading_rows

    raw = {"finds": [ITEM]}
    text = json.dumps(raw)
    content = capture_evidence(text, {"content": probabilities(text)})
    reads = [CapturedAnswer(raw, str(uuid4()), content, digest * 64) for digest in ("a", "b")]
    readings = [conformed_reading(answer, raw) for answer in reads]
    (root, _, _, _, attempts, _), sources = assembled(readings, valid(labelling(L1={"I1": "REPEAT"})))
    assert attempts[-1].ok and root == raw
    origins = value_origins(readings, root, item_sources=sources)
    rows = reading_rows(merged_reading(readings, root, origins), 0)
    assert len(rows) == 3
    for row in rows:
        only, = row["sources"]
        assert only["captureId"] == reads[1].capture_id and only["inputDigest"] == "b" * 64
        assert row["score"] > 0 and only["path"] == row["path"][2:]


def test_article_integer_coercion_has_no_token_score_for_the_transformed_value():
    from uuid import uuid4
    from kei_exp.kie.extract.article import _typed_reading
    from kei_exp.kie.extract.schema import Schema, conform
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, conformed_reading, reading_rows

    raw = {"count": 4.0}
    text = json.dumps(raw)
    capture = CapturedAnswer(raw, str(uuid4()), capture_evidence(text, {"content": probabilities(text)}), "d" * 64)
    schema = Schema.model_validate({"recordDescription": "Article", "schemaNodes": [
        {"id": "count-id", "name": "count", "type": "integer"}]})
    reading, issues = _typed_reading(conformed_reading(capture, conform(capture, schema.nodes)), schema.nodes)
    row, = reading_rows(reading, 0)
    assert not issues and type(row["modelValue"]) is int
    assert row["reason"] == "coerced" and row["score"] is None
    assert row["sources"][0]["captureId"] == capture.capture_id
