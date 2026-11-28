from kei_exp.review_signals import assessment, embedding
from kei_exp.workflows import review


def job():
    path = ["records", 1, "archive"]
    return {
        "strategy": "CATALOG", "final": True,
        "values": [
            {"id": "a", "processing": "saved", "path": path, "node": {"name": "archive"},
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
        assert items == [(("archive", "title"), "A"), (("archive", "count"), 0), (("archive", "present"), False)]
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
