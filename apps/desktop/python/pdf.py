"""FREE Desktop PDF sidecar. The archive owns one new run directory per immutable revision."""
import gc
import json
import os
import re
import stat
import sys
from contextlib import suppress
from dataclasses import replace
from importlib.metadata import version
from pathlib import Path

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
from kei_exp.transcription import hybrid
from kei_exp.transcription.native import BLOCK_LAYERS, PageBoundPipeline, blocks_of, native_regions
from kei_exp.transcription.native_pdf import visible_text_source
from kei_exp.transcription.specs import VLM_SPECS
from kei_exp.transcription.types import Execution, OcrRecord, OcrRegion, PageRecord, Transcription, html_to_text
from kei_exp.transcription.vlm import DocLangPage

OCR = "granite_docling_v2_2b"
REPO = MODELS[OCR].repo
DPI = 144
OCR_FILES = ("config.json", "model.safetensors", "processor_config.json", "tokenizer.json", "chat_template.jinja")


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


def _phase(operation, *args):
    device = None
    try:
        device = decide_device("auto")
        reason = "unsupported_device" if os.environ.get("FREE_CUDA_FAILED") else "cpu_only"
        return operation(device, *args), device, reason if device == "cpu" else None
    except Exception as error:
        if device == "cpu":
            raise
        reason = _failure(error)
        if not reason:
            raise
    # Release the failed pipeline and its traceback before allocating a CPU copy.
    gc.collect()
    if device:
        # A driver failure can make even cache cleanup unavailable.
        with suppress(AttributeError, RuntimeError, AssertionError, OSError):
            getattr(torch, device.split(":")[0]).empty_cache()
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


def _layout(device, pdf, source):
    layout, tables = _layout_weights()
    options = PdfPipelineOptions(do_ocr=False, force_backend_text=True, do_table_structure=tables,
        accelerator_options=AcceleratorOptions(device=device),
        layout_options=layout, artifacts_path=_layout_dir(layout).parent)
    try:
        converter = DocumentConverter(format_options={InputFormat.PDF:
            PdfFormatOption(pipeline_cls=PageBoundPipeline, pipeline_options=options)})
        result = converter.convert(visible_text_source(pdf), raises_on_error=False)
    except (OSError, FileNotFoundError) as error:
        raise RuntimeError(f"Local Docling weights required: {DEFAULT_LAYOUT_MODEL}") from error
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
    native, repairs, _, kinds = unreadable_blocks(Transcription({}, pages), True, artwork)
    regions = [(r, "figure", False) for r in artwork]
    regions.extend((r, kind, kind == "figure") for r, kind in zip(repairs, kinds, strict=True))
    regions.extend((OcrRegion(n, (0.0, 0.0, *source.sizes[n])), "page", False) for n in sorted(scans))
    return native, regions, tables


def _weights():
    # A revision fetched directly can be present without a local 'main' ref.
    folder = REPO.replace("/", "--")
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
    if len(paths) != 1 or not all((paths[0] / name).is_file() for name in OCR_FILES):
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


def _select(local, kind):
    if local:
        root = Path(local["root"])
        package = local["models"][kind]
        revision = package["revision"]
        name = (REPO.replace("/", "--") if kind == "ocr"
                else _layout_dir(LayoutObjectDetectionOptions.from_preset(DEFAULT_LAYOUT_MODEL)).name)
        folder = root / revision / name
        if (root.is_absolute() and re.fullmatch("[0-9a-f]{40}", revision)
                and name == package["repo"].replace("/", "--") and _verified(folder, package["files"])):
            return folder, revision
    folder = _weights() if kind == "ocr" else _layout_dir(_layout_weights()[0])
    # A legacy setting pointing back into a failed managed snapshot must not bypass verification.
    if local and folder.resolve().is_relative_to(root.resolve()):
        raise FileNotFoundError(kind + "_missing")
    return folder, None


def _recognize(device, pdf, native, regions, path):
    from transformers import AutoModelForImageTextToText, AutoProcessor

    dtype = torch.bfloat16
    if device.startswith("cuda") and not torch.cuda.is_bf16_supported():
        dtype = torch.float16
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
    with PdfPages(pdf) as pages, torch.inference_mode():
        for region, kind, table in regions:
            number = region.page
            blocks = native.pages[number - 1].payload["blocks"]
            at = anchor([b["bbox"] for b in blocks], region.bbox,
                        {i for i, b in enumerate(blocks) if b["label"] in hybrid.FURNITURE})
            plan, = artwork_crops(pages, [(number, region.bbox, at, kind)], DPI)
            with render_region(pages.page(number), plan[1], DPI) as crop:
                batch = processor(text=[prompt], images=[crop.convert("RGB")], return_tensors="pt").to(device, dtype)
                tokens = model.generate(**batch, do_sample=False, max_new_tokens=spec.max_new_tokens,
                                        stop_strings=["</doclang>"], tokenizer=processor.tokenizer)
                count = batch.input_ids.shape[1]
                raw = processor.batch_decode(tokens[:, count:], skip_special_tokens=False)[0]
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
                output_tokens=tokens.shape[1] - count, stop="stop", capped=False, stats={}, source_page=None,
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
    if plans:
        native = hybrid.supplement(native, Transcription({}, records), plans, anchors, frozenset(tables))
    for ordinal, (number, (plan, record)) in enumerate(scans.items(), len(plans) + 1):
        native.pages[number - 1] = replace(record, page=number, source_page=number,
            payload={"blocks": []}, ocr=(OcrRecord(ordinal, plan, record, 0),))
    return native


def convert(pdf: Path, run: Path, ocr: bool = False, *, local=None) -> dict:
    folder, layout_revision = _select(local, "layout")
    with PdfPages(pdf) as pages:
        if not 1 <= pages.count <= 2000:
            raise ValueError("Invalid page count")
        for number in range(1, pages.count + 1):
            check_render_size(*pages.page(number).render_size(DPI), number, DPI)
    path, ocr_revision = _select(local, "ocr") if ocr else (None, None)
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
    revision = None
    if regions and path:
        # Recognition replaces entries in the page list. A failed attempt must not change its retry input.
        def recognize(device):
            return _recognize(device, pdf, replace(native, pages=native.pages.copy()), regions, path)

        revision = ocr_revision or _version(path, OCR_FILES)
        native, device, reason = _phase(recognize)
        summary["ocr"] = _info(REPO, revision, device, reason)
        execution = replace(execution, transcriber="hybrid", model=OCR, repo=REPO, crop_dpi=DPI,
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
        if "pdf" in request:
            pdf, run = Path(request["pdf"]), Path(request["run"])
            info = convert(pdf, run, request["ocr"], local=local)
            checked = load_result(run / "result", source_sha256=sha256_file(pdf))
            print(json.dumps({**info, "generation": checked.manifest.generation, "digest": checked.manifest.digest}))
        else:
            _select(local, "layout")
            if request["ocr"]:
                _select(local, "ocr")
            print(json.dumps({"ready": True}))
    except Exception as error:
        reason = str(error) if str(error) in ("layout_missing", "ocr_missing") else "conversion_failed"
        print(json.dumps({"error": reason}))
        sys.exit(1)


if __name__ == "__main__":
    main()
