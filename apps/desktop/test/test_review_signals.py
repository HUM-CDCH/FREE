"""Exercise Desktop's immutable review cut against the shared scoring and retention code."""
from copy import deepcopy

import numpy as np
from kei_exp.kie import passages
from kei_exp.kie.extract import token_lineage
from kei_exp.review_signals import embedding, support

from test_reader import _load_reader, _make_fixture, _reply_ok


def test_article_review_uses_only_calibrated_replay_and_preserves_values(tmp_path):
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Title", "Atlante"])
    inputs["model"] = inputs["target"]["model"] = token_lineage.MODEL
    answers, review = {}, {}
    for _ in range(5):
        result = reader.step(inputs, tmp_path, answers, review=review)
        if result["done"]:
            break
        for request in result["pending"]:
            answer = _reply_ok(request)
            answer["reviewTokens"] = [[len(answer["text"].encode()), -1.0]]
            answers[request["key"]] = answer
    assert result["done"] and result["reviewKinds"] == []
    value, = result["snapshot"]["values"]
    assert value["modelValue"] == "Atlante" and "check" not in value
    checked = reader._review_checks(review, {})[value["id"]]
    token, distance = checked["judgments"]
    assert token == {"technique": "token", "path": value["path"], "status": "ok", "label": 0}
    assert distance["reason"] == "population" and distance["label"] is None
    assert "support" not in checked and checked["protocol"] == 2

    for replacement in (None, [[1, -0.5]], [[-1, -1.0]]):
        replay = deepcopy(answers)
        for reply in replay.values():
            if replacement is None:
                del reply["reviewTokens"]
            else:
                reply["reviewTokens"] = replacement
        review = {}
        assert reader.step(inputs, tmp_path, replay, review=review)["snapshot"] == result["snapshot"]
        token = reader._review_checks(review, {})[value["id"]]["judgments"][0]
        assert token["status"] == "unavailable" and token["label"] is None

    raw = {"title": "Atlante"}
    reply = {"text": '{"title":"Atlante"}', "reviewTokens": [[19, -0.5]]}
    for model, stage in (("other", "record"), (token_lineage.MODEL, "grounding")):
        target = {**inputs["target"], "model": model}
        assert reader._captured_reading(raw, reply, "k", stage, target) is raw


def test_missing_probability_only_abstains_for_overlapping_scalar():
    reader = _load_reader()
    target = {"provider": "vllm", "model": token_lineage.MODEL}
    prefix, suffix = '{"first":"Città",', '"second":"B"}'
    reply = {"text": prefix + suffix, "reviewTokens": [[len(prefix.encode()), -0.1], [len(suffix), None]]}
    captured = reader._captured_reading({"first": "Città", "second": "B"}, reply, "k", "entry", target)
    assert captured.source(["first"], "Città")["mean"] == 0.1
    assert captured.source(["second"], "B")["reason"] == "null_logprob"


def _catalog():
    passage = passages.Passage("p1_s0", 1, 0, "Record A.", "paragraph", (0, 0, 100, 20), "block")
    evidence = passages.Evidence("run-id", "generation", "digest", "source.pdf", 1, (passage,))
    values = []
    for index in range(10):
        path = ["records", index, "title"]
        link = {"producer": {"segment": "p1_s0", "path": path}}
        values.append({"id": str(index), "path": path, "node": {"id": "title"}, "processing": "saved",
                       "modelValue": "A" if index < 9 else "B", "evidence": [link] if index else []})
    return {"strategy": "CATALOG", "final": True, "values": values, "tokenSignals": [], "evidence": evidence}


def test_models_are_local_optional_and_independent(tmp_path, monkeypatch):
    reader = _load_reader()
    snapshot = _catalog()
    original = deepcopy(snapshot["values"])
    paths = {kind: str(tmp_path / kind) for kind in ("embedding", "support")}
    for kind in paths:
        (tmp_path / kind).mkdir()
    assert reader._review_kinds(snapshot) == ["embedding", "support"]
    calls = []

    def encode(texts, *, directory):
        calls.append((directory, texts))
        return {"query: A": np.array([1., 0.]), "query: B": np.array([0., 1.])}

    def score(pairs, *, directory):
        calls.append((directory, list(pairs)))
        return [0.99 if claim.endswith(" A.") else 0.01 for _, claim in pairs]

    monkeypatch.setattr(embedding, "_encode", encode)
    monkeypatch.setattr(support, "_scores", score)
    unavailable = reader._review_checks(snapshot, {})
    assert calls == []
    assert unavailable["1"]["judgments"][1]["reason"] == "model_unavailable"
    assert unavailable["1"]["support"]["judgments"][0]["status"] == "unavailable"
    assert unavailable["0"]["support"]["judgments"][0]["status"] == "no_evidence"
    checked = reader._review_checks(snapshot, paths)
    assert calls == [(tmp_path / "embedding", ["query: A", "query: B"]),
                     (tmp_path / "support", [("Record A.", "The title is A."), ("Record A.", "The title is B.")])]
    for key, label in (("1", 1), ("9", 0)):
        check = checked[key]
        token, distance = check["judgments"]
        assert token["status"] == "unavailable"
        assert distance["label"] == label and distance["technique"] == "embedding"
        assert check["support"]["judgments"][0]["label"] == label

    def broken(*args, **kwargs):
        raise RuntimeError("model failed")

    monkeypatch.setattr(embedding, "_encode", broken)
    partial = reader._review_checks(snapshot, paths)
    assert partial["9"]["judgments"][1]["status"] == "unavailable"
    assert partial["9"]["support"]["judgments"][0]["label"] == 0
    monkeypatch.setattr(support, "_scores", broken)
    assert reader._review_checks(snapshot, paths) == unavailable
    assert snapshot["values"] == original
