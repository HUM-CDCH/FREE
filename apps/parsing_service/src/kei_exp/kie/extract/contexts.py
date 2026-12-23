"""Whole canonical passages with disjoint primary ownership and explicit optional overlap.

No passage text or table is cut. An indivisible oversized passage is returned as its own
unit, so the actual stage can refuse it and record the gap instead of silently dropping it.
"""
from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from decimal import Decimal
import re

from kei_exp.kie.extract.stages import normal, occurrences
from kei_exp.kie.extract.schema import Node
from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.passages import Passage

GROUPING_VERSION = 1
HEADINGS = {"Title", "SectionHeader"}
FURNITURE = {"PageHeader", "PageFooter"}


def repeated_section_headers(passages: Sequence[Passage]) -> frozenset[str]:
    """Repeated top/bottom-margin `SectionHeader` running banners after their first page.

    Constrained geometrically to top (<= 10%) or bottom (>= 90%) page margins with matching rounded `bbox_pt`
    and `page_height_pt`, and identical normalized non-empty text across >= 2 distinct pages. To avoid
    suppressing real record identifiers printed in a fixed top-margin slot, a group of `SectionHeader` copies
    without corroboration from a parser-labelled `PageHeader`/`PageFooter` at the same text and margin slot
    is suppressed only when no other heading text occupies that slot anywhere in the document and the copies
    appear on consecutive pages. Keeps the banner's first page visible while excluding later-page copies from
    discovery windows.
    """
    placements: dict[tuple, list[Passage]] = {}
    slot_texts: dict[tuple, set[str]] = {}
    for p in passages:
        if (p.label not in HEADINGS | FURNITURE
                or p.status != "ok" or p.precision != "segment" or p.table
                or not p.page_height_pt):
            continue
        printed = " ".join(p.text.split())
        if not printed:
            continue
        h = p.page_height_pt
        boxes = p.boxes_pt if p.boxes_pt else ((p.bbox_pt,) if p.bbox_pt else ())
        for box in boxes:
            _, top, _, bottom = box
            top_margin = 0 <= top < bottom <= h * 0.1
            bottom_margin = h * 0.9 <= top < bottom <= h
            if not (top_margin or bottom_margin):
                continue
            slot = (top_margin, tuple(round(point) for point in box), round(h))
            slot_texts.setdefault(slot, set()).add(printed)
            if not p.boxes_pt and p.label in {"SectionHeader", "PageHeader", "PageFooter"}:
                placements.setdefault((printed, slot), []).append(p)
    repeated: set[str] = set()
    for (printed, slot), copies in placements.items():
        pages = {p.page for p in copies}
        if len(pages) < 2:
            continue
        corroborated = any(p.label in FURNITURE for p in copies)
        consecutive = pages == set(range(min(pages), max(pages) + 1))
        if not corroborated and not (consecutive and len(slot_texts[slot]) == 1):
            continue
        first_page = min(pages)
        for p in copies:
            if p.label == "SectionHeader" and p.page > max(1, first_page):
                repeated.add(p.id)
    return frozenset(repeated)


@dataclass(frozen=True)
class Context:
    primary: tuple[Passage, ...]
    overlap: tuple[Passage, ...] = ()
    heading: Passage | None = None

    @property
    def passages(self) -> tuple[Passage, ...]:
        if self.heading is None:
            return self.overlap + self.primary
        shown = {p.id: p for p in (self.heading, *self.overlap, *self.primary)}
        return tuple(sorted(shown.values(), key=lambda p: (p.page, p.index)))

    def dumped(self) -> dict:
        return {"primary": [p.id for p in self.primary], "overlap": [p.id for p in self.overlap],
                **({"heading": self.heading.id} if self.heading is not None else {})}


def _structural_ends(passages: Sequence[Passage]) -> list[int]:
    """Indivisible neighbors from existing labels; no inferred table or heading hierarchy."""
    ends = set(range(1, len(passages) + 1))
    for index, passage in enumerate(passages):
        if passage.label in HEADINGS:
            end = index + 1
            while end < len(passages) and passages[end].label in FURNITURE | HEADINGS:
                end += 1
            ends.difference_update(range(index + 1, min(end + 1, len(passages))))
        if passage.label == "Table" or passage.table is not None:
            start, end = index, index + 1
            while start > 0 and passages[start - 1].label in FURNITURE | {"Caption", "Footnote"}:
                start -= 1
            while end < len(passages) and passages[end].label in FURNITURE | {"Caption", "Footnote"}:
                end += 1
            ends.difference_update(range(start + 1, end))
    return sorted(ends)


def halves(group: Context, overlap: int, structural: bool, *, carry_heading: bool = True) -> tuple[Context, ...]:
    """Two smaller reads of a truncated context, with the same structural boundaries and optional orientation."""
    primary = group.primary
    ends = _structural_ends(primary)[:-1] if structural else range(1, len(primary))
    if not ends:
        return ()
    middle = min(ends, key=lambda end: abs(2 * end - len(primary)))
    left = Context(primary[:middle], group.overlap, group.heading)
    heading = None
    if structural and carry_heading and primary[middle].label not in HEADINGS:
        heading = next((p for p in reversed(left.primary) if p.label in HEADINGS), group.heading)
    before = (*group.overlap, *left.primary)
    extra = before[-overlap:] if overlap else ()
    right = Context(primary[middle:], extra, heading)
    # A two-passage parent with overlap cannot be retried as the identical input.
    while extra and len(right.passages) >= len(group.passages):
        extra = extra[1:]
        right = Context(primary[middle:], extra, heading)
    return left, right


def partition(passages: Sequence[Passage], fits: Callable[[Sequence[Passage]], bool], *, overlap: int = 0,
              structural: bool = False, carry_heading: bool = True
              ) -> list[Context]:
    contexts = []
    ends = _structural_ends(passages) if structural else list(range(1, len(passages) + 1))
    heading = None
    start = 0
    while start < len(passages):
        if passages[start].label in HEADINGS:
            heading = None  # this unit owns its new heading
        candidates = [end for end in ends if end > start]
        def context(end, extra=()):
            return Context(tuple(passages[start:end]), extra, heading if (structural and carry_heading) else None)
        # Binary search avoids one tokenizer HTTP request per passage in a long document.
        low, high, end = 0, len(candidates) - 1, candidates[0]
        while low <= high:
            middle = (low + high) // 2
            if fits(context(candidates[middle]).passages):
                end, low = candidates[middle], middle + 1
            else:
                high = middle - 1
        if structural and end < len(passages):
            # Prefer a section boundary over leaving the next section half-read.
            boundaries = [i for i in candidates if i <= end and i < len(passages)
                          and passages[i].label in HEADINGS]
            if boundaries:
                end = boundaries[-1]
        extra = tuple(passages[max(0, start - overlap):start])
        while extra and not fits(context(end, extra).passages):
            extra = extra[1:]
        contexts.append(context(end, extra))
        if structural and carry_heading:
            for passage in passages[start:end]:
                if passage.label in HEADINGS:
                    heading = passage
        start = end
    return contexts


def printed_once_in(item, text: str) -> bool:
    """Whether `text` shows a list item as exactly one occurrence: every string and number of it printed as a bounded
    token (`stages.occurrences`: case and spacing aside, never inside a longer word or number), and at least one of them
    printed only once. A value printed twice there may be two occurrences, so it identifies neither; an item with no
    string or number never can be identified."""
    def scalars(value):
        if isinstance(value, dict):
            return [leaf for each in value.values() for leaf in scalars(each)]
        if isinstance(value, list):
            return [leaf for each in value for leaf in scalars(each)]
        return [value] if isinstance(value, str | int | float) and not isinstance(value, bool) else []
    counts = [occurrences(text, leaf) for leaf in scalars(item)]
    return bool(counts) and min(counts) > 0 and 1 in counts


def sharing(units: Sequence[Context]) -> Callable[[int, int, object], bool]:
    """Whether a list item two value contexts both returned can be one occurrence: they were shown a passage in common
    (an overlap passage beside another's primary; the repeated heading is orientation, not shared source) that prints
    it as exactly one occurrence."""
    owned = [{p.id: p for p in (*context.overlap, *context.primary)} for context in units]

    def shared(first: int, second: int, item) -> bool:
        common = sorted(owned[first].keys() & owned[second].keys())
        return bool(common) and printed_once_in(item, "\n".join(owned[first][id_].text for id_ in common))
    return shared


def scalar_key(value):
    """Compare numbers by the decimal value PostgreSQL reads from JSON. Keep other JSON types distinct."""
    if type(value) is float:
        return Decimal(str(value))
    return value if type(value) is int else canonical(value)


def _equal_key(value):
    """A hashable key equal exactly where `==` holds between two JSON values (1, 1.0 and True included)."""
    if isinstance(value, dict):
        return "object", frozenset((key, _equal_key(item)) for key, item in value.items())
    if isinstance(value, list):
        return "array", tuple(_equal_key(item) for item in value)
    return value


def assemble_document(values: Sequence[dict],
                      shared: Callable[[int, int, object], bool] = lambda first, second, item: False, *,
                      item_sources: dict[tuple, list[dict]] | None = None
                      ) -> tuple[dict, list[dict], list[dict], list[dict]]:
    """One document root from its readings' answers, in reading order: the root, its conflicts, the possible repeats
    and the joined overlap items. Every list occurrence is preserved unless joined through shared source.

    A list keeps every item one reading returned, equal ones included: they are separate occurrences. An item equal
    to one an earlier reading returned is that same occurrence only when the two readings were shown source in common
    that prints it as exactly one occurrence (`shared(first, second, item)`, by reading index): it joins it, one to
    one, and is named (`{"path", "contexts", "index"}` into the assembled list), since value-only replies cannot prove
    two equal items printed in shared source are not two occurrences. Equal items kept from different readings are named (`{"path", "contexts",
    "indices"}`) as possible repeats, never merged. Objects merge field by field; a missing or null contribution never
    erases another reading's value. Equal scalars are one value; different ones are null, with their conflict
    (`{"path", "candidates"}`). Order is reading order, then each reply's own order.
    When supplied, `item_sources` records each assembled list item's conformed reading and item path. Nested lists
    stay inside their whole item, so their original positions remain unchanged.
    """
    conflicts: list[dict] = []
    repeats: list[dict] = []
    joined: list[dict] = []
    if item_sources is not None:
        item_sources.clear()

    def combine(items, path):
        present = [(context, v) for context, v in items if v is not None]
        if not present:
            return None
        if all(isinstance(v, dict) for _, v in present):
            keys = dict.fromkeys(k for _, v in present for k in v)
            return {k: combine([(context, v.get(k)) for context, v in present], [*path, k]) for k in keys}
        if all(isinstance(v, list) for _, v in present):
            kept: list[tuple[int, object, list[int]]] = []  # origin, item, every reading that returned it
            equal: dict[object, list[int]] = {}  # the kept positions of each distinct item, in order
            for context, v in present:
                for position, item in enumerate(v):
                    places = equal.setdefault(_equal_key(item), [])
                    match = next((index for index in places if context not in (readers := kept[index][2])
                                  and any(shared(reader, context, item) for reader in readers)), None)
                    if match is None:
                        match = len(kept)
                        kept.append((context, item, [context]))
                        places.append(match)
                    else:
                        kept[match][2].append(context)
                    if item_sources is not None:
                        item_sources.setdefault((*path, match), []).append({"unit": context, "path": [*path, position]})
            joined.extend({"path": path, "contexts": readers, "index": index}
                          for index, (_, _, readers) in enumerate(kept) if len(readers) > 1)
            for indices in equal.values():
                sources = sorted({kept[index][0] for index in indices})
                if len(sources) > 1:
                    repeats.append({"path": path, "contexts": sources, "indices": indices})
            return [item for _, item, _ in kept]
        by_value = {}
        for _, value in present:
            by_value.setdefault(scalar_key(value), value)
        unique = list(by_value.values())
        if len(unique) == 1:
            return unique[0]
        conflicts.append({"path": path, "candidates": unique})
        return None

    return combine(list(enumerate(values)), []) or {}, conflicts, repeats, joined


def value_disagreements(readings: Sequence[dict], conflicts: Sequence[dict], nodes: Sequence[Node]) -> list[dict]:
    """Each nulled scalar's distinct readings (already typed, `article._typed_reading`), by child IDs and reading
    indices; never enter lists."""
    found = []
    for conflict in conflicts:
        node, ids, children = None, [], nodes
        for name in conflict["path"]:
            node = next((n for n in children if n.name == name), None)
            if node is None:
                break
            ids.append(node.id)
            children = node.children or []
        if node is None or node.type in ("object", "array"):
            continue
        groups = {}
        for index, reading in enumerate(readings):
            value = reading
            for name in conflict["path"]:
                value = value.get(name) if isinstance(value, dict) else None
            if value is not None:
                groups.setdefault(scalar_key(value), {"value": value, "readings": []})["readings"].append(index)
        found.append({"path": ids, "names": conflict["path"], "alternatives": list(groups.values())})
    return found


_CAMEL_BOUNDARY = re.compile(r"([a-z0-9])([A-Z])")
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_LOCALIZE_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "that", "this", "into", "onto", "are", "was", "were",
    "have", "has", "had", "not", "but", "any", "all", "one", "two", "per", "each", "only",
    "true", "false", "null", "none", "string", "number", "integer", "boolean", "date", "object",
    "array", "list", "item", "items", "field", "fields", "value", "values", "data", "info",
    "information", "name", "type", "text", "note", "notes", "format", "pattern", "allowed",
    "labels", "unsupported", "required", "must", "match", "range", "length", "characters",
    "exact", "when", "present", "document", "record", "source", "printed", "given", "stated",
})


def _split_identifier(name: str) -> str:
    return _CAMEL_BOUNDARY.sub(r"\1 \2", name).replace("_", " ").replace("-", " ").replace(".", " ")


def _node_search_terms(node: Node) -> tuple[list[str], set[str]]:
    """Deterministic normalized phrases and keywords for a schema node and its descendants."""
    phrases: list[str] = []
    keywords: set[str] = set()

    def collect(current: Node) -> None:
        ident = normal(_split_identifier(current.name))
        ident_tokens = [tok for tok in _TOKEN_RE.findall(ident) if len(tok) >= 3 and tok not in _LOCALIZE_STOPWORDS]
        if len(ident_tokens) >= 2:
            phrase = " ".join(ident_tokens)
            if len(phrase) >= 5:
                phrases.append(phrase)
        keywords.update(ident_tokens)
        raw_desc = current.instruction_description or ""
        if raw_desc:
            desc_norm = normal(_split_identifier(raw_desc))
            for tok in _TOKEN_RE.findall(desc_norm):
                if len(tok) >= 4 and tok not in _LOCALIZE_STOPWORDS:
                    keywords.add(tok)
        for choice in current.allowed_values or ():
            norm_choice = normal(choice)
            if len(norm_choice) >= 3 and norm_choice not in _LOCALIZE_STOPWORDS:
                if " " in norm_choice:
                    phrases.append(norm_choice)
                for tok in _TOKEN_RE.findall(norm_choice):
                    if len(tok) >= 3 and tok not in _LOCALIZE_STOPWORDS:
                        keywords.add(tok)
        for child in current.children or ():
            collect(child)

    collect(node)
    return list(dict.fromkeys(phrases)), keywords


def _has_token_or_phrase(haystack: str, needle: str) -> bool:
    if not haystack or not needle:
        return False
    if " " in needle:
        return needle in haystack
    return re.search(rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", haystack) is not None


def localize_node_contexts(
    nodes: Sequence[Node],
    contexts: Sequence[Context],
    all_passages: Sequence[Passage] | None = None,
) -> tuple[list[int], dict[str, set[int]], dict[str, set[int]]]:
    """Map top-level schema `nodes` to candidate context indices using headings and lexical term matches.

    Returns `(candidate_indices, strong_hits_by_node, any_hits_by_node)` where `candidate_indices` are the
    strongly-matching contexts (or all matching contexts if none qualify as strong). When localization cannot
    narrow (`candidate_indices` is empty or covers every context), callers should read all contexts.
    """
    if len(contexts) <= 1 or not nodes:
        all_idx = list(range(len(contexts)))
        return all_idx, {n.name: set(all_idx) for n in nodes}, {n.name: set(all_idx) for n in nodes}

    pos_by_id = {p.id: i for i, p in enumerate(all_passages)} if all_passages else {}
    heading_texts: list[str] = []
    body_texts: list[str] = []
    for ctx in contexts:
        headings = [p.text for p in ctx.passages if p.label in HEADINGS]
        if not headings and all_passages and ctx.primary and ctx.primary[0].id in pos_by_id:
            start_pos = pos_by_id[ctx.primary[0].id]
            for back in range(start_pos - 1, -1, -1):
                prev = all_passages[back]
                if prev.label in HEADINGS:
                    headings.append(prev.text)
                    break
        heading_texts.append(normal(" ".join(headings)))
        body_texts.append(normal(" ".join(p.text for p in ctx.passages)))

    node_terms = {node.name: _node_search_terms(node) for node in nodes}
    strong_hits: dict[str, set[int]] = {node.name: set() for node in nodes}
    any_hits: dict[str, set[int]] = {node.name: set() for node in nodes}

    for node in nodes:
        phrases, keywords = node_terms[node.name]
        if not phrases and not keywords:
            continue
        for idx in range(len(contexts)):
            h_text = heading_texts[idx]
            b_text = body_texts[idx]
            heading_hit = any(_has_token_or_phrase(h_text, term) for term in (*phrases, *keywords))
            phrase_hit = any(_has_token_or_phrase(b_text, phrase) for phrase in phrases)
            body_kw_hits = sum(1 for kw in keywords if _has_token_or_phrase(b_text, kw))
            if heading_hit or phrase_hit or body_kw_hits > 0:
                any_hits[node.name].add(idx)
            if heading_hit or phrase_hit or body_kw_hits >= 2 or (len(keywords) == 1 and body_kw_hits == 1):
                strong_hits[node.name].add(idx)

    strong_indices = sorted({idx for hits in strong_hits.values() for idx in hits})
    if not strong_indices:
        strong_indices = sorted({idx for hits in any_hits.values() for idx in hits})
    return strong_indices, strong_hits, any_hits
