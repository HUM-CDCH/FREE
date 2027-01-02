"""Vision-first, line-anchored PDF indexing, deterministic grounding, and `M`-style extraction."""

from kei_exp.kie.vision.engine import (
    CallSpec,
    Done,
    ModelReply,
    VisionOptions,
    run_vision,
)
from kei_exp.kie.vision.ground import BoxGrounder, ground_document
from kei_exp.kie.vision.page_index import DocumentIndex, index_pdf
from kei_exp.kie.vision.prompt import (
    build_continue_prompt,
    build_extract_prompt,
    envelope_response_schema,
    target_data_schema,
)
from kei_exp.kie.vision.protocol import (
    BBox,
    BoxLink,
    BoxPt,
    ImageRef,
    PageIndex,
    ParsedRef,
    VisualLine,
    WordSpan,
)
from kei_exp.kie.vision.reply import ParsedEnvelope, parse_model_reply, parse_refs, printed_matches

__all__ = [
    "BBox",
    "BoxGrounder",
    "BoxLink",
    "BoxPt",
    "CallSpec",
    "DocumentIndex",
    "Done",
    "ImageRef",
    "ModelReply",
    "PageIndex",
    "ParsedEnvelope",
    "ParsedRef",
    "VisionOptions",
    "VisualLine",
    "WordSpan",
    "build_continue_prompt",
    "build_extract_prompt",
    "envelope_response_schema",
    "ground_document",
    "index_pdf",
    "parse_model_reply",
    "parse_refs",
    "printed_matches",
    "run_vision",
    "target_data_schema",
]
