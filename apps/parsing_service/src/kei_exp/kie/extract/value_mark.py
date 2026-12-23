"""Value marks (docs/adr/0031): where a linked value prints on its PDF page, one box per printed line inside its
Evidence Anchor's box, added to the link as `value_boxes_pt` (PDF points from the top-left of the displayed page, as
`bbox_pt` is, on the link's own page).

The one exception to "Extraction reads canonical results only": the run's own `input.pdf`, immutable and verified by
digest when the run was prepared, is read with pdfium to place a printing that canonical text already located, and for
nothing else. Nothing read from it changes a value, a link's anchor, a span or a status, and a missing or unreadable
PDF only leaves links without boxes.

A span counts code points of canonical text, which is not the PDF's (line joins, hyphens, ligatures, quotation
marks), so the value is found again among the characters under the anchor's box: never by searching for the value
alone, only where the value and its surroundings anchor the match. From the PDF's own characters a placement is
deterministic; one from the page image (`scan_mark`) also depends on a reading that may fail or run out of time, so a
later placement of the same link may differ, and a snapshot, whose identity digests its links, is then another one.
"""
from __future__ import annotations

import re
import time
import unicodedata
from bisect import bisect_left
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pypdfium2 as pdfium

from kei_exp._pdfium import pdfium_lock
from kei_exp.kie.passages import Passage

Box = tuple[float, float, float, float]

CONTEXT = 8           # folded characters of printed surroundings the match needs on each side of the value
UNDER_PT = 1.0        # a character is under an anchor box when its middle lies within this of the box
INSIDE_PT = 2.0       # every placed box lies within this of one of the anchor's boxes, or the link gets none
QUOTES = frozenset("'\"`´‘’‚‛“”„‟«»‹›")
# Two readers break and join lines differently; `passages.load` stores an undecodable NUL as U+FFFD.
DROPPED = frozenset("-\u2010\u2011\u2012\u2013\u2014\u2015\u2212\u00ad\x00\x02\ufffd")
SAME = str.maketrans({"⁄": "/", "•": "·"})
# A block the OCR model read is placed through the PDF's text layer, which nothing ties to the image: its page must be
# in register and its value's boxes on ink (`registration`, `on_ink`), judged on the page rendered at SCALE.
SCALE = 3             # pixels per point of the rendered page
INK = 150             # a grey value under this is ink
MIN_PX = 6            # a box less high cannot be judged
UPRIGHT = 0.75        # share of the ink within half a box height above and below that must lie inside the box
GAP_PX, GAP_SHARE = 3, 0.2  # a word gap is at least this many columns, or this share of the box height, wide
TOKEN_CHARS = 4       # a token that registers a page has at least this many characters
TOKENS = 200          # at most this many tokens are judged per page, chosen evenly
JUDGED = 20           # a page is judged on at least this many tokens
REGISTERED = 0.8      # share of judged tokens on ink that registers a page
SCAN_SECONDS = 120    # what one call may spend reading page images for words (`scan_mark`)
MAX_BOXES = 64        # combined value_boxes_pt + alternative_boxes_pt budget (Studio's contract)


def folded(chars: Iterable[str]) -> tuple[str, list[int]]:
    """The comparable spelling of a run of characters, and for each of its characters the index it came from: no
    white space, hyphens or NULs, ligatures unfolded (NFKC), one quotation mark."""
    out: list[str] = []
    owners: list[int] = []
    for index, char in enumerate(chars):
        for piece in unicodedata.normalize("NFKC", char.translate(SAME)):
            if piece.isspace() or piece in DROPPED:
                continue
            out.append("'" if piece in QUOTES else piece)
            owners.append(index)
    return "".join(out), owners


def value_boxes(text: str, start: int, end: int, characters: Sequence[tuple[str, Box]]) -> list[Box] | str:
    """One box per printed line for `text[start:end]` among `characters` (those under the anchor's box, in pdfium's
    order), or the reason there is none. Starting with CONTEXT folded characters on each side, the surroundings
    double until the match is unique or covers the whole text. In the latter case try each non-overlapping
    match. Where the text ends before the current context, nothing else may print on that side under the box."""
    return _match(*_printing(text, characters), start, end)


def _match(seg: str, seg_owner: list[int], hay: str, hay_owner: list[int], boxes: Sequence[Box], start: int,
           end: int) -> list[Box] | str:
    """`value_boxes` over texts already folded, so a page's every token is matched without folding it again."""
    lo, hi = bisect_left(seg_owner, start), bisect_left(seg_owner, end)
    if lo == hi:
        return "empty"
    context = CONTEXT
    while True:
        left, right = max(0, lo - context), min(len(seg), hi + context)
        needle = seg[left:right]
        at = hay.find(needle)
        if at < 0:
            return "not printed"
        if hay.find(needle, at + 1) < 0 or (left == 0 and right == len(seg)):
            break
        context *= 2
    hits: list[int] = []
    while at >= 0:
        hits.append(at)
        at = hay.find(needle, at + len(needle)) if left == 0 and right == len(seg) else -1
    placed: list[Box] = []
    for pos in hits:
        if (lo - left < context and pos != 0) or (right - hi < context and pos + len(needle) != len(hay)):
            continue
        first = pos + lo - left
        placed.extend(_lines(boxes[index] for index in sorted({hay_owner[i] for i in range(first, first + hi - lo)})))
    return placed if placed else "edge not anchored"


def _lines(boxes: Iterable[Box]) -> list[Box]:
    """The characters' boxes joined per printed line. A character joins the current line unless it goes back behind
    the line's left edge, or is further from it than half the taller height vertically or twice it horizontally: so
    a comma, a low quotation mark or an underscore stays on its line, and a wrapped line or a new column starts anew."""
    lines: list[list[float]] = []
    for x0, y0, x1, y1 in boxes:
        if lines:
            line = lines[-1]
            taller = max(y1 - y0, line[3] - line[1])
            if (x0 >= line[0] and max(y0, line[1]) - min(y1, line[3]) <= taller / 2
                    and x0 - line[2] <= 2 * taller):
                line[1:] = [min(line[1], y0), max(line[2], x1), max(line[3], y1)]
                continue
        lines.append([x0, y0, x1, y1])
    return [(x0, y0, x1, y1) for x0, y0, x1, y1 in lines]


def _under(characters: Sequence[tuple[str, Box]], anchors: Sequence[Box]) -> list[tuple[str, Box]]:
    """The characters whose middle lies in one of the anchor's boxes."""
    return [(char, box) for char, box in characters if any(
        x0 - UNDER_PT <= (box[0] + box[2]) / 2 <= x1 + UNDER_PT
        and y0 - UNDER_PT <= (box[1] + box[3]) / 2 <= y1 + UNDER_PT for x0, y0, x1, y1 in anchors)]


def _under_box(characters: Sequence[tuple[str, Box]], anchor: Box, xs: np.ndarray, ys: np.ndarray) \
        -> list[tuple[str, Box]]:
    """The same inclusive test as _under for one box, using centres in PDFium order."""
    x0, y0, x1, y1 = anchor
    inside = (x0 - UNDER_PT <= xs) & (xs <= x1 + UNDER_PT) & (y0 - UNDER_PT <= ys) & (ys <= y1 + UNDER_PT)
    return [characters[i] for i in np.flatnonzero(inside)]


def page_characters(document: pdfium.PdfDocument, number: int,
                    render: bool = False) -> tuple[list[tuple[str, Box]], np.ndarray | None] | None:
    """Every character pdfium reads on page `number` (1-based), painted or not (a scan's text layer is not), with its
    box in displayed top-left points, as `native_regions` measures it, and when `render` the page's grey image at
    SCALE pixels per point; None for a page whose rotation is not 0, whose boxes the rule was never measured on. The
    caller holds `pdfium_lock`."""
    page = document[number - 1]
    try:
        if page.get_rotation():
            return None
        textpage = page.get_textpage()
        try:
            x0, _y0, _x1, y1 = page.get_bbox()  # the displayed page in canvas space: MediaBox and CropBox
            characters = []
            for index in range(textpage.count_chars()):
                left, bottom, right, top = textpage.get_charbox(index)
                characters.append((chr(min(pdfium.raw.FPDFText_GetUnicode(textpage, index), 0x10FFFF)),
                                   (left - x0, y1 - top, right - x0, y1 - bottom)))
        finally:
            textpage.close()
        image = None
        if render:
            bitmap = page.render(scale=SCALE, grayscale=True)
            try:
                image = bitmap.to_numpy().copy()  # the bitmap's own buffer is freed with it
            finally:
                bitmap.close()
            image = image if image.ndim == 2 else image[:, :, 0]
        return characters, image
    finally:
        page.close()


def _gap_near(empty: np.ndarray, edge: int, reach: int, need: int) -> bool:
    """A run of at least `need` ink-free columns that touches [edge - reach, edge + reach]."""
    low, high = max(0, edge - reach), min(len(empty), edge + reach + 1)
    run = 0
    for column in range(max(0, low - need), min(len(empty), high + need)):
        run = run + 1 if empty[column] else 0
        if run >= need and column >= low and column - run + 1 <= high:
            return True
    return False


def on_ink(image: np.ndarray, box: Box, *, token: bool) -> bool | None:
    """Whether `box` sits on the page image's ink, or None when it is too small to judge: more than half its pixel
    columns hold ink, and UPRIGHT of the ink within half its height above and below lies inside it (a box half a line
    off fails). A whole `token` also needs a word gap at each side edge, which a box on another line's words lacks; a
    value need not, since it is not always a whole token."""
    x0, y0, x1, y1 = (round(value * SCALE) for value in box)
    height = y1 - y0
    if height < MIN_PX or x1 <= x0 or (token and x1 - x0 < 2 * height) or y0 < 0 or x0 < 0 \
            or y1 > image.shape[0] or x1 > image.shape[1]:
        return None
    columns = (image[y0:y1, :] < INK).sum(axis=0)
    around = int((image[max(0, y0 - height // 2):y1 + height // 2, x0:x1] < INK).sum())
    if not (float((columns[x0:x1] > 1).mean()) > 0.5 and around > 0
            and int((image[y0:y1, x0:x1] < INK).sum()) >= UPRIGHT * around):
        return False
    if not token:
        return True
    empty, need, reach = columns <= 1, max(GAP_PX, round(GAP_SHARE * height)), round(height / 2)
    return _gap_near(empty, x0, reach, need) and _gap_near(empty, x1, reach, need)


def registration(characters: Sequence[tuple[str, Box]], image: np.ndarray, passages: Iterable[Passage]) -> str | None:
    """None when the page's text layer is in register with its image, else why not. Every whitespace-delimited token
    of TOKEN_CHARS or more in the page's OCR-read block passages (tables aside) is placed by the rule; of those placed
    as one box, at most TOKENS chosen evenly are judged, and the page is registered when JUDGED or more were judged and
    REGISTERED of them are on ink. A text layer shifted against the image puts its boxes in the gaps between lines."""
    placed: list[Box] = []
    for passage in passages:
        under = _under(characters, passage.boxes_pt or (passage.bbox_pt,))
        seg, hay = folded(passage.text), folded(char for char, _ in under)
        boxes = [box for _, box in under]
        for token in re.finditer(rf"\S{{{TOKEN_CHARS},}}", passage.text):
            found = _match(*seg, *hay, boxes, token.start(), token.end())
            if not isinstance(found, str) and len(found) == 1:
                placed += found
    chosen = placed if len(placed) <= TOKENS else [placed[i * len(placed) // TOKENS] for i in range(TOKENS)]
    verdicts = [verdict for box in chosen if (verdict := on_ink(image, box, token=True)) is not None]
    if len(verdicts) < JUDGED:
        return "too few boxes to judge"
    return None if sum(verdicts) >= REGISTERED * len(verdicts) else "page not registered"


@dataclass
class _Part:
    segment: str
    page: int
    text: str
    spans: list[tuple[int, int]]
    anchors: list[Box]
    ocr: bool
    is_cell: bool
    is_primary_anchor: bool
    occurrence_index: int
    cell_id: str | None
    canonical_spans: list[dict]
    placed_boxes: list[list[float]] | None = None
    reason: str | None = None
    used_scan: bool = False


def _wanted(link: dict, passages: Mapping[str, Passage]) -> list[list[_Part]]:
    """Every occurrence (`spans` and `alternatives`) of a link a value mark is placed for (ADR 0031, "Which links"):
    a version 1 link's `location`, a version 2 link's `spans` (and `alternatives` if present), a version 3 link's
    `spans`/`alternatives` when its support is literal; never an `input`-precision link, a celled whole table, or a
    native uncelled table."""
    if link.get("precision") == "input":
        return []
    if link.get("location"):
        loc = link["location"]
        raw_occurrences = [loc["spans"], *(loc.get("alternatives") or ())]
    elif link.get("support", "literal") == "literal":  # version 2 links name no support: every one prints its value
        primary = link.get("spans")
        if not primary:
            return []
        raw_occurrences = [primary, *(link.get("alternatives") or ())]
    else:
        return []

    occurrences: list[list[_Part]] = []
    link_segment = link["segment"]
    link_cell = link.get("cell")
    for occ_index, occ_spans in enumerate(raw_occurrences):
        if not occ_spans:
            continue
        occ_canonical_spans = [{"segment": s["segment"], "start": s["start"], "end": s["end"]} for s in occ_spans]
        grouped: dict[tuple[str, str | None, bool], _Part] = {}
        valid = True
        for span in occ_spans:
            seg_id = span["segment"]
            passage = passages.get(seg_id)
            if passage is None or passage.precision == "input":
                valid = False
                break
            start, end = span["start"], span["end"]
            if link_cell:
                if occ_index == 0 and seg_id == link_segment:
                    cell = next((each for each in passage.table.cells if each.cell_id == link_cell), None) \
                        if passage.table else None
                    if cell is None or cell.bbox_pt is None or not cell.start <= start <= end <= cell.end:
                        valid = False
                        break
                    is_primary_anchor = True
                elif passage.table:
                    matching = [each for each in passage.table.cells
                                if each.bbox_pt is not None and each.start <= start <= end <= each.end]
                    if len(matching) != 1:
                        valid = False
                        break
                    cell = matching[0]
                    is_primary_anchor = seg_id == link_segment and cell.cell_id == link_cell
                elif passage.label == "Table" and not passage.ocr:
                    valid = False
                    break
                else:
                    if not 0 <= start <= end <= len(passage.text):
                        valid = False
                        break
                    cell = None
                    is_primary_anchor = False
            else:
                if passage.table is not None or (passage.label == "Table" and not passage.ocr) \
                        or not 0 <= start <= end <= len(passage.text):
                    valid = False
                    break
                cell = None
                is_primary_anchor = seg_id == link_segment

            if cell is not None:
                key = (seg_id, cell.cell_id, is_primary_anchor)
                part = grouped.get(key)
                if part is None:
                    part = _Part(seg_id, passage.page, cell.text, [], [cell.bbox_pt], passage.ocr, True,
                                 is_primary_anchor, occ_index, cell.cell_id, occ_canonical_spans)
                    grouped[key] = part
                part.spans.append((start - cell.start, end - cell.start))
            else:
                key = (seg_id, None, is_primary_anchor)
                part = grouped.get(key)
                if part is None:
                    part = _Part(seg_id, passage.page, passage.text, [],
                                 list(passage.boxes_pt or (passage.bbox_pt,)), passage.ocr, False,
                                 is_primary_anchor, occ_index, None, occ_canonical_spans)
                    grouped[key] = part
                part.spans.append((start, end))
        if valid and grouped:
            occurrences.append(list(grouped.values()))
    return occurrences


def place(wanted: tuple[str, list[tuple[int, int]], list[Box]], characters: Sequence[tuple[str, Box]],
          printing: tuple | None = None) -> list[list[float]] | str:
    """The value mark's boxes, rounded, when every span is placed and every box lies inside one of the anchor's
    boxes; otherwise the reason. `printing` is the anchor's `_printing`, when the caller has it."""
    text, spans, anchors = wanted[:3]
    if printing is None:
        printing = _printing(text, _under(characters, anchors))
    return _placed((_match(*printing, start, end) for start, end in spans), anchors)


def _printing(text: str, under: Sequence[tuple[str, Box]]) -> tuple[str, list[int], str, list[int], list[Box]]:
    """The canonical text and the characters under its anchor, folded once for every span `_match` places there."""
    return *folded(text), *folded(char for char, _ in under), [box for _, box in under]


def _placed(matches: Iterable[list[Box] | str], anchors: Sequence[Box]) -> list[list[float]] | str:
    boxes: list[Box] = []
    for found in matches:
        if isinstance(found, str):
            return found
        boxes += found
    rounded = [[round(value, 2) for value in box] for box in boxes]
    return rounded if _inside(rounded, anchors) else "outside anchor"


def _inside(boxes: Sequence[Sequence[float]], anchors: Sequence[Box]) -> bool:
    """Whether every box lies inside one of the anchor's boxes, within INSIDE_PT."""
    return all(any(x0 - INSIDE_PT <= a and y0 - INSIDE_PT <= b and c <= x1 + INSIDE_PT and d <= y1 + INSIDE_PT
                   for x0, y0, x1, y1 in anchors) for a, b, c, d in boxes)


def _place_group(parts: list[_Part], under: Sequence[tuple[str, Box]]) -> None:
    """Fold the canonical and printed text once for all spans sharing this anchor."""
    printing = _printing(parts[0].text, under)
    for part in parts:
        matches = (_match(*printing, start, end) for start, end in part.spans)
        placed = _placed(matches, part.anchors)
        if isinstance(placed, str):
            part.reason = placed
        else:
            part.placed_boxes = placed


def _place_native_page(parts: list[_Part], characters: Sequence[tuple[str, Box]]) -> None:
    """Group searches on one page. Publication still walks links and occurrences in their original order."""
    grouped: dict[tuple[str, tuple[Box, ...]], list[_Part]] = {}
    for part in parts:
        grouped.setdefault((part.text, tuple(map(tuple, part.anchors))), []).append(part)
    centres = None
    for (_, anchors), group in grouped.items():
        if len(grouped) == 1 or len(anchors) != 1:
            under = _under(characters, anchors)
        else:
            if centres is None:
                centres = (
                    np.fromiter(((b[0] + b[2]) / 2 for _, b in characters), dtype=np.float64, count=len(characters)),
                    np.fromiter(((b[1] + b[3]) / 2 for _, b in characters), dtype=np.float64, count=len(characters)),
                )
            under = _under_box(characters, anchors[0], *centres)
        _place_group(group, under)


def place_links(links: Iterable[dict], passages: Iterable[Passage], pdf: Path | None, *,
                desktop_deadline: float | None = None) -> Counter:
    """Places a value mark on every link of `links` it can, in place, from `pdf` (the run's `input.pdf`; None for a
    caller with no run directory). The PDF is opened once and read a page at a time, under the process-wide pdfium
    lock only while pdfium runs, for the pages the links cite. A page is rendered only where an OCR-read block is
    placed on it. A value on such a block is placed from the text layer only on a registered page and only where
    each of its boxes is on the image's ink, since the text layer may be shifted against the image.
    Where that places none, the block's own crop of the page image is read for its
    words (`scan_mark`), for at most SCAN_SECONDS a call; without the reader installed the link keeps what it had.
    Returns the counts the extraction logs: `spans` (links a mark is placed for), `placed`, `scan` (those of them
    placed from the page image), and every refusal by its reason: the page image's, as `scan: ...`, where it was
    read."""
    from kei_exp.kie.extract import scan_mark  # it builds on this module
    # The service budget covers the whole placement call, including gathering links.
    # Desktop shares a deadline across its round and only probes the reader for eligible crops.
    deadline = None
    if pdf is not None and desktop_deadline is None and scan_mark.available():
        deadline = time.monotonic() + SCAN_SECONDS
    passages = list(passages)
    by_id = {passage.id: passage for passage in passages}
    todo_links: list[tuple[dict, list[list[_Part]]]] = []
    pages: dict[int, list[_Part]] = {}
    for link in links:
        if (occurrences := _wanted(link, by_id)):
            todo_links.append((link, occurrences))
            for occ in occurrences:
                for part in occ:
                    pages.setdefault(part.page, []).append(part)
    # Native work can spend time needed by a later scan, even in a later call in the same Desktop round.
    ocr_pages = {number for number, parts in pages.items() if any(part.ocr for part in parts)}
    if pdf is not None and desktop_deadline is not None and any(
        part.ocr and not part.is_cell and len(part.anchors) == 1 for group in pages.values() for part in group
    ) and scan_mark.available(desktop=True):
        deadline = desktop_deadline
    counts = Counter(spans=len(todo_links), placed=0)
    document, length = None, 0
    try:
        if pages and pdf is not None:
            try:
                with pdfium_lock:
                    document = pdfium.PdfDocument(str(pdf))
                    length = len(document)
            except Exception:  # noqa: BLE001 - PDF errors must leave the extracted values intact
                document = None
        for number in sorted(pages):
            todo = pages[number]
            try:
                if document is None or not 1 <= number <= length:
                    raise ValueError(number)
                with pdfium_lock:
                    read = page_characters(document, number, render=number in ocr_pages)
            except Exception:  # noqa: BLE001 - isolate rendering errors to this page
                for part in todo:
                    part.reason = "pdf unreadable"
                continue
            if read is None:
                for part in todo:
                    part.reason = "rotated page"
                continue
            characters, image = read
            # Building the arrays costs more than a couple of individual searches on sparse pages.
            if not ocr_pages and desktop_deadline is None and len(todo) > 2:
                _place_native_page(todo, characters)
                continue
            registered: str | None | bool = False  # False until the page is judged
            scan = None if deadline is None or image is None else scan_mark.Page(
                image, deadline, desktop=desktop_deadline is not None)
            printings: dict[tuple, tuple] = {}  # a dense scanned block holds many values: read what it prints once
            for part in todo:
                anchor = part.text, tuple(map(tuple, part.anchors))
                if anchor not in printings:
                    printings[anchor] = _printing(part.text, _under(characters, part.anchors))
                reason = boxes = place((part.text, part.spans, part.anchors), characters, printings[anchor])
                used_scan = False
                if not isinstance(boxes, str):
                    reason = None
                    if part.ocr:
                        if registered is False:
                            registered = registration(characters, image, [
                                each for each in passages if each.page == number and each.ocr
                                and each.extent == "block" and each.label != "Table" and each.table is None])
                        reason = registered or next(
                            ("value box off the ink" for box in boxes if not on_ink(image, box, token=False)), None)
                # A block of one box the OCR model read, not a cell: the only crops the page image was measured on.
                if reason is not None and scan is not None and part.ocr and len(part.anchors) == 1 \
                        and not part.is_cell:
                    try:
                        boxes = scan.place(part.text, part.spans, part.anchors[0])
                    except Exception:  # noqa: BLE001 - a failed crop keeps the original block mark
                        boxes = "error"
                    if not isinstance(boxes, str) and not _inside(boxes, part.anchors):
                        boxes = "outside anchor"
                    reason = f"scan: {boxes}" if isinstance(boxes, str) else None
                    if reason is None:
                        used_scan = True
                part.reason = reason
                if reason is None:
                    part.placed_boxes = boxes
                    part.used_scan = used_scan
        for link, occurrences in todo_links:
            primary_boxes: list[list[float]] = []
            alt_groups: list[dict] = []
            total_boxes = 0
            any_scan = False
            any_timeout = False
            first_reason: str | None = None
            for occ in occurrences:
                if any(part.reason is not None for part in occ):
                    part_reason = next(part.reason for part in occ if part.reason is not None)
                    if part_reason == "scan: out of time":
                        any_timeout = True
                    first_reason = first_reason or part_reason
                    continue
                n_boxes = sum(len(part.placed_boxes or ()) for part in occ)
                if n_boxes == 0:
                    continue
                if total_boxes + n_boxes > MAX_BOXES:
                    first_reason = first_reason or "too many boxes"
                    continue
                total_boxes += n_boxes
                any_scan = any_scan or any(part.used_scan for part in occ)
                for part in occ:
                    assert part.placed_boxes is not None
                    if part.occurrence_index == 0 and part.is_primary_anchor:
                        primary_boxes.extend(part.placed_boxes)
                    else:
                        group: dict = {
                            "segment": part.segment,
                            "occurrence": part.occurrence_index,
                            "spans": part.canonical_spans,
                            "boxes_pt": part.placed_boxes,
                        }
                        if part.cell_id is not None:
                            group["cell"] = part.cell_id
                        alt_groups.append(group)
            if primary_boxes or alt_groups:
                if primary_boxes:
                    link["value_boxes_pt"] = primary_boxes
                if alt_groups:
                    link["alternative_boxes_pt"] = alt_groups
                if any_scan:
                    counts["scan"] += 1
                if any_timeout:
                    counts["scan: out of time"] += 1
                counts["placed"] += 1
            else:
                counts[first_reason or "not printed"] += 1
    finally:
        if document is not None:
            with pdfium_lock:
                document.close()
    return counts
