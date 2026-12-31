"""Offline phase selection tests. Set FREE_TEST_WEIGHTS=1 for the real Docling/Granite fixtures."""
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

home = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(home / "python"), str(home.parent / "parsing_service" / "src")]
os.environ["FREE_DESKTOP"] = "1"
connections = []


@unittest.skipUnless(os.name == "nt", "Windows package paths")
class WindowsResources(unittest.TestCase):
    def test_parser_opens_glyphs_from_the_same_verbatim_site(self):
        # The native library caches glyphs on first use. Exercise a fresh interpreter.
        import subprocess
        from importlib.util import find_spec

        origin = Path(find_spec("docling_parse").origin)
        site = str(origin.parents[1])
        if not site.startswith("\\\\?\\"):
            site = "\\\\?\\" + ("UNC\\" + site[2:] if site.startswith("\\\\") else site)
        code = """
import os, sys
from importlib.util import find_spec
sys.path[:0] = sys.argv[1:4]
assert find_spec("docling_parse").origin.startswith(sys.argv[1])
import pdf
import docling_parse
from docling_parse.pdf_parser import DoclingPdfParser
DoclingPdfParser()
assert os.path.samefile(docling_parse.__file__, sys.argv[4])
assert sys.path[0] == sys.argv[1]
"""
        subprocess.run([sys.executable, "-IB", "-c", code, site, home / "python",
                        home.parent / "parsing_service/src", origin], check=True, timeout=120)


class Managed(unittest.TestCase):
    def setUp(self):
        cache = tempfile.TemporaryDirectory()
        self.addCleanup(cache.cleanup)
        base = Path(cache.name)
        self.enterContext(patch.object(pdf.settings, "artifacts_path", base / "legacy"))
        self.enterContext(patch.object(pdf, "HF_HUB_CACHE", base / "hub"))
        self.root = base / "models"
        self.local = {"root": str(self.root), "models": {}}
        self.paths = {}
        cfg = pdf.LayoutObjectDetectionOptions.from_preset(pdf.DEFAULT_LAYOUT_MODEL)
        layout = cfg.model_spec.get_engine_config(cfg.engine_options.engine_type).repo_id
        for kind, repo, files, rev in (("layout", layout, pdf.weights._LAYOUT_FILES, "a"*40),
                                       ("ocr", pdf.REPO, pdf.OCR_FILES, "b"*40),
                                       ("surya", pdf.SURYA_REPO, pdf.SURYA_FILES, "c"*40)):
            folder = self.root / rev / repo.replace("/", "--")
            self.paths[kind] = folder
            folder.mkdir(parents=True)
            checks = []
            for name in files:
                path = folder / name
                path.write_bytes(b"synthetic")
                checks.append({"name": name, "size": 9, "sha256": sha256_file(path)})
            self.local["models"][kind] = {"repo": repo, "revision": rev, "files": checks}

    def test_pins_match_names_bytes_and_directory(self):
        for kind, ocr_model in (("layout", None), ("ocr", None), ("surya", "surya")):
            select_kind = "layout" if kind == "layout" else "ocr"
            folder = self.paths[kind]
            self.assertEqual(pdf._select(self.local, select_kind, ocr_model), (folder, folder.parent.name))
            extra = folder / "pytorch_model.bin"
            extra.write_bytes(b"other")
            with self.assertRaisesRegex(FileNotFoundError, select_kind + "_missing"):
                pdf._select(self.local, select_kind, ocr_model)
            extra.unlink()
            model = folder / "model.safetensors"
            model.write_bytes(b"corrupted")
            with patch.object(pdf.settings, "artifacts_path", folder.parent):
                with self.assertRaisesRegex(FileNotFoundError, select_kind + "_missing"):
                    pdf._select(self.local, select_kind, ocr_model)

    def test_partial_never_loaded_or_hashed_and_external_cache_requires_pin_verification(self):
        for kind, ocr_model in (("layout", None), ("ocr", None), ("surya", "surya")):
            select_kind = "layout" if kind == "layout" else "ocr"
            folder = self.paths[kind]
            model = folder / "model.safetensors"
            model.rename(folder / "model.safetensors.part")
            with patch.object(pdf, "sha256_file", side_effect=AssertionError("unexpected hash")):
                with self.assertRaisesRegex(FileNotFoundError, select_kind + "_missing"):
                    pdf._select(self.local, select_kind, ocr_model)
            legacy = pdf.settings.artifacts_path / folder.name
            legacy.mkdir(parents=True)
            for item in self.local["models"][kind]["files"]:
                (legacy / item["name"]).write_bytes(b"external")
            # Tampered/unverified external cache must be rejected against the pinned manifest.
            with self.assertRaisesRegex(FileNotFoundError, select_kind + "_missing"):
                pdf._select(self.local, select_kind, ocr_model)
            # External cache whose files match the pinned manifest passes verification.
            for item in self.local["models"][kind]["files"]:
                (legacy / item["name"]).write_bytes(b"synthetic")
            self.assertEqual(pdf._select(self.local, select_kind, ocr_model), (legacy, None))

    def test_surya_hf_cache_and_unsupported_ocr_model(self):
        with self.assertRaisesRegex(ValueError, "unsupported_ocr_model"):
            pdf._select(self.local, "ocr", "unknown_model")
        # Remove managed surya snapshot and check HF_HUB_CACHE fallback.
        surya_folder = self.paths["surya"]
        for child in surya_folder.iterdir():
            child.unlink()
        surya_folder.rmdir()
        surya_folder.parent.rmdir()
        del self.local["models"]["surya"]
        with self.assertRaisesRegex(FileNotFoundError, "ocr_missing"):
            pdf._select(self.local, "ocr", "surya")
        hub_root = pdf.HF_HUB_CACHE / ("models--" + pdf.SURYA_REPO.replace("/", "--"))
        commit = "d" * 40
        (hub_root / "refs").mkdir(parents=True)
        (hub_root / "refs" / "main").write_text(commit, encoding="utf-8")
        snap = hub_root / "snapshots" / commit
        snap.mkdir(parents=True)
        for name in pdf.SURYA_FILES:
            (snap / name).write_bytes(b"cached")
        self.assertEqual(pdf._select(self.local, "ocr", "surya"), (snap, None))

    def test_main_weights_check_and_invalid_ocr_model(self):
        def run_main(payload):
            stdout = io.StringIO()
            with patch.object(sys, "stdin", io.StringIO(json.dumps(payload) + "\n")), \
                 patch.object(sys, "stdout", stdout):
                pdf.main()
            return json.loads(stdout.getvalue())

        self.assertEqual(run_main({"ocr": True, "ocrModel": "surya", "local": self.local}), {"ready": True})
        del self.local["models"]["surya"]
        with self.assertRaises(SystemExit) as exited:
            stdout = io.StringIO()
            with patch.object(sys, "stdin", io.StringIO(json.dumps({"ocr": True, "ocrModel": "surya", "local": self.local}) + "\n")), \
                 patch.object(sys, "stdout", stdout):
                pdf.main()
        self.assertEqual(exited.exception.code, 1)
        self.assertEqual(json.loads(stdout.getvalue()), {"error": "ocr_missing"})

        with self.assertRaises(SystemExit) as bad_exit:
            stdout = io.StringIO()
            with patch.object(sys, "stdin", io.StringIO(json.dumps({"ocr": True, "ocrModel": "bogus", "local": self.local}) + "\n")), \
                 patch.object(sys, "stdout", stdout):
                pdf.main()
        self.assertEqual(bad_exit.exception.code, 1)
        self.assertEqual(json.loads(stdout.getvalue()), {"error": "conversion_failed"})


def no_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.gethostbyname"):
        connections.append(event)
        raise AssertionError("offline")


sys.addaudithook(no_network)
import numpy as np
from PIL import Image, ImageDraw
import pdf
import torch
from transformers import AutoModelForImageTextToText as _AutoModelForImageTextToText, AutoProcessor as _AutoProcessor
from kei_exp.pagefile import load_result
from kei_exp.canonical import sha256_file
from kei_exp.transcription.types import OcrRegion, PageRecord, Transcription, html_to_text

torch.set_num_threads(5)


class _FakeBatch(dict):
    @property
    def input_ids(self):
        return self["input_ids"]

    def to(self, *_args, **_kwargs):
        return self


def _make_surya_mocks(responder, *, expected_dtype=None, expected_device=None):
    calls = []

    class FakeProcessor:
        @classmethod
        def from_pretrained(cls, path, **kwargs):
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
        def __init__(self, dtype):
            self.dtype = dtype
            self.device = None

        @classmethod
        def from_pretrained(cls, path, **kwargs):
            assert kwargs.get("local_files_only") is True
            assert kwargs.get("trust_remote_code") is False
            assert kwargs.get("use_safetensors") is True
            if expected_dtype is not None:
                assert kwargs.get("dtype") == expected_dtype
            return cls(kwargs.get("dtype"))

        def to(self, device):
            if expected_device is not None:
                assert device == expected_device
            self.device = device
            return self

        def eval(self):
            return self

        def generate(self, **kwargs):
            idx = int(kwargs["input_ids"][0, 0].item())
            call = calls[idx]
            text, out_len = responder(idx, call["prompt"], call["image"], kwargs["max_new_tokens"])
            FakeProcessor._responses[idx] = text
            out_tokens = torch.full((1, max(1, out_len)), idx, dtype=torch.long)
            return torch.cat([kwargs["input_ids"], out_tokens], dim=1)

    FakeProcessor._responses = {}
    return FakeProcessor, FakeModel, calls


class SuryaHelpers(unittest.TestCase):
    def test_scale_to_fit(self):
        large = Image.new("RGB", (4000, 3000), "white")
        scaled_large = pdf._scale_to_fit(large)
        self.assertEqual(scaled_large.size[0] % 28, 0)
        self.assertEqual(scaled_large.size[1] % 28, 0)
        self.assertLessEqual(scaled_large.size[0] * scaled_large.size[1], 3072 * 2048)

        tiny = Image.new("RGB", (100, 100), "white")
        scaled_tiny = pdf._scale_to_fit(tiny)
        self.assertEqual(scaled_tiny.size[0] % 28, 0)
        self.assertEqual(scaled_tiny.size[1] % 28, 0)
        self.assertGreaterEqual(scaled_tiny.size[0] * scaled_tiny.size[1], 1792 * 28)

        exact = Image.new("RGB", (560, 560), "white")
        self.assertIs(pdf._scale_to_fit(exact), exact)

    def test_is_blank_region(self):
        self.assertTrue(pdf._is_blank_region(Image.new("RGB", (100, 100), (255, 255, 255))))
        self.assertTrue(pdf._is_blank_region(Image.new("RGB", (100, 100), (200, 50, 50))))
        non_blank = Image.new("RGB", (100, 100), (255, 255, 255))
        ImageDraw.Draw(non_blank).rectangle((10, 10, 80, 40), fill=(0, 0, 0))
        self.assertFalse(pdf._is_blank_region(non_blank))
        self.assertFalse(pdf._is_blank_region(Image.new("RGB", (0, 0))))

    def test_detect_repeat_token(self):
        self.assertFalse(pdf._detect_repeat_token(""))
        self.assertFalse(pdf._detect_repeat_token('<div data-label="Text" data-bbox="0 0 100 100"><p>Normal text</p></div>'))
        self.assertTrue(pdf._detect_repeat_token('<div data-label="Figure" data-bbox="0 0 1000 1000"></div>' * 12))
        loop_with_tail = ("<div>loop</div>" * 12) + ("x" * 50)
        self.assertTrue(pdf._has_repeat_loop(loop_with_tail))

    def test_stop_repeated_prose_ignores_prompt_and_structured_output(self):
        decoded = []

        def decode(tokens, **kwargs):
            decoded.append(tokens.shape[1])
            return [response]

        processor = SimpleNamespace(batch_decode=decode)
        stop = pdf._stop_repeated_prose(processor, 17)
        response = "A description of a picture."
        self.assertFalse(stop(torch.zeros(1, 17 + 127), None))
        self.assertFalse(stop(torch.zeros(1, 17 + 128), None))
        response = "The same description. " * 20
        self.assertTrue(stop(torch.zeros(1, 17 + 256), None))
        self.assertEqual(decoded, [128, 256])

        stop = pdf._stop_repeated_prose(processor, 17)
        response = "<div><table>" + "<td>1</td>" * 30
        self.assertFalse(stop(torch.zeros(1, 17 + 128), None))
        self.assertFalse(stop(torch.zeros(1, 17 + 256), None))
        self.assertEqual(decoded, [128, 256, 128])

    def test_repeated_prose_is_retried_and_never_accepted_as_ocr(self):
        loop = "A repeated description. " * 20
        valid = '<div data-label="Text" data-bbox="0 0 1000 1000">Recovered</div>'
        processor, model, calls = _make_surya_mocks(
            lambda idx, *_: (loop, 128) if idx == 0 else (valid, 20))
        stops = []

        class CheckedModel(model):
            def generate(self, **kwargs):
                tokens = super().generate(**kwargs)
                stop, = kwargs["stopping_criteria"]
                stops.append(stop(tokens, None))
                return tokens

        generate = pdf._surya_generate_fn(processor(), CheckedModel(None), "cpu", torch.float32)
        with Image.new("RGB", (280, 280)) as image:
            raw, _, _, capped, errored, failed_text, _ = generate(image, pdf.HIGH_ACCURACY_BBOX_PROMPT, 2048)
        self.assertEqual(stops, [True, False])
        self.assertEqual(len(calls), 2)
        self.assertEqual(raw, valid)
        self.assertFalse(capped or errored)
        self.assertTrue(failed_text)

    def test_parse_surya_full_page_html(self):
        raw = (
            "```html\n"
            '<div data-label="Page-Header" data-bbox="50 20 950 80"><span data-bbox="1 2 3 4" data-label="Text">Header</span></div>\n'
            '<div data-label="Text" data-bbox="nan 0 100 100"><p>NaN</p></div>\n'
            '<div data-label="Text" data-bbox="0 inf 100 100"><p>Inf</p></div>\n'
            '<div data-label="Section-Header" data-bbox="100 100 900 180"><h1>Title</h1></div>\n'
            '<div data-label="Image" data-bbox="100 200 900 700"><img src="x"/></div>\n'
            '<div data-label="Page-Footer" data-bbox="400 920 600 980"><p>12</p></div>\n'
            "```"
        )
        blocks = pdf._parse_surya_full_page_html(raw, (1000, 2000))
        self.assertEqual([b["label"] for b in blocks], ["PageHeader", "SectionHeader", "Picture", "PageFooter"])
        self.assertEqual([b["skipped"] for b in blocks], [False, False, True, False])
        self.assertEqual(blocks[0]["html"], "<span>Header</span>")
        self.assertEqual(blocks[0]["bbox"], [50.0, 40.0, 950.0, 160.0])
        self.assertEqual(blocks[0]["polygon"], [[50.0, 40.0], [950.0, 40.0], [950.0, 160.0], [50.0, 160.0]])
        self.assertEqual(blocks[2]["html"], "")

    def test_parse_surya_layout(self):
        raw = (
            '```json\n'
            '[{"label": "Section-Header", "bbox": "100 50 900 120", "count": 40}, '
            '{"label": "Text", "bbox": "nan 0 100 100", "count": 10}, '
            '{"label": "Text", "bbox": [0, 10, 100, "-inf"], "count": 10}, '
            '{"label": "Figure", "bbox": [100, 200, 900, 600], "count": 0}]\n'
            '```'
        )
        parsed = pdf._parse_surya_layout(raw)
        self.assertEqual(len(parsed), 2)
        self.assertEqual(parsed[0], {"label": "SectionHeader", "raw_label": "Section-Header", "bbox": (100.0, 50.0, 900.0, 120.0), "count": 40})
        self.assertEqual(parsed[1]["label"], "Figure")
        with self.assertRaises(ValueError):
            pdf._parse_surya_layout("not json")

        img = Image.new("RGB", (20, 20), "white")
        self.assertEqual(pdf._crop_block(img, [[float("nan"), 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]]).size, (1, 1))


class SuryaConvert(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("transformers.TokenizersBackend.from_pretrained", return_value=object()))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.enterContext(patch.object(pdf.settings, "artifacts_path", self.base / "legacy"))
        self.enterContext(patch.object(pdf, "HF_HUB_CACHE", self.base / "hub"))
        self.root = self.base / "models"
        self.local = {"root": str(self.root), "models": {}}
        cfg = pdf.LayoutObjectDetectionOptions.from_preset(pdf.DEFAULT_LAYOUT_MODEL)
        layout_repo = cfg.model_spec.get_engine_config(cfg.engine_options.engine_type).repo_id
        for kind, repo, files, rev in (
            ("layout", layout_repo, pdf.weights._LAYOUT_FILES, "a" * 40),
            ("surya", pdf.SURYA_REPO, pdf.SURYA_FILES, "b" * 40),
        ):
            folder = self.root / rev / repo.replace("/", "--")
            folder.mkdir(parents=True)
            checks = []
            for name in files:
                p = folder / name
                p.write_bytes(b"synthetic")
                checks.append({"name": name, "size": 9, "sha256": sha256_file(p)})
            self.local["models"][kind] = {"repo": repo, "revision": rev, "files": checks}

    def _make_mixed_pdf(self, path: Path):
        from pypdf import PdfReader, PdfWriter
        sys.path.insert(0, str(home.parent / "parsing_service" / "tests"))
        from helpers.pdfs import text_pdf

        catalog = self.base / "catalog.pdf"
        text_pdf(catalog, [["Catalogue entry A01", "Year: 1870"], ["Catalogue entry A02", "Year: 1891"]])
        scan = io.BytesIO()
        import pypdfium2 as pdfium
        with pdfium.PdfDocument(catalog) as doc:
            doc[1].render(scale=3).to_pil().save(scan, format="PDF", resolution=216)
        writer = PdfWriter()
        writer.add_page(PdfReader(catalog).pages[0])
        writer.add_page(PdfReader(scan).pages[0])
        with path.open("wb") as file:
            writer.write(file)

    def _make_hybrid_pdf(self, path: Path):
        from pypdf import PdfReader, PdfWriter
        sys.path.insert(0, str(home.parent / "parsing_service" / "tests"))
        from helpers.pdfs import text_pdf

        text_only = self.base / "hybrid_text.pdf"
        text_pdf(text_only, [["Native heading"]], size=(595, 842))
        img = Image.new("RGB", (300, 300), "white")
        ImageDraw.Draw(img).rectangle((20, 20, 280, 280), fill="black")
        art_buf = io.BytesIO()
        img.save(art_buf, format="PDF", resolution=72)
        art_buf.seek(0)

        base_page = PdfReader(text_only).pages[0]
        art_page = PdfReader(art_buf).pages[0]
        writer = PdfWriter()
        writer.add_page(base_page)
        writer.pages[0].merge_transformed_page(art_page, (1, 0, 0, 1, 72, 300))
        with path.open("wb") as file:
            writer.write(file)

    def test_mixed_pdf_surya_and_dpi_preflight(self):
        mixed = self.base / "mixed.pdf"
        self._make_mixed_pdf(mixed)
        run = self.base / "run_mixed"

        def fake_layout(_device, _pdf, source):
            native_page = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "Text", "bbox": [72.0, 61.0, 220.0, 90.0],
                                     "html": "<p>Catalogue entry A01\nYear: 1870</p>"}]},
                stats={}, markdown="Catalogue entry A01\nYear: 1870", text="Catalogue entry A01\nYear: 1870",
                incomplete=None, source_page=1,
            )
            scan_page = PageRecord(
                page=2, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                incomplete=None, source_page=2,
            )
            regions = [pdf.HybridRegion(OcrRegion(2, (0.0, 0.0, *source.sizes[2])), "page", 0, 0)]
            return Transcription({}, [native_page, scan_page]), regions, False

        def responder(_idx, prompt, image, _max_tokens):
            self.assertEqual(prompt, pdf.HIGH_ACCURACY_BBOX_PROMPT)
            self.assertEqual(image.size[0] % 28, 0)
            self.assertEqual(image.size[1] % 28, 0)
            return (
                '<div data-label="Text" data-bbox="100 60 450 120"><p>Catalogue entry A02 (1891)</p></div>\n'
                '<div data-label="Text" data-bbox="100 800 900 950"><p>Hallucinated blank margin</p></div>',
                20,
            )

        FakeProcessor, FakeModel, _ = _make_surya_mocks(responder, expected_dtype=torch.bfloat16, expected_device="cpu")
        dpis = []
        orig_check = pdf.check_render_size

        def spy_check(w, h, n, dpi):
            dpis.append((n, dpi))
            return orig_check(w, h, n, dpi)

        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(pdf, "check_render_size", side_effect=spy_check), \
             patch.object(pdf.cut_module, "check_render_size", side_effect=spy_check), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained):
            summary = pdf.convert(mixed, run, ocr=True, local=self.local, ocr_model="surya")

        self.assertEqual(dpis, [(1, 144), (2, 144), (2, 250)])
        self.assertEqual(summary["ocr"]["model"], "datalab-to/surya-ocr-2")
        self.assertEqual(summary["incompletePages"], [])
        data = load_result(run / "result", source_sha256=sha256_file(mixed))
        self.assertEqual(data.manifest.result_version, 5)
        self.assertEqual(data.manifest.recipe["crop_dpi"], 250)
        self.assertEqual(data.manifest.recipe["model"], "surya")
        self.assertEqual(data.manifest.effective["ocr"], summary["ocr"])
        self.assertIn("A01", data.pages[1].markdown)
        self.assertIn("A02", data.pages[2].markdown)
        self.assertNotIn("Hallucinated blank margin", data.pages[2].markdown)
        self.assertEqual(len(data.pages[2].segments), 1)
        seg = data.pages[2].segments[0]
        w, h = data.pages[2].size_pt
        self.assertTrue(0 <= seg.bbox_pt[0] < seg.bbox_pt[2] <= w)
        self.assertTrue(0 <= seg.bbox_pt[1] < seg.bbox_pt[3] <= h)

    def test_hybrid_artwork_block_html_export_and_no_prediction(self):
        hybrid_pdf = self.base / "hybrid.pdf"
        self._make_hybrid_pdf(hybrid_pdf)
        run = self.base / "run_hybrid"

        def fake_layout(_device, _pdf, _source):
            native_page = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "SectionHeader", "bbox": [72.0, 68.0, 200.0, 88.0],
                                     "html": "<h2>Native heading</h2>"}]},
                stats={}, markdown="Native heading", text="Native heading",
                incomplete=None, source_page=1,
            )
            regions = [pdf.HybridRegion(OcrRegion(1, (72.0, 242.0, 372.0, 542.0)), "figure", 1, 0)]
            return Transcription({}, [native_page]), regions, False

        def responder(_idx, prompt, _image, _max_tokens):
            self.assertEqual(prompt, pdf.HIGH_ACCURACY_BBOX_PROMPT)
            return '<div data-label="Text" data-bbox="50 50 950 950"><p>Diagram label alpha</p></div>', 15

        FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained):
            summary = pdf.convert(hybrid_pdf, run, ocr=True, local=self.local, ocr_model="surya")

        self.assertEqual(summary["incompletePages"], [])
        data = load_result(run / "result", source_sha256=sha256_file(hybrid_pdf))
        self.assertIn("Native heading", data.pages[1].markdown)
        self.assertIn("Diagram label alpha", data.pages[1].markdown)
        self.assertEqual(len(data.pages[1].segments), 2)

    def test_block_mode_fallback_and_oom_cpu_retry_and_float16(self):
        mixed = self.base / "fallback.pdf"
        self._make_mixed_pdf(mixed)
        run = self.base / "run_fallback"

        def fake_layout(_device, _pdf, source):
            p1 = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "Text", "bbox": [72.0, 61.0, 220.0, 90.0], "html": "<p>A01</p>"}]},
                stats={}, markdown="A01", text="A01", incomplete=None, source_page=1,
            )
            p2 = PageRecord(
                page=2, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                incomplete=None, source_page=2,
            )
            return Transcription({}, [p1, p2]), [pdf.HybridRegion(OcrRegion(2, (0.0, 0.0, *source.sizes[2])), "page", 0, 0)], False

        seen_devices = []

        def responder(_idx, prompt, _image, max_tokens):
            if prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT:
                # Trigger repetition loop -> block-mode fallback.
                return '<div data-label="Text" data-bbox="10 10 90 90">loop</div>' * 12, 30
            if prompt == pdf.LAYOUT_PROMPT:
                self.assertEqual(max_tokens, 3072)
                return json.dumps([
                    {"label": "Image", "bbox": "100 100 900 300", "count": 10},
                    {"label": "Text", "bbox": "100 350 900 600", "count": 50},
                ]), 20
            self.assertEqual(prompt, pdf.BLOCK_PROMPT)
            self.assertEqual(max_tokens, 150)
            return "```html\n<p>Recovered block text</p>\n```", 12

        FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
        orig_from_pretrained = FakeModel.from_pretrained

        @classmethod
        def oom_on_cuda(cls, path, **kwargs):
            m = orig_from_pretrained.__func__(cls, path, **kwargs)
            orig_to = m.to

            def to_dev(device):
                seen_devices.append((device, m.dtype))
                if device.startswith("cuda"):
                    raise torch.OutOfMemoryError("oom")
                return orig_to(device)

            m.to = to_dev
            return m

        FakeModel.from_pretrained = oom_on_cuda

        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=False), \
             patch.object(torch.cuda, "is_bf16_supported", return_value=False), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained):
            summary = pdf.convert(mixed, run, ocr=True, local=self.local, ocr_model="surya")

        self.assertEqual(seen_devices, [("cuda:0", torch.float16), ("cpu", torch.bfloat16)])
        self.assertEqual(summary["ocr"]["device"], "cpu")
        self.assertEqual(summary["ocr"]["fallback"], "gpu_oom")
        self.assertEqual(summary["incompletePages"], [])
        data = load_result(run / "result", source_sha256=sha256_file(mixed))
        self.assertIn("Recovered block text", data.pages[2].markdown)

    def test_blank_page_and_failed_non_blank_page(self):
        import pypdfium2 as pdfium
        blank_pdf = self.base / "blank.pdf"
        with pdfium.PdfDocument.new() as doc:
            doc.new_page(595, 842)
            doc.save(blank_pdf)
        run_blank = self.base / "run_blank"

        def fake_layout(_device, _pdf, source):
            p1 = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                incomplete=None, source_page=1,
            )
            return Transcription({}, [p1]), [pdf.HybridRegion(OcrRegion(1, (0.0, 0.0, *source.sizes[1])), "page", 0, 0)], False

        FakeProcessor, FakeModel, _ = _make_surya_mocks(lambda *_a: ("", 1))
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained):
            with self.assertRaisesRegex(pdf.ConversionError, "No readable content"):
                pdf.convert(blank_pdf, run_blank, ocr=True, local=self.local, ocr_model="surya")

        # Non-blank scan (>1% ink) where both full-page and layout fallback fail -> incomplete page.
        nonblank = self.base / "nonblank.pdf"
        nonblank_img = Image.new("RGB", (600, 800), "white")
        ImageDraw.Draw(nonblank_img).rectangle((60, 60, 540, 300), fill="black")
        nonblank_img.save(nonblank, "PDF", resolution=72)
        run_fail = self.base / "run_fail"

        def fail_responder(_idx, prompt, _image, _max_tokens):
            if prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT:
                return "", 1
            return "invalid layout output", 1

        FakeProcessor2, FakeModel2, _ = _make_surya_mocks(fail_responder)
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor2.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel2.from_pretrained):
            summary_fail = pdf.convert(nonblank, run_fail, ocr=True, local=self.local, ocr_model="surya")
        self.assertEqual(summary_fail["incompletePages"], [1])

    def test_empty_figure_loop_on_artwork_triggers_block_fallback(self):
        hybrid_pdf = self.base / "artwork_loop.pdf"
        self._make_hybrid_pdf(hybrid_pdf)
        run = self.base / "run_art_loop"

        def fake_layout(_device, _pdf, _source):
            native_page = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "SectionHeader", "bbox": [72.0, 68.0, 200.0, 88.0],
                                     "html": "<h2>Heading</h2>"}]},
                stats={}, markdown="Heading", text="Heading", incomplete=None, source_page=1,
            )
            return Transcription({}, [native_page]), [pdf.HybridRegion(OcrRegion(1, (72.0, 242.0, 372.0, 542.0)), "figure", 1, 0)], False

        def responder(_idx, prompt, _image, _max_tokens):
            if prompt == pdf.HIGH_ACCURACY_BBOX_PROMPT:
                return '<div data-label="Figure" data-bbox="0 0 1000 1000"></div>' * 12, 50
            if prompt == pdf.LAYOUT_PROMPT:
                return json.dumps([{"label": "Text", "bbox": "100 100 900 300", "count": 20}]), 10
            return "<p>Caption recovered</p>", 8

        FakeProcessor, FakeModel, _ = _make_surya_mocks(responder)
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(_AutoProcessor, "from_pretrained", FakeProcessor.from_pretrained), \
             patch.object(_AutoModelForImageTextToText, "from_pretrained", FakeModel.from_pretrained):
            summary = pdf.convert(hybrid_pdf, run, ocr=True, local=self.local, ocr_model="surya")

        self.assertEqual(summary["incompletePages"], [])
        data = load_result(run / "result", source_sha256=sha256_file(hybrid_pdf))
        self.assertIn("Caption recovered", data.pages[1].markdown)

    def test_network_offline_for_surya(self):
        self.assertEqual(connections, [])

    def test_release_accelerator_order_between_layout_and_ocr(self):
        mixed = self.base / "order.pdf"
        self._make_mixed_pdf(mixed)

        def fake_layout(_device, _pdf, source):
            p1 = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "Text", "bbox": [72.0, 61.0, 220.0, 90.0], "html": "<p>A01</p>"}]},
                stats={}, markdown="A01", text="A01", incomplete=None, source_page=1,
            )
            p2 = PageRecord(
                page=2, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                incomplete=None, source_page=2,
            )
            return Transcription({}, [p1, p2]), [pdf.HybridRegion(OcrRegion(2, (0.0, 0.0, *source.sizes[2])), "page", 0, 0)], False

        # On GPU/MPS layout success: _release_accelerator runs BEFORE OCR preflight/fraction.
        for dev in ("cuda:0", "mps"):
            events = []
            run = self.base / f"run_{dev.replace(':', '_')}"

            def fake_release(d):
                events.append(("release", d))

            def fake_mem(_d):
                events.append(("mem_get_info", _d))
                return (int(4 * 1024**3), int(8 * 1024**3))

            def fake_fraction(frac, d=None):
                events.append(("set_fraction", d, round(frac, 2)))

            def fake_surya(d, *_a, **_kw):
                events.append(("surya", d))
                return _a[1]

            with patch.object(pdf, "_layout", side_effect=fake_layout), \
                 patch.object(pdf, "decide_device", return_value=dev), \
                 patch.object(torch.cuda, "is_available", return_value=False), \
                 patch.object(pdf, "_release_accelerator", side_effect=fake_release), \
                 patch.object(torch.cuda, "mem_get_info", side_effect=fake_mem), \
                 patch.object(torch.cuda, "set_per_process_memory_fraction", side_effect=fake_fraction), \
                 patch.object(pdf, "_recognize_surya", side_effect=fake_surya):
                summary = pdf.convert(mixed, run, ocr=True, local=self.local, ocr_model="surya")

            self.assertIn(("release", dev), events)
            rel_idx = events.index(("release", dev))
            self.assertLess(rel_idx, events.index(("surya", dev)))
            if dev.startswith("cuda"):
                post_release = events[rel_idx + 1:]
                self.assertIn(("mem_get_info", dev), post_release)
                self.assertTrue(any(ev[0] == "set_fraction" for ev in post_release))
                self.assertLess(post_release.index(("mem_get_info", dev)), post_release.index(("surya", dev)))
                self.assertEqual(summary["ocr"]["device"], dev)

        # Low-memory preflight after release skips GPU OCR load.
        low_events = []
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=False), \
             patch.object(pdf, "_release_accelerator", side_effect=lambda d: low_events.append(("release", d))), \
             patch.object(torch.cuda, "mem_get_info", side_effect=lambda d: (low_events.append(("mem_get_info", d)), (int(1 * 1024**3), int(4 * 1024**3)))[1]), \
             patch.object(pdf, "_recognize_surya", side_effect=lambda d, _p, t, *_a: (low_events.append(("surya", d)), t)[1]):
            low_summary = pdf.convert(mixed, self.base / "run_cuda_low", ocr=True, local=self.local, ocr_model="surya")
        self.assertEqual(low_summary["ocr"]["fallback"], "gpu_low_memory")
        rel_idx = low_events.index(("release", "cuda:0"))
        self.assertIn(("mem_get_info", "cuda:0"), low_events[rel_idx + 1:])
        self.assertLess(rel_idx, low_events.index(("surya", "cpu")))

        # On CPU layout success: _release_accelerator is NOT called.
        cpu_releases = []
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cpu"), \
             patch.object(pdf, "_release_accelerator", side_effect=cpu_releases.append), \
             patch.object(pdf, "_recognize_surya", side_effect=lambda _d, _p, t, *_a: t):
            pdf.convert(mixed, self.base / "run_cpu_only", ocr=True, local=self.local, ocr_model="surya")
        self.assertEqual(cpu_releases, [])

    def test_granite_fallback_preserves_selected_model(self):
        # Add managed granite weights to self.local.
        granite_folder = self.root / ("c" * 40) / pdf.REPO.replace("/", "--")
        granite_folder.mkdir(parents=True)
        checks = []
        for name in pdf.OCR_FILES:
            p = granite_folder / name
            p.write_bytes(b"synthetic")
            checks.append({"name": name, "size": 9, "sha256": sha256_file(p)})
        self.local["models"]["ocr"] = {"repo": pdf.REPO, "revision": "c" * 40, "files": checks}

        mixed = self.base / "granite_fb.pdf"
        self._make_mixed_pdf(mixed)
        run = self.base / "run_granite_fb"

        def fake_layout(_device, _pdf, source):
            p1 = PageRecord(
                page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False,
                payload={"blocks": [{"label": "Text", "bbox": [72.0, 61.0, 220.0, 90.0], "html": "<p>A01</p>"}]},
                stats={}, markdown="A01", text="A01", incomplete=None, source_page=1,
            )
            p2 = PageRecord(
                page=2, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                incomplete=None, source_page=2,
            )
            return Transcription({}, [p1, p2]), [pdf.HybridRegion(OcrRegion(2, (0.0, 0.0, *source.sizes[2])), "page", 0, 0)], False

        granite_devices = []
        with patch.object(pdf, "_layout", side_effect=fake_layout), \
             patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=False), \
             patch.object(torch.cuda, "mem_get_info", return_value=(int(4 * 1024**3), int(6 * 1024**3))), \
             patch.object(pdf, "_recognize", side_effect=lambda d, _p, t, *_a: (granite_devices.append(d), t)[1]), \
             patch.object(pdf, "_recognize_surya", side_effect=AssertionError("must not switch to surya")):
            summary = pdf.convert(mixed, run, ocr=True, local=self.local, ocr_model="granite_docling_v2_2b")

        self.assertEqual(granite_devices, ["cpu"])
        self.assertEqual(summary["ocr"]["model"], pdf.REPO)
        self.assertEqual(summary["ocr"]["device"], "cpu")
        self.assertEqual(summary["ocr"]["fallback"], "gpu_low_memory")


class Phases(unittest.TestCase):
    def exercise(self, device, failure=None, expected=None):
        calls = []
        args = object()
        def operation(at, value):
            calls.append(at)
            self.assertIs(value, args)
            if failure and len(calls) == 1:
                raise failure
            return value
        with patch.object(pdf, "decide_device", return_value=device), \
             patch.object(torch.cuda, "is_available", return_value=False):
            if expected == "raise":
                with self.assertRaises(type(failure)):
                    pdf._phase(operation, args)
                self.assertEqual(calls, [device])
                return
            result, actual, fallback = pdf._phase(operation, args)
            self.assertIs(result, args)
            self.assertEqual(fallback, expected)
            self.assertEqual(actual, device if not expected else "cpu")
            self.assertEqual(calls, [device, "cpu"] if expected and device != "cpu" else [device])

    def test_auto_cpu(self):
        self.exercise("cpu", expected="cpu_only")

    def test_cuda(self):
        self.exercise("cuda:0")

    def test_mps(self):
        self.exercise("mps")

    def test_cuda_memory(self):
        self.exercise("cuda:0", torch.OutOfMemoryError("private bytes"), "gpu_oom")

    def test_native_gpu_memory(self):
        self.exercise("cuda", RuntimeError("CUDA out of memory. Tried allocating..."), "gpu_oom")

    def test_mps_memory(self):
        self.exercise("mps", RuntimeError("MPS backend out of memory (MPS allocated 1GB)"), "gpu_oom")

    def test_wrapped_layout_memory(self):
        self.exercise("cuda", RuntimeError("Docling layout failed: CUDA out of memory on device 0"), "gpu_oom")

    def test_cuda_caps(self):
        self.exercise("cuda", RuntimeError("CUDA error: no kernel image is available for execution on the device"), "unsupported_device")

    def test_mps_caps(self):
        self.exercise("mps", NotImplementedError("Currently not implemented for the MPS device"), "unsupported_device")

    def test_invalid_page(self):
        self.exercise("cuda", ValueError("Invalid page"), "raise")

    def test_cpu_oom(self):
        self.exercise("cpu", torch.OutOfMemoryError("allocation error"), "raise")

    def test_file_error(self):
        self.exercise("cuda", FileNotFoundError("weights missing"), "raise")

    def test_failure_after_retry(self):
        def operation(device):
            if device == "cuda":
                raise torch.OutOfMemoryError()
            raise ValueError("bad PDF")
        with patch.object(pdf, "decide_device", return_value="cuda"), \
             patch.object(torch.cuda, "is_available", return_value=False):
            with self.assertRaisesRegex(ValueError, "bad PDF"):
                pdf._phase(operation)

    def test_independent(self):
        calls=[]
        def layout(dev):
            calls.append(("layout",dev))
        def ocr(dev):
            calls.append(("ocr",dev))
            if dev=="cuda":
                raise torch.OutOfMemoryError("unused secret")
        with patch.object(pdf, "decide_device", return_value="cuda"), \
             patch.object(torch.cuda, "is_available", return_value=False):
            self.assertEqual(pdf._phase(layout)[1:],("cuda",None))
            self.assertEqual(pdf._phase(ocr)[1:],("cpu","gpu_oom"))
        self.assertEqual(calls,[("layout","cuda"),("ocr","cuda"),("ocr","cpu")])

    def test_driver(self):
        with patch.object(pdf, "decide_device", side_effect=RuntimeError("CUDA driver version is insufficient")):
            self.assertEqual(pdf._phase(lambda device: device), ("cpu", "cpu", "unsupported_device"))

    def test_cudnn(self):
        self.exercise("cuda", RuntimeError("CUDA: CUDNN_STATUS_ALLOC_FAILED"), "gpu_oom")

    def test_wrapped_cause(self):
        def read(device):
            if device == "cuda":
                try:
                    raise torch.OutOfMemoryError()
                except Exception as error:
                    raise RuntimeError("Page conversion failed") from error
            return 5
        with patch.object(pdf, "decide_device", return_value="cuda"), \
             patch.object(torch.cuda, "is_available", return_value=False):
            self.assertEqual(pdf._phase(read), (5, "cpu", "gpu_oom"))

    def test_intel_xpu(self):
        self.exercise("xpu", RuntimeError("XPU out of memory"), "gpu_oom")

    def test_cuda_device(self):
        self.exercise("cuda", RuntimeError("CUDA error: invalid device ordinal"), "unsupported_device")

    def test_bad_cleanup(self):
        with patch.object(torch.cuda, "empty_cache", side_effect=AssertionError("not initialized")):
            self.exercise("cuda", torch.OutOfMemoryError(), "gpu_oom")

    def test_cuda_bfloat16(self):
        self.exercise("cuda", RuntimeError("not implemented for 'BFloat16'"), "unsupported_device")

    def test_misleading_error(self):
        self.exercise("cuda", ValueError("crop not implemented for this PDF"), "raise")

    def test_preflight_low_memory_skips_gpu_load_and_returns_gpu_low_memory(self):
        calls = []
        fractions = []

        def operation(device):
            calls.append(device)
            return "ok"

        gib = 1024**3
        with patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=False), \
             patch.object(torch.cuda, "mem_get_info", return_value=(int(1.5 * gib), int(4 * gib))), \
             patch.object(torch.cuda, "set_per_process_memory_fraction", side_effect=lambda f, d=None: fractions.append((f, d))):
            result, actual, fallback = pdf._phase(operation, min_cuda_free_bytes=int(2.5 * gib))
        self.assertEqual((result, actual, fallback), ("ok", "cpu", "gpu_low_memory"))
        self.assertEqual(calls, ["cpu"])
        self.assertEqual(fractions, [])

    def test_select_device_multi_gpu_and_pre_turing_fallback(self):
        with patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=True), \
             patch.object(pdf.accelerator_device, "select_cuda_device", return_value="cuda:1"):
            self.assertEqual(pdf._phase(lambda d: d), ("cuda:1", "cuda:1", None))

        with patch.object(pdf, "decide_device", return_value="cuda:0"), \
             patch.object(torch.cuda, "is_available", return_value=True), \
             patch.object(pdf.accelerator_device, "select_cuda_device", return_value=None):
            self.assertEqual(pdf._phase(lambda d: d), ("cpu", "cpu", "unsupported_device"))

    def test_wddm_memory_fraction_applied_only_on_cuda(self):
        fractions = []
        gib = 1024**3
        with patch.object(pdf, "decide_device", return_value="cuda:1"), \
             patch.object(torch.cuda, "is_available", return_value=False), \
             patch.object(torch.cuda, "mem_get_info", return_value=(int(6 * gib), int(8 * gib))), \
             patch.object(torch.cuda, "set_per_process_memory_fraction", side_effect=lambda f, d=None: fractions.append((f, d))):
            res, dev, reason = pdf._phase(lambda d: d)
        self.assertEqual((res, dev, reason), ("cuda:1", "cuda:1", None))
        self.assertEqual(len(fractions), 1)
        expected = (6 * gib - 256 * 1024 * 1024) / (8 * gib)
        self.assertAlmostEqual(fractions[0][0], expected, places=5)
        self.assertEqual(fractions[0][1], 1)

        fractions.clear()
        with patch.object(pdf, "decide_device", return_value="mps"), \
             patch.object(torch.cuda, "set_per_process_memory_fraction", side_effect=lambda f, d=None: fractions.append((f, d))):
            res, dev, reason = pdf._phase(lambda d: d)
        self.assertEqual((res, dev, reason), ("mps", "mps", None))
        self.assertEqual(fractions, [])

    def test_release_accelerator_tolerates_empty_cache_errors(self):
        with patch.object(torch.cuda, "empty_cache", side_effect=RuntimeError("driver reset")):
            pdf._release_accelerator("cuda:0")
        with patch.object(torch.mps, "empty_cache", side_effect=RuntimeError("mps error"), create=True):
            pdf._release_accelerator("mps")
        pdf._release_accelerator("cpu")

    def test_ocr_files_aligned_with_models_manifest(self):
        self.assertEqual(
            set(pdf.OCR_FILES),
            {
                "chat_template.jinja",
                "config.json",
                "generation_config.json",
                "model.safetensors",
                "processor_config.json",
                "tokenizer.json",
                "tokenizer_config.json",
            },
        )

    def test_network(self):
        self.assertEqual(connections, [])


@unittest.skipUnless(os.environ.get("FREE_TEST_WEIGHTS") == "1", "Requires cached models and generated PDFs")
class Live(unittest.TestCase):
    def test_local(self):
        fixture = home / ".scratch/fixtures"
        base = tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        layout_version = None
        for kind, ocr in [("article", False), ("mixed", False), ("mixed", True)]:
            run = Path(tempfile.mkdtemp(dir=base.name))
            source = fixture / f"{kind}.pdf"
            summary = pdf.convert(source, run, ocr)
            data = load_result(run/"result", source_sha256=sha256_file(source))
            for phase in ["layout","ocr"]:
                if not ocr and phase=="ocr":
                    self.assertIsNone(summary[phase])
                    continue
                metadata = summary[phase]
                if metadata["device"] == "cpu":
                    self.assertIn(metadata["fallback"], {"cpu_only", "gpu_oom", "gpu_low_memory", "unsupported_device"})
                else:
                    self.assertNotIn("fallback", metadata)
                self.assertEqual(data.manifest.effective[phase], metadata)
                self.assertTrue(metadata["version"])
                self.assertRegex(metadata["version"], r"^(?:sha256:[0-9a-f]{64}|[0-9a-f]{40})$")
            if layout_version:
                self.assertEqual(summary["layout"]["version"],layout_version)
            layout_version = summary["layout"]["version"]
            read = lambda n: (run/"result"/"pages"/f"{n}.json").read_text(encoding="utf-8")
            self.assertEqual(summary["incompletePages"],[2] if kind=="mixed" and not ocr else [])
            self.assertIn("A01" if kind=="mixed" else "Atlante", read(1))
            if ocr:
                self.assertEqual(summary["ocr"]["model"],"ibm-granite/granite-docling-v2-2b")
                self.assertIn("A02",read(2))
                self.assertIn("1891",read(2))
        self.assertEqual(connections, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
