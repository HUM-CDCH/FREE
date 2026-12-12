"""Article grounding techniques link extracted values to the passages that support them.

Every technique has one call shape: a record's passages, its fields, the schema and a chat, keyword-only
`record`, `counter`, `record_context`, `proofs`, `skip_paths` and `on_batch`, returning the record's links, the
model calls made and the issues found. `assembly.ground_records` obtains one technique through `technique` and calls it once
per verification group of each record; it does not know which technique it holds. A new grounding arm is a new
function of this shape and one more entry in `technique`.

`semantic` is the production reference: bounded grounding calls choose primary evidence each claim was shown,
or NONE. Article also asks, once for the claims of each list item or nested object, for the context attributing them
to that item, and keeps it on their links. A label outside the shown set links
nothing. Every claim is verified, even a value that occurs as a bounded token in exactly one passage: the same
string can belong to another field or another record, so a unique text hit is a candidate location (the matching
cells offered), never field evidence on its own. Every grounding batch also shows the
record's fields, so a claim batched apart from other claims still says whose it is. Article includes record identity,
uses a token counter and shows each claim beside the fields of the items enclosing it, not the whole record, so that
a document root with hundreds of list items can be checked in batches.
`quoted` also asks for an exact source quote and an attribution to this record, in batches of four claims, and
records each accepted quote in `proofs`. `spans` selects canonical ranges and reconstructs their quotes. `off` makes
no call and links nothing, leaving every value ungrounded. Unified Catalog builds its Evidence in `unified.py`.
"""
from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date
from decimal import Decimal
from typing import Any

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract.calls import Call, complete
from kei_exp.kie.extract.contexts import FURNITURE, HEADINGS
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.locate import (
    GROUPING, JOINERS, SIGNS, BlockText, _before, _bounded, _whole_number, forms, locate, normalise,
)
from kei_exp.kie.extract.method import GroundingChoice
from kei_exp.kie.extract.schema import Schema, describe
from kei_exp.kie.extract.stages import Issue, Link, _text, contains, leaves
from kei_exp.kie.extract.spans import SourceSpan, source_spans
from kei_exp.kie.extract.tokens import TokenCounter
from kei_exp.kie.passages import Passage
from kei_exp.pagefile import TableCell

_GROUNDING_RULES = ("Each claim names its field: the same string in an unrelated detail is not evidence. "
                    "For tables, use the column headers and the claim's sibling fields to select the correct row. "
                    "Prefer the individual cell supporting the value; row context alone is not evidence for "
                    "that cell's value. Never invent a label.")
QUOTED_GROUNDING = (
    "Ground every claim listed under \"### Claims\" in the passages listed under \"### Evidence\". "
    "Return a single JSON object keyed by claim label; each value is an object with keys label, quote, and attribution. "
    "The label identifies offered evidence; quote is an exact, case-sensitive substring of that candidate's "
    "text, preserving whitespace; attribution is true only if it supports this value for THIS record, "
    "including its preparation, conditions, row and column. A matching number for another subject is not "
    "support. When unsupported, use label NONE, an empty quote and attribution false. "
    "Do not paraphrase or normalize source text. Escape control characters in JSON strings, for example "
    "a source tab as \\t. " + _GROUNDING_RULES)
NONE = "NONE"
RECORD_GROUNDING = (
    'Ground every claim under "### Claims" in the offered evidence. The claims of a list item or object follow its '
    'group label. Return a single JSON object with a key for every group label and every '
    'claim label. Write it compactly, without spaces, indentation or line breaks between JSON tokens. The value of a '
    'claim is its primary evidence: the one evidence label that prints or directly supports the value in the meaning '
    'of its field, or NONE. The value of a group is an array of at most 2 evidence labels, possibly empty: only the '
    'evidence needed to attribute its claims to THIS list item or object, such as its heading, byline or '
    'affiliation marker, table header or condition; select the smallest complete set. Extracted sibling '
    'values are claims, not source evidence. A shared heading or qualification applies only within its scope; a '
    'later statement replaces an earlier value only when it changes the same field for this record. Attribute the '
    'value to the requested subject and relationship; do not transfer properties from related entities unless the '
    'source supports that attribution. Use NONE unless the evidence of the claim and of its group together establish '
    'both the value and its attribution. '
    + _GROUNDING_RULES)
SPAN_GROUNDING = (
    'Ground every claim under "### Claims" in the offered canonical source spans. Return one object per claim '
    'with "label" (exactly an offered evidence label or NONE) and "attribution" (a boolean). Select a span and set '
    'attribution true ONLY when its text, read with the supplied context, supports this field for the specified '
    'record and sibling attributes. A matching number or valid ID alone is insufficient. Use NONE and false '
    'when support is absent or uncertain. Do not return quote text; the server reconstructs it. All claim '
    'keys are required. Read adjacent ranges together; their boundaries are not semantic boundaries. '
    + _GROUNDING_RULES)


@dataclass(frozen=True)
class _Candidate:
    passage: Passage
    cell: TableCell | None = None

    @property
    def text(self) -> str:
        return self.cell.text if self.cell else self.passage.text

    def shown(self) -> str:
        if self.cell is None:
            return self.text.strip()
        return f"Cell {self.passage.id}/{self.cell.cell_id}: {self.text!r}"


def _grounding_evidence(labelled: Sequence[tuple[str, _Candidate | SourceSpan]], *,
                        context_rows: frozenset[tuple[str, int]] | set[tuple[str, int]] = frozenset(),
                        passages: dict[str, Passage] | None = None) -> str:
    """Selectable evidence, then shared table context. Each context cell is printed at most once.

    `context_rows` (passage id, row) are printed in the context too, with their tables (from `passages`): a list item's
    own row when no offered cell lies in it, so an offered section header can be placed against its item."""
    lines = [f"{label}: {candidate.shown()}" for label, candidate in labelled]
    tables: dict[str, Passage] = {}
    rows: dict[str, set[int]] = {}
    for _, candidate in labelled:
        if candidate.cell is not None:
            tables[candidate.passage.id] = candidate.passage
            rows.setdefault(candidate.passage.id, set()).add(candidate.cell.row)
    for identity, row in sorted(context_rows):
        tables.setdefault(identity, (passages or {})[identity])
        rows.setdefault(identity, set()).add(row)
    for identity, passage in tables.items():
        assert passage.table is not None
        if not any(candidate.cell is None and candidate.passage.id == identity for _, candidate in labelled):
            lines.append(f"Table {identity} full text (not selectable evidence labels):\n{passage.text.strip()}")
        lines.append(f"Table {identity} row/header context (not selectable evidence labels):")
        for cell in passage.table.cells:
            if cell.role in {"column_header", "row_section"} or any(
                    cell.row <= row < cell.row + cell.rowspan for row in rows[identity]):
                lines.append(f"{cell.cell_id} row={cell.row} column={cell.column} "
                             f"rowspan={cell.rowspan} colspan={cell.colspan} {cell.role}: {cell.text!r}")
    return "\n".join(lines)


def _candidates(passages: Sequence[Passage]) -> list[_Candidate]:
    candidates = []
    for passage in passages:
        candidates.append(_Candidate(passage))
        if passage.table:
            candidates.extend(_Candidate(passage, cell) for cell in passage.table.cells if cell.text.strip())
    return candidates


def _enclosing(fields: dict, path: tuple[str | int, ...]) -> list[str]:
    """The scalar fields of each object enclosing `path` below the record (a list item, a nested object), outermost
    first, named by its path: what tells this claim's item from another holding an equal value. Lists are not shown."""
    lines, node = [], fields
    for depth, step in enumerate(path[:-1]):
        node = node[step]
        if isinstance(node, dict):
            scalars = {key: value for key, value in node.items() if isinstance(value, (str, int, float, bool))}
            lines.append(f"Within {_item_path(path[:depth + 1])}: {json.dumps(scalars, ensure_ascii=False)}")
    return lines


def _enclosing_item(fields: dict, path: tuple[str | int, ...]) -> dict | None:
    """The list item directly holding the leaf at `path` (below the record), or None outside a list."""
    if len(path) < 3 or not isinstance(path[-2], int):
        return None
    node: Any = fields
    for step in path[:-1]:
        node = node[step]
    return node if isinstance(node, dict) else None


def _item_path(path: tuple[str | int, ...]) -> str:
    return "".join(f"[{step}]" if isinstance(step, int) else f".{step}" for step in path).lstrip(".")


def record_scalars(fields):
    """The record attribution context the verifier shows alongside every claim."""
    return {name: value for name, value in fields.items() if isinstance(value, (str, int, float, bool))}


def verify(passages: Sequence[Passage], fields: dict, schema: Schema, chat: Chat, *, record: int,
           counter: TokenCounter, record_context: str | None = None,
           quoted: bool = False, date_fields: frozenset[tuple[str, ...]] = frozenset(),
           proofs: list[dict] | None = None, span_ids: bool = False,
           skip_paths: frozenset[tuple[str | int, ...]] = frozenset(),
           on_batch: Callable[[Sequence[Link]], None] | None = None) -> tuple[
        list[Link], list[Call], list[Issue]]:
    """Ground claims in complete evidence, splitting claim batches to fit the served context.

    A request shows the record's own scalar fields once and, beside each claim, the scalar fields of every list item
    enclosing it, instead of the whole record: a request's size then depends on its claims and source, never on how
    many other items the record holds. A claim answers with its label alone; the context attributing a list item or
    nested object (at most two labels: with more the model listed its claims' own evidence) is asked once, before that
    item's claims, and a claim of the record itself has none. The reply is budgeted too (every label at its longest
    within the output reserve), and a failed call names each claim it held.

    Every batch retains coarse/non-verbatim support and matching cells. A claim is first offered its precise candidates:
    a selectable cell hides its table, and a list item's claim sees only its own row's cells. A claim that round leaves
    unsupported is asked once more with what the cells hid; the row filter, which predates this, stays hard.
    An oversized single claim stays ungrounded with a diagnostic; evidence is never truncated to fit.
    Every claim is verified by the model, a uniquely found value included. Every batch carries the record's fields,
    counted in its size, so splitting never separates a claim from its record. The request and its output reserve
    must fit the counter's model context.
    `on_batch`, when given, runs after each batch's reply with the links that batch made (Article retains them once
    the round has read every saved reply): none after a failed reply; a batch split or refused before any call has
    no reply and no call.
    Under durable planning a batch whose call is not answered yet (`NeedsCall`) does not end the round: the batches
    after it are independent of it, so they are captured in the same planning round and run beside it, and a reply
    already saved is read (and `on_batch` run) meanwhile; the round yields once every batch is captured or read. The
    fallback round is grouped from the whole precise round's unsupported claims, so it starts once they have all replied.
    Each link carries, from `_location`, the value's unique printing within the chosen Evidence when it can find one.
    """
    prefix: tuple[str | int, ...] = ("records", record)
    if quoted and span_ids:
        raise ValueError("choose quoted or span-ID verification, not both")
    bundled = not (span_ids or quoted)
    instruction = RECORD_GROUNDING if bundled else SPAN_GROUNDING if span_ids else QUOTED_GROUNDING
    if not passages:
        return [], [], [Issue("no_evidence", "the record has no passages to verify against", record)]
    links: list[Link] = []
    candidates = source_spans(passages) if span_ids else _candidates(passages)
    pending: list[tuple[tuple[str | int, ...], Any]] = []
    for path, value in leaves(fields):
        if (*prefix, *path) in skip_paths:
            continue
        pending.append(((*prefix, *path), value))
    if not pending:
        return links, [], []
    # Labels are local to this catalogue; saved proofs retain canonical source identities.
    labelled = {f"E{n}": candidate for n, candidate in enumerate(candidates, 1)}
    claims = {f"C{n}": claim for n, claim in enumerate(pending, 1)}
    calendars = {claim: _date_printings(value) for claim, (path, value) in claims.items()
                 if tuple(step for step in path[2:] if isinstance(step, str)) in date_fields
                 and isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value)} if date_fields else {}
    eligible = {claim: [label for label, candidate in labelled.items()
                        if candidate.cell is None or contains(candidate.text, value)
                        or (claim in calendars and _location(candidate, value, calendar=calendars[claim]))]
                for claim, (_, value) in claims.items()}
    # A list item's claim located to one row that no offered cell lies in: that row, printed as table context.
    context_rows: dict[str, set[tuple[str, int]]] = {}
    # Row eligibility depends on the source table and is independent of how record fields are rendered.
    if any(candidate.cell is not None for candidate in candidates):
        # A value printed in many table rows ("1", a brand name) offers every such cell; a list item's claim is offered
        # only the cells in the rows printing its item's most distinctive other value (the one in fewest rows: its own
        # row, by an article number), when there are any. A candidate location only: the model still decides support,
        # and an item without such a row keeps every cell.
        cells_of: dict[tuple[str, int], list[str]] = {}
        for candidate in candidates:
            if candidate.cell is not None:
                for row in range(candidate.cell.row, candidate.cell.row + candidate.cell.rowspan):
                    cells_of.setdefault((candidate.passage.id, row), []).append(candidate.text)
        row_text = {row: "\t".join(texts) for row, texts in cells_of.items()}
        rows_of = {label: {(c.passage.id, row) for row in range(c.cell.row, c.cell.row + c.cell.rowspan)}
                   for label, c in labelled.items() if c.cell is not None}
        for claim, (path, _) in claims.items():
            item = _enclosing_item(fields, path[2:])
            if item is None:
                continue
            others = [value for key, value in item.items() if key != path[-1]
                      and isinstance(value, (str, int, float)) and not isinstance(value, bool)]
            printing = [rows for rows in ({row for row, text in row_text.items() if contains(text, other)}
                                          for other in others) if rows]
            if not printing:
                continue
            best = min(printing, key=len)
            own = [label for label in eligible[claim] if label in rows_of and rows_of[label] & best]
            if own:
                eligible[claim] = [label for label in eligible[claim] if label not in rows_of] + own
            elif len(best) == 1:  # no offered cell shows the item's own row (a section header): print that row
                context_rows[claim] = best
    unfiltered = dict(eligible)  # the row filter predates the fallback below and stays hard
    # Prefer cells per claim, after row filtering, without removing other tables or prose support. A matching cell
    # need not support the claim (an entry number equal to a captioned value): what this hides is the claim's fallback.
    for claim, labels in eligible.items():
        cell_parents = {labelled[label].passage.id for label in labels if labelled[label].cell is not None}
        eligible[claim] = [label for label in labels
                           if labelled[label].cell is not None or labelled[label].passage.id not in cell_parents]
    fallback = {claim: labels for claim, labels in unfiltered.items() if set(labels) != set(eligible[claim])}
    retry: list[str] = []
    claim_ids = list(claims)
    # Quotes have substantially larger replies than labels; keep their output bounded too.
    batch_size = 4 if quoted else 32 if span_ids else len(claim_ids)
    batches = [claim_ids[n:n + batch_size] for n in range(0, len(claim_ids), batch_size)]
    # Include record fields in every batch so grouped claims retain their attribution context.
    identity = f"### Record identity\n{record_context}\n" if record_context else ""
    own = record_scalars(fields)
    record_fields = f"Record fields (lists are shown per claim): {json.dumps(own, ensure_ascii=False)}\n\n"
    calls: list[Call] = []
    issues: list[Issue] = []
    waiting = False  # a batch captured for the durable workflow to run: its reply is read next planning round
    while batches or retry:
        if not batches:  # the claims the precise round left unsupported, offered what it hid
            if waiting:  # grouped from every batch's reply: an unanswered one would regroup them, changing the calls
                break
            for claim in retry:
                eligible[claim] = fallback.pop(claim)
            batches, retry = [retry[n:n + batch_size] for n in range(0, len(retry), batch_size)], []
        batch = batches.pop(0)
        made_before = len(links)
        lines = []
        groups: dict[str, list[str]] = {}  # Article: the claims sharing a parent, whose attribution is asked once
        previous_parent = group = None
        for claim in batch:
            path, value = claims[claim]
            if path[:-1] != previous_parent:
                within = _enclosing(fields, path[2:])
                group = None
                if bundled and within:
                    groups[group := f"G{len(groups) + 1}"] = []
                    within[-1] = f"{group} {within[-1]}"
                lines += within
                previous_parent = path[:-1]
            if group:
                groups[group].append(claim)
            lines.append(f"{claim} ({describe(schema.record_nodes, path[2:])}): {_text(value)}")
        shown = {label for claim in batch for label in eligible[claim]}
        user = identity + record_fields + "### Claims\n" + "\n".join(lines) + "\n\n### Evidence\n" + _grounding_evidence(
            [(label, candidate) for label, candidate in labelled.items() if label in shown],
            context_rows={row for claim in batch for row in context_rows.get(claim, ())},
            passages={candidate.passage.id: candidate.passage for candidate in candidates})
        # The instruction states the reply's shape and the evidence lists the labels: constrained, not shown, since
        # showing every claim's label enum grew each request by claims x labels and halved batches.
        chosen = {claim: {"type": "string", "enum": [*eligible[claim], NONE]} for claim in batch}
        if quoted or span_ids:  # an object per claim: its label, what the technique adds, its attribution
            more = {"quote": {"type": "string", "maxLength": 500}} if quoted else {}
            chosen = {claim: {"type": "object", "properties": {"label": label, **more, "attribution": {"type": "boolean"}},
                              "required": ["label", *more, "attribution"], "additionalProperties": False}
                      for claim, label in chosen.items()}
        reserve = 2048
        if bundled:  # each group's attribution context, then its claims
            context = {"type": "array", "items": {"type": "string", "enum": [
                label for label in labelled if label in shown]}, "maxItems": 2}
            opening = {members[0]: group for group, members in groups.items()}
            chosen = {key: spec for claim, label in chosen.items()
                      for key, spec in ([(opening[claim], context)] if claim in opening else []) + [(claim, label)]}
            longest = max(shown, key=len, default=NONE)
            # A byte bound covers the whole reply, every label at its longest.
            reserve = max(reserve, len(json.dumps({key: [longest] * 2 if key in groups else max(
                [*eligible[key], NONE], key=len) for key in chosen}).encode("utf-8")))
        reply_schema = {"type": "object", "properties": chosen, "required": list(chosen),
                        "additionalProperties": False, "x-free-hidden": True}
        count = counter.request_tokens(instruction, user, reply_schema)
        if count + reserve > counter.context_tokens:
            if len(batch) > 1:
                middle = len(batch) // 2
                batches[0:0] = [batch[:middle], batch[middle:]]
            else:
                issues.append(Issue("grounding_exceeds_budget",
                                    f"{count} input + {reserve} output tokens exceed {counter.context_tokens}"
                                    "; complete evidence was not sent", record, claims[batch[0]][0]))
            continue
        try:
            answer, attempts = complete(chat, stage="grounding", record=record, system=instruction, user=user,
                                       schema=reply_schema, counter=counter, max_tokens=reserve)
        except NeedsCall:  # the batches after it do not depend on its reply: captured now, they run beside it
            waiting = True
            continue
        calls += attempts
        if not attempts[-1].ok:
            issues += [Issue("call_failed", attempts[-1].error or "grounding failed", record, claims[claim][0])
                       for claim in batch]
            if on_batch is not None:  # a reply that failed is a reply that made no links
                on_batch([])
            continue
        given = answer if isinstance(answer, dict) else {}
        attributed = {claim: given.get(group) for group, members in groups.items() for claim in members}
        for claim in batch:
            path, value = claims[claim]
            label = given.get(claim)
            context = ()
            if bundled:
                extra = attributed.get(claim, [])  # a claim of the record itself has no group
                if not isinstance(extra, list) or len(extra) > 2 or any(
                        not isinstance(each, str) or each not in shown for each in extra):
                    issues.append(Issue("missing_claim", f"{claim}: incomplete record evidence", record, path))
                    continue
                context = tuple({"segment": labelled[each].passage.id,
                                 "start": labelled[each].cell.start if labelled[each].cell else 0,
                                 "end": labelled[each].cell.end if labelled[each].cell else len(labelled[each].passage.text)}
                                for each in dict.fromkeys(extra) if each != label)
            if span_ids:
                candidate_reply = label if isinstance(label, dict) else {}
                label = candidate_reply.get("label")
                if label in eligible[claim] and candidate_reply.get("attribution") is not True:
                    if claim in fallback:
                        retry.append(claim)
                        continue
                    issues.append(Issue("unsupported_attribution", f"{claim}: source support was not attested", record, path))
                    continue
            if quoted:
                candidate_reply = label if isinstance(label, dict) else {}
                label = candidate_reply.get("label")
                if label in eligible[claim]:
                    quote = candidate_reply.get("quote")
                    if (candidate_reply.get("attribution") is not True or not isinstance(quote, str) or not quote.strip()
                            or len(quote) > 500
                            or quote not in labelled[label].text):
                        if claim in fallback:
                            retry.append(claim)
                            continue
                        issues.append(Issue("unsupported_quote", f"{claim}: missing attribution or source substring", record, path))
                        continue
            if label is None:
                issues.append(Issue("missing_claim", f"the model did not answer {claim}", record, path))
            elif label == NONE:
                if claim in fallback:
                    retry.append(claim)
                continue
            elif label not in eligible[claim]:
                issues.append(Issue("unknown_label", f"{claim} was linked to {label!r}, which was not offered", record, path))
            else:
                candidate = labelled[label]
                if bundled:  # the model's choice stays primary: a cell's table, or a split word's other half, is context
                    joined = [candidate.passage] if candidate.cell is not None else _word_break(passages, candidate.passage)
                    context += tuple(whole for whole in ({"segment": each.id, "start": 0, "end": len(each.text)}
                                                         for each in joined) if whole not in context)
                location = _location(candidate, value, calendar=calendars.get(claim))
                if claim in calendars and location is None:
                    if claim in fallback:
                        retry.append(claim)
                    else:
                        issues.append(Issue("normalized_date_unlocated", "no unambiguous supported printing of the ISO date",
                                            record, path))
                    continue
                links.append(_link(path, candidate, contains(candidate.text, value), "model", location, context))
                if quoted and proofs is not None:
                    proofs.append({"path": list(path), "segment": candidate.passage.id,
                                   "cell": candidate.cell.cell_id if candidate.cell else None,
                                   "quote": candidate_reply["quote"], "attribution": "model_attested"})
                elif span_ids and proofs is not None:
                    proofs.append({"path": list(path), "segment": candidate.passage.id,
                                   "cell": candidate.cell.cell_id if candidate.cell else None,
                                   "span": candidate.id, "start": candidate.start, "end": candidate.end,
                                   "quote": candidate.text, "attribution": "model_attested"})
        if on_batch is not None:
            on_batch(links[made_before:])
    if waiting:
        raise NeedsCall()
    return links, calls, issues


def _word_break(passages: Sequence[Passage], passage: Passage) -> list[Passage]:
    """The passages sharing a word a hyphen splits with `passage`, before or after it: `signifi-` ending one and
    `cantly` starting the next in lower case, on its page or the following, with only page headers and footers
    between. A heading is neither half. Text flow, not meaning: an unhyphenated page end joins nothing, since the next
    page may begin with another subject's text, while a hyphen that splits no word (`Rh-`, `pre-`) still attaches
    its neighbour, as context only."""
    # shortcut: only an ASCII hyphen marks a word break; add the other hyphen characters when a parser emits them.
    def splits(first: Passage, rest: Passage) -> bool:
        return (first.label not in HEADINGS and rest.label not in HEADINGS and rest.page <= first.page + 1
                and re.search(r"[^\W\d]-$", first.text.rstrip()) is not None and rest.text.lstrip()[:1].islower())
    content = [each for each in passages if each.label not in FURNITURE]
    if passage not in content:
        return []
    at = content.index(passage)
    return ([each for each in content[at - 1:at] if splits(each, passage)]
            + [each for each in content[at + 1:at + 2] if splits(passage, each)])


def _link(path: tuple[str | int, ...], candidate: _Candidate | SourceSpan, verbatim: bool, linked_by: str,
          location: dict | None = None, context: tuple[dict, ...] = ()) -> Link:
    passage, cell = candidate.passage, candidate.cell
    precise = cell is not None and cell.bbox_pt is not None
    return Link(path, passage.id, passage.page, cell.bbox_pt if precise else passage.bbox_pt,
                verbatim, linked_by, cell.cell_id if precise else None, "cell" if precise else passage.precision,
                location, context)


# A printed number: digits with decimal or thousands separators, perhaps a leading one (`.5`), never part of a word or
# of a longer number (`18` in `18.5mm` is neither a printing nor a whole token, nor `5` in `pH7.5`). A separator spaced
# by text extraction joins too (`0 . 02`, `0. 02`, but not the list `18, 20`), as `locate.spaced_join` reads it, and so
# do a slash between digits (`1/2`) and a grouping space or apostrophe before exactly three digits (`1 234`), as
# `locate._whole_number` reads them. An exponent is part of it: `1.8e1`, `1.8E+1`, `1.8×10^1`, `1.8 × 10¹`, and
# `1.8 × 10-1` or `1.8 × 101`, which may be a superscript text extraction lowered.
_SUPERSCRIPTS = "⁰¹²³⁴⁵⁶⁷⁸⁹"
_NUMBER = re.compile(
    r"(?<!\w)(?<!\d[.,])(?P<number>[.,]?\d+(?:(?:[.,%s]|\s+[.,]\s*|\.\s+|[%s](?=\d{3}(?!\d)))\d+)*)"
    r"(?P<exponent>[eE][+\-\u2212]?\d{1,3}|\s*[×xX·]\s*10(?:\s*\^\s*[+\-\u2212]?\d{1,3}|[⁺⁻]?[%s]{1,3}|[\-\u2212]?\d{1,3}))?"
    r"(?!\w|[.,]\d|\s+[.,]\s*\d|\.\s+\d)" % (JOINERS, GROUPING, _SUPERSCRIPTS))
_JOINED = re.compile(r"\s+[.,]\s*|\.\s+|[%s]|[%s]" % (JOINERS, GROUPING))
_POWER = re.compile(r"[eE]|\s*[×xX·]\s*10\s*\^?\s*")


def _scaled(readings: set[Decimal], exponent: str) -> set[Decimal]:
    """The readings of a mantissa times its exponent; `× 10-1` and `× 101` (a superscript lowered, or a product and a
    range) also read as their parts."""
    power = _POWER.sub("", exponent, count=1).translate(str.maketrans(_SUPERSCRIPTS + "⁺⁻\u2212", "0123456789+--"))
    scaled = {reading.scaleb(int(power)) for reading in readings}
    if re.fullmatch(r"\s*[×xX·]\s*10[\-\u2212]?\d+", exponent):
        scaled |= readings | {Decimal(part) for part in re.findall(r"\d+", exponent)}
    return scaled


def _whole_readings(number: str) -> set[Decimal]:
    """Values of the complete printing: a decimal, a thousands grouping, both, or neither."""
    separators, groups = re.findall("[.,]", number), re.split("[.,]", number)
    if not separators:
        return {Decimal(number)}
    grouped = 1 <= len(groups[0]) <= 3 and all(len(group) == 3 for group in groups[1:-1])
    if len(set(separators)) == 2:
        return ({Decimal("".join(groups[:-1]) + "." + groups[-1])}
                if grouped and separators.count(separators[-1]) == 1 else set())
    decimal = {Decimal(number.replace(",", "."))} if len(separators) == 1 else set()
    return decimal | ({Decimal("".join(groups))} if grouped and len(groups[-1]) == 3 else set())


def _readings(number: str) -> set[Decimal]:
    # The locator must also count components of a date or list as competing printings.
    return _whole_readings(number) or {Decimal(group) for group in re.split("[.,]", number) if group}


def parse_number_readings(raw: str) -> tuple[set[Decimal], bool]:
    """Interpret a selected whole token without promoting date components or joined numbers to unique values."""
    signed = raw.startswith(tuple(SIGNS + "+"))
    match = _NUMBER.fullmatch(raw[1:] if signed else raw)
    if not match or match["exponent"] or any(c in match["number"] for c in JOINERS):
        return set(), False
    number = match["number"]
    readings = _whole_readings(re.sub(r"[\s'\u2019]", "", number))
    if raw[0] in SIGNS:
        readings = {reading.copy_negate() for reading in readings}
    return readings, len(readings) == 1 and not _JOINED.search(number)


def date_field_paths(nodes, parent=(), policy="quoted"):
    """Schema paths of quoted date fields, including date arrays and inherited evidence policy."""
    for node in nodes:
        path = (*parent, node.name)
        effective = node.evidence_policy or policy
        if effective == "quoted" and (node.item_type or node.type) == "date" and node.allowed_values is None:
            yield path
        yield from date_field_paths(node.children or (), path, effective)


_MONTHS = ("January February March April May June July August September October November December".split(),
           "gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre".split())


def _date_printings(value: str) -> re.Pattern:
    """Spellings of a complete ISO day with an explicit month. Slash dates and two-digit years are ambiguous."""
    try:
        day = date.fromisoformat(value)
    except ValueError:
        return re.compile(r"(?!)")
    english, italian = (months[day.month - 1] for months in _MONTHS)
    number = f"0?{day.day}" if day.day < 10 else str(day.day)
    space = r"[ \u00a0\u202f]+"
    year = value[:4]
    return re.compile(rf"{value}|{number}{space}(?:{english}|{italian}){space}{year}|"
                      rf"{english}{space}{number},?{space}{year}", re.IGNORECASE)


def parse_supported_date(raw: str) -> str | None:
    """Normalize exactly the calendar spellings the Article locator can prove."""
    parts = raw.split()
    try:
        if len(parts) == 3:
            day, month, year = parts
            if day.isalpha():
                month, day = day, month.removesuffix(",")
            ordinal = next(i for names in _MONTHS for i, name in enumerate(names, 1)
                           if month.casefold() == name.casefold())
            parsed = date(int(year), ordinal, int(day))
        else:
            parsed = date.fromisoformat(raw)
    except (ValueError, StopIteration):
        return None
    iso = parsed.isoformat()
    return iso if _date_printings(iso).fullmatch(raw) else None


def _location(candidate: _Candidate | SourceSpan, value: Any, *, calendar: re.Pattern | None = None) -> dict | None:
    """Where `value` is printed in the candidate chosen, when it prints cleanly one or more times: the first printing's
    span and raw text, plus `alternatives` when printed `N >= 2` times, else None. A number counts every printing of its
    value (`18`, `18.0`, `18,0`, `18.00`), and every printing must have no other reading (`1,000`); a string is found as
    `locate` finds it, a string of digits only as a whole number (`18` never in `18.5`). The whole passage is searched,
    within the candidate's range, so the text around that range still bounds a token. A whole table is never located:
    its text holds the caption, which its box leaves out."""
    passage, text = candidate.passage, candidate.passage.text
    if candidate.cell is None and (passage.label == "Table" or passage.table is not None):
        return None
    low, high = ((candidate.start, candidate.end) if isinstance(candidate, SourceSpan) else
                 (candidate.cell.start, candidate.cell.end) if candidate.cell else (0, len(text)))
    hits: list[tuple[int, int]] = []
    if calendar is not None:
        hits = [match.span() for match in calendar.finditer(text, low, high) if _bounded(text, *match.span())]
        if not hits:
            return None
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        target, found = Decimal(repr(value)), []
        for match in _NUMBER.finditer(text):
            start, end, number, parts = match.start(), match.end(), match["number"], _JOINED.split(match["number"])
            # A joined number (`0 . 02`, `1/2`, `1 234`) may be one number or several: each reading is printed there,
            # none located on it; nor on an exponent form, whose span the text layer may not print.
            whole = "" if any(joiner in number for joiner in JOINERS) else re.sub(r"[\s'\u2019]", "", number)
            readings = (_readings(whole) if whole else set()).union(*map(_readings, parts))
            if match["exponent"]:
                readings = _scaled(readings, match["exponent"])
            sign = _before(text, start)
            prior = _before(text, sign)
            signed = sign >= 0 and text[sign] in SIGNS and (prior < 0 or not text[prior].isdigit())  # not a range
            if signed:
                start, readings = sign, {-reading for reading in readings}
            if low <= start and end <= high and target in readings:
                found.append((start, end, len(readings) == 1 and len(parts) == 1 and not match["exponent"]
                              and _bounded(text, start, end) and _whole_number(text, start, end, signed)))
        if not found or not all(ok for _, _, ok in found):
            return None
        hits = [(start, end) for start, end, _ in found]
    elif isinstance(value, str) and text:
        block = BlockText.of([(passage.id, text, Span(segment_id=passage.id, start=0, end=len(text)))])
        places = {(found[0].start, found[-1].end): found
                  for form in forms(value)
                  for found in locate(block, form, within=(low, high), numeric=bool(_NUMBER.fullmatch(value)))}
        if not places:
            return None
        ordered = [places[key] for key in sorted(places)]
        if not all(len(spans) == 1 and spans[0].segment_id == passage.id for spans in ordered):
            return None
        hits = [(spans[0].start, spans[0].end) for spans in ordered]
    else:
        return None
    if not all(0 <= s < e <= len(text) for s, e in hits) or any(a[1] > b[0] for a, b in zip(hits, hits[1:])):
        return None
    start, end = hits[0]
    cell_id = candidate.cell.cell_id if candidate.cell is not None and candidate.cell.bbox_pt is not None else None
    location: dict[str, Any] = {"spans": [{"segment": passage.id, "start": start, "end": end}], "raw": text[start:end]}
    if len(hits) > 1:
        location["alternatives"] = [
            [{"segment": passage.id, "start": s, "end": e, **({"cell": cell_id} if cell_id is not None else {})}]
            for s, e in hits[1:]
        ]
    return location


def running_footer_copies(passages: Sequence[Passage]) -> frozenset[str]:
    """Recover a mislabelled copy of a neighbouring page's labelled footer, even when split into lines."""
    pages: dict[int, list[Passage]] = {}
    for passage in passages:
        pages.setdefault(passage.page, []).append(passage)

    def in_footer_margin(passage: Passage) -> bool:
        _, top, _, bottom = passage.bbox_pt
        height = passage.page_height_pt
        return (height is not None and height * 0.9 <= top < bottom <= height
                and passage.status == "ok" and passage.precision == "segment"
                and passage.table is None and passage.boxes_pt is None)

    placements: dict[tuple[int, str], set[tuple[str, ...]]] = {}
    for reference in passages:
        if reference.label != "PageFooter" or not in_footer_margin(reference):
            continue
        printed = " ".join(reference.text.split())
        if not printed or printed.isdecimal():
            continue  # a standalone page number need not be a repeat
        x0, y0, x1, y1 = reference.bbox_pt
        for neighbour in (reference.page - 1, reference.page + 1):
            page = pages.get(neighbour, [])
            candidates: dict[int, str] = {}
            for index, passage in enumerate(page):
                left, top, right, bottom = passage.bbox_pt
                # Require the same area of the margin, allowing for scan alignment and the different segmentation.
                if (passage.label in {"Text", "text", "SectionHeader", "Title", "PageFooter"} and in_footer_margin(passage)
                        and x0 - 18 <= left < right <= x1 + 18 and y0 - 24 <= top < bottom <= y1 + 24):
                    candidates[index] = " ".join(passage.text.split())
            for start in candidates:
                remaining = printed
                end = start
                while part := candidates.get(end):
                    if remaining == part:
                        matched = tuple(page[index].id for index in range(start, end + 1))
                        placements.setdefault((neighbour, printed), set()).add(matched)
                        break
                    if not remaining.startswith(part + " "):
                        break
                    remaining = remaining[len(part) + 1:]
                    end += 1
    # A labelled footer can account for the repeat. A second placement, or different matching runs sharing a block,
    # leaves the uncertain blocks in the search.
    uses = Counter(segment for matches in placements.values() for match in matches for segment in match)
    known = {passage.id for passage in passages if passage.label == "PageFooter"}
    copies = set()
    for matches in placements.values():
        if len(matches) != 1:
            continue
        match, = matches
        if all(uses[segment] == 1 for segment in match):
            copies.update(match)
    return frozenset(copies - known)


def locate_continued_links(
    links: Sequence[Link], values: Mapping[tuple, Any], passages: Sequence[Passage], positions: Mapping[str, int],
    *, proofs: Sequence[dict] | None = None, footer_copies: frozenset[str] = frozenset(),
) -> list[Link]:
    # The span and quote techniques produce one proof per accepted claim. Semantic grounding chooses a whole passage.
    scoped = {tuple(proof["path"]): proof for proof in proofs} if proofs is not None else None
    return [_continued_link(link, values.get(link.path), passages, positions.get(link.segment), scoped, footer_copies)
            for link in links]


def _proof_range(proof: dict, anchor: Passage) -> list[tuple[int, int]]:
    if proof["segment"] != anchor.id:
        return []
    if "span" in proof:
        return [(proof["start"], proof["end"])]
    quote = proof["quote"]
    if not quote:
        return []
    ranges: list[tuple[int, int]] = []
    start = anchor.text.find(quote)
    while start >= 0:
        ranges.append((start, start + len(quote)))
        start = anchor.text.find(quote, start + len(quote))
    return ranges


def _continued_link(
    link: Link, value: Any, passages: Sequence[Passage], position: int | None, scoped: Mapping[tuple, dict] | None,
    footer_copies: frozenset[str],
) -> Link:
    """Refine the verifier's own anchor with the whole continued printing(s) through it."""
    if (link.verbatim or link.location is not None or link.linked_by != "model" or link.cell
            or link.precision != "segment" or position is None or not isinstance(value, str)
            or not value.strip() or _NUMBER.fullmatch(value)):
        return link

    def readable(passage: Passage) -> bool:
        return (passage.status == "ok" and passage.precision == "segment"
                and passage.table is None and passage.label != "Table")

    anchor = passages[position]
    if not readable(anchor) or anchor.label in FURNITURE:
        return link
    bounds = [(0, len(anchor.text))]
    if scoped is not None:
        proof = scoped.get(link.path)
        bounds = _proof_range(proof, anchor) if proof else []
        if not bounds:
            return link

    needle_length = len(normalise(value).text)

    def search(excluded: frozenset[str]) -> tuple[list[list[Span]], dict[str, str]]:
        def ignored(passage: Passage) -> bool:
            return passage.label in FURNITURE or passage.id in excluded

        def edge(step: int) -> int:
            # Bound by searchable characters, plus room for a word boundary. Joining blocks may drop a terminal hyphen.
            limit, at = needle_length + 1, position
            body_page = anchor.page
            while limit > 0 and 0 <= at + step < len(passages):
                neighbour = passages[at + step]
                if abs(neighbour.page - body_page) > 1 or not readable(neighbour):
                    break
                at += step
                if not ignored(neighbour):
                    body_page = neighbour.page
                    limit -= len(normalise(neighbour.text).text.removesuffix("-"))
            return at

        text = {p.id: p.text for p in passages[edge(-1):edge(1) + 1] if not ignored(p)}
        if len(text) < 2:
            return [], text
        block = BlockText.of([(segment, body, Span(segment_id=segment, start=0, end=len(body)))
                              for segment, body in text.items()])
        matches = [spans for spans in locate(block, value)
                   if any(span.segment_id == anchor.id and span.start < high and low < span.end
                          for span in spans for low, high in bounds)]
        return matches, text

    matches, text = search(frozenset())
    if not matches and footer_copies and anchor.id not in footer_copies:
        matches, text = search(footer_copies)
    if not matches or any(len(match) < 2 for match in matches):
        return link
    if any(s1.segment_id == s2.segment_id and s1.start < s2.end and s2.start < s1.end
           for i, a in enumerate(matches) for b in matches[i + 1:] for s1 in a for s2 in b):
        return link
    spans = matches[0]
    location: dict[str, Any] = {
        "spans": [{"segment": span.segment_id, "start": span.start, "end": span.end} for span in spans],
        "raw": "\n".join(text[span.segment_id][span.start:span.end] for span in spans),
    }
    if len(matches) > 1:
        location["alternatives"] = [
            [{"segment": span.segment_id, "start": span.start, "end": span.end} for span in match]
            for match in matches[1:]
        ]
    return replace(link, verbatim=True, location=location)


Grounding = Callable[..., tuple[list[Link], list[Call], list[Issue]]]


def semantic(passages: Sequence[Passage], fields: dict, schema: Schema, chat: Chat, *, record: int,
             counter: TokenCounter, record_context: str | None = None, date_fields: frozenset = frozenset(),
             proofs: list[dict] | None = None,
             skip_paths: frozenset[tuple[str | int, ...]] = frozenset(),
             on_batch: Callable[[Sequence[Link]], None] | None = None) -> tuple[
        list[Link], list[Call], list[Issue]]:
    """The production reference: primary evidence and, for Article, the context establishing record attribution."""
    return verify(passages, fields, schema, chat, record=record, counter=counter, date_fields=date_fields,
                  record_context=record_context, proofs=proofs, skip_paths=skip_paths, on_batch=on_batch)


def quoted(passages: Sequence[Passage], fields: dict, schema: Schema, chat: Chat, *, record: int,
           counter: TokenCounter, record_context: str | None = None,
           proofs: list[dict] | None = None,
           skip_paths: frozenset[tuple[str | int, ...]] = frozenset(),
           on_batch: Callable[[Sequence[Link]], None] | None = None) -> tuple[
        list[Link], list[Call], list[Issue]]:
    """A label, an exact source quote and an attribution per claim; accepted quotes are appended to `proofs`."""
    return verify(passages, fields, schema, chat, record=record, counter=counter,
                  record_context=record_context, quoted=True, proofs=proofs, skip_paths=skip_paths,
                  on_batch=on_batch)


def spans(passages: Sequence[Passage], fields: dict, schema: Schema, chat: Chat, *, record: int,
          counter: TokenCounter, record_context: str | None = None,
          proofs: list[dict] | None = None,
          skip_paths: frozenset[tuple[str | int, ...]] = frozenset(),
          on_batch: Callable[[Sequence[Link]], None] | None = None) -> tuple[
        list[Link], list[Call], list[Issue]]:
    """Canonical spans with reconstructed quotes and model-attested attribution."""
    return verify(passages, fields, schema, chat, record=record, counter=counter,
                  record_context=record_context, proofs=proofs, skip_paths=skip_paths, span_ids=True,
                  on_batch=on_batch)


def off(passages: Sequence[Passage], fields: dict, schema: Schema, chat: Chat, *, record: int,
        counter: TokenCounter, record_context: str | None = None,
        proofs: list[dict] | None = None,
        skip_paths: frozenset[tuple[str | int, ...]] = frozenset(),
        on_batch: Callable[[Sequence[Link]], None] | None = None) -> tuple[
        list[Link], list[Call], list[Issue]]:
    """No grounding: no call, no link, no issue; every value stays ungrounded."""
    return [], [], []


def technique(choice: GroundingChoice | None) -> Grounding:
    """The grounding function for an `ArticleOptions.grounding` choice; None, the production reference, is semantic."""
    return {None: semantic, "semantic": semantic, "quoted": quoted, "spans": spans, "off": off}[choice]
