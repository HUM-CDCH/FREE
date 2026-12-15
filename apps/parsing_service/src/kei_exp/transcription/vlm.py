"""Docling's VLM path: from a model record to a finished Docling run and its outcome, chosen in one place."""
import math
import re
from dataclasses import dataclass
from pathlib import Path

from docling.datamodel.base_models import ConversionStatus, InputFormat, Page
from docling.datamodel.document import ConversionResult
from docling.datamodel.pipeline_options import VlmConvertOptions, VlmPipelineOptions
from docling.datamodel.pipeline_options_vlm_model import ResponseFormat
from docling.datamodel.settings import DEFAULT_PAGE_RANGE
from docling.datamodel.vlm_engine_options import ApiVlmEngineOptions
from docling.document_converter import (
    DocumentConverter,
    ImageFormatOption,
    PdfFormatOption,
)
from docling.models.inference_engines.vlm import VlmEngineType
from docling.models.inference_engines.vlm.base import BaseVlmEngine
from docling.models.stages.vlm_convert.vlm_convert_model import VlmConvertModel
from docling.pipeline.vlm_pipeline import VlmPipeline
from docling_core.transforms.serializer.plain_text import PlainTextDocSerializer, PlainTextParams
from docling_core.types.doc.document import DoclingDocument
import numpy
from pydantic import AnyUrl
from pypdf import PdfReader
from pypdf.errors import DependencyError, PyPdfError
from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NumberObject, is_null_or_none

from kei_exp.cut import png_stream
from kei_exp.models import MODELS, Model
from kei_exp.progress import Emit
from kei_exp.regions import Crop, region_info
from kei_exp.transcription.native import BLOCK_LAYERS, blocks_of
from kei_exp.transcription.specs import VLM_SPECS
from kei_exp.transcription.streaming import StreamingVlmEngine
from kei_exp.transcription.types import TRANSCRIBER_KNOBS, ConversionError, Execution, PageRecord, Transcription

WHOLE_PAGE_MAX_SIZE = 1200  # longest edge of a whole-page render unless --max-image-size says otherwise
FENCE = re.compile(r"\A```(?:markdown|md)\r?\n(.*)\r?\n```\Z", re.DOTALL)


def vlm_options(record: Model, url: str, max_image_size: int,
                max_output_tokens: int | None = None) -> VlmConvertOptions:
    """Docling's VLM stage options for a record: its spec's prompt and format, vLLM generation params, the caps."""
    assert record.spec_key is not None  # Model refuses a vlm record without one
    engine = ApiVlmEngineOptions(engine_type=VlmEngineType.API, url=AnyUrl(url),
                                 params={"model": record.repo, **record.params}, timeout=600)
    # Specs are shared across calls; copy before editing.
    options = VlmConvertOptions(model_spec=VLM_SPECS[record.spec_key].model_copy(), engine_options=engine)
    if record.max_new_tokens is not None:
        options.model_spec.max_new_tokens = record.max_new_tokens
    if max_output_tokens is not None:
        options.model_spec.max_new_tokens = max_output_tokens
    options.max_size = max_image_size
    return options


def whole_page_renders(record: Model, url: str, max_image_size: int | None, pdf: Path, numbers: list[int],
                       emit: Emit) -> dict[int, list[tuple[int, int, float]]]:
    """The images Docling's default PDF backend renders of each whole page `numbers` of `pdf`, each (width, height,
    dpi), both RGBA: the page at 72 dpi as its parser decodes it (docling-parse's render scale, 1, whatever the cap),
    and the page image at the spec's scale under the cap (`pipeline_class`, docling `Page.get_image`). Measured against
    the installed Docling (tests/test_ocr_retention.py), so a run can refuse a page before Docling renders it.

    Each size is read from the page tree alone (pypdf), as docling-parse 7.29 reads it (page_dimension.h,
    render/config.h), and nothing of a page is decoded: docling-parse itself decodes a page's images to size it, even
    those of a Form XObject when told not to. Its rules: the MediaBox, CropBox and /Rotate (an integer, a quarter
    turn) the page has or inherits, the crop clipped to the media, both in double, no
    /UserUnit; PDFium's float32 can fall short of them by more than a pixel. Its canvas is each edge of the crop box
    times its float32 render scale, ceiled, so these sizes ceil over the rounding of a double product. Docling's scale
    under the cap divides by the crop box docling-parse has turned by /Rotate in cos/sin and translated, a few
    roundings of the page's largest coordinate off, so the cap here divides by the edge under all of them. A cancel
    is checked before each page (`cancel_point`)."""
    options = vlm_options(record, url, max_image_size or WHOLE_PAGE_MAX_SIZE)
    assert options.max_size is not None

    def entry(dictionary: object, key: str) -> object:  # qpdf's hasKey: a null entry is no entry
        value = dictionary.get(key) if isinstance(dictionary, DictionaryObject) else None
        value = value.get_object() if value is not None else None
        return None if is_null_or_none(value) else value

    def inherited(node: object, key: str) -> object:
        # QPDF follows /Parent to the nearest non-null entry. docling-parse limits its own MediaBox walk to 10.
        seen = set()
        while node is not None and id(node) not in seen:
            value = entry(node, key)
            if value is not None or (key == "/MediaBox" and len(seen) == 10):
                return value
            seen.add(id(node))
            node = entry(node, "/Parent")
        return None

    def box(value: object) -> list[float]:  # qpdf_bbox_to_array: numbers or 0, then the lower-left corner first
        items = [item.get_object() for item in value[:4]] if isinstance(value, ArrayObject) else []
        x0, y0, x1, y1 = ([float(item) if isinstance(item, (NumberObject, FloatObject)) else 0.0 for item in items]
                          + [0.0] * (4 - len(items)))
        return [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)]

    renders = {}
    with pdf.open("rb") as file:
        try:
            reader = PdfReader(file)
            if reader.is_encrypted:
                reader.decrypt("")  # a document anyone may open; its object streams are encrypted
            pages = reader.pages
            for number in numbers:
                emit({"type": "cancel_point"})
                reference = pages[number - 1].indirect_reference  # pypdf's page has its ancestors' entries copied in
                page = reference.get_object() if reference is not None else None
                rotate = inherited(page, "/Rotate")
                angle = (int(rotate) + 2 ** 31) % 2 ** 32 - 2 ** 31 if isinstance(rotate, NumberObject) else 0  # C int
                media = inherited(page, "/MediaBox")
                media = box(media) if media is not None else [0.0] * 4
                crop_box = inherited(page, "/CropBox")
                if crop_box is not None:
                    crop = box(crop_box)
                    crop = [max(crop[0], media[0]), max(crop[1], media[1]), min(crop[2], media[2]),
                            min(crop[3], media[3])]
                    crop = [min(crop[0], crop[2]), min(crop[1], crop[3]), max(crop[0], crop[2]), max(crop[1], crop[3])]
                elif media[2] > 0 or media[3] > 0:
                    crop = media
                else:  # docling-parse's last resorts, the page's own boxes, or no page
                    crop = next((box(entry(page, key)) for key in ("/ArtBox", "/BleedBox", "/TrimBox")
                                 if entry(page, key) is not None), None)
                if crop is None:
                    raise ConversionError(f"page {number} has no page box; output not written")
                width, height = crop[2] - crop[0], crop[3] - crop[1]
                if not min(width, height) > 0:
                    raise ConversionError(f"page {number} has no area ({width:g} x {height:g} pt); output not written")
                phi = -math.pi * angle / 180.0  # docling-parse's turn, unless a whole one (utils/values.h)
                c, s = (1.0, 0.0) if angle % 360 == 0 else (math.cos(phi), math.sin(phi))
                # Its turn and translation round each corner within 2**-49 of the largest coordinate: 32 times that.
                slack = (4 * max(map(abs, crop + media)) + width + height) * 2.0 ** -44
                turned = sorted((abs(c * width - s * height), abs(s * width + c * height)))
                shortest, longest = turned[0] - slack, turned[1] - slack
                capped = options.scale if longest <= 0 else min(options.scale, options.max_size / longest)
                rendered = float(numpy.float32(capped))  # RenderConfig.scale is a float
                if shortest <= 0 or capped >= 1 - 0.5 / shortest:  # within half a pixel of 1: the 72 dpi render
                    rendered = max(rendered, 1.0)
                size = (height, width) if angle % 180 == 90 else (width, height)  # the canvas as displayed
                up = 1 + 2.0 ** -40  # over a double product's rounding
                renders[number] = [(math.ceil(size[0] * scale * up), math.ceil(size[1] * scale * up), 72 * scale)
                                   for scale in (1.0, rendered)]
        except (PyPdfError, DependencyError, IndexError, ValueError) as error:
            raise ConversionError(f"the PDF's page geometry could not be read ({error}); output not written") from error
    return renders


def engine_options(options: VlmConvertOptions) -> ApiVlmEngineOptions:
    engine = options.engine_options
    assert isinstance(engine, ApiVlmEngineOptions)  # vlm_options only builds API engines
    return engine


@dataclass(frozen=True)
class DocLangPage:
    """A single input, before Docling joins the documents and releases the rendered images."""
    blocks: list[dict]
    markdown: str
    text: str
    page_size: tuple[float, float]
    image_size: tuple[int, int] | None

    def evidence(self, crop_size: tuple[int, int] | None) -> dict:
        # Docling maps the model's grid to points. A crop's transform starts at its original pixels, even if
        # --max-image-size shrank the request. A whole page starts at the pixels actually sent to the server.
        size = crop_size or self.image_size
        if not size or not self.blocks:
            return {}  # no reliable boxes for the entire input: keep its printed text in one segment
        sx, sy = size[0] / self.page_size[0], size[1] / self.page_size[1]
        blocks = []
        for block in self.blocks:
            boxes = [[x * sx, y * sy, r * sx, b * sy] for x, y, r, b in block.get("boxes", [block["bbox"]])]
            blocks.append({**block, "bbox": boxes[0], **({"boxes": boxes} if len(boxes) > 1 else {})})
        return {"blocks": blocks, "image_bbox": [0, 0, *size]}


def pipeline_class(engine: BaseVlmEngine | None, doclang: dict[int, DocLangPage]) -> type[VlmPipeline]:
    """A VlmPipeline for one run. Docling builds pipelines from their options alone, so the engine is bound here."""

    class Pipeline(VlmPipeline):
        def __init__(self, pipeline_options: VlmPipelineOptions):
            super().__init__(pipeline_options)
            if engine is not None:
                stage = self.build_pipe[0]
                assert isinstance(stage, VlmConvertModel)
                stage.engine = engine

        def _initialize_page(self, conv_res: ConversionResult, page: Page) -> Page:
            page = super()._initialize_page(conv_res, page)
            options = self.pipeline_options.vlm_options
            if page.size is not None and options.max_size is not None:
                # Keep page.image at the inference render, cap included: Docling reads it for geometry
                # and the report saves it, and this avoids a second, uncapped render.
                page._default_image_scale = min(options.scale, options.max_size / max(page.size.as_tuple()))
            return page

        def _finalize_page_document(self, conv_res: ConversionResult, page: Page) -> DoclingDocument:
            document = super()._finalize_page_document(conv_res, page)
            if self._response_format() == ResponseFormat.DOCLANG and 1 in document.pages:
                # The Page lives in the result. Its number alone is ambiguous: every crop is page 1.
                # Check boxes before exporting. A page-number filter would drop unlocated text.
                # Include text printed inside a picture, but no model descriptions or classifications.
                image = page.image
                plain = PlainTextParams(layers=BLOCK_LAYERS, traverse_pictures=True,
                                        allowed_meta_names=set(), include_picture_classification=False)
                doclang[id(page)] = DocLangPage(
                    blocks=blocks_of(document, 1, ocr=True),
                    markdown=document.export_to_markdown(traverse_pictures=True, allowed_meta_names=set(),
                                                         include_picture_classification=False),
                    text=PlainTextDocSerializer(doc=document, params=plain).serialize().text,
                    page_size=document.pages[1].size.as_tuple(),
                    image_size=image.size if image is not None else None,
                )
            return document

    return Pipeline


@dataclass(frozen=True)
class Assembly:
    """One run's Docling converter and what was chosen for it."""
    options: VlmConvertOptions            # prompt, response format, allowance, render scale, image cap
    pipeline_options: VlmPipelineOptions
    converter: DocumentConverter
    input_format: InputFormat             # IMAGE for crops, PDF for whole pages
    doclang: dict[int, DocLangPage]

    @property
    def pipeline(self) -> VlmPipeline:
        """The pipeline Docling builds for this run; checks read its engine and its page-image override."""
        self.converter.initialize_pipeline(self.input_format)  # returns nothing; fills the converter's cache
        pipeline = next(iter(self.converter.initialized_pipelines.values()))  # one format, one pipeline
        assert isinstance(pipeline, VlmPipeline)
        return pipeline


def assemble(record: Model, *, url: str, crops: list[Crop] | None, max_image_size: int | None,
             max_output_tokens: int | None, stream: bool, keep_images: bool, emit: Emit, offset: int = 0) -> Assembly:
    """Docling's converter for one call. The render rule, stated once: crops go at their rendered size (tagged 72 dpi,
    1 px = 1 pt, scale 1.0) under a cap that defaults to the largest crop; whole pages at the spec's scale under a
    cap that defaults to WHOLE_PAGE_MAX_SIZE. A streamed call names its pages by the run's ordinal, after `offset`."""
    cap = max_image_size or (max(max(image.size) for _, _, image in crops) if crops else WHOLE_PAGE_MAX_SIZE)
    options = vlm_options(record, url, cap, max_output_tokens)
    if crops:
        options.scale = 1.0
    pipeline_options = VlmPipelineOptions(
        vlm_options=options, enable_remote_services=True, generate_page_images=keep_images,
        images_scale=options.scale,
    )
    engine = None
    if stream:
        engine = StreamingVlmEngine(enable_remote_services=True, options=engine_options(options), emit=emit,
                                    offset=offset)
    doclang: dict[int, DocLangPage] = {}
    pipeline = pipeline_class(engine, doclang)
    if crops:
        input_format = InputFormat.IMAGE
        option = ImageFormatOption(pipeline_cls=pipeline, pipeline_options=pipeline_options)
    else:
        input_format = InputFormat.PDF
        option = PdfFormatOption(pipeline_cls=pipeline, pipeline_options=pipeline_options)
    return Assembly(options, pipeline_options, DocumentConverter(format_options={input_format: option}), input_format,
                    doclang)


def page_records(results: list[ConversionResult], crops: list[Crop] | None, options: VlmConvertOptions,
                 offset: int = 0, doclang: dict[int, DocLangPage] | None = None) -> list[PageRecord]:
    """One record per Docling page, numbered across results (with cuts, every result is one region) by the run's
    ordinal: `offset` inputs came before this call's.

    A Markdown model's text is its Markdown, with an outer fence removed (Docling's Markdown parser would renumber
    lists, so the text is kept as generated). DocTags and DocLang documents are exported per page.
    """
    markdown_format = options.model_spec.response_format == ResponseFormat.MARKDOWN
    records: list[PageRecord] = []
    for index, result in enumerate(results):
        for page in result.pages:
            document_page = result.document.pages.get(page.page_no)
            image = document_page.image.pil_image if document_page and document_page.image else None
            prediction = page.predictions.vlm_response
            usage = (prediction.usage or {}) if prediction is not None else {}
            stop = prediction.stop_reason.value if prediction is not None else None
            payload = {"prediction": prediction.model_dump(mode="json") if prediction is not None else None}
            errors = [error.error_message for error in result.errors if error.page_no == page.page_no]
            if markdown_format:
                markdown = FENCE.sub(r"\1", prediction.text.strip()) if prediction is not None else ""
                text = markdown  # ponytail: the Markdown is the text until a reader needs the markers off
            elif options.model_spec.response_format == ResponseFormat.DOCLANG:
                single = doclang.pop(id(page), None) if doclang is not None else None
                if single is None:
                    markdown = text = ""
                    if not errors:
                        errors.append("Missing DocLang page for VLM input")
                else:
                    payload.update(single.evidence(crops[index][2].size if crops else None))
                    markdown, text = single.markdown, single.text
            else:
                markdown = result.document.export_to_markdown(page_no=page.page_no)
                text = result.document.export_to_text(page_no=page.page_no)
            if (options.model_spec.response_format == ResponseFormat.DOCLANG and prediction is not None
                    and (prediction.text.count("<doclang") > 1 or "<page_break" in prediction.text)):
                # Docling takes only the first fragment and renumbers every location as page 1.
                errors.append("Multiple DocLang pages for one input.")
            if not errors and stop == "length":
                errors = ["VLM output incomplete (stop_reason=length)."]
            ordinal = offset + len(records) + 1
            records.append(PageRecord(
                page=ordinal, region=region_info(crops[index]) if crops else None,
                # Docling's API path sends the image RGB-normalised and RGBA-encoded; the saved PNG reproduces that.
                image=image.convert("RGB").convert("RGBA") if image is not None else None,
                seconds=prediction.generation_time if prediction is not None and prediction.generation_time >= 0 else None,
                input_tokens=usage.get("prompt_tokens"), output_tokens=usage.get("completion_tokens"),
                stop=stop, capped=stop == "length",
                payload=payload,
                stats={"input_tokens": usage.get("prompt_tokens", "unavailable"),
                       "output_tokens": usage.get("completion_tokens", "unavailable"),
                       "stop": stop} if prediction is not None else {},
                markdown=markdown, text=text, incomplete=f"page {ordinal}: " + "; ".join(errors) if errors else None,
                source_page=None if crops else page.page_no,
            ))
    return records


def transcription_of(options: VlmConvertOptions, results: list[ConversionResult], crops: list[Crop] | None,
                     offset: int = 0, doclang: dict[int, DocLangPage] | None = None) -> Transcription:
    """The outcome of a Docling run: every page's errors on its record, the rest on the run."""
    errors = [error for result in results for error in result.errors]
    status = next((result.status.value for result in results if result.status != ConversionStatus.SUCCESS), "success")
    header = {
        "prompt": options.model_spec.prompt, "scale": options.scale, "max_size": options.max_size,
        "max_output_tokens": options.model_spec.max_new_tokens, "generation_params": engine_options(options).params,
        "errors": [error.model_dump(mode="json") for error in errors], "docling_status": status,
    }
    pages = page_records(results, crops, options, offset, doclang)
    stray = "; ".join(error.error_message for error in errors if not error.page_no)
    unattributed = None
    if status != "success":
        attributed = any(record.incomplete for record in pages)
        unattributed = f"{status}: {stray}" if stray else (None if attributed else status)
    return Transcription(header, pages, unattributed)


class DoclingVlm:
    """Transcriber over Docling's VLM pipeline and the OpenAI-compatible vLLM server at execution.url."""
    kind = "vlm"
    knobs = TRANSCRIBER_KNOBS[kind]

    def transcribe(self, execution: Execution, crops: list[Crop] | None, emit: Emit) -> Transcription:
        assert execution.model is not None and execution.url is not None  # resolve() gives a vlm execution both
        record = MODELS[execution.model]
        offset = execution.batch[0] - 1 if execution.batch else 0
        assembly = assemble(record, url=execution.url, crops=crops, max_image_size=execution.max_image_size,
                            max_output_tokens=execution.max_output_tokens, stream=execution.stream,
                            keep_images=execution.debug_dir is not None, emit=emit, offset=offset)
        if crops:
            emit({"type": "phase", "name": "vlm", "total": len(crops)})
            streams = [png_stream(f"{execution.pdf.stem}-p{page}-r{region.order}.png", image)
                       for page, region, image in crops]
            results = list(assembly.converter.convert_all(streams, raises_on_error=False))
            expected = [[1]] * len(crops)
        else:  # the PDF itself, this call's pages of it: Docling renders them under the cap
            pages = execution.pages
            if execution.batch:
                first = pages[0] if pages else 1
                pages = (first + offset, first + execution.batch[1] - 1)
            emit({"type": "phase", "name": "vlm", "total": pages[1] - pages[0] + 1 if pages else None})
            results = [assembly.converter.convert(execution.pdf, raises_on_error=False,
                                                  page_range=pages or DEFAULT_PAGE_RANGE)]
            first, last = pages or (1, results[0].input.page_count)
            expected = [list(range(first, last + 1))]
        # A broken stream can abort a whole batch. Docling reports the error but omits those pages.
        # Do not shift later records onto earlier inputs or hide the cause behind an ordinal assertion.
        if [[page.page_no for page in result.pages] for result in results] != expected:
            reasons = "; ".join(error.error_message for result in results for error in result.errors)
            raise ConversionError(reasons or "Docling did not return the requested VLM pages")
        emit({"type": "phase", "name": "export", "total": None})
        return transcription_of(assembly.options, results, crops, offset, assembly.doclang)
