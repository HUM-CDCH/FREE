"""FREE Desktop PDF sidecar. The archive owns one new run directory per immutable revision."""
import gc
import json
import math
import os
import re
import stat
import sys
import tempfile
from contextlib import contextmanager, nullcontext, suppress
from contextvars import ContextVar
from dataclasses import replace
from functools import partial
from importlib.metadata import version
from pathlib import Path

import numpy as np
from bs4 import BeautifulSoup
from PIL import Image

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  HF_HUB_DISABLE_PROGRESS_BARS="1")


def _docling_directory(path: Path) -> Path:
    # Docling's native parser and TableFormer append "/" to directory names.
    # Win32 rejects that separator under the extended prefix returned by Rust canonicalize().
    raw = str(path)
    if os.name != "nt" or not raw.startswith("\\\\?\\"):
        return path
    alias = raw[4:]
    if alias[:4].upper() == "UNC\\":
        alias = "\\\\" + alias[4:]
    if os.path.isabs(alias) and not os.path.isreserved(alias) and os.path.samefile(path, alias):
        return Path(alias)
    return path


def _load_windows_docling():
    # Keep the original CPU or CUDA site at its original priority.
    from importlib.util import find_spec

    site = str(Path(find_spec("docling_parse").origin).parents[1])
    alias = str(_docling_directory(Path(site)))
    if alias == site:
        return
    index = sys.path.index(site)
    try:
        sys.path[index] = alias
        __import__("docling_parse")
    finally:
        sys.path[index] = site


if os.name == "nt":
    _load_windows_docling()

def _load_accelerator_device():
    existing = sys.modules.get("accelerator_device")
    if existing is not None:
        return existing
    from importlib.util import module_from_spec, spec_from_file_location

    spec = spec_from_file_location("accelerator_device", Path(__file__).resolve().with_name("accelerator_device.py"))
    if spec is None or spec.loader is None:
        raise ImportError("accelerator_device")
    module = module_from_spec(spec)
    sys.modules["accelerator_device"] = module
    spec.loader.exec_module(module)
    return module


accelerator_device = _load_accelerator_device()
import torch
from docling.datamodel.accelerator_options import AcceleratorOptions
from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import LayoutObjectDetectionOptions, PdfPipelineOptions
from docling.datamodel.settings import settings
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling.exceptions import AcceleratorDeviceNotAvailableError
from docling.utils.accelerator_utils import decide_device
from docling_core.transforms.deserializer.doclang import DocLangDocDeserializer
from docling_core.transforms.serializer.plain_text import PlainTextDocSerializer, PlainTextParams
from huggingface_hub.constants import HF_HUB_CACHE
from kei_exp import cut as cut_module
from kei_exp import weights
from kei_exp.canonical import sha256_file
from kei_exp.cut import CutError, artwork_crops, context_box, cut_pages, render_region, whole_pages
from kei_exp.files import publish
from kei_exp.geometry import crop_overlap
from kei_exp.kie.ingest_model import IngestConfig
from kei_exp.kie.primitives import IngestError
from kei_exp.kie.stages import ingest as ingest_stage
from kei_exp.kie.stages.ocr import ARTWORK_CONTEXT, HybridRegion, _page_has_ink, hybrid_regions, inventory
from kei_exp.models import MODELS
from kei_exp.pages import BookPages, PdfPages, check_render_size
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, region_info
from kei_exp.result import Source, fingerprint, write_result
from kei_exp.transcription import html as html_export
from kei_exp.transcription import hybrid
from kei_exp.transcription.native import BLOCK_LAYERS, PageBoundPipeline, blocks_of, native_regions, normalize_formulas
from kei_exp.transcription.native_pdf import visible_text_source
from kei_exp.transcription.specs import VLM_SPECS
from kei_exp.transcription.types import (
    ConversionError,
    Execution,
    OcrRegion,
    PageRecord,
    RunParams,
    Transcription,
    html_to_text,
)
from kei_exp.transcription.vlm import DocLangPage

OCR = "granite_docling_v2_2b"
REPO = MODELS[OCR].repo
# Keep native-only layout's existing render guard. Both local OCR engines use
# the same crop resolution as the parsing service, independent of model scaling.
NATIVE_DPI = 144
OCR_DPI = RunParams.crop_dpi
OCR_FILES = (
    "chat_template.jinja",
    "config.json",
    "generation_config.json",
    "model.safetensors",
    "processor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
)

SURYA_OCR = "surya"
# Desktop Surya v3 stops repeated prose in full-page generation. Version the
# local transformers path independently of the Parsing Service's vLLM client.
DESKTOP_SURYA_TEXT_RULES = 3
SURYA_REPO = MODELS[SURYA_OCR].repo
SURYA_MAX_NEW_TOKENS = MODELS[SURYA_OCR].max_new_tokens or 16384
SURYA_LAYOUT_MAX_TOKENS = MODELS[SURYA_OCR].params["SURYA_MAX_TOKENS_LAYOUT"]
SURYA_BLOCK_CEILING = MODELS[SURYA_OCR].params["SURYA_MAX_TOKENS_BLOCK_CEILING"]
SURYA_FILES = (
    "chat_template.jinja",
    "config.json",
    "generation_config.json",
    "model.safetensors",
    "preprocessor_config.json",
    "processor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "video_preprocessor_config.json",
)
HIGH_ACCURACY_BBOX_PROMPT = (
    "OCR this image to HTML. Each block is a div with data-label and data-bbox "
    "(x0 y0 x1 y1, normalized 0-1000)."
)
LAYOUT_PROMPT = (
    'Output the layout of this image as JSON. Each entry is a dict with '
    '"label", "bbox", and "count" fields. Bbox is x0 y0 x1 y1, normalized 0-1000.'
)
BLOCK_PROMPT = "OCR this block image to HTML."
LAYOUT_PRED_RELABEL = {
    "Caption": "Caption",
    "Footnote": "Footnote",
    "Equation-Block": "Equation",
    "List-Group": "ListGroup",
    "Page-Header": "PageHeader",
    "Page-Footer": "PageFooter",
    "Image": "Picture",
    "Section-Header": "SectionHeader",
    "Table": "Table",
    "Text": "Text",
    "Complex-Block": "Figure",
    "Code-Block": "Code",
    "Form": "Form",
    "Table-Of-Contents": "TableOfContents",
    "Figure": "Figure",
    "Chemical-Block": "ChemicalBlock",
    "Diagram": "Diagram",
    "Bibliography": "Bibliography",
    "Blank-Page": "BlankPage",
}
TEXT_LABELS = frozenset({
    "Text",
    "SectionHeader",
    "PageHeader",
    "PageFooter",
    "Caption",
    "Footnote",
    "Code",
    "Bibliography",
})
SKIP_CANON_LABELS = frozenset({"Figure", "Picture", "Diagram", "BlankPage"})
BLANK_WHITE_THRESHOLD = 245
BLANK_PIXEL_FRACTION = 0.99
UNIFORM_COLOR_STD = 8.0
SURYA_MAX_RETRIES = 3
_JSON_ARRAY_RE = re.compile(r"\[.*\]", re.DOTALL)

LAYOUT_SINGLE = "single"
LAYOUT_SPREAD = "spread"
LAYOUT_AUTO = "auto"
_LAYOUT_ALIASES = {
    "single": (LAYOUT_SINGLE, "pdf"),
    "pages": (LAYOUT_SINGLE, "pdf"),
    "spread": (LAYOUT_SPREAD, "ingest"),
    "spreads": (LAYOUT_SPREAD, "ingest"),
    "auto": (LAYOUT_AUTO, "pdf"),
}


def _failure(error):
    # Docling wraps some torch failures in a page status and preserves only their text.
    if isinstance(error, torch.OutOfMemoryError):
        return "gpu_oom"
    if isinstance(error, AcceleratorDeviceNotAvailableError):
        return "unsupported_device"
    message = str(error).casefold()
    if isinstance(error, (MemoryError, FileNotFoundError, PermissionError)) or "cpuallocator" in message:
        return None
    gpu = re.search(r"\b(?:cuda|mps|mpsgraph|xpu|gpu|cublas|cudnn|nvidia|hip)(?:\b|_)", message)
    if (gpu and ("out of memory" in message or "status_alloc_failed" in message)
            or message == "out of memory"):
        return "gpu_oom"
    if ("unsupported device" in message or "no kernel image" in message or
            re.search(r"not implemented for ['\"]?(?:bfloat16|half|float16)\b", message) or
            gpu and any(reason in message for reason in (
                "unsupported", "not supported", "not implemented", "not currently implemented",
                "does not support", "doesn't support", "does not have support", "could not run",
                "not available", "unavailable", "not compiled", "not built", "invalid device",
                "driver version is insufficient", "no nvidia driver", "initialization failed"))):
        return "unsupported_device"
    if error.__cause__:
        return _failure(error.__cause__)


_MIB = 1024 * 1024
_GIB = 1024 * _MIB
_WDDM_HEADROOM_BYTES = 256 * _MIB
_OCR_MIN_FREE_VRAM = {
    SURYA_OCR: int(2.5 * _GIB),
    OCR: int(6.0 * _GIB),
}


def _release_accelerator(device):
    gc.collect()
    if not device or device == "cpu":
        return
    backend = device.split(":")[0]
    if backend in ("cuda", "mps", "xpu"):
        # A driver failure can make even cache cleanup unavailable.
        with suppress(AttributeError, RuntimeError, AssertionError, OSError):
            getattr(torch, backend).empty_cache()


def _select_device():
    device = decide_device("auto")
    if device.startswith("cuda"):
        chosen = accelerator_device.select_cuda_device(torch)
        if chosen is not None:
            return chosen
        if torch.cuda.is_available():
            raise RuntimeError("CUDA device compute capability below 7.5 is unsupported")
    return device


def _cuda_memory_info(device):
    with suppress(AttributeError, RuntimeError, AssertionError, OSError, TypeError, ValueError):
        free_bytes, total_bytes = torch.cuda.mem_get_info(device)
        if total_bytes > 0 and free_bytes >= 0:
            return int(free_bytes), int(total_bytes)
    return None


def _apply_cuda_memory_fraction(device, mem=None):
    info = mem if mem is not None else _cuda_memory_info(device)
    if info is None:
        return
    free_bytes, total_bytes = info
    fraction = max(0.1, min(1.0, (free_bytes - _WDDM_HEADROOM_BYTES) / total_bytes))
    with suppress(AttributeError, RuntimeError, AssertionError, OSError, TypeError, ValueError):
        dev_index = int(device.split(":")[1]) if ":" in device else None
        if dev_index is not None:
            torch.cuda.set_per_process_memory_fraction(fraction, dev_index)
        else:
            torch.cuda.set_per_process_memory_fraction(fraction)


def _phase(operation, *args, min_cuda_free_bytes=None):
    device = None
    try:
        device = _select_device()
        if device == "cpu":
            reason = "unsupported_device" if os.environ.get("FREE_CUDA_FAILED") else "cpu_only"
            return operation("cpu", *args), "cpu", reason
        if device.startswith("cuda"):
            mem = _cuda_memory_info(device)
            if min_cuda_free_bytes is not None and mem is not None and mem[0] < min_cuda_free_bytes:
                device = "cpu"
                return operation("cpu", *args), "cpu", "gpu_low_memory"
            _apply_cuda_memory_fraction(device, mem)
        return operation(device, *args), device, None
    except Exception as error:
        if device == "cpu":
            raise
        reason = _failure(error)
        if not reason:
            raise
    # Release the failed pipeline and its traceback before allocating a CPU copy.
    _release_accelerator(device)
    return operation("cpu", *args), "cpu", reason


def _layout_dir(layout):
    # Match PageBoundPipeline's weights.local and Docling's explicit artifacts fallback.
    root = Path(settings.artifacts_path or settings.cache_dir / "models" / version("docling"))
    spec = layout.model_spec.get_engine_config(layout.engine_options.engine_type)
    return root / spec.repo_id.replace("/", "--")


def _version(folder, files):
    if folder.parent.name == "snapshots" and re.fullmatch("[0-9a-f]{40}", folder.name):
        return folder.name
    return "sha256:" + fingerprint({name: sha256_file(folder / name) for name in files})


def _info(model, revision, device, reason):
    info = {"model": model, "version": revision, "device": device}
    if reason:
        info["fallback"] = reason
    return info


def _layout_weights():
    layout = LayoutObjectDetectionOptions.from_preset(DEFAULT_LAYOUT_MODEL)
    folder = _layout_dir(layout)
    if not all((folder / name).is_file() for name in weights._LAYOUT_FILES):
        raise FileNotFoundError("layout_missing")
    table_path = folder.parent / weights.TableStructureModel._model_repo_folder
    tables = all((table_path / name).is_file() for name in weights._TABLE_FILES)
    return layout, tables


@contextmanager
def _no_artifacts_path():
    # Docling's HTML SimplePipeline validates settings.artifacts_path even though HTML export uses no models.
    previous = settings.artifacts_path
    settings.artifacts_path = None
    try:
        yield
    finally:
        settings.artifacts_path = previous


def _table_pipeline(table_root):
    # Docling normally looks for both repositories under one root. The verified
    # snapshots have independent revisions, so do not copy, link or merge them.
    class ManagedTablePipeline(PageBoundPipeline):
        def __init__(self, pipeline_options):
            super().__init__(pipeline_options.model_copy(update={"do_table_structure": False}))
            self.table_model = weights.TableStructureModel(
                enabled=True,
                artifacts_path=_docling_directory(table_root),
                options=pipeline_options.table_structure_options,
                accelerator_options=pipeline_options.accelerator_options,
            )
            self.pipeline_options.do_table_structure = True

    return ManagedTablePipeline


_ALLOW_ADJACENT_TABLES: ContextVar[bool] = ContextVar("free_pdf_allow_adjacent_tables", default=True)


def _layout(device, pdf, source, *, table_root=None, allow_adjacent_tables=None):
    if allow_adjacent_tables is None:
        allow_adjacent_tables = _ALLOW_ADJACENT_TABLES.get()
    layout, tables = _layout_weights()
    pipeline = PageBoundPipeline
    if table_root is not None:
        tables = True
        pipeline = _table_pipeline(table_root)
    elif not allow_adjacent_tables:
        tables = False
    options = PdfPipelineOptions(do_ocr=False, force_backend_text=True, do_table_structure=tables,
        accelerator_options=AcceleratorOptions(device=device),
        layout_options=layout, artifacts_path=_layout_dir(layout).parent)
    converter = None
    result = None
    try:
        try:
            converter = DocumentConverter(format_options={InputFormat.PDF:
                PdfFormatOption(pipeline_cls=pipeline, pipeline_options=options)})
            result = converter.convert(visible_text_source(pdf), raises_on_error=False)
        except (OSError, FileNotFoundError) as error:
            raise RuntimeError(f"Local Docling weights required: {DEFAULT_LAYOUT_MODEL}") from error
        finally:
            del converter
        # Only recover a partial conversion whose missing or damaged pages are identifiable.
        # A document-wide failure must never masquerade as a successful native read.
        built = [page.page_no for page in result.pages]
        failed = {error.page_no for error in result.errors}
        missing = set(source.sizes).difference(built)
        if (result.status not in (ConversionStatus.SUCCESS, ConversionStatus.PARTIAL_SUCCESS)
                or len(set(built)) != len(built) or not set(built).issubset(source.sizes)
                or not failed.issubset(source.sizes)
                or (result.status == ConversionStatus.PARTIAL_SUCCESS and not (missing or failed))):
            reason = " ".join(error.error_message for error in result.errors)
            raise RuntimeError("Docling layout failed: " + reason)

        document = result.document
        normalize_formulas(document)
        scans, artwork, pages = set(), [], []
        with PdfPages(pdf) as images:
            for n in source.sizes:
                regions = (None if n in failed or n in missing else
                           native_regions(pdf, (n, n), allow_large_raster_artwork=True))
                if regions is None:
                    # Do not publish a scan's invisible search layer as native evidence.
                    with images.page(n).render(72) as image:
                        if image.getextrema()[0] < 250:
                            scans.add(n)
                    blocks = []
                    markdown = ""
                    text = ""
                else:
                    artwork.extend(regions)
                    blocks = blocks_of(document, n, omit=tuple(r.bbox for r in regions))
                    if not blocks and not regions:
                        scans.add(n)
                        markdown = ""
                        text = ""
                    else:
                        markdown = document.export_to_markdown(page_no=n)
                        text = document.export_to_text(page_no=n)
                pages.append(PageRecord(page=n, region=None, image=None, seconds=None,
                    input_tokens=0, output_tokens=0, stop=None, capped=False, payload={"blocks": blocks},
                    stats={}, markdown=markdown, text=text, incomplete=None, source_page=n))
    finally:
        del result
    native, regions = hybrid_regions(Transcription({}, pages), True, artwork)
    regions.extend(HybridRegion(OcrRegion(n, (0.0, 0.0, *source.sizes[n])), "page", 0, 0)
                   for n in sorted(scans))
    return native, regions, tables


def _resolve_layout(layout=None):
    if layout is None:
        return LAYOUT_SINGLE, "pdf"
    if not isinstance(layout, str):
        raise ValueError("unsupported_layout")
    resolved = _LAYOUT_ALIASES.get(layout.strip().lower())
    if resolved is None:
        raise ValueError("unsupported_layout")
    return resolved


def _parse_cli_layout(argv=None):
    # Tolerate wrapper positional arguments (e.g., free_cuda.py run <folder>) while accepting --layout.
    args = list(sys.argv[1:] if argv is None else argv)
    layout = None
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--layout":
            if index + 1 >= len(args):
                raise ValueError("unsupported_layout")
            layout = args[index + 1]
            index += 2
            continue
        if arg.startswith("--layout="):
            layout = arg.split("=", 1)[1]
            index += 1
            continue
        index += 1
    return layout


def _resolve_ocr_model(ocr_model=None):
    resolved = OCR if ocr_model is None else ocr_model
    if resolved not in (OCR, SURYA_OCR):
        raise ValueError("unsupported_ocr_model")
    return resolved


def _ocr_spec(ocr_model=None):
    resolved = _resolve_ocr_model(ocr_model)
    if resolved == SURYA_OCR:
        return resolved, "surya", SURYA_REPO, SURYA_FILES
    return resolved, "ocr", REPO, OCR_FILES


def _weights(ocr_model=None):
    # A revision fetched directly can be present without a local 'main' ref.
    _, _, repo, required_files = _ocr_spec(ocr_model)
    folder = repo.replace("/", "--")
    root = Path(HF_HUB_CACHE) / ("models--" + folder)
    revision = root / "refs" / "main"
    snapshots = root / "snapshots"
    if settings.artifacts_path and (Path(settings.artifacts_path) / folder).is_dir():
        paths = [Path(settings.artifacts_path) / folder]
    elif revision.is_file():
        commit = revision.read_text().strip()
        if not re.fullmatch("[0-9a-f]{40}", commit):
            raise FileNotFoundError("ocr_missing")
        paths = [snapshots / commit]
    else:
        paths = list(snapshots.glob("*"))
    if len(paths) != 1 or not all((paths[0] / name).is_file() for name in required_files):
        raise FileNotFoundError("ocr_missing")
    return paths[0]


def _verified(folder, files, *, closed_parent=True):
    # Docling can also load TableFormer from a sibling folder. Managed snapshots are closed sets.
    try:
        checked_dirs = (folder.parent.parent, folder.parent, folder) if closed_parent else (folder,)
        for path in checked_dirs:
            if not path.is_dir(follow_symlinks=False) or path.is_junction():
                return False
        if closed_parent and set(folder.parent.iterdir()) != {folder}:
            return False
        # Nested model repositories must obey the same closed-set rule as flat ones.
        # Enumerate only the expected directories, checking links before descending.
        expected = {}
        for item in files:
            parent = folder
            for part in item["name"].split("/"):
                if not re.fullmatch(r"[\w.-]+", part) or part.endswith("."):
                    return False
                expected.setdefault(parent, set()).add(part)
                parent = parent / part
        for directory, children in expected.items():
            if not directory.is_dir(follow_symlinks=False) or directory.is_junction():
                return False
            if {p.name for p in directory.iterdir() if not p.name.endswith(".part")} != children:
                return False
        for item in files:
            info = (folder / item["name"]).lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != item["size"]:
                return False
        return all(sha256_file(folder / item["name"]) == item["sha256"] for item in files)
    except OSError:
        return False


def _managed_table_root(local):
    """Use only the independent TableFormer snapshot, keeping layout-only profiles usable."""
    package = local["models"].get("table") if local else None
    if not package:
        return None
    root = Path(local["root"])
    revision = package["revision"]
    repo = weights.TableStructureModel._model_repo_folder
    if (not root.is_absolute() or not re.fullmatch("[0-9a-f]{40}", revision)
            or package["repo"] != repo.replace("--", "/")
            or sorted(item["name"] for item in package["files"]) != sorted(weights._TABLE_FILES)):
        return None
    if not _verified(root / revision / repo, package["files"]):
        return None
    return root / revision


def _select(local, kind, ocr_model=None):
    resolved_ocr = _resolve_ocr_model(ocr_model) if kind == "ocr" else None
    if kind == "ocr":
        _, local_key, expected_repo, _ = _ocr_spec(resolved_ocr)
    else:
        local_key = kind
        expected_repo = None
    package = local["models"].get(local_key) if local else None
    if local:
        root = Path(local["root"])
        if package:
            revision = package["revision"]
            name = (expected_repo.replace("/", "--") if kind == "ocr"
                    else _layout_dir(LayoutObjectDetectionOptions.from_preset(DEFAULT_LAYOUT_MODEL)).name)
            folder = root / revision / name
            if (root.is_absolute() and re.fullmatch("[0-9a-f]{40}", revision)
                    and name == package["repo"].replace("/", "--") and _verified(folder, package["files"])):
                return folder, revision
    folder = _weights(resolved_ocr) if kind == "ocr" else _layout_dir(_layout_weights()[0])
    # A legacy setting pointing back into a failed managed snapshot must not bypass verification.
    if local and folder.resolve().is_relative_to(root.resolve()):
        raise FileNotFoundError(kind + "_missing")
    # External/legacy caches must still satisfy the pinned file manifest whenever one is supplied.
    if package and not _verified(folder, package["files"], closed_parent=False):
        raise FileNotFoundError(kind + "_missing")
    return folder, None


def _scale_to_fit(
    img: Image.Image,
    max_size: tuple[int, int] = (3072, 2048),
    min_size: tuple[int, int] = (1792, 28),
    grid_size: int = 28,
) -> Image.Image:
    width, height = img.size
    if width <= 0 or height <= 0:
        return img
    original_ar = width / height
    current_pixels = width * height
    max_pixels = max_size[0] * max_size[1]
    min_pixels = min_size[0] * min_size[1]
    scale = 1.0
    if current_pixels > max_pixels:
        scale = (max_pixels / current_pixels) ** 0.5
    elif current_pixels < min_pixels:
        scale = (min_pixels / current_pixels) ** 0.5
    w_blocks = max(1, round((width * scale) / grid_size))
    h_blocks = max(1, round((height * scale) / grid_size))
    while (w_blocks * h_blocks * grid_size * grid_size) > max_pixels:
        if w_blocks == 1 and h_blocks == 1:
            break
        if w_blocks == 1:
            h_blocks -= 1
            continue
        if h_blocks == 1:
            w_blocks -= 1
            continue
        ar_w_loss = abs(((w_blocks - 1) / h_blocks) - original_ar)
        ar_h_loss = abs((w_blocks / (h_blocks - 1)) - original_ar)
        if ar_w_loss < ar_h_loss:
            w_blocks -= 1
        else:
            h_blocks -= 1
    new_width = w_blocks * grid_size
    new_height = h_blocks * grid_size
    if (new_width, new_height) == (width, height):
        return img
    return img.resize((new_width, new_height), resample=Image.Resampling.LANCZOS)


def _detect_repeat_token(
    predicted_tokens: str,
    base_max_repeats: int = 4,
    window_size: int = 500,
    cut_from_end: int = 0,
    scaling_factor: float = 3.0,
) -> bool:
    if cut_from_end > 0:
        predicted_tokens = predicted_tokens[:-cut_from_end]
    if not predicted_tokens:
        return False
    for seq_len in range(1, window_size // 2 + 1):
        candidate_seq = predicted_tokens[-seq_len:]
        max_repeats = int(base_max_repeats * (1 + scaling_factor / seq_len))
        repeat_count = 0
        pos = len(predicted_tokens) - seq_len
        if pos < 0:
            continue
        while pos >= 0:
            if predicted_tokens[pos : pos + seq_len] == candidate_seq:
                repeat_count += 1
                pos -= seq_len
            else:
                break
        if repeat_count > max_repeats:
            return True
    return False


def _is_blank_region(
    image: Image.Image,
    *,
    white_threshold: int = BLANK_WHITE_THRESHOLD,
    blank_pixel_fraction: float = BLANK_PIXEL_FRACTION,
    uniform_color_std: float = UNIFORM_COLOR_STD,
) -> bool:
    arr = np.asarray(image.convert("RGB"))
    if arr.size == 0:
        return False
    if np.all(arr >= white_threshold, axis=-1).mean() > blank_pixel_fraction:
        return True
    per_channel_std = arr.reshape(-1, arr.shape[-1]).std(axis=0)
    return float(per_channel_std.max()) < uniform_color_std


def _strip_fences(text: str) -> str:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\r?\n", "", cleaned)
        cleaned = re.sub(r"\r?\n```\s*$", "", cleaned)
    return cleaned


def _crop_block(image: Image.Image, polygon, pad: int = 4) -> Image.Image:
    xs = [p[0] for p in polygon]
    ys = [p[1] for p in polygon]
    if not xs or not ys or not all(math.isfinite(v) for v in (*xs, *ys)):
        return image.crop((0, 0, 1, 1))
    x0 = max(0, int(min(xs)) - pad)
    y0 = max(0, int(min(ys)) - pad)
    x1 = min(image.size[0], int(max(xs)) + pad)
    y1 = min(image.size[1], int(max(ys)) + pad)
    if x1 <= x0 or y1 <= y0:
        return image.crop((0, 0, 1, 1))
    return image.crop((x0, y0, x1, y1))


def _drop_blank_text_blocks(image: Image.Image, blocks: list[dict]) -> list[dict]:
    kept = []
    for block in blocks:
        if block["label"] not in TEXT_LABELS or block["skipped"] or block.get("error"):
            kept.append(block)
            continue
        crop = _crop_block(image, block["polygon"])
        try:
            if not _is_blank_region(crop):
                kept.append(block)
        finally:
            crop.close()
    return kept


def _parse_surya_full_page_html(raw: str, image_size: tuple[int, int] = (1000, 1000)) -> list[dict]:
    cleaned = _strip_fences(raw).strip()
    if not cleaned:
        return []
    w, h = image_size
    soup = BeautifulSoup(cleaned, "html.parser")
    divs = soup.find_all("div", recursive=False)
    blocks = []
    for div in divs:
        raw_label = div.get("data-label")
        bbox_str = div.get("data-bbox")
        if not raw_label or not bbox_str:
            continue
        try:
            parts = [float(x) for x in str(bbox_str).replace(",", " ").split()]
        except ValueError:
            continue
        if len(parts) != 4 or not all(math.isfinite(x) for x in parts):
            continue
        for tag in div.find_all(attrs={"data-bbox": True}):
            del tag["data-bbox"]
        for tag in div.find_all(attrs={"data-label": True}):
            del tag["data-label"]
        inner = "".join(str(c) for c in div.contents).strip()
        raw_label = str(raw_label)
        label = LAYOUT_PRED_RELABEL.get(raw_label, raw_label)
        skipped = label in SKIP_CANON_LABELS
        x0 = parts[0] / 1000 * w
        y0 = parts[1] / 1000 * h
        x1 = parts[2] / 1000 * w
        y1 = parts[3] / 1000 * h
        blocks.append({
            "bbox": [x0, y0, x1, y1],
            "polygon": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
            "label": label,
            "raw_label": raw_label,
            "reading_order": len(blocks),
            "html": "" if skipped else inner,
            "skipped": skipped,
            "error": False,
            "confidence": 1.0,
        })
    return blocks


def _parse_surya_layout(raw: str) -> list[dict]:
    cleaned = _strip_fences(raw)
    match = _JSON_ARRAY_RE.search(cleaned)
    if not match:
        raise ValueError(f"No JSON array found in layout output: {raw[:500]!r}")
    data = json.loads(match.group(0))
    if not isinstance(data, list):
        raise ValueError("Layout output is not a JSON array")
    out = []
    for item in data:
        if not isinstance(item, dict) or "bbox" not in item:
            continue
        raw_bbox = item["bbox"]
        try:
            parts = [float(x) for x in (raw_bbox.replace(",", " ").split() if isinstance(raw_bbox, str) else raw_bbox)]
        except (TypeError, ValueError):
            continue
        if len(parts) != 4 or not all(math.isfinite(x) for x in parts):
            continue
        raw_label = str(item.get("label", "block"))
        try:
            count = max(0, int(item.get("count") or 0))
        except (TypeError, ValueError):
            count = 0
        out.append({
            "label": LAYOUT_PRED_RELABEL.get(raw_label, raw_label),
            "raw_label": raw_label,
            "bbox": (parts[0], parts[1], parts[2], parts[3]),
            "count": count,
        })
    return out


def _has_repeat_loop(raw: str) -> bool:
    return _detect_repeat_token(raw) or (len(raw) > 50 and _detect_repeat_token(raw, cut_from_end=50))


def _is_empty_figure_loop(blocks: list[dict], raw: str, image_size: tuple[int, int]) -> bool:
    if len(blocks) <= 1 or html_to_text(raw).strip():
        return False
    w, h = image_size
    first = (blocks[0]["label"], blocks[0]["html"])
    return _has_repeat_loop(raw) and all(
        block["label"] in {"Figure", "Picture", "Diagram"}
        and block["bbox"] == [0.0, 0.0, float(w), float(h)]
        and (block["label"], block["html"]) == first
        for block in blocks
    )


def _is_raw_empty_figure_loop(raw: str, image_size: tuple[int, int]) -> bool:
    if not raw.strip() or html_to_text(raw).strip() or not _has_repeat_loop(raw):
        return False
    try:
        parsed = _parse_surya_full_page_html(raw, image_size)
    except Exception:
        return False
    return _is_empty_figure_loop(parsed, raw, image_size)


def _expand_plan_with_context(pages, plan, dpi, *, is_hybrid_artwork: bool):
    unit_no, region, _ = plan
    try:
        if is_hybrid_artwork:
            expanded, = artwork_crops(
                pages, [(unit_no, region.bbox, region.order, "figure")], dpi, context_pt=ARTWORK_CONTEXT,
            )
            return expanded if expanded[1].bbox != region.bbox else None
        page_obj = pages.page(unit_no)
        expanded_bbox = context_box(page_obj, region.bbox, ARTWORK_CONTEXT)
        if expanded_bbox == region.bbox:
            return None
        expanded_transform = page_obj.crop_transform(dpi, expanded_bbox)
        expanded_size = page_obj.render_size(dpi, expanded_bbox)
        check_render_size(*expanded_size, unit_no, dpi)
        expanded_region = replace(region, bbox=expanded_bbox, transform=expanded_transform)
        return (unit_no, expanded_region, expanded_size)
    except (CutError, ConversionError, ValueError):
        return None


def _filter_expanded_blocks(blocks, active_plan, original_bbox, number, reasons):
    if active_plan[1].bbox == original_bbox:
        return blocks
    transform = active_plan[1].transform
    if transform is None:
        return blocks
    kept = []
    for block in blocks:
        if not block["polygon"]:
            kept.append(block)
            continue
        overlap = crop_overlap(block["polygon"], transform, original_bbox)
        if overlap == "outside":
            continue
        if overlap == "crossing" and not block["skipped"] and html_to_text(block["html"]).strip():
            reasons.append(f"OCR text crosses the original artwork boundary on page {number}; ownership is ambiguous")
        kept.append(block)
    return kept


def _granite_ocr_crop(pages, plan, dpi, number, processor, model, device, dtype, prompt, spec, plain, ordinal):
    with render_region(pages.page(plan[0]), plan[1], dpi) as crop:
        batch = processor(text=[prompt], images=[crop.convert("RGB")], return_tensors="pt").to(device, dtype)
        try:
            tokens = model.generate(**batch, do_sample=False, max_new_tokens=spec.max_new_tokens,
                                    stop_strings=["</doclang>"], tokenizer=processor.tokenizer)
            try:
                ids = batch.input_ids if hasattr(batch, "input_ids") else batch["input_ids"]
                count = int(ids.shape[1])
                output_tokens = int(tokens.shape[1] - count)
                raw = processor.batch_decode(tokens[:, count:], skip_special_tokens=False)[0]
            finally:
                del tokens
        finally:
            del batch
    capped = output_tokens >= spec.max_new_tokens
    stop = "length" if capped else "stop"
    try:
        if raw.count("<doclang") != 1 or raw.count("</doclang>") != 1 or "<page_break" in raw:
            raise ValueError(f"Incomplete OCR on page {number}")
        doc = DocLangDocDeserializer().deserialize_str(raw[raw.index("<doclang"):raw.index("</doclang>") + 10])
        if set(doc.pages) != {1}:
            raise ValueError(f"Unexpected OCR page count on page {number}")
        output = DocLangPage(
            blocks=blocks_of(doc, 1, ocr=True),
            markdown=doc.export_to_markdown(traverse_pictures=True, allowed_meta_names=set(),
                                             include_picture_classification=False),
            text=PlainTextDocSerializer(doc=doc, params=plain).serialize().text,
            page_size=doc.pages[1].size.as_tuple(),
            image_size=plan[2],
        )
    except ValueError as error:
        # Per-page resilience: record this page/crop as incomplete rather than aborting the entire PDF.
        return PageRecord(
            page=ordinal, region=region_info(plan), image=None, seconds=None, input_tokens=count,
            output_tokens=output_tokens, stop=stop, capped=capped, stats={}, source_page=None,
            payload={"prediction": None}, markdown="", text="",
            incomplete=str(error) or f"Incomplete OCR on page {number}",
        )
    return PageRecord(
        page=ordinal, region=region_info(plan), image=None, seconds=None, input_tokens=count,
        output_tokens=output_tokens, stop=stop, capped=capped, stats={}, source_page=None,
        payload={"prediction": None, **output.evidence(plan[2])}, markdown=output.markdown,
        text=output.text, incomplete=None if output.text.strip() else f"No OCR text on page {number}",
    )


def _hybrid_plans(pages, regions: list[HybridRegion], dpi):
    for crop in regions:
        region = crop.region
        if crop.kind == "page":
            # Only nonblank pages are escalated by _layout. Use the same ink-bearing
            # whole-page plan as the service, including for faint scans.
            plan, = whole_pages(pages, [region.page], dpi)
        else:
            plan, = artwork_crops(pages, [(region.page, region.bbox, crop.order, crop.kind)], dpi)
        yield plan


def _merge_ocr(native, regions, plans, records):
    anchors = [crop.anchor for crop in regions]
    tables = frozenset(i for i, crop in enumerate(regions, 1) if crop.table)
    with _no_artifacts_path():
        return hybrid.supplement(native, Transcription({}, records), plans, anchors, tables)


def _recognize(device, pdf, native, regions, initial_plans, path, dpi=OCR_DPI):
    from transformers import AutoModelForImageTextToText, AutoProcessor

    dtype = accelerator_device.select_dtype(device, torch)
    processor = AutoProcessor.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModelForImageTextToText.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True).to(device).eval()
    spec = VLM_SPECS[OCR]
    prompt = processor.apply_chat_template([{"role": "user", "content": [
        {"type": "image"}, {"type": "text", "text": spec.prompt}]}], tokenize=False, add_generation_prompt=True)
    plain = PlainTextParams(layers=BLOCK_LAYERS, traverse_pictures=True, allowed_meta_names=set(),
                            include_picture_classification=False)
    # Native blocks stay untouched. Each crop owns only its pixels and is spliced at its reading position.
    records, plans = [], []
    try:
        with PdfPages(pdf) as pages, torch.inference_mode():
            for ordinal, plan in enumerate(initial_plans, 1):
                number = plan[0]
                record = _granite_ocr_crop(
                    pages, plan, dpi, number, processor, model, device, dtype, prompt, spec, plain, ordinal,
                )
                records.append(record)
                plans.append(plan)
    finally:
        del model, processor
    return _merge_ocr(native, regions, plans, records)


def _recognize_plans(device, pdf, book, plans, path, dpi=OCR_DPI):
    from transformers import AutoModelForImageTextToText, AutoProcessor

    dtype = accelerator_device.select_dtype(device, torch)
    processor = AutoProcessor.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModelForImageTextToText.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True).to(device).eval()
    spec = VLM_SPECS[OCR]
    prompt = processor.apply_chat_template([{"role": "user", "content": [
        {"type": "image"}, {"type": "text", "text": spec.prompt}]}], tokenize=False, add_generation_prompt=True)
    plain = PlainTextParams(layers=BLOCK_LAYERS, traverse_pictures=True, allowed_meta_names=set(),
                            include_picture_classification=False)
    records = []
    try:
        page_ctx = nullcontext(book) if book is not None else PdfPages(pdf)
        with page_ctx as pages, torch.inference_mode():
            for ordinal, plan in enumerate(plans, 1):
                unit_no = plan[0]
                number = book.page(unit_no).ingest.spread if book is not None else unit_no
                records.append(_granite_ocr_crop(
                    pages, plan, dpi, number, processor, model, device, dtype, prompt, spec, plain, ordinal,
                ))
    finally:
        del model, processor
    return Transcription({}, records), plans


def _stop_repeated_prose(processor, prompt_length):
    """Surya can describe a picture in a loop instead of emitting the requested HTML."""
    saw_markup = False

    def stop(input_ids, scores, **kwargs):
        nonlocal saw_markup
        # One crop per generation. Never interrupt structured output (e.g. repeated table cells).
        if saw_markup or (input_ids.shape[1] - prompt_length) % 128:
            return False
        raw = processor.batch_decode(input_ids[:, prompt_length:], skip_special_tokens=True)[0]
        saw_markup = "<" in raw
        # The normal repeat check rejects this reply and runs the existing recovery path.
        return not saw_markup and _has_repeat_loop(raw)

    return stop


def _surya_generate_fn(processor, model, device, dtype):
    def _generate(image, prompt_text, max_new_tokens, *, temperature=None, top_p=None):
        scaled = _scale_to_fit(image)
        batch = None
        tokens = None
        try:
            prompt = processor.apply_chat_template(
                [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": prompt_text}]}],
                tokenize=False, add_generation_prompt=True,
            )
            batch = processor(text=[prompt], images=[scaled], return_tensors="pt").to(device, dtype)
            ids = batch.input_ids if hasattr(batch, "input_ids") else batch["input_ids"]
            count = int(ids.shape[1])
            gen_kwargs = {"max_new_tokens": max_new_tokens}
            if prompt_text == HIGH_ACCURACY_BBOX_PROMPT:
                gen_kwargs["stopping_criteria"] = [_stop_repeated_prose(processor, count)]
            if temperature is not None and temperature > 0:
                gen_kwargs["do_sample"] = True
                gen_kwargs["temperature"] = temperature
                if top_p is not None:
                    gen_kwargs["top_p"] = top_p
            else:
                gen_kwargs["do_sample"] = False
            tokens = model.generate(**batch, **gen_kwargs)
            out_tokens = int(tokens.shape[1] - count)
            raw = processor.batch_decode(tokens[:, count:], skip_special_tokens=True)[0]
            return raw, count, out_tokens, out_tokens >= max_new_tokens
        finally:
            del tokens, batch
            if scaled is not image:
                scaled.close()

    def _generate_with_retries(image, prompt_text, max_new_tokens, *, validator=None, stop_on_figure_loop=None):
        after_error = False
        failed_text = False
        raw = ""
        in_tok = out_tok = 0
        capped = False
        errored = False
        for retries in range(SURYA_MAX_RETRIES + 1):
            temp = min(0.2 * retries, 0.8) if retries > 0 else None
            top_p = (0.1 if after_error else 0.95) if retries > 0 else None
            try:
                raw, in_tok, out_tok, capped = _generate(
                    image, prompt_text, max_new_tokens, temperature=temp, top_p=top_p,
                )
                errored = False
            except Exception as error:
                if isinstance(error, (MemoryError, ConversionError)) or _failure(error):
                    raise
                errored = True
                raw, in_tok, out_tok, capped = "", 0, 0, False
                if retries < SURYA_MAX_RETRIES:
                    after_error = True
                    continue
                break
            repeated = _has_repeat_loop(raw)
            if html_to_text(raw).strip() and (capped or repeated):
                failed_text = True
            if stop_on_figure_loop is not None and stop_on_figure_loop(raw):
                return raw, in_tok, out_tok, capped, False, failed_text, True
            if repeated and retries < SURYA_MAX_RETRIES:
                after_error = False
                continue
            if validator is not None:
                if not validator(raw):
                    if retries < SURYA_MAX_RETRIES:
                        after_error = True
                        continue
            break
        return raw, in_tok, out_tok, capped, errored, failed_text, False

    return _generate_with_retries


def _surya_transcribe_crop(
    pages, plan, dpi, number, ordinal, pdf_stem, converter, generate_with_retries, *,
    allow_context_expand: bool, is_hybrid_artwork: bool,
):
    original_bbox = plan[1].bbox
    active_plan = plan
    can_expand = allow_context_expand and (
        context_box(pages.page(plan[0]), original_bbox, ARTWORK_CONTEXT) != original_bbox
    )
    failed_text = False

    def _run_on_plan(current_plan, *, watch_figure_loop: bool):
        nonlocal failed_text
        with render_region(pages.page(current_plan[0]), current_plan[1], dpi) as crop:
            rgb = crop.convert("RGB")
            try:
                w, h = current_plan[2]
                is_blank = _is_blank_region(rgb)
                raw, input_tokens, output_tokens, capped, errored, attempt_failed_text, figure_loop = (
                    generate_with_retries(
                        rgb,
                        HIGH_ACCURACY_BBOX_PROMPT,
                        SURYA_MAX_NEW_TOKENS,
                        stop_on_figure_loop=(
                            (lambda r: _is_raw_empty_figure_loop(r, (w, h))) if watch_figure_loop else None
                        ),
                    )
                )
                failed_text = failed_text or attempt_failed_text
                if figure_loop:
                    return None, True
                repeated = _has_repeat_loop(raw)
                blocks = None
                if not errored and not repeated and not capped:
                    if raw.strip():
                        try:
                            parsed = _parse_surya_full_page_html(raw, (w, h))
                        except Exception:
                            parsed = None
                        if parsed and not _is_empty_figure_loop(parsed, raw, (w, h)):
                            blocks = _drop_blank_text_blocks(rgb, parsed)
                    elif is_blank:
                        blocks = []

                reasons = []
                total_in, total_out, any_capped = input_tokens, output_tokens, capped
                if blocks is None:
                    def _valid_layout(candidate_raw):
                        try:
                            items = _parse_surya_layout(candidate_raw)
                        except Exception:
                            return False
                        return bool(items) or is_blank

                    layout_raw, l_in, l_out, l_capped, l_err, _, _ = generate_with_retries(
                        rgb, LAYOUT_PROMPT, SURYA_LAYOUT_MAX_TOKENS, validator=_valid_layout,
                    )
                    total_in, total_out, any_capped = l_in, l_out, l_capped
                    blocks = []
                    layout_failed = l_err
                    layout_items = []
                    if not layout_failed:
                        try:
                            layout_items = _parse_surya_layout(layout_raw)
                        except Exception:
                            layout_items = []
                            layout_failed = True
                    if not layout_failed:
                        for idx, item in enumerate(layout_items):
                            x0 = item["bbox"][0] / 1000 * w
                            y0 = item["bbox"][1] / 1000 * h
                            x1 = item["bbox"][2] / 1000 * w
                            y1 = item["bbox"][3] / 1000 * h
                            bbox = [x0, y0, x1, y1]
                            polygon = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
                            label = item["label"]
                            raw_label = item["raw_label"]
                            skipped = label in SKIP_CANON_LABELS
                            if skipped:
                                blocks.append({
                                    "bbox": bbox, "polygon": polygon, "label": label, "raw_label": raw_label,
                                    "reading_order": idx, "html": "", "skipped": True, "error": False,
                                    "confidence": 1.0,
                                })
                                continue
                            block_crop = _crop_block(rgb, polygon)
                            try:
                                budget = min(max(item["count"] + 100, 64), SURYA_BLOCK_CEILING)
                                b_raw, b_in, b_out, b_capped, b_gen_err, b_failed_text, _ = generate_with_retries(
                                    block_crop, BLOCK_PROMPT, budget,
                                )
                            finally:
                                block_crop.close()
                            total_in += b_in
                            total_out += b_out
                            any_capped = any_capped or b_capped
                            b_html = _strip_fences(b_raw).strip()
                            b_err = (
                                b_gen_err
                                or b_capped
                                or _has_repeat_loop(b_raw)
                                or (b_failed_text and not html_to_text(b_html).strip())
                            )
                            if b_failed_text:
                                failed_text = True
                            blocks.append({
                                "bbox": bbox, "polygon": polygon, "label": label, "raw_label": raw_label,
                                "reading_order": idx, "html": "" if b_err else b_html,
                                "skipped": False, "error": b_err, "confidence": 0.0 if b_err else 1.0,
                            })
                    if layout_failed or (not blocks and not is_blank):
                        reasons.append(f"OCR layout fallback failed on page {number}")
                    if any_capped:
                        reasons.append(f"OCR output capped on page {number}")
                    errors = sum(1 for b in blocks if b.get("error"))
                    if errors:
                        reasons.append(f"{errors} OCR block{'s' if errors > 1 else ''} failed on page {number}")

                # Check failed_text BEFORE boundary ownership filtering (matching surya.py:433-440).
                if failed_text and not any(not b["skipped"] and html_to_text(b["html"]).strip() for b in blocks):
                    reasons.append(f"Empty OCR after unreliable generation on page {number}")

                blocks = _filter_expanded_blocks(blocks, current_plan, original_bbox, number, reasons)

                html = "\n".join(b["html"] for b in blocks if not b["skipped"])
                with _no_artifacts_path():
                    markdown, unreadable = html_export.markdown(converter, html, f"{pdf_stem}-{number}")
                if unreadable:
                    reasons.append(f"Docling HTML export failed on page {number}: {unreadable}")
                text = html_to_text(html)
                errors = sum(1 for b in blocks if b.get("error"))
                skipped_count = sum(1 for b in blocks if b.get("skipped"))
                record = PageRecord(
                    page=ordinal, region=region_info(current_plan), image=None, seconds=None,
                    input_tokens=total_in, output_tokens=total_out, stop=None, capped=any_capped,
                    payload={"blocks": blocks, "image_bbox": [0.0, 0.0, float(w), float(h)]},
                    stats={"blocks": len(blocks), "errors": errors, "skipped": skipped_count,
                           "input_tokens": total_in, "output_tokens": total_out, "capped": any_capped},
                    markdown=markdown, text=text, incomplete="; ".join(reasons) or None, source_page=None,
                )
                return record, False
            finally:
                rgb.close()

    record, needs_context = _run_on_plan(active_plan, watch_figure_loop=can_expand)
    if needs_context:
        expanded = _expand_plan_with_context(pages, active_plan, dpi, is_hybrid_artwork=is_hybrid_artwork)
        if expanded is not None:
            active_plan = expanded
        record, _ = _run_on_plan(active_plan, watch_figure_loop=False)
    return active_plan, record


def _surya_processor(path):
    from transformers import AutoProcessor, TokenizersBackend

    processor = AutoProcessor.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    # Surya uses the Qwen architecture with its own character tokenizer. Transformers 5.23 selects
    # Qwen's byte-level tokenizer by architecture, changing even spaces and newlines in the prompt.
    processor.tokenizer = TokenizersBackend.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    return processor


def _recognize_surya(device, pdf, native, regions, initial_plans, path, dpi=OCR_DPI):
    from transformers import AutoModelForImageTextToText

    dtype = accelerator_device.select_dtype(device, torch)
    processor = _surya_processor(path)
    model = AutoModelForImageTextToText.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True).to(device).eval()
    converter = html_export.converter()
    generate_with_retries = _surya_generate_fn(processor, model, device, dtype)

    records, plans = [], []
    try:
        with PdfPages(pdf) as pages, torch.inference_mode():
            for ordinal, plan in enumerate(initial_plans, 1):
                number = plan[0]
                crop = regions[ordinal - 1]
                is_screened_artwork = crop.kind == "figure" and not crop.table
                final_plan, record = _surya_transcribe_crop(
                    pages, plan, dpi, number, ordinal, pdf.stem, converter, generate_with_retries,
                    allow_context_expand=is_screened_artwork, is_hybrid_artwork=is_screened_artwork,
                )
                records.append(record)
                plans.append(final_plan)
    finally:
        del model, processor
    return _merge_ocr(native, regions, plans, records)


def _recognize_surya_plans(device, pdf, book, plans, path, dpi=OCR_DPI):
    from transformers import AutoModelForImageTextToText

    dtype = accelerator_device.select_dtype(device, torch)
    processor = _surya_processor(path)
    model = AutoModelForImageTextToText.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True).to(device).eval()
    converter = html_export.converter()
    generate_with_retries = _surya_generate_fn(processor, model, device, dtype)

    records = []
    final_plans = []
    try:
        page_ctx = nullcontext(book) if book is not None else PdfPages(pdf)
        with page_ctx as pages, torch.inference_mode():
            for ordinal, plan in enumerate(plans, 1):
                unit_no = plan[0]
                number = book.page(unit_no).ingest.spread if book is not None else unit_no
                final_plan, record = _surya_transcribe_crop(
                    pages, plan, dpi, number, ordinal, pdf.stem, converter, generate_with_retries,
                    allow_context_expand=True, is_hybrid_artwork=False,
                )
                if (final_plan[1].kind == "page" and not record.incomplete
                        and not hybrid._has_text(record) and _page_has_ink(pages.page(unit_no))):
                    record = replace(record, incomplete=f"page {number}: whole-page OCR crop {ordinal} returned no text")
                final_plans.append(final_plan)
                records.append(record)
    finally:
        del model, processor
    return Transcription({}, records), final_plans


def _is_fully_scanned(pdf: Path, source: Source, *, allow_large_raster_artwork: bool) -> bool:
    return all(
        native_regions(pdf, (n, n), allow_large_raster_artwork=allow_large_raster_artwork) is None
        for n in source.sizes
    )


def _plan_scanned_crops(pages, numbers, dpi, *, layout_model, keep_margins):
    """Plan layout-aware crops (cut='auto') across scanned pages/book pages, with per-page fallback to full page."""
    plans = []
    cut_module._layout_converter.cache_clear()
    try:
        for number in numbers:
            try:
                page_plans = list(cut_pages(
                    pages, [number], dpi, layout_model=layout_model, keep_margins=keep_margins,
                ))
            except (MemoryError, ConversionError):
                raise
            except Exception:
                # CutError (thresholds, scanner border, invalid crop) or layout failure:
                # fall back cleanly to the full page rather than aborting the PDF.
                page_plans = list(whole_pages(pages, [number], dpi))
            if not page_plans and _page_has_ink(pages.page(number)):
                # An empty layout is not proof of an empty page.
                page_plans = list(whole_pages(pages, [number], dpi))
            plans.extend(page_plans)
    finally:
        cut_module._layout_converter.cache_clear()
        gc.collect()
    return plans


def _publish_result(
    outcome, execution, inputs, source, *,
    run, summary, tables, layout_version, ocr_revision, resolved_layout, ingest_digest, table_revision=None,
):
    # Keep recoverable incomplete imports for inspection, but do not publish an
    # empty success (e.g. all blank pages, or a layout cut with no content).
    if not outcome.incomplete and not any(hybrid._has_text(record) for record in outcome.pages):
        raise ConversionError("No readable content in PDF")
    manifest = write_result(
        outcome, execution, inputs, source,
        ingest_digest=ingest_digest, directory=run / "result",
    )
    manifest.recipe.update(
        desktop=3,
        layout=resolved_layout,
        table_structure=tables,
        layout_revision=layout_version,
        ocr_revision=ocr_revision,
    )
    if table_revision is not None:
        manifest.recipe["table_revision"] = table_revision
    if execution.model == SURYA_OCR:
        if execution.transcriber == "hybrid":
            manifest.recipe["text_rules"][SURYA_OCR] = DESKTOP_SURYA_TEXT_RULES
        else:
            manifest.recipe["text_rules"] = DESKTOP_SURYA_TEXT_RULES
    manifest.recipe["versions"].update(transformers=version("transformers"), torch=version("torch"))
    manifest.fingerprint = fingerprint(manifest.recipe)
    manifest.effective.update(summary)
    with publish(run / "result" / "result.json") as part:
        part.write_text(manifest.model_dump_json(indent=2), encoding="utf-8")
    return {**summary, "incompletePages": [n for n, entry in manifest.pages.items() if not entry.complete]}


def _convert_scanned(
    pdf, run, source, execution, *,
    folder, layout_version, path, ocr_revision,
    resolved_ocr, ocr_dpi, resolved_layout, requested_page_source,
):
    summary = {"layout": _info(DEFAULT_LAYOUT_MODEL, layout_version, "cpu", "cpu_only"), "ocr": None}
    if not path:
        pages_out = []
        with PdfPages(pdf) as images:
            for n in source.sizes:
                with images.page(n).render(72) as image:
                    needs_ocr = image.getextrema()[0] < 250
                pages_out.append(PageRecord(
                    page=n, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                    stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                    incomplete=f"Page {n} needs OCR" if needs_ocr else None, source_page=n,
                ))
        return _publish_result(
            Transcription({}, pages_out), execution, inventory(list(source.sizes), None, None), source,
            run=run, summary=summary, tables=False,
            layout_version=layout_version, ocr_revision=None,
            resolved_layout=resolved_layout, ingest_digest=None,
        )

    ocr_repo = SURYA_REPO if resolved_ocr == SURYA_OCR else REPO
    ocr_files = SURYA_FILES if resolved_ocr == SURYA_OCR else OCR_FILES
    revision = ocr_revision or _version(path, ocr_files)
    keep_margins = MODELS[resolved_ocr].keep_margins
    run.mkdir(parents=True, exist_ok=True)

    ingest_ctx = tempfile.TemporaryDirectory(prefix="ingest-", dir=run) if requested_page_source == "ingest" else None
    book = None
    ingest_digest = None
    effective_page_source = "pdf"
    try:
        if ingest_ctx is not None:
            ingest_dir = Path(ingest_ctx.name)
            try:
                artifact = ingest_stage.run(pdf, IngestConfig(split="spread"), ingest_dir)
            except IngestError as error:
                raise ConversionError(f"Spread split ingest failed: {error}") from error
            book = BookPages(ingest_dir, artifact.pages, artifact.envelope.digest)
            ingest_digest = book.digest
            effective_page_source = "ingest"

        # CRITICAL offline scoping: keep settings.artifacts_path set across the ENTIRE cut phase
        # so cut.py:82 (weights.local) returns None and never contacts the HuggingFace hub.
        previous = settings.artifacts_path
        try:
            settings.artifacts_path = folder.parent
            if book is not None:
                numbers = book.numbers_in(None)
                plans = _plan_scanned_crops(
                    book, numbers, ocr_dpi, layout_model=DEFAULT_LAYOUT_MODEL, keep_margins=keep_margins,
                )
            else:
                numbers = list(source.sizes)
                with PdfPages(pdf) as pdf_pages:
                    plans = _plan_scanned_crops(
                        pdf_pages, numbers, ocr_dpi, layout_model=DEFAULT_LAYOUT_MODEL, keep_margins=keep_margins,
                    )
        finally:
            settings.artifacts_path = previous

        execution = replace(
            execution,
            transcriber=MODELS[resolved_ocr].kind,
            model=resolved_ocr,
            repo=ocr_repo,
            cut="auto",
            layout_model=DEFAULT_LAYOUT_MODEL,
            crop_dpi=ocr_dpi,
            page_source=effective_page_source,
            ingest={"split": "spread"} if effective_page_source == "ingest" else None,
        )

        if plans:
            def recognize_scanned(device):
                plan_copy = list(plans)
                if resolved_ocr == SURYA_OCR:
                    return _recognize_surya_plans(device, pdf, book, plan_copy, path, ocr_dpi)
                return _recognize_plans(device, pdf, book, plan_copy, path, ocr_dpi)

            (outcome, final_plans), device, reason = _phase(
                recognize_scanned, min_cuda_free_bytes=_OCR_MIN_FREE_VRAM[resolved_ocr],
            )
            summary["ocr"] = _info(ocr_repo, revision, device, reason)
        else:
            outcome, final_plans = Transcription({}, []), []

        inputs = inventory(numbers, final_plans, book)
        return _publish_result(
            outcome, execution, inputs, source,
            run=run, summary=summary, tables=False,
            layout_version=layout_version, ocr_revision=revision,
            resolved_layout=resolved_layout, ingest_digest=ingest_digest,
        )
    finally:
        if ingest_ctx is not None:
            ingest_ctx.cleanup()


def _preflight_pages(pdf, dpi):
    with PdfPages(pdf) as pages:
        if not 1 <= pages.count <= 2000:
            raise ValueError("Invalid page count")
        for number in range(1, pages.count + 1):
            check_render_size(*pages.page(number).render_size(dpi), number, dpi)


def convert(
    pdf: Path,
    run: Path,
    ocr: bool = False,
    *,
    local=None,
    ocr_model: str | None = None,
    layout: str | None = None,
) -> dict:
    resolved_ocr = _resolve_ocr_model(ocr_model)
    resolved_layout, requested_page_source = _resolve_layout(layout)
    folder, layout_revision = _select(local, "layout")
    ocr_dpi = OCR_DPI if ocr else NATIVE_DPI
    # Native layout can read a page even when a whole-page OCR bitmap would exceed the limit.
    _preflight_pages(pdf, NATIVE_DPI)
    execution = Execution(pdf=pdf, transcriber="native", model=None, repo=None, url=None, cut="none",
        layout_model=DEFAULT_LAYOUT_MODEL, crop_dpi=None, max_image_size=None, max_output_tokens=None,
        stream=False, pages=None, debug_dir=None, result_dir=run / "result", page_source="pdf", ingest_dir=None)
    source = Source.of(execution)
    layout_version = layout_revision or _version(folder, weights._LAYOUT_FILES)
    scanned = _is_fully_scanned(pdf, source, allow_large_raster_artwork=(requested_page_source == "pdf"))
    if scanned and ocr:
        # Any scan may require whole-page fallback. Reject it before ingest, layout or OCR loads.
        _preflight_pages(pdf, ocr_dpi)
    path, ocr_revision = _select(local, "ocr", resolved_ocr) if ocr else (None, None)
    if scanned:
        return _convert_scanned(
            pdf, run, source, execution,
            folder=folder, layout_version=layout_version,
            path=path, ocr_revision=ocr_revision,
            resolved_ocr=resolved_ocr, ocr_dpi=ocr_dpi,
            resolved_layout=resolved_layout, requested_page_source=requested_page_source,
        )
    # Only the native branch needs table weights. Scanned pages never load TableFormer.
    # In managed Desktop profiles, never fall back to unverified adjacent TableFormer files.
    table_root = _managed_table_root(local)
    read_layout = partial(_layout, table_root=table_root) if table_root else _layout
    # PageBoundPipeline consults the global setting. Scope it to layout only, including a CPU retry.
    previous = settings.artifacts_path
    adjacent_token = _ALLOW_ADJACENT_TABLES.set(local is None)
    try:
        settings.artifacts_path = _docling_directory(folder.parent)
        (native, regions, tables), device, reason = _phase(read_layout, pdf, source)
    finally:
        _ALLOW_ADJACENT_TABLES.reset(adjacent_token)
        settings.artifacts_path = previous
    summary = {"layout": _info(DEFAULT_LAYOUT_MODEL, layout_version, device, reason), "ocr": None}
    if device != "cpu":
        _release_accelerator(device)
    revision = None
    if regions and path:
        # Validate all requested 250 dpi crops, including text padding, before loading either OCR engine.
        with PdfPages(pdf) as pages:
            initial_plans = list(_hybrid_plans(pages, regions, ocr_dpi))

        # Recognition replaces entries in the page list. A failed attempt must not change its retry input.
        def recognize(device):
            target = replace(native, pages=native.pages.copy())
            if resolved_ocr == SURYA_OCR:
                return _recognize_surya(device, pdf, target, regions, initial_plans, path, ocr_dpi)
            return _recognize(device, pdf, target, regions, initial_plans, path, ocr_dpi)

        ocr_repo = SURYA_REPO if resolved_ocr == SURYA_OCR else REPO
        ocr_files = SURYA_FILES if resolved_ocr == SURYA_OCR else OCR_FILES
        revision = ocr_revision or _version(path, ocr_files)
        native, device, reason = _phase(recognize, min_cuda_free_bytes=_OCR_MIN_FREE_VRAM[resolved_ocr])
        summary["ocr"] = _info(ocr_repo, revision, device, reason)
        execution = replace(execution, transcriber="hybrid", model=resolved_ocr, repo=ocr_repo, crop_dpi=ocr_dpi,
                            ocr_regions=tuple(crop.region for crop in regions if crop.kind != "page"),
                            ocr_pages=tuple(crop.region.page for crop in regions if crop.kind == "page"))
    elif regions:
        missing = {crop.region.page for crop in regions}
        native = replace(native, pages=[replace(page, incomplete=f"Page {page.page} needs OCR")
                         if page.page in missing else page for page in native.pages])

    return _publish_result(
        native, execution, inventory(list(source.sizes), None, None), source,
        run=run, summary=summary, tables=tables,
        table_revision=table_root.name if table_root else None,
        layout_version=layout_version, ocr_revision=revision,
        resolved_layout=resolved_layout, ingest_digest=None,
    )


def main(argv=None):
    from kei_exp.pagefile import load_result
    try:
        cli_layout = _parse_cli_layout(argv)
        request = json.loads(sys.stdin.readline())
        local = request.get("local")
        ocr_model = request.get("ocrModel")
        layout = request.get("layout") if request.get("layout") is not None else cli_layout
        _resolve_layout(layout)
        if "pdf" in request:
            pdf, run = Path(request["pdf"]), Path(request["run"])
            info = convert(pdf, run, request["ocr"], local=local, ocr_model=ocr_model, layout=layout)
            checked = load_result(run / "result", source_sha256=sha256_file(pdf))
            print(json.dumps({**info, "generation": checked.manifest.generation, "digest": checked.manifest.digest}))
        else:
            _resolve_ocr_model(ocr_model)
            _select(local, "layout")
            if request["ocr"]:
                _select(local, "ocr", ocr_model)
            print(json.dumps({"ready": True}))
    except Exception as error:
        reason = str(error) if str(error) in ("layout_missing", "ocr_missing") else "conversion_failed"
        print(json.dumps({"error": reason}))
        sys.exit(1)


if __name__ == "__main__":
    main()
