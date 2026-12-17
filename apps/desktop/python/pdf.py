"""FREE Desktop PDF sidecar. The archive owns one new run directory per immutable revision."""
import gc
import json
import math
import os
import re
import stat
import sys
from contextlib import contextmanager, suppress
from dataclasses import replace
from importlib.metadata import version
from pathlib import Path

import numpy as np
from bs4 import BeautifulSoup
from PIL import Image

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  HF_HUB_DISABLE_PROGRESS_BARS="1")


def _load_windows_docling():
    # The native parser appends "/" to its package path, invalid under the verbatim prefix.
    # Import from the same CPU or CUDA site at its original priority using a Win32 alias.
    from importlib.util import find_spec

    site = str(Path(find_spec("docling_parse").origin).parents[1])
    if not site.startswith("\\\\?\\"):
        return
    alias = site[4:]
    if alias[:4].upper() == "UNC\\":
        alias = "\\\\" + alias[4:]
    if not os.path.isabs(alias) or os.path.isreserved(alias) or not os.path.samefile(site, alias):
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
from kei_exp import weights
from kei_exp.canonical import sha256_file
from kei_exp.cut import artwork_crops, render_region
from kei_exp.files import publish
from kei_exp.kie.stages.ocr import inventory, unreadable_blocks
from kei_exp.models import MODELS
from kei_exp.pages import PdfPages, check_render_size
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, anchor
from kei_exp.result import Source, fingerprint, write_result
from kei_exp.transcription import html as html_export
from kei_exp.transcription import hybrid
from kei_exp.transcription.native import BLOCK_LAYERS, PageBoundPipeline, blocks_of, native_regions
from kei_exp.transcription.native_pdf import visible_text_source
from kei_exp.transcription.specs import VLM_SPECS
from kei_exp.transcription.types import Execution, OcrRecord, OcrRegion, PageRecord, Transcription, html_to_text
from kei_exp.transcription.vlm import DocLangPage

OCR = "granite_docling_v2_2b"
REPO = MODELS[OCR].repo
DPI = 144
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
SURYA_REPO = MODELS[SURYA_OCR].repo
SURYA_DPI = round(72 * MODELS[SURYA_OCR].scale)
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
_JSON_ARRAY_RE = re.compile(r"\[.*\]", re.DOTALL)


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


def _layout(device, pdf, source):
    layout, tables = _layout_weights()
    options = PdfPipelineOptions(do_ocr=False, force_backend_text=True, do_table_structure=tables,
        accelerator_options=AcceleratorOptions(device=device),
        layout_options=layout, artifacts_path=_layout_dir(layout).parent)
    converter = None
    result = None
    try:
        try:
            converter = DocumentConverter(format_options={InputFormat.PDF:
                PdfFormatOption(pipeline_cls=PageBoundPipeline, pipeline_options=options)})
            result = converter.convert(visible_text_source(pdf), raises_on_error=False)
        except (OSError, FileNotFoundError) as error:
            raise RuntimeError(f"Local Docling weights required: {DEFAULT_LAYOUT_MODEL}") from error
        finally:
            del converter
        if result.status != ConversionStatus.SUCCESS:
            reason = " ".join(error.error_message for error in result.errors)
            raise RuntimeError("Docling layout failed: " + reason)

        scans, artwork, pages = set(), [], []
        with PdfPages(pdf) as images:
            for n in source.sizes:
                regions = native_regions(pdf, (n, n), allow_large_raster_artwork=True)
                if regions is None:
                    # Do not publish a scan's invisible search layer as native evidence.
                    with images.page(n).render(72) as image:
                        if image.getextrema()[0] < 250:
                            scans.add(n)
                    blocks = []
                else:
                    artwork.extend(regions)
                    blocks = blocks_of(result.document, n, omit=tuple(r.bbox for r in regions))
                    if not blocks and not regions:
                        scans.add(n)
                text = "\n".join(html_to_text(b["html"]) for b in blocks)
                pages.append(PageRecord(page=n, region=None, image=None, seconds=None,
                    input_tokens=0, output_tokens=0, stop=None, capped=False, payload={"blocks": blocks},
                    stats={}, markdown=text, text=text, incomplete=None, source_page=n))
    finally:
        del result
    native, repairs, _, kinds = unreadable_blocks(Transcription({}, pages), True, artwork)
    regions = [(r, "figure", False) for r in artwork]
    regions.extend((r, kind, kind == "figure") for r, kind in zip(repairs, kinds, strict=True))
    regions.extend((OcrRegion(n, (0.0, 0.0, *source.sizes[n])), "page", False) for n in sorted(scans))
    return native, regions, tables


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


def _verified(folder, files):
    # Docling can also load TableFormer from a sibling folder. Managed snapshots are closed sets.
    try:
        for path in (folder.parent.parent, folder.parent, folder):
            if not path.is_dir(follow_symlinks=False) or path.is_junction():
                return False
        if set(folder.parent.iterdir()) != {folder}:
            return False
        names = {path.name for path in folder.iterdir() if not path.name.endswith(".part")}
        if names != {item["name"] for item in files}:
            return False
        for item in files:
            info = (folder / item["name"]).lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != item["size"]:
                return False
        return all(sha256_file(folder / item["name"]) == item["sha256"] for item in files)
    except OSError:
        return False


def _select(local, kind, ocr_model=None):
    resolved_ocr = _resolve_ocr_model(ocr_model) if kind == "ocr" else None
    if kind == "ocr":
        _, local_key, expected_repo, _ = _ocr_spec(resolved_ocr)
    else:
        local_key = kind
        expected_repo = None
    if local:
        root = Path(local["root"])
        package = local["models"].get(local_key)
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


def _recognize(device, pdf, native, regions, path):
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
    scans, records, plans, anchors, tables = {}, [], [], [], set()
    try:
        with PdfPages(pdf) as pages, torch.inference_mode():
            for region, kind, table in regions:
                number = region.page
                blocks = native.pages[number - 1].payload["blocks"]
                at = anchor([b["bbox"] for b in blocks], region.bbox,
                            {i for i, b in enumerate(blocks) if b["label"] in hybrid.FURNITURE})
                plan, = artwork_crops(pages, [(number, region.bbox, at, kind)], DPI)
                with render_region(pages.page(number), plan[1], DPI) as crop:
                    batch = processor(text=[prompt], images=[crop.convert("RGB")], return_tensors="pt").to(device, dtype)
                    try:
                        tokens = model.generate(**batch, do_sample=False, max_new_tokens=spec.max_new_tokens,
                                                stop_strings=["</doclang>"], tokenizer=processor.tokenizer)
                        try:
                            count = int(batch.input_ids.shape[1])
                            output_tokens = int(tokens.shape[1] - count)
                            raw = processor.batch_decode(tokens[:, count:], skip_special_tokens=False)[0]
                        finally:
                            del tokens
                    finally:
                        del batch
                if raw.count("<doclang") != 1 or raw.count("</doclang>") != 1 or "<page_break" in raw:
                    raise ValueError(f"Incomplete OCR on page {number}")
                doc = DocLangDocDeserializer().deserialize_str(raw[raw.index("<doclang"):raw.index("</doclang>") + 10])
                if set(doc.pages) != {1}:
                    raise ValueError(f"Unexpected OCR page count on page {number}")
                output = DocLangPage(blocks=blocks_of(doc, 1, ocr=True),
                    markdown=doc.export_to_markdown(traverse_pictures=True, allowed_meta_names=set(),
                                                     include_picture_classification=False),
                    text=PlainTextDocSerializer(doc=doc, params=plain).serialize().text,
                    page_size=doc.pages[1].size.as_tuple(), image_size=plan[2])
                ordinal = len(records) + 1
                record = PageRecord(page=ordinal, region=None, image=None, seconds=None, input_tokens=count,
                    output_tokens=output_tokens, stop="stop", capped=False, stats={}, source_page=None,
                    payload={"prediction": None, **output.evidence(plan[2])}, markdown=output.markdown,
                    text=output.text, incomplete=None if output.text.strip() else f"No OCR text on page {number}")
                if kind == "page":
                    scans[number] = plan, record
                else:
                    records.append(record)
                    plans.append(plan)
                    anchors.append(at)
                    if table:
                        tables.add(ordinal)
    finally:
        del model, processor
    if plans:
        with _no_artifacts_path():
            native = hybrid.supplement(native, Transcription({}, records), plans, anchors, frozenset(tables))
    for ordinal, (number, (plan, record)) in enumerate(scans.items(), len(plans) + 1):
        native.pages[number - 1] = replace(record, page=number, source_page=number,
            payload={"blocks": []}, ocr=(OcrRecord(ordinal, plan, record, 0),))
    return native


def _recognize_surya(device, pdf, native, regions, path, dpi=SURYA_DPI):
    from transformers import AutoModelForImageTextToText, AutoProcessor

    dtype = accelerator_device.select_dtype(device, torch)
    processor = AutoProcessor.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    model = AutoModelForImageTextToText.from_pretrained(
        path, local_files_only=True, trust_remote_code=False, dtype=dtype, use_safetensors=True).to(device).eval()
    converter = html_export.converter()

    def _generate(image, prompt_text, max_new_tokens):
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
            tokens = model.generate(**batch, do_sample=False, max_new_tokens=max_new_tokens)
            out_tokens = int(tokens.shape[1] - count)
            raw = processor.batch_decode(tokens[:, count:], skip_special_tokens=True)[0]
            return raw, count, out_tokens, out_tokens >= max_new_tokens
        finally:
            del tokens, batch
            if scaled is not image:
                scaled.close()

    scans, records, plans, anchors, tables = {}, [], [], [], set()
    with PdfPages(pdf) as pages, torch.inference_mode():
        for region, kind, table in regions:
            number = region.page
            native_blocks = native.pages[number - 1].payload["blocks"]
            at = anchor([b["bbox"] for b in native_blocks], region.bbox,
                        {i for i, b in enumerate(native_blocks) if b["label"] in hybrid.FURNITURE})
            plan, = artwork_crops(pages, [(number, region.bbox, at, kind)], dpi)
            with render_region(pages.page(number), plan[1], dpi) as crop:
                rgb = crop.convert("RGB")
                try:
                    w, h = plan[2]
                    is_blank = _is_blank_region(rgb)
                    raw, input_tokens, output_tokens, capped = _generate(
                        rgb, HIGH_ACCURACY_BBOX_PROMPT, SURYA_MAX_NEW_TOKENS)
                    repeated = _has_repeat_loop(raw)
                    blocks = None
                    if not repeated and not capped:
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
                        failed_text = bool(html_to_text(raw).strip()) and (capped or repeated)
                        layout_raw, l_in, l_out, l_capped = _generate(rgb, LAYOUT_PROMPT, SURYA_LAYOUT_MAX_TOKENS)
                        total_in, total_out, any_capped = l_in, l_out, l_capped
                        blocks = []
                        layout_failed = False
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
                                    b_raw, b_in, b_out, b_capped = _generate(block_crop, BLOCK_PROMPT, budget)
                                finally:
                                    block_crop.close()
                                total_in += b_in
                                total_out += b_out
                                any_capped = any_capped or b_capped
                                b_err = b_capped or _has_repeat_loop(b_raw)
                                blocks.append({
                                    "bbox": bbox, "polygon": polygon, "label": label, "raw_label": raw_label,
                                    "reading_order": idx, "html": "" if b_err else _strip_fences(b_raw).strip(),
                                    "skipped": False, "error": b_err, "confidence": 0.0 if b_err else 1.0,
                                })
                        if layout_failed or (not blocks and not is_blank):
                            reasons.append(f"OCR layout fallback failed on page {number}")
                        if any_capped:
                            reasons.append(f"OCR output capped on page {number}")
                        errors = sum(1 for b in blocks if b.get("error"))
                        if errors:
                            reasons.append(f"{errors} OCR block{'s' if errors > 1 else ''} failed on page {number}")
                        if failed_text and not any(not b["skipped"] and html_to_text(b["html"]).strip() for b in blocks):
                            reasons.append(f"Empty OCR after unreliable generation on page {number}")

                    html = "\n".join(b["html"] for b in blocks if not b["skipped"])
                    with _no_artifacts_path():
                        markdown, unreadable = html_export.markdown(converter, html, f"{pdf.stem}-{number}")
                    if unreadable:
                        reasons.append(f"Docling HTML export failed on page {number}: {unreadable}")
                    text = html_to_text(html)
                    ordinal = len(records) + 1
                    errors = sum(1 for b in blocks if b.get("error"))
                    skipped_count = sum(1 for b in blocks if b.get("skipped"))
                    record = PageRecord(
                        page=ordinal, region=None, image=None, seconds=None,
                        input_tokens=total_in, output_tokens=total_out, stop=None, capped=any_capped,
                        payload={"blocks": blocks, "image_bbox": [0.0, 0.0, float(w), float(h)]},
                        stats={"blocks": len(blocks), "errors": errors, "skipped": skipped_count,
                               "input_tokens": total_in, "output_tokens": total_out, "capped": any_capped},
                        markdown=markdown, text=text, incomplete="; ".join(reasons) or None, source_page=None,
                    )
                    if kind == "page":
                        scans[number] = plan, record
                    else:
                        records.append(record)
                        plans.append(plan)
                        anchors.append(at)
                        if table:
                            tables.add(ordinal)
                finally:
                    rgb.close()
    if plans:
        with _no_artifacts_path():
            native = hybrid.supplement(native, Transcription({}, records), plans, anchors, frozenset(tables))
    for ordinal, (number, (plan, record)) in enumerate(scans.items(), len(plans) + 1):
        native.pages[number - 1] = replace(record, page=number, source_page=number,
            payload={"blocks": []}, ocr=(OcrRecord(ordinal, plan, record, 0),))
    return native


def convert(pdf: Path, run: Path, ocr: bool = False, *, local=None, ocr_model: str | None = None) -> dict:
    resolved_ocr = _resolve_ocr_model(ocr_model)
    folder, layout_revision = _select(local, "layout")
    ocr_dpi = SURYA_DPI if ocr and resolved_ocr == SURYA_OCR else DPI
    with PdfPages(pdf) as pages:
        if not 1 <= pages.count <= 2000:
            raise ValueError("Invalid page count")
        for number in range(1, pages.count + 1):
            check_render_size(*pages.page(number).render_size(ocr_dpi), number, ocr_dpi)
    path, ocr_revision = _select(local, "ocr", resolved_ocr) if ocr else (None, None)
    execution = Execution(pdf=pdf, transcriber="native", model=None, repo=None, url=None, cut="none",
        layout_model=DEFAULT_LAYOUT_MODEL, crop_dpi=None, max_image_size=None, max_output_tokens=None,
        stream=False, pages=None, debug_dir=None, result_dir=run / "result", page_source="pdf", ingest_dir=None)
    source = Source.of(execution)
    layout_version = layout_revision or _version(folder, weights._LAYOUT_FILES)
    # PageBoundPipeline consults the global setting. Scope it to layout only, including a CPU retry.
    previous = settings.artifacts_path
    try:
        settings.artifacts_path = folder.parent
        (native, regions, tables), device, reason = _phase(_layout, pdf, source)
    finally:
        settings.artifacts_path = previous
    summary = {"layout": _info(DEFAULT_LAYOUT_MODEL, layout_version, device, reason), "ocr": None}
    if device != "cpu":
        _release_accelerator(device)
    revision = None
    if regions and path:
        # Recognition replaces entries in the page list. A failed attempt must not change its retry input.
        def recognize(device):
            target = replace(native, pages=native.pages.copy())
            if resolved_ocr == SURYA_OCR:
                return _recognize_surya(device, pdf, target, regions, path, ocr_dpi)
            return _recognize(device, pdf, target, regions, path)

        ocr_repo = SURYA_REPO if resolved_ocr == SURYA_OCR else REPO
        ocr_files = SURYA_FILES if resolved_ocr == SURYA_OCR else OCR_FILES
        revision = ocr_revision or _version(path, ocr_files)
        native, device, reason = _phase(recognize, min_cuda_free_bytes=_OCR_MIN_FREE_VRAM[resolved_ocr])
        summary["ocr"] = _info(ocr_repo, revision, device, reason)
        execution = replace(execution, transcriber="hybrid", model=resolved_ocr, repo=ocr_repo, crop_dpi=ocr_dpi,
                            ocr_regions=tuple(region for region, _, _ in regions))
    elif regions:
        missing = {r.page for r, _, _ in regions}
        native = replace(native, pages=[replace(page, incomplete=f"Page {page.page} needs OCR")
                         if page.page in missing else page for page in native.pages])

    manifest = write_result(native, execution, inventory(list(source.sizes), None, None), source,
                            ingest_digest=None, directory=run / "result")
    manifest.recipe.update(desktop=1, table_structure=tables, layout_revision=layout_version,
                           ocr_revision=revision)
    manifest.recipe["versions"].update(transformers=version("transformers"), torch=version("torch"))
    manifest.fingerprint = fingerprint(manifest.recipe)
    manifest.effective.update(summary)
    with publish(run / "result" / "result.json") as part:
        part.write_text(manifest.model_dump_json(indent=2), encoding="utf-8")
    return {**summary, "incompletePages": [n for n, entry in manifest.pages.items() if not entry.complete]}


def main():
    from kei_exp.pagefile import load_result
    try:
        request = json.loads(sys.stdin.readline())
        local = request.get("local")
        ocr_model = request.get("ocrModel")
        if "pdf" in request:
            pdf, run = Path(request["pdf"]), Path(request["run"])
            info = convert(pdf, run, request["ocr"], local=local, ocr_model=ocr_model)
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
