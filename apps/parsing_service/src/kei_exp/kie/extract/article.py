"""Article: the document-scope extraction, one document-level object that may contain arrays.

`extract` is the Article implementation: the document's one root read in each of its value contexts (the complete
source by default, bounded parts with `options.article.context`, when the whole source does not fit one call, or under
`batches_version=2` on `source_spans` when a non-derived document with >= 3 nonblank pages and > 6,144 source tokens
has no bulk `@rows` list and preflights into >= 2 feasible bounded windows), assembled by `contexts.assemble_document`
and resolved by `resolution.resolve`. Article checks evidence in the relevant source contexts and publishes an artifact
through `assembly.py`. Bounded record contexts fit the record-value request; document metadata is budgeted independently on `batches_version=2` and wholly masked sources (including after schema replacement removes record fields), while legacy unmasked runs keep their original document contexts. Model calls go through `calls.complete`. Value
prompts live in `stages.py` and grounding in `grounding.py`.
"""
from __future__ import annotations

import json
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path

from kei_exp.kie.extract.assembly import (ARTICLE_VERSION, GroundingResult, artifact, document_values, field_batches, ground_records,
                                          grounding_accounting, link_json, merge_projection)
from kei_exp.kie.extract.calls import TRUNCATED_REPLY, Call, GroundingDeadline
from kei_exp.kie.extract.contexts import (GROUPING_VERSION, Context, assemble_document, halves, localize_node_contexts,
                                          partition, sharing, value_disagreements)
from kei_exp.kie.extract.durable import Boundary, NeedsCall
from kei_exp.kie.extract.derived import derived_fields, without_derived
from kei_exp.kie.extract.grounding import record_scalars
from kei_exp.kie.extract.llm import Chat, NuExtractChat
from kei_exp.kie.extract.method import REFERENCE, ArticleOptions, LimitedCounter, stop_requested
from kei_exp.kie.extract.models import Router, supports_source_batch
from kei_exp.kie.extract.rendering import RENDERING_VERSION, SPATIAL_RENDERING_VERSION, spatial_source, structured_source
from kei_exp.kie.extract.resolution import resolve
from kei_exp.kie.extract.routing import OVERFLOW_VERSION, value_origins
from kei_exp.kie.extract.spans import VERSION as SPAN_GROUNDING_VERSION
from kei_exp.kie.extract.schema import Node, Schema, conform
from kei_exp.kie.extract.stages import (DOCUMENT_REPLY_TOKENS, REPLY_TOKENS, Issue, document_request, extract_record,
                                        record_request, leaves, validated_reading)
from kei_exp.kie.extract.tokens import BudgetUnavailable, TokenCounter, counters_for
from kei_exp.kie.passages import Evidence, Passage, text_of

# The one document identity's label, shown where a record's identity would be (grounding); no identity attribute.
DOCUMENT_LABEL = "the whole document"
# Multi-page `source_spans` documents larger than one bounded window's input half risk single-call recall collapse.
# Keep MULTIPAGE_RECALL_TOKENS == BOUNDED_RECALL_WINDOW_TOKENS // 2 so any triggered document splits into >= 2 windows.
MULTIPAGE_RECALL_MAX_PAGES = 2
BOUNDED_RECALL_WINDOW_TOKENS = 12288
MULTIPAGE_RECALL_TOKENS = BOUNDED_RECALL_WINDOW_TOKENS // 2
AUTO_BOUNDED_ARRAY_WINDOW_TOKENS = 12_288
ADAPTIVE_WAVE_SIZE = 8
ADAPTIVE_SHRINK_STREAK = 2


def _array_window(scheduler, default: int, overhead: int, served: int) -> int:
    """Optional local partition target. Leave half the usable input for evidence, never cap generation."""
    target = getattr(scheduler, "array_window_tokens", None)
    if target is None:
        return min(default, served)
    if type(target) is not int or not 2 * REPLY_TOKENS <= target <= default:
        raise ValueError("invalid local array window")
    return min(served, max(target, 4 * overhead))


def _has_array_node(nodes: Sequence[Node]) -> bool:
    """Return True when any node or nested child node in `nodes` has type `array`."""
    for node in nodes:
        if node.type == "array":
            return True
        if node.children and _has_array_node(node.children):
            return True
    return False


class RootUnanswered(ValueError):
    """No value context returned a usable JSON object. Publishing an all-null root would read as a document that
    states nothing. The message starts `article_root_unanswered:`. A partial root can be published when at least
    one context answered, with a `call_failed` issue for each failed context."""


class _DeadlineChat:
    """Wrap a Chat client to stop admitting new LLM calls once `should_stop` fires."""

    def __init__(self, inner: Chat, should_stop: Callable[[], bool]):
        self._inner = inner
        self._should_stop = should_stop

    def complete(self, *args, **kwargs):
        if stop_requested(self._should_stop):
            raise GroundingDeadline("deadline_partial")
        return self._inner.complete(*args, **kwargs)

    def __getattr__(self, name: str):
        return getattr(self._inner, name)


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


def _combine_fields(readings, schema=None):
    """Retain a single root and one ordered source partition even if only one field group needed halves."""
    from kei_exp.kie.extract.token_lineage import Reading
    if len(readings) == 1 and schema is None:
        return readings[0][1]
    parts = [part for _, part in readings]
    # Keep finest units while never dropping a coarser unit unless its entire primary passage set
    # is already covered by strictly finer units (prevents KeyError on partial/interrupted halves).
    raw_units = [unit for part in parts for unit in part.value_contexts[0]]
    by_ids: dict[tuple[str, ...], Context] = {}
    for unit in raw_units:
        ids = tuple(p.id for p in unit.primary)
        if ids not in by_ids:
            by_ids[ids] = unit
    ordered_candidates = sorted(
        by_ids.values(),
        key=lambda u: (len(u.primary), (u.primary[0].page, u.primary[0].index) if u.primary else (0, 0)),
    )
    kept_units: list[Context] = []
    covered_ids: set[str] = set()
    for unit in ordered_candidates:
        unit_ids = {p.id for p in unit.primary}
        if not unit_ids:
            if not kept_units:
                kept_units.append(unit)
            continue
        if not unit_ids <= covered_ids:
            kept_units.append(unit)
            covered_ids.update(unit_ids)
    units = sorted(kept_units, key=lambda u: (u.primary[0].page, u.primary[0].index) if u.primary else (0, 0))
    owner = {p.id: i for i, unit in enumerate(units) for p in unit.primary}
    fields, sources, origins = {}, {}, []
    for part in parts:
        row = part.slices[0][1]
        merge_projection(fields, row)
        if isinstance(row, Reading):
            sources.update(row.sources)
        positions = [
            list(dict.fromkeys(owner[p.id] for p in unit.primary if p.id in owner)) or [0]
            for unit in part.value_contexts[0]
        ]
        for origin in part.origins[0]:
            locations = [
                {**s, "unit": i}
                for s in origin["sources"]
                if s["unit"] < len(positions)
                for i in positions[s["unit"]]
            ]
            origins.append({**origin, "sources": locations})
    lineage = any(isinstance(part.slices[0][1], Reading) for part in parts)
    if schema is not None:
        # A failed or null projection can leave a populated ancestor missing some children.
        fields = conform(fields, [node for node in schema.record_nodes if node.name in fields])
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
    spatial = method.form_layout == "spatial"
    source = structured_source(passages) if method.rendering == "structured" else (
        spatial_source(passages) if spatial else text_of(passages)
    )
    return record_request(source, schema, spatial_forms=spatial)


def _record_batches(evidence, schema, windows, counter, method, contexts=None):
    """Preserve the accepted projection. Shrink the schema when shrinking the source cannot make a request fit."""
    split_objects = method.object_batches == "split"
    if not method.document_overflow or (len(schema.record_nodes) < 2 and not split_objects):
        return [(schema, windows)]
    from kei_exp.kie.extract.premise_windows import PremiseWindows
    from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_fields

    v2_spans = method.batches_version == 2 and method.reading == "source_spans"

    def view(group):
        if group is schema or windows is None:
            return windows
        archive = archive_fields(group.record_nodes)
        if isinstance(windows, PremiseWindows):
            derived = {(n.name,): n for n in group.record_nodes if (n.name,) in windows.derived}
            if derived:
                return PremiseWindows(evidence, group, archive, derived,
                                      value_only_prompt=v2_spans, allow_long_literal=v2_spans)
        if archive:
            return ArchiveWindows(evidence, group, archive,
                                  value_only_prompt=v2_spans, allow_long_literal=v2_spans)

    def fits(passages, group, bounded=True):
        count = counter.request_tokens(*_record_projection(passages, group, view(group), method))
        if split_objects:
            # When both dimensions overflow, give each half of the usable input. For an actual
            # batch, extract_record can spend everything left after the minimum reply reserve.
            capacity = counter.context_tokens - REPLY_TOKENS
            sizing = contexts is None and (not passages or group is empty)
            return count <= (capacity // 2 if sizing else capacity)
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

    return [(g, view(g)) for g, _ in field_batches(schema, schema.record_nodes, all_fit, split_objects=split_objects)]


def _recall_partition(evidence: Evidence, schema: Schema, method: ArticleOptions, counter: dict, windows,
                      context_cap: int, partition_limit: int) -> tuple[list[Context], bool] | None:
    """Preflight bounded recall contexts for `batches_version=2` before committing `article-contexts`.

    Returns `(contexts, structural_boundaries)` only when partitioning yields >= 2 contexts that each satisfy
    durable reply-reserve feasibility (`0 < max(REPLY_TOKENS, c) <= max(REPLY_TOKENS, context_cap - c)` and
    `c + max(REPLY_TOKENS, c) <= context_cap`). Falls back from section-boundary splitting to plain passage
    boundaries if a structural group is indivisible, and returns `None` when no feasible multi-window partition
    exists (retaining the feasible full-source batch read).
    """
    fields_counter = counter["fields"]
    window_counter = LimitedCounter(fields_counter, partition_limit)

    def feasible(groups: list[Context]) -> bool:
        if len(groups) < 2:
            return False
        for group in groups:
            counted = fields_counter.request_tokens(*_record_projection(group.passages, schema, windows, method))
            minimum = max(REPLY_TOKENS, counted)
            reserve = max(REPLY_TOKENS, context_cap - counted)
            if not (0 < minimum <= reserve and counted + minimum <= context_cap and counted + minimum <= partition_limit):
                return False
        return True

    for structural_boundaries in (True, False):
        groups = source_contexts(evidence.passages, schema, method, window_counter, windows,
                                 structural_boundaries=structural_boundaries)
        if feasible(groups):
            return groups, structural_boundaries
    return None


def _plan_document_contexts(
    evidence: Evidence,
    outstanding_schema: Schema,
    method: ArticleOptions,
    base_contexts: Sequence[Context],
    doc_counter: TokenCounter,
) -> tuple[list[Context], list[Call], Issue | None]:
    """Preflight `document_request` on `outstanding_schema` against `doc_counter` when `document_overflow` is absent.

    Keeps `base_contexts` unchanged when every context already fits beside `DOCUMENT_REPLY_TOKENS`; otherwise
    partitions whole passages against `doc_counter` and refuses indivisible oversized passages before capture.
    """
    served = doc_counter.context_tokens
    spatial_forms = method.form_layout == "spatial"

    def doc_count(passages_seq: Sequence[Passage]) -> int:
        group_source = (
            structured_source(passages_seq) if method.rendering == "structured" else (
                spatial_source(passages_seq) if spatial_forms else text_of(passages_seq)
            )
        )
        return doc_counter.request_tokens(*document_request(group_source, outstanding_schema, spatial_forms=spatial_forms))

    if base_contexts and all(doc_count(ctx.passages) + DOCUMENT_REPLY_TOKENS <= served for ctx in base_contexts):
        return list(base_contexts), [], None

    full_count = doc_count(evidence.passages)
    fallback_issue = Issue(
        "context_fallback",
        f"the whole document's metadata request counts {full_count} tokens, more "
        f"than its {served}-token context leaves beside a {DOCUMENT_REPLY_TOKENS}-token reply; it is read "
        f"in bounded parts of {served} tokens",
    )
    all_doc_contexts = partition(
        evidence.passages,
        lambda group: doc_count(group) + DOCUMENT_REPLY_TOKENS <= served,
        overlap=method.overlap_passages,
        structural=method.grouping == "structural",
    ) or [Context(())]
    admitted: list[Context] = []
    refused_calls: list[Call] = []
    for ctx in all_doc_contexts:
        c_tokens = doc_count(ctx.passages)
        if c_tokens + DOCUMENT_REPLY_TOKENS <= served:
            admitted.append(ctx)
        else:
            segments = ", ".join(p.id for p in ctx.primary)
            err = (
                f"Document fields at [{segments}]: {c_tokens} input + {DOCUMENT_REPLY_TOKENS} output tokens "
                f"exceed the served context {served}; complete source was not sent"
            )
            refused_calls.append(
                Call("document", None, None, None, 0, None, False, err, c_tokens, served, DOCUMENT_REPLY_TOKENS)
            )
    return admitted, refused_calls, fallback_issue


def extract(run_dir: Path | None, evidence: Evidence, request, chat: Router, *, counter: dict | None = None,
            chunks: int = 1, should_stop: Callable[[], bool] | None = None) -> dict:
    """The Article artifact for `request` (the validated `run.ExtractRequest`) over `evidence`.

    The result is exactly one record, the document's root (`run.dispatch` holds it to that); when no value context
    answered the root, `RootUnanswered` is raised before grounding instead. Both roles need a served context size:
    `counter` is one counter per role, by default the counter of each role's endpoint. `chunks` sets intra-document
    concurrency (`LocalCallScheduler` when `chunks > 1` in `run.dispatch`, plus parallel context/batch planning in
    `document_values` and `document_root`), while Article still produces a single document record (`retained.saved_record`),
    its links with value marks placed from `run_dir`'s PDF (ADR 0031).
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
    from kei_exp.kie.extract.retained import document_inputs, saved_record
    from kei_exp.kie.extract.value_mark import place_links

    outstanding_doc_schema, carried_doc_fields = document_inputs(chat, schema)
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
    # Preserve `source_spans` v2 (`read_source_batch`, `archive`, `derived`) even under `form_layout="spatial"`.
    batch = bool(schema.record_nodes) and supports_source_batch(method, chat.fields, chat.reasoning)
    from kei_exp.kie.extract.source_batch import (ArchiveWindows, archive_fields, list_shapes, repeated_rows,
                                              select_regular_array_tables)
    from kei_exp.kie.extract.source_tools import SourceTools
    generated = derived_fields(schema.record_nodes) if supports_source_batch(method) else {}
    archive = archive_fields(schema.record_nodes) if batch and method.reading == "source_spans" else {}
    v2_batches = method.batches_version == 2
    v2_spans = v2_batches and method.reading == "source_spans"
    all_source_masked = bool(not evidence.passages and evidence.canonical_passages)
    use_canonical_doc = bool(evidence.canonical_passages) and (v2_batches or all_source_masked)
    doc_evidence = replace(evidence, passages=evidence.canonical_passages) if use_canonical_doc else evidence
    all_records_masked = bool(schema.record_nodes and all_source_masked)
    if all_source_masked:
        batch = False
    if batch and not v2_batches and schema.document_nodes and method.document_overflow is None:
        # Historical (v1/omitted) batch eligibility sizes the complete document schema, preserving baseline replay.
        fields = counter["fields"]
        size = fields.request_tokens(*document_request(text_of(evidence.passages), schema))
        batch = size + DOCUMENT_REPLY_TOKENS <= fields.context_tokens
    full_premises = {} if generated and method.reading == "source_spans" else None
    scalar_derived = {path: node for path, node in generated.items() if len(path) == 1 and node.type not in ("object", "array")}
    nonblank_pages = len({p.page for p in evidence.passages if p.text.strip()})
    from kei_exp.kie.extract.scheduler import active_scheduler
    scheduler = active_scheduler(chat)
    def _has_compatible_row_block_tables() -> bool:
        if method.row_blocks != "auto":
            return False
        array_tables, _, _ = select_regular_array_tables(evidence, schema.record_nodes, scheduler=scheduler)
        return bool(array_tables)

    def _has_repeated_rows() -> bool:
        if scheduler is not None:
            tools = scheduler.memo(("source_tools", id(evidence)), lambda: SourceTools(evidence))
            return bool(scheduler.memo(("repeated_rows", id(evidence)), lambda: repeated_rows(evidence, tools)))
        return bool(repeated_rows(evidence, SourceTools(evidence)))

    has_bulk_list = (
        batch and not generated and bool(evidence.passages) and not evidence.order_issues
        and not any(p.text.strip() for p in evidence.withheld)
        and (
            (bool(list_shapes(schema.record_nodes)) and _has_repeated_rows())
            or _has_compatible_row_block_tables()
        )
    )
    windows = None
    recall_bounded = False
    recall_contexts: list[Context] | None = None
    bounded_recall_structural = False
    recall_counted = 0
    recall_partition_limit = None
    recall_context_cap = None
    if (v2_spans and batch and not generated and not has_bulk_list
            and method.context == "full" and nonblank_pages > MULTIPAGE_RECALL_MAX_PAGES
            and not getattr(counter["fields"], "upper_bound", False)):
        probe = (ArchiveWindows(evidence, schema, archive, value_only_prompt=True, allow_long_literal=True)
                 if archive else None)
        probe_projection = probe.request(evidence.passages) if probe else record_request(text_of(evidence.passages), schema)
        empty_projection = probe.request(()) if probe else record_request("", schema)
        counted_full = counter["fields"].request_tokens(*probe_projection)
        empty_tokens = counter["fields"].request_tokens(*empty_projection)
        served = counter["fields"].context_tokens
        context_cap = min(served, counter["reasoning"].context_tokens)
        partition_limit = min(context_cap, BOUNDED_RECALL_WINDOW_TOKENS)
        if _has_array_node(schema.record_nodes):
            partition_limit = _array_window(scheduler, BOUNDED_RECALL_WINDOW_TOKENS, empty_tokens, context_cap)
        input_capacity = min(partition_limit // 2, partition_limit - REPLY_TOKENS)
        if (counted_full + REPLY_TOKENS <= served
                and partition_limit >= 2 * REPLY_TOKENS
                and 2 * empty_tokens <= input_capacity
                and counted_full - empty_tokens > MULTIPAGE_RECALL_TOKENS):
            planned = _recall_partition(evidence, schema, method, counter, probe, context_cap, partition_limit)
            if planned is not None:
                recall_contexts, bounded_recall_structural = planned
                recall_bounded = True
                recall_counted = counted_full
                recall_partition_limit = partition_limit
                recall_context_cap = context_cap
                windows = probe
    if batch and not recall_bounded:
        import inspect
        from kei_exp.kie.extract.source_batch import read_source_batch
        sb_params = inspect.signature(read_source_batch).parameters
        sb_kwargs: dict[str, Any] = {"row_blocks": True} if method.row_blocks == "auto" else {}
        if method.form_layout == "spatial" and "spatial_forms" in sb_params:
            sb_kwargs["spatial_forms"] = True
        if method.reply_budget == "context" and "expand_reply" in sb_params:
            sb_kwargs["expand_reply"] = True
        if should_stop is not None and "should_stop" in sb_params:
            sb_kwargs["should_stop"] = should_stop
        batch_root, batch_links, batch_segments, batch_calls, batch_issues = read_source_batch(
            evidence, schema, chat, counter, archive=archive, premise_audit=full_premises,
            value_only_prompt=v2_spans, allow_long_literal=v2_spans, **sb_kwargs)
        if batch_root is not None:
            # Literal array items in the body retain their full reading context. Bulk items have narrower sources.
            batch_segments = _item_segments(batch_root, contexts, {}) | batch_segments
            batch_partial = any(
                issue.code in ("deadline_partial", "localized_source_coverage", "source_unread")
                for issue in batch_issues
            )
            if durable:
                retain(batch_root, [], batch_segments, batch_links,
                       () if batch_partial else _primary_ranges(evidence.passages),
                       partial=batch_partial)

    premise_windows = None
    if (batch and method.reading == "source_spans" and scalar_derived and batch_root is None and not batch_calls
            and not batch_issues and evidence.passages and not evidence.order_issues
            and not any(p.text.strip() for p in evidence.withheld)
            and all(p.status == "ok" for p in evidence.passages if p.text.strip())
            and not getattr(getattr(chat, "runtime", None), "historical_source_masked", False)):
        from kei_exp.kie.extract.premise_windows import PremiseWindows
        windows = premise_windows = PremiseWindows(
            evidence, schema, archive, scalar_derived, value_only_prompt=v2_spans, allow_long_literal=v2_spans)
    elif archive and batch_root is None and windows is None:
        windows = ArchiveWindows(evidence, schema, archive, value_only_prompt=v2_spans, allow_long_literal=v2_spans)
    fallback = None
    batches = [(schema, windows)]
    doc_fallback = None
    document_counter = counter["fields"]
    document_method = method
    refused_doc_calls: list[Call] = []
    doc_only_partitioned = False
    doc_preflight_done = False
    auto_bounded = False
    admitted_doc_contexts: list[Context] = []
    if recall_bounded and recall_contexts is not None and recall_context_cap is not None:
        method = method.model_copy(update={"context": "bounded", "grouping": None,
                                           "context_tokens": recall_context_cap})
        fallback = Issue("context_fallback", f"the {nonblank_pages}-page document's root request counts {recall_counted} "
                         f"tokens, above the single-call recall threshold of {MULTIPAGE_RECALL_TOKENS} source tokens; it is "
                         f"read in bounded parts of up to {recall_partition_limit} tokens")
        counter = {role: LimitedCounter(each, method.context_tokens) for role, each in counter.items()}
        contexts = recall_contexts
    else:
        if batch_root is None and method.context == "full":
            if (schema.record_nodes and not all_records_masked) or (not v2_batches and not all_source_masked):
                counted = counter["fields"].request_tokens(*_record_projection(evidence.passages, schema, windows, method))
                served = counter["fields"].context_tokens
                if counted + REPLY_TOKENS > served:
                    batches = _record_batches(evidence, schema, windows, counter["fields"], method)
                    if len(batches) > 1:
                        counted = max(counter["fields"].request_tokens(*_record_projection(evidence.passages, group, view, method))
                                      for group, view in batches)
                if counted + REPLY_TOKENS > served:
                    # A document too long for one root call is read in bounded parts of the served context instead of failing.
                    auto_bounded = True
                    method = method.model_copy(update={"context": "bounded", "grouping": None,
                                                       "context_tokens": min(served, counter["reasoning"].context_tokens)})
                    fallback = Issue("context_fallback", f"the whole document's root request counts {counted} tokens, more "
                                     f"than its {served}-token context leaves beside a {REPLY_TOKENS}-token reply; it is read "
                                     f"in bounded parts of {method.context_tokens} tokens")
            elif not schema.record_nodes and method.document_overflow is None and outstanding_doc_schema.document_nodes:
                # Metadata-only v2 without batching: preflight the outstanding document request and reserve,
                # partitioning whole passages on genuine overflow while refusing indivisible passages before capture.
                admitted_doc_contexts, refused_doc_calls, doc_fallback = _plan_document_contexts(
                    doc_evidence, outstanding_doc_schema, method, [Context(doc_evidence.passages)], counter["fields"],
                )
                doc_preflight_done = True
                if doc_fallback is not None:
                    served = counter["fields"].context_tokens
                    method = method.model_copy(update={"context": "bounded", "grouping": None,
                                                       "context_tokens": served})
                    counter = {role: LimitedCounter(each, served) for role, each in counter.items()}
                    contexts = admitted_doc_contexts or [Context(())]
                    doc_only_partitioned = True
        if method.context == "bounded" and not doc_only_partitioned:
            counter = {role: LimitedCounter(each, method.context_tokens) for role, each in counter.items()}
            if v2_batches and not schema.record_nodes:
                if method.document_overflow is None and outstanding_doc_schema.document_nodes:
                    admitted_doc_contexts, refused_doc_calls, doc_fallback = _plan_document_contexts(
                        doc_evidence, outstanding_doc_schema, method, [Context(doc_evidence.passages)], counter["fields"],
                    )
                    contexts = admitted_doc_contexts or [Context(())]
                else:
                    admitted_doc_contexts = [Context(doc_evidence.passages)]
                    contexts = admitted_doc_contexts
                doc_preflight_done = True
                doc_only_partitioned = True
            elif not all_source_masked:
                batches = _record_batches(evidence, schema, windows, counter["fields"], method)
                partition_limit = method.context_tokens
                fields_client = getattr(chat, "fields", chat)
                if (auto_bounded and v2_batches and _has_array_node(schema.record_nodes)
                        and not isinstance(fields_client, NuExtractChat)
                        and not getattr(counter["fields"], "upper_bound", False)):
                    empty_tokens = max(
                        (counter["fields"].request_tokens(*_record_projection((), group_schema, group_view, method))
                         for group_schema, group_view in batches),
                        default=0,
                    )
                    candidate_limit = _array_window(
                        scheduler, AUTO_BOUNDED_ARRAY_WINDOW_TOKENS, empty_tokens, method.context_tokens)
                    if candidate_limit >= 2 * REPLY_TOKENS and 2 * empty_tokens <= candidate_limit // 2:
                        partition_limit = candidate_limit
                if fallback is not None and partition_limit < method.context_tokens:
                    fallback = Issue(
                        "context_fallback",
                        f"{fallback.detail} (window partition cap {partition_limit} tokens)",
                    )
                partition_counter = (
                    LimitedCounter(counter["fields"], partition_limit)
                    if partition_limit < counter["fields"].context_tokens
                    else counter["fields"]
                )
                def bounded_contexts():
                    return source_contexts(evidence.passages, schema, method, partition_counter, windows, batches)

                # Each local planning round replays this function over the same evidence: partition it once.
                contexts = bounded_contexts() if scheduler is None else list(scheduler.memo(
                    ("article_contexts", id(evidence), partition_limit, schema.model_dump_json(),
                     *((group.model_dump_json(), type(view).__name__) for group, view in batches)), bounded_contexts))
                batches = _record_batches(evidence, schema, windows, counter["fields"], method, contexts)
    from kei_exp.kie.extract.retained import plan_records
    plan_records(chat, "article-contexts", [context.dumped() for context in contexts])
    # Recall partitioning and automatic full-context v2 record fallback target record extraction; keep fitting
    # document metadata on the complete canonical source under the fields endpoint's original budget (while explicit
    # `context=bounded` keeps its explicit ceiling). For v2 Articles and wholly masked canonical sources (regardless
    # of batching pin or whether schema replacement removed record fields), independently preflight outstanding
    # canonical document metadata so overflow never reaches capture.
    preserve_doc_budget = recall_bounded or (v2_batches and auto_bounded)
    doc_counter_effective = document_counter if preserve_doc_budget else counter["fields"]
    doc_method_effective = document_method if preserve_doc_budget else method
    if doc_preflight_done:
        doc_contexts = admitted_doc_contexts
    elif (v2_batches or all_source_masked) and method.document_overflow is None and outstanding_doc_schema.document_nodes:
        doc_contexts, refused_doc_calls, doc_fallback = _plan_document_contexts(
            doc_evidence, outstanding_doc_schema, doc_method_effective, [Context(doc_evidence.passages)], doc_counter_effective,
        )
    elif (v2_batches or all_source_masked) and outstanding_doc_schema.document_nodes:
        doc_contexts = [Context(doc_evidence.passages)]
    else:
        doc_contexts = [Context(doc_evidence.passages)] if (recall_bounded or use_canonical_doc) else contexts
    completed_doc_fields: set[str] = set()
    document, document_conflicts, calls, issues = document_values(
        doc_evidence, doc_contexts, schema, chat,
        counter=doc_counter_effective,
        method=doc_method_effective,
        preflight_refused=refused_doc_calls,
        completed_fields=completed_doc_fields,
        chunks=chunks,
        should_stop=should_stop,
    )
    if fallback is not None:
        issues.append(fallback)
    if len(batches) > 1:
        issues.append(Issue("record_fields_partitioned", f"Read record fields in {len(batches)} schema batches.", 0))
    if doc_fallback is not None:
        issues.append(doc_fallback)
    issues += batch_issues
    if generated and not all_records_masked and batch_root is None and (not premise_windows or generated.keys() != scalar_derived.keys()):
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

    projections = schema if method.object_batches and len(batches) > 1 else None
    readings = []
    deadline_stopped = any(issue.code == "deadline_partial" for issue in issues)
    if all_source_masked:
        extracted = Records([_document_identity(evidence.canonical_passages)], [([], {})],
                            [], [], [], [[Context(())]], [{}])
    elif batch_root is not None:
        extracted = Records([_document_identity(evidence.passages)], [(list(evidence.passages), batch_root)],
            [], [], [], [contexts], [value_origins([batch_root], batch_root)], item_segments=batch_segments)
    else:
        try:
            waiting = False
            progress = len(batches) == 1 and (durable or method.grounding == "semantic")
            localize_batches = (
                method.field_localization == "sections"
                and len(batches) > 1
                and len(contexts) > 1
            )
            for batch_index, (group, view) in enumerate(batches):
                if readings and stop_requested(should_stop):
                    deadline_stopped = True
                    issues.append(Issue("deadline_partial", f"Stopped after {batch_index}/{len(batches)} field batches before budget exhaustion.", 0))
                    break
                try:
                    part = document_root(evidence.passages, group, chat, counters=counter,
                        method=method, contexts=contexts, start_page=options.start_page, without_generated=generated,
                        windows=view, structural_boundaries=bounded_recall_structural,
                        on_context=retained_context if progress else None,
                        localize=localize_batches, chunks=chunks, should_stop=should_stop)
                    readings.append((view, part))
                    if any(issue.code == "deadline_partial" for issue in part.issues):
                        deadline_stopped = True
                except NeedsCall:
                    waiting = True
            if waiting:
                raise NeedsCall()
            if not readings:
                raise RootUnanswered("article_root_unanswered: cooperative deadline reached before any record call completed")
            extracted = _combine_fields(readings, projections)
        except (NeedsCall, Boundary):
            if durable and any(call.ok for _, part in readings for call in part.calls):
                done = _combine_fields(readings, projections)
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
    if stop_requested(should_stop):
        deadline_stopped = True
        early = GroundingResult()
    else:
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
    if schema.record_nodes and not all_source_masked and not extracted.calls and batch_root is None:
        raise RootUnanswered("article_root_unanswered: cooperative deadline reached before any record call completed")
    if not schema.record_nodes and schema.document_nodes:
        doc_calls = [call for call in calls if call.stage == "document"]
        has_populated_carried = any(_has_populated_scalar(value) for value in carried_doc_fields.values())
        if doc_calls and not any(call.ok for call in doc_calls) and not has_populated_carried:
            raise RootUnanswered(f"article_root_unanswered: none of the {len(doc_calls)} document metadata "
                                 f"call(s) answered; the last call failed: {doc_calls[-1].error}")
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
        expected_primary_ids = {p.id for c in contexts for p in c.primary}
        for view, part in readings:
            if view is None:
                continue
            units = part.value_contexts[0]
            batch_links.extend(view.links(part.origins[0], units))
            if isinstance(view, PremiseWindows):
                covered_primary_ids = {p.id for u in units for p in u.primary}
                if deadline_stopped or stop_requested(should_stop) or not (expected_primary_ids <= covered_primary_ids):
                    deadline_stopped = True
                    for d_path in view.derived:
                        root[d_path[0]] = None
                        issues.append(Issue(
                            "derived_unavailable",
                            "cooperative deadline interrupted premise collection before all windows answered",
                            0,
                            ("records", 0, *d_path),
                        ))
                else:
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
    all_contexts_read = (
        not deadline_stopped
        and not any(issue.code in ("localized_source_coverage", "deadline_partial") for issue in extracted.issues)
        and all(c.ok or c.recovered for c in extracted.calls)
    )
    if len(batches) > 1:
        primary = _primary_ranges(evidence.passages) if all_contexts_read else []
    if len(value_contexts) > 1 or len(batches) > 1 or not all_contexts_read:
        retain(root, extracted.disagreements, extracted.item_segments, grounded, primary, partial=not all_contexts_read)
    grounding_skipped = False
    interrupted: set[tuple] | None = None
    if stop_requested(should_stop):
        deadline_stopped = True
        grounding_skipped = True
        if not any(issue.code == "deadline_partial" for issue in issues):
            issues.append(Issue("deadline_partial", "Stopped before grounding due to cooperative budget deadline.", 0))
        support = GroundingResult()
    else:
        grounding_chat = (
            Router(
                fields=_DeadlineChat(chat.fields, should_stop) if hasattr(chat.fields, "complete") else chat.fields,
                reasoning=_DeadlineChat(chat.reasoning, should_stop),
                runtime=chat.runtime,
                scheduler=active_scheduler(chat),
            )
            if should_stop is not None
            else chat
        )
        try:
            support = ground_records(extracted.slices, schema, grounding_chat,
                counter=counter["reasoning"], method=method, identities=extracted.identities, contexts=value_contexts,
                value_contexts=extracted.value_contexts, origins=extracted.origins, withheld=evidence.withheld,
                resume=reused, checked_first=checked_first, on_batch=grounded.extend)
        except NeedsCall:
            if len(grounded) > len(batch_links):
                retain(root, extracted.disagreements, extracted.item_segments, grounded)
            raise
        except GroundingDeadline:
            # A verifier can stop between batches, outside a call. Keep what its callback already published.
            support = GroundingResult(links=list(grounded[len(accepted):]))
        else:
            interrupted = {issue.path for issue in support.issues if issue.code == "deadline_partial"}
        if interrupted is None or interrupted:
            # Keep completed calls, proofs, skips and failures. Publish a single deadline issue for the run.
            support.issues = [issue for issue in support.issues if issue.code != "deadline_partial"]
            deadline_stopped = True
            grounding_skipped = True
            if not any(issue.code == "deadline_partial" for issue in issues):
                issues.append(Issue("deadline_partial", "Stopped during grounding due to cooperative budget deadline.", 0))
    if len(grounded) > len(batch_links):
        retain(root, extracted.disagreements, extracted.item_segments, grounded, primary,
               partial=not all_contexts_read or grounding_skipped)
    links = [*accepted, *support.links]
    calls += support.calls
    issues += support.issues
    include_booleans = method.form_layout == "spatial"
    result = artifact(evidence, request, chat, started=started, clock=clock,
                      fields=[fields for _, fields in extracted.slices], document=document, links=links,
                      calls=calls, issues=issues, include_booleans=include_booleans)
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
    all_paths = {
        ("records", number, *path)
        for number, (_, fields) in enumerate(extracted.slices)
        for path, _ in leaves(fields, include_booleans=include_booleans)
    }
    all_paths.update(link.path for link in batch_links)  # independently supported derived booleans are claims too
    disagreeing = {("records", 0, *entry["names"]) for entry in extracted.disagreements}
    unattempted_claims = (
        (all_paths if interrupted is None else interrupted)
        if (grounding_skipped and method.grounding != "off")
        else frozenset()
    )
    result["grounding"] = grounding_accounting(
        all_paths,
        {link.path for link in links}, support.issues, excluded={tuple(item["path"]): item["policy"] for item in support.skipped},
        disabled=method.grounding == "off", disagreeing=disagreeing,
        unattempted=unattempted_claims, unattempted_reason="deadline_partial")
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
    if method.form_layout is not None:
        result["form_layout_version"] = SPATIAL_RENDERING_VERSION
    if method.field_localization is not None:
        result["field_localization_version"] = 1
    if method.reply_budget is not None:
        result["reply_budget_version"] = 1
    result["conflicts"] = {"document": document_conflicts, "records": extracted.conflicts}
    coverage_stages = ("record",) if (schema.record_nodes and not all_records_masked) else ("document",)
    incomplete_coverage = (
        deadline_stopped
        or any(issue["code"] in ("source_unread", "localized_source_coverage", "deadline_partial")
               for issue in result["issues"])
    )
    has_skipped_contexts = any(issue["code"] == "localized_source_coverage" for issue in result["issues"])
    result["completion"] = {
        "processing": all(call.ok or call.recovered for call in calls) and not deadline_stopped and not has_skipped_contexts,
        "source_coverage": "attempted" if all(call.ok or call.recovered for call in calls if call.stage in coverage_stages)
        and not incomplete_coverage else "partial",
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
    if durable and schema.document_nodes and 0 < len(completed_doc_fields) < len(schema.document_nodes):
        result["completedDocumentFieldIds"] = sorted(completed_doc_fields)
    if durable and all_source_masked and schema.record_nodes:
        result["recordsMasked"] = True
    return result


def _has_populated_scalar(value) -> bool:
    """Whether a carried document value contains at least one non-null scalar leaf (preserving 0 and False)."""
    if value is None:
        return False
    if isinstance(value, dict):
        return any(_has_populated_scalar(child) for child in value.values())
    if isinstance(value, list):
        return any(_has_populated_scalar(item) for item in value)
    return True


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
                  on_context: Callable[..., None] | None = None, without_generated=None, windows=None,
                  structural_boundaries: bool = False, localize: bool = False,
                  chunks: int = 1,
                  should_stop: Callable[[], bool] | None = None) -> Records:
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
    from kei_exp.kie.extract.scheduler import active_scheduler
    structured = method.rendering == "structured"
    parallel_contexts = chunks > 1 or active_scheduler(chat) is not None
    spatial_forms = method.form_layout == "spatial"
    expand_reply = method.reply_budget == "context"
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
    deadline_stopped = False
    fields_client = getattr(chat, "fields", chat)
    adaptive_shrink = (
        method.batches_version == 2
        and _has_array_node(schema.record_nodes)
        and len(groups) > 1
        and not isinstance(fields_client, NuExtractChat)
    )

    def literal_fields(answer, nodes):
        fields, issues = _typed_reading(answer, nodes)
        return without_derived(fields, without_generated), issues

    def _flush_on_context() -> None:
        if on_context is None or not readings:
            return
        done_places = sorted(readings)
        done = [readings[place] for place in done_places]
        done_groups = [entry[0] for entry in done]
        candidates = [entry[1] for entry in done]
        done_sources: dict = {}
        so_far, conflicts, _, _ = (
            assemble_document(candidates, sharing(done_groups), item_sources=done_sources)
            if len(done) != 1
            else (candidates[0], [], [], [])
        )
        so_far = conform(so_far, schema.record_nodes)
        failed_count = sum(not _answered(entry[2]) for entry in done)
        disagreements = _read_in(value_disagreements(candidates, conflicts, schema.record_nodes), done_groups)
        segs = _item_segments(so_far, done_groups, done_sources)
        for place in done_places:
            g, f, att, _ = readings[place]
            on_context(
                place[0], total, len(done), failed_count, g, f, so_far,
                disagreements, _answered(att), att, segs,
            )

    def _read_halves(key, children):
        nonlocal total, deadline_stopped
        total += 1
        answered = []
        halves_waiting = False
        for side in context_order(children, start_page):
            if not halves_waiting and answered and stop_requested(should_stop):
                deadline_stopped = True
                break
            try:
                answered.append(read((*key, side), children[side]))
            except NeedsCall:
                if not parallel_contexts:
                    raise
                halves_waiting = True
        if halves_waiting:
            raise NeedsCall()
        return len(answered) == len(children) and all(answered)

    def read(key, group):
        nonlocal total, deadline_stopped
        page = None if start_page is None else min((passage.page for passage in group.passages),
                                                   key=lambda page: abs(page - start_page), default=None)
        reader = literal_fields if without_generated else _typed_reading
        if windows:
            def reader(answer, nodes):
                expanded, issues = windows.materialize(answer, group)
                return (without_derived(expanded, without_generated) if without_generated else expanded), issues
        fields, attempts, problems = extract_record(group.passages, schema, chat, record=0,
            counter=counters["fields"], structured=structured,
            bounded_document=method.context == "bounded", page=page, read_fields=reader,
            request=windows.request(group.passages) if windows else None,
            allow_partial_reply=bool(method.document_overflow),
            spatial_forms=spatial_forms, expand_reply=expand_reply)
        if (attempts and len(attempts) == 1 and not attempts[0].ok
                and attempts[0].error == "cooperative deadline reached"):
            deadline_stopped = True
            return False
        calls_by_key[key] = attempts
        failures = [call for call in attempts if not call.ok and not call.recovered]
        has_m3_flags = any(
            v is not None for v in (method.form_layout, method.field_localization, method.reply_budget, method.row_blocks)
        )
        can_halve_truncated = (
            bool(attempts) and attempts[-1].stage == "record" and attempts[-1].finish == "length"
            and attempts[-1].error == TRUNCATED_REPLY
            if has_m3_flags
            else all(call.stage == "record" and call.finish == "length" and call.error == TRUNCATED_REPLY for call in failures)
        )
        if failures and not _answered(attempts) and can_halve_truncated:
            children = halves(group, method.overlap_passages,
                              method.grouping == "structural" or structural_boundaries,
                              carry_heading=method.grouping == "structural")
            if children:
                complete = _read_halves(key, children)
                if complete:
                    calls_by_key[key] = [replace(call, recovered=True) if call in failures else call for call in attempts]
                return complete
        readings[key] = group, fields, attempts, problems
        return _answered(attempts)

    def _run_indices(indices: Sequence[int]) -> None:
        nonlocal deadline_stopped
        subset = [groups[i] for i in indices]
        ordered = [indices[pos] for pos in context_order(subset, start_page)]
        if not adaptive_shrink:
            waiting = False
            try:
                for idx in ordered:
                    if not waiting and stop_requested(should_stop):
                        deadline_stopped = True
                        break
                    try:
                        read((idx,), groups[idx])
                    except NeedsCall:
                        waiting = True
                        if not parallel_contexts:
                            break
            finally:
                _flush_on_context()
            if waiting:
                raise NeedsCall()
            return

        group_tokens = {
            idx: counters["fields"].request_tokens(
                *_record_projection(groups[idx].passages, schema, windows, method)
            )
            for idx in ordered
        }
        wave_size = ADAPTIVE_WAVE_SIZE if parallel_contexts else 1
        consecutive_top_truncations = 0
        truncation_min_counted: int | None = None
        pre_split_indices: set[int] = set()
        try:
            for wave_start in range(0, len(ordered), wave_size):
                wave = ordered[wave_start:wave_start + wave_size]
                waiting = False
                for idx in wave:
                    if not waiting and stop_requested(should_stop):
                        deadline_stopped = True
                        break
                    try:
                        if idx in pre_split_indices:
                            children = halves(
                                groups[idx],
                                method.overlap_passages,
                                method.grouping == "structural" or structural_boundaries,
                                carry_heading=method.grouping == "structural",
                            )
                            if children:
                                _read_halves((idx,), children)
                            else:
                                read((idx,), groups[idx])
                        else:
                            read((idx,), groups[idx])
                    except NeedsCall:
                        waiting = True
                        if not parallel_contexts:
                            break
                if waiting:
                    raise NeedsCall()
                if deadline_stopped:
                    break
                for idx in wave:
                    attempts = calls_by_key.get((idx,))
                    if attempts is None:
                        continue
                    is_top_trunc = (
                        bool(attempts)
                        and attempts[-1].stage == "record"
                        and attempts[-1].finish == "length"
                        and attempts[-1].error == TRUNCATED_REPLY
                        and not _answered(attempts)
                    )
                    if is_top_trunc:
                        consecutive_top_truncations += 1
                        truncation_min_counted = (
                            group_tokens[idx]
                            if truncation_min_counted is None or consecutive_top_truncations == 1
                            else min(truncation_min_counted, group_tokens[idx])
                        )
                    elif attempts and _answered(attempts) and (idx,) in readings:
                        consecutive_top_truncations = 0
                        truncation_min_counted = None
                if consecutive_top_truncations >= ADAPTIVE_SHRINK_STREAK and truncation_min_counted is not None:
                    threshold = int(0.7 * truncation_min_counted)
                    for next_idx in ordered[wave_start + wave_size:]:
                        if group_tokens[next_idx] >= threshold:
                            children = halves(
                                groups[next_idx],
                                method.overlap_passages,
                                method.grouping == "structural" or structural_boundaries,
                                carry_heading=method.grouping == "structural",
                            )
                            if children:
                                pre_split_indices.add(next_idx)
        finally:
            _flush_on_context()

    def _field_settled(node, value) -> bool:
        if node.type == "array":
            return False
        if node.type == "object":
            return isinstance(value, dict) and all(
                _field_settled(child, value.get(child.name)) for child in (node.children or ())
            )
        return _has_populated_scalar(value)

    if localize and len(groups) > 1:
        strong_indices, _, any_hits = localize_node_contexts(schema.record_nodes, groups, passages)
        hit_indices = {idx for hits in any_hits.values() for idx in hits}
        if 0 < len(strong_indices) < len(groups):
            total = len(strong_indices)
            _run_indices(strong_indices)
            if not deadline_stopped:
                strong_set = set(strong_indices)
                if not method.allow_partial_localization:
                    # Default full-coverage contract mode: prioritize localized contexts first, then read remaining contexts
                    # so all source groups contribute to one root (product-contract.md:121-122).
                    rem_hits = sorted(hit_indices - strong_set)
                    rem_cold = [i for i in range(len(groups)) if i not in strong_set and i not in hit_indices]
                    extra_indices = [*rem_hits, *rem_cold]
                else:
                    phase1 = [readings[key] for key in sorted(readings)]
                    phase1_groups = [entry[0] for entry in phase1]
                    phase1_candidates = [entry[1] for entry in phase1]
                    phase1_root, phase1_conflicts, _, _ = (
                        assemble_document(phase1_candidates, sharing(phase1_groups))
                        if len(phase1_candidates) != 1
                        else (phase1_candidates[0], [], [], [])
                    )
                    phase1_ok = bool(phase1) and all(_answered(entry[2]) for entry in phase1)
                    phase1_uncertain = any(bool(entry[3]) for entry in phase1)
                    all_settled = all(_field_settled(node, phase1_root.get(node.name)) for node in schema.record_nodes)
                    if not phase1_ok or phase1_conflicts or phase1_uncertain or not all_settled:
                        extra_indices = [i for i in range(len(groups)) if i not in strong_set]
                    else:
                        extra_indices = sorted(hit_indices - strong_set)
                if extra_indices:
                    total += len(extra_indices)
                    _run_indices(extra_indices)
        else:
            _run_indices(list(range(len(groups))))
    else:
        _run_indices(list(range(len(groups))))

    if deadline_stopped:
        issues.append(Issue("deadline_partial", f"Stopped after {len(readings)}/{len(groups)} context(s) before budget exhaustion.", 0))
    read_top_indices = {key[0] for key in readings}
    if localize and len(groups) > 1 and len(read_top_indices) < len(groups):
        issues.append(Issue("localized_source_coverage", f"Localized field batch to {len(read_top_indices)}/{len(groups)} source context(s).", 0))
    for key in sorted(calls_by_key):
        calls += calls_by_key[key]
    done = [readings[key] for key in sorted(readings)]
    groups = [entry[0] for entry in done]
    candidates = [entry[1] for entry in done]
    for _, _, _, problems in done:
        issues += problems
    item_sources: dict[tuple, list[dict]] = {}
    root, contested, repeats, joined = (assemble_document(candidates, sharing(groups), item_sources=item_sources)
                                        if len(candidates) > 1
                                        else (candidates[0] if candidates else {}, [], [], []))
    if len(groups) > 1 and any(_answered(entry[2]) for entry in done) and not stop_requested(should_stop):
        resolve_kwargs = {"item_sources": item_sources}
        if method.batches_version == 2 and method.reading == "source_spans":
            resolve_kwargs["repeated_entries_prompt"] = True
        root, contested, repeats, joined, resolved, settled = resolve(
            candidates, groups, root, contested, repeats, joined, schema, chat, counters["reasoning"],
            **resolve_kwargs)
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
                    counter: TokenCounter, windows=None, batches=None, *,
                    structural_boundaries: bool = False) -> list[Context]:
    def fits_batch(group, batch, view):
        counted = counter.request_tokens(*_record_projection(group, batch, view, method))
        reserve = REPLY_TOKENS if split else max(REPLY_TOKENS, counted)
        return counted + reserve <= counter.context_tokens

    readers = batches or [(schema, windows)]
    split = method.object_batches == "split" and len(readers) > 1
    if len(readers) > 1:
        # An indivisible oversized field cannot force every sibling to read one passage at a time.
        readers = [(s, w) for s, w in readers if fits_batch((), s, w)]

    def fits(group):
        return all(fits_batch(group, s, w) for s, w in readers)
    return partition(passages, fits, overlap=method.overlap_passages,
                     structural=(method.grouping == "structural" or structural_boundaries),
                     carry_heading=(method.grouping == "structural")) or [Context(())]
