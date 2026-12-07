from __future__ import annotations

from typing import Any

from kei_exp.kie.blocks import Span


def place(record: dict, path: tuple, value: Any) -> None:
    """Sets `value` at `path` inside `record`, creating the objects and list slots on the way."""
    target: Any = record
    for step, following in zip(path, (*path[1:], None), strict=True):
        if following is None:
            if isinstance(target, list):
                target.extend([None] * (step + 1 - len(target)))
            target[step] = value
            return
        container = [] if isinstance(following, int) else {}
        if isinstance(target, list):
            target.extend([None] * (step + 1 - len(target)))
            target[step] = target[step] if target[step] is not None else container
        else:
            target.setdefault(step, container)
        target = target[step]


def spans_json(spans: list[Span]) -> list[dict]:
    """Spans as the artifact writes them."""
    return [{"segment": span.segment_id, "start": span.start, "end": span.end} for span in spans]


def _raw(spans: list[Span], texts: dict) -> str:
    return "".join(texts[span.segment_id].text[span.start:span.end] for span in spans)


def _span_cell_id(span: Span, texts: dict) -> str | None:
    passage = texts.get(span.segment_id)
    if not passage or not passage.table:
        return None
    cells = [cell.cell_id for cell in passage.table.cells if cell.bbox_pt is not None
             and cell.start <= span.start < span.end <= cell.end]
    return cells[0] if len(cells) == 1 else None


def _alt_spans_json(spans: list[Span], texts: dict) -> list[dict]:
    out: list[dict] = []
    for span in spans:
        entry: dict[str, Any] = {"segment": span.segment_id, "start": span.start, "end": span.end}
        cell_id = _span_cell_id(span, texts)
        if cell_id is not None:
            entry["cell"] = cell_id
        out.append(entry)
    return out


def evidence_link(path: tuple, spans: list[Span], alternatives: list[list[Span]], texts: dict) -> dict:
    """The artifact's `evidence` entry for a value at `path`, accepted or, in the unified Catalog, a kept proposal's
    cited quote; `texts` maps segment IDs to passages."""
    first = texts[spans[0].segment_id]
    cells = [cell for cell in first.table.cells if cell.bbox_pt is not None
             and all(span.segment_id == first.id and cell.start <= span.start < span.end <= cell.end
                     for span in spans)] if first.table else []
    cell = cells[0] if len(cells) == 1 else None
    return {"path": list(path), "segment": first.id, "page": first.page,
            "bbox_pt": list(cell.bbox_pt if cell else first.bbox_pt), "cell": cell.cell_id if cell else None,
            "precision": "cell" if cell else first.precision, "spans": spans_json(spans),
            "alternatives": [_alt_spans_json(each, texts) for each in alternatives], "raw": _raw(spans, texts)}
