"""FREE Desktop PDF sidecar. The archive owns one new run directory per immutable revision."""
import gc
import json
import os
import sys
from dataclasses import replace
from importlib.metadata import version
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  HF_HUB_DISABLE_PROGRESS_BARS="1")

import torch
from docling.datamodel.accelerator_options import AcceleratorOptions
from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import LayoutObjectDetectionOptions, PdfPipelineOptions
from docling.datamodel.settings import settings
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling.utils.accelerator_utils import decide_device
from docling_core.transforms.deserializer.doclang import DocLangDocDeserializer
from docling_core.transforms.serializer.plain_text import PlainTextDocSerializer, PlainTextParams
from huggingface_hub.constants import HF_HUB_CACHE
from kei_exp import weights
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


def _phase(operation, *args):
    device = decide_device("auto")
    try:
        return operation(device, *args), device
    except Exception as error:
        message = str(error).lower()
        if device == "cpu" or not (isinstance(error, torch.OutOfMemoryError) or any(
                reason in message for reason in ("out of memory", "not implemented for", "no kernel image",
                                                  "unsupported device", "not supported on mps"))):
            raise
    # Release the failed pipeline and its traceback before allocating a CPU copy.
    gc.collect()
    backend = getattr(torch, device.split(":")[0], None)
    if hasattr(backend, "empty_cache"):
        backend.empty_cache()
    return operation("cpu", *args), "cpu"


def _layout_weights():
    root = Path(settings.artifacts_path or settings.cache_dir / "models" / version("docling"))
    layout = LayoutObjectDetectionOptions.from_preset(DEFAULT_LAYOUT_MODEL)
    if not all((root / layout.model_spec.repo_id.replace("/", "--") / name).is_file()
               for name in weights._LAYOUT_FILES):
        raise FileNotFoundError("layout_missing")
    table_path = root / weights.TableStructureModel._model_repo_folder
    tables = all((table_path / name).is_file() for name in weights._TABLE_FILES)
    return layout, tables


def _layout(device, pdf, source):
    layout, tables = _layout_weights()
    options = PdfPipelineOptions(do_ocr=False, force_backend_text=True, do_table_structure=tables,
        accelerator_options=AcceleratorOptions(device=device),
        layout_options=layout)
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
    paths = [snapshots / revision.read_text().strip()] if revision.is_file() else list(snapshots.glob("*"))
    if settings.artifacts_path and (Path(settings.artifacts_path) / folder).is_dir():
        paths = [Path(settings.artifacts_path) / folder]
    files = ("config.json", "model.safetensors", "processor_config.json", "tokenizer.json", "chat_template.jinja")
    if len(paths) != 1 or not all((paths[0] / name).is_file() for name in files):
        raise FileNotFoundError("ocr_missing")
    return paths[0]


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


def convert(pdf: Path, run: Path, ocr: bool = False) -> dict:
    with PdfPages(pdf) as pages:
        if not 1 <= pages.count <= 2000:
            raise ValueError("Invalid page count")
        for number in range(1, pages.count + 1):
            check_render_size(*pages.page(number).render_size(DPI), number, DPI)
    path = _weights() if ocr else None
    execution = Execution(pdf=pdf, transcriber="native", model=None, repo=None, url=None, cut="none",
        layout_model=DEFAULT_LAYOUT_MODEL, crop_dpi=None, max_image_size=None, max_output_tokens=None,
        stream=False, pages=None, debug_dir=None, result_dir=run / "result", page_source="pdf", ingest_dir=None)
    source = Source.of(execution)
    (native, regions, tables), layout_device = _phase(_layout, pdf, source)
    summary = {"layout": {"model": DEFAULT_LAYOUT_MODEL, "device": layout_device}, "ocr": None}
    if regions and path:
        native, device = _phase(_recognize, pdf, native, regions, path)
        summary["ocr"] = {"model": REPO, "device": device}
        execution = replace(execution, transcriber="hybrid", model=OCR, repo=REPO, crop_dpi=DPI,
                            ocr_regions=tuple(region for region, _, _ in regions))
    elif regions:
        missing = {r.page for r, _, _ in regions}
        native = replace(native, pages=[replace(page, incomplete=f"Page {page.page} needs OCR")
                         if page.page in missing else page for page in native.pages])

    manifest = write_result(native, execution, inventory(list(source.sizes), None, None), source,
                            ingest_digest=None, directory=run / "result")
    manifest.recipe.update(desktop=1, table_structure=tables, ocr_revision=path.name if summary["ocr"] else None)
    manifest.recipe["versions"].update(transformers=version("transformers"), torch=version("torch"))
    manifest.fingerprint = fingerprint(manifest.recipe)
    manifest.effective.update(summary)
    with publish(run / "result" / "result.json") as part:
        part.write_text(manifest.model_dump_json(indent=2), encoding="utf-8")
    return {**summary, "incompletePages": [n for n, entry in manifest.pages.items() if not entry.complete]}


if __name__ == "__main__":
    from kei_exp.pagefile import load_result
    from kei_exp.canonical import sha256_file
    try:
        request = json.loads(sys.stdin.readline())
        _layout_weights()
        if request["ocr"]:
            _weights()
        if "pdf" in request:
            pdf, run = Path(request["pdf"]), Path(request["run"])
            info = convert(pdf, run, request["ocr"])
            checked = load_result(run / "result", source_sha256=sha256_file(pdf))
            print(json.dumps({**info, "generation": checked.manifest.generation, "digest": checked.manifest.digest}))
        else:
            print(json.dumps({"ready": True}))
    except Exception as error:
        reason = str(error) if str(error) in ("layout_missing", "ocr_missing") else "conversion_failed"
        print(json.dumps({"error": reason}))
        sys.exit(1)
