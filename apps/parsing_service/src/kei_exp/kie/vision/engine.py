"""Read independent PDF windows, then ground and merge accepted answers in source order."""
from __future__ import annotations

import json
import math
from collections import Counter, defaultdict, deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from decimal import Decimal
from itertools import batched
from typing import Any, Literal

import pypdfium2 as pdfium

from kei_exp.kie.extract.durable import Boundary, NeedsCall
from kei_exp.kie.extract.schema import Node, Schema, conform, identity_key, reading_key
from kei_exp.kie.vision import verify
from kei_exp.kie.vision.ground import BoxGrounder
from kei_exp.kie.vision.page_index import DocumentIndex
from kei_exp.kie.vision.prompt import (
    build_continue_prompt,
    build_extract_prompt,
    build_synthesis_prompt,
    envelope_response_schema,
)
from kei_exp.kie.vision.protocol import BoxLink, ImageRef, ParsedRef, reading_window_id
from kei_exp.kie.vision.reply import (
    ParsedEnvelope,
    continuation_digest,
    format_field_path,
    has_value,
    parse_field_path,
    parse_model_reply,
    parse_refs,
    printed_matches,
    reference_positions,
    to_json_number,
)


@dataclass(frozen=True)
class VisionOptions:
    dpi: int = 150
    detail_dpi: int = 200
    image_format: Literal["JPEG", "PNG"] = "JPEG"
    max_pages_per_window: int = 4
    max_tokens: int = 4096
    max_continuations: int = 3
    context_tokens: int = 32768


@dataclass(frozen=True)
class CallSpec:
    stage: Literal["extract", "continue", "verification"]
    window_id: str
    pages: tuple[int, ...]
    image_refs: tuple[ImageRef, ...]
    system: str
    user: str
    response_schema: dict[str, Any] | None
    max_tokens: int
    reply_policy: dict | None = None


@dataclass(frozen=True)
class ModelReply:
    text: str
    finish: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    seconds: float = 0.0
    http_status: int | None = None
    error: str | None = None
    stopped: bool = False
    attempts: tuple[str, ...] = ()


@dataclass(frozen=True)
class Done:
    records: list[dict[str, Any]]
    record_scopes: dict[int, Any]
    document_values: dict[str, Any]
    links: list[dict[str, Any]]
    disagreements: list[dict[str, Any]]
    document_disagreements: list[dict[str, Any]]
    incomplete_pages: list[int]
    completeness: dict[str, Any]
    calls: list[dict[str, Any]]
    issues: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class _WindowTask:
    pages: tuple[int, ...]
    stage: Literal["extract", "continue"] = "extract"
    continuations: int = 0
    cursor: str | None = None
    target_path: tuple[str, ...] = ("records",)
    existing_count: int = 0
    missing_keys: tuple[tuple[str, ...], ...] = ()
    read_paths: frozenset[tuple[str, ...]] = frozenset()
    target_counts: dict[tuple[str, ...], int] = field(default_factory=dict)
    pending_arrays: tuple[tuple[str, ...], ...] = ()
    collect: tuple[str, ...] = ()
    synthesis: verify.Synthesis | None = None
    prior: dict = field(default_factory=dict)


@dataclass(frozen=True)
class _WindowResult:
    schema: Schema
    task: _WindowTask
    data: dict
    refs: dict[str, ParsedRef]
    support: list[BoxLink]
    continues_prev: bool
    invalid: set[tuple]
    abstained: set[tuple]


@dataclass
class _ValueAlternative:
    value: Any
    pages: set[int] = field(default_factory=set)


@dataclass
class _RecordSlot:
    data: dict[str, Any]
    pages: dict[tuple[str | int, ...], set[int]] = field(default_factory=dict)
    conflicts: dict[tuple[str, ...], list[_ValueAlternative]] = field(default_factory=dict)
    first_page: int = 1
    first_line: int = 1


@dataclass
class _Reading:
    scope: Literal["document", "records"]
    options: VisionOptions
    source_name: str
    durable: bool
    queue: deque[_WindowTask] = field(default_factory=deque)
    selected: dict[str, dict[tuple[int, int], verify.Premise] | None] = field(default_factory=dict)
    read_pages: set[int] = field(default_factory=set)
    incomplete_pages: set[int] = field(default_factory=set)
    exhausted_pages: set[int] = field(default_factory=set)
    rate_limited: bool = False
    stopped: bool = False
    document_slot: _RecordSlot = field(default_factory=lambda: _RecordSlot(data={}))
    record_slots: list[_RecordSlot] = field(default_factory=list)
    identities: dict[tuple[str, Any], int] = field(default_factory=dict)
    last_record: tuple[int, int] | None = None  # physical page, output row

    links: list[dict] = field(default_factory=list)
    calls: list[dict[str, Any]] = field(default_factory=list)
    issues: list[dict[str, Any]] = field(default_factory=list)


def _collect_field_meta(
    nodes: Sequence[Node],
    prefix: tuple[str, ...] = (),
    parent_policy: str = "quoted",
) -> tuple[dict[tuple[str | int, ...], str], dict[tuple[str | int, ...], str]]:
    types, policies = {}, {}
    for node in nodes:
        path = (*prefix, node.name)
        policy = node.evidence_policy or parent_policy
        if node.children:
            nested_types, nested_policies = _collect_field_meta(node.children, path, policy)
            types.update(nested_types)
            policies.update(nested_policies)
        else:
            types[path] = node.item_type or node.type
            policies[path] = policy
    return types, policies


def _id_path_for(nodes: Sequence[Node], name_path: tuple[str, ...]) -> list[str] | None:
    cur = nodes
    out: list[str] = []
    for step in name_path:
        node = next((n for n in cur if n.name == step), None)
        if node is None:
            return None
        out.append(node.id)
        cur = node.children or []
    return out


def _render_refs(doc: DocumentIndex, pages: Sequence[int], options: VisionOptions) -> tuple[ImageRef, ...]:
    refs = []
    for number in pages:
        page = doc.get_page(number)
        detail = page.mode in ("scanned_or_broken", "ocr_layered") or len(page.tabular_line_ids) >= 6
        dpi = options.detail_dpi if detail else options.dpi
        _, width, height, sha = doc.render_page(number, dpi=dpi, image_format=options.image_format)
        refs.append(ImageRef(page=number, dpi=dpi, format=options.image_format.lower(), crop_norm=None,
                             width_px=width, height_px=height, sha256=sha))
    return tuple(refs)


def parse_window_reply(text: str, finish: str | None, stage: str, schema: Schema) -> ParsedEnvelope:
    """Apply the same envelope checks before a durable checkpoint and during replay."""
    env = parse_model_reply(text, expected_root="object", finish=finish)
    if env.ok:
        error = _validate_envelope_data(
            env.data, schema, "records" if schema.record_scope == "records" else "document",
            allow_empty_article=(stage == "continue" and not env.more),
        )
        if error:
            return ParsedEnvelope(ok=False, data=None, refs=[], error=error)
    return env


def _validate_envelope_data(
    data: dict[str, Any],
    schema: Schema,
    scope: Literal["document", "records"],
    *,
    allow_empty_article: bool = False,
) -> str | None:
    """Reject unrelated/non-schema payloads instead of marking absent extractions complete."""
    if scope == "records":
        if "records" not in data:
            return "Catalog reply missing required 'records' key"
        if not isinstance(data["records"], list):
            return "Catalog reply 'records' must be a list"
        if any(not isinstance(item, dict) for item in data["records"]):
            return "Catalog reply 'records' items must be objects"
        if "document" in data and data["document"] is not None and not isinstance(data["document"], dict):
            return "Catalog reply 'document' must be an object or null"
        return None
    if allow_empty_article and not data:
        return None
    expected_keys = {node.name for node in (*schema.record_nodes, *schema.document_nodes)}
    if not data or not any(k in expected_keys for k in data):
        return "Article reply contains no recognized schema keys"
    return None


def _is_json_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return False
    try:
        return math.isfinite(float(value))
    except (OverflowError, ValueError):
        return False


def _scalar_valid(value: Any, node: Node) -> bool:
    if node.type == "boolean":
        return type(value) is bool
    if node.type in ("integer", "number"):
        return _is_json_finite_number(value) and (node.type == "number" or value == int(value))
    return isinstance(value, str) and (not node.allowed_values or value in node.allowed_values)


def _item_node(node: Node) -> Node:
    if node.item_type:
        return Node(id=node.id, name=node.name, type=node.item_type, allowed_values=node.allowed_values)
    return Node(id=node.id, name=node.name, type="object", children=node.children)


def _conform_typed_object(raw, nodes, prefix, destinations, invalid, abstained):
    """Keep exact decimals and map paths as invalid list items are removed.

    A field may be absent from an unfinished window. A returned list item is
    atomic, so a missing member there means the window is incomplete.
    """
    def fields(obj, children, src, dst, required):
        result = {}
        for node in children:
            path = (*src, node.name)
            if required and node.name not in obj:
                invalid.append(path)
            result[node.name] = visit(obj.get(node.name), node, path, (*dst, node.name), required)
        return result

    def visit(value, node, src, dst, required):
        if value is None:
            return None
        if node.type == "object" and isinstance(value, dict):
            value = fields(value, node.children or (), src, dst, required)
        elif node.type == "array" and isinstance(value, list):
            item_node, kept = _item_node(node), []
            for i, item in enumerate(value):
                path = (*src, i)
                if path in abstained and not has_value(item):
                    continue
                if item is None:
                    invalid.append(path)
                    continue
                cleaned = visit(item, item_node, path, (*dst, len(kept)), True)
                if cleaned is not None:
                    kept.append(cleaned)
            if not kept:
                return None
            value = kept
        elif node.type in {"object", "array"} or not _scalar_valid(value, node):
            invalid.append(src)
            return None
        elif isinstance(value, str) and not value.strip():
            if isinstance(src[-1], int):
                invalid.append(src)
            return None
        elif node.type == "integer":
            value = int(value)
        destinations[src] = dst
        return value

    if prefix:
        destinations[prefix] = prefix
    return fields(raw, nodes, prefix, prefix, bool(prefix and isinstance(prefix[-1], int)))


def _remap_refs(raw_refs, window, destinations):
    """Remap container and leaf paths in one pass, including compacted array indices."""
    refs = {}
    for name, ref in parse_refs(raw_refs, None, window=window).items():
        path = parse_field_path(name)
        if path and (dest := destinations.get(tuple(path))):
            key = format_field_path(dest)
            refs[key] = replace(ref, path=key) if key != ref.path else ref
    return refs


def _count_extracted_items(data: Any) -> int:
    if isinstance(data, list):
        return len(data)
    if isinstance(data, dict):
        return sum(_count_extracted_items(v) for v in data.values() if v is not None)
    return 1 if data is not None else 0


def _arrays(data, path=()):
    """Arrays are continuation units. Never address a list by an item index across calls."""
    for name, value in data.items():
        child = (*path, name)
        if isinstance(value, list) and value:
            yield child, value
        elif isinstance(value, dict):
            yield from _arrays(value, child)


def _schema_leaf_paths(nodes: Sequence[Node], prefix: tuple[str, ...] = ()) -> set[tuple[str, ...]]:
    paths: set[tuple[str, ...]] = set()
    for node in nodes:
        path = (*prefix, node.name)
        if node.type == "object" and node.children:
            paths.update(_schema_leaf_paths(node.children, path))
        else:
            paths.add(path)
    return paths


def _present_schema_paths(
    raw_obj: dict[str, Any],
    nodes: Sequence[Node],
    unclosed: set[tuple[str, ...]],
    prefix: tuple[str, ...] = (),
) -> set[tuple[str, ...]]:
    present: set[tuple[str, ...]] = set()
    for node in nodes:
        if node.name not in raw_obj:
            continue
        path = (*prefix, node.name)
        val = raw_obj[node.name]
        if node.type == "object" and node.children:
            if val is None and path not in unclosed:
                present.update(_schema_leaf_paths(node.children, path))
            elif isinstance(val, dict):
                present.update(_present_schema_paths(val, node.children, unclosed, path))
        # _conform_typed_object already checked every returned scalar and array
        # member. An internal abstention is a completed read, not a bad item.
        elif path not in unclosed:
            present.add(path)
    return present


def _is_array_target(schema: Schema, path: tuple[str, ...] | None) -> bool:
    if not path:
        return False
    if schema.record_scope == "records":
        if path[:1] != ("document",):
            return path == ("records",)
        nodes, path = schema.document_nodes, path[1:]
    else:
        nodes = [*schema.record_nodes, *schema.document_nodes]
    node = None
    for part in path:
        node = next((n for n in nodes if n.name == part), None)
        if node is None:
            return False
        nodes = node.children or ()
    return node is not None and node.type == "array"


def _record_conflict(
    node: Node,
    slot: _RecordSlot,
    path: tuple[str, ...],
    old_val: Any,
    old_pages: set[int],
    new_val: Any,
    new_pages: set[int],
) -> None:
    alts = slot.conflicts.setdefault(path, [])
    if not alts:
        alts.append(_ValueAlternative(value=old_val, pages=set(old_pages)))
    for existing in alts:
        if reading_key(existing.value, node) == reading_key(new_val, node):
            existing.pages.update(new_pages)
            return
    alts.append(_ValueAlternative(value=new_val, pages=set(new_pages)))


def _merge_object(slot, incoming, pages, links, depth, nodes):
    """Fill objects and append whole list items. Only the outermost list index shifts.

    Keep exact leaf locations until export, including all supporting lines of a calculation.
    Multiple readings of a scalar either agree or leave its place empty for Review.
    """
    offsets, locations = {}, defaultdict(set)
    for link in links:
        locations[link.path[depth:]].add(link.page)

    def visit(target, values, children, parent=()):
        for node in children:
            name = node.name
            value = values.get(name)
            if value is None:
                continue
            path = (*parent, name)
            if isinstance(value, dict):
                visit(target.setdefault(name, {}), value, node.children, path)
                continue
            if isinstance(value, list):
                items = target.setdefault(name, [])
                offsets[path] = len(items)
                for index in range(len(items), len(items) + len(value)):
                    slot.pages[(*path, index)] = pages
                items.extend(value)
                continue
            cited = locations.get(path) or pages
            prior = target.get(name)
            if path in slot.conflicts or (prior is not None and reading_key(prior, node) != reading_key(value, node)):
                _record_conflict(node, slot, path, prior, slot.pages[path], value, cited)
                target[name] = None
            else:
                target.setdefault(name, value)
                slot.pages.setdefault(path, set()).update(cited)

    visit(slot.data, incoming, nodes)
    for link in links:
        path = link.path[depth:]
        # A compatibility-equivalent spelling need not be a literal printing of the first one.
        if link.support == "literal" and all(isinstance(step, str) for step in path):
            kept = verify.value_at(slot.data, path)
            if kept != verify.value_at(incoming, path) and not printed_matches(kept, link.text):
                link = replace(link, support="supporting")
        for index, step in enumerate(path):
            if isinstance(step, int):
                prefix = path[:index]
                path = (*prefix, offsets[prefix] + step, *path[index + 1:])
                slot.pages[path] = locations[link.path[depth:]]
                break
        yield path, link


def _json_scalar(state, value, path, pages):
    """Keep distinct readings exact until the JavaScript/JSON boundary."""
    if type(value) is int or isinstance(value, Decimal):
        if value == int(value):
            if abs(value) <= 2**53 - 1:
                return int(value)
        elif Decimal(str(float(value))) == value:
            return float(value)
        state.issues.append({"code": "numeric_precision_loss", "path": [k for k in path if isinstance(k, str)],
                             "pages": sorted(pages)})
        state.incomplete_pages.update(pages)
        return None
    return value


def _export_record(state, slot, nodes):
    moved = {}

    def export(value, path, fallback, node):
        pages = slot.pages.get(path, fallback)
        if isinstance(value, dict):
            children = nodes if node is None else node.children
            return {c.name: export(value[c.name], (*path, c.name), pages, c) for c in children}
        if isinstance(value, list):
            unique = state.scope == "document" and node.unique_items
            definition = node.model_dump(by_alias=True, exclude_none=True) if unique else None
            first, items = {}, []
            for i, raw in enumerate(value):
                before = len(state.issues)
                item = export(raw, (*path, i), pages, node)
                index = len(items)
                # Never equate different readings whose numbers turned into nulls on export.
                if unique and len(state.issues) == before:
                    index = first.setdefault(reading_key(item, definition), index)
                if index == len(items):
                    items.append(item)
                if index != i:
                    moved[(*path, i)] = index
            # Never shift Evidence to another occurrence by dropping one unrepresentable scalar.
            return None if any(v is None for v in items) else items
        return _json_scalar(state, value, path, pages)

    record = export(conform(slot.data, nodes), (), {slot.first_page}, None)
    if moved:
        state.links = _remap_article_links(record, slot.data, moved, state.links)
    return record


def _record_anchor(reading: _WindowResult, index: int) -> tuple[int, int]:
    """Use the saved citation for identity. Later rows can move the Evidence boxes."""
    record = reading.data["records"][index]
    cited = reference_positions(record, reading.refs, f"records[{index}]").values()
    page = min((p for p, _ in cited), default=reading.task.pages[0])
    line = min((span[0] for p, span in cited if p == page and span), default=1)
    return page, line


def _record_call(state: _Reading, task_stage: str, pages: tuple[int, ...], reply: ModelReply, ok: bool, error: str | None) -> None:
    for refused_err in reply.attempts:
        state.calls.append(
            {
                "stage": task_stage,
                "pages": list(pages),
                "input_tokens": None,
                "output_tokens": None,
                "seconds": 0.0,
                "finish": None,
                "http_status": None,
                "ok": False,
                "error": refused_err,
            }
        )
    state.calls.append(
        {
            "stage": task_stage,
            "pages": list(pages),
            "input_tokens": reply.input_tokens if type(reply.input_tokens) is int else None,
            "output_tokens": reply.output_tokens if type(reply.output_tokens) is int else None,
            "seconds": reply.seconds,
            "finish": reply.finish if reply.finish in ("stop", "length") else None,
            "http_status": reply.http_status,
            "ok": ok,
            "error": error,
        }
    )


def _split_window(state: _Reading, task: _WindowTask) -> bool:
    if task.synthesis or task.stage != "extract" or len(task.pages) < 2:
        return False
    mid = len(task.pages) // 2
    state.queue.appendleft(_WindowTask(task.pages[mid:]))
    state.queue.appendleft(_WindowTask(task.pages[:mid]))
    return True


def _request(state, task, source, schema, budget_check, window):
    pages = task.pages
    if not task.synthesis and state.scope == "document" and len(pages) < source.num_pages:
        task.collect = tuple(path[0] for path in verify.fields(schema, False) if len(path) == 1)
    try:
        refs = _render_refs(source, pages, state.options)
    except (ValueError, pdfium.PdfiumError) as exc:
        # The request digest cannot be checked without the render. Splitting here
        # could charge for the children of an already paid window on Retry.
        if state.durable:
            raise ValueError("PDF window rendering failed") from None
        if not _split_window(state, task):
            state.incomplete_pages.update(pages)
            _record_call(state, task.stage, pages, ModelReply(""), False, f"page rendering failed ({type(exc).__name__})")
        return None

    if task.synthesis:
        system, user, response = build_synthesis_prompt(task.synthesis)
    else:
        response = envelope_response_schema(schema, scope=state.scope, collect=task.collect)
        if task.stage == "continue":
            target = task.target_path
            system, user = build_continue_prompt(
                schema, source, pages, cursor=task.cursor, target_path=format_field_path(target),
                existing_count=task.existing_count, scope=state.scope, collect=task.collect,
                missing_keys=tuple(format_field_path(p) for p in task.missing_keys), is_array_target=_is_array_target(schema, target),
            )
        else:
            system, user = build_extract_prompt(schema, source, pages, scope=state.scope, collect=task.collect)
    # The identity cannot depend on which unrelated page finished first or needed a continuation.
    window_id = reading_window_id(pages[0], pages[-1], task.continuations) + (":selected" if task.synthesis else "")
    policy = {"synthesis": True} if task.synthesis else None
    if task.stage == "continue":
        policy = {"missing": [list(path) for path in task.missing_keys], "prior": list(task.prior),
                  "lineLimits": {str(p): count for p, count in window.items()}}
    spec = CallSpec(task.stage, window_id, pages, refs, system, user, response, state.options.max_tokens, policy)
    if budget_check is None or budget_check(spec):
        return spec
    if task.synthesis:
        for node in task.synthesis.schema.nodes:
            state.issues.append({"code": "derived_premises_exceed_budget", "path": [node.name]})
    elif not _split_window(state, task):
        state.incomplete_pages.update(pages)
        label = "continuation" if task.stage == "continue" else "extraction"
        _record_call(state, task.stage, pages, ModelReply(""), False, f"{label} prompt exceeds served context budget")
    return None


def _record_target(state, schema, rec, links, anchor, *, continues):
    """An ID can join distant fragments. An unlabelled continuation can only touch the preceding page."""
    page, line = anchor
    identity = schema.identity_node
    key = identity_key(rec.get(identity.name)) if identity else None
    index = state.identities.get(key) if key else None
    if continues and links and state.last_record:
        previous_page, previous = state.last_record
        if previous_page == page - 1 and previous_page not in state.incomplete_pages:
            previous_data = state.record_slots[previous].data
            prior_key = identity_key(previous_data.get(identity.name)) if identity else None
            if index is None and (not key or not prior_key):
                index = previous
    if index is None:
        index = len(state.record_slots)
        state.record_slots.append(_RecordSlot(data={}, first_page=page, first_line=line))
    if key:
        state.identities[key] = index
        # The first spelling is the record's value. A different case is not a Value Disagreement.
        first = state.record_slots[index].data.get(identity.name)
        if first is not None and first != rec[identity.name]:
            rec[identity.name] = first
            # Only attach a literal link if it actually printed the retained spelling.
            links[:] = [lk for lk in links if lk.path[2:] != (identity.name,)]
    state.last_record = (max(lk.page for lk in links), index) if links else None
    return index


def _validate_window(state, window, schema, task, env, premises, refused) -> _WindowResult:
    """Project untrusted values and their references before interpreting any locations."""
    catalog = state.scope == "records"
    destinations = {}
    # Leave row ordinals in place until the merge. Array compaction already
    # remaps references and premise links through the same destinations map.
    abstained = {path[:i+1] for path in refused for i, key in enumerate(path) if type(key) is int}
    invalid = set()

    def clean(raw, nodes, prefix):
        errors = []
        obj = _conform_typed_object(raw, nodes, prefix, destinations, errors, abstained)
        for path in errors:
            # One invalid item keeps the containing array incomplete.
            invalid.add(next((path[:i] for i, key in enumerate(path) if type(key) is int), path))
            state.issues.append({"code": "invalid_field_value", "path": list(path), "pages": list(task.pages)})
            state.incomplete_pages.update(task.pages)
        return obj

    record_nodes = schema.record_nodes
    doc_nodes = schema.document_nodes if catalog else [*record_nodes, *schema.document_nodes]
    if catalog:
        destinations[("records",)] = ("records",)
        data = {"records": [clean(raw, record_nodes, ("records", i)) for i, raw in enumerate(env.data["records"])]}
        if doc_nodes and isinstance(env.data.get("document"), dict):
            data["document"] = clean(env.data["document"], doc_nodes, ("document",))
    else:
        data = clean(env.data, doc_nodes, ())
    support = [replace(link, path=destinations[link.path]) for link in premises if link.path in destinations]
    refs = _remap_refs(env.refs, window, destinations)
    return _WindowResult(schema, task, data, refs, support, env.continues_prev, invalid, abstained)


def _merge_window(state, grounder: BoxGrounder, reading: _WindowResult):
    schema, task, data = reading.schema, reading.task, reading.data
    catalog = state.scope == "records"
    record_nodes = schema.record_nodes
    doc_nodes = schema.document_nodes if catalog else [*record_nodes, *schema.document_nodes]
    if catalog:
        types, policies = _collect_field_meta(record_nodes, ("records",))
        dt, dp = _collect_field_meta(doc_nodes, ("document",))
        types.update(dt)
        policies.update(dp)
    else:
        types, policies = _collect_field_meta(doc_nodes)
    links = grounder.ground(data, reading.refs, window_pages=list(task.pages), field_types=types,
                            field_policies=policies, skip_derived=True)
    links.extend(reading.support)
    by_row = defaultdict(list)
    for link in links:
        owner = link.path[1] if catalog and link.path[0] == "records" else None
        by_row[owner].append(link)

    document_fields = {node.name for node in schema.document_nodes}

    def merge(slot, values, section_links, depth, row, pages):
        nodes = record_nodes if row is not None else doc_nodes
        for path, link in _merge_object(slot, values, pages, section_links, depth, nodes):
            metadata = row is None and path[0] in document_fields
            producer = link.to_producer()
            producer["path"] = ["document_values", *path] if metadata else ["records", row or 0, *path]
            state.links.append(producer)

    document = data.get("document") if catalog else data
    if document is not None:
        merge(state.document_slot, document, by_row[None], int(catalog), None, set(task.pages))
    for local, rec in enumerate(data["records"] if catalog else ()):
        row_links = by_row[local]
        if not has_value(rec):
            state.last_record = None
            if ("records", local) in reading.abstained:
                continue
            state.issues.append({"code": "empty_record", "pages": list(task.pages)})
            state.incomplete_pages.update(task.pages)
            continue
        anchor = _record_anchor(reading, local)
        continues = local == 0 and task.stage == "extract" and reading.continues_prev and anchor[0] == task.pages[0]
        row = _record_target(state, schema, rec, row_links, anchor, continues=continues)
        merge(state.record_slots[row], rec, row_links, 2, row, {anchor[0]})


def _remap_article_links(record, original, moved, links):
    """Use original indices even when both an outer and an inner list shrink."""
    seen, result = set(), []
    for link in links:
        depth = 1 if link["path"][0] == "document_values" else 2
        path = tuple(link["path"][depth:])
        target = [moved.get(path[:i + 1], step) if isinstance(step, int) else step for i, step in enumerate(path)]
        changed = tuple(target) != path
        if changed:
            link = {**link, "path": [*link["path"][:depth], *target]}
            kept = verify.value_at(record, target)
            if (isinstance(kept, str) and link["support"] == "literal" and kept != verify.value_at(original, path)
                    and not printed_matches(kept, link["text"])):
                link["support"] = "supporting"
        mark = tuple(link["path"]), link["page"], tuple(map(tuple, link.get("boxes_pt", ())))
        if not changed or mark not in seen:
            seen.add(mark)
            result.append(link)
    return result


def _finalize(state: _Reading, schema: Schema) -> Done:
    disagreements, document_disagreements = [], []

    def emit(slot, nodes, row=None):
        for path, readings in slot.conflicts.items():
            field_ids = _id_path_for(nodes, path)
            if not field_ids:
                continue
            alternatives = []
            for item in readings:
                pages = item.pages or {slot.first_page}
                value = _json_scalar(state, item.value, path, pages)
                if value is not None:
                    alternatives.append({"value": value, "segments": [f"p{p}" for p in sorted(pages)]})
            if len(alternatives) < 2:
                for item in readings:
                    state.incomplete_pages.update(item.pages or {slot.first_page})
                continue
            conflict = {"path": field_ids, "alternatives": alternatives}
            if row is None:
                document_disagreements.append(conflict)
            else:
                disagreements.append({"record": row, **conflict})

    doc = state.document_slot
    emit(doc, schema.document_nodes)
    if state.scope == "document":
        record = _export_record(state, doc, [*schema.record_nodes, *schema.document_nodes])
        record.update({node.name: state.source_name for node in schema.filename_nodes})
        emit(doc, schema.record_nodes, 0)
        records, record_scopes = [record], {0: "document"}
        document_values = {n.name: record[n.name] for n in schema.document_nodes}
    else:
        document_values = _export_record(state, doc, schema.document_nodes)
        records, record_scopes = [], {}
        row_at_line = Counter()
        for row, slot in enumerate(state.record_slots):
            records.append(_export_record(state, slot, schema.record_nodes))
            emit(slot, schema.record_nodes, row)
            anchor = slot.first_page, slot.first_line
            record_scopes[row] = {"page": slot.first_page, "line": slot.first_line, "row": row_at_line[anchor]}
            row_at_line[anchor] += 1
    document_values.update({node.name: state.source_name for node in schema.filename_nodes})

    # Unsettled values and lossy decimals leave nulls. Their old links cannot describe a saved value.
    result = {"records": records, "document_values": document_values}
    kept_links = [link for link in state.links if verify.value_at(result, link["path"]) is not None]
    incomplete = sorted(state.incomplete_pages)
    processing_ok = (not state.rate_limited) and (not state.stopped) and (len(incomplete) == 0)
    completeness = {
        "processing": processing_ok,
        "read_pages": sorted(state.read_pages),
        "rate_limited": state.rate_limited,
        "stopped": state.stopped,
    }
    return Done(
        records=records,
        record_scopes=record_scopes,
        document_values=document_values,
        links=kept_links,
        disagreements=disagreements,
        document_disagreements=document_disagreements,
        incomplete_pages=incomplete,
        completeness=completeness,
        calls=state.calls,
        issues=state.issues,
    )


def _continue_window(state, schema, task, env, reading):
    """Track remaining fields and unfinished arrays per window, independent of global row numbers."""
    catalog = state.scope == "records"
    prefix = ("document",) if catalog else ()
    nodes = schema.document_nodes if catalog else [*schema.record_nodes, *schema.document_nodes]
    required = _schema_leaf_paths(nodes, prefix) - {(name,) for name in task.collect}
    data = reading.data
    unclosed = set(env.unclosed_objects) | reading.invalid
    raw = env.data.get("document", {}) if catalog else env.data
    if raw is None and prefix not in unclosed:
        seen = required.copy()
    else:
        seen = _present_schema_paths(raw or {}, nodes, unclosed, prefix)
    # Offsets belong to the stream the provider read. Verification may have
    # removed every disputed member from the display but preserves positions here.
    arrays = dict(_arrays(env.data))
    counts = Counter(task.target_counts)
    counts.update({path: len(values) for path, values in arrays.items()})
    previous = task.target_path if task.stage == "continue" else ()

    def is_array(path):
        return _is_array_target(schema, path)

    # A parser cut identifies the open array precisely. Otherwise honor the current cursor if it
    # advanced, then the last returned array. A Catalog row stream takes priority over metadata.
    more = env.salvaged or env.more
    target = ()
    if env.salvaged and (catalog or env.truncated_path is not None):
        target = env.truncated_path if is_array(env.truncated_path) else (("records",) if catalog else ())
    elif more:
        if catalog and ("records",) in arrays:
            target = ("records",)
        elif previous in arrays or (env.salvaged and is_array(previous)):
            target = previous
        else:
            target = next(reversed(arrays), previous or (("records",) if catalog else ()))

    unfinished = set()
    if env.salvaged and is_array(env.truncated_path):
        unfinished.add(env.truncated_path)
    elif env.more and not env.salvaged and is_array(target):
        unfinished.add(target)
    seen -= unfinished
    pending = [path for path in task.pending_arrays if path not in seen]
    if catalog and not more and ("records",) in pending:
        pending.remove(("records",))
    if target in unfinished and target not in pending:
        pending.append(target)

    read = task.read_paths | seen
    missing = required - read
    if not more and not pending:
        if missing:
            state.issues.append({"code": "missing_fields", "pages": list(task.pages), "count": len(missing)})
            state.incomplete_pages.update(task.pages)
        return

    added = len(data["records"]) if catalog else _count_extracted_items(data)
    if task.continuations >= state.options.max_continuations or not (added or read != task.read_paths or arrays):
        if task.continuations >= state.options.max_continuations:
            state.issues.append({"code": "continuation_limit", "pages": list(task.pages)})
            # No further calls can insert rows here. An earlier failure still blocks publication.
            state.exhausted_pages.update(set(task.pages) - state.incomplete_pages)
        state.incomplete_pages.update(task.pages)
        return
    if not more:
        target = pending[0]
    count = counts[target] if is_array(target) else (task.existing_count if previous == target else 0) + added
    cursor = env.cursor if more else None
    if not cursor:
        cursor = f"page-{task.pages[-1]}-count-{count}"
        if env.salvaged and target in arrays and has_value(arrays[target][-1]):
            sample = json.dumps(to_json_number(arrays[target][-1]), ensure_ascii=False, sort_keys=True)[:100]
            cursor += f" ({sample})"
    state.queue.appendleft(_WindowTask(
        pages=task.pages, stage="continue", continuations=task.continuations + 1,
        cursor=cursor, target_path=target, existing_count=count, missing_keys=tuple(sorted(missing)),
        read_paths=read, target_counts=dict(counts), pending_arrays=tuple(pending), prior=task.prior,
    ))


def _answer(state, task, spec, schema, call):
    reply = call(spec)
    pages = task.pages
    if reply.stopped or reply.http_status == 429:
        state.stopped, state.rate_limited = reply.stopped, reply.http_status == 429
        state.incomplete_pages.update(pages)
        for pending in state.queue:
            state.incomplete_pages.update(pending.pages)
        state.queue.clear()
        error = reply.error or ("cooperative stop" if reply.stopped else "HTTP 429 rate limited")
        _record_call(state, spec.stage, pages, reply, False, error)
        return None
    if not reply.error and spec.stage == "extract" and reply.finish == "length" and _split_window(state, task):
        _record_call(state, spec.stage, pages, reply, False, "truncated multi-page window; split in halves")
        return None
    parsed = parse_window_reply(reply.text, reply.finish, spec.stage, schema)
    error = reply.error or parsed.error
    if (spec.stage == "verification" or task.synthesis) and (reply.finish == "length" or parsed.more or parsed.salvaged):
        error = "incomplete independent reading"
    _record_call(state, spec.stage, pages, reply, not error and not parsed.salvaged,
                 error or ("salvaged truncated reply" if parsed.salvaged else None))
    if error:
        state.incomplete_pages.update(pages)
        return None
    return parsed


def _check_prefix(state, task, reading):
    """Warn about a restarted list. Equal items can be genuine occurrences, so keep both."""
    for path, values in _arrays(reading.data):
        for arrays, refs in task.prior.values():
            prefix = arrays.get(path)
            if not prefix or len(values) < len(prefix) or reading_key(prefix) != reading_key(values[:len(prefix)]):
                continue
            # A different cited printing of an equal item is evidence of progress.
            key = format_field_path(path)
            before = reference_positions(prefix, refs, key)
            after = reference_positions(prefix, reading.refs, key)
            if any(before[name] != after[name] for name in before.keys() & after.keys()):
                continue
            state.issues.append({"code": "possible_repeated_prefix", "path": list(path), "pages": list(task.pages)})
            break


def _read_window(state, task, source, schema, call, budget_check):
    current = task.synthesis.schema if task.synthesis else schema
    checks = verify.fields(current, state.scope == "records")
    # A premise index offers S-numbers for derived answers and only pages for ordinary fields.
    # Checkpoints and grounding must agree on which locations were offered.
    window = {p: 0 if checks else len(source.get_page(p).indexed_lines()) for p in task.pages}
    spec = _request(state, task, source, schema, budget_check, window)
    if spec is None:
        return None
    env = _answer(state, task, spec, current, call)
    if env is None:
        return None
    mark = continuation_digest(env, window, catalog=state.scope == "records") if env.more else None
    if mark in task.prior:
        state.incomplete_pages.update(task.pages)
        state.issues.append({"code": "repeated_continuation", "pages": list(task.pages)})
        return None
    premises, refused = [], []
    if checks:
        lines = task.synthesis.lines if task.synthesis else verify.numbered_lines(source, task.pages)
        if task.collect:
            verify.collect(state.selected, env.data, task.collect, lines, continuation=task.stage == "continue")
        if verify.candidates(env.data, checks):
            independent = replace(
                spec, stage="verification",
                system=spec.system + "\nINDEPENDENT CHECK: Read the pages afresh. Check the subject, period, "
                       "units and sign of every premise. Return null unless all required facts are visible.",
            )
            second = None
            if budget_check is None or budget_check(independent):
                second = _answer(state, task, independent, current, call)
            else:
                state.incomplete_pages.update(task.pages)
            env.data, premises, refused = verify.settle(
                env.data, second.data if second else {}, checks, lines,
                schema=current, local=bool(task.synthesis),
            )
            for path in refused:
                state.issues.append({"code": "derived_unverified", "path": list(path), "pages": list(task.pages)})
    reading = _validate_window(state, window, current, task, env, premises, refused)
    if mark:
        task.prior[mark] = (dict(_arrays(reading.data)), reading.refs)
    elif task.prior:
        _check_prefix(state, task, reading)
    if not task.synthesis:
        state.read_pages.update(task.pages)
        if not (state.rate_limited or state.stopped):
            _continue_window(state, schema, task, env, reading)
    return reading


def run_vision(
    source: DocumentIndex,
    schema: Schema,
    call_fn: Callable[[CallSpec], ModelReply],
    options: VisionOptions | None = None,
    *,
    source_name: str = "",
    budget_check: Callable[[CallSpec], bool] | None = None,
    chunks: int = 1,
    start_page: int | None = None,
    on_prefix: Callable[[Done], None] | None = None,
) -> Done:
    """Read windows independently. A durable planner can yield several missing calls in one round.

    Only completed outputs enter the merge, in physical order even if the researcher started elsewhere.
    The transport owns replay and concurrency. The reader never runs PDFium on multiple threads.
    """
    scope = "records" if schema.record_scope == "records" else "document"
    state = _Reading(scope, options or VisionOptions(), source_name, durable=on_prefix is not None)
    if scope == "document" and not schema.record_nodes and not schema.document_nodes:
        return _finalize(state, schema)

    # Plan once in physical order. Only the provider budget check or a length
    # cut can split a window, so an estimate never overrides a saved partition.
    size = state.options.max_pages_per_window
    if not 1 <= size <= 4:
        raise ValueError("A PDF window must contain one to four pages")
    windows = [_WindowTask(pages) for pages in batched(range(1, source.num_pages + 1), size)]
    if start_page:
        windows.sort(key=lambda w: min(abs(p - start_page) for p in w.pages))
    state.queue.extend(windows)
    readings = []

    def stable_prefix(pending=()):
        # An earlier failure is a hole just like an outstanding call. Keep completed
        # chunks of its page, but don't assign an ordinal to any later Catalog row.
        limit = min((t.pages[0] for t in pending if not t.synthesis), default=source.num_pages + 1)
        if scope == "records":
            limit = min(limit, min(state.incomplete_pages - state.exhausted_pages, default=limit))
        ready = [r for r in readings if r.task.pages[0] <= limit]
        state.read_pages.intersection_update(p for r in ready for p in r.task.pages)
        state.incomplete_pages.update(p for t in pending for p in t.pages)
        state.incomplete_pages.update(range(limit, source.num_pages + 1))
        return ready

    def assemble(outputs):
        grounder = BoxGrounder(source, catalog=scope == "records")
        ordered = sorted(outputs, key=lambda it: it.task.pages[0])
        if grounder.catalog:
            grounder.index_record_rows(schema, ((r.task.pages, r.data["records"]) for r in ordered))
        for reading in ordered:
            _merge_window(state, grounder, reading)
        return _finalize(state, schema)

    while state.queue:
        waiting = []
        while state.queue:
            task = state.queue.popleft()
            try:
                output = _read_window(state, task, source, schema, call_fn, budget_check)
            except (NeedsCall, Boundary) as signal:
                waiting.append(task)
                stop = signal
                if isinstance(signal, Boundary) or len(waiting) >= chunks:
                    break
            else:
                if output:
                    readings.append(output)
        if waiting:
            if readings and on_prefix:
                if ready := stable_prefix([*waiting, *state.queue]):
                    on_prefix(assemble(ready))
            raise stop
        if state.selected and not state.incomplete_pages:
            state.queue.extend(_WindowTask(group.pages, synthesis=group)
                               for group in verify.syntheses(schema, state.selected, state.issues))
            state.selected.clear()

    if on_prefix and scope == "records" and state.incomplete_pages:
        readings = stable_prefix()
    return assemble(readings)
