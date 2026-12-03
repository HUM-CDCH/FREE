"""Recorder setup must finish before it can change an evaluation extraction."""
import hashlib
import json
import shutil
from types import SimpleNamespace
from uuid import UUID

import pytest
import psycopg

from experiments.durable_replay import admit, replay
from kei_exp import runs
from kei_exp.kie.extract import models
from kei_exp.workflows import durable_extract as worker


@pytest.mark.parametrize("occupied", ["effective.json", "deployment.json", "steps.json", "transport.json", "transport"])
def test_record_rejects_existing_output_before_database(tmp_path, monkeypatch, occupied):
    admission = {"extraction_runtime.head": [{"id": "one", "attemptId": "two"}],
                 "extraction_runtime.selection": [{"resolved": {"options": {"strategy": "article"}}}]}
    replay.save_json(tmp_path / "admission.json", admission)
    (tmp_path / occupied).touch()
    monkeypatch.setattr(worker, "configure", lambda *_: pytest.fail("opened database before validating outputs"))
    routes = {"instruction": "https://reasoning.example", "fields": "https://fields.example"}
    with pytest.raises(FileExistsError):
        replay.drive("unused", tmp_path, "one", "two", "record", routes)


@pytest.mark.parametrize("routes", [{}, {"instruction": "missing-host-scheme"}, {"instruction": "https://host:bad"},
                                     {"instruction": "https://relay..example/v1/chat/completions"}])
def test_record_rejects_invalid_routes_before_database(tmp_path, monkeypatch, routes):
    admission = {"extraction_runtime.head": [{"id": "one", "attemptId": "two"}],
                 "extraction_runtime.selection": [{"resolved": {"options": {
                     "models": {"fields": "instruct", "reasoning": "instruct"}}}}]}
    replay.save_json(tmp_path / "admission.json", admission)
    monkeypatch.setattr(worker, "configure", lambda *_: pytest.fail("opened database before validating routes"))
    with pytest.raises(ValueError):
        replay.drive("unused", tmp_path, "one", "two", "record", routes)


def test_corrected_run_mount_retries_same_recording_admission(tmp_path, monkeypatch, database, coordination_database):
    source = replay.FIXTURES / "article-small"
    case = tmp_path / "case"
    case.mkdir()
    admission = replay.load_json(source / "admission.json")
    replay.save_json(case / "admission.json", admission)
    with psycopg.connect(database) as owner:
        head = replay.restore(owner, admission)
    routes = {"instruction": "https://reasoning.example", "fields": "https://fields.example"}
    other_model = "Qwen/Qwen3.8-27B-FP8"
    deployment = models.registry({"KEI_EXTRACT_URL": routes["instruction"], "KEI_NUEXTRACT_URL": routes["fields"],
                                  "KEI_EXTRACT_MODEL": other_model, "KEI_EXTRACT_TIMEOUT": "47"})
    monkeypatch.setattr(models, "EXTRACT_MODELS", deployment)
    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")

    def record():
        replay.drive(coordination_database, case, head["id"], head["attemptId"], "record", routes)

    with pytest.raises(ValueError, match="pinned source is unavailable"):
        record()
    directory = runs.RUNS / head["sourcePin"]["runId"]
    shutil.copytree(replay.FIXTURES / "article-long/parsing", directory)
    with pytest.raises(ValueError, match="pinned source generation is unavailable"):
        record()
    directory.rename(tmp_path / "wrong-generation")
    shutil.copytree(source / "parsing", directory)
    (directory / "input.pdf").write_bytes(b"wrong source")
    with pytest.raises(ValueError, match="run PDF differs"):
        record()
    with psycopg.connect(database) as owner:
        state = owner.execute('SELECT "leaseEpoch", acknowledgement FROM extraction_runtime.head').fetchone()
        assert state == (0, "QUEUED")
        assert owner.execute("SELECT count(*) FROM extraction_runtime.effective").fetchone() == (0,)
    assert list(case.iterdir()) == [case / "admission.json"]

    # Let the retry reach the real first plan, then interrupt before any model work or tape is recorded.
    def stop_at_dispatch(directory, evidence, request, router, **kwargs):
        assert (router.reasoning.model, router.reasoning.timeout) == (other_model, 47)
        raise RuntimeError("retry reached dispatch")

    shutil.copyfile(source / "source.pdf", directory / "input.pdf")
    monkeypatch.setattr(worker, "dispatch", stop_at_dispatch)
    with pytest.raises(RuntimeError, match="retry reached dispatch"):
        record()
    with psycopg.connect(database) as owner:
        assert owner.execute("SELECT count(*) FROM extraction_runtime.effective").fetchone() == (1,)

    # Check the same first plan in a fresh database under another caller deployment.
    # The probe stops before the first model request in both modes.
    sealed = tmp_path / "fixtures" / source.name
    shutil.copytree(source, sealed)
    inputs = replay.load_json(replay.FIXTURES / "inputs.json")["cases"][source.name]
    for filename in ("deployment.json", "effective.json"):
        shutil.copyfile(case / filename, sealed / filename)
        inputs["sha256"][filename] = hashlib.sha256((sealed / filename).read_bytes()).hexdigest()
    replay.save_json(sealed.parent / "inputs.json", {"cases": {source.name: inputs}})
    monkeypatch.setattr(models, "EXTRACT_MODELS", models.registry({"KEI_EXTRACT_MODEL": "ambient",
                                                                  "KEI_EXTRACT_TIMEOUT": "60"}))
    monkeypatch.setattr(replay, "FIXTURES", sealed.parent)
    with pytest.raises(RuntimeError, match="retry reached dispatch"):
        replay.replay(sealed)


@pytest.mark.parametrize(("preferences", "reading"), [({}, "source_spans"), ({"context": "bounded"}, None)])
def test_article_recorder_pins_the_account_method_for_new_runs(tmp_path, preferences, reading):
    def interrupted(path, *_):
        if path == "/model_config":
            return {"config": {"extractionModels": {}, "extractionSettings": {"article": preferences}}}
        raise ConnectionError("project creation interrupted")

    args = SimpleNamespace(case="sample", pdf=tmp_path / "source.pdf", schema=tmp_path / "schema.json",
                           state=tmp_path / "state.json", method=None, id=None, strategy="ARTICLE", require_ocr=False)
    args.pdf.write_bytes(b"synthetic")
    replay.save_json(args.schema, {"recordScope": "document"})
    with pytest.raises(ConnectionError, match="project creation interrupted"):
        admit.prepare(SimpleNamespace(owner="owner", api=interrupted), args)
    article = json.loads(args.state.read_bytes())["method"]["settings"]["article"]
    assert article["document_overflow"] == "batches" and article.get("reading") == reading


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
