import numpy as np
import pytest

from kei_exp.review_signals import assessment, embedding
from kei_exp.workflows import review


def job():
    path = ["records", 1, "archive"]
    return {
        "strategy": "CATALOG", "final": True,
        "values": [
            {"id": "a", "processing": "saved", "path": path, "node": {"id": "a0", "name": "archive", "children": [
                 {"id": "a1", "name": "title"}, {"id": "a2", "name": "count"}, {"id": "a3", "name": "present"}]},
             "modelValue": {"title": ["A", "", None], "count": 0, "present": False}},
            {"id": "b", "processing": "unprocessed", "modelValue": None},
        ],
        "tokenSignals": [
            {"valueId": "a", "path": [*path, "title", 0], "modelValue": "A", "score": assessment.TOKEN_THRESHOLD,
             "inputDigest": "a" * 64},
            {"valueId": "a", "path": [*path, "count"], "modelValue": False, "score": 0, "inputDigest": "b" * 64},
        ],
    }


def test_snapshot_keeps_typed_occurrences_and_distinct_unavailable_reasons(monkeypatch):
    def distances(items, *, retry_exhausted):
        assert not retry_exhausted
        assert items == [(("a0", "a1"), "A"), (("a0", "a2"), 0), (("a0", "a3"), False)]
        return [embedding.EmbeddingResult(None, "population", "f" * 64)] * 3

    monkeypatch.setattr(embedding, "score_snapshot", distances)
    rows = assessment.assess(job())
    tokens = rows[::2]
    assert [item["reason"] for item in rows[1::2]] == ["population"] * 3
    assert tokens[0]["label"] == 0 and tokens[0]["path"] == ["records", 1, "archive", "title", 0]
    assert [item["reason"] for item in tokens[1:]] == ["value_changed", "no_capture"]
    assert all(item["label"] is None for item in rows if item["status"] == "unavailable")


def test_expired_work_and_inference_failures_do_not_publish(monkeypatch):
    class Pool:
        def __init__(self, payload):
            self.payload, self.calls = payload, []

        def call(self, routine, *args):
            self.calls.append(routine)
            return self.payload if routine == "read_review_assessment" else True

    expired = Pool(None)
    review.process_assessment(expired, "id", 2, "lease")
    assert expired.calls == ["read_review_assessment"]

    def failing(_):
        raise RuntimeError("model unavailable")

    monkeypatch.setattr(assessment, "assess", failing)
    active = Pool(job())
    review.process_assessment(active, "id", 2, "lease")
    assert active.calls == ["read_review_assessment", "fail_review_assessment"]


def test_last_attempt_preserves_the_token_judgment_after_native_failures(monkeypatch):
    def unexpected(_):
        raise AssertionError("the last attempt must avoid the failing encoder")

    monkeypatch.setattr(embedding, "_encode", unexpected)
    data = job()
    data["lastAttempt"] = True
    data["values"][0]["modelValue"]["title"] = ["A"] * 10
    rows = assessment.assess(data)
    assert rows[0]["label"] == 0
    assert {row["reason"] for row in rows if row["technique"] == "embedding"} == {"retry_budget_exhausted", "population"}


def test_unreadable_local_encoder_preserves_real_token_readings(tmp_path, monkeypatch):
    from huggingface_hub import constants

    monkeypatch.setattr(constants, "HF_HUB_CACHE", str(tmp_path))
    weights = tmp_path / "models--intfloat--multilingual-e5-base" / "snapshots" / embedding.REVISION
    weights.mkdir(parents=True)
    for name in ("model.safetensors", "tokenizer.json", "config.json"):
        (weights / name).write_bytes(b"{")
    embedding._load.cache_clear()
    data = job()
    data["values"][0]["modelValue"]["title"] = ["A"] * 10
    rows = assessment.assess(data)
    assert rows[0]["label"] == 0
    assert rows[1]["reason"] == "model_unavailable"


def test_cohorts_follow_schema_identity_across_field_renames_and_reused_names():
    def value(key, field_id, name, child_id):
        return {"id": key, "processing": "saved", "path": ["records", 0, name],
                "node": {"id": field_id, "name": name, "children": [{"id": child_id, "name": "code"}]},
                "modelValue": [{"code": "ABC"}] * 5}

    values = [value("v1", "inventory", "shelfmark", "identifier"),
              value("v2", "inventory", "location", "identifier"),
              value("v3", "category", "shelfmark", "identifier"),
              value("v4", "inventory", "shelfmark", "category-code")]
    for v in values:
        v["modelValue"][0] = {**v["modelValue"][0], "unmapped": False}
    scalars = list(assessment.occurrences(values))
    counts = {}
    for scalar in scalars:
        counts[scalar.field] = counts.get(scalar.field, 0) + 1
    assert counts == {("inventory", "identifier"): 10, ("category", "identifier"): 5,
                      ("inventory", "category-code"): 5, None: 4}
    assert scalars[6].path == ("records", 0, "location", 0, "code")
    rows = embedding.score_snapshot([(s.field, s.value) for s in scalars], retry_exhausted=True)
    assert rows[0].reason == "retry_budget_exhausted"
    assert rows[1].reason == "unknown_field"
    assert rows[12].reason == "population"


def test_article_list_and_catalog_records_use_the_same_two_signals(monkeypatch):
    topic = {"id": "topic", "name": "topic", "type": "string"}
    readings = ["ordinary"] * 9 + ["unusual"]
    catalog = [{"id": str(i), "path": ["records", i, "topic"], "node": topic, "processing": "saved", "modelValue": word}
               for i, word in enumerate(readings)]
    article = [{"id": "entries", "path": ["records", 0, "entries"], "node": {"id": "entries", "name": "entries", "type": "array", "children": [topic]},
                "processing": "saved", "modelValue": [{"topic": word} for word in readings]}]

    def encode(texts):
        assert set(texts) == {"query: ordinary", "query: unusual"}
        return {"query: ordinary": np.array([1., 0.]), "query: unusual": np.array([0., 1.])}

    monkeypatch.setattr(embedding, "_encode", encode)

    def result(strategy, values):
        captures = [{"valueId": scalar.value_id, "path": list(scalar.path), "modelValue": scalar.value,
                     "score": assessment.TOKEN_THRESHOLD if i == 0 else 0.0, "inputDigest": "a" * 64}
                    for i, scalar in enumerate(assessment.occurrences(values))]
        return assessment.assess({"strategy": strategy, "final": True, "values": values, "tokenSignals": captures})

    by_record, by_member = result("CATALOG", catalog), result("ARTICLE", article)
    assert by_member[-1]["path"] == ["records", 0, "entries", 9, "topic"]
    assert by_record[-1]["path"] == ["records", 9, "topic"]
    for key in ("technique", "version", "score", "status", "label"):
        assert [row[key] for row in by_member] == [row[key] for row in by_record]
    flags = [(i, row["technique"]) for i, row in enumerate(by_member) if row["label"] == 0]
    assert flags == [(0, "token"), (19, "embedding")]


@pytest.mark.parametrize("strategy", ["ARTICLE", "CATALOG"])
def test_incremental_snapshots_are_ineligible_for_review_assessment(strategy):
    with pytest.raises(ValueError, match="completed"):
        assessment.assess({"strategy": strategy, "final": False})
