"""kei `convert`: resolve the models, prepare the run from the staged PDF, convert (spec, *kei worker*)."""
import hashlib
import json
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from dbos import error as dbos_error
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from kei_exp import api, cut, runs, runtime
from kei_exp.failures import KeiFailure
from kei_exp.kie import runner
from kei_exp.kie.stages import ocr
from kei_exp.models import DEFAULT_OCR_MODEL, MODELS
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, Region
from kei_exp.transcription.types import RunParams
from kei_exp.workflows import cancel, config, contracts
from kei_exp.workflows import convert as workflow
from tests.helpers import kei as kei_helper
from tests.helpers.fake import FakeTranscriber, registered
from tests.helpers.pdfs import binary_pdf, mask

WID = "kei-convert:ingest:project-1:attempt-1"
FIXTURES = Path(__file__).parent / "fixtures" / "contracts"


@pytest.fixture
def roots(tmp_path, monkeypatch):
    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    monkeypatch.setattr(runs, "INBOX", tmp_path / "inbox")
    (tmp_path / "runs").mkdir()
    (tmp_path / "inbox").mkdir()
    return tmp_path


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setattr(runtime, "loaded_model", lambda url: (True, "fake/model"))
    with registered(FakeTranscriber()) as transcriber:
        yield transcriber


def staged(roots, name="p/a.pdf", **overrides):
    sha = kei_helper.stage_pdf(runs.INBOX, name, mask())
    return kei_helper.convert_request(name, sha, **overrides)


def test_an_omitted_model_is_the_listings_default(monkeypatch):
    monkeypatch.setattr(api, "loaded_model", lambda url: (False, None))
    resolved = workflow.resolve_models(None, None)
    assert resolved == {"model": DEFAULT_OCR_MODEL, "layout_model": DEFAULT_LAYOUT_MODEL}
    assert resolved["layout_model"] == "layout_heron_101"  # kei's layout default, which Studio's M2 listing shows
    listed = TestClient(api.app).get("/api/ingestion-models").json()["defaults"]
    assert listed == {"ocr": resolved["model"], "layout": resolved["layout_model"]}


@pytest.mark.parametrize("model, layout", [("nope", None), (None, "nope")])
def test_an_unknown_model_is_an_invalid_request(model, layout):
    with pytest.raises(KeiFailure) as refused:
        workflow.resolve_models(model, layout)
    assert refused.value.code == "invalid_request"


def test_prepare_run_copies_verifies_and_records_the_request(roots, fake):
    request = staged(roots, model="fake", cut="none")
    params = workflow.prepare_run(WID, request, {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    directory = runs.RUNS / runs.run_id_for(WID)
    assert params["id"] == directory.name and params["workflow_id"] == WID
    assert (directory / "input.pdf").read_bytes() == (runs.INBOX / "p/a.pdf").read_bytes()
    assert params["source_sha256"] == request["source_sha256"] and params["page_count"] == 1
    assert json.loads((directory / "params.json").read_text()) == params
    assert params["stream"] is False and params["model"] == "fake" and params["cut"] == "none"


def test_prepare_run_executed_again_rebuilds_the_same_run(roots, fake):
    request = staged(roots, model="fake", cut="none")
    models = {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL}
    first = workflow.prepare_run(WID, request, models)
    (runs.RUNS / first["id"] / "stray").write_text("from the interrupted execution")
    second = workflow.prepare_run(WID, request, models)
    assert second["id"] == first["id"] and not (runs.RUNS / first["id"] / "stray").exists()
    assert sorted(path.name for path in runs.RUNS.iterdir()) == [first["id"]]


@pytest.mark.parametrize("source", ["../outside.pdf", "/etc/hostname", "link.pdf"])
def test_a_source_outside_the_inbox_is_refused_before_anything_is_read(roots, source):
    (roots / "outside.pdf").write_bytes(b"%PDF-1.4 secret")
    os.symlink(roots / "outside.pdf", runs.INBOX / "link.pdf")
    request = kei_helper.convert_request(source, "0" * 64)
    with pytest.raises(KeiFailure) as refused:
        workflow.prepare_run(WID, request, {"model": "surya", "layout_model": DEFAULT_LAYOUT_MODEL})
    assert refused.value.code == "invalid_request" and list(runs.RUNS.iterdir()) == []


@pytest.mark.parametrize("change, code", [
    ({"source": "p/missing.pdf"}, "source_missing"),
    ({"source_sha256": "0" * 64}, "source_mismatch"),
    ({"page_source": "pdf", "ingest": {"split": "spread"}}, "invalid_request"),
])
def test_prepare_run_refuses_what_it_cannot_parse(roots, change, code):
    request = {**staged(roots), **change}
    with pytest.raises(KeiFailure) as refused:
        workflow.prepare_run(WID, request, {"model": "surya", "layout_model": DEFAULT_LAYOUT_MODEL})
    assert refused.value.code == code and list(runs.RUNS.iterdir()) == []


def test_an_unreadable_or_oversized_pdf_is_refused(roots, digital_pdf, monkeypatch):
    (runs.INBOX / "bad.pdf").write_bytes(b"not a pdf")
    bad = kei_helper.convert_request("bad.pdf", hashlib.sha256(b"not a pdf").hexdigest())
    with pytest.raises(KeiFailure, match="source_unreadable"):
        workflow.prepare_run(WID, bad, {"model": "surya", "layout_model": DEFAULT_LAYOUT_MODEL})
    monkeypatch.setattr(workflow, "MAX_PAGES", 4)  # digital_pdf has eight
    (runs.INBOX / "big.pdf").write_bytes(digital_pdf.read_bytes())
    big = kei_helper.convert_request("big.pdf", hashlib.sha256(digital_pdf.read_bytes()).hexdigest())
    with pytest.raises(KeiFailure, match="too_many_pages"):
        workflow.prepare_run(WID, big, {"model": "surya", "layout_model": DEFAULT_LAYOUT_MODEL})


def test_convert_run_publishes_the_manifest_and_writes_no_worker_markdown(roots, fake):
    request = staged(roots, model="fake", cut="none")
    params = workflow.prepare_run(WID, request, {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    output = workflow.convert_run(WID, params)
    contracts.ConvertOk.model_validate(output)
    directory = runs.RUNS / params["id"]
    manifest = json.loads((directory / "result" / "result.json").read_text())
    assert (output["generation"], output["page_count"]) == (manifest["generation"], 1)
    assert not (directory / "output.md").exists() and not (directory / "tokens.jsonl").exists()


@pytest.mark.parametrize("page_source, ingest", [("pdf", None), ("ingest", {"split": "single"})])
def test_a_second_run_of_the_same_source_and_settings_adopts_without_the_model_server(roots, fake, monkeypatch,
                                                                                    page_source, ingest):
    models = {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL}
    first = workflow.prepare_run(WID, staged(roots, model="fake", cut="none", page_source=page_source, ingest=ingest),
                                 models)
    done = workflow.convert_run(WID, first)
    monkeypatch.setattr(runtime, "loaded_model", lambda url: (False, None))
    request = {**staged(roots, model="fake", cut="none", page_source=page_source, ingest=ingest),
               "source_name": "renamed.pdf"}
    second = workflow.prepare_run("kei-convert:ingest:project-2:attempt-1", request, models)
    output = workflow.convert_run("kei-convert:ingest:project-2:attempt-1", second)
    contracts.ConvertOk.model_validate(output)
    manifest = json.loads((runs.RUNS / second["id"] / "result" / "result.json").read_text())
    assert len(fake.calls) == 1 and output["generation"] != done["generation"]
    assert manifest["reused_from"] == {"run_id": first["id"], "generation": done["generation"]}
    assert manifest["source_name"] == "renamed.pdf"
    if page_source == "ingest":  # the book pages were linked, not cut again
        assert (runs.RUNS / second["id"] / "input" / "ingest" / "pages" / "001.png").samefile(
            runs.RUNS / first["id"] / "input" / "ingest" / "pages" / "001.png")


def test_a_run_asking_for_a_debug_report_reuses_nothing(roots, fake):
    models = {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL}
    workflow.convert_run(WID, workflow.prepare_run(WID, staged(roots, model="fake", cut="none"), models))
    debug = workflow.prepare_run("kei-convert:debug", staged(roots, model="fake", cut="none", debug=True), models)
    workflow.convert_run("kei-convert:debug", debug)
    assert len(fake.calls) == 2 and "reused_from" not in json.loads(
        (runs.RUNS / debug["id"] / "result" / "result.json").read_text())


def test_a_cancel_during_resolution_adopts_nothing(roots, fake, monkeypatch):
    """The check after resolution does not wait for the model server's probe: a hit needs none."""
    models = {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL}
    workflow.convert_run(WID, workflow.prepare_run(WID, staged(roots, model="fake", cut="none"), models))
    cancelled = {"now": False}
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id=WID, get_workflow_status=lambda wid: SimpleNamespace(
            status="CANCELLED" if cancelled["now"] else "PENDING")))
    resolving = runs.execution_for

    def resolved(directory, params):
        cancelled["now"] = True
        return resolving(directory, params)
    monkeypatch.setattr(runs, "execution_for", resolved)
    second = workflow.prepare_run("kei-convert:second", staged(roots, model="fake", cut="none"), models)
    with pytest.raises(KeiFailure) as stopped:
        workflow.convert_run("kei-convert:second", second)
    assert stopped.value.code == "cancelled" and not (runs.RUNS / second["id"] / "result").exists()


def test_a_cancel_during_the_model_servers_probe_transcribes_nothing(roots, fake, monkeypatch):
    """A whole-page run emits no checked event before its transcription, so the probe ends with a check."""
    cancelled = {"now": False}
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id=WID, get_workflow_status=lambda wid: SimpleNamespace(
            status="CANCELLED" if cancelled["now"] else "PENDING")))

    def probed(url):
        cancelled["now"] = True
        return True, "fake/model"
    monkeypatch.setattr(runtime, "loaded_model", probed)
    params = workflow.prepare_run(WID, staged(roots, model="fake", cut="none"),
                                  {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    with pytest.raises(KeiFailure) as stopped:
        workflow.convert_run(WID, params)
    assert stopped.value.code == "cancelled" and fake.calls == []


def test_a_cancel_stops_the_conversion_at_its_next_page_event(roots, fake, monkeypatch):
    cancelled = {"now": False}
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id=WID, get_workflow_status=lambda wid: SimpleNamespace(
            status="CANCELLED" if cancelled["now"] else "PENDING")))
    seen = []

    def cutting(execution, emit, **hooks):  # stands in for the cut loop: a region event per page, on the step's thread
        for page in range(1, 2001):
            if page == 3:
                cancelled["now"] = True
            emit({"type": "region", "page": page})
            seen.append(page)
        return ""
    monkeypatch.setattr(runner, "convert", cutting)
    params = workflow.prepare_run(WID, staged(roots, model="fake", cut="none"),
                                  {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    monkeypatch.setattr(cancel, "MIN_INTERVAL", 0.0)
    with pytest.raises(KeiFailure) as stopped:
        workflow.convert_run(WID, params)
    assert stopped.value.code == "cancelled" and seen == [1, 2]


def test_a_cancel_stops_the_ingest_at_its_next_spread(tmp_path, monkeypatch):
    """The ingest reads every spread of a book before OCR starts: each spread is a check, not only the phases."""
    cancelled = {"now": False}
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id=WID, get_workflow_status=lambda wid: SimpleNamespace(
            status="CANCELLED" if cancelled["now"] else "PENDING")))
    seen = []

    def ingesting(pdf, cfg, doc_dir, on_spread=None):  # stands in for the ingest's spread loop
        for spread in range(1, 201):
            if spread == 3:
                cancelled["now"] = True
            on_spread(spread, 200)
            seen.append(spread)
        raise AssertionError("the ingest read every spread of a cancelled conversion")
    monkeypatch.setattr(runner.ingest_cache, "ingest_step", ingesting)
    execution = SimpleNamespace(page_source="ingest", ingest_dir=tmp_path, pdf=tmp_path / "input.pdf", ingest=None)
    check = cancel.CancelCheck(WID, min_interval=0.0)
    with pytest.raises(KeiFailure) as stopped:
        runner.convert(execution, emit=check.sink(lambda event: None))
    assert stopped.value.code == "cancelled" and seen == [1, 2]


def test_the_cancel_sink_checks_only_on_the_steps_own_thread(monkeypatch):
    reads = []
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id="w", get_workflow_status=lambda wid: reads.append(wid) or SimpleNamespace(status="PENDING")))
    check = cancel.CancelCheck("w", min_interval=0.0)
    sink = check.sink(lambda event: None)
    worker = threading.Thread(target=sink, args=({"type": "region"},))
    worker.start()
    worker.join()
    assert reads == []
    sink({"type": "region"})
    assert reads == ["w"]


class SuryaRequests:
    """Surya's requests as the OCR scheduler starts them, through the real Surya adapter and RecognitionPredictor:
    only the leaf request (`_generate_one`), the backend's parallelism and the layout model are replaced. The first
    request cancels the workflow and answers `first`; every other takes long enough to still be running when the
    step reads the status. Each request records its page, temperature and whether the workflow was already
    cancelled; each status read records its thread."""

    TEXT = '<div data-bbox="0 0 1000 1000" data-label="Text"><p>synthetic</p></div>'

    def __init__(self, monkeypatch, parallel: int, first: str = TEXT) -> None:
        from surya import inference
        from surya.inference.backends import openai_client
        self.first, self.lock = first, threading.Lock()
        self.cancelled, self.started, self.finished, self.running, self.peak = False, [], 0, 0, 0
        self.reads: list[int] = []
        backend = SimpleNamespace(_client=object(), _client_parallel=lambda: parallel,
                                  start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
        monkeypatch.setattr(inference, "SuryaInferenceManager", lambda: SimpleNamespace(backend=backend))
        monkeypatch.setattr(openai_client, "_generate_one", self.generate_one)
        monkeypatch.setattr(cut, "find_regions", lambda page, number, layout_model, **_: [
            Region("page", (0.0, 0.0, *page.get_size()), 0, 1.0)])
        monkeypatch.setattr(runtime, "loaded_model", lambda url: (True, MODELS["surya"].repo))
        monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(workflow_id=WID, get_workflow_status=self.read))
        monkeypatch.setattr(cancel, "MIN_INTERVAL", 0.0)

    def read(self, workflow_id):
        self.reads.append(threading.get_ident())
        return SimpleNamespace(status="CANCELLED" if self.cancelled else "PENDING")

    def generate_one(self, item, *, client, temperature, **options):
        with self.lock:
            first = not self.started
            self.started.append((item.metadata["page_idx"] + 1, temperature, self.cancelled))
            self.cancelled = True
            self.running += 1
            self.peak = max(self.peak, self.running)
        if not first:
            time.sleep(0.2)
        with self.lock:
            self.running -= 1
            self.finished += 1
        client.finish_reason = "stop"
        return SimpleNamespace(raw=self.first if first else self.TEXT, token_count=2, error=False,
                               mean_token_prob=1.0, logprobs=None)


@pytest.mark.parametrize("cut_mode", ["auto", "none"])
def test_a_cancel_during_ocr_admits_no_further_request_and_drains_the_running_ones(roots, monkeypatch, cut_mode):
    """Studio's conversion (stream off): the scheduler keeps its configured requests running and asks on the
    step's own thread before admitting another, so a cancel during the first request of eight starts no other;
    the request already running beside it finishes before the step stops, and nothing is published."""
    requests = SuryaRequests(monkeypatch, parallel=2)
    sha = kei_helper.stage_pdf(runs.INBOX, "p/eight.pdf", *[mask()] * 8)
    params = workflow.prepare_run(WID, kei_helper.convert_request("p/eight.pdf", sha, cut=cut_mode),
                                  {"model": "surya", "layout_model": DEFAULT_LAYOUT_MODEL})
    with pytest.raises(KeiFailure) as stopped:
        workflow.convert_run(WID, params)
    assert stopped.value.code == "cancelled"
    assert sorted(page for page, _, _ in requests.started) == [1, 2], requests.started
    assert requests.finished == len(requests.started) and requests.peak <= 2
    assert set(requests.reads) == {threading.get_ident()}
    assert not (runs.RUNS / params["id"] / "result").exists()


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("cut_mode", ["auto", "none"])
def test_a_cancel_during_ocr_starts_no_retry(tmp_path, monkeypatch, cut_mode, stream):
    """A looping answer is one Surya retries at a higher temperature; once the workflow is cancelled that retry is
    a new request like any other and is never sent, whether the run streams its pages or not."""
    loop = "<p>again</p>" * 200
    requests = SuryaRequests(monkeypatch, parallel=1, first=loop)
    pdf = binary_pdf(tmp_path / "eight.pdf", *[mask()] * 8)
    check = cancel.CancelCheck(WID, min_interval=0.0)
    events = []
    with pytest.raises(KeiFailure) as stopped:
        ocr.run(ocr.resolve(RunParams(pdf=pdf, model="surya", cut=cut_mode, stream=stream)),
                emit=check.sink(events.append))
    assert stopped.value.code == "cancelled"
    assert requests.started == [(1, 0.0, False)]
    assert [event["type"] for event in events].count("page_start") == (1 if stream else 0)
    assert set(requests.reads) == {threading.get_ident()}


SECRET = "sk-test-cancel-status-read"


def unreadable_status(*, after: list[bool] | None = None):
    """A status read that fails like a restarting PostgreSQL (dbos 3.1.0 does not retry reads), once `after[0]` is
    set; the driver's message carries a synthetic secret the log must not repeat."""
    def read(wid):
        if after is None or after[0]:
            raise OperationalError("SELECT status", {}, Exception(f"server closed the connection; password={SECRET}"))
        return SimpleNamespace(status="PENDING")
    return read


@pytest.mark.parametrize("failing", [{"type": "region", "page": 2}, {"type": "phase", "name": "export", "total": None}])
def test_an_unreadable_status_fails_open_and_the_conversion_publishes(roots, fake, monkeypatch, caplog, failing):
    """kei's fail-open post-conversion policy (spec, *Cancellation*): a database restart during the cut, or at the
    export phase after OCR, is not a cancel; the conversion goes on and publishes."""
    broken = [False]
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(workflow_id=WID, get_workflow_status=unreadable_status(
        after=broken)))
    monkeypatch.setattr(cancel, "MIN_INTERVAL", 0.0)
    original = runner.convert

    def converting(execution, emit, **hooks):
        emit({"type": "region", "page": 1})
        broken[0] = True  # from the event under test on
        emit(failing)
        emit({"type": "region", "page": 3})
        return original(execution, emit, **hooks)
    monkeypatch.setattr(runner, "convert", converting)
    params = workflow.prepare_run(WID, staged(roots, model="fake", cut="none"),
                                  {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    with caplog.at_level("WARNING", logger=cancel.__name__):
        output = workflow.convert_run(WID, params)
    contracts.ConvertOk.model_validate(output)
    assert (runs.RUNS / params["id"] / "result" / "result.json").is_file()
    warnings = [record for record in caplog.records if record.name == cancel.__name__]
    assert len(warnings) == 1 and "OperationalError" in warnings[0].getMessage()  # once per step
    assert SECRET not in caplog.text


def test_dboss_own_error_still_stops_the_step_at_its_next_check(roots, fake, monkeypatch):
    """After a SIGTERM, DBOS.destroy() makes every read raise DBOSException: the lame-duck step stops at its next
    check instead of running on until SIGKILL (recovery re-runs it)."""
    destroyed = [False]

    def read(wid):
        if destroyed[0]:
            raise dbos_error.DBOSException("No DBOS was created yet")
        return SimpleNamespace(status="PENDING")
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(workflow_id=WID, get_workflow_status=read))
    monkeypatch.setattr(cancel, "MIN_INTERVAL", 0.0)
    seen = []

    def cutting(execution, emit, **hooks):
        for page in range(1, 11):
            if page == 3:
                destroyed[0] = True
            emit({"type": "region", "page": page})
            seen.append(page)
        return ""
    monkeypatch.setattr(runner, "convert", cutting)
    params = workflow.prepare_run(WID, staged(roots, model="fake", cut="none"),
                                  {"model": "fake", "layout_model": DEFAULT_LAYOUT_MODEL})
    with pytest.raises(dbos_error.DBOSException):
        workflow.convert_run(WID, params)
    assert seen == [1, 2] and not (runs.RUNS / params["id"] / "result").exists()


def test_outside_a_workflow_the_check_is_off(monkeypatch):
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(workflow_id=None, get_workflow_status=None))
    cancel.CancelCheck("w")(force=True)  # reads nothing, raises nothing


# --- through DBOS ------------------------------------------------------------------------------------------------


def enqueue_fixture(kei, request):
    fixture = json.loads((FIXTURES / "convert.input.json").read_text())
    options = fixture["enqueue"]
    return kei.enqueue("convert", options["queue_name"], options["workflow_id"], request,
                       priority=options["priority"], timeout_ms=options["workflow_timeout_ms"])


def test_the_contract_fixture_converts_through_a_portable_enqueue(kei, fake):
    fixture = json.loads((FIXTURES / "convert.input.json").read_text())
    request = fixture["request"]
    sha = kei_helper.stage_pdf(kei.inbox, request["source"], mask())
    workflow_id = enqueue_fixture(kei, {**request, "source_sha256": sha, "model": "fake", "cut": "none"})
    output = kei.output(workflow_id)
    contracts.ConvertOk.model_validate(output)
    assert set(output) == set(json.loads((FIXTURES / "convert.output.ok.json").read_text()))
    assert output["run_id"] == runs.run_id_for(workflow_id)
    assert kei.steps(workflow_id) == ["resolve_models", "prepare_run", "convert_run"]


def test_a_refused_source_is_a_typed_failure_not_an_error(kei, fake):
    fixture = json.loads((FIXTURES / "convert.input.json").read_text())
    kei_helper.stage_pdf(kei.inbox, fixture["request"]["source"], mask())
    output = kei.output(enqueue_fixture(kei, {**fixture["request"], "model": "fake"}))  # the fixture's digest
    contracts.Failure.model_validate(output)
    assert (output["code"], output["retryable"]) == ("source_mismatch", False)
    assert set(output) == set(json.loads((FIXTURES / "convert.output.failed.json").read_text()))


def test_a_malformed_request_is_an_invalid_request(kei):
    output = kei.output(kei.enqueue("convert", config.CONVERT_SMALL, "kei-convert:bad", {"source": "x"}))
    assert (output["ok"], output["code"]) == (False, "invalid_request")


@pytest.mark.slow
def test_an_unreachable_model_server_is_retried_three_times_then_reported_retryable(kei, fake, monkeypatch):
    probes = []
    monkeypatch.setattr(runtime, "loaded_model", lambda url: probes.append(url) or (False, None))
    sha = kei_helper.stage_pdf(kei.inbox, "p/a.pdf", mask())
    workflow_id = kei.enqueue("convert", config.CONVERT_SMALL, WID,
                              kei_helper.convert_request("p/a.pdf", sha, model="fake", cut="none"))
    output = kei.output(workflow_id, timeout=60)  # waits 5 s then 10 s between the three attempts
    assert (output["ok"], output["code"], output["retryable"]) == (False, "model_unavailable", True)
    assert len(probes) == 3 and kei.steps(workflow_id).count("prepare_run") == 1
