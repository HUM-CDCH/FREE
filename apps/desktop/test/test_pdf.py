"""Offline phase selection tests. Set FREE_TEST_WEIGHTS=1 for the real Docling/Granite fixtures."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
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
                                       ("ocr", pdf.REPO, pdf.OCR_FILES, "b"*40)):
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
        for kind, folder in self.paths.items():
            self.assertEqual(pdf._select(self.local, kind), (folder, folder.parent.name))
            extra = folder / "pytorch_model.bin"
            extra.write_bytes(b"other")
            with self.assertRaisesRegex(FileNotFoundError, kind + "_missing"):
                pdf._select(self.local, kind)
            extra.unlink()
            model = folder / "model.safetensors"
            model.write_bytes(b"corrupted")
            with patch.object(pdf.settings, "artifacts_path", folder.parent):
                with self.assertRaisesRegex(FileNotFoundError, kind + "_missing"):
                    pdf._select(self.local, kind)

    def test_partial_never_loaded_or_hashed_and_external_cache_still_works(self):
        for kind, folder in self.paths.items():
            model = folder / "model.safetensors"
            model.rename(folder / "model.safetensors.part")
            with patch.object(pdf, "sha256_file", side_effect=AssertionError("unexpected hash")):
                with self.assertRaisesRegex(FileNotFoundError, kind + "_missing"):
                    pdf._select(self.local, kind)
                legacy = pdf.settings.artifacts_path / folder.name
                legacy.mkdir(parents=True)
                for item in self.local["models"][kind]["files"]:
                    (legacy / item["name"]).write_bytes(b"external")
                self.assertEqual(pdf._select(self.local, kind), (legacy, None))


def no_network(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.gethostbyname"):
        connections.append(event)
        raise AssertionError("offline")


sys.addaudithook(no_network)
import pdf
import torch
from kei_exp.pagefile import load_result
from kei_exp.canonical import sha256_file

torch.set_num_threads(5)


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
        with patch.object(pdf, "decide_device", return_value=device):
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
        with patch.object(pdf, "decide_device", return_value="cuda"):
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
        with patch.object(pdf, "decide_device", return_value="cuda"):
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
        with patch.object(pdf, "decide_device", return_value="cuda"):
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
                    self.assertIn(metadata["fallback"], {"cpu_only", "gpu_oom", "unsupported_device"})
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
