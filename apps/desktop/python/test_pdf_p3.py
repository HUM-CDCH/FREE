"""Priority 3 PDF/OCR pipeline parity unit tests for apps/desktop/python/pdf.py."""
from __future__ import annotations

import io
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pypdfium2 as pdfium
import pytest
from PIL import Image, ImageDraw

DESKTOP_ROOT = Path(__file__).resolve().parents[1]
PARSING_SRC = DESKTOP_ROOT.parent / "parsing_service" / "src"
PARSING_TESTS = DESKTOP_ROOT.parent / "parsing_service" / "tests"
for entry in (str(DESKTOP_ROOT / "python"), str(PARSING_SRC), str(PARSING_TESTS)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

os.environ["FREE_DESKTOP"] = "1"

_network_events: list[str] = []


def _audit_no_network(event, _args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.gethostbyname"):
        _network_events.append(event)
        raise AssertionError(f"unexpected network call: {event}")


sys.addaudithook(_audit_no_network)

import pdf  # noqa: E402
import torch  # noqa: E402
from docling.datamodel.base_models import ConversionStatus  # noqa: E402
from docling.datamodel.pipeline_options import LayoutObjectDetectionOptions, PdfPipelineOptions  # noqa: E402
from docling_core.types.doc import (  # noqa: E402
    BoundingBox,
    CoordOrigin,
    DocItemLabel,
    DoclingDocument,
    ProvenanceItem,
    Size,
)
from transformers import AutoModelForImageTextToText, AutoProcessor, TokenizersBackend  # noqa: E402

from kei_exp import weights  # noqa: E402
from kei_exp.canonical import sha256_file  # noqa: E402
from kei_exp.cut import CutError  # noqa: E402
from kei_exp.kie.passages import project  # noqa: E402
from kei_exp.pagefile import load_result  # noqa: E402
from kei_exp.pages import BookPages  # noqa: E402
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, Region  # noqa: E402
from kei_exp.transcription.types import TEXT_RULES, ConversionError, OcrRegion, PageRecord, Transcription  # noqa: E402
from helpers.pdfs import binary_pdf, text_pdf  # noqa: E402


class _FakeBatch(dict):
    @property
    def input_ids(self):
        return self["input_ids"]

    def to(self, *_args, **_kwargs):
        return self


def _make_local_weights(base: Path, *, include_tables: bool = False) -> tuple[dict, dict[str, Path]]:
    root = base / "models"
    local = {"root": str(root), "models": {}}
    folders: dict[str, Path] = {}
    cfg = LayoutObjectDetectionOptions.from_preset(DEFAULT_LAYOUT_MODEL)
    layout_repo = cfg.model_spec.get_engine_config(cfg.engine_options.engine_type).repo_id
    for kind, repo, files, rev in (
        ("layout", layout_repo, weights._LAYOUT_FILES, "a" * 40),
        ("ocr", pdf.REPO, pdf.OCR_FILES, "b" * 40),
        ("surya", pdf.SURYA_REPO, pdf.SURYA_FILES, "c" * 40),
    ):
        folder = root / rev / repo.replace("/", "--")
        folder.mkdir(parents=True)
        checks = []
        for name in files:
            target = folder / name
            target.write_bytes(b"synthetic")
            checks.append({"name": name, "size": 9, "sha256": sha256_file(target)})
        local["models"][kind] = {"repo": repo, "revision": rev, "files": checks}
        folders[kind] = folder
    if include_tables:
        table_root = folders["layout"].parent / weights.TableStructureModel._model_repo_folder
        for rel in weights._TABLE_FILES:
            target = table_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"table-weights")
    return local, folders


def _make_scan_pdf(path: Path, page_count: int = 1, *, size: tuple[int, int] = (595, 842)) -> Path:
    images = []
    for index in range(page_count):
        img = Image.new("RGB", size, "white")
        draw = ImageDraw.Draw(img)
        # Draw high-contrast horizontal ink bars (realistic scanned text lines, never uniform solid fill).
        for y in range(80, 260, 14):
            draw.rectangle((60, y, size[0] - 60, y + 6), fill="black")
        for y in range(320, 480 + (index * 10), 14):
            draw.rectangle((60, y, size[0] - 60, y + 6), fill="black")
        images.append(img)
    images[0].save(path, "PDF", resolution=72, save_all=True, append_images=images[1:])
    for img in images:
        img.close()
    return path


def _make_spread_bilevel_pdf(path: Path) -> Path:
    # 1-bit spread with ink on left and right pages and a dark binding shadow at center (x=295..305).
    width, height = 600, 400
    ink = np.zeros((height, width), dtype=bool)
    ink[60:340, 40:250] = True     # left page content
    ink[60:340, 350:560] = True    # right page content
    ink[20:380, 296:304] = True    # dark binding shadow in center search window [0.40, 0.60]
    return binary_pdf(path, ink)


def _make_hybrid_pdf(path: Path, base: Path) -> Path:
    from pypdf import PdfReader, PdfWriter

    text_only = base / "hybrid_text.pdf"
    text_pdf(text_only, [["Native heading above figure"]], size=(595, 842))
    img = Image.new("RGB", (300, 300), "white")
    ImageDraw.Draw(img).rectangle((20, 20, 280, 280), fill="black")
    art_buf = io.BytesIO()
    img.save(art_buf, format="PDF", resolution=72)
    art_buf.seek(0)
    img.close()

    writer = PdfWriter()
    writer.add_page(PdfReader(text_only).pages[0])
    writer.pages[0].merge_transformed_page(PdfReader(art_buf).pages[0], (1, 0, 0, 1, 72, 300))
    with path.open("wb") as handle:
        writer.write(handle)
    return path


def _make_surya_mocks(responder):
    calls: list[dict] = []

    class FakeProcessor:
        _responses: dict[int, str] = {}

        @classmethod
        def from_pretrained(cls, _path, **kwargs):
            assert kwargs.get("local_files_only") is True
            assert kwargs.get("trust_remote_code") is False
            return cls()

        def apply_chat_template(self, messages, **_kwargs):
            return messages[0]["content"][1]["text"]

        def __call__(self, *, text, images, return_tensors):
            assert return_tensors == "pt"
            calls.append({"prompt": text[0], "image_size": images[0].size, "image": images[0].copy()})
            idx = len(calls) - 1
            return _FakeBatch(input_ids=torch.tensor([[idx, 1, 2]], dtype=torch.long))

        def batch_decode(self, tokens, *, skip_special_tokens=True):
            assert skip_special_tokens is True
            idx = int(tokens[0, 0].item())
            return [self._responses[idx]]

    class FakeModel:
        @classmethod
        def from_pretrained(cls, _path, **kwargs):
            assert kwargs.get("local_files_only") is True
            assert kwargs.get("trust_remote_code") is False
            assert kwargs.get("use_safetensors") is True
            return cls()

        def to(self, _device):
            return self

        def eval(self):
            return self

        def generate(self, **kwargs):
            idx = int(kwargs["input_ids"][0, 0].item())
            call = calls[idx]
            gen_meta = {
                "do_sample": kwargs.get("do_sample"),
                "temperature": kwargs.get("temperature"),
                "top_p": kwargs.get("top_p"),
                "max_new_tokens": kwargs.get("max_new_tokens"),
            }
            call["gen"] = gen_meta
            text, out_len = responder(idx, call["prompt"], call["image"], gen_meta)
            FakeProcessor._responses[idx] = text
            out_tokens = torch.full((1, max(1, out_len)), idx, dtype=torch.long)
            return torch.cat([kwargs["input_ids"], out_tokens], dim=1)

    FakeProcessor._responses = {}
    return FakeProcessor, FakeModel, calls


def _make_granite_mocks(responder):
    calls: list[dict] = []

    class FakeProcessor:
        _responses: dict[int, str] = {}
        tokenizer = object()

        @classmethod
        def from_pretrained(cls, _path, **kwargs):
            assert kwargs.get("local_files_only") is True
            return cls()

        def apply_chat_template(self, _messages, **_kwargs):
            return "granite-prompt"

        def __call__(self, *, text, images, return_tensors):
            assert return_tensors == "pt"
            calls.append({"prompt": text[0], "image_size": images[0].size})
            idx = len(calls) - 1
            return _FakeBatch(input_ids=torch.tensor([[idx, 1, 2]], dtype=torch.long))

        def batch_decode(self, tokens, *, skip_special_tokens=False):
            assert skip_special_tokens is False
            idx = int(tokens[0, 0].item())
            return [self._responses[idx]]

    class FakeModel:
        @classmethod
        def from_pretrained(cls, _path, **kwargs):
            assert kwargs.get("local_files_only") is True
            return cls()

        def to(self, _device):
            return self

        def eval(self):
            return self

        def generate(self, **kwargs):
            idx = int(kwargs["input_ids"][0, 0].item())
            text, out_len = responder(idx, kwargs["max_new_tokens"])
            FakeProcessor._responses[idx] = text
            out_tokens = torch.full((1, max(1, out_len)), idx, dtype=torch.long)
            return torch.cat([kwargs["input_ids"], out_tokens], dim=1)

    FakeProcessor._responses = {}
    return FakeProcessor, FakeModel, calls


def _make_docling_page_doc(text: str, *, page_no: int = 1) -> DoclingDocument:
    doc = DoclingDocument(name="ocr-page")
    doc.add_page(page_no=page_no, size=Size(width=500.0, height=700.0))
    prov = ProvenanceItem(
        page_no=page_no,
        charspan=(0, len(text)),
        bbox=BoundingBox(l=20, t=40, r=420, b=90, coord_origin=CoordOrigin.TOPLEFT),
    )
    doc.add_text(label=DocItemLabel.TEXT, text=text, prov=prov)
    return doc


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(TokenizersBackend, "from_pretrained", lambda *a, **kw: object())
    local, folders = _make_local_weights(tmp_path)
    monkeypatch.setattr(pdf.settings, "artifacts_path", tmp_path / "legacy")
    monkeypatch.setattr(pdf, "HF_HUB_CACHE", tmp_path / "hub")
    return tmp_path, local, folders


# ---------------------------------------------------------------------------
# Feature 1: Native Markdown + FormulaItem parity & TableFormer gating
# ---------------------------------------------------------------------------


def test_surya_uses_the_verified_character_tokenizer_instead_of_the_architecture_default(tmp_path, monkeypatch):
    from tokenizers import Regex, Tokenizer, decoders, models, pre_tokenizers

    # An offline character vocabulary where byte-level space and newline have distinct IDs.
    vocab = {"<unk>": 0, "A": 1, " ": 2, "\n": 3, "\u0120": 4, "\u010a": 5}
    tokenizer = Tokenizer(models.WordLevel(vocab, unk_token="<unk>"))
    tokenizer.pre_tokenizer = pre_tokenizers.Split(Regex("."), behavior="isolated")
    tokenizer.decoder = decoders.Fuse()
    tokenizer.save(str(tmp_path / "tokenizer.json"))
    (tmp_path / "tokenizer_config.json").write_text(json.dumps({
        "tokenizer_class": "TokenizersBackend", "unk_token": "<unk>"}))

    def load_processor(path, *, local_files_only, trust_remote_code):
        assert path == tmp_path and local_files_only and not trust_remote_code
        return SimpleNamespace(tokenizer=object())

    monkeypatch.setattr(AutoProcessor, "from_pretrained", load_processor)
    processor = pdf._surya_processor(tmp_path)
    assert processor.tokenizer.encode("A A\n") == [1, 2, 1, 3]
    assert processor.tokenizer.decode([1, 2, 1, 3]) == "A A\n"


def test_native_markdown_and_formula_item_parity(env, monkeypatch):
    tmp_path, local, _ = env
    native_pdf = tmp_path / "native.pdf"
    text_pdf(native_pdf, [["Results", "E = mc^2", "Body paragraph."]])

    doc = DoclingDocument(name="native-formula")
    doc.add_page(page_no=1, size=Size(width=595.0, height=842.0))

    def prov(top: float, bottom: float, length: int) -> ProvenanceItem:
        return ProvenanceItem(
            page_no=1,
            charspan=(0, length),
            bbox=BoundingBox(l=72, t=top, r=320, b=bottom, coord_origin=CoordOrigin.TOPLEFT),
        )

    doc.add_heading(text="Results", level=1, prov=prov(60, 80, 7))
    doc.add_text(label=DocItemLabel.FORMULA, text="", orig="E = mc^2", prov=prov(100, 120, 8))
    doc.add_text(label=DocItemLabel.FORMULA, text="a + b = c", orig="a + b = c", prov=prov(130, 150, 9))
    doc.add_text(label=DocItemLabel.TEXT, text="Body paragraph.", prov=prov(170, 190, 15))

    fake_result = SimpleNamespace(status=ConversionStatus.SUCCESS, errors=[], document=doc,
                                  pages=[SimpleNamespace(page_no=1)])
    monkeypatch.setattr(pdf, "DocumentConverter", lambda **_kw: SimpleNamespace(convert=lambda *_a, **_k: fake_result))
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")

    run = tmp_path / "run_native"
    summary = pdf.convert(native_pdf, run, ocr=False, local=local)

    assert summary["incompletePages"] == []
    assert summary["ocr"] is None
    loaded = load_result(run / "result", source_sha256=sha256_file(native_pdf))
    assert loaded.manifest.recipe["transcriber"] == "native"
    assert loaded.manifest.recipe["cut"] == "none"
    assert loaded.manifest.recipe["page_source"] == "pdf"
    assert loaded.manifest.recipe["layout"] == "single"
    assert loaded.manifest.recipe["table_structure"] is False

    page = loaded.pages[1]
    # Docling export_to_markdown produces real Markdown heading syntax, not joined html_to_text.
    assert "## Results" in page.markdown
    # Empty FormulaItem preserves orig text instead of placeholder <!-- formula-not-decoded -->.
    assert "E = mc^2" in page.markdown
    assert "formula-not-decoded" not in page.markdown
    # Already-decoded FormulaItem is preserved untouched.
    assert "a + b = c" in page.markdown
    # Formula text also surfaces in canonical segments.
    seg_texts = [seg.text for seg in page.segments]
    assert any("E = mc^2" in t for t in seg_texts)
    assert _network_events == []


def _install_table_fixture(local):
    revision = "d" * 40
    repo = weights.TableStructureModel._model_repo_folder
    folder = Path(local["root"]) / revision / repo
    files = []
    for name in weights._TABLE_FILES:
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.suffix == ".json":
            path.write_text('{"model":{"type":"test"},"predict":{"max_steps":100}}', encoding="utf-8")
        else:
            path.write_bytes(b"synthetic")
        files.append({"name": name, "size": path.stat().st_size, "sha256": sha256_file(path)})
    local["models"]["table"] = {"repo": repo.replace("--", "/"), "revision": revision, "files": files}
    return folder


@pytest.mark.parametrize("damage", ["hash", "extra", "sibling", "missing", "hardlink", "incomplete"])
def test_tableformer_verified_separately_from_installed_layout(env, damage):
    tmp_path, local, folders = env
    assert pdf._managed_table_root(local) is None
    folder = _install_table_fixture(local)
    assert pdf._managed_table_root(local) == folder.parent
    target = folder / weights._TABLE_FILES[0]
    if damage == "hash":
        target.write_bytes(b"x" * target.stat().st_size)
    elif damage == "extra":
        (target.parent / "extra.bin").touch()
    elif damage == "sibling":
        (folder.parent / "untrusted").mkdir()
    elif damage == "missing":
        target.unlink()
    elif damage == "hardlink":
        (tmp_path / "link").hardlink_to(target)
    else:
        local["models"]["table"]["files"].pop(0)
        target.unlink()
    assert pdf._managed_table_root(local) is None
    assert pdf._select(local, "layout") == (folders["layout"], "a" * 40)


@pytest.mark.parametrize("ocr", [False, True])
def test_tableformer_native_conversion_uses_verified_independent_root(env, monkeypatch, ocr):
    # Exercise the real PDF backend, Docling pipeline, table model and exports. Stub only inference.
    from docling.datamodel.base_models import Cluster, LayoutPrediction
    from docling.pipeline import standard_pdf_pipeline
    from docling_ibm_models.tableformer.data_management import tf_predictor

    tmp_path, local, folders = env
    table = _install_table_fixture(local)
    path = tmp_path / "table.pdf"
    text_pdf(path, [["Year Count", "2020 17"]])
    seen = []

    class Layout:
        requires_layout_postprocessing = False

        def __init__(self, *, artifacts_path, **_kw):
            assert artifacts_path == folders["layout"].parent

        def __call__(self, conv_res, page_batch):
            for page in page_batch:
                bbox = BoundingBox(l=65, t=55, r=250, b=100, coord_origin=CoordOrigin.TOPLEFT)
                page.predictions.layout = LayoutPrediction(clusters=[
                    Cluster(id=0, label=DocItemLabel.TABLE, bbox=bbox, cells=page.cells, confidence=1.0)
                ])
                yield page

    class Predictor:
        def __init__(self, config, device, _threads):
            assert device == "cpu"
            assert config["model"]["save_dir"] == table / "model_artifacts/tableformer/accurate"

        def multi_table_predict(self, page, boxes, *, do_matching):
            assert do_matching and len(boxes) == 1
            seen.extend(t["text"] for t in page["tokens"])
            cells = []
            for index, token in enumerate(page["tokens"]):
                row, col = divmod(index, 2)
                cells.append(dict(text=token["text"], bbox=token["bbox"], column_header=row == 0,
                                  start_row_offset_idx=row, end_row_offset_idx=row + 1,
                                  start_col_offset_idx=col, end_col_offset_idx=col + 1))
            return [{"tf_responses": cells, "predict_details": {"num_rows": 2, "num_cols": 2,
                     "prediction": {"rs_seq": ["fcel", "fcel", "nl"] * 2}}}]

    monkeypatch.setattr(standard_pdf_pipeline, "get_layout_factory", lambda **_kw: SimpleNamespace(create_instance=Layout))
    monkeypatch.setattr(tf_predictor, "TFPredictor", Predictor)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    run = tmp_path / "native_table"
    # Enabling selective OCR must keep the verified native table and leave both
    # OCR models unloaded when there are no unread regions.
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained",
                        lambda *_a, **_kw: pytest.fail("unexpected OCR on a readable native table"))
    result = pdf.convert(path, run, ocr=ocr, local=local, ocr_model="surya")
    assert result["incompletePages"] == [] and result["ocr"] is None
    assert seen == ["Year", "Count", "2020", "17"]
    loaded = load_result(run / "result", source_sha256=sha256_file(path))
    assert loaded.manifest.recipe["table_structure"] is True
    assert loaded.manifest.recipe["table_revision"] == table.parent.name
    assert loaded.manifest.recipe["layout_revision"] == folders["layout"].parent.name
    assert "2020" in loaded.pages[1].markdown and "|" in loaded.pages[1].markdown
    assert any("17" in seg.text for seg in loaded.pages[1].segments)
    assert pdf.settings.artifacts_path == tmp_path / "legacy"
    assert _network_events == []


def test_tableformer_not_loaded_for_scans(env, monkeypatch):
    tmp_path, local, _ = env
    _install_table_fixture(local)
    monkeypatch.setattr(pdf, "_managed_table_root", lambda *_args: pytest.fail("unexpected table lookup"))
    path = _make_scan_pdf(tmp_path / "scan.pdf")
    run = tmp_path / "scan"
    pdf.convert(path, run, ocr=False, local=local)
    loaded = load_result(run / "result", source_sha256=sha256_file(path))
    assert not loaded.manifest.recipe["table_structure"]
    assert "table_revision" not in loaded.manifest.recipe


def test_tableformer_can_open_verified_snapshot_under_native_archive_path(tmp_path, monkeypatch):
    folder = tmp_path / "Archivio à con spazi" / "tables"
    folder.mkdir(parents=True)
    (folder / "tm_config.json").write_text("{}", encoding="utf-8")
    # Rust canonicalize() supplies an extended path on Windows. The model loader appends a slash.
    root = Path("\\\\?\\" + str(folder)) if os.name == "nt" else folder

    class Pipeline:
        def __init__(self, options):
            self.pipeline_options = options

    def load_model(*, artifacts_path, **_kwargs):
        assert artifacts_path.samefile(folder)
        with open(str(artifacts_path) + "/tm_config.json", encoding="utf-8") as handle:
            return handle.read()

    monkeypatch.setattr(pdf, "PageBoundPipeline", Pipeline)
    monkeypatch.setattr(pdf.weights, "TableStructureModel", load_model)
    options = SimpleNamespace(model_copy=lambda **_: SimpleNamespace(), table_structure_options=None,
                              accelerator_options=None)
    assert pdf._table_pipeline(root)(options).table_model == "{}"


def test_tableformer_gated_on_local_weights(tmp_path, monkeypatch):
    _, folders_no_tables = _make_local_weights(tmp_path / "no_tables", include_tables=False)
    monkeypatch.setattr(pdf.settings, "artifacts_path", folders_no_tables["layout"].parent)
    _, has_tables = pdf._layout_weights()
    assert has_tables is False

    _, folders_with_tables = _make_local_weights(tmp_path / "with_tables", include_tables=True)
    monkeypatch.setattr(pdf.settings, "artifacts_path", folders_with_tables["layout"].parent)
    _, has_tables_present = pdf._layout_weights()
    assert has_tables_present is True
    # M1: Managed layout invocations with allow_adjacent_tables=False must ignore unverified adjacent TableFormer files.
    captured_opts = []

    class FakeConverter:
        def __init__(self, format_options):
            captured_opts.append(format_options[pdf.InputFormat.PDF].pipeline_options)

        def convert(self, *_args, **_kw):
            raise RuntimeError("stop-after-capture")

    monkeypatch.setattr(pdf, "DocumentConverter", FakeConverter)
    monkeypatch.setattr(pdf, "visible_text_source", lambda p: p)
    with pytest.raises(RuntimeError, match="stop-after-capture"):
        pdf._layout("cpu", tmp_path / "dummy.pdf", None, table_root=None, allow_adjacent_tables=False)
    assert captured_opts[0].do_table_structure is False
    assert _network_events == []


# ---------------------------------------------------------------------------
# Feature 2: cut="auto" on fully scanned routes, artifacts_path scoping,
#            CutError fallback, and cut="none" on hybrid routes
# ---------------------------------------------------------------------------


def test_scanned_route_cut_auto_scopes_artifacts_path_and_never_hits_hub(env, monkeypatch):
    tmp_path, local, folders = env
    monkeypatch.setitem(TEXT_RULES, "surya", 99)  # service-only change to vLLM generation
    scan_pdf = _make_scan_pdf(tmp_path / "scan2.pdf", page_count=2)
    run = tmp_path / "run_scan_cut"

    observed_artifacts_paths: list[Path | None] = []
    observed_cut_kwargs: list[dict] = []

    def fake_cut_pages(pages, numbers, dpi, *, layout_model, keep_margins):
        # CRITICAL offline invariant: settings.artifacts_path MUST point to layout weights root during cut!
        observed_artifacts_paths.append(pdf.settings.artifacts_path)
        assert pdf.settings.artifacts_path == folders["layout"].parent
        # Verify weights.local(options) returns None (no HF hub contact!) under this scoping.
        probe_opts = PdfPipelineOptions(
            do_ocr=False,
            do_table_structure=False,
            layout_options=LayoutObjectDetectionOptions.from_preset(layout_model, keep_empty_clusters=True),
        )
        assert weights.local(probe_opts) is None
        observed_cut_kwargs.append({"numbers": list(numbers), "layout_model": layout_model, "keep_margins": keep_margins})

        for number in numbers:
            page = pages.page(number)
            w, h = page.get_size()
            if number == 1:
                boxes = [(20.0, 20.0, w / 2 - 10.0, h - 20.0), (w / 2 + 10.0, 20.0, w - 20.0, h - 20.0)]
                for order, bbox in enumerate(boxes):
                    region = Region("column", bbox, order, 0.5, page.crop_transform(dpi, bbox))
                    yield number, region, page.render_size(dpi, bbox)
            else:
                bbox = (0.0, 0.0, w, h)
                region = Region("page", bbox, 0, 0.8, page.crop_transform(dpi, bbox))
                yield number, region, page.render_size(dpi, bbox)

    def responder(idx, _prompt, _image, _gen):
        texts = ["Column left text", "Column right text", "Second page text"]
        return f'<div data-label="Text" data-bbox="50 50 950 300"><p>{texts[idx]}</p></div>', 12

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    previous_path = pdf.settings.artifacts_path

    monkeypatch.setattr(pdf, "cut_pages", fake_cut_pages)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")

    assert pdf.settings.artifacts_path == previous_path
    assert observed_artifacts_paths == [folders["layout"].parent, folders["layout"].parent]
    assert observed_cut_kwargs == [
        {"numbers": [1], "layout_model": DEFAULT_LAYOUT_MODEL, "keep_margins": False},
        {"numbers": [2], "layout_model": DEFAULT_LAYOUT_MODEL, "keep_margins": False},
    ]
    assert summary["incompletePages"] == []

    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    assert loaded.manifest.recipe["cut"] == "auto"
    assert loaded.manifest.recipe["transcriber"] == "surya"
    assert loaded.manifest.recipe["crop_dpi"] == 250
    assert loaded.manifest.recipe["text_rules"] == 3
    assert loaded.manifest.fingerprint == pdf.fingerprint(loaded.manifest.recipe)
    assert loaded.manifest.recipe["page_source"] == "pdf"
    assert len(loaded.pages[1].units[0].crops) == 2
    assert len(loaded.pages[2].units[0].crops) == 1
    assert "Column left text" in loaded.pages[1].markdown
    assert "Column right text" in loaded.pages[1].markdown
    assert "Second page text" in loaded.pages[2].markdown
    assert _network_events == []


def test_scanned_route_cut_error_falls_back_to_full_page(env, monkeypatch):
    tmp_path, local, _ = env
    scan_pdf = _make_scan_pdf(tmp_path / "scan_fallback.pdf", page_count=2)
    run = tmp_path / "run_cut_fallback"

    def flaky_cut_pages(pages, numbers, dpi, *, layout_model, keep_margins):
        for number in numbers:
            if number == 2:
                raise CutError("page 2: no content inside the scanner border")
            page = pages.page(number)
            w, h = page.get_size()
            bbox = (30.0, 30.0, w - 30.0, h - 30.0)
            region = Region("column", bbox, 0, 0.5, page.crop_transform(dpi, bbox))
            yield number, region, page.render_size(dpi, bbox)

    def responder(idx, _prompt, _image, _gen):
        return f'<div data-label="Text" data-bbox="50 50 950 300"><p>Page {idx + 1} recovered</p></div>', 10

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", flaky_cut_pages)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == []

    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    assert "Page 1 recovered" in loaded.pages[1].markdown
    assert "Page 2 recovered" in loaded.pages[2].markdown
    # Page 2 fell back to full page ("page" crop covering full page dimensions).
    p2_crop = loaded.pages[2].units[0].crops[0]
    assert p2_crop.kind == "page"
    assert p2_crop.bbox_pt == (0.0, 0.0, *loaded.pages[2].size_pt)


def test_hybrid_route_keeps_cut_none_and_skips_cut_pages(env, monkeypatch):
    tmp_path, local, _ = env
    monkeypatch.setitem(TEXT_RULES, "surya", 99)
    hybrid_pdf = _make_hybrid_pdf(tmp_path / "hybrid.pdf", tmp_path)
    run = tmp_path / "run_hybrid"

    def fake_layout(_device, _pdf, _source):
        page = PageRecord(
            page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
            stop=None, capped=False,
            payload={"blocks": [{"label": "SectionHeader", "bbox": [72.0, 68.0, 220.0, 88.0], "html": "<h2>Native</h2>"}]},
            stats={}, markdown="## Native", text="Native", incomplete=None, source_page=1,
        )
        return Transcription({}, [page]), [pdf.HybridRegion(OcrRegion(1, (72.0, 242.0, 372.0, 542.0)), "figure", 1, 0)], False

    def responder(_idx, _prompt, _image, _gen):
        return '<div data-label="Text" data-bbox="50 50 950 950"><p>Figure OCR</p></div>', 10

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "_layout", fake_layout)
    monkeypatch.setattr(pdf, "cut_pages", lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("hybrid must not cut")))
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(hybrid_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == []
    loaded = load_result(run / "result", source_sha256=sha256_file(hybrid_pdf))
    assert loaded.manifest.recipe["cut"] == "none"
    assert loaded.manifest.recipe["transcriber"] == "hybrid"
    assert loaded.manifest.recipe["text_rules"] == {
        "native": TEXT_RULES["native"], "hybrid": TEXT_RULES["hybrid"], "surya": 3,
    }
    assert loaded.manifest.fingerprint == pdf.fingerprint(loaded.manifest.recipe)


# ---------------------------------------------------------------------------
# Feature 3: Spread split (layout / page_source threading & recipe fingerprint)
# ---------------------------------------------------------------------------


def test_spread_split_ingest_book_pages_and_recipe_fingerprint(env, monkeypatch):
    tmp_path, local, _ = env
    spread_pdf = _make_spread_bilevel_pdf(tmp_path / "spread.pdf")
    seen_sources: list[str] = []

    def fake_cut_pages(pages, numbers, dpi, *, layout_model, keep_margins):
        seen_sources.append(type(pages).__name__)
        for number in numbers:
            page = pages.page(number)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            region = Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox))
            yield number, region, page.render_size(dpi, bbox)

    def make_responder(labels):
        def responder(idx, _prompt, _image, _gen):
            return f'<div data-label="Text" data-bbox="50 50 950 950"><p>{labels[idx]}</p></div>', 10
        return responder

    monkeypatch.setattr(pdf, "cut_pages", fake_cut_pages)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")

    # 1. Spread layout -> ingest splits 1 spread into 2 BookPages.
    FakeProcessor1, FakeModel1, _ = _make_surya_mocks(make_responder(["Left book page", "Right book page"]))
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor1.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel1.from_pretrained)

    run_spread = tmp_path / "run_spread"
    summary_spread = pdf.convert(spread_pdf, run_spread, ocr=True, local=local, ocr_model="surya", layout="spread")
    assert summary_spread["incompletePages"] == []
    assert seen_sources == ["BookPages", "BookPages"]
    # Temporary ingest directory inside run_spread is cleaned up cleanly.
    assert [p.name for p in run_spread.iterdir()] == ["result"]

    spread_res = load_result(run_spread / "result", source_sha256=sha256_file(spread_pdf), page_source="ingest")
    assert spread_res.manifest.recipe["page_source"] == "ingest"
    assert spread_res.manifest.recipe["layout"] == "spread"
    assert spread_res.manifest.recipe["cut"] == "auto"
    assert isinstance(spread_res.manifest.recipe["ingest_digest"], str)
    assert len(spread_res.manifest.recipe["ingest_digest"]) == 64
    units = spread_res.pages[1].units
    assert [(u.index, u.kind) for u in units] == [(1, "book_page"), (2, "book_page")]
    assert units[0].bbox_pt[2] <= units[1].bbox_pt[0] + 1e-3  # left page ends where right page begins
    md = spread_res.pages[1].markdown
    assert "Left book page" in md and "Right book page" in md
    assert md.index("Left book page") < md.index("Right book page")

    # 2. Single layout (default) on the SAME PDF -> page_source="pdf" & distinct recipe fingerprint.
    seen_sources.clear()
    FakeProcessor2, FakeModel2, _ = _make_surya_mocks(make_responder(["Whole spread page"]))
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor2.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel2.from_pretrained)

    run_single = tmp_path / "run_single"
    summary_single = pdf.convert(spread_pdf, run_single, ocr=True, local=local, ocr_model="surya")
    assert summary_single["incompletePages"] == []
    assert seen_sources == ["PdfPages"]

    single_res = load_result(run_single / "result", source_sha256=sha256_file(spread_pdf), page_source="pdf")
    assert single_res.manifest.recipe["page_source"] == "pdf"
    assert single_res.manifest.recipe["layout"] == "single"
    assert single_res.manifest.recipe["ingest_digest"] is None
    assert [(u.index, u.kind) for u in single_res.pages[1].units] == [(0, "pdf_page")]
    assert spread_res.manifest.fingerprint != single_res.manifest.fingerprint
    assert spread_res.manifest.generation != single_res.manifest.generation


def test_spread_layout_rejects_non_bilevel_scan(env, monkeypatch):
    tmp_path, local, _ = env
    # RGB scan with intermediate gray pixels -> ingest refuses non-1-bit scans (matching Web).
    rgb_pdf = tmp_path / "rgb_scan.pdf"
    img = Image.new("RGB", (400, 300), (120, 140, 160))
    ImageDraw.Draw(img).rectangle((20, 20, 380, 280), fill=(40, 50, 60))
    img.save(rgb_pdf, "PDF", resolution=72)
    img.close()

    with pytest.raises(ConversionError, match="Spread split ingest failed"):
        pdf.convert(rgb_pdf, tmp_path / "run_rgb_spread", ocr=True, local=local, ocr_model="surya", layout="spread")


def test_main_cli_layout_and_json_layout_and_free_cuda_compatibility(env, monkeypatch):
    tmp_path, local, _ = env
    recorded: list[tuple[str | None, str | None]] = []

    def fake_convert(pdf_path, run_dir, ocr, *, local=None, ocr_model=None, layout=None):
        recorded.append((ocr_model, layout))
        # Minimal valid manifest so main()'s load_result succeeds.
        res_dir = run_dir / "result"
        (res_dir / "pages").mkdir(parents=True, exist_ok=True)
        source_sha = sha256_file(pdf_path)
        page_json = json.dumps({
            "generation": "20261218T000000.000000Z-abcdef01",
            "page": 1,
            "size_pt": [595.0, 842.0],
            "units": [{"index": 0, "kind": "pdf_page", "bbox_pt": [0.0, 0.0, 595.0, 842.0], "crops": []}],
            "segments": [],
            "markdown": "",
            "complete": True,
            "warnings": [],
        }).encode("utf-8")
        (res_dir / "pages" / "1.json").write_bytes(page_json)
        p_sha = sha256_file(res_dir / "pages" / "1.json")
        from kei_exp.pagefile import result_digest
        manifest = {
            "result_version": 5,
            "generation": "20261218T000000.000000Z-abcdef01",
            "digest": result_digest({1: p_sha}),
            "fingerprint": "0" * 64,
            "recipe": {"source_sha256": source_sha, "layout": layout or "single"},
            "source_name": pdf_path.name,
            "page_count": 1,
            "effective": {},
            "started": None,
            "seconds": None,
            "status": "success",
            "incomplete": None,
            "pages": {"1": {"sha256": p_sha, "complete": True}},
            "tokens": {"input": 0, "output": 0},
        }
        (res_dir / "result.json").write_text(json.dumps(manifest), encoding="utf-8")
        return {"layout": {"model": DEFAULT_LAYOUT_MODEL, "version": "a" * 40, "device": "cpu"}, "ocr": None, "incompletePages": []}

    sample_pdf = tmp_path / "sample.pdf"
    text_pdf(sample_pdf, [["Hello"]])
    monkeypatch.setattr(pdf, "convert", fake_convert)

    def run_main(payload: dict, argv: list[str]) -> dict:
        out = io.StringIO()
        with patch.object(sys, "stdin", io.StringIO(json.dumps(payload) + "\n")), patch.object(sys, "stdout", out):
            pdf.main(argv)
        return json.loads(out.getvalue())

    # 1. CLI --layout spread when JSON omits layout.
    res1 = run_main({"pdf": str(sample_pdf), "run": str(tmp_path / "r1"), "ocr": False, "local": local}, ["--layout", "spread"])
    assert res1["generation"] == "20261218T000000.000000Z-abcdef01"

    # 2. CLI --layout=auto syntax.
    run_main({"pdf": str(sample_pdf), "run": str(tmp_path / "r2"), "ocr": False, "local": local}, ["--layout=auto"])

    # 3. Invoked via free_cuda.py ('run', '<gpu-dir>') with JSON "layout": "spread".
    run_main({"pdf": str(sample_pdf), "run": str(tmp_path / "r3"), "ocr": True, "ocrModel": "surya", "layout": "spread", "local": local},
             ["run", "C:\\cuda\\site"])

    # 4. JSON "layout" overrides CLI --layout when both are provided.
    run_main({"pdf": str(sample_pdf), "run": str(tmp_path / "r4"), "ocr": False, "layout": "single", "local": local}, ["--layout", "spread"])

    assert recorded == [(None, "spread"), (None, "auto"), ("surya", "spread"), (None, "single")]

    # 5. Invalid layout fails with exit 1 and conversion_failed.
    out_err = io.StringIO()
    with patch.object(sys, "stdin", io.StringIO(json.dumps({"ocr": False, "layout": "diagonal", "local": local}) + "\n")), \
         patch.object(sys, "stdout", out_err), \
         pytest.raises(SystemExit) as exited:
        pdf.main([])
    assert exited.value.code == 1
    assert json.loads(out_err.getvalue()) == {"error": "conversion_failed"}


# ---------------------------------------------------------------------------
# Feature 4: Surya guided retries + 24pt box expansion & Granite ValueError resilience
# ---------------------------------------------------------------------------


def test_surya_progressive_temperature_retries_recover_loop_without_layout_fallback(env, monkeypatch):
    tmp_path, local, _ = env
    scan_pdf = _make_scan_pdf(tmp_path / "scan_retry.pdf", page_count=1)
    run = tmp_path / "run_surya_retry"

    def whole_cut(pages, numbers, dpi, **_kw):
        for n in numbers:
            page = pages.page(n)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            yield n, Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox)), page.render_size(dpi, bbox)

    gen_schedule: list[dict] = []

    def responder(idx, prompt, _image, gen):
        assert prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT  # never needed layout fallback!
        gen_schedule.append(gen)
        if idx < 2:
            return '<div data-label="Text" data-bbox="10 10 90 90"><p>stuck</p></div>' * 12, 30
        return '<div data-label="Text" data-bbox="100 100 900 300"><p>Recovered on retry 2</p></div>', 15

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", whole_cut)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == []
    assert len(gen_schedule) == 3
    assert gen_schedule[0]["do_sample"] is False and gen_schedule[0]["temperature"] is None
    assert gen_schedule[1]["do_sample"] is True and gen_schedule[1]["temperature"] == pytest.approx(0.2) and gen_schedule[1]["top_p"] == pytest.approx(0.95)
    assert gen_schedule[2]["do_sample"] is True and gen_schedule[2]["temperature"] == pytest.approx(0.4) and gen_schedule[2]["top_p"] == pytest.approx(0.95)

    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    assert "Recovered on retry 2" in loaded.pages[1].markdown


def test_surya_guided_layout_retries_invalid_json_with_error_top_p(env, monkeypatch):
    tmp_path, local, _ = env
    scan_pdf = _make_scan_pdf(tmp_path / "scan_guided.pdf", page_count=1)
    run = tmp_path / "run_surya_guided"

    def whole_cut(pages, numbers, dpi, **_kw):
        for n in numbers:
            page = pages.page(n)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            yield n, Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox)), page.render_size(dpi, bbox)

    layout_attempts: list[dict] = []

    def responder(_idx, prompt, _image, gen):
        if prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT:
            return "", 1  # non-blank page -> triggers layout fallback
        if prompt == pdf.LAYOUT_PROMPT:
            layout_attempts.append(gen)
            if len(layout_attempts) == 1:
                return "malformed json without array", 5
            return json.dumps([{"label": "Text", "bbox": "100 100 900 300", "count": 40}]), 15
        assert prompt == pdf.BLOCK_PROMPT
        return "<p>Guided layout recovery text</p>", 12

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", whole_cut)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == []
    assert len(layout_attempts) == 2
    assert layout_attempts[0]["do_sample"] is False
    assert layout_attempts[1]["do_sample"] is True
    assert layout_attempts[1]["temperature"] == pytest.approx(0.2)
    assert layout_attempts[1]["top_p"] == pytest.approx(0.1)

    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    assert "Guided layout recovery text" in loaded.pages[1].markdown


@pytest.mark.parametrize("crosses_boundary", [False, True], ids=["clean-ownership", "ambiguous-crossing"])
def test_surya_24pt_expansion_on_scanned_cut_crop_and_ownership_filtering(env, monkeypatch, crosses_boundary):
    tmp_path, local, _ = env
    scan_pdf = _make_scan_pdf(tmp_path / f"scan_expand_{crosses_boundary}.pdf", page_count=1)
    run = tmp_path / f"run_expand_{crosses_boundary}"

    orig_bbox = (100.0, 100.0, 400.0, 400.0)  # 300x300 pt sub-page crop inside 595x842 page

    def sub_cut(pages, numbers, dpi, **_kw):
        for n in numbers:
            page = pages.page(n)
            region = Region("figure", orig_bbox, 0, 0.5, page.crop_transform(dpi, orig_bbox))
            yield n, region, page.render_size(dpi, orig_bbox)

    seen_prompts: list[tuple[str, tuple[int, int]]] = []

    def responder(idx, prompt, image, _gen):
        seen_prompts.append((prompt, image.size))
        if idx == 0:
            # Empty figure loop on tight crop -> MUST immediately trigger 24pt context expansion!
            return '<div data-label="Figure" data-bbox="0 0 1000 1000"></div>' * 12, 40
        # On 24pt-expanded crop (76..424 x 76..424, 348x348 pt):
        # Margin is 24/348 ≈ 69/1000 on each side!
        # - (10, 10, 50, 50) is strictly in the 24pt margin outside original bbox -> MUST be dropped!
        # - (200, 200, 800, 400) is strictly inside original bbox -> MUST be kept!
        # - (20, 200, 300, 400) crosses the left edge x=100 -> flags ambiguity when tested!
        if crosses_boundary:
            return (
                '<div data-label="Text" data-bbox="20 200 300 400"><p>Boundary crossing text</p></div>',
                15,
            )
        return (
            '<div data-label="Text" data-bbox="10 10 50 50"><p>Neighbour prose outside box</p></div>\n'
            '<div data-label="Text" data-bbox="200 200 800 400"><p>Inside expanded box text</p></div>',
            20,
        )

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", sub_cut)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")
    # Exactly 2 Surya calls: tight crop (detected loop immediately, no wasted retries) + 24pt expanded crop.
    assert len(seen_prompts) == 2
    assert seen_prompts[0][0] == pdf.HIGH_ACCURACY_BBOX_PROMPT
    assert seen_prompts[1][0] == pdf.HIGH_ACCURACY_BBOX_PROMPT
    assert seen_prompts[1][1][0] > seen_prompts[0][1][0]
    assert seen_prompts[1][1][1] > seen_prompts[0][1][1]

    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    # Crop bbox recorded in pagefile reflects the actual 24pt-expanded crop (76, 76, 424, 424).
    assert loaded.pages[1].units[0].crops[0].bbox_pt == (76.0, 76.0, 424.0, 424.0)
    if crosses_boundary:
        assert summary["incompletePages"] == [1]
        assert any("ownership is ambiguous" in w for w in loaded.pages[1].warnings)
    else:
        assert summary["incompletePages"] == []
        assert "Inside expanded box text" in loaded.pages[1].markdown
        assert "Neighbour prose outside box" not in loaded.pages[1].markdown


def test_surya_24pt_expansion_on_hybrid_artwork_recovers_and_drops_neighbour(env, monkeypatch):
    tmp_path, local, _ = env
    hybrid_pdf = tmp_path / "hybrid_expand.pdf"
    from pypdf import PdfReader, PdfWriter

    text_only = tmp_path / "hybrid_expand_text.pdf"
    text_pdf(text_only, [["Native heading above figure"]], size=(595, 842))
    img = Image.new("RGB", (300, 300), "white")
    draw = ImageDraw.Draw(img)
    for y in range(20, 280, 14):
        draw.rectangle((20, y, 280, y + 6), fill="black")
    art_buf = io.BytesIO()
    img.save(art_buf, format="PDF", resolution=72)
    art_buf.seek(0)
    img.close()
    writer = PdfWriter()
    writer.add_page(PdfReader(text_only).pages[0])
    writer.pages[0].merge_transformed_page(PdfReader(art_buf).pages[0], (1, 0, 0, 1, 72, 300))
    with hybrid_pdf.open("wb") as handle:
        writer.write(handle)

    def fake_layout(_device, _pdf, _source):
        page = PageRecord(
            page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
            stop=None, capped=False,
            payload={"blocks": [{"label": "SectionHeader", "bbox": [72.0, 68.0, 220.0, 88.0], "html": "<h2>Heading</h2>"}]},
            stats={}, markdown="## Heading", text="Heading", incomplete=None, source_page=1,
        )
        return Transcription({}, [page]), [pdf.HybridRegion(OcrRegion(1, (72.0, 242.0, 372.0, 542.0)), "figure", 1, 0)], False

    seen_sizes: list[tuple[int, int]] = []

    def responder(idx, _prompt, image, _gen):
        seen_sizes.append(image.size)
        if idx == 0:
            return '<div data-label="Figure" data-bbox="0 0 1000 1000"></div>' * 12, 40
        return (
            '<div data-label="Text" data-bbox="10 10 50 50"><p>Duplicate native text</p></div>\n'
            '<div data-label="Text" data-bbox="200 200 800 500"><p>Artwork diagram label</p></div>',
            20,
        )

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "_layout", fake_layout)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    run = tmp_path / "run_hybrid_expand"
    summary = pdf.convert(hybrid_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == []
    assert len(seen_sizes) == 2 and seen_sizes[1][0] > seen_sizes[0][0]
    loaded = load_result(run / "result", source_sha256=sha256_file(hybrid_pdf))
    assert loaded.pages[1].units[0].crops[0].bbox_pt == (48.0, 218.0, 396.0, 566.0)
    assert "Artwork diagram label" in loaded.pages[1].markdown
    assert "Duplicate native text" not in loaded.pages[1].markdown


def test_granite_per_page_value_error_marks_incomplete_without_aborting_pdf(env, monkeypatch):
    tmp_path, local, _ = env
    scan3 = _make_scan_pdf(tmp_path / "granite3.pdf", page_count=3)
    run = tmp_path / "run_granite3"

    seen_keep_margins: list[bool] = []

    def whole_cut(pages, numbers, dpi, *, layout_model, keep_margins):
        seen_keep_margins.append(keep_margins)
        for n in numbers:
            page = pages.page(n)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            yield n, Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox)), page.render_size(dpi, bbox)

    def responder(idx, max_new_tokens):
        if idx == 0:
            return "<doclang>PAGE_ONE_OK</doclang>", 20
        if idx == 1:
            # Truncated / missing closing tag -> previously raised ValueError and aborted whole PDF!
            return "<doclang>TRUNCATED_PAGE_TWO", max_new_tokens
        return "<doclang>PAGE_THREE_OK</doclang>", 20

    class FakeDeserializer:
        def deserialize_str(self, fragment: str):
            if "PAGE_ONE_OK" in fragment:
                return _make_docling_page_doc("Granite page one text")
            if "PAGE_THREE_OK" in fragment:
                return _make_docling_page_doc("Granite page three text")
            raise ValueError("unexpected fragment")

    FakeProcessor, FakeModel, _ = _make_granite_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", whole_cut)
    monkeypatch.setattr(pdf, "DocLangDocDeserializer", FakeDeserializer)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan3, run, ocr=True, local=local, ocr_model="granite_docling_v2_2b")
    assert seen_keep_margins == [True, True, True]
    assert summary["incompletePages"] == [2]

    loaded = load_result(run / "result", source_sha256=sha256_file(scan3))
    assert loaded.manifest.status == "incomplete"
    assert loaded.manifest.recipe["transcriber"] == "vlm"
    assert loaded.manifest.recipe["crop_dpi"] == 250
    assert loaded.manifest.recipe["cut"] == "auto"
    assert loaded.pages[1].complete is True and "Granite page one text" in loaded.pages[1].markdown
    assert loaded.pages[2].complete is False and any("page 2" in w for w in loaded.pages[2].warnings)
    assert loaded.pages[2].units[0].crops[0].capped is True
    assert loaded.pages[3].complete is True and "Granite page three text" in loaded.pages[3].markdown


def test_granite_unexpected_page_count_and_deserializer_value_error_are_per_page_incomplete(env, monkeypatch):
    tmp_path, local, _ = env
    scan2 = _make_scan_pdf(tmp_path / "granite_bad2.pdf", page_count=2)
    run = tmp_path / "run_granite_bad2"

    def whole_cut(pages, numbers, dpi, **_kw):
        for n in numbers:
            page = pages.page(n)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            yield n, Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox)), page.render_size(dpi, bbox)

    def responder(idx, _max_new_tokens):
        return f"<doclang>CASE_{idx}</doclang>", 10

    class FakeDeserializer:
        def deserialize_str(self, fragment: str):
            if "CASE_0" in fragment:
                # Wrong page set {1, 2} != {1} -> ValueError caught per page.
                bad = _make_docling_page_doc("One", page_no=1)
                bad.add_page(page_no=2, size=Size(width=500.0, height=700.0))
                return bad
            # Deserializer itself raises ValueError on page 2.
            raise ValueError("corrupt doclang tag on page 2")

    FakeProcessor, FakeModel, _ = _make_granite_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", whole_cut)
    monkeypatch.setattr(pdf, "DocLangDocDeserializer", FakeDeserializer)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan2, run, ocr=True, local=local, ocr_model="granite_docling_v2_2b")
    assert summary["incompletePages"] == [1, 2]
    loaded = load_result(run / "result", source_sha256=sha256_file(scan2))
    assert any("Unexpected OCR page count on page 1" in w for w in loaded.pages[1].warnings)
    assert any("corrupt doclang tag on page 2" in w for w in loaded.pages[2].warnings)


def test_granite_hybrid_artwork_value_error_preserves_native_text_and_marks_page_incomplete(env, monkeypatch):
    tmp_path, local, _ = env
    hybrid_pdf = _make_hybrid_pdf(tmp_path / "hybrid_granite.pdf", tmp_path)
    run = tmp_path / "run_hybrid_granite"

    def fake_layout(_device, _pdf, _source):
        page = PageRecord(
            page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
            stop=None, capped=False,
            payload={"blocks": [{"label": "Text", "bbox": [72.0, 68.0, 260.0, 88.0], "html": "<p>Native prose preserved</p>"}]},
            stats={}, markdown="Native prose preserved", text="Native prose preserved", incomplete=None, source_page=1,
        )
        return Transcription({}, [page]), [pdf.HybridRegion(OcrRegion(1, (72.0, 242.0, 372.0, 542.0)), "figure", 1, 0)], False

    FakeProcessor, FakeModel, _ = _make_granite_mocks(lambda _idx, _cap: ("<doclang>missing close", 15))
    monkeypatch.setattr(pdf, "_layout", fake_layout)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(hybrid_pdf, run, ocr=True, local=local, ocr_model="granite_docling_v2_2b")
    assert summary["incompletePages"] == [1]
    loaded = load_result(run / "result", source_sha256=sha256_file(hybrid_pdf))
    assert "Native prose preserved" in loaded.pages[1].markdown
    assert loaded.pages[1].complete is False
    assert _network_events == []


def test_surya_block_failed_text_retry_empty_marks_page_incomplete_and_confidence_zero(env, monkeypatch):
    """P3 R1 #12: A block whose first attempt loops and retry returns empty MUST NOT publish as complete."""
    tmp_path, local, _ = env
    scan_pdf = _make_scan_pdf(tmp_path / "scan_block_failed_text.pdf", page_count=1)
    run = tmp_path / "run_block_failed_text"

    def whole_cut(pages, numbers, dpi, **_kw):
        for n in numbers:
            page = pages.page(n)
            w, h = page.get_size()
            bbox = (0.0, 0.0, w, h)
            yield n, Region("page", bbox, 0, 0.5, page.crop_transform(dpi, bbox)), page.render_size(dpi, bbox)

    block_calls = {"n": 0}

    def responder(_idx, prompt, _image, _gen):
        if prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT:
            return "", 1  # triggers layout fallback on non-blank page
        if prompt == pdf.LAYOUT_PROMPT:
            return json.dumps([
                {"label": "Text", "bbox": "100 100 900 300", "count": 40},
                {"label": "Text", "bbox": "100 400 900 600", "count": 40},
            ]), 15
        assert prompt == pdf.BLOCK_PROMPT
        block_calls["n"] += 1
        if block_calls["n"] == 1:
            # Block 1 attempt 0: looping text -> sets b_failed_text = True and triggers retry
            return "<p>stuck loop</p>" * 16, 40
        if block_calls["n"] == 2:
            # Block 1 retry 1: empty text -> MUST mark block error=True, confidence=0.0, page incomplete!
            return "", 1
        # Block 2 succeeds cleanly so page has some text (proving block-level b_err, not only empty-page check)
        return "<p>Second block succeeded</p>", 12

    FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
    monkeypatch.setattr(pdf, "cut_pages", whole_cut)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    monkeypatch.setattr(AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained)

    summary = pdf.convert(scan_pdf, run, ocr=True, local=local, ocr_model="surya")
    assert summary["incompletePages"] == [1]
    loaded = load_result(run / "result", source_sha256=sha256_file(scan_pdf))
    assert loaded.pages[1].complete is False
    assert any("1 OCR block failed on page 1" in w for w in loaded.pages[1].warnings)
    assert "Second block succeeded" in loaded.pages[1].markdown
    assert _network_events == []


def _native_result(monkeypatch, numbers, *, status=ConversionStatus.SUCCESS, errors=()):
    doc = DoclingDocument(name="native")
    for n in numbers:
        doc.add_page(page_no=n, size=Size(width=595, height=842))
        text = f"Page {n} native."
        doc.add_text(label=DocItemLabel.TEXT, text=text, prov=ProvenanceItem(
            page_no=n, charspan=(0, len(text)),
            bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    result = SimpleNamespace(document=doc, status=status, errors=errors,
                             pages=[SimpleNamespace(page_no=n) for n in numbers])
    monkeypatch.setattr(pdf, "DocumentConverter", lambda **_kw: SimpleNamespace(convert=lambda *_a, **_k: result))
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")


def _responses(monkeypatch, model, texts):
    if model == "surya":
        # The synthetic OCR boxes are independent of the typography of the test PDF.
        monkeypatch.setattr(pdf, "_drop_blank_text_blocks", lambda _image, blocks: blocks)
        def respond(idx, *_args):
            text = texts[idx]
            if text is None:
                return '<div data-label="Picture" data-bbox="0 0 1000 1000"><img/></div>', 12
            return f'<div data-label="Text" data-bbox="20 20 980 980"><p>{text}</p></div>', 12

        processor, decoder, calls = _make_surya_mocks(respond)
    else:
        class Deserializer:
            def deserialize_str(self, fragment):
                return _make_docling_page_doc(fragment.removeprefix("<doclang>").removesuffix("</doclang>"))

        monkeypatch.setattr(pdf, "DocLangDocDeserializer", Deserializer)
        processor, decoder, calls = _make_granite_mocks(lambda idx, _cap: (f"<doclang>{texts[idx]}</doclang>", 12))
    monkeypatch.setattr(AutoProcessor, "from_pretrained", processor.from_pretrained)
    monkeypatch.setattr(AutoModelForImageTextToText, "from_pretrained", decoder.from_pretrained)
    return calls


@pytest.mark.parametrize("model", ["surya", pdf.OCR])
def test_glyph_repair_stays_before_artwork_at_shared_anchor(env, monkeypatch, model):
    root, local, _ = env
    path = root / "order.pdf"
    text_pdf(path, [["Top", "Repair", "Artwork", "Bottom"]])
    _native_result(monkeypatch, [1])

    def block(text, y):
        return {"html": f"<p>{text}</p>", "bbox": [72, y, 350, y + 13], "label": "Text",
                "confidence": None, "error": False, "skipped": False}

    blocks = [block("Top", 60), block("Broken\x01", 90), block("Bottom", 240)]
    monkeypatch.setattr(pdf, "native_regions", lambda *_a, **_kw: (OcrRegion(1, (72., 120., 350., 211.)),))
    original = pdf.blocks_of
    monkeypatch.setattr(pdf, "blocks_of", lambda *args, **kw: original(*args, **kw) if kw.get("ocr") else blocks)
    _responses(monkeypatch, model, ["Artwork", "Repair"])  # inference order
    run = root / "run"
    result = pdf.convert(path, run, ocr=True, local=local, ocr_model=model)
    assert result["incompletePages"] == []
    loaded = load_result(run / "result", source_sha256=sha256_file(path))
    page = loaded.pages[1]
    assert loaded.manifest.recipe["crop_dpi"] == 250
    expected = ["Top", "Repair", "Artwork", "Bottom"]
    assert page.markdown.split() == expected
    assert [s.text for s in page.segments] == expected
    assert [(c.kind, c.order) for c in page.units[0].crops] == [("text", 0), ("figure", 1)]
    passages = project(run, loaded).passages
    assert [(p.id, p.text) for p in passages] == [(f"p1_s{i}", text) for i, text in enumerate(expected)]
    for passage, crop in zip(passages[1:3], page.units[0].crops, strict=True):
        assert (passage.crop, passage.crop_order, passage.crop_bbox_pt) == (crop.crop, crop.order, crop.bbox_pt)


def test_picture_only_ocr_cannot_complete_inked_page_in_mixed_pdf(env, monkeypatch):
    from pypdf import PdfWriter

    root, local, _ = env
    path = root / "mixed.pdf"
    text_pdf(root / "native.pdf", [["Page 1 native."]])
    writer = PdfWriter()
    writer.append(str(root / "native.pdf"))
    writer.append(str(_make_scan_pdf(root / "scan.pdf")))
    writer.add_blank_page(595, 842)
    writer.write(path)
    _native_result(monkeypatch, [1, 2, 3])
    calls = _responses(monkeypatch, "surya", [None])
    result = pdf.convert(path, root / "run", ocr=True, local=local, ocr_model="surya")
    assert len(calls) == 1
    assert result["incompletePages"] == [2]
    pages = load_result(root / "run" / "result", source_sha256=sha256_file(path)).pages
    assert pages[1].complete and pages[3].complete
    assert not pages[2].complete
    assert any("returned no text" in warning for warning in pages[2].warnings)


@pytest.mark.parametrize("omitted", [True, False])
def test_partial_layout_keeps_good_pages_and_retries_only_the_failure(env, monkeypatch, omitted):
    root, local, _ = env
    path = root / "partial.pdf"
    text_pdf(path, [["First"], ["Second"], ["Third"]])
    errors = [] if omitted else [SimpleNamespace(page_no=2, error_message="layout failed")]
    _native_result(monkeypatch, [1, 3] if omitted else [1, 2, 3],
                   status=ConversionStatus.PARTIAL_SUCCESS, errors=errors)
    calls = _responses(monkeypatch, "surya", ["Recovered page two"])
    result = pdf.convert(path, root / "partial", ocr=False, local=local)
    assert result["incompletePages"] == [2] and not calls
    pages = load_result(root / "partial" / "result", source_sha256=sha256_file(path)).pages
    assert not pages[2].complete and not pages[2].markdown
    for n in (1, 3):
        assert pages[n].complete and pages[n].markdown == f"Page {n} native."
    result = pdf.convert(path, root / "recovered", ocr=True, local=local, ocr_model="surya")
    assert result["incompletePages"] == [] and len(calls) == 1
    pages = load_result(root / "recovered" / "result", source_sha256=sha256_file(path)).pages
    assert [pages[n].markdown for n in (1, 2, 3)] == ["Page 1 native.", "Recovered page two", "Page 3 native."]


@pytest.mark.parametrize("status", [ConversionStatus.FAILURE, ConversionStatus.PARTIAL_SUCCESS])
def test_unattributed_layout_failure_is_not_silently_accepted(env, monkeypatch, status):
    root, local, _ = env
    path = root / "failed.pdf"
    text_pdf(path, [["First"]])
    _native_result(monkeypatch, [1], status=status, errors=[SimpleNamespace(page_no=None, error_message="global")])
    with pytest.raises(RuntimeError, match="Docling layout failed"):
        pdf.convert(path, root / "run", ocr=False, local=local)


@pytest.mark.parametrize("ocr", [False, True])
def test_all_blank_pdf_is_not_a_complete_source(env, monkeypatch, ocr):
    root, local, _ = env
    path = root / "blank.pdf"
    with pdfium.PdfDocument.new() as empty:
        empty.new_page(595, 842)
        empty.save(path)
    monkeypatch.setattr(pdf, "cut_pages", lambda *_a, **_kw: [])
    with pytest.raises(ConversionError, match="No readable content"):
        pdf.convert(path, root / "run", ocr=ocr, local=local, ocr_model="surya")
    assert not (root / "run" / "result" / "result.json").exists()


@pytest.mark.parametrize("empty_cut", [False, True])
def test_unread_inked_page_in_fully_scanned_pdf_is_not_silently_complete(env, monkeypatch, empty_cut):
    root, local, _ = env
    path = _make_scan_pdf(root / "scans.pdf", page_count=2)

    def plan(pages, numbers, dpi, **_kw):
        if empty_cut and numbers == [2]:
            return []
        return pdf.whole_pages(pages, numbers, dpi)

    monkeypatch.setattr(pdf, "cut_pages", plan)
    monkeypatch.setattr(pdf, "decide_device", lambda _d: "cpu")
    calls = _responses(monkeypatch, "surya", ["First page", None])
    result = pdf.convert(path, root / "run", ocr=True, local=local, ocr_model="surya")
    assert result["incompletePages"] == [2], result
    assert len(calls) == 2
    pages = load_result(root / "run" / "result", source_sha256=sha256_file(path)).pages
    assert pages[1].complete and pages[1].markdown == "First page"
    assert not pages[2].complete
    assert any("returned no text" in warning for warning in pages[2].warnings)


@pytest.mark.parametrize("model", ["surya", pdf.OCR])
def test_large_readable_native_page_skips_ocr_budget(env, monkeypatch, model):
    root, local, _ = env
    path = root / "large-native.pdf"
    text_pdf(path, [["Page 1 native."]], size=(4096, 4096))
    _native_result(monkeypatch, [1])
    monkeypatch.setattr(AutoProcessor, "from_pretrained", lambda *_a, **_kw: pytest.fail("unexpected OCR load"))
    result = pdf.convert(path, root / "run", ocr=True, local=local, ocr_model=model)
    assert result["ocr"] is None and result["incompletePages"] == []
    loaded = load_result(root / "run" / "result", source_sha256=sha256_file(path))
    assert loaded.pages[1].markdown == "Page 1 native."


@pytest.mark.parametrize("model", ["surya", pdf.OCR])
def test_hybrid_preflights_every_crop_before_ocr_load(env, monkeypatch, model):
    root, local, _ = env
    path = root / "fallback.pdf"
    text_pdf(path, [["First"], ["Second"]])
    _native_result(monkeypatch, [1])
    # Each page fits at 144 dpi, but only the small artwork fits at 250 dpi.
    monkeypatch.setattr("kei_exp.pages.MAX_RENDER_PIXELS", 2_500_000)
    monkeypatch.setattr(pdf, "native_regions", lambda *_a, **_kw: (pdf.OcrRegion(1, (72., 120., 350., 211.)),))
    monkeypatch.setattr(AutoProcessor, "from_pretrained", lambda *_a, **_kw: pytest.fail("premature OCR load"))
    with pytest.raises(ConversionError, match="page 2 .*250 dpi"):
        pdf.convert(path, root / "run", ocr=True, local=local, ocr_model=model)
    assert not (root / "run" / "result" / "result.json").exists()


@pytest.mark.parametrize("model", ["surya", pdf.OCR])
def test_small_hybrid_crop_fits_without_a_whole_page_ocr_render(env, monkeypatch, model):
    root, local, _ = env
    path = root / "hybrid.pdf"
    text_pdf(path, [["Native page"]])
    _native_result(monkeypatch, [1])
    monkeypatch.setattr("kei_exp.pages.MAX_RENDER_PIXELS", 2_500_000)
    monkeypatch.setattr(pdf, "native_regions", lambda *_a, **_kw: (pdf.OcrRegion(1, (72., 120., 350., 211.)),))
    calls = _responses(monkeypatch, model, ["Artwork"])
    result = pdf.convert(path, root / "run", ocr=True, local=local, ocr_model=model)
    assert len(calls) == 1 and result["incompletePages"] == []
    loaded = load_result(root / "run" / "result", source_sha256=sha256_file(path))
    assert loaded.manifest.recipe["crop_dpi"] == 250
    assert "Artwork" in loaded.pages[1].markdown
