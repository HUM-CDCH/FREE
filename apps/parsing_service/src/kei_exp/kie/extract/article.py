"""Article: the document-scope extraction, one document-level object that may contain arrays.

`extract` is the Article implementation: the document's one root read in each of its value contexts (the complete
source by default, bounded parts with `options.article.context` or when the whole source does not fit one call),
assembled by `contexts.assemble_document` and resolved by `resolution.resolve`. Article checks evidence in the
relevant source contexts and publishes an artifact through `assembly.py`. Bounded contexts fit the document-value
request. Model calls go through `calls.complete`. Value prompts live in `stages.py` and grounding in `grounding.py`.
"""
from __future__ import annotations

import json
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path

from kei_exp.kie.extract.assembly import (ARTICLE_VERSION, GroundingResult, artifact, document_values, field_batches, ground_records,
                                          grounding_accounting, link_json)
from kei_exp.kie.extract.calls import TRUNCATED_REPLY, Call
from kei_exp.kie.extract.contexts import (GROUPING_VERSION, Context, assemble_document, halves, partition,
                                          sharing, value_disagreements)
from kei_exp.kie.extract.durable import Boundary, NeedsCall
from kei_exp.kie.extract.derived import derived_fields, without_derived
from kei_exp.kie.extract.grounding import record_scalars
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.method import REFERENCE, ArticleOptions, LimitedCounter
from kei_exp.kie.extract.models import Router, supports_source_batch
from kei_exp.kie.extract.rendering import RENDERING_VERSION, structured_source
from kei_exp.kie.extract.resolution import resolve
from kei_exp.kie.extract.routing import OVERFLOW_VERSION, value_origins
from kei_exp.kie.extract.spans import VERSION as SPAN_GROUNDING_VERSION
from kei_exp.kie.extract.schema import Schema, conform
from kei_exp.kie.extract.stages import (DOCUMENT_REPLY_TOKENS, REPLY_TOKENS, Issue, document_request, extract_record,
                                        record_request, leaves, validated_reading)
from kei_exp.kie.extract.tokens import BudgetUnavailable, TokenCounter, counters_for
from kei_exp.kie.passages import Evidence, Passage, text_of

# The one document identity's label, shown where a record's identity would be (grounding); no identity attribute.
DOCUMENT_LABEL = "the whole document"


class RootUnanswered(ValueError):
    """No value context returned a usable JSON object. Publishing an all-null root would read as a document that
    states nothing. The message starts `article_root_unanswered:`. A partial root can be published when at least
    one context answered, with a `call_failed` issue for each failed context."""


@dataclass
class Records:
    identities: list[dict]
    slices: list[tuple[list[Passage], dict]]
    calls: list[Call]
    issues: list[Issue]
    conflicts: list[dict]
    value_contexts: list[list[Context]]
    origins: list[list[dict]]
    disagreements: list[dict] = field(default_factory=list)
    item_segments: dict[tuple, set[str]] = field(default_factory=dict)


def _item_segments(root, groups, item_sources):
    """Primary passages of the readings that contributed each assembled list occurrence."""
    segments = {}
    primary = [{p.id for p in group.primary} for group in groups]

    def visit(value, path, inherited):
        if isinstance(value, dict):
            for name, child in value.items():
                visit(child, (*path, name), inherited)
        elif isinstance(value, list):
            for index, item in enumerate(value):
                place = (*path, index)
                # Nested lists stay inside their assembled item. A single reading owns all its items.
                origin = inherited
                if origin is None:
                    origin = {segment for source in item_sources[place] for segment in primary[source["unit"]]}
                segments[("records", 0, *place)] = origin
                visit(item, place, origin)

    visit(root, (), primary[0] if len(groups) == 1 else None)
    return segments


def _read_in(found, groups):
    """Each alternative's value and the segments of every context that read it, in source order."""
    return [{**entry, "alternatives": [{"value": alternative["value"], "segments": list(dict.fromkeys(
        p.id for index in alternative["readings"] for p in (*groups[index].overlap, *groups[index].primary)))}
        for alternative in entry["alternatives"]]} for entry in found]


def _combine_fields(readings):
    """Retain a single root and one ordered source partition even if only one field group needed halves."""
    from kei_exp.kie.extract.token_lineage import Reading
    if len(readings) == 1:
        return readings[0][1]
    parts = [part for _, part in readings]
    # The groups start with identical windows and may only refine them via contexts.halves.
    # A reading of an unsplit parent owns every one of its terminal windows.
    finest = {}
    for part in parts:
        for unit in part.value_contexts[0]:
            key = (unit.primary[0].page, unit.primary[0].index) if unit.primary else (0, 0)
            if key not in finest or len(unit.primary) < len(finest[key].primary):
                finest[key] = unit
    units = [finest[key] for key in sorted(finest)]
    owner = {p.id: i for i, unit in enumerate(units) for p in unit.primary}
    fields, sources, origins = {}, {}, []
    for part in parts:
        row = part.slices[0][1]
        fields.update(row)
        if isinstance(row, Reading):
            sources.update(row.sources)
        positions = [list(dict.fromkeys(owner[p.id] for p in unit.primary)) or [0] for unit in part.value_contexts[0]]
        for origin in part.origins[0]:
            locations = [{**s, "unit": i} for s in origin["sources"] for i in positions[s["unit"]]]
            origins.append({**origin, "sources": locations})
    lineage = any(isinstance(part.slices[0][1], Reading) for part in parts)
    root = Reading(fields, sources) if lineage else fields
    return Records(parts[0].identities, [(parts[0].slices[0][0], root)],
                   [c for part in parts for c in part.calls], [i for part in parts for i in part.issues],
                   [c for part in parts for c in part.conflicts], [units], [origins],
                   [d for part in parts for d in part.disagreements],
                   {path: ids for part in parts for path, ids in part.item_segments.items()})


def _typed_reading(answer: dict, nodes) -> tuple[dict, list[Issue]]:
    """Validate a context's reading of the document root before assembly."""
    return validated_reading(answer, nodes, record=0)


def _record_projection(passages, schema, windows, method):
    if windows:
        return windows.request(passages)
    source = structured_source(passages) if method.rendering == "structured" else text_of(passages)
    return record_request(source, schema)


def _record_batches(evidence, schema, windows, counter, method, contexts=None):
    """Preserve the accepted projection. Shrink the schema when shrinking the source cannot make a request fit."""
    if not method.document_overflow or len(schema.record_nodes) < 2:
        return [(schema, windows)]
    from kei_exp.kie.extract.premise_windows import PremiseWindows
    from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_fields

    def view(group):
        if group is schema or windows is None:
            return windows
        archive = archive_fields(group.record_nodes)
        if isinstance(windows, PremiseWindows):
            derived = {(n.name,): n for n in group.record_nodes if (n.name,) in windows.derived}
            if derived:
                return PremiseWindows(evidence, group, archive, derived)
        if archive:
            return ArchiveWindows(evidence, group, archive)

    def fits(passages, group, bounded=True):
        count = counter.request_tokens(*_record_projection(passages, group, view(group), method))
        return count + (max(REPLY_TOKENS, count) if bounded else REPLY_TOKENS) <= counter.context_tokens

    full = method.context == "full"
    empty = schema.model_copy(update={"nodes": []})
    if contexts is not None:
        # A whole passage can need a smaller group than the empty-window estimate.
        targets = [c.passages for c in contexts if not fits(c.passages, schema) and fits(c.passages, empty)]
    elif fits((), schema) or full and not fits(evidence.passages, empty, False):
        return [(schema, windows)]
    else:
        targets = [evidence.passages if full else ()]

    def all_fit(group):
        return all(fits(passages, group, not full) for passages in targets)

    return [(g, view(g)) for g, _ in field_batches(schema, schema.record_nodes, all_fit)]


def extract(run_dir: Path | None, evidence: Evidence, request, chat: Router, *, counter: dict | None = None,
            chunks: int = 1) -> dict:
    """The Article artifact for `request` (the validated `run.ExtractRequest`) over `evidence`.

    The result is exactly one record, the document's root (`run.dispatch` holds it to that); when no value context
    answered the root, `RootUnanswered` is raised before grounding instead. Both roles need a served context size:
    `counter` is one counter per role, by default the counter of each role's endpoint. `chunks` is not used: Article
    runs unsplit and publishes nothing itself; each answered value context is handed to the durable retained-result
    producer (`retained.saved_record`), its links with value marks placed from `run_dir`'s PDF (ADR 0031).
    `options.start_page` orders bounded value contexts, nearest first."""
    started = datetime.now(UTC).isoformat()
    clock = time.monotonic()
    schema = request.schema_
    options = request.options
    method = options.article
    contexts = [Context(evidence.passages)]
    if counter is None:
        counter = counters_for(chat)
    for role in ("fields", "reasoning"):
        if type(counter[role].context_tokens) is not int or counter[role].context_tokens <= 0:
            raise BudgetUnavailable(f"Article requires the {role} endpoint's context size")
    from kei_exp.kie.extract.retained import saved_record
    from kei_exp.kie.extract.value_mark import place_links

    first = None
    latest = None
    primary = []
    durable = getattr(chat, "runtime", None) is not None

    def retain(root, disagreements, segments, links=(), ranges=(), *, partial=False):
        if durable:
            placed = [link_json(link) for link in links]
            if partial:
                for link in placed:
                    link["partialRecord"] = True
            if placed:
                place_links(placed, evidence.passages, None if run_dir is None else run_dir / "input.pdf")
            saved_record(chat, root, "document", links=placed, primary=ranges, disagreements=disagreements,
                         item_segments=segments)

    batch_root = None
    batch_links, batch_calls, batch_issues = [], [], []
    batch = bool(schema.record_nodes) and supports_source_batch(method, chat.fields, chat.reasoning)
    from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_fields
    generated = derived_fields(schema.record_nodes) if supports_source_batch(method) else {}
    archive = archive_fields(schema.record_nodes) if batch and method.reading == "source_spans" else {}
    if batch and schema.document_nodes and method.document_overflow is None:
        # Document-sourced fields still read literal text and may need the bounded context plan.
        fields = counter["fields"]
        size = fields.request_tokens(*document_request(text_of(evidence.passages), schema))
        batch = size + DOCUMENT_REPLY_TOKENS <= fields.context_tokens
    full_premises = {} if generated and method.reading == "source_spans" else None
    if batch:
        from kei_exp.kie.extract.source_batch import read_source_batch
        batch_root, batch_links, batch_segments, batch_calls, batch_issues = read_source_batch(evidence, schema, chat, counter, archive=archive, premise_audit=full_premises)
        if batch_root is not None:
            # Literal array items in the body retain their full reading context. Bulk items have narrower sources.
            batch_segments = _item_segments(batch_root, contexts, {}) | batch_segments
            if durable:
                retain(batch_root, [], batch_segments, batch_links, _primary_ranges(evidence.passages))

    windows = None
    premise_windows = None
    scalar_derived = {path: node for path, node in generated.items() if len(path) == 1 and node.type not in ("object", "array")}
    if (batch and method.reading == "source_spans" and scalar_derived and batch_root is None and not batch_calls
            and not batch_issues and evidence.passages and not evidence.order_issues
            and not any(p.text.strip() for p in evidence.withheld)
            and all(p.status == "ok" for p in evidence.passages if p.text.strip())
            and not getattr(getattr(chat, "runtime", None), "historical_source_masked", False)):
        from kei_exp.kie.extract.premise_windows import PremiseWindows
        windows = premise_windows = PremiseWindows(evidence, schema, archive, scalar_derived)
    elif archive and batch_root is None:
        windows = ArchiveWindows(evidence, schema, archive)
    fallback = None
    batches = [(schema, windows)]
    if batch_root is None and method.context == "full":
        counted = counter["fields"].request_tokens(*_record_projection(evidence.passages, schema, windows, method))
        served = counter["fields"].context_tokens
        if counted + REPLY_TOKENS > served:
            batches = _record_batches(evidence, schema, windows, counter["fields"], method)
            if len(batches) > 1:
                counted = max(counter["fields"].request_tokens(*_record_projection(evidence.passages, group, view, method))
                              for group, view in batches)
        if counted + REPLY_TOKENS > served:
            # A document too long for one root call is read in bounded parts of the served context instead of failing.
            method = method.model_copy(update={"context": "bounded", "grouping": None,
                                               "context_tokens": min(served, counter["reasoning"].context_tokens)})
            fallback = Issue("context_fallback", f"the whole document's root request counts {counted} tokens, more "
                             f"than its {served}-token context leaves beside a {REPLY_TOKENS}-token reply; it is read "
                             f"in bounded parts of {method.context_tokens} tokens")
    if method.context == "bounded":
        counter = {role: LimitedCounter(each, method.context_tokens) for role, each in counter.items()}
        batches = _record_batches(evidence, schema, windows, counter["fields"], method)
        contexts = source_contexts(evidence.passages, schema, method, counter["fields"], windows, batches)
        batches = _record_batches(evidence, schema, windows, counter["fields"], method, contexts)
    from kei_exp.kie.extract.retained import plan_records
    plan_records(chat, "article-contexts", [context.dumped() for context in contexts])
    document, document_conflicts, calls, issues = document_values(evidence, contexts, schema, chat,
        counter=counter["fields"], method=method)
    if fallback is not None:
        issues.append(fallback)
    if len(batches) > 1:
        issues.append(Issue("record_fields_partitioned", f"Read record fields in {len(batches)} schema batches.", 0))
    issues += batch_issues
    if generated and batch_root is None and (not premise_windows or generated.keys() != scalar_derived.keys()):
        issues.append(Issue("derived_unavailable", "the literal fallback could not verify all derived fields", 0))

    early_excluded = {**archive, **scalar_derived} if premise_windows else archive

    def early_scalars(fields):
        return record_scalars(without_derived(fields, early_excluded) if windows else fields)

    def retained_context(*args):
        index, total, answered, failed, group, fields, root, disagreements, ok, context_calls, item_segments = args
        nonlocal first, latest
        if not ok:
            return
        ranges = _primary_ranges(group.primary)
        if total == 1 or method.grounding != "semantic":
            retain(root, disagreements, item_segments, ranges=ranges)
            return
        if group.primary and contexts[0].primary and group.primary[0].id == contexts[0].primary[0].id:
            first = (early_scalars(fields), group)
        # One aggregate per round: a late check must never republish an earlier window's smaller root.
        latest = (root, disagreements, item_segments)
        primary.extend(ranges)

    def first_support():
        if first is None or not first[0]:
            return GroundingResult()
        scalars, group = first
        return ground_records([(evidence.passages, scalars)], schema, chat, counter=counter["reasoning"],
            method=method, identities=[{"identity": {}, "label": DOCUMENT_LABEL}], contexts=[group],
            value_contexts=[[group]], origins=[value_origins([scalars], scalars)], withheld=evidence.withheld)

    def matching(root, early):
        # The claim AND its attribution context must still be what the model verified.
        return early.links if first is not None and early_scalars(root) == first[0] else []

    readings = []
    if batch_root is not None:
        extracted = Records([_document_identity(evidence.passages)], [(list(evidence.passages), batch_root)],
            [], [], [], [contexts], [value_origins([batch_root], batch_root)], item_segments=batch_segments)
    else:
        try:
            waiting = False
            progress = len(batches) == 1 and (durable or method.grounding == "semantic")
            for group, view in batches:
                try:
                    part = document_root(evidence.passages, group, chat, counters=counter,
                        method=method, contexts=contexts, start_page=options.start_page, without_generated=generated,
                        windows=view, on_context=retained_context if progress else None)
                    readings.append((view, part))
                except NeedsCall:
                    waiting = True
            if waiting:
                raise NeedsCall()
            extracted = _combine_fields(readings)
        except (NeedsCall, Boundary):
            if durable and any(call.ok for _, part in readings for call in part.calls):
                done = _combine_fields(readings)
                retain(done.slices[0][1], done.disagreements, done.item_segments)
            if latest is not None:
                early = GroundingResult()
                try:
                    early = first_support()
                except NeedsCall:
                    pass  # The next reading and this check can now run together.
                finally:
                    # A pause can refuse the next call after a previous read already committed.
                    retain(*latest, matching(latest[0], early), primary, partial=True)
            raise
    try:
        early = first_support()
    except (NeedsCall, Boundary):
        if latest is not None:
            retain(*latest, ranges=primary)
        raise
    if extracted.calls and not any(call.ok for call in extracted.calls):
        raise RootUnanswered(f"article_root_unanswered: none of the {len(extracted.value_contexts[0])} value "
                             f"context(s) answered the document's root; the last call failed: "
                             f"{extracted.calls[-1].error}")
    if (batch_root is None and not generated and extracted.calls
            and all(c.ok or c.recovered for c in extracted.calls)):
        # Every literal context answered, replacing the whole rejected source-batch read.
        batch_calls = [replace(c, recovered=True) if not c.ok else c for c in batch_calls]
    calls += batch_calls
    calls += extracted.calls
    issues += extracted.issues
    calls += early.calls
    root = extracted.slices[0][1]
    if windows:
        from kei_exp.kie.extract.premise_windows import PremiseWindows
        reports = []
        for view, part in readings:
            if view is None:
                continue
            units = part.value_contexts[0]
            batch_links.extend(view.links(part.origins[0], units))
            if isinstance(view, PremiseWindows):
                batch_links.extend(view.finish(root, units, chat, counter, calls, issues))
                reports.extend(view.audit(units)["fields"])
    accepted = [*batch_links, *matching(root, early)]
    grounded = list(accepted)
    reused = frozenset(link.path for link in grounded)
    checked_first = frozenset()
    if first is not None and early_scalars(root) == first[0]:
        incomplete = {issue.path for issue in early.issues}
        checked_first = frozenset(tuple(route["path"]) for route in early.routes
            if not route["supported"] and route["attempted"] == [0] and not route["refused"]
            and tuple(route["path"]) not in incomplete)
    value_contexts = extracted.value_contexts[0]
    if len(batches) > 1:
        primary = _primary_ranges(evidence.passages) if all(c.ok or c.recovered for c in extracted.calls) else []
    if len(value_contexts) > 1 or len(batches) > 1:
        retain(root, extracted.disagreements, extracted.item_segments, grounded, primary)
    try:
        support = ground_records(extracted.slices, schema, chat,
            counter=counter["reasoning"], method=method, identities=extracted.identities, contexts=value_contexts,
            value_contexts=extracted.value_contexts, origins=extracted.origins, withheld=evidence.withheld,
            resume=reused, checked_first=checked_first, on_batch=grounded.extend)
    except NeedsCall:
        if len(grounded) > len(batch_links):
            retain(root, extracted.disagreements, extracted.item_segments, grounded)
        raise
    if len(grounded) > len(batch_links):
        retain(root, extracted.disagreements, extracted.item_segments, grounded)
    links = [*accepted, *support.links]
    calls += support.calls
    issues += support.issues
    result = artifact(evidence, request, chat, started=started, clock=clock,
                      fields=[fields for _, fields in extracted.slices], document=document, links=links,
                      calls=calls, issues=issues)
    from kei_exp.kie.extract.token_lineage import reading_rows
    token_rows = reading_rows(extracted.slices[0][1], 0) + reading_rows(document, 0)
    if token_rows:
        result["reviewTokenSignals"] = token_rows
    if extracted.item_segments and getattr(chat, "runtime", None) is not None:
        # The durable planning step returns portable JSON to the final publisher.
        result["articleItemSegments"] = [[list(path), sorted(segments)] for path, segments in extracted.item_segments.items()]
    if extracted.disagreements:
        result["disagreements"] = extracted.disagreements
    result["article_version"] = ARTICLE_VERSION
    # Every claim once, apart from the issues each routed check raised (a claim refused in five contexts is one claim).
    all_paths = {("records", number, *path) for number, (_, fields) in enumerate(extracted.slices) for path, _ in leaves(fields)}
    all_paths.update(link.path for link in batch_links)  # independently supported derived booleans are claims too
    disagreeing = {("records", 0, *entry["names"]) for entry in extracted.disagreements}
    result["grounding"] = grounding_accounting(
        all_paths,
        {link.path for link in links}, support.issues, excluded={tuple(item["path"]): item["policy"] for item in support.skipped},
        disabled=method.grounding == "off", disagreeing=disagreeing)
    result["method_version"] = 1
    if premise_windows:
        result["premise_collection"] = {**premise_windows.audit([]), "fields": reports}
    elif full_premises is not None and batch_calls:
        if batch_root is None and not full_premises:
            full_premises = {path: {"index": 0, "state": "failed", "segments": []} for path in scalar_derived}
        result["premise_collection"] = {"version": 2, "mode": "full", "fields": [
            {"path": ["records", 0, *path], "windows": [report]} for path, report in full_premises.items()]}
    if batch_root is not None:
        result["source_batch_version"] = 2 if archive else 1
    result["contexts"] = [context.dumped() for context in value_contexts]
    result["value_contexts"] = [[context.dumped() for context in group] for group in extracted.value_contexts]
    result["quoted_support"] = support.proofs
    if method.grounding == "spans":
        result["span_grounding_version"] = SPAN_GROUNDING_VERSION
    if method.rendering is not None:
        result["rendering_version"] = RENDERING_VERSION
    if method.grouping is not None:
        result["grouping_version"] = GROUPING_VERSION
    if method.grounding_overflow is not None:
        result["grounding_overflow_version"] = OVERFLOW_VERSION
    result["conflicts"] = {"document": document_conflicts, "records": extracted.conflicts}
    result["completion"] = {
        "processing": all(call.ok or call.recovered for call in calls),
        "source_coverage": "attempted" if all(call.ok or call.recovered for call in calls if call.stage == "record")
        and not any(issue["code"] == "source_unread" for issue in result["issues"]) else "partial",
        "grounding": "disabled" if method.grounding == "off" else (
            "complete" if not result["ungrounded"] and not disagreeing else "partial"),
        "record_recall": "unmeasured", "document_fields": "unverified" if schema.document_nodes else "not_applicable"}
    if method.evidence_policy == "schema":
        eligible = all_paths - {tuple(item["path"]) for item in support.skipped}
        result["grounding_eligibility"] = {"all_record_leaves": len(all_paths),
            "eligible_record_leaves": len(eligible), "skipped": support.skipped}
        result["completion"]["eligible_grounding"] = (
            "partial" if disagreeing else "not_applicable" if not eligible else "complete" if eligible <= {link.path for link in links} else "partial")
    # Successful calls and linked returned fields cannot establish that every array item was found.
    result["complete"] = False
    return result


def _answered(attempts: Sequence[Call]) -> bool:
    """A value context answered when its final attempt did, as `calls.complete` judges a reply: a structured request the
    server refused before the attempt that answered stays in the context's calls, never makes it a failed context. A
    context that made no attempt answered nothing."""
    return bool(attempts) and attempts[-1].ok


def context_order(groups: Sequence[Context], start_page: int | None) -> list[int]:
    """Value contexts in the order they are called (service README, start_page): nearest `start_page` first (a
    context's distance is its nearest page's), a context without a page last, ties in source order; without a start
    page, source order. Answers are assembled in source order whatever this returns."""
    def distance(index: int) -> tuple[float, int]:
        pages = [passage.page for passage in groups[index].passages]
        return (0.0 if start_page is None else min((abs(page - start_page) for page in pages), default=float("inf")),
                index)
    return sorted(range(len(groups)), key=distance)


def _primary_ranges(passages):
    return [{"segment": p.id, "start": 0, "end": len(p.text)} for p in passages if p.text]


def _document_identity(passages):
    return {"identity": {}, "label": DOCUMENT_LABEL, "passages": [p.id for p in passages]}


def document_root(passages: Sequence[Passage], schema: Schema, chat: Chat, *, counters: dict,
                  method: ArticleOptions = REFERENCE,
                  contexts: list[Context] | None = None, start_page: int | None = None,
                  on_context: Callable[..., None] | None = None, without_generated=None, windows=None) -> Records:
    """The document's one root, from each of its value contexts, assembled; grounding belongs to the shared path.

    The document has one root. Each value context reads every record field in the supplied group
    under `stages.DOCUMENT`. With bounded contexts the source is partitioned (with its overlap) to fit
    that request. Invalid fields become null and invalid array members are dropped
    from the context's answer (`_typed_reading`). Several contexts' answers are
    assembled by `contexts.assemble_document`: every array item kept in context order, an equal item that contexts
    sharing an overlap passage both returned joined once (an `overlap_items_joined` issue), equal items from other
    contexts kept and named by a `possible_repeated_items` issue, a disagreeing scalar null with its conflict.
    A split source is then resolved over those assembled occurrences. With
    `on_context`, after each value context's call, the root assembled by `assemble_document` and conformed over the
    contexts answered so far is reported with its scalar conflicts and the number of those contexts whose call failed:
    the partial view's reading of the document before the last context answers."""
    structured = method.rendering == "structured"
    item = _document_identity(passages)
    issues: list[Issue] = []
    calls = []
    groups = contexts if contexts is not None else (
        source_contexts(passages, schema, method, counters["fields"]) if method.context == "bounded"
        else [Context(tuple(passages))])
    # A key orders a terminal reading by its original context and the halves of any truncated ancestors.
    # The initial request stays identical so Retry reuses a saved sibling's checkpoint.
    readings = {}
    calls_by_key = {}
    total = len(groups)

    def literal_fields(answer, nodes):
        fields, issues = _typed_reading(answer, nodes)
        return without_derived(fields, without_generated), issues

    def read(key, group):
        nonlocal total
        page = None if start_page is None else min((passage.page for passage in group.passages),
                                                   key=lambda page: abs(page - start_page), default=None)
        reader = literal_fields if without_generated else _typed_reading
        if windows:
            def reader(answer, nodes):
                expanded, issues = windows.materialize(answer, group)
                return (without_derived(expanded, without_generated) if without_generated else expanded), issues
        fields, attempts, problems = extract_record(group.passages, schema, chat, record=0,
            counter=counters["fields"], structured=structured,
            bounded_document=method.context == "bounded", page=page, read_fields=reader, request=windows.request(group.passages) if windows else None)
        calls_by_key[key] = attempts
        failures = [call for call in attempts if not call.ok and not call.recovered]
        if failures and not _answered(attempts) and all(
                call.stage == "record" and call.finish == "length" and call.error == TRUNCATED_REPLY for call in failures):
            children = halves(group, method.overlap_passages, method.grouping == "structural")
            if children:
                total += 1
                answered = [read((*key, side), children[side]) for side in context_order(children, start_page)]
                complete = all(answered)
                if complete:
                    calls_by_key[key] = [replace(call, recovered=True) if call in failures else call for call in attempts]
                return complete
        readings[key] = group, fields, attempts, problems
        if on_context is not None:
            done = [readings[place] for place in sorted(readings)]
            done_groups = [entry[0] for entry in done]
            candidates = [entry[1] for entry in done]
            done_sources = {}
            so_far, conflicts, _, _ = (assemble_document(candidates, sharing(done_groups), item_sources=done_sources)
                                       if len(done) != 1 else (fields, [], [], []))
            so_far = conform(so_far, schema.record_nodes)
            on_context(key[0], total, len(done), sum(not _answered(entry[2]) for entry in done), group, fields, so_far,
                       _read_in(value_disagreements(candidates, conflicts, schema.record_nodes), done_groups),
                       _answered(attempts), attempts, _item_segments(so_far, done_groups, done_sources))
        return _answered(attempts)

    for index in context_order(groups, start_page):
        read((index,), groups[index])
    for key in sorted(calls_by_key):
        calls += calls_by_key[key]
    done = [readings[key] for key in sorted(readings)]
    groups = [entry[0] for entry in done]
    candidates = [entry[1] for entry in done]
    for _, _, _, problems in done:
        issues += problems
    item_sources: dict[tuple, list[dict]] = {}
    root, contested, repeats, joined = (assemble_document(candidates, sharing(groups), item_sources=item_sources)
                                        if len(candidates) != 1
                                        else (candidates[0], [], [], []))
    if len(groups) > 1 and any(_answered(entry[2]) for entry in done):
        root, contested, repeats, joined, resolved, settled = resolve(
            candidates, groups, root, contested, repeats, joined, schema, chat, counters["reasoning"],
            item_sources=item_sources)
        calls += resolved
        issues += settled
    root = conform(root, schema.record_nodes)
    # A coerced value has no origin and is routed by value match and relevance.
    origins = [value_origins(candidates, root, strict=False,
                             item_sources=item_sources if len(candidates) != 1 else None)]
    from kei_exp.kie.extract.token_lineage import Reading, merged_reading, scalar_leaves
    if any(isinstance(candidate, Reading) for candidate in candidates):
        token_origins = value_origins(candidates, root, strict=False, item_sources=item_sources if len(candidates) > 1 else None,
                                      leaves_of=scalar_leaves)
        root = merged_reading(candidates, root, token_origins)
    issues += [Issue("conflicting_values", json.dumps(conflict, ensure_ascii=False), 0) for conflict in contested]
    issues += [Issue("possible_repeated_items", json.dumps(repeat, ensure_ascii=False), 0,
                     ("records", 0, *repeat["path"])) for repeat in repeats]
    issues += [Issue("overlap_items_joined", json.dumps(join, ensure_ascii=False), 0, ("records", 0, *join["path"]))
               for join in joined]
    return Records([item], [(list(passages), root)], calls, issues,
                   [{"record": 0, **conflict} for conflict in contested], [groups], origins,
                   _read_in(value_disagreements(candidates, contested, schema.record_nodes), groups),
                   _item_segments(root, groups, item_sources))




def source_contexts(passages: Sequence[Passage], schema: Schema, method: ArticleOptions,
                    counter: TokenCounter, windows=None, batches=None) -> list[Context]:
    def fits_batch(group, batch, view):
        counted = counter.request_tokens(*_record_projection(group, batch, view, method))
        return counted + max(REPLY_TOKENS, counted) <= counter.context_tokens

    readers = batches or [(schema, windows)]
    if len(readers) > 1:
        # An indivisible oversized field cannot force every sibling to read one passage at a time.
        readers = [(s, w) for s, w in readers if fits_batch((), s, w)]

    def fits(group):
        return all(fits_batch(group, s, w) for s, w in readers)
    return partition(passages, fits, overlap=method.overlap_passages,
                     structural=method.grouping == "structural") or [Context(())]
