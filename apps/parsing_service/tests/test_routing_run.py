import json
from types import SimpleNamespace

import pytest

from experiments.extraction import routing_run
from experiments.extraction.manifest import read, write_new


def case():
    return {"doc_id": "id", "question_id": "q1", "question": "Which letter is β?", "split": "dev", "run": "runs/id"}


def test_inference_manifest_refuses_gold_and_escaping_or_duplicate_cases(tmp_path):
    path = tmp_path / "inference.json"
    for rows in ([dict(case(), answer="β")], [dict(case(), run="../gold")], [case(), case()]):
        path.write_text(json.dumps({"version": 1, "cases": rows}))
        with pytest.raises(ValueError):
            routing_run.cases(path)


def test_published_prediction_binds_source_configuration_and_elapsed_time(tmp_path, monkeypatch):
    evidence = SimpleNamespace(generation="g1", digest="d1")
    monkeypatch.setattr(routing_run, "load", lambda _: evidence)
    sent = []
    def dispatch(*args, **kwargs):
        sent.append(kwargs)
        return {"records": [{"answer": "β"}]}
    monkeypatch.setattr(routing_run.run, "dispatch", dispatch)
    path = tmp_path / "q1.json"
    pin = {"arm": "bm25_sections", "chunks": 2}
    assert routing_run.run_case(case(), tmp_path, path, None, None, pin) == "completed"
    artifact = read(path)
    assert artifact["records"][0]["answer"] == "β" and artifact["benchmark"]["elapsed_seconds"] >= 0
    assert sent[0]["premise_routing"] == pin["arm"] and sent[0]["chunks"] == 2
    assert routing_run.run_case(case(), tmp_path, path, None, None, pin) == "resumed" and len(sent) == 1
    evidence.digest = "d2"
    with pytest.raises(ValueError, match="inputs changed"):
        routing_run.run_case(case(), tmp_path, path, None, None, pin)
    with pytest.raises(FileExistsError):
        write_new(path, {})
    assert read(path) == artifact and list(tmp_path.iterdir()) == [path]
