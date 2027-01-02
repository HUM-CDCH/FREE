"""Canonical text and physical-page evidence from the same words used for visual grounding."""
from __future__ import annotations

import hashlib
import math
import os
import time
from collections.abc import Iterator
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING

from kei_exp import pagefile, result, reuse, runs
from kei_exp.failures import KeiFailure
from kei_exp.files import publish
from kei_exp.kie import local_ocr
from kei_exp.kie.vision import page_index
from kei_exp.kie.vision.protocol import PageIndex

if TYPE_CHECKING:
    from kei_exp.workflows.cancel import CancelCheck

# Independent of the advanced transcribers' TEXT_RULES. Bump for changes to indexing or projection.
PAGE_INDEX_RULES = 8


def _recipe(sha256: str) -> dict:
    return {
        "result_version": pagefile.RESULT_VERSION, "source_sha256": sha256, "page_source": "pdf",
        "transcriber": "page_index", "model": None, "layout_model": None, "text_rules": PAGE_INDEX_RULES,
        "versions": {name: version(name) for name in ("pypdfium2", "pypdf", "pillow", "numpy", "rapidocr", "onnxruntime")},
        "ocr_model": "PP-OCRv6_small", "ocr_revision": os.environ.get("KEI_OCR_REVISION"),
        "ocr_available": local_ocr.available(),
    }


def project_page(page: PageIndex, generation: str) -> pagefile.PageResult:
    segments = []
    for line in page.lines:
        for words in page_index.line_fragments(line):
            box = page.norm_to_pt(page_index._merge_bboxes([word.bbox for word in words]))
            text = " ".join(word.text for word in words).replace("\x00", "\ufffd")
            segments.append(pagefile.PageSegment(
                text=text, html=None, markdown=None, label="text", confidence=None, status="ok",
                unit=0, crop=None, bbox_px=box, bbox_pt=box, extent="block"))
    size = (page.width_pt, page.height_pt)
    warnings = []
    if page.ocr_failed:
        warnings.append("OCR failed on this page. Only the image is available. Try importing the PDF again.")
    elif not segments:
        warnings.append("No verified words on this page. Only the PDF image is available.")
    return pagefile.PageResult(
        generation=generation, page=page.page, size_pt=size,
        units=[pagefile.Unit(index=0, kind="pdf_page", bbox_pt=(0, 0, *size), crops=[])],
        segments=segments, markdown=result.page_markdown(segment.text for segment in segments),
        complete=True, warnings=warnings)


def convert_pdf(directory: Path, params: dict, check: CancelCheck) -> None:
    """Bind the index to the verified copy, then publish the same v5 page files and manifest as other runs."""
    data = (directory / "input.pdf").read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest != params["source_sha256"]:
        raise KeiFailure("source_mismatch", "The prepared PDF no longer matches the staged source.")
    target = directory / "result"
    count = params["page_count"]
    recipe = _recipe(digest)
    fingerprint = result.fingerprint(recipe)
    check(force=True)
    if reuse.adopt_result(fingerprint, target, source_sha256=digest, source_name=params["source_name"],
                          page_count=count, pages=range(1, count + 1), own=directory, check=check):
        return

    started, before = runs.now(), time.monotonic()
    index = page_index.index_pdf(data, check=check)
    if index.error or index.num_pages != count or count < 1:
        raise KeiFailure("source_unreadable", "The PDF page index could not be built.")
    for number, page in enumerate(index.pages, 1):
        if page.load_error or page.page != number or not all(
                math.isfinite(value) and value > 0 for value in (page.width_pt, page.height_pt)):
            raise KeiFailure("source_unreadable", f"Could not index PDF page {number}.")
    check(force=True)
    generation = result.new_generation()

    def pages() -> Iterator[pagefile.PageResult]:
        for page in index.pages:
            check()
            yield project_page(page, generation)

    entries = result.publish_pages(target, pages())
    manifest = pagefile.Result(
        result_version=pagefile.RESULT_VERSION, generation=generation,
        digest=pagefile.result_digest({number: entry.sha256 for number, entry in entries.items()}),
        fingerprint=fingerprint, recipe=recipe, source_name=params["source_name"], page_count=count,
        effective={"word_sources": [page.word_source for page in index.pages]},
        started=started, seconds=time.monotonic() - before, status="success", incomplete=None,
        pages=entries, tokens={"input": None, "output": None})
    check(force=True)
    with publish(target / pagefile.MANIFEST) as part:
        part.write_text(manifest.model_dump_json(indent=2) + "\n", encoding="utf-8")
