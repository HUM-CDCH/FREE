"""Recorder setup must finish before it can change an evaluation extraction."""
import json
from types import SimpleNamespace
from uuid import UUID

import pytest

from experiments.durable_replay import admit, replay
from kei_exp.workflows import durable_extract as worker


@pytest.mark.parametrize("occupied", ["effective.json", "steps.json", "transport.json", "transport"])
def test_record_rejects_existing_output_before_database(tmp_path, monkeypatch, occupied):
    admission = {"extraction_runtime.head": [{"id": "one", "attemptId": "two"}],
                 "extraction_runtime.selection": [{"resolved": {"options": {"strategy": "article"}}}]}
    replay.save_json(tmp_path / "admission.json", admission)
    (tmp_path / occupied).touch()
    monkeypatch.setattr(worker, "configure", lambda *_: pytest.fail("opened database before validating outputs"))
    routes = {"instruction": "https://reasoning.example", "fields": "https://fields.example"}
    with pytest.raises(FileExistsError):
        replay.drive("unused", tmp_path, "one", "two", "record", routes)


@pytest.mark.parametrize("routes", [{}, {"instruction": "missing-host-scheme"}, {"instruction": "https://host:bad"}])
def test_record_rejects_invalid_routes_before_database(tmp_path, monkeypatch, routes):
    admission = {"extraction_runtime.head": [{"id": "one", "attemptId": "two"}],
                 "extraction_runtime.selection": [{"resolved": {"options": {
                     "models": {"fields": "instruct", "reasoning": "instruct"}}}}]}
    replay.save_json(tmp_path / "admission.json", admission)
    monkeypatch.setattr(worker, "configure", lambda *_: pytest.fail("opened database before validating routes"))
    with pytest.raises(ValueError):
        replay.drive("unused", tmp_path, "one", "two", "record", routes)


def test_retried_preparation_reuses_id_and_fresh_preparation_gets_its_own(tmp_path):
    def interrupted(path, _):
        assert path == "/project-contexts"
        raise ConnectionError("project creation interrupted")

    studio = SimpleNamespace(owner="owner", api=interrupted)
    args = SimpleNamespace(case="sample", pdf=tmp_path / "source.pdf", schema=tmp_path / "schema.json",
                           method=tmp_path / "method.json", id=None, strategy="ARTICLE", require_ocr=False)
    args.pdf.write_bytes(b"synthetic")
    replay.save_json(args.schema, {"recordScope": "document"})
    replay.save_json(args.method, {})
    identities = []
    for state in ("first.json", "first.json", "second.json"):
        args.state = tmp_path / state
        with pytest.raises(ConnectionError, match="project creation interrupted"):
            admit.prepare(studio, args)
        identities.append(UUID(json.loads(args.state.read_bytes())["extraction"]))
    assert identities[0] == identities[1] != identities[2]
