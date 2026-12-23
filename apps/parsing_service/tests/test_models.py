"""GPU-free model checks. Exercise Docling over a fake vLLM server with whole and streamed responses, Surya over a
patched predictor or a real client with canned responses, and the CLI's refusals. Only the optional scan fixture
conversion needs layout weights on CPU. Outputs stay under tmp_path."""
import json
import re
from base64 import b64decode
from collections.abc import Iterator
from contextlib import suppress
from io import BytesIO
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Lock, Thread, current_thread
from time import sleep
from types import SimpleNamespace
from typing import cast
from unittest.mock import MagicMock, patch

import pytest
from PIL import Image

from kei_exp.convert import main
from kei_exp.kie import passages
from kei_exp.kie.runner import convert
from kei_exp.kie.stages import ocr
from kei_exp.kie.stages.ocr import resolve
from kei_exp.models import MODELS
from kei_exp.pagefile import load_result
from kei_exp.transcription.specs import VLM_SPECS
from kei_exp.transcription.surya import ADVICE, KeptOutputs, _InferenceManager, where
from kei_exp.transcription.types import ConversionError, RunParams
from kei_exp.transcription.vlm import vlm_options
from tests.helpers.pdfs import binary_pdf, mask

VLM_RECORDS = [name for name in MODELS if name != "surya"]
DOCLANG = (
    '<doclang><heading level="2"><location value="32"/><location value="16"/><location value="256"/>'
    '<location value="64"/>Kreis Heide</heading>'
    '<text><location value="32"/><location value="80"/><location value="384"/><location value="128"/>'
    'Grüße: 76. Adorf.</text>'
    '<table><location value="32"/><location value="144"/><location value="480"/><location value="320"/>'
    '<caption><location value="32"/><location value="128"/><location value="256"/><location value="144"/>'
    'Tab. 1</caption>'
    '<ched/>Reperto<ched/>Anno<nl/><fcel/>Anfora<fcel/>1924<nl/></table>'
    '<page_footer><layer value="furniture"/><location value="224"/><location value="448"/>'
    '<location value="288"/><location value="480"/>47</page_footer></doclang>'
)


class _Server(ThreadingHTTPServer):
    fake: "FakeVllm"


def sse(event: dict) -> bytes:
    return ("data: " + json.dumps(event) + "\n\n").encode()


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:  # the base class's own parameter names
        pass

    def do_POST(self):
        with suppress(ConnectionError):  # a client may close a looping stream before its end
            self.reply()

    def reply(self):
        fake = cast(_Server, self.server).fake
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        fake.requests.append(payload)
        text = "# Kreis Heide\n\nGrüße: 76. Adorf."
        if payload["model"] == MODELS["granite_docling"].repo:
            text = "<doctag><text><loc_0><loc_0><loc_500><loc_500>Grüße: 76. Adorf.</text></doctag>"
        elif payload["model"] == MODELS["granite_docling_v2_2b"].repo:
            text = fake.doclang
        else:
            text += "\n\n76. First site\n\n1. Find\n\n77. Second site"
        if payload["model"] == MODELS["infinity_parser"].repo:
            text = "```markdown\n" + text + "\n```"
        usage = {"prompt_tokens": 50, "completion_tokens": 25, "total_tokens": 75}
        finish_reason = fake.finish_reason
        prompt = payload["messages"][0]["content"][1]["text"]
        first = payload["messages"][0]["content"][0]
        if prompt not in fake.surya_replies and first.get("type") == "image_url":
            # Surya's own prompts are the same for every input: route by the input's colour instead
            with Image.open(BytesIO(b64decode(first["image_url"]["url"].split(",", 1)[1]))) as image:
                prompt = image.convert("RGB").getpixel((0, 0))
        if prompt in fake.surya_replies:
            text, usage, *finish = fake.surya_replies[prompt].pop(0)
            finish_reason = finish[0] if finish else finish_reason
        if usage == "error":  # a transport failure before any completion
            self.send_response(500)
            self.end_headers()
            return
        self.send_response(200)
        # Text goes out in pieces, with a logprob per piece when the request asks for them, so the streamed and
        # the whole completion carry the same information.
        step = max(1, -(-len(text) // 3))
        pieces = [text[i:i + step] for i in range(0, len(text), step)] or [""]
        logprobs = ([{"token": piece, "logprob": -0.5, "bytes": None, "top_logprobs": []} for piece in pieces]
                    if payload.get("logprobs") else None)
        if payload.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for index, piece in enumerate(pieces):
                choice = {"delta": {"content": piece}}
                if logprobs:
                    choice["logprobs"] = {"content": logprobs[index:index + 1]}
                self.wfile.write(sse({"choices": [choice]}))
                self.wfile.flush()
                if index == 0 and prompt == "stream-early":  # the rest waits until the sink has the first piece
                    fake.early_arrival.append(fake.token_seen.wait(5))
            if usage == "cut":
                return  # the connection closes with no finish reason, usage or [DONE]
            self.wfile.write(sse({"choices": [{"delta": {}, "finish_reason": finish_reason}]}))
            if usage is not None:
                self.wfile.write(sse({"choices": [], "usage": usage}))
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            choice = {"index": 0, "message": {"role": "assistant", "content": text},
                      "finish_reason": finish_reason}
            if logprobs:
                choice["logprobs"] = {"content": logprobs}
            self.wfile.write(json.dumps({"id": "test", "created": 0, "choices": [choice], "usage": usage}).encode())


class FakeVllm:
    """A vLLM stand-in on a free port: one canned completion per record, whole or streamed, and the state the tests
    read and turn. `requests` is every payload it saw; `finish_reason` is what every completion reports;
    `surya_replies` scripts the answers to Surya's prompts, or to an input's RGB colour for Surya's own prompts, each
    `(text, usage[, finish_reason])` with usage "error" for an HTTP 500 and "cut" for a broken stream; `token_seen` and `early_arrival` are the stream-early
    hand-off between the streaming sink and the server."""

    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.finish_reason = "stop"
        self.doclang = DOCLANG
        self.surya_replies: dict = {}  # prompt or colour -> successive HTTP responses, incl. attempts Surya retries
        self.token_seen = Event()  # set by the streaming sink on stream-early's first piece
        self.early_arrival: list[bool] = []  # whether the server saw that before it sent the rest
        self.server = _Server(("127.0.0.1", 0), _Handler)
        self.server.fake = self
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1/chat/completions"


@pytest.fixture(scope="module")
def fake() -> Iterator[FakeVllm]:
    """The fake vLLM server, up for the module."""
    fake = FakeVllm()
    try:
        yield fake
    finally:
        fake.server.shutdown()
        fake.server.server_close()


def exit_code(*args: str) -> int | str | None:
    """main() over the CLI arguments: its exit code when it refuses, None when it writes the Markdown."""
    with patch("sys.argv", ["kei-exp", *args]):
        try:
            main()
        except SystemExit as error:
            return error.code
    return None


# --- Docling's VLM path: every record against the fake server, whole and streamed -----------------------------------


@pytest.mark.parametrize("stream", [False, True], ids=["whole", "streamed"])
@pytest.mark.parametrize("model", VLM_RECORDS)
def test_each_vlm_record_converts_the_scan_and_refuses_a_truncated_output(model, stream, fake, scan_pdf, tmp_path,
                                                                          monkeypatch):
    output = tmp_path / model
    argv = [str(scan_pdf), "--model", model, "--url", fake.url,
            "--output-dir", str(output), "--max-output-tokens", "128"]
    if stream:
        argv += ["--stream"]
    assert exit_code(*argv) is None
    markdown = (output / f"{scan_pdf.stem}.md").read_text(encoding="utf-8")
    assert "Grüße: 76. Adorf." in markdown, (model, stream, markdown)
    payload = fake.requests[-1]
    assert payload["model"] == MODELS[model].repo and payload["max_tokens"] == 128
    assert payload["messages"][0]["content"][1]["text"] == vlm_options(MODELS[model], fake.url, 1200).model_spec.prompt
    if model in ("granite_docling", "granite_docling_v2_2b"):
        assert payload["skip_special_tokens"] is False
    else:
        assert "76. First site\n\n1. Find\n\n77. Second site" in markdown
    if model == "infinity_parser":
        assert payload["chat_template_kwargs"] == {"enable_thinking": False}
        assert not markdown.startswith("```markdown") and not markdown.endswith("```")
    if model == "granite_vision":
        assert payload["repetition_penalty"] == 1.05
    monkeypatch.setattr(fake, "finish_reason", "length")  # "stop" again at teardown
    assert exit_code(*argv) == 1, "Truncated output accepted"
    assert (output / f"{scan_pdf.stem}.md").read_text(encoding="utf-8") == markdown


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("cut", ["none", "auto"])
def test_granite_docling_v2_reads_the_selected_scan_and_publishes_located_evidence(
        tmp_path, fake, monkeypatch, stream, cut):
    # A real PDF and Docling pipeline. A fixed whole-page crop avoids downloading layout weights.
    def fixed_crop(pages, numbers, dpi, *, layout_model, keep_margins):
        assert keep_margins
        return ocr.whole_pages(pages, numbers, dpi)

    monkeypatch.setattr(ocr, "cut_pages", fixed_crop)
    monkeypatch.setenv("KEI_OCR_REVISION", "test-revision")
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), mask(), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, pages=(2, 2), model="granite_docling_v2_2b", url=fake.url,
                                  cut=cut, crop_dpi=144, max_image_size=300, stream=stream, result_dir=directory))
    events = []
    markdown = convert(execution, events.append)
    payload = fake.requests[-1]
    assert payload["model"] == "ibm-granite/granite-docling-v2-2b"
    image, prompt = payload["messages"][0]["content"]
    assert image["type"] == "image_url" and prompt == {"type": "text", "text": "<doclang>"}
    assert payload["max_tokens"] == 16384 and payload["temperature"] == 0
    assert payload["skip_special_tokens"] is False and payload["include_stop_str_in_output"] is True
    assert payload["stop"] == ["</doclang>", "<|end_of_text|>"]
    if stream:
        assert "".join(e["text"] for e in events if e["type"] == "token" and e["page"] == 2) == DOCLANG
    assert "## Kreis Heide" in markdown and "Anfora" in markdown and "1924" in markdown
    assert all(value not in markdown for value in ("<doclang>", "<location", "47"))
    loaded = load_result(directory, pages=[2], require_complete=True)
    assert loaded.manifest.recipe["model"] == "granite_docling_v2_2b"
    assert loaded.manifest.recipe["record"].get("keep_margins", False) == (cut == "auto")
    assert loaded.manifest.recipe["ocr_revision"] == "test-revision"
    assert loaded.manifest.tokens == {"input": 50, "output": 25}
    heading, text, caption, table, footer = loaded.pages[2].segments
    assert [(s.label, s.text) for s in (heading, text, footer)] == [
        ("SectionHeader", "Kreis Heide"), ("Text", "Grüße: 76. Adorf."), ("PageFooter", "47")]
    assert table.label == "Table" and "Anfora\t1924" in table.text and table.table is None
    assert caption.label == "Caption" and caption.text == "Tab. 1" and "Tab. 1" not in table.text
    assert caption.bbox_pt == pytest.approx((18.75, 50, 150, 56.25))
    assert markdown.count("Tab. 1") == 1
    evidence = passages.load(tmp_path)
    assert not evidence.withheld and not evidence.order_issues
    assert all(p.ocr and p.precision == "segment" for p in evidence.passages)
    assert evidence.by_id("p2_s3").text == table.text and evidence.by_id("p2_s4").text == "47"
    assert heading.extent == "block" and heading.bbox_pt == pytest.approx((18.75, 6.25, 150, 25))
    if cut == "auto":  # 600 x 400 crop, shrunk for the request, still mapped through its original transform
        assert heading.crop == 1 and heading.bbox_px == pytest.approx((37.5, 12.5, 300, 50))
    else:
        assert heading.crop is None and heading.bbox_px == heading.bbox_pt


@pytest.mark.parametrize("cut", ["none", "auto"])
def test_doclang_keeps_each_pages_geometry_when_multiple_inputs_share_a_batch(tmp_path, fake, monkeypatch, cut):
    monkeypatch.setattr(ocr, "cut_pages", lambda pages, numbers, dpi, **_: ocr.whole_pages(pages, numbers, dpi))
    pdf = binary_pdf(tmp_path / "scan.pdf", mask((256, 512)), mask((512, 256)), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut=cut,
                                  crop_dpi=144, result_dir=directory))
    convert(execution, lambda _: None)
    pages = load_result(directory, pages=[1, 2], require_complete=True).pages
    for number, bbox in [(1, (16, 16, 128, 64)), (2, (32, 8, 256, 32))]:
        heading = pages[number].segments[0]
        assert heading.bbox_pt == pytest.approx(bbox)
        assert heading.bbox_px == pytest.approx(tuple(v * 2 for v in bbox))
        assert heading.crop == (number if cut == "auto" else None)


@pytest.mark.parametrize("location", ["", '<location value="1"/>' * 4,
                                      '<location value="0"/>' * 2 + '<location value="520"/>' * 2],
                         ids=["missing", "zero area", "outside page"])
def test_unlocated_doclang_text_keeps_the_whole_input_without_fabricating_boxes(tmp_path, fake, monkeypatch, location):
    text = DOCLANG.replace("</doclang>", f"<text>{location}Unlocated text</text></doclang>")
    monkeypatch.setattr(fake, "doclang", text)
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="none",
                                  result_dir=directory))
    convert(execution, lambda _: None)
    segment, = load_result(directory, require_complete=True).pages[1].segments
    assert segment.extent == "input" and segment.bbox_px is None
    assert all(part in segment.text for part in ("Kreis Heide", "Anfora", "47", "Unlocated text"))


@pytest.mark.parametrize("coarse", [False, True])
def test_doclang_keeps_printed_markers_captions_and_picture_text_but_no_model_description(
        tmp_path, fake, monkeypatch, coarse):
    location = '<location value="32"/><location value="16"/><location value="256"/><location value="64"/>'
    reply = (f'<doclang><list class="ordered"><ldiv><marker>76.</marker></ldiv>{location}Adorf.</list>'
             f'<picture>{location}<description>Generated image description</description>'
             f'<caption>{location}Fig. 23</caption><text>{"" if coarse else location}Ostia</text></picture></doclang>')
    monkeypatch.setattr(fake, "doclang", reply)
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="none",
                                  result_dir=directory))
    markdown = convert(execution, lambda _: None)
    segments = load_result(directory, require_complete=True).pages[1].segments
    expected = ["76. Adorf.", "Fig. 23", "Ostia"]
    for text in (markdown, " ".join(s.text for s in segments)):
        assert all(part in text for part in expected) and "Generated image description" not in text
    if coarse:
        assert len(segments) == 1 and segments[0].extent == "input"
    else:
        assert [s.label for s in segments] == ["List-item", "Caption", "Text"]
        assert [s.text for s in segments] == expected


@pytest.mark.parametrize("text,finish", [(DOCLANG, "length"), (DOCLANG.removesuffix("</doclang>"), "stop"),
                                         (DOCLANG + DOCLANG, "stop"),
                                         (DOCLANG.replace("<table>", "<page_break/><table>"), "stop"),
                                         ("<doclang><text>Broken</doclang>", "stop")])
def test_truncated_or_malformed_doclang_is_incomplete(tmp_path, fake, monkeypatch, text, finish):
    monkeypatch.setattr(fake, "doclang", text)
    monkeypatch.setattr(fake, "finish_reason", finish)
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="none",
                                  max_output_tokens=128, result_dir=directory))
    with pytest.raises(ocr.IncompleteConversionError):
        convert(execution, lambda _: None)
    assert fake.requests[-1]["max_tokens"] == 128
    assert load_result(directory).manifest.status == "incomplete"


@pytest.mark.parametrize("stream,reply,reason", [(False, "error", "HTTP 500"), (True, "error", "500"),
                                                  (True, "cut", "stream disconnected")])
def test_doclang_preserves_the_server_failure(tmp_path, fake, monkeypatch, stream, reply, reason):
    from kei_exp.failures import should_retry

    monkeypatch.setattr("docling.utils.api_image_request._RETRY_TOTAL", 0)
    monkeypatch.setitem(fake.surya_replies, "<doclang>", [(DOCLANG, reply)])
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), dpi=72)
    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="none",
                                  stream=stream, result_dir=directory))
    with pytest.raises(ConversionError, match=reason) as failure:
        convert(execution, lambda _: None)
    assert should_retry(failure.value) == (reply == "cut")
    if not stream:  # Docling kept a failed page. A disconnected stream instead aborts the entire batch.
        assert load_result(directory).manifest.status == "incomplete"


def test_doclang_never_shifts_a_good_crop_onto_a_failed_input(tmp_path, fake, monkeypatch):
    def fixed_crop(pages, numbers, dpi, **kwargs):
        return ocr.whole_pages(pages, numbers, dpi)

    monkeypatch.setattr(ocr, "cut_pages", fixed_crop)
    monkeypatch.setitem(fake.surya_replies, "<doclang>", [(DOCLANG, "cut"), (DOCLANG, usage(10, 25))])
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), mask(), dpi=72)
    execution = resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="auto",
                                  stream=True, result_dir=tmp_path / "result"))
    with pytest.raises(ConversionError, match="stream disconnected"):
        convert(execution, lambda _: None)


@pytest.mark.parametrize("extra", ["", "<text>Unlocated text</text>",
                                    '<picture><location value="1"/><location value="1"/>'
                                    '<location value="12"/><location value="12"/></picture>'],
                         ids=["located", "coarse", "also a picture"])
def test_hybrid_reads_an_unreadable_table_through_doclang(tmp_path, fake, monkeypatch, extra):
    from dataclasses import replace
    from kei_exp.transcription.types import PageRecord, Transcription

    # Only the native layout detector and the vLLM server are stand-ins. Run the crop through Docling and
    # publish the hybrid page: a missing location costs the crop its boxes, never its readable table.
    block = {"label": "Table", "bbox": [20, 20, 240, 150], "error": True, "html": "<table></table>"}
    native = PageRecord(page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                        stop=None, capped=False, payload={"blocks": [block]}, stats={}, markdown="", text="",
                        incomplete=None, source_page=1)
    monkeypatch.setattr(ocr.TRANSCRIBERS["native"], "transcribe", lambda *_: Transcription({}, [native]))
    monkeypatch.setattr(fake, "doclang", DOCLANG.replace("</doclang>", extra + "</doclang>"))
    pdf = binary_pdf(tmp_path / "scan.pdf", mask(), dpi=72)
    directory = tmp_path / "result"
    execution = replace(resolve(RunParams(pdf=pdf, model="granite_docling_v2_2b", url=fake.url, cut="none",
                                          result_dir=directory)), transcriber="hybrid", ocr_text=True, crop_dpi=144)
    if "<picture>" in extra:
        with pytest.raises(ocr.IncompleteConversionError, match="returned no table text"):
            convert(execution, lambda _: None)
        assert load_result(directory).manifest.status == "incomplete"
        return
    markdown = convert(execution, lambda _: None)
    page = load_result(directory, require_complete=True).pages[1]
    table, = [s for s in page.segments if "Anfora" in s.text]
    assert table.crop == 1 and "1924" in table.text and markdown.count("Anfora") == 1
    if extra:
        assert table.extent == "input" and "Unlocated text" in table.text
    else:
        assert table.extent == "block" and table.label == "Table"


def test_an_output_override_leaves_the_presets_pristine(fake):
    vlm_options(MODELS["nanonets_ocr2"], fake.url, 1200, max_output_tokens=128)
    assert vlm_options(MODELS["nanonets_ocr2"], fake.url, 1200).model_spec.max_new_tokens == 15000  # Presets stay pristine.
    vlm_options(MODELS["infinity_parser"], fake.url, 1200, max_output_tokens=128)
    spec = VLM_SPECS["infinity_parser"]
    assert spec.max_new_tokens == 16384  # The custom spec stays pristine too.


# --- The Surya adapter over a patched RecognitionPredictor ----------------------------------------------------------


def block(html: str, skipped: bool = False) -> dict:
    return {"html": html, "skipped": skipped, "error": False}


def page(*blocks) -> SimpleNamespace:
    return SimpleNamespace(model_dump=lambda mode: {"blocks": list(blocks)})


PAGE = page(block("<h2>Kreis Heide</h2>"), block("<p>Grüße: 76. Adorf.</p>"), block("<p>Figure</p>", skipped=True))
# The first crop continues a section: a page number and a paragraph before any heading, as on most pages.
LEAD = page(block("160"), block("<p>Cdorf/Stadt, G, 529. Ddorf, vS.</p>"))


@pytest.fixture
def predictor() -> Iterator[MagicMock]:
    """Surya's RecognitionPredictor patched out, answering LEAD for the first crop and PAGE for every other one until
    a test sets its own side_effect; the inference manager is patched too, so no server is contacted."""
    with patch("surya.recognition.RecognitionPredictor") as predictor, patch("kei_exp.transcription.surya._InferenceManager"):
        predictor.return_value.side_effect = lambda images: [LEAD if index == 0 else PAGE for index in range(len(images))]
        yield predictor


@pytest.fixture
def surya_argv(fake, scan_pdf, tmp_path) -> list[str]:
    """The CLI arguments of a Surya run over the scan, its Markdown and debug report under tmp_path."""
    return [str(scan_pdf), "--model", "surya", "--url", fake.url,
            "--output-dir", str(tmp_path / "surya"), "--debug-dir", str(tmp_path / "surya-debug")]


def test_surya_keeps_everything_before_the_first_heading(predictor, surya_argv, scan_pdf, tmp_path):
    assert exit_code(*surya_argv) is None
    # the knob Surya accepts now; the patched predictor streams nothing
    assert exit_code(*surya_argv, "--stream") is None
    # Everything before the first heading is kept: Docling's HTML backend would take it for page furniture.
    markdown = (tmp_path / "surya" / f"{scan_pdf.stem}.md").read_text(encoding="utf-8")
    assert markdown.startswith("160\n\nCdorf/Stadt, G, 529. Ddorf, vS.\n\n## Kreis Heide"), markdown[:120]


def test_surya_leaves_skipped_blocks_out_and_writes_the_debug_files(predictor, surya_argv, scan_pdf, tmp_path):
    assert exit_code(*surya_argv) is None
    markdown = (tmp_path / "surya" / f"{scan_pdf.stem}.md").read_text(encoding="utf-8")
    assert "## Kreis Heide" in markdown and "Grüße: 76. Adorf." in markdown and "Figure" not in markdown
    assert (tmp_path / "surya-debug" / "page-1.png").exists() and (tmp_path / "surya-debug" / "report.json").exists()


def test_surya_is_pointed_at_the_server(predictor, surya_argv, fake):
    assert exit_code(*surya_argv) is None
    from surya.settings import settings  # the adapter assigns Surya's settings after import
    assert settings.SURYA_INFERENCE_URL == fake.url.removesuffix("/chat/completions")
    assert settings.SURYA_INFERENCE_BACKEND == "vllm"


def test_surya_gets_the_four_column_crops_and_the_report_names_them(predictor, surya_argv, tmp_path):
    assert exit_code(*surya_argv) is None
    images = predictor.return_value.call_args.args[0]
    assert len(images) == 4 and all(800 < image.size[0] < 900 for image in images)  # column crops at 250 dpi
    report = json.loads((tmp_path / "surya-debug" / "report.json").read_text(encoding="utf-8"))
    assert [entry["region"]["kind"] for entry in report["pages"]] == ["column"] * 4
    assert report["transcriber"] == "surya" and report["status"] == "success" and report["prompt"] is None
    assert report["pages"][0]["region"]["ink"] > 0 and report["pages"][0]["output_tokens"] is None


def test_cut_none_hands_surya_the_whole_spread_at_192_dpi(predictor, surya_argv):
    assert exit_code(*surya_argv, "--cut", "none") is None
    images = predictor.return_value.call_args.args[0]
    assert len(images) == 1 and images[0].size[0] > 3000  # 192 dpi render of the whole spread


def test_a_one_page_range_still_yields_its_columns(predictor, surya_argv):
    assert exit_code(*surya_argv, "--pages", "1") is None
    assert len(predictor.return_value.call_args.args[0]) == 4  # the one-page range still yields its columns


@pytest.mark.parametrize("cut", [[], ["--cut", "none"]], ids=["auto", "none"])
def test_a_page_range_outside_the_document_is_refused_before_surya_runs(cut, predictor, surya_argv):
    # With whole pages the range is checked before Surya's loader, which would only assert.
    code = exit_code(*surya_argv, *cut, "--pages", "2-3")
    assert code == 1, f"Out-of-range pages accepted with {cut}"  # one-page document: the range is out of bounds
    assert not predictor.return_value.called  # Surya never ran


def test_a_surya_failure_is_refused(predictor, surya_argv):
    # Surya's own failures (an unreachable server, a model mismatch) are refused like any other bad run.
    predictor.return_value.side_effect = RuntimeError("Model mismatch at http://127.0.0.1:9/v1: expected 'x'")
    assert exit_code(*surya_argv) == 1, "A Surya failure was accepted"


def test_the_records_allowance_and_decoding_settings_are_pinned_at_every_run(predictor, surya_argv, monkeypatch):
    from surya.settings import settings  # the adapter assigns Surya's settings after import
    predictor.return_value.side_effect = lambda images: [PAGE] * len(images)
    # The record's four decoding settings are pinned at every run, whatever the environment left in them.
    monkeypatch.setattr(settings, "SURYA_GUIDED_LAYOUT", False)
    monkeypatch.setattr(settings, "SURYA_MAX_TOKENS_LAYOUT", 1)
    assert exit_code(*surya_argv) is None
    assert settings.SURYA_MAX_TOKENS_FULL_PAGE == 16384  # The record's allowance reaches Surya.
    assert (settings.SURYA_GUIDED_LAYOUT, settings.SURYA_FULLPAGE_REGEN, settings.SURYA_MAX_TOKENS_LAYOUT,
            settings.SURYA_MAX_TOKENS_BLOCK_CEILING) == (True, False, 3072, 8192)


def test_each_crop_is_converted_on_its_own(predictor, surya_argv, scan_pdf, tmp_path):
    # Each crop is converted on its own: two tagless blocks meeting at a crop boundary stay two paragraphs,
    # where one conversion of the joined HTML would have run them into one line ("160 161").
    first = [page(block("160")), page(block("161"))]
    predictor.return_value.side_effect = lambda images: first + [PAGE] * (len(images) - 2)
    assert exit_code(*surya_argv) is None
    markdown = (tmp_path / "surya" / f"{scan_pdf.stem}.md").read_text(encoding="utf-8")
    assert markdown.startswith("160\n\n161\n\n## Kreis Heide"), markdown[:80]


# --- Surya's real client against the fake server, with and without live progress -----------------------------------


def usage(input_tokens, output_tokens):
    return {"prompt_tokens": input_tokens, "completion_tokens": output_tokens,
            "total_tokens": (input_tokens or 0) + output_tokens}


REPLIES = {
    "usage-retry": [("<p>again</p>" * 200, usage(999, 9000)), ("kept retry answer", usage(11, 7))],
    "usage-zero": [("zero prompt answer", usage(0, 3))],
    "usage-missing": [("missing prompt answer", {"completion_tokens": 5, "total_tokens": 5})],
    "usage-lost": [("<p>again</p>" * 200, usage(888, 9000)), ("unreported final answer", None)],
}
# With a sink: a reply cut off before its finish reason is retried, and the first piece reaches the sink
# before the reply is complete (the server holds the rest until the sink has it, five seconds at most).
WITH_SINK = {"stream-cut": [("half an answer", "cut"), ("whole answer", usage(5, 2))],
             "stream-early": [("early answer", usage(4, 2))]}


class SuryaClient:
    """Surya's request/retry helpers over the real OpenAI client against the fake server, one 16 px page per prompt:
    the loop check streams even without a sink. A live sink sets the fake's token_seen on stream-early's first piece.
    Exercises the real OpenAI client and Surya request/retry helpers, not a fabricated BatchOutputItem."""

    def __init__(self, fake: FakeVllm) -> None:
        self.fake = fake
        self.events: list[dict] = []
        self.images = [Image.new("RGB", (16, 16), color)
                       for color in ["red", "green", "blue", "white", "black", "gray"]]

    def sink(self, event: dict) -> None:
        self.events.append(event)
        if event["type"] == "token" and event["page"] == 6:  # stream-early
            self.fake.token_seen.set()

    def generate(self, live) -> tuple[KeptOutputs, list]:
        """The manager and outputs of one pass, including the progress probes with a sink."""
        from openai import OpenAI
        from surya.inference.schema import BatchInputItem

        prompts = list(REPLIES) + (list(WITH_SINK) if live else [])
        self.fake.surya_replies.update({prompt: list(attempts)
                                        for prompt, attempts in {**REPLIES, **WITH_SINK}.items()})
        with OpenAI(base_url=self.fake.url.removesuffix("/chat/completions"), api_key="test") as client, \
                patch("kei_exp.transcription.surya.RETRY_BACKOFF", 0):
            backend = SimpleNamespace(_client=client, _client_parallel=lambda: 4,
                                      start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
            with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
                manager = KeptOutputs(_InferenceManager(live), self.images[:len(prompts)], live)
            outputs = manager.generate([
                BatchInputItem(image=image, prompt_type="high_accuracy_bbox", prompt=prompt, max_tokens=16384,
                               metadata={"page_idx": index})
                for index, (image, prompt) in enumerate(zip(self.images, prompts))
            ])
        return manager, outputs


@pytest.fixture
def surya_client(fake, monkeypatch) -> SuryaClient:
    """A client over the fake with its own scripted replies and stream-early hand-off, the fake's put back after."""
    monkeypatch.setattr(fake, "surya_replies", {})
    monkeypatch.setattr(fake, "token_seen", Event())
    monkeypatch.setattr(fake, "early_arrival", [])
    return SuryaClient(fake)


def test_the_kept_usage_logprobs_and_confidence_do_not_depend_on_the_stream_knob(surya_client):
    # Concurrent pages have different counts; a looping first attempt must not leak into the kept totals.
    # Reporting the stream to the sink must preserve the usage, logprobs and confidence.
    outputs = {}
    for live in [None, surya_client.sink]:
        manager, outputs[live is not None] = surya_client.generate(live)
        assert [(manager.kept(index).input_tokens, manager.kept(index).tokens) for index in range(4)] == [
            (11, 7), (0, 3), (None, 5), (None, 0),
        ], live
        # Both looping first attempts generated text and stay marked by original input, though a valid retry replaced
        # their usage; the broken stream before stream-cut's answer is a transport failure, not suspect text.
        assert manager.failed_text == {0, 3}, live
    assert (manager.kept(4).input_tokens, manager.kept(4).tokens) == (5, 2)
    quiet, live = outputs[False], outputs[True][:4]
    assert [o.raw for o in live] == [o.raw for o in quiet]
    assert [o.mean_token_prob for o in live] == [o.mean_token_prob for o in quiet] and quiet[1].mean_token_prob
    assert [o.logprobs for o in live] == [o.logprobs for o in quiet]


def test_the_sink_sees_every_attempt_and_the_first_piece_before_the_reply_is_complete(surya_client, fake):
    surya_client.generate(surya_client.sink)
    events = surya_client.events
    # One page_start per attempt, that attempt's tokens, one page_end after the retries; the sink had the first
    # piece of stream-early while the server was still holding the rest.

    def kinds(page):
        seen = [e["type"] for e in events if e.get("page") == page]
        return [kind for i, kind in enumerate(seen) if i == 0 or kind != seen[i - 1]]

    def text(page):
        return "".join(e["text"] for e in events if e["type"] == "token" and e["page"] == page)

    assert kinds(2) == ["page_start", "token", "page_end"], kinds(2)
    assert kinds(1) == kinds(5) == ["page_start", "token", "page_start", "token", "page_end"], (kinds(1), kinds(5))
    ends = {e["page"]: e for e in events if e["type"] == "page_end"}
    assert sorted(ends) == [1, 2, 3, 4, 5, 6] and [e["type"] for e in events].count("page_end") == 6
    assert {e["stop_reason"] for e in ends.values()} == {"end_of_sequence"} and ends[5]["output_tokens"] == 2
    assert text(2) == "zero prompt answer" and text(5) == "half an answerwhole answer", (text(2), text(5))
    assert fake.early_arrival == [True], fake.early_arrival


@pytest.mark.parametrize("live", [False, True])
def test_repeated_empty_artwork_stops_before_retry_and_reports_every_original_input(fake, monkeypatch, live):
    # Two regions on the same PDF page are separate inputs. Neither partial response may reach recognition,
    # and every concurrent request must finish before the coordinator can replace its images.
    from openai import OpenAI
    from surya.inference.schema import BatchInputItem

    figure = '<div data-bbox="0 0 1000 1000" data-label="Figure"><img/></div>'
    replies = {f"figure-loop-{n}": [(figure * 24, usage(50, 16384))] * 4 for n in range(2)}
    monkeypatch.setattr(fake, "surya_replies", replies)
    before = len(fake.requests)
    events = []
    with OpenAI(base_url=fake.url.removesuffix("/chat/completions"), api_key="test") as client, \
            Image.new("RGB", (16, 16)) as image:
        backend = SimpleNamespace(_client=client, _client_parallel=lambda: 2,
                                  start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
        with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
            manager = _InferenceManager(events.append if live else None)
        manager.artwork_count = 2
        batch = [BatchInputItem(image=image, prompt_type="high_accuracy_bbox", prompt=f"figure-loop-{n}",
                                max_tokens=16384, metadata={"page_idx": n}) for n in range(2)]
        with pytest.raises(ConversionError, match="context") as raised:
            manager.generate(batch)
    assert raised.value.ordinals == (1, 2)
    requests = fake.requests[before:]
    assert len(requests) == 2 and all(request["stream"] for request in requests)
    assert all(request["max_tokens"] == 16384 for request in requests)
    assert all(request["temperature"] == 0 and request["top_p"] == 0.1 for request in requests)
    if live:
        assert sorted(e["page"] for e in events if e["type"] == "page_end") == [1, 2]
        assert all(e["stop_reason"] == "error" for e in events if e["type"] == "page_end")


def test_the_scheduler_keeps_its_parallelism_full_and_returns_the_batch_in_order(monkeypatch):
    """A finished request's slot is refilled at once, never more than the backend's parallelism run together, the
    calling thread is asked before every refill, and the outputs keep batch order whatever order they finished in."""
    from surya.inference.backends import openai_client
    from surya.inference.schema import BatchInputItem

    lock, running, peak, finished, checks = Lock(), [0], [0], [], []

    def generate_one(item, *, client, **options):
        with lock:
            running[0] += 1
            peak[0] = max(peak[0], running[0])
        sleep(0.02 * (8 - item.metadata["page_idx"]))  # the first page is the slowest
        with lock:
            running[0] -= 1
            finished.append(item.metadata["page_idx"])
        client.finish_reason = "stop"
        return SimpleNamespace(raw=f"page {item.metadata['page_idx']}", token_count=2, error=False,
                               mean_token_prob=1.0, logprobs=None)
    monkeypatch.setattr(openai_client, "_generate_one", generate_one)
    backend = SimpleNamespace(_client=object(), _client_parallel=lambda: 3,
                              start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
    with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
        manager = _InferenceManager(check=lambda: checks.append(current_thread()))
    with Image.new("RGB", (16, 16)) as image:
        outputs = manager.generate([BatchInputItem(image=image, prompt_type="high_accuracy_bbox", prompt="p",
                                                   metadata={"page_idx": n}) for n in range(8)])
    assert [output.raw for output in outputs] == [f"page {n}" for n in range(8)] and finished != sorted(finished)
    assert peak[0] == 3 and len(finished) == 8
    assert 1 < len(checks) and set(checks) == {current_thread()}


# --- A generation that only repeats itself is closed early ----------------------------------------------------------


BLANK_ROW = "<tr>\n" + "<td></td>\n" * 10 + "</tr>\n"
LONG_LOOP = '<div data-bbox="0 0 1000 1000" data-label="Table"><table>' + BLANK_ROW * 150  # about 17,000 characters


@pytest.mark.parametrize("text,loops", [
    (LONG_LOOP, True),
    ("Summary\n" + " " * 6000, True),
    ("<p>x</p>" + ("a" * 249 + "b") * 25, True),       # the longest period Surya's own test looks for
    ("<p>x</p>" + ("a" * 250 + "b") * 25, False),
    ("<table>" + BLANK_ROW * 22, False),                # 22 blank rows, the longest run seen in a correct page
    ("<table>" + BLANK_ROW * 150 + "<tr><td>Total</td></tr>", False),
    ("".join(f"<tr><td>Address {n}</td></tr>" for n in range(900)), False),
])
def test_only_a_long_exact_repetition_at_the_end_is_a_loop_and_surya_calls_it_one_too(text, loops):
    from surya.inference.util import detect_repeat_token
    from surya.recognition import _detect_repeat_loop

    from kei_exp.transcription.surya import _ends_in_loop

    assert _ends_in_loop(text) is loops
    if loops:  # else Surya would accept the cut text instead of retrying it, then rebuilding the page
        assert detect_repeat_token(text) and _detect_repeat_loop(text)


@pytest.mark.parametrize("logprobs", [True, False])
def test_a_loop_is_closed_with_the_rest_unread_and_a_finished_reply_is_left_alone(logprobs):
    from kei_exp.transcription.surya import _collect_completion

    read = []

    def stream(finish_with_last=False):
        read.clear()
        for n in range(150):
            read.append(n)
            last = finish_with_last and n == 149
            yield SimpleNamespace(usage=usage(5, 900) if last else None, choices=[SimpleNamespace(
                delta=SimpleNamespace(content=BLANK_ROW), finish_reason="stop" if last else None,
                logprobs=SimpleNamespace(content=["one", "two"]) if logprobs else None)])

    stopped = _collect_completion(stream(), None, stop_loops=True)
    assert stopped.stopped_loop and stopped.choices[0].finish_reason == "length"
    assert 5000 <= len(stopped.choices[0].message.content) < 5600 and len(read) < 50
    assert stopped.usage.completion_tokens == len(read) * (2 if logprobs else 1)
    assert stopped.usage.prompt_tokens is None

    whole = _collect_completion(stream(finish_with_last=True), None)  # a caller that did not ask is not cut
    assert not whole.stopped_loop and len(read) == 150 and whole.choices[0].finish_reason == "stop"

    done = SimpleNamespace(usage=None, choices=[SimpleNamespace(
        delta=SimpleNamespace(content=LONG_LOOP), finish_reason="stop", logprobs=None)])
    assert not _collect_completion([done], None, stop_loops=True).stopped_loop  # complete already: nothing to save


@pytest.mark.parametrize("live", [False, True])
@pytest.mark.parametrize("prompt_type,name", [("high_accuracy_bbox", "full page"), ("block", "block")])
def test_a_stopped_loop_is_retried_and_is_truncated_when_every_attempt_loops(fake, monkeypatch, live, prompt_type,
                                                                             name):
    from openai import OpenAI
    from surya.inference.schema import BatchInputItem

    loop = (LONG_LOOP, usage(50, 16384), "length")
    monkeypatch.setattr(fake, "surya_replies", {"recovers": [loop, (html("Read"), usage(50, 9))], "loops": [loop] * 4})
    before, events = len(fake.requests), []
    with OpenAI(base_url=fake.url.removesuffix("/chat/completions"), api_key="test", max_retries=0) as client, \
            Image.new("RGB", (16, 16)) as first, Image.new("RGB", (16, 16)) as second:
        backend = SimpleNamespace(_client=client, _client_parallel=lambda: 2,
                                  start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
        with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
            manager = KeptOutputs(_InferenceManager(events.append if live else None), [first, second])
        manager.subset = [0, 1]  # the rebuilt pages a block request indexes into
        recovers, loops = manager.generate([
            BatchInputItem(image=image, prompt_type=prompt_type, prompt=prompt, max_tokens=16384,
                           metadata={"page_idx": n})
            for n, (image, prompt) in enumerate([(first, "recovers"), (second, "loops")])])
    requests = fake.requests[before:]
    assert len(requests) == 6
    attempts = [r for r in requests if r["messages"][0]["content"][1]["text"] == "loops"]
    assert len(attempts) == 4 and all(r["stream"] for r in attempts[:3])
    assert recovers.raw == html("Read") and manager.kept(0).capped is None and manager.kept(0).tokens == 9
    assert not loops.error and loops.raw == LONG_LOOP  # the last attempt has its full budget
    assert manager.kept(1).capped == f"{name} request's repetition loop"
    assert manager.kept(1).tokens == loops.token_count == 16384 and manager.kept(1).input_tokens == 50
    full_page = prompt_type == "high_accuracy_bbox"
    ends = {e["page"]: e["stop_reason"] for e in events if e["type"] == "page_end"}
    assert ends == ({1: "end_of_sequence", 2: "length"} if live and full_page else {})
    if live and full_page:
        starts = [i for i, event in enumerate(events) if event["type"] == "page_start" and event["page"] == 2]
        lengths = [sum(len(e["text"]) for e in events[a:b] if e["type"] == "token" and e["page"] == 2)
                   for a, b in zip(starts, starts[1:] + [len(events)])]
        assert len(lengths) == 4 and all(5000 <= n < len(LONG_LOOP) for n in lengths[:3])
        assert lengths[-1] == len(LONG_LOOP)


# --- The token guard: Surya's real RecognitionPredictor over a fake inference manager with canned outputs ----------


class FakeSurya:
    """Surya's real RecognitionPredictor runs against this fake inference manager with canned outputs, so the fallback
    renumbering, the layout batches and the skipped blocks are Surya's own. The wrapper compares every request with
    its own max_tokens: 16,384 for a full page, 3,072 for layout, count + 100 for a block."""

    def __init__(self, full_page, layout=(), block=(), input_by_request=()):
        self.canned = {"high_accuracy_bbox": dict(full_page), "layout": dict(layout), "block": dict(block)}
        self.pages, self.subset = {}, []  # id(page image) -> page index; fallback pages in layout-batch order
        self.input_by_request = dict(input_by_request)

    def generate(self, batch):
        from surya.inference.schema import BatchOutputItem
        if batch and batch[0].prompt_type == "layout":
            self.subset = []
        outputs = []
        for item in batch:
            if item.prompt_type == "high_accuracy_bbox":
                page = item.metadata["page_idx"]
                self.pages[id(item.image)] = page
            elif item.prompt_type == "layout":
                page = self.pages[id(item.image)]
                self.subset.append(page)
            else:
                page = self.subset[item.metadata["page_idx"]]
            raw, tokens, *error = self.canned[item.prompt_type][page]
            outputs.append(BatchOutputItem(raw=raw, token_count=tokens, error=bool(error and error[0]),
                                           metadata={**item.metadata, "input_tokens":
                                                     self.input_by_request.get((item.prompt_type, page))}))
        return outputs


def html(text: str) -> str:
    return f'<div data-bbox="0 0 1000 1000" data-label="Text"><p>{text}</p></div>'


LOOP = "<p>again</p>" * 200  # a repetition loop: Surya rejects it and rebuilds the page from layout and blocks
LAYOUT = json.dumps([{"label": "Text", "bbox": "0 0 1000 1000", "count": 1000}])  # block budget: 1100 tokens
PICTURE = json.dumps([{"label": "Image", "bbox": "0 0 1000 1000", "count": 0}])   # nothing to OCR: no block
CLEAN = {index: (html("abcd"[index]), 3000) for index in range(4)}
BIG = json.dumps([{"label": "Text", "bbox": "0 0 1000 1000", "count": 9000}])
MIXED = json.dumps([{"label": "Image", "bbox": "0 0 1000 300", "count": 0},
                    {"label": "Text", "bbox": "0 300 1000 1000", "count": 1000}])
INPUTS = {("high_accuracy_bbox", index): 900 + index for index in range(4)}
INPUTS.update({("layout", 1): 20, ("block", 1): 30, ("layout", 3): 40, ("block", 3): 60})


@pytest.fixture
def guard(fake, scan_pdf, tmp_path):
    """convert() over the scan with a FakeSurya of canned outputs: the refusal's message (None when the run was
    accepted) and the page_stats events by crop; the debug report lands under tmp_path / surya-guard."""
    def run(full_page, layout_by_page=(), block_by_page=(), input_by_request=(), **params):
        manager = FakeSurya(full_page, layout_by_page, block_by_page, input_by_request)
        with patch("kei_exp.transcription.surya._InferenceManager", return_value=manager):
            events = []
            try:
                convert(resolve(RunParams(pdf=scan_pdf, model="surya", url=fake.url,
                                          debug_dir=tmp_path / "surya-guard", **params)), emit=events.append)
            except ConversionError as error:
                message = str(error)
            else:
                message = None
        stats = {event["crop"]: event for event in events if event["type"] == "page_stats"}
        return message, stats
    return run


def test_a_capped_full_page_is_named_and_a_rebuilt_pages_blocks_are_not_mistaken_for_it(guard):
    # Page 1 keeps a capped full-page output while page 2 loops and is rebuilt: the rebuilt page's block requests
    # are numbered within the fallback subset and must not be mistaken for page 1's.
    message, stats = guard({**CLEAN, 0: (html("a"), 16384), 1: (LOOP, 16384)}, {1: (LAYOUT, 500)},
                           {1: ("<p>b</p>", 200)})
    assert message and re.search(
        r"\bpage 1 \(source page 1, region 0\) stopped at its full page request's 16384-token cap", message), message
    assert "page 2" not in message and stats[1]["capped"] and stats[1]["output_tokens"] == 16384, (message, stats[1])
    assert not stats[2]["capped"] and stats[2]["output_tokens"] == 700 and stats[2]["blocks"] == 1, stats[2]
    assert not stats[3]["capped"] and stats[3]["output_tokens"] == 3000, stats[3]


def test_a_rebuilt_page_with_nothing_to_ocr_makes_no_block_request(guard):
    # A rebuilt page whose layout holds nothing to OCR makes no block request; its discarded loop must not count.
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: (PICTURE, 500)})
    assert message is None and not stats[2]["capped"] and stats[2]["output_tokens"] == 500, (message, stats[2])
    assert stats[2]["blocks"] == 1 and stats[2]["skipped"] == 1, stats[2]


def test_a_capped_layout_request_truncates_the_rebuilt_page(guard):
    # A capped layout request or a capped block request truncates the rebuilt page, and the error says which.
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: (LAYOUT, 3072)}, {1: ("<p>b</p>", 200)})
    assert message and re.search(
        r"\bpage 2 \(source page 1, region 1\) stopped at its layout request's 3072-token cap", message), message
    assert stats[2]["capped"] and stats[2]["output_tokens"] == 3272 and not stats[1]["capped"], stats


def test_a_capped_block_request_truncates_the_rebuilt_page_and_the_report_says_so(guard, tmp_path):
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: (LAYOUT, 500)}, {1: ("<p>b</p>", 1100)})
    assert message and re.search(r"\bpage 2\b.* stopped at its block request's 1100-token estimate", message), message
    assert stats[2]["capped"] and stats[2]["output_tokens"] == 1600, stats[2]
    report = json.loads((tmp_path / "surya-guard" / "report.json").read_text(encoding="utf-8"))
    assert report["pages"][1]["output_tokens"] == 1600 and report["pages"][1]["capped"] and not report["pages"][0]["capped"]


def test_a_block_beyond_suryas_ceiling_is_capped_at_the_ceiling(guard):
    # A block whose estimate exceeds Surya's ceiling is capped at the ceiling, which a setting can raise.
    message, _ = guard({**CLEAN, 1: (LOOP, 16384)}, {1: (BIG, 500)}, {1: ("<p>b</p>", 8192)})
    assert message and re.search(r"\bpage 2\b.* stopped at its block request's 8192-token ceiling", message), message


def test_two_rebuilt_pages_index_the_fallback_subset_and_skip_the_picture(guard):
    # Two rebuilt pages, the first with a picture before its text block: block requests index the fallback
    # subset and skip the picture, and every token lands on its own page.
    message, stats = guard({**CLEAN, 1: (LOOP, 16384), 3: (LOOP, 16384)}, {1: (MIXED, 400), 3: (LAYOUT, 600)},
                           {1: ("<p>b</p>", 150), 3: ("<p>d</p>", 250)})
    assert message is None, message
    assert (stats[2]["output_tokens"], stats[2]["blocks"], stats[2]["skipped"]) == (550, 2, 1), stats[2]
    assert (stats[4]["output_tokens"], stats[4]["blocks"], stats[4]["skipped"]) == (850, 1, 0), stats[4]
    assert stats[1]["output_tokens"] == 3000 and stats[3]["output_tokens"] == 3000, stats


def test_input_usage_follows_the_kept_output_attribution(guard, tmp_path):
    # Input usage follows the same kept-output attribution, not the discarded full-page requests.
    message, stats = guard({**CLEAN, 1: (LOOP, 16384), 3: (LOOP, 16384)}, {1: (MIXED, 400), 3: (LAYOUT, 600)},
                           {1: ("<p>b</p>", 150), 3: ("<p>d</p>", 250)}, input_by_request=INPUTS)
    assert message is None and [stats[n]["input_tokens"] for n in range(1, 5)] == [900, 50, 902, 100]
    report = json.loads((tmp_path / "surya-guard" / "report.json").read_text(encoding="utf-8"))
    assert report["tokens"]["input"] == 1952


def test_a_partial_input_count_is_never_presented_as_a_total(guard):
    inputs = {key: value for key, value in INPUTS.items() if key != ("block", 1)}
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: (LAYOUT, 500)}, {1: ("<p>b</p>", 200)},
                           input_by_request=inputs)
    assert message is None and stats[2]["input_tokens"] is None  # never present a partial page count as total


def test_a_rebuilt_page_whose_layout_request_failed_is_refused_as_empty(guard):
    # A rebuilt page whose layout request fails, or answers nonsense, comes back with no blocks at all: that is
    # content lost, not a blank page, and the run is refused naming it.
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: ("", 0, True)})
    assert message and re.search(r"\bpage 2 \(source page 1, region 1\) came back empty", message), message
    assert stats[2]["blocks"] == 0 and not stats[2]["capped"], stats[2]


def test_a_rebuilt_page_whose_layout_answered_nonsense_is_refused_as_empty(guard):
    message, stats = guard({**CLEAN, 1: (LOOP, 16384)}, {1: ("no layout here", 50)})
    assert message and re.search(r"\bpage 2\b.* came back empty", message) and stats[2]["blocks"] == 0, (message, stats[2])


def test_without_cuts_pages_are_numbered_within_the_range_and_the_advice_closes_the_refusal(guard):
    # Without cuts, pages are numbered within the selected range; the message keeps the source page.
    message, _ = guard({0: (html("a"), 16384)}, cut="none", pages=(1, 1))
    assert message and re.search(r"\bpage 1 \(source page 1\) stopped at its full page request", message), message
    assert message and message.endswith("(see the debug report)"), message  # the advice closes every refusal


def test_where_names_the_source_page_within_a_range():
    assert where(None, (10, 12), 2) == "page 2 (source page 11)" and where(None, None, 3) == "page 3"


# --- The CLI's refusals --------------------------------------------------------------------------------------------


@pytest.mark.parametrize("flags", [["--model", "surya", "--max-image-size", "800"],
                                   ["--max-output-tokens", "0"],
                                   ["--model", "unknown"]],
                         ids=["surya-max-image-size", "zero-output-tokens", "unknown-model"])
def test_invalid_cli_flags_are_refused(flags, fake, scan_pdf, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)  # the default output directory is scratch/MODEL, relative to here; never reached
    flags = [flag.format(url=fake.url) for flag in flags]
    assert exit_code(str(scan_pdf), *flags) == 2, f"Invalid CLI flags accepted: {flags}"


@pytest.mark.parametrize("crossing", ["", "<p>Mixed native and artwork text</p>",
                                      "<table><tr><td>Mixed table text</td></tr></table>"])
def test_recovered_artwork_drops_only_disjoint_blocks_and_refuses_mixed_text(fake, digital_pdf, crossing):
    from dataclasses import replace
    from surya.recognition.schema import BlockOCRResult, PageOCRResult
    from kei_exp.geometry import CropTransform
    from kei_exp.regions import Region
    from kei_exp.transcription.surya import SuryaOcr
    from kei_exp.transcription.types import OcrRegion

    execution = replace(resolve(RunParams(pdf=digital_pdf)), transcriber="hybrid", model="surya", url=fake.url,
                        ocr_regions=(OcrRegion(1, (24, 24, 76, 76)),))
    def result(label, box, html, *, skipped=False):
        x0, y0, x1, y1 = box
        return BlockOCRResult(label=label, polygon=[[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
                              reading_order=0, html=html, skipped=skipped)

    blocks = [result("Text", (0, 0, 200, 200), "<p>Neighbouring native paragraph</p>"),
              result("Text", (300, 300, 500, 500), "<p>Inside artwork</p>"),
              result("Picture", (0, 0, 1000, 1000), "", skipped=True)]
    if crossing:
        blocks.append(result("Table" if "<table>" in crossing else "Text", (100, 100, 500, 500), crossing))
    page = PageOCRResult(blocks=blocks, image_bbox=[0, 0, 1000, 1000])
    with Image.new("RGB", (1000, 1000)) as image, \
            patch("kei_exp.transcription.surya._InferenceManager", return_value=FakeSurya({})), \
            patch("surya.recognition.RecognitionPredictor", return_value=lambda images: [page]):
        crop = (1, Region("figure", (0, 0, 100, 100), 0, 1, CropTransform(0, 0, .1, .1, None)), image)
        outcome = SuryaOcr().transcribe(execution, [crop], lambda _: None)
        record, = outcome.pages
        assert record.image is image and record.payload["image_bbox"] == [0, 0, 1000, 1000]
        assert record.region["bbox"] == (0, 0, 100, 100)
        assert "Neighbouring" not in record.text and "Inside artwork" in record.text
        assert len(record.payload["blocks"]) == 2 + bool(crossing)
        assert bool(record.incomplete) == bool(crossing)
        if crossing:
            assert "ownership is ambiguous" in record.incomplete
            assert "Mixed" in record.text, "mixed text must remain available for diagnostics"


@pytest.mark.parametrize("case", ["text-before-figures", "different-picture-boxes", "repeated-table-rows",
                                  "scan", "native-text-replacement", "layout-block"])
def test_artwork_recovery_does_not_replace_existing_text_table_scan_or_block_retries(fake, monkeypatch, case):
    from openai import OpenAI
    from surya.inference.schema import BatchInputItem

    figure = '<div data-bbox="0 0 1000 1000" data-label="Figure"><img/></div>'
    text = figure * 24
    if case == "text-before-figures":
        text = html("Visible source text") + text
    elif case == "different-picture-boxes":
        text = (figure + figure.replace("0 0 1000 1000", "0 0 500 500")) * 24
    elif case == "repeated-table-rows":
        text = '<div data-bbox="0 0 1000 1000" data-label="Table"><table>' + '<tr><td>1</td></tr>' * 80 + '</table></div>'
    monkeypatch.setattr(fake, "surya_replies", {case: [(text, usage(50, 16000))] * 4})
    before = len(fake.requests)
    with OpenAI(base_url=fake.url.removesuffix("/chat/completions"), api_key="test") as client, \
            Image.new("RGB", (16, 16)) as image:
        backend = SimpleNamespace(_client=client, _client_parallel=lambda: 1,
                                  start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
        with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
            manager = _InferenceManager(artwork_count=0 if case == "scan" else 1)
        output, = manager.generate([BatchInputItem(image=image, prompt_type="block" if case == "layout-block"
                                                   else "high_accuracy_bbox", prompt=case, max_tokens=16384,
                                                   metadata={"page_idx": 1 if case == "native-text-replacement" else 0})])
    assert output.raw == text and not output.error
    assert len(fake.requests[before:]) >= 1
    assert not output.metadata["artwork_context"]


@pytest.mark.parametrize("tail,closing", [
    ('<div data-bbox="0 0 1000 1000" data-label="Text"><p>Real map label', '</p></div>'),
    ('<div data-bbox="0 0 1000 1000" data-label="Table"><table><tr><td>Real table cell', '</td></tr></table></div>'),
    ('<div data-bbox="0 0 1000 1000" data-label="Text">', '<p>Real map label</p></div>'),
    ('<div data-bbox="0 0 1000 1000" data-label="', 'Text"><p>Real map label</p></div>'),
])
def test_artwork_loop_detection_does_not_discard_a_trailing_unfinished_block(tail, closing):
    from kei_exp.transcription.surya import _collect_completion

    figures = '<div data-bbox="0 0 1000 1000" data-label="Figure"><img/></div>' * 24
    def chunk(text, finish=None):
        return SimpleNamespace(usage=None, choices=[SimpleNamespace(delta=SimpleNamespace(content=text),
                                                                   logprobs=None, finish_reason=finish)])
    response = _collect_completion([chunk(figures + tail), chunk(closing, "stop")], None, watch_artwork=True)
    assert not response.figure_loop
    assert response.choices[0].message.content == figures + tail + closing


# --- The empty-retry guard: SuryaOcr over Surya's real predictor and client against the fake server -----------------


def picture(box="0 0 1000 1000", inner="<img/>") -> str:
    return f'<div data-bbox="{box}" data-label="Image">{inner}</div>'


def inked(colour, size) -> Image.Image:
    """A synthetic input the fake routes by its top-left colour, ruled below that corner so Surya does not drop its
    text blocks as blank (Surya takes a uniform colour for blank)."""
    image = Image.new("RGB", size, colour)
    for y in range(size[1] // 10, size[1], 6):
        image.paste((0, 0, 0), (0, y, size[0], y + 2))
    return image


SUSPECT = html("Repeated heading") * 40  # text that loops, as a failed generation of real or hallucinated text does


def transcribe_over_fake(fake, monkeypatch, execution, crops, replies):
    """SuryaOcr.transcribe through Surya's real RecognitionPredictor, inference retries and OpenAI client, the fake
    answering each input by its colour: concurrent inputs, the SDK's own prompts and its layout/block fallback."""
    from openai import OpenAI
    from kei_exp.transcription.surya import SuryaOcr

    monkeypatch.setattr(fake, "surya_replies", {colour: list(attempts) for colour, attempts in replies.items()})
    events = []
    with OpenAI(base_url=fake.url.removesuffix("/chat/completions"), api_key="test", max_retries=0) as client, \
            patch("kei_exp.transcription.surya.RETRY_BACKOFF", 0):
        backend = SimpleNamespace(_client=client, _client_parallel=lambda: 4,
                                  start=lambda: SimpleNamespace(model_name=MODELS["surya"].repo))
        with patch("surya.inference.SuryaInferenceManager", return_value=SimpleNamespace(backend=backend)):
            outcome = SuryaOcr().transcribe(execution, crops, events.append)
    assert not any(fake.surya_replies.values()), fake.surya_replies  # every scripted attempt was asked for
    return outcome


@pytest.mark.parametrize("stream", [False, True])
def test_repeated_blank_rows_do_not_hide_a_later_total(fake, monkeypatch, digital_pdf, tmp_path, stream):
    from kei_exp.geometry import CropTransform
    from kei_exp.regions import Region
    from tests.helpers.synthetic import execution

    text = ('<div data-bbox="0 0 1000 1000" data-label="Table"><table>' + BLANK_ROW * 80
            + '<tr><td colspan="10">Total 1234 for all the transactions in the previous fiscal year</td></tr>'
            + '</table></div>')
    colour = (70, 120, 60)
    crop = (1, Region("column", (0, 0, 100, 100), 0, 1, CropTransform(0, 0, 1, 1, None)),
            inked(colour, (100, 100)))
    made = execution(digital_pdf, tmp_path, url=fake.url, stream=stream)
    before = len(fake.requests)
    outcome = transcribe_over_fake(fake, monkeypatch, made, [crop], {colour: [(text, usage(10, 3700), "stop")] * 4})
    assert len(fake.requests[before:]) == 4  # no layout fallback
    page, = outcome.pages
    assert "Total 1234" in page.text and page.incomplete is None and not page.capped
    assert page.output_tokens == 3700


@pytest.mark.parametrize("stage", ["full page", "layout", "block"])
def test_a_length_finish_without_usage_marks_the_kept_output_incomplete(
        fake, monkeypatch, digital_pdf, tmp_path, stage):
    from kei_exp.geometry import CropTransform
    from kei_exp.regions import Region
    from tests.helpers.synthetic import execution

    colour = (70, 120, 60)
    crop = (1, Region("column", (0, 0, 100, 100), 0, 1, CropTransform(0, 0, 1, 1, None)),
            inked(colour, (100, 100)))
    replies = [(html("Partial"), None, "length")]
    if stage != "full page":
        replies = [(LOOP, usage(10, 1000), "stop")] * 4 + [
            (LAYOUT, None, "length") if stage == "layout" else (LAYOUT, usage(10, 100), "stop"),
            ("<p>Partial</p>", None, "length") if stage == "block" else ("<p>Partial</p>", usage(10, 5), "stop"),
        ]
    made = execution(digital_pdf, tmp_path, url=fake.url, stream=False)
    outcome = transcribe_over_fake(fake, monkeypatch, made, [crop], {colour: replies})
    page, = outcome.pages
    assert page.text == "Partial" and page.capped and page.incomplete
    assert f"{stage} request" in page.incomplete and "length" in page.incomplete


@pytest.mark.parametrize("stream", [False, True])
def test_an_empty_recognition_after_suspect_text_is_incomplete_and_its_siblings_are_not(
        fake, monkeypatch, digital_pdf, tmp_path, stream):
    from kei_exp.result import Input, Inventory, Source, write_result
    from kei_exp.geometry import CropTransform
    from kei_exp.regions import Region
    from tests.helpers.synthetic import NOMINAL, execution as made

    cases = {  # by input ordinal: (colour, attempts)
        1: ((200, 40, 40), [(html("Healthy title"), usage(10, 5), "stop")]),
        # The captured shape: two capped loops of text, then a normal stop with nothing but an empty picture.
        2: ((40, 200, 40), [(SUSPECT, usage(10, 16384), "length")] * 2 + [(picture(), usage(10, 25), "stop")]),
        # Each trigger alone: a loop that stops normally; text cut at the budget without any loop. A textless photograph
        # whose first reading hallucinated prose is refused the same way: the policy cannot tell it from loss.
        3: ((40, 40, 200), [(SUSPECT, usage(10, 300), "stop"), (picture(), usage(10, 25), "stop")]),
        4: ((200, 200, 40), [(picture(inner="<p>Caption cut off</p>"), usage(10, 900), "length")]),
        # A transport failure carries no text: the empty picture after it is a legitimate empty reading.
        5: ((200, 40, 200), [("", "error"), (picture(), usage(10, 25), "stop")]),
        # A suspect page rebuilt from layout and blocks, as the second input of the fallback subset is not.
        6: ((40, 200, 200), [(SUSPECT, usage(900, 16384), "length")] * 4 + [
            (LAYOUT, usage(20, 500), "stop"), ("<p>Recovered paragraph</p>", usage(30, 200), "stop")]),
        # Text the budget cut keeps its existing cap refusal and gains no other reason.
        7: ((120, 120, 120), [(html("Long page"), usage(10, 16384), "length")]),
        # Rebuilt from a layout holding only a picture: the layout replaces the usage, not the suspicion.
        8: ((160, 90, 40), [(SUSPECT, usage(900, 16384), "length")] * 4 + [(PICTURE, usage(20, 500), "stop")]),
    }
    crops = [(1 if ordinal <= 4 else 2, Region("column", (50.0 * ordinal, 100.0, 50.0 * ordinal + 100 * NOMINAL,
                                                         100.0 + 100 * NOMINAL), ordinal, 0.5,
                                                  CropTransform(50.0 * ordinal, 100.0, NOMINAL, NOMINAL, None)),
              inked(colour, (100, 100))) for ordinal, (colour, _) in cases.items()]
    execution = made(digital_pdf, tmp_path, url=fake.url, stream=stream, pages=(1, 2))
    outcome = transcribe_over_fake(fake, monkeypatch, execution, crops,
                                   {colour: attempts for colour, attempts in cases.values()})

    unresolved = "empty recognition remains unresolved after an unreliable text-bearing generation"
    records = {record.page: record for record in outcome.pages}
    assert records[1].text == "Healthy title" and records[1].incomplete is None
    for ordinal in (2, 3, 4, 8):
        prefix = f"page {ordinal} (source page {crops[ordinal - 1][0]}, region {ordinal})"
        reason = f"{prefix}: {unresolved}"
        if ordinal == 4:
            reason += f"; {prefix} stopped at its full page request's reported length limit"
        assert records[ordinal].text == "" and records[ordinal].incomplete == reason, ordinal
        assert "Repeated" not in records[ordinal].text and "Caption" not in records[ordinal].text  # never promoted
    assert records[5].text == "" and records[5].incomplete is None
    assert records[6].text == "Recovered paragraph" and records[6].incomplete is None
    assert (records[6].input_tokens, records[6].output_tokens, records[6].capped) == (50, 700, False)
    assert (records[2].output_tokens, records[2].capped) == (25, False)  # the kept, final output's usage
    assert (records[8].input_tokens, records[8].output_tokens, records[8].capped) == (20, 500, False)
    assert records[7].incomplete == "page 7 (source page 2, region 7) stopped at its full page request's 16384-token cap"
    assert outcome.incomplete and outcome.incomplete.endswith(ADVICE) and "could not be confirmed" in ADVICE

    inventory = Inventory([1, 2], [Input(ordinal, page, 0, (page, region, image.size))
                                   for ordinal, (page, region, image) in enumerate(crops, 1)], None)
    written = write_result(outcome, execution, inventory, Source.of(execution), ingest_digest=None,
                           directory=tmp_path / "result")
    loaded = load_result(tmp_path / "result")
    assert written.status == loaded.manifest.status == "incomplete" and unresolved in loaded.manifest.incomplete
    assert not loaded.pages[1].complete and "Healthy title" in [segment.text for segment in loaded.pages[1].segments]
    assert "Recovered paragraph" in [segment.text for segment in loaded.pages[2].segments]

    # A fresh transcription of the same inputs, all answered cleanly, inherits nothing from this one.
    clean = transcribe_over_fake(fake, monkeypatch, execution, crops,
                                 {colour: [(picture(), usage(10, 25), "stop")] for colour, _ in cases.values()})
    assert clean.incomplete is None and all(record.incomplete is None for record in clean.pages)


@pytest.mark.parametrize("final,accepted", [
    # The suspect loop repeated the neighbour's text; the final reading holds that neighbour and a textless picture,
    # and ownership rightly drops the neighbour: the empty target is accepted. This is also the guard's limit: had
    # the target's own text been lost while the neighbour's survived, the same reading would pass.
    (html("Neighbouring native paragraph").replace("0 0 1000 1000", "0 0 200 200") + picture(), True),
    (picture(), False),  # nothing at all in the expanded input's final reading: no blanket artwork exemption
], ids=["neighbour-and-picture", "entirely-empty"])
def test_the_guard_reads_recovered_artwork_before_ownership_filtering(fake, monkeypatch, digital_pdf, final, accepted):
    from dataclasses import replace
    from kei_exp.geometry import CropTransform
    from kei_exp.regions import Region
    from kei_exp.transcription.types import OcrRegion

    execution = replace(resolve(RunParams(pdf=digital_pdf)), transcriber="hybrid", model="surya", url=fake.url,
                        ocr_regions=(OcrRegion(1, (24, 24, 76, 76)),))
    colour = (90, 60, 30)
    crop = (1, Region("figure", (0, 0, 100, 100), 0, 1, CropTransform(0, 0, .1, .1, None)),
            inked(colour, (1000, 1000)))
    suspect = html("Neighbouring native paragraph") * 40
    outcome = transcribe_over_fake(fake, monkeypatch, execution, [crop], {colour: [
        (suspect, usage(10, 16384), "length"), (final, usage(10, 40), "stop")]})
    record, = outcome.pages
    assert record.text == "" and "Neighbouring" not in record.text
    if accepted:
        assert record.incomplete is None and outcome.incomplete is None
        assert len(record.payload["blocks"]) == 1  # the neighbour was recognised, then dropped as not the target's
    else:
        assert record.incomplete and "empty recognition remains unresolved" in record.incomplete
