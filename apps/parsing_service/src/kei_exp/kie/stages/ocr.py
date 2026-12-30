"""OCR execution shared by KIE, the Markdown CLI and the API.

The runner supplies accepted book pages when needed. This stage owns cutting, transcription, progress identity,
result publication and acceptance; adapters only return their records.
"""
import concurrent.futures
import math
import os
import re
import threading
import time
from collections.abc import Callable, Iterable, Sequence
from contextlib import nullcontext
from dataclasses import dataclass, replace
from datetime import UTC, datetime

from PIL import Image, ImageOps

from kei_exp.cut import (
    TEXT_MARGIN,
    CutError,
    artwork_crops,
    context_box,
    crop_is_inkless,
    cut_pages,
    find_regions,
    horizontal_split_y,
    plan_region,
    render_region,
    whole_pages,
)
from kei_exp.geometry import CropTransform
from kei_exp.kie.ingest_model import IngestConfig
from kei_exp.models import MODELS
from kei_exp.pagefile import LoadedResult
from kei_exp.pages import MAX_RENDER_PIXELS, BookPages, PageSource, PdfPages, check_render_size
from kei_exp.progress import Emit, Event, print_event
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, Crop, CropPlan, Region, anchor, region_info
from kei_exp.report import Debug
from kei_exp.result import Input, Inventory, Source, assemble_pages, fingerprint, page_markdown, recipe, write_result
from kei_exp.transcription import html as html_export, hybrid
from kei_exp.transcription.native import (
    NativeText,
    classify_pages,
    is_nonblank_page,
    native_regions,
    undecodable,
    undecodable_glyphs,
)
from kei_exp.transcription.surya import ADVICE, SuryaOcr, artwork_blocks
from kei_exp.transcription.types import (
    ArtworkNeedsContext,
    ConversionError,
    Execution,
    IncompleteConversionError,
    OcrFallback,
    OcrRegion,
    PageRecord,
    RunParams,
    Transcriber,
    Transcription,
    html_to_text,
)
from kei_exp.transcription.vlm import DoclingVlm, whole_page_renders

_DEFAULT_NATIVE_REGIONS = native_regions
_TABLE_OCR_REQUIRED = "table has no readable cells; OCR is required"

TRANSCRIBERS: dict[str, Transcriber] = {transcriber.kind: transcriber for transcriber in (DoclingVlm(), SuryaOcr(), NativeText())}
_unregistered = {key: record.kind for key, record in MODELS.items() if record.kind not in TRANSCRIBERS}
if _unregistered:
    raise RuntimeError(f"model records name transcribers that do not exist: {_unregistered}")


def check_knobs(params: RunParams) -> None:
    """Refuse the knobs the requested model's transcriber does not honour, naming them. ValueError when it does.

    Reading no PDF is the point: this is the one part of `resolve` that judges the request alone, so `convert`'s
    `prepare_run` step (`kei_exp.workflows.convert`) makes it before any model work, without paying for the
    native-text decision, which only the conversion makes. A native execution honours no knob at all, so
    `resolve` asks this after that choice.
    """
    record = MODELS[params.model]
    given = {"stream": params.stream, "max_output_tokens": params.max_output_tokens is not None,
             "max_image_size": params.max_image_size is not None}
    refused = [name for name, is_set in given.items() if is_set and name not in TRANSCRIBERS[record.kind].knobs]
    if refused:
        raise ValueError(f"the {record.kind} transcriber does not accept {', '.join(refused)}")


def check_ingest(page_source: str, ingest: dict | None) -> None:
    """An ingest setting (split, gutter overrides) applies only to book pages, and must be a valid IngestConfig.
    Checked by `convert`'s `prepare_run` step and again when the run resolves, so a refused setting never reaches
    a model."""
    if ingest is None:
        return
    if page_source != "ingest":
        raise ValueError("an ingest setting (split, gutter overrides) needs page_source ingest")
    try:
        IngestConfig.model_validate(ingest)
    except ValueError as error:
        raise ValueError(f"the ingest setting is invalid: {error}") from error


def resolve(params: RunParams) -> Execution:
    """The execution choice for params, made once per run.

    Embedded text on every selected nonblank page runs natively; substantial textless artwork, and native blocks
    whose font glyphs are undecodable, supplement it with OCR of their crops by the record's transcriber, whose
    knobs apply (`supplement`). A fully native run needs
    no model or server. Otherwise scanned/mixed documents use the record's transcriber and the request's
    settings. ValueError: knobs set that the transcriber does not honour. ConversionError: the page range lies
    outside the PDF.
    """
    if params.page_source not in ("pdf", "ingest"):
        raise ValueError(f"page_source must be pdf or ingest, not {params.page_source!r}")
    check_ingest(params.page_source, params.ingest)
    # Large book rasters retain their scan route so the split and gutter settings still apply.
    ocr_pages: tuple[int, ...] = ()
    native_pages: tuple[int, ...] = ()
    if native_regions is _DEFAULT_NATIVE_REGIONS and params.page_source == "pdf":
        classified = classify_pages(params.pdf, params.pages, allow_large_raster_artwork=True)
        if not classified.native_pages:
            regions = None
        elif classified.ocr_pages:
            regions = classified.ocr_regions
            ocr_pages = classified.ocr_pages
            native_pages = classified.native_pages
        else:
            regions = classified.ocr_regions
    else:
        regions = native_regions(params.pdf, params.pages, allow_large_raster_artwork=params.page_source == "pdf")
    glyphs = regions is not None and (
        undecodable_glyphs(params.pdf, params.pages, only_pages=native_pages)
        if native_pages else undecodable_glyphs(params.pdf, params.pages)
    )
    if regions == () and not glyphs and not ocr_pages:
        return Execution(pdf=params.pdf, source_name=params.source_name, transcriber=NativeText.kind,
                         model=None, repo=None, url=None, cut="none",
                         layout_model=None, crop_dpi=None, max_image_size=None, max_output_tokens=None,
                         stream=False, pages=params.pages, debug_dir=params.debug_dir, result_dir=params.result_dir,
                         page_source="pdf", ingest_dir=None)
    check_knobs(params)
    record = MODELS[params.model]
    if regions is not None:
        return Execution(pdf=params.pdf, source_name=params.source_name, transcriber=hybrid.KIND,
                         model=params.model, repo=record.repo, url=params.url, cut="none", layout_model=None,
                         crop_dpi=params.crop_dpi, max_image_size=params.max_image_size,
                         max_output_tokens=params.max_output_tokens, stream=params.stream, pages=params.pages,
                         debug_dir=params.debug_dir, result_dir=params.result_dir, page_source="pdf", ingest_dir=None,
                         ocr_regions=regions, ocr_text=glyphs, ocr_pages=ocr_pages)
    return Execution(pdf=params.pdf, source_name=params.source_name, transcriber=record.kind,
                     model=params.model, repo=record.repo, url=params.url,
                     cut=params.cut, layout_model=params.layout_model if params.cut == "auto" else None,
                     crop_dpi=params.crop_dpi, max_image_size=params.max_image_size,
                     max_output_tokens=params.max_output_tokens, stream=params.stream, pages=params.pages,
                     debug_dir=params.debug_dir, result_dir=params.result_dir, page_source=params.page_source,
                     ingest_dir=params.ingest_dir, ingest=params.ingest)


PAGE_EVENTS = frozenset({"page_start", "token", "page_end", "page_stats"})

# A run's inputs are transcribed batch by batch (`transcribe`): a batch's crops are rendered, transcribed and released
# before the next batch renders anything, so the rasters a run holds do not grow with its length. A batch is at most
# BATCH_INPUTS inputs, which leaves Surya's default 8 requests in flight, and BATCH_BYTES of estimated working memory;
# one input over BATCH_BYTES alone is a batch of its own, bounded by the render budget (`pages.MAX_RENDER_PIXELS`).
BATCH_INPUTS = 32
BATCH_BYTES = 512 * 2**20
# Working bytes per pixel of one input while its batch runs, estimated from the buffers involved, not a measured RSS.
CROP_BYTES = 6        # the L crop (1), its PNG while a backend encodes it (at most 1), a VLM's debug RGBA copy (4)
SURYA_PAGE_BYTES = 8  # the RGB page (4); Surya's resized copy of it while its request runs, and the crops of its
                      # blank-block check (at most 4). The loader holds one 4-byte PDFium bitmap at a time besides
VLM_PAGE_BYTES = 12   # each page render of Docling's: its RGBA bytes (4) and their PIL copy (4); the image the VLM
                      # reads converted to RGB, and the debug report's RGBA copy of it (4)
ARTWORK_CONTEXT = 24  # pt of real page a recovery reads around artwork that looped on an empty figure
MIN_BAND_SPLIT_HEIGHT_PT = 80.0
MIN_BAND_SLICE_PT = 40.0
MAX_BAND_SPLIT_DEPTH = 3
WHOLE_PAGE_AREA_SKIP_RATIO = 0.9
_EMPTY_RETRY_REASONS = (
    "empty recognition remains unresolved after an unreliable text-bearing generation",
    "came back empty after Surya rejected its full-page output",
)


def _sub_emit(ordinal: int, base_sink: Emit) -> Emit:
    """Route internal retry/split events back to `ordinal` while preserving cancel/log signals."""
    def _emit(event: Event) -> None:
        if event["type"] == "phase":
            return
        if event["type"] in PAGE_EVENTS:
            event = {**event, "page": ordinal}
        base_sink(event)
    return _emit


def _remap_emit(ordinals: Sequence[int], base_sink: Emit) -> Emit:
    """Route 1-based sub-batch events back to their true run ordinals."""
    def _emit(event: Event) -> None:
        if event["type"] in PAGE_EVENTS:
            event = {**event, "page": ordinals[event["page"] - 1]}
        base_sink(event)
    return _emit


def _empty_figure_record(ordinal: int, crop: Crop) -> PageRecord:
    _, _, image = crop
    w, h = image.size
    return PageRecord(
        page=ordinal,
        region=region_info(crop),
        image=image,
        seconds=None,
        input_tokens=0,
        output_tokens=0,
        stop=None,
        capped=False,
        payload={"blocks": [], "image_bbox": [0.0, 0.0, float(w), float(h)]},
        stats={"blocks": 0, "errors": 0, "skipped": 0, "input_tokens": 0, "output_tokens": 0, "capped": False},
        markdown="",
        text="",
        incomplete=None,
        source_page=None,
    )


def _is_empty_retry_candidate(record: PageRecord) -> bool:
    return record.incomplete is not None and any(reason in record.incomplete for reason in _EMPTY_RETRY_REASONS)


def _sum_tokens(values: Iterable[int | None]) -> int | None:
    vals = list(values)
    return sum(vals) if all(v is not None for v in vals) else None


def _offset_block(block: dict, dx: float, dy: float) -> dict:
    bbox = block["bbox"]
    updated = {**block, "bbox": [float(bbox[0]) + dx, float(bbox[1]) + dy, float(bbox[2]) + dx, float(bbox[3]) + dy]}
    polygon = block.get("polygon")
    if polygon:
        updated["polygon"] = [[float(px) + dx, float(py) + dy] for px, py in polygon]
    return updated


def _remap_block_to_parent(block: dict, sub_transform: CropTransform, parent_transform: CropTransform) -> dict:
    l, t, r, b = (float(v) for v in block["bbox"])
    ul, ut, ur, ub = sub_transform.to_unit_points((l, t, r, b))
    updated = {
        **block,
        "bbox": [
            (ul - parent_transform.origin_x) / parent_transform.pt_per_px_x,
            (ut - parent_transform.origin_y) / parent_transform.pt_per_px_y,
            (ur - parent_transform.origin_x) / parent_transform.pt_per_px_x,
            (ub - parent_transform.origin_y) / parent_transform.pt_per_px_y,
        ],
    }
    polygon = block.get("polygon")
    if polygon:
        remapped_poly = []
        for sx, sy in polygon:
            ux, uy, _, _ = sub_transform.to_unit_points((float(sx), float(sy), float(sx), float(sy)))
            remapped_poly.append([
                (ux - parent_transform.origin_x) / parent_transform.pt_per_px_x,
                (uy - parent_transform.origin_y) / parent_transform.pt_per_px_y,
            ])
        updated["polygon"] = remapped_poly
    return updated


def _crop_height_pt(region: Region, image: Image.Image) -> float:
    if region.transform is not None:
        return image.height * region.transform.pt_per_px_y
    return float(region.bbox[3] - region.bbox[1])


def _pad_crop_white(page_no: int, region: Region, image: Image.Image, dpi: int) -> tuple[CropPlan, Image.Image, int, int]:
    transform = region.transform
    assert transform is not None
    pad_x = round(TEXT_MARGIN / transform.pt_per_px_x)
    pad_y = round(TEXT_MARGIN / transform.pt_per_px_y)
    new_width, new_height = image.width + 2 * pad_x, image.height + 2 * pad_y
    check_render_size(new_width, new_height, page_no, dpi)
    padded = ImageOps.expand(image, border=(pad_x, pad_y, pad_x, pad_y), fill="white")
    new_transform = transform._replace(
        origin_x=transform.origin_x - pad_x * transform.pt_per_px_x,
        origin_y=transform.origin_y - pad_y * transform.pt_per_px_y,
    )
    new_region = replace(region, transform=new_transform)
    return (page_no, new_region, padded.size), padded, pad_x, pad_y


def _band_split_and_transcribe(
    transcriber: Transcriber,
    execution: Execution,
    page_no: int,
    parent_region: Region,
    parent_image: Image.Image,
    parent_record: PageRecord,
    ordinal: int,
    sink: Emit,
) -> PageRecord:
    assert execution.crop_dpi is not None and parent_region.transform is not None
    dpi = execution.crop_dpi

    def _split_node(
        reg: Region,
        img: Image.Image,
        depth: int,
        top_px: int,
    ) -> tuple[list[dict], list[int | None], list[int | None], str | None]:
        assert reg.transform is not None
        split_y = horizontal_split_y(
            img, reg.transform.pt_per_px_y,
            min_height_pt=MIN_BAND_SPLIT_HEIGHT_PT, min_slice_pt=MIN_BAND_SLICE_PT,
        )
        if split_y is None:
            return [], [], [], "crop height below minimum band split size"
        w, h = img.size
        check_render_size(w, split_y, page_no, dpi)
        check_render_size(w, h - split_y, page_no, dpi)
        s0_img = img.crop((0, 0, w, split_y))
        s1_img = img.crop((0, split_y, w, h))
        extra_images: list[Image.Image] = []
        try:
            split_pt = min(reg.bbox[3], reg.bbox[1] + split_y * reg.transform.pt_per_px_y)
            s0_reg = replace(reg, bbox=(reg.bbox[0], reg.bbox[1], reg.bbox[2], split_pt), transform=reg.transform)
            s1_reg = replace(
                reg,
                bbox=(reg.bbox[0], split_pt, reg.bbox[2], reg.bbox[3]),
                transform=reg.transform._replace(origin_y=reg.transform.origin_y + split_y * reg.transform.pt_per_px_y),
            )
            sub_call = replace(execution, ocr_regions=(), batch=None)
            sub_outcome = transcriber.transcribe(
                sub_call,
                [(page_no, s0_reg, s0_img), (page_no, s1_reg, s1_img)],
                _sub_emit(ordinal, sink),
            )
            for rec in sub_outcome.pages:
                if rec.image is not None and rec.image is not s0_img and rec.image is not s1_img:
                    extra_images.append(rec.image)
            if len(sub_outcome.pages) != 2:
                return [], [], [], "band split returned unexpected record count"

            all_blocks: list[dict] = []
            in_toks: list[int | None] = []
            out_toks: list[int | None] = []
            slices = ((s0_reg, s0_img, sub_outcome.pages[0], top_px),
                      (s1_reg, s1_img, sub_outcome.pages[1], top_px + split_y))
            for s_reg, s_img, s_rec, s_top_px in slices:
                if s_rec.capped:
                    if depth + 1 < MAX_BAND_SPLIT_DEPTH and _crop_height_pt(s_reg, s_img) >= MIN_BAND_SPLIT_HEIGHT_PT:
                        sub_blocks, sub_in, sub_out, err = _split_node(s_reg, s_img, depth + 1, s_top_px)
                        if err is not None:
                            return [], [], [], err
                        all_blocks.extend(sub_blocks)
                        in_toks.extend(sub_in)
                        out_toks.extend(sub_out)
                        continue
                    if _crop_height_pt(s_reg, s_img) >= MIN_BAND_SPLIT_HEIGHT_PT or s_reg.kind == "text":
                        return [], [], [], s_rec.incomplete or "band slice remained capped at max split depth"
                if (
                    _is_empty_retry_candidate(s_rec)
                    or (s_rec.capped and _crop_height_pt(s_reg, s_img) < MIN_BAND_SPLIT_HEIGHT_PT)
                ) and s_reg.kind != "text":
                    (_, padded_reg, _), padded_img, pad_x, pad_y = _pad_crop_white(page_no, s_reg, s_img, dpi)
                    try:
                        pad_outcome = transcriber.transcribe(
                            replace(execution, ocr_regions=(), batch=None),
                            [(page_no, padded_reg, padded_img)],
                            _sub_emit(ordinal, sink),
                        )
                        for rec in pad_outcome.pages:
                            if rec.image is not None and rec.image is not padded_img:
                                extra_images.append(rec.image)
                    finally:
                        padded_img.close()
                    if len(pad_outcome.pages) != 1:
                        return [], [], [], "padded band retry returned unexpected record count"
                    pad_rec = pad_outcome.pages[0]
                    if pad_rec.incomplete is not None:
                        return [], [], [], pad_rec.incomplete
                    for blk in pad_rec.payload.get("blocks", []):
                        all_blocks.append(_offset_block(blk, -pad_x, s_top_px - pad_y))
                    in_toks.append(pad_rec.input_tokens)
                    out_toks.append(pad_rec.output_tokens)
                    continue
                if s_rec.incomplete is not None:
                    return [], [], [], s_rec.incomplete
                for blk in s_rec.payload.get("blocks", []):
                    all_blocks.append(_offset_block(blk, 0.0, float(s_top_px)))
                in_toks.append(s_rec.input_tokens)
                out_toks.append(s_rec.output_tokens)
            return all_blocks, in_toks, out_toks, None
        finally:
            s0_img.close()
            s1_img.close()
            for extra in extra_images:
                extra.close()

    blocks, in_toks, out_toks, err = _split_node(parent_region, parent_image, 0, 0)
    if err is not None:
        if "capped" in err and parent_record.incomplete:
            return parent_record
        if parent_record.incomplete and err not in parent_record.incomplete:
            return replace(parent_record, incomplete=f"{parent_record.incomplete}; {err}")
        return parent_record if parent_record.incomplete else replace(parent_record, incomplete=err)

    # The band requests have no artwork ordinal. Test ownership once every nested band and padded retry
    # has been mapped back into the expanded crop, before exporting any of its text.
    blocks, ownership_error = artwork_blocks(execution, ordinal, (page_no, parent_region, parent_image), blocks)
    html = "\n".join(b["html"] for b in blocks if not b.get("skipped"))
    markdown, unreadable = html_export.markdown(html_export.converter(), html, f"{execution.pdf.stem}-{ordinal}")
    if unreadable:
        reason = f"page {ordinal}: Docling could not read Surya's HTML: {unreadable}"
        base = parent_record.incomplete or ""
        return replace(parent_record, incomplete=f"{base}; {reason}".strip("; "))
    input_tokens = _sum_tokens(in_toks)
    output_tokens = _sum_tokens(out_toks)
    return PageRecord(
        page=ordinal,
        region=region_info((page_no, parent_region, parent_image.size)),
        image=parent_image,
        seconds=None,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        stop=None,
        capped=False,
        payload={"blocks": blocks, "image_bbox": [0.0, 0.0, float(parent_image.width), float(parent_image.height)]},
        stats={
            "blocks": len(blocks),
            "errors": sum(1 for b in blocks if b.get("error")),
            "skipped": sum(1 for b in blocks if b.get("skipped")),
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "capped": False,
        },
        markdown=markdown,
        text=html_to_text(html),
        incomplete=ownership_error,
        source_page=None,
    )


def _apply_crop_resilience(
    transcriber: Transcriber,
    execution: Execution,
    outcome: Transcription,
    crops: list[Crop],
    plans: list[CropPlan],
    inputs: Inventory | None,
    costs: list[int] | None,
    pages: PageSource,
    images: list[Image.Image],
    first: int,
    emit: Emit,
    sink: Emit,
    book: BookPages | None,
    recover: Callable[[int], CropPlan] | None,
    render_lock: threading.Lock,
    context_retried: set[int],
) -> Transcription:
    assert execution.crop_dpi is not None
    updated_pages: list[PageRecord] = []
    changed = False
    for idx, record in enumerate(outcome.pages):
        ordinal = first + idx
        page_no, region, image = crops[idx]
        if record.capped and _crop_height_pt(region, image) >= MIN_BAND_SPLIT_HEIGHT_PT:
            updated_pages.append(
                _band_split_and_transcribe(transcriber, execution, page_no, region, image, record, ordinal, sink)
            )
            changed = True
            continue
        small_capped = record.capped and _crop_height_pt(region, image) < MIN_BAND_SPLIT_HEIGHT_PT
        if (
            (small_capped or (not record.capped and _is_empty_retry_candidate(record)))
            and ordinal not in context_retried
            and region.kind in ("figure", "band", "column")
        ):
            is_hybrid_artwork = (
                region.kind == "figure"
                and ordinal <= len(execution.ocr_regions)
                and recover is not None
                and region.bbox == execution.ocr_regions[ordinal - 1].bbox
            )
            if is_hybrid_artwork:
                assert recover is not None
                with render_lock:
                    new_plan = recover(ordinal)
                    new_num, new_region, new_size = new_plan
                    if costs is not None:
                        assert crop_costs([new_plan])[0] <= costs[ordinal - 1], "recovery over its budget"
                    new_image = render_region(pages.page(new_num), new_region, execution.crop_dpi)
                    assert new_image.size == new_size
                image.close()
                plans[ordinal - 1] = new_plan
                if inputs is not None and ordinal - 1 < len(inputs.inputs):
                    inputs.inputs[ordinal - 1] = replace(inputs.inputs[ordinal - 1], crop=new_plan)
                crops[idx] = (new_num, new_region, new_image)
                images.append(new_image)
                announce(emit, new_plan, ordinal, book)
                context_retried.add(ordinal)
                try:
                    sub_outcome = transcriber.transcribe(
                        replace(execution, ocr_regions=(execution.ocr_regions[ordinal - 1],), batch=None),
                        [crops[idx]],
                        _sub_emit(ordinal, sink),
                    )
                except ArtworkNeedsContext:
                    updated_pages.append(replace(record, image=new_image))
                    changed = True
                    continue
            else:
                new_plan, padded_img, _, _ = _pad_crop_white(page_no, region, image, execution.crop_dpi)
                image.close()
                plans[ordinal - 1] = new_plan
                if inputs is not None and ordinal - 1 < len(inputs.inputs):
                    inputs.inputs[ordinal - 1] = replace(inputs.inputs[ordinal - 1], crop=new_plan)
                crops[idx] = (page_no, new_plan[1], padded_img)
                images.append(padded_img)
                announce(emit, new_plan, ordinal, book)
                context_retried.add(ordinal)
                sub_outcome = transcriber.transcribe(
                    replace(execution, ocr_regions=(), batch=None),
                    [crops[idx]],
                    _sub_emit(ordinal, sink),
                )
            retried = replace(sub_outcome.pages[0], page=ordinal)
            if retried.image is not None and retried.image is not crops[idx][2]:
                images.append(retried.image)
            if (
                not small_capped
                and retried.capped
                and _crop_height_pt(crops[idx][1], crops[idx][2]) >= MIN_BAND_SPLIT_HEIGHT_PT
            ):
                retried = _band_split_and_transcribe(
                    transcriber, execution, crops[idx][0], crops[idx][1], crops[idx][2], retried, ordinal, sink
                )
            updated_pages.append(retried)
            changed = True
            continue
        updated_pages.append(record)
    if not changed:
        return outcome
    has_incomplete = bool(outcome.unattributed or any(r.incomplete is not None for r in updated_pages))
    advice = (outcome.advice or ADVICE) if has_incomplete else None
    return replace(outcome, pages=updated_pages, advice=advice)


def _retry_empty_whole_pages(
    execution: Execution,
    recognized: Transcription,
    plans: list[CropPlan],
    pages: PageSource,
    sink: Emit,
    emit: Emit,
) -> Transcription:
    assert execution.crop_dpi is not None and execution.model is not None
    transcriber = TRANSCRIBERS[SuryaOcr.kind]
    render_lock = threading.Lock()
    updated_pages: list[PageRecord] = []
    changed = False
    for record in recognized.pages:
        plan = plans[record.page - 1]
        page_no, parent_region, parent_size = plan
        if not (
            parent_region.kind == "page"
            and parent_region.ink > 0
            and not hybrid._has_text(record)
            and (record.incomplete is None or _is_empty_retry_candidate(record))
        ):
            updated_pages.append(record)
            continue
        parent_area = max(0.0, parent_region.bbox[2] - parent_region.bbox[0]) * max(
            0.0, parent_region.bbox[3] - parent_region.bbox[1]
        )
        page = pages.page(page_no)
        try:
            sub_regions = find_regions(
                page,
                page_no,
                layout_model=DEFAULT_LAYOUT_MODEL,
                keep_margins=MODELS[execution.model].keep_margins,
            )
            if not sub_regions:
                updated_pages.append(record)
                continue
            if len(sub_regions) == 1 and sub_regions[0].kind == "page" and parent_area > 0:
                sx0, sy0, sx1, sy1 = sub_regions[0].bbox
                sub_area = max(0.0, sx1 - sx0) * max(0.0, sy1 - sy0)
                if sub_area >= WHOLE_PAGE_AREA_SKIP_RATIO * parent_area:
                    updated_pages.append(record)
                    continue
            sub_plans = [plan_region(page, page_no, sub_region, execution.crop_dpi) for sub_region in sub_regions]
        except (CutError, OSError) as error:
            sink({"type": "log", "text": f"Whole-page OCR cut retry skipped on page {page_no}: {error}"})
            updated_pages.append(record)
            continue

        assert parent_region.transform is not None
        sub_images: list[Image.Image] = []
        sub_crops: list[Crop] = []
        try:
            for sub_page_no, sub_region, sub_size in sub_plans:
                img = render_region(page, sub_region, execution.crop_dpi)
                assert img.size == sub_size
                sub_images.append(img)
                sub_crops.append((sub_page_no, sub_region, img))
            sub_call = replace(execution, ocr_regions=(), batch=None)
            sub_emit = _sub_emit(record.page, sink)
            skipped_idx = {
                i for i, (_, reg, img) in enumerate(sub_crops)
                if reg.kind == "figure" and reg.ink == 0.0 and crop_is_inkless(img)
            }
            if skipped_idx:
                active_idx = [i for i in range(len(sub_crops)) if i not in skipped_idx]
                if not active_idx:
                    max_tok = MODELS[execution.model].max_new_tokens
                    header = {"prompt": None, "scale": None, "max_size": None,
                              "max_output_tokens": max_tok, "generation_params": None, "errors": []}
                    sub_outcome = Transcription(
                        header,
                        [_empty_figure_record(i + 1, sub_crops[i]) for i in range(len(sub_crops))],
                        None, None,
                    )
                else:
                    raw_outcome = transcriber.transcribe(
                        sub_call, [sub_crops[i] for i in active_idx], sub_emit,
                    )
                    active_iter = iter(raw_outcome.pages)
                    merged_sub = [
                        _empty_figure_record(i + 1, sub_crops[i]) if i in skipped_idx
                        else replace(next(active_iter), page=i + 1)
                        for i in range(len(sub_crops))
                    ]
                    sub_outcome = replace(raw_outcome, pages=merged_sub)
            else:
                sub_outcome = transcriber.transcribe(sub_call, sub_crops, sub_emit)
            for sub_rec in sub_outcome.pages:
                if sub_rec.image is not None and not any(sub_rec.image is img for img in sub_images):
                    sub_images.append(sub_rec.image)
            if len(sub_outcome.pages) == len(sub_crops):
                sub_outcome = _apply_crop_resilience(
                    transcriber,
                    sub_call,
                    sub_outcome,
                    sub_crops,
                    sub_plans,
                    None,
                    None,
                    pages,
                    sub_images,
                    1,
                    lambda _ev: None,
                    sub_emit,
                    None,
                    None,
                    render_lock,
                    set(),
                )
        finally:
            for img in sub_images:
                img.close()

        all_blocks: list[dict] = []
        reasons: list[str] = []
        for sub_plan, sub_rec in zip(sub_plans, sub_outcome.pages):
            _, sub_region, _ = sub_plan
            assert sub_region.transform is not None
            if sub_rec.incomplete:
                reasons.append(sub_rec.incomplete)
            for blk in sub_rec.payload.get("blocks", []):
                all_blocks.append(_remap_block_to_parent(blk, sub_region.transform, parent_region.transform))
        html = "\n".join(b["html"] for b in all_blocks if not b.get("skipped"))
        markdown, unreadable = html_export.markdown(html_export.converter(), html, f"{execution.pdf.stem}-{record.page}")
        if unreadable:
            reasons.append(f"page {page_no}: Docling could not read Surya's HTML: {unreadable}")
        in_tok = _sum_tokens(r.input_tokens for r in sub_outcome.pages)
        out_tok = _sum_tokens(r.output_tokens for r in sub_outcome.pages)
        capped = any(r.capped for r in sub_outcome.pages)
        merged = PageRecord(
            page=record.page,
            region=record.region,
            image=None,
            seconds=None,
            input_tokens=in_tok,
            output_tokens=out_tok,
            stop=None,
            capped=capped,
            payload={
                "blocks": all_blocks,
                "image_bbox": record.payload.get("image_bbox", [0.0, 0.0, float(parent_size[0]), float(parent_size[1])]),
            },
            stats={
                "blocks": len(all_blocks),
                "errors": sum(1 for b in all_blocks if b.get("error")),
                "skipped": sum(1 for b in all_blocks if b.get("skipped")),
                "input_tokens": in_tok,
                "output_tokens": out_tok,
                "capped": capped,
            },
            markdown=markdown,
            text=html_to_text(html),
            incomplete="; ".join(reasons) or None,
            source_page=None,
        )
        updated_pages.append(merged)
        changed = True
    if not changed:
        return recognized
    has_incomplete = bool(recognized.unattributed or any(r.incomplete is not None for r in updated_pages))
    advice = (recognized.advice or ADVICE) if has_incomplete else None
    return replace(recognized, pages=updated_pages, advice=advice)


def page_events(emit: Emit, inputs: Inventory) -> Emit:
    """The sink the transcribers and the report writer get: the input ordinal they number their events by becomes
    the PDF page, the unit and the crop the browser and the log read, so no adapter has to know about spreads."""
    def sink(event: Event) -> None:
        if event["type"] in PAGE_EVENTS:
            item = inputs.input(event["page"])
            event = {**event, "page": item.page, "unit": item.unit, "crop": item.ordinal if item.crop else None}
        emit(event)
    return sink


def inventory(numbers: list[int], crops: list[CropPlan] | None, book: BookPages | None) -> Inventory:
    """The transcriber's inputs by ordinal: the crops, each on its PDF page and unit, or the selected pages whole."""
    if crops is None:
        return Inventory(numbers, [Input(n, page, 0, None) for n, page in enumerate(numbers, 1)], None)
    inputs = []
    for n, crop in enumerate(crops, 1):
        unit = crop[0]  # the cut's page number: a book page index over the ingest, else the PDF page itself
        page = book.page(unit).ingest.spread if book is not None else unit
        inputs.append(Input(n, page, unit if book is not None else 0, crop))
    pages = sorted({book.page(n).ingest.spread for n in numbers}) if book is not None else numbers
    return Inventory(pages, inputs, book)


def announce(emit: Emit, crop: CropPlan, ordinal: int, book: BookPages | None) -> None:
    """The `region` event of crop `ordinal`, emitted as it is cut, at the size it renders. It names the PDF page and
    the box on it: over the ingest the crop's page is a book page, a unit."""
    page, region, (width, height) = crop
    spread = book.page(page).ingest.spread if book is not None else page
    bbox = book.page(page).to_page_points(region.bbox) if book is not None else region.bbox
    emit({"type": "region", "page": spread, "unit": page if book is not None else 0,
          "crop": ordinal, "order": region.order, "kind": region.kind, "bbox": list(bbox),
          "width": width, "height": height, "ink": round(region.ink, 3)})


def crop_costs(plans: list[CropPlan]) -> list[int]:
    """Each planned crop's estimated working bytes."""
    return [width * height * CROP_BYTES for _, _, (width, height) in plans]


def batches(costs: list[int], *, max_bytes: int | None = None) -> list[range]:
    """The inputs, by index, in consecutive batches of at most BATCH_INPUTS and `max_bytes` (default BATCH_BYTES) of
    `costs` together; an input over the byte cap is a batch of its own."""
    cap = BATCH_BYTES if max_bytes is None else max(1, int(max_bytes))
    found, start, total = [], 0, 0
    for index, cost in enumerate(costs):
        if index > start and (index - start == BATCH_INPUTS or total + cost > cap):
            found.append(range(start, index))
            start, total = index, 0
        total += cost
    if costs:
        found.append(range(start, len(costs)))
    return found


def _ocr_prefetch_enabled(prefetch: bool | None) -> bool:
    if prefetch is not None:
        return bool(prefetch)
    return os.environ.get("KEI_OCR_PREFETCH", "").strip().lower() in ("1", "true", "yes")


def transcribe(execution: Execution, kind: str, inputs: Inventory, plans: list[CropPlan] | None, costs: list[int],
               pages: PageSource | None, emit: Emit, debug: Debug | None,
               recover: Callable[[int], CropPlan] | None = None,
               prefetch: bool | None = None) -> Transcription:
    """The `kind` transcriber over every input, one batch (`batches` of `costs`) at a time: the batch's planned crops
    are rendered (none for whole PDF pages, which the transcriber reads itself), transcribed, the images the debug
    report keeps saved, and every raster of the batch closed, whatever happened, before the next batch renders.
    The records returned keep no image.

    When `prefetch` (or `KEI_OCR_PREFETCH=1`) is enabled for cut/crop plans, rendering of batch `k+1` runs on a single
    background worker concurrently with transcription of batch `k` while budgeting `active + prefetched` working bytes
    within `BATCH_BYTES`, synchronizing crop renders and `ArtworkNeedsContext` recovery under a local `render_lock`
    (while `PdfPages` acquires `pdfium_lock` internally per PDFium call), and closing all active and prefetched
    images cleanly on cancellation or failure.

    With `recover` (a hybrid run's artwork), the inputs the transcriber found looping on an empty figure are planned
    again with page context, once per batch: each old crop is closed before its new one renders, and the batch is
    transcribed again. Their `costs` already budget the recovered crops, which are checked against them before they
    render. The recovered plan replaces its entry in `plans`.
    """
    transcriber = TRANSCRIBERS[kind]
    sink = page_events(emit, inputs)
    parts: list[Transcription] = []
    use_prefetch = _ocr_prefetch_enabled(prefetch) and plans is not None and len(costs) > 1
    render_lock = threading.Lock()

    def _batch_cost(batch_range: range) -> int:
        return sum(costs[batch_range.start:batch_range.stop])

    def _render_batch(batch_range: range) -> tuple[list[tuple[int, object, Image.Image]], list[Image.Image]]:
        assert plans is not None and pages is not None and execution.crop_dpi is not None
        rendered_images: list[Image.Image] = []
        rendered_crops: list[tuple[int, object, Image.Image]] = []
        try:
            with render_lock:
                for number, region, size in plans[batch_range.start:batch_range.stop]:
                    img = render_region(pages.page(number), region, execution.crop_dpi)
                    assert img.size == size, f"crop of page {number} rendered off its planned {size}"
                    rendered_images.append(img)
                    rendered_crops.append((number, region, img))
            return rendered_crops, rendered_images
        except BaseException:
            for img in rendered_images:
                img.close()
            raise

    batch_list = batches(costs, max_bytes=max(1, BATCH_BYTES // 2)) if use_prefetch else batches(costs)
    prefetched: concurrent.futures.Future | None = None
    pool_ctx = (
        concurrent.futures.ThreadPoolExecutor(max_workers=1)
        if use_prefetch
        else nullcontext(None)
    )
    with pool_ctx as prefetch_pool:
        try:
            for idx, batch in enumerate(batch_list):
                first = batch.start + 1  # the batch's inputs are the run's ordinals first..batch.stop
                emit({"type": "cancel_point"})  # a cancelled run renders no further batch
                call = replace(execution, batch=(first, batch.stop))
                images: list[Image.Image] = []  # every raster this batch makes, its records' included: closed below
                context_retried: set[int] = set()
                try:
                    crops = None
                    if plans is not None:
                        assert pages is not None and execution.crop_dpi is not None
                        if prefetched is not None:
                            crops, images = prefetched.result()
                            prefetched = None
                        else:
                            crops, images = _render_batch(batch)
                        if (
                            prefetch_pool is not None
                            and idx + 1 < len(batch_list)
                            and _batch_cost(batch) + _batch_cost(batch_list[idx + 1]) <= BATCH_BYTES
                        ):
                            prefetched = prefetch_pool.submit(_render_batch, batch_list[idx + 1])
                    for attempt in range(2):
                        try:
                            if kind == SuryaOcr.kind and crops is not None and execution.cut == "auto":
                                skipped_idx = {
                                    i for i, (_, reg, img) in enumerate(crops)
                                    if reg.kind == "figure" and reg.ink == 0.0 and crop_is_inkless(img)
                                }
                            else:
                                skipped_idx = set()
                            if skipped_idx:
                                active_idx = [i for i in range(len(crops)) if i not in skipped_idx]
                                if not active_idx:
                                    max_tok = MODELS[execution.model].max_new_tokens if execution.model else None
                                    header = {"prompt": None, "scale": None, "max_size": None,
                                              "max_output_tokens": max_tok, "generation_params": None, "errors": []}
                                    outcome = Transcription(
                                        header,
                                        [_empty_figure_record(first + i, crops[i]) for i in range(len(crops))],
                                        None, None,
                                    )
                                    break
                                active_crops = [crops[i] for i in active_idx]
                                active_ordinals = [first + i for i in active_idx]
                                sub_outcome = transcriber.transcribe(
                                    replace(call, ocr_regions=(), batch=None),
                                    active_crops,
                                    _remap_emit(active_ordinals, sink),
                                )
                                active_iter = iter(sub_outcome.pages)
                                merged_pages = [
                                    _empty_figure_record(first + i, crops[i]) if i in skipped_idx
                                    else replace(next(active_iter), page=first + i)
                                    for i in range(len(crops))
                                ]
                                outcome = replace(sub_outcome, pages=merged_pages)
                            else:
                                outcome = transcriber.transcribe(call, crops, sink)
                            break
                        except ArtworkNeedsContext as error:
                            if recover is None or crops is None or pages is None:
                                raise
                            if attempt:
                                raise IncompleteConversionError(
                                    "Bounded artwork recovery exhausted; output not written") from error
                            context_retried.update(error.ordinals)
                            emit({"type": "log", "text": f"Retrying artwork inputs {error.ordinals} with page context."})
                            for ordinal in error.ordinals:
                                with render_lock:
                                    plans[ordinal - 1] = number, region, _ = recover(ordinal)  # planned, not rendered
                                    if ordinal - 1 < len(inputs.inputs):
                                        inputs.inputs[ordinal - 1] = replace(inputs.inputs[ordinal - 1], crop=plans[ordinal - 1])
                                    assert crop_costs([plans[ordinal - 1]])[0] <= costs[ordinal - 1], "recovery over its budget"
                                    crops[ordinal - first][2].close()
                                    images.append(render_region(pages.page(number), region, execution.crop_dpi))
                                    crops[ordinal - first] = (number, region, images[-1])
                                announce(emit, plans[ordinal - 1], ordinal, None)
                    else:
                        raise AssertionError("The bounded artwork recovery must return or raise")
                    if kind == SuryaOcr.kind and crops is not None and plans is not None and pages is not None:
                        outcome = _apply_crop_resilience(
                            transcriber, execution, outcome, crops, plans, inputs, costs, pages, images,
                            first, emit, sink, inputs.book, recover, render_lock, context_retried,
                        )
                    images += [record.image for record in outcome.pages if record.image is not None]
                    if debug is not None and crops is not None and execution.transcriber == hybrid.KIND:
                        debug.save(crops=((first + index, image) for index, (_, _, image) in enumerate(crops)))
                    elif debug is not None:
                        debug.save(outcome.pages)
                    parts.append(replace(outcome, pages=[replace(record, image=None) for record in outcome.pages]))
                finally:
                    for image in images:
                        image.close()
        finally:
            if prefetched is not None:
                try:
                    _, leftover = prefetched.result()
                except BaseException:
                    leftover = []
                for image in leftover:
                    image.close()
    return joined(parts)


def joined(parts: list[Transcription]) -> Transcription:
    """One outcome of a run's batches, as one call over every input returns it: the records in order, every batch's
    unattributed reasons, the advice once. The batches' headers agree but for what each saw: errors add up, a VLM's
    default crop cap is its largest crop, and Docling's status is the first that was not success."""
    assert parts, "a run has at least one input"
    if len(parts) == 1:
        return parts[0]
    header = dict(parts[0].header)
    if "errors" in header:
        header["errors"] = [error for part in parts for error in part.header["errors"]]
    if header.get("max_size") is not None:
        header["max_size"] = max(part.header["max_size"] for part in parts)
    if "docling_status" in header:
        header["docling_status"] = next((part.header["docling_status"] for part in parts
                                         if part.header["docling_status"] != "success"), "success")
    return Transcription(header, [record for part in parts for record in part.pages],
                         "; ".join(part.unattributed for part in parts if part.unattributed) or None,
                         next((part.advice for part in parts if part.advice), None))


def unreadable_blocks(native: Transcription, glyphs: bool, artwork: Sequence[OcrRegion]) -> tuple[
        Transcription, list[OcrRegion], list[float], list[str]]:
    """What native text could not read, planned for OCR: native's records as they stay, and one region per box with
    its place among its page's native blocks and its crop kind.

    A table Docling found no readable cells in (`native.blocks_of` marks it an error) with a box that overlaps its
    page's screened `artwork` by more than 5% of that box's area stays an error and makes its page incomplete: a crop
    of that box would read the artwork's pixels a second time (one at least 95% inside a single artwork region is no
    native block). Any other such table keeps its block, for its caption, no longer an error, unless with `glyphs`
    that caption keeps an undecodable glyph: then the caption is read as text in the block's place and the block
    goes. Either way its boxes are read just after it as a table: artwork that must hold a letter or digit
    (`hybrid.supplement`) but is not the screened artwork whose empty-figure loops Surya retries with page context.
    With `glyphs`, any other body block whose text keeps an undecodable glyph leaves native text and is read as text
    in its place, one region per box (its caption's first, for a table). Running heads and feet stay native."""
    records, regions, places, kinds = [], [], [], []
    for record in native.pages:
        blocks = record.payload.get("blocks", [])
        art = [region.bbox for region in artwork if region.page == record.source_page]
        kept, refused = [], []
        for index, block in enumerate(blocks):
            boxes = block.get("boxes", [block["bbox"]])
            if block.get("error") and any(
                    sum(max(0, min(x1, ax1) - max(x0, ax0)) * max(0, min(y1, ay1) - max(y0, ay0))
                        for ax0, ay0, ax1, ay1 in art) > 0.05 * (x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes):
                kept.append(block)
                refused.append(f"page {record.source_page}: table with no readable cells at "
                               f"{[round(v) for v in block['bbox']]} overlaps OCR'd artwork")
            elif block.get("error"):
                # Its boxes are a table's whatever its caption needs: an undecodable glyph there has the caption read
                # as text in the block's place, the block going with it.
                captions = block.get("caption_boxes", []) if glyphs and undecodable(block["html"]) else []
                if not captions:
                    kept.append({**block, "error": False})
                for box, place, kind in [*((box, index, "text") for box in captions),
                                         *((box, index + 0.25, "figure") for box in boxes)]:
                    regions.append(OcrRegion(record.source_page, tuple(box)))
                    places.append(place)  # a table's before artwork anchored at the next block, placed at index + 0.5
                    kinds.append(kind)
            elif glyphs and block["label"] not in hybrid.FURNITURE and undecodable(block["html"]):
                for box in [*block.get("caption_boxes", []), *boxes]:  # as its HTML reads
                    regions.append(OcrRegion(record.source_page, tuple(box)))
                    places.append(index)
                    kinds.append("text")
            else:
                kept.append(block)
        if refused:
            record = replace(record, incomplete="; ".join(filter(None, [record.incomplete, *refused])))
        # An empty list, not a missing one: without blocks a page file publishes the record as one coarse segment.
        records.append(record if kept == blocks else replace(record, payload={**record.payload, "blocks": kept}))
    return replace(native, pages=records), regions, places, kinds


@dataclass(frozen=True)
class HybridRegion:
    region: OcrRegion
    kind: str
    anchor: int
    order: int
    table: bool = False


def hybrid_regions(native: Transcription, glyphs: bool, artwork: Sequence[OcrRegion]) -> tuple[
        Transcription, list[HybridRegion]]:
    """Plan crops in inference order, retaining the original reading order even at a shared anchor."""
    blocks = {record.source_page: record.payload.get("blocks", []) for record in native.pages}
    native, text_regions, positions, text_kinds = unreadable_blocks(native, glyphs, artwork)
    regions = [*artwork, *text_regions]
    kinds = ["figure"] * len(artwork) + text_kinds
    tables = frozenset(len(artwork) + n for n, kind in enumerate(text_kinds, 1) if kind == "figure")
    # Each region's place in the native reading before any block was removed: artwork just before the block it
    # anchors at, a replaced block at its own, an unreadable table's just after its block. Placed among the blocks
    # kept, two can share an anchor; this keeps them in the order they were printed.
    places = [anchor([tuple(block["bbox"]) for block in blocks.get(region.page, [])], region.bbox,
                     {n for n, block in enumerate(blocks.get(region.page, [])) if block["label"] in hybrid.FURNITURE})
              - 0.5 for region in artwork] + positions
    removed: dict[int, set[float]] = {}
    for region, position, kind in zip(text_regions, positions, text_kinds):
        if kind == "text":  # it replaces the block at its place; an unreadable table's own crops follow theirs
            removed.setdefault(region.page, set()).add(position)
    anchors = [sum(1 for i in range(len(blocks.get(region.page, []))) if i < place and i not in removed.get(region.page, ()))
               for region, place in zip(regions, places)]
    orders: dict[int, int] = {}
    counts: dict[int, int] = {}
    for n in sorted(range(len(regions)), key=lambda n: (regions[n].page, places[n], n)):
        orders[n] = counts.get(regions[n].page, 0)
        counts[regions[n].page] = orders[n] + 1
    return native, [HybridRegion(region, kinds[n], anchors[n], orders[n], n + 1 in tables)
                    for n, region in enumerate(regions)]


def _strip_table_error(incomplete: str | None, page_no: int | None) -> tuple[str | None, bool]:
    """Remove native-only unreadable-table errors; return (remaining_incomplete, had_other_errors)."""
    if not incomplete:
        return None, False
    prefix = f"page {page_no}: "
    body = incomplete[len(prefix):] if page_no is not None and incomplete.startswith(prefix) else incomplete
    cleaned = re.sub(r"(?:^|;\s*)" + re.escape(_TABLE_OCR_REQUIRED) + r"(?=$|;)", "", body)
    cleaned = re.sub(r"^\s*;\s*|\s*;\s*$", "", cleaned).strip()
    if not cleaned:
        return None, False
    return (f"{prefix}{cleaned}" if page_no is not None else cleaned), True


def _clean_unattributed(native: Transcription, escalated_pages: frozenset[int]) -> str | None:
    """Clear only status-only unattributed wrappers or when all pages were escalated; keep stray global errors."""
    if not native.unattributed:
        return None
    if escalated_pages and escalated_pages >= {r.source_page for r in native.pages if r.source_page is not None}:
        return None
    has_stray = any(not err.get("page_no") for err in native.header.get("errors", []))
    if not has_stray and native.unattributed.startswith("native PDF extraction:"):
        return None
    return native.unattributed


def _empty_native_placeholder(record: PageRecord) -> PageRecord:
    return PageRecord(
        page=record.page, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
        stop=None, capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
        incomplete=None, source_page=record.source_page,
    )


def _escalation_plan(execution: Execution, native: Transcription) -> tuple[list[int], bool]:
    """Identify failed/empty nonblank pages and unreadable tables from a native transcription."""
    repair = native.header.get("pages_tree_repair")
    if repair and repair.get("applied") is False and repair.get("pages_tree_defect"):
        return [], False
    failed_pages: list[int] = []
    has_unreadable_table = False
    for record in native.pages:
        page_no = record.source_page
        if page_no is None or page_no in execution.ocr_pages:
            continue
        blocks = record.payload.get("blocks", [])
        remaining_err, has_other_error = _strip_table_error(record.incomplete, page_no)
        if has_other_error:
            clip_only = (
                remaining_err is not None
                and re.fullmatch(
                    rf"page {page_no}: native clipping filter failed \([^)]+\); original PDF used",
                    remaining_err,
                ) is not None
            )
            if not (clip_only and blocks):
                failed_pages.append(page_no)
                continue
        if not blocks and not record.text.strip() and is_nonblank_page(execution.pdf, page_no):
            failed_pages.append(page_no)
            continue
        if any(block.get("error") for block in blocks):
            has_unreadable_table = True
    return failed_pages, has_unreadable_table


class _AdoptedResult(Exception):
    def __init__(self, loaded: LoadedResult) -> None:
        self.loaded = loaded


def _native_failure_transcription(pages: list[int], error: Exception, repair_info: dict) -> Transcription:
    msg = f"{type(error).__name__}: {error}"
    records = [
        PageRecord(
            page=idx, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
            stop=None, capped=False, payload={}, stats={}, markdown="", text="",
            incomplete=f"page {pno}: {msg}", source_page=pno,
        )
        for idx, pno in enumerate(pages, 1)
    ]
    return Transcription({"pages_tree_repair": repair_info}, records, unattributed=msg)


def _page_has_ink(page) -> bool:
    with page.render(72) as preview:
        return sum(preview.histogram()[:245]) > 0


def _supplement(execution: Execution, inputs: Inventory, emit: Emit, debug: Debug | None,
                *, native_outcome: Transcription | None = None,
                adopt_check: Callable[[Execution], LoadedResult | None] | None = None,
                before_ocr: Callable[[], None] | None = None) -> tuple[Transcription, Execution]:
    """Core hybrid orchestration returning `(outcome, effective_execution)` so published recipes stay exact."""
    assert (execution.ocr_regions or execution.ocr_text or execution.ocr_pages or native_outcome is not None) \
        and execution.model is not None and execution.crop_dpi is not None
    if native_outcome is not None:
        native = native_outcome
    else:
        try:
            native = TRANSCRIBERS[NativeText.kind].transcribe(execution, None, page_events(emit, inputs))
        except Exception as native_err:
            repair_info = getattr(native_err, "pages_tree_repair", None)
            if repair_info is None or (
                isinstance(native_err, ConversionError) and "cancelled or deadline exceeded" in str(native_err)
            ):
                raise
            native = _native_failure_transcription(inputs.pages, native_err, repair_info)
            if repair_info.get("applied") is False and repair_info.get("pages_tree_defect"):
                return native, execution
    if native_outcome is None:
        extra_failed, _ = _escalation_plan(execution, native)
        if extra_failed:
            extra_set = frozenset(extra_failed)
            execution = replace(
                execution,
                ocr_regions=tuple(r for r in execution.ocr_regions if r.page not in extra_set),
                ocr_pages=tuple(sorted({*execution.ocr_pages, *extra_failed})),
            )
            if adopt_check is not None:
                adopted = adopt_check(execution)
                if adopted is not None:
                    raise _AdoptedResult(adopted)
            native = replace(
                native,
                pages=[_empty_native_placeholder(r) if r.source_page in extra_set else r for r in native.pages],
                unattributed=_clean_unattributed(native, frozenset(execution.ocr_pages)),
            )
    native, regions = hybrid_regions(native, execution.ocr_text, execution.ocr_regions)
    anchors = [crop.anchor for crop in regions]
    tables = frozenset(n for n, crop in enumerate(regions, 1) if crop.table)
    if not regions and not execution.ocr_pages:  # the screen saw an undecodable glyph that Docling's text does not keep
        return native, execution
    if before_ocr is not None:
        before_ocr()
    emit({"type": "log", "text": f"Preserving native PDF text; OCR only on {len(regions) + len(execution.ocr_pages)} regions."})
    try:
        with PdfPages(execution.pdf) as pages:
            plans: list[CropPlan] = []
            for plan in artwork_crops(pages, ((crop.region.page, crop.region.bbox, crop.order, crop.kind)
                                              for crop in regions), execution.crop_dpi):
                plans.append(plan)
                announce(emit, plan, len(plans), None)
            for plan in whole_pages(pages, list(execution.ocr_pages), execution.crop_dpi):
                if not _page_has_ink(pages.page(plan[0])):
                    plan = (plan[0], replace(plan[1], ink=0.0), plan[2])
                plans.append(plan)
                anchors.append(0)
                announce(emit, plan, len(plans), None)

            def recover(ordinal: int) -> CropPlan:
                """Artwork input `ordinal` planned again with real page context around it."""
                crop = regions[ordinal - 1]
                plan, = artwork_crops(pages, [(crop.region.page, crop.region.bbox, crop.order, "figure")],
                                      execution.crop_dpi, context_pt=ARTWORK_CONTEXT)
                return plan
            # A screened artwork input's batch is budgeted for the larger crop a recovery may plan for it; one whose context
            # would pass the render budget is refused only if a recovery needs it (`artwork_crops`).
            costs = crop_costs(plans)
            for index, region in enumerate(execution.ocr_regions):
                page = pages.page(region.page)
                width, height = page.render_size(execution.crop_dpi, context_box(page, region.bbox, ARTWORK_CONTEXT))
                costs[index] = max(costs[index], min(width * height, MAX_RENDER_PIXELS) * CROP_BYTES)
            ocr_inputs = inventory(sorted({plan[0] for plan in plans}), plans, None)
            recognized = transcribe(execution, MODELS[execution.model].kind, ocr_inputs, plans, costs, pages, emit,
                                    debug, recover)
            if MODELS[execution.model].kind == SuryaOcr.kind:
                recognized = _retry_empty_whole_pages(
                    execution, recognized, plans, pages, page_events(emit, ocr_inputs), emit,
                )
    except CutError as error:
        raise ConversionError(f"Artwork crop failed: {error}") from error
    return hybrid.supplement(native, recognized, plans, anchors, tables), execution


def supplement(execution: Execution, inputs: Inventory, emit: Emit, debug: Debug | None,
               *, native_outcome: Transcription | None = None) -> Transcription:
    """A hybrid execution: the native transcriber on the selected pages, then the record's transcriber on one
    crop per region of textless artwork, per native table with no readable cells (read just after its block),
    with `ocr_text`, per native block with an undecodable glyph (which leaves the native blocks and reads at its
    place), and per whole-page OCR page in `ocr_pages`, merged by `kei_exp.transcription.hybrid`.
    """
    outcome, _ = _supplement(execution, inputs, emit, debug, native_outcome=native_outcome)
    return outcome


def run(execution: Execution, emit: Emit = print_event, *, book: BookPages | None = None,
        adopt: Callable[[str, list[int]], LoadedResult | None] | None = None,
        before_ocr: Callable[[], None] | None = None,
        ocr_fallback: OcrFallback | None = None,
        should_stop: Callable[[], bool] | None = None,
        deadline: float | None = None) -> str:
    """Cut the supplied pages, transcribe them, write the result, and return its Markdown.

    The source is hashed before cutting and transcription. The API uses its private input.pdf; the CLI
    reads the file it was given. Ingest, when needed, has already run.
    The worker's hooks (`kei_exp.reuse`): `adopt` is asked first with the recipe's fingerprint and the PDF pages the
    result must list, and a result means it published an earlier run's result of that recipe in `result_dir`, whose
    Markdown is returned with nothing cut or transcribed; otherwise `before_ocr` runs (the model server's probe) and
    then the work.
    ConversionError: the run produced no trustworthy output; the debug report, when asked for, is written before
    that is decided. The debug report is diagnostic only: a failure writing it (or its images) is logged and
    reported as a `log` event, never raised, and never stops an accepted result or its Markdown from returning.
    """
    source = Source.of(execution)  # name, identity and page sizes, fixed before a byte of the PDF is parsed
    first, last = execution.pages or (1, source.page_count)
    if not 1 <= first <= last <= source.page_count:
        raise ConversionError(f"page range {first}-{last} outside 1-{source.page_count}")
    assert (book is not None) == (execution.page_source == "ingest"), "ingest execution needs book pages"
    ingest_digest = book.digest if book is not None else None
    fallback = ocr_fallback if ocr_fallback is not None else getattr(before_ocr, "ocr_fallback", None)
    adopt_pages: list[int] | None = None
    if adopt is not None:
        adopt_pages = (sorted({book.page(n).ingest.spread for n in book.numbers_in(execution.pages)})
                       if book is not None else list(range(first, last + 1)))  # as `inventory` lists them
        adopted = adopt(fingerprint(recipe(execution, source.sha256, ingest_digest)), adopt_pages)
        if adopted is not None:
            emit({"type": "log", "text": "OCR skipped: adopted an earlier run's result of this source and recipe"})
            return page_markdown(page.markdown for page in adopted.pages.values())
    if before_ocr is not None and execution.transcriber not in (hybrid.KIND, NativeText.kind):
        before_ocr()
    base_emit = emit

    def _guarded_emit(event: Event) -> None:
        if (deadline is not None and time.monotonic() >= deadline) or (should_stop is not None and should_stop()):
            raise ConversionError("OCR run cancelled or deadline exceeded")
        base_emit(event)

    emit = _guarded_emit
    try:
        # Book pages, or the PDF's when it is cut, stay open while the batches render; whole PDF pages are the
        # transcriber's to read.
        with (nullcontext(book) if book is not None else PdfPages(execution.pdf) if execution.cut == "auto"
              else nullcontext(None)) as pages:
            plans = None
            if pages is not None:
                assert execution.crop_dpi is not None
                numbers = book.numbers_in(execution.pages) if book is not None else list(range(first, last + 1))
                if execution.cut == "auto":
                    assert execution.layout_model is not None and execution.model is not None
                    emit({"type": "phase", "name": "cut", "total": len(numbers)})
                    produced = cut_pages(pages, numbers, execution.crop_dpi, layout_model=execution.layout_model,
                                         keep_margins=MODELS[execution.model].keep_margins)
                else:
                    produced = whole_pages(pages, numbers, execution.crop_dpi)
                plans = []
                for plan in produced:  # announced as each page is cut; nothing is rendered at crop dpi yet
                    plans.append(plan)
                    announce(emit, plan, len(plans), book)
            else:  # whole PDF pages: the transcriber renders them itself, and its inputs are the selected pages
                numbers = list(range(first, last + 1))
            inputs = inventory(numbers, plans, book)
            sink = page_events(emit, inputs)
            debug = Debug(execution.debug_dir, sink) if execution.debug_dir is not None else None
            started = datetime.now(UTC).isoformat()
            clock = time.monotonic()
            if plans is not None and not plans:
                # The cut found nothing on any page. An empty list never reaches a transcriber, which reads it as
                # "the whole PDF"; the run is judged below with the refusal it always had.
                outcome = Transcription({}, [], unattributed="the layout cut found no content")
            elif execution.transcriber == hybrid.KIND:
                def _adopt_updated(updated: Execution) -> LoadedResult | None:
                    if adopt is None or adopt_pages is None:
                        return None
                    return adopt(fingerprint(recipe(updated, source.sha256, ingest_digest)), adopt_pages)

                try:
                    outcome, execution = _supplement(
                        execution, inputs, emit, debug,
                        adopt_check=_adopt_updated, before_ocr=before_ocr,
                    )
                except _AdoptedResult as hit:
                    emit({"type": "log", "text": "OCR skipped: adopted an earlier run's result of this source and recipe"})
                    return page_markdown(page.markdown for page in hit.loaded.pages.values())
            elif execution.transcriber == NativeText.kind:  # text, no raster: nothing to batch
                native_transcriber = TRANSCRIBERS[NativeText.kind]
                try:
                    if should_stop is not None or deadline is not None:
                        outcome = native_transcriber.transcribe(
                            execution, None, sink, should_stop=should_stop, deadline=deadline)
                    else:
                        outcome = native_transcriber.transcribe(execution, None, sink)
                except Exception as native_err:
                    repair_info = getattr(native_err, "pages_tree_repair", None)
                    if repair_info is None or (
                        isinstance(native_err, ConversionError) and "cancelled or deadline exceeded" in str(native_err)
                    ):
                        raise
                    outcome = _native_failure_transcription(inputs.pages, native_err, repair_info)
                if fallback is not None:
                    failed_pages, has_unreadable_table = _escalation_plan(execution, outcome)
                    if failed_pages or has_unreadable_table:
                        model_record = MODELS[fallback.model]
                        escalated = replace(
                            execution,
                            transcriber=hybrid.KIND,
                            model=fallback.model,
                            repo=model_record.repo,
                            url=fallback.url,
                            cut="none",
                            layout_model=None,
                            crop_dpi=fallback.crop_dpi,
                            max_image_size=fallback.max_image_size,
                            max_output_tokens=fallback.max_output_tokens,
                            stream=fallback.stream,
                            ocr_pages=tuple(sorted(set(failed_pages))),
                        )
                        if adopt is not None and adopt_pages is not None:
                            adopted = adopt(fingerprint(recipe(escalated, source.sha256, ingest_digest)), adopt_pages)
                            if adopted is not None:
                                emit({"type": "log",
                                      "text": "OCR skipped: adopted an earlier run's result of this source and recipe"})
                                return page_markdown(page.markdown for page in adopted.pages.values())
                        if fallback.probe is not None:
                            fallback.probe(escalated)
                        failed_set = frozenset(escalated.ocr_pages)
                        cleaned_pages = [
                            _empty_native_placeholder(rec) if rec.source_page in failed_set
                            else replace(rec, incomplete=_strip_table_error(rec.incomplete, rec.source_page)[0])
                            for rec in outcome.pages
                        ]
                        cleaned_unattributed = _clean_unattributed(outcome, failed_set)
                        outcome, execution = _supplement(
                            escalated, inputs, emit, debug,
                            native_outcome=replace(outcome, pages=cleaned_pages, unattributed=cleaned_unattributed),
                        )
            elif plans is not None:
                outcome = transcribe(execution, execution.transcriber, inputs, plans, crop_costs(plans), pages, emit,
                                     debug)
            else:
                record = MODELS[execution.model]
                costs = []
                if record.kind == DoclingVlm.kind:  # sized by Docling's own parser, before Docling renders a page
                    assert execution.url is not None
                    planned = whole_page_renders(record, execution.url, execution.max_image_size, execution.pdf,
                                                 numbers, emit)
                for number in numbers:
                    width, height = source.sizes[number]
                    if record.kind == SuryaOcr.kind:  # Surya's loader renders RGB at its record's scale
                        dpi = round(72 * record.scale)
                        size = (math.ceil(width * dpi / 72), math.ceil(height * dpi / 72))
                        check_render_size(*size, number, dpi)  # before any batch is transcribed
                        costs.append(size[0] * size[1] * SURYA_PAGE_BYTES)
                    elif record.kind == DoclingVlm.kind:  # Docling renders the page itself, twice
                        renders = planned[number]
                        for render_width, render_height, dpi in renders:
                            check_render_size(render_width, render_height, number, dpi)  # before Docling renders it
                        costs.append(sum(w * h for w, h, _ in renders) * VLM_PAGE_BYTES)
                    else:  # no other transcriber reads whole PDF pages: count the inputs alone
                        costs.append(0)
                outcome = transcribe(execution, execution.transcriber, inputs, None, costs, None, emit, debug)
            seconds = time.monotonic() - clock
    except CutError as error:
        raise ConversionError(f"Layout cut failed: {error}") from error
    # The records are the inputs, one each, a whole-page record naming its page: an adapter contract, not an outcome.
    assert sorted(record.page for record in outcome.pages) == list(range(1, len(inputs.inputs) + 1)), "records are not the inputs"
    assert all(inputs.input(r.page).crop is not None or r.source_page == inputs.input(r.page).page for r in outcome.pages)
    markdown = page_markdown(
        markdown for _, _, markdown in assemble_pages(
            inputs, ((inputs.input(record.page), record) for record in outcome.pages)))
    if outcome.incomplete is None and not markdown.strip():
        outcome = replace(outcome, unattributed="the transcriber returned no text")  # judged before the files
    if execution.result_dir is not None:  # accepted results first: they never depend on the debug write
        write_result(outcome, execution, inputs, source, ingest_digest=ingest_digest,
                     directory=execution.result_dir, started=started, seconds=seconds)
    if debug is not None:  # diagnostics only: never raises, the accepted result above is already written
        debug.write(outcome, execution, started, seconds)
    # IncompleteConversionError, not ConversionError: kei_exp.failures.classify() matches on this TYPE to
    # keep an incomplete recognition out of the retried set. It is about this document at this budget and
    # repeats identically, unlike a refused server; typing it (rather than matching phrases in the message)
    # stops a scanned page whose OCR'd text happens to contain something like "connection timed out" from
    # looking like a transient network failure and earning two pointless GPU retries. The message text itself
    # is not load-bearing any more and can be reworded freely.
    if outcome.incomplete:
        err = IncompleteConversionError(f"Conversion incomplete; output not written: {outcome.incomplete}")
        if "pages_tree_repair" in outcome.header:
            setattr(err, "pages_tree_repair", outcome.header["pages_tree_repair"])
        raise err
    return markdown
