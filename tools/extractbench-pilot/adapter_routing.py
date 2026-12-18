"""Benchmark-only Article vs Catalog automatic routing, metadata lifting, and collision handling.

Keeps FREE core's `RecordScope` explicit: automatic strategy selection lives strictly in this
benchmark adapter prior to calling `kei_exp`. Reuses constraint & `allowedValues` fixes from
`adapter_constraints.py`.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

_THIS_DIR = str(Path(__file__).resolve().parent)
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

from adapter_constraints import (  # noqa: E402
    FIELD_TYPE_TOKENS,
    _format_constraint_notes,
    _is_valid_allowed_values,
    _merge_all_of,
    _summarize_branch,
    normalized,
)

_META_PREFIX_RE = re.compile(r"^__free_meta(?:_(\d+))?__(.+)$")
_SEG_PAGE_RE = re.compile(r"^p(\d+)_s\d+")
_MAX_EXTERNAL_SCALAR_LEAVES = 12


def _make_resolver(root_schema: dict[str, Any]):
    def resolve(raw: dict[str, Any]) -> dict[str, Any]:
        part = dict(raw)
        while "$ref" in part:
            target: Any = root_schema
            ref = part.pop("$ref")
            if not isinstance(ref, str) or not ref.startswith("#/"):
                raise ValueError("only local schema references are supported")
            for name in ref[2:].split("/"):
                target = target[name.replace("~1", "/").replace("~0", "~")]
            part = resolve(target) | part
        if "allOf" in part and isinstance(part["allOf"], list):
            branches = [resolve(branch) for branch in part.pop("allOf")]
            part = _merge_all_of(branches) | part
        for key in ("anyOf", "oneOf"):
            if key in part:
                raw_branches = part.pop(key) or ()
                non_null = [
                    resolve(s)
                    for s in raw_branches
                    if isinstance(s, dict) and s.get("type") != "null"
                ]
                if len(non_null) == 1:
                    part = non_null[0] | part
                elif len(non_null) > 1:
                    types = [b.get("type", "string") for b in non_null]
                    unique_types = list(dict.fromkeys(types))
                    summaries = [_summarize_branch(b) for b in non_null]
                    note = f"Allowed variants ({key}): {' OR '.join(summaries)}."
                    obj_branches = [b for b in non_null if b.get("type") == "object" or "properties" in b]
                    arr_branches = [b for b in non_null if b.get("type") == "array" or "items" in b]
                    if obj_branches:
                        merged_props: dict[str, Any] = {}
                        for ob in obj_branches:
                            for p_k, p_v in (ob.get("properties") or {}).items():
                                merged_props.setdefault(p_k, p_v)
                        base_branch: dict[str, Any] = {"type": "object", "properties": merged_props, "_union_note": note}
                    elif arr_branches:
                        first_arr = arr_branches[0]
                        items_spec = first_arr.get("items")
                        if len(arr_branches) > 1 and all(isinstance(a.get("items"), dict) for a in arr_branches):
                            arr_item_props: dict[str, Any] = {}
                            for ab in arr_branches:
                                resolved_it = resolve(ab["items"])
                                for p_k, p_v in (resolved_it.get("properties") or {}).items():
                                    arr_item_props.setdefault(p_k, p_v)
                            if arr_item_props:
                                items_spec = {"type": "object", "properties": arr_item_props}
                        base_branch = {"type": "array", **({"items": items_spec} if items_spec is not None else {}), "_union_note": note}
                    else:
                        if set(unique_types) <= {"integer", "number"}:
                            chosen_type = "number"
                        elif len(unique_types) == 1:
                            chosen_type = unique_types[0]
                        elif "string" in unique_types:
                            chosen_type = "string"
                        else:
                            chosen_type = unique_types[0]
                        merged_enums: list[Any] = []
                        for b in non_null:
                            if isinstance(b.get("enum"), list):
                                merged_enums.extend(v for v in b["enum"] if v is not None and v not in merged_enums)
                            if "const" in b and b["const"] is not None and b["const"] not in merged_enums:
                                merged_enums.append(b["const"])
                        base_branch = {"type": chosen_type, "_union_note": note}
                        all_bounded = all(
                            isinstance(b.get("enum"), list) or "const" in b
                            for b in non_null
                        )
                        if all_bounded and len(unique_types) == 1 and chosen_type == "string" and merged_enums:
                            base_branch["enum"] = merged_enums
                    part = base_branch | part
                    part["_union_branches"] = non_null
        if isinstance(part.get("type"), list):
            non_null_types = [t for t in part["type"] if t != "null"]
            if len(non_null_types) == 1:
                part["type"] = non_null_types[0]
            elif len(non_null_types) > 1:
                note = f"Union types: {' or '.join(non_null_types)}."
                part["_union_note"] = " ".join(filter(None, (part.get("_union_note"), note)))
                if set(non_null_types) <= {"integer", "number"}:
                    part["type"] = "number"
                elif "string" in non_null_types:
                    part["type"] = "string"
                else:
                    part["type"] = non_null_types[0]
        if "type" not in part:
            if "properties" in part:
                part["type"] = "object"
            elif "items" in part:
                part["type"] = "array"
            elif "const" in part:
                val = part["const"]
                if isinstance(val, bool):
                    part["type"] = "boolean"
                elif isinstance(val, int):
                    part["type"] = "integer"
                elif isinstance(val, float):
                    part["type"] = "number"
                else:
                    part["type"] = "string"
            elif isinstance(part.get("enum"), list):
                non_null_vals = [v for v in part["enum"] if v is not None]
                if non_null_vals and all(isinstance(v, bool) for v in non_null_vals):
                    part["type"] = "boolean"
                elif non_null_vals and all(type(v) is int for v in non_null_vals):
                    part["type"] = "integer"
                elif non_null_vals and all(
                    isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null_vals
                ):
                    part["type"] = "number"
                else:
                    part["type"] = "string"
            else:
                part["type"] = "string"
        return part

    return resolve


def _notes(part: dict[str, Any], name: str = "") -> str:
    text = str(part.get("description") or "").strip()
    title = str(part.get("title") or "").strip()
    if title and title.casefold() != name.replace("_", " ").casefold() and not text.startswith(title):
        text = (title + " " + text).strip()
    return text


def _build_nodes(parent: dict[str, Any], resolve, prefix: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for name, raw in (parent.get("properties") or {}).items():
        spec = resolve(raw)
        path = (*prefix, name)
        kind = spec["type"]
        node: dict[str, Any] = {
            "id": str(uuid5(NAMESPACE_URL, json.dumps(path))),
            "name": name,
            "type": kind,
        }
        fields = spec
        if kind == "array":
            fields = resolve(spec.get("items") or {})
            if fields["type"] != "object":
                node["itemType"] = fields["type"]
        if fields["type"] == "object":
            node["children"] = _build_nodes(fields, resolve, path)
        descriptions = [_notes(spec, name)]
        if fields is not spec:
            descriptions.append(_notes(fields))
        enum = [v for v in fields.get("enum", ()) if v is not None]
        extra_enum: list[Any] | None = None
        if _is_valid_allowed_values(kind, enum):
            node["allowedValues"] = enum
        elif enum:
            extra_enum = enum
        constraint_note = _format_constraint_notes(fields, extra_enum=extra_enum)
        if constraint_note:
            descriptions.append(constraint_note)
        if fields is not spec:
            arr_notes = []
            if "minItems" in spec and spec["minItems"] is not None:
                arr_notes.append(f"Minimum items: {spec['minItems']}.")
            if "maxItems" in spec and spec["maxItems"] is not None:
                arr_notes.append(f"Maximum items: {spec['maxItems']}.")
            if arr_notes:
                descriptions.append(" ".join(arr_notes))
        description = " ".join(dict.fromkeys(d for d in descriptions if d))
        if description:
            node["description"] = description
        out.append(node)
    return out


def _has_reserved_item_name(spec: dict[str, Any], resolve) -> bool:
    if spec.get("type") == "array":
        item = resolve(spec["items"])
        if item.get("type") == "object":
            props = item.get("properties") or {}
            if "_item_text" in props:
                return True
            return any(_has_reserved_item_name(resolve(child), resolve) for child in props.values())
    elif spec.get("type") == "object":
        return any(_has_reserved_item_name(resolve(child), resolve) for child in (spec.get("properties") or {}).values())
    return False


def _external_scalar_count(spec: dict[str, Any], resolve) -> int | None:
    """Count external scalar leaves; return None if an external property contains an array (high complexity)."""
    if "_union_branches" in spec:
        counts: list[int] = []
        for branch in spec["_union_branches"]:
            cnt = _external_scalar_count(branch, resolve)
            if cnt is None:
                return None
            counts.append(cnt)
        return max(counts, default=0)
    kind = spec.get("type", "string")
    if kind == "array":
        return None
    if kind == "object":
        props = spec.get("properties") or {}
        if not props:
            return 0
        total = 0
        for child_raw in props.values():
            child_count = _external_scalar_count(resolve(child_raw), resolve)
            if child_count is None:
                return None
            total += child_count
        return total
    return 1


_HEADER_STEM_ALIASES = {
    "desc": "description",
    "qty": "quantity",
    "unit": "quantity",
    "amt": "amount",
    "num": "number",
    "no": "number",
    "pct": "percent",
    "percentage": "percent",
    "rate": "percent",
    "ccy": "currency",
    "curr": "currency",
    "id": "identifier",
}
_GENERIC_COL_STOPWORDS = frozenset({"rc", "the", "a", "an", "of", "in", "for", "to", "and", "or"})


def _stem_header_token(tok: str) -> set[str]:
    out = {tok}
    base = tok
    if len(tok) > 4 and tok.endswith("ies"):
        base = tok[:-3] + "y"
    elif len(tok) > 3 and tok.endswith("s") and not tok.endswith("ss"):
        base = tok[:-1]
    out.add(base)
    if base in _HEADER_STEM_ALIASES:
        out.add(_HEADER_STEM_ALIASES[base])
    if tok in _HEADER_STEM_ALIASES:
        out.add(_HEADER_STEM_ALIASES[tok])
    return {t for t in out if t and t not in _GENERIC_COL_STOPWORDS}


def _tokenize_label(text: str) -> set[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    toks: set[str] = set()
    if "#" in text:
        toks.update({"number", "identifier"})
    if "%" in text:
        toks.update({"percent", "rate"})
    for raw_tok in re.split(r"[^a-z0-9]+", spaced.casefold()):
        if len(raw_tok) >= 2:
            toks.update(_stem_header_token(raw_tok))
    return toks


def _item_schema_tokens(item_spec: dict[str, Any], resolve) -> set[str]:
    tokens: set[str] = set()
    props = item_spec.get("properties") or {}
    for prop_name, raw_child in props.items():
        tokens.update(_tokenize_label(prop_name))
        child = resolve(raw_child)
        title = str(child.get("title") or "").strip()
        if title and title.casefold() != prop_name.casefold():
            tokens.update(_tokenize_label(title))
        if child.get("type") == "object":
            tokens.update(_item_schema_tokens(child, resolve))
        elif child.get("type") == "array" and isinstance(child.get("items"), dict):
            sub_item = resolve(child["items"])
            if sub_item.get("type") == "object":
                tokens.update(_item_schema_tokens(sub_item, resolve))
    return tokens


def _table_header_cols(table: Any) -> dict[int, str]:
    cells = getattr(table, "cells", None) if not isinstance(table, dict) else table.get("cells") or []
    rows_cells: dict[int, list[Any]] = {}
    for c in cells:
        r = getattr(c, "row", 0) if not isinstance(c, dict) else c.get("row", 0)
        rows_cells.setdefault(r, []).append(c)
    explicit_cols: dict[int, list[str]] = {}
    for r in sorted(rows_cells):
        r_cells = rows_cells[r]
        if any((getattr(c, "role", None) if not isinstance(c, dict) else c.get("role")) == "column_header" for c in r_cells):
            for c in r_cells:
                col = getattr(c, "column", 0) if not isinstance(c, dict) else c.get("column", 0)
                txt = str((getattr(c, "text", "") if not isinstance(c, dict) else c.get("text")) or "").strip()
                if txt:
                    explicit_cols.setdefault(col, []).append(txt)
    if explicit_cols:
        return {col: " / ".join(parts) for col, parts in explicit_cols.items()}

    # Unannotated fallback: inspect row 0 only when >=2 non-empty alpha-looking labels exist with body contrast.
    row0 = rows_cells.get(0) or []
    nonempty0 = [
        (getattr(c, "column", 0) if not isinstance(c, dict) else c.get("column", 0),
         " ".join(str((getattr(c, "text", "") if not isinstance(c, dict) else c.get("text")) or "").split()))
        for c in row0
    ]
    nonempty0 = [(col, txt) for col, txt in nonempty0 if txt]
    if len(nonempty0) >= 2 and all(
        any(ch.isalpha() for ch in txt) and len(txt) <= 48 and not re.fullmatch(r"[\s$€£¥+\-\u2212.,%\d/]+", txt)
        for _, txt in nonempty0
    ):
        row0_cols = {col: txt for col, txt in nonempty0}
        for r in sorted(k for k in rows_cells if k >= 1):
            for c in rows_cells[r]:
                col = getattr(c, "column", 0) if not isinstance(c, dict) else c.get("column", 0)
                txt = str((getattr(c, "text", "") if not isinstance(c, dict) else c.get("text")) or "").strip()
                if col in row0_cols and re.fullmatch(r"[\s$€£¥+\-\u2212.,%\d/]+", txt):
                    return row0_cols
    return {}


def _table_matches_item_schema(table: Any, item_tokens: set[str]) -> bool:
    header_cols = _table_header_cols(table)
    if not header_cols:
        return True
    # Ignore 1-char placeholder header mock (e.g. single header cell "A") without real multi-column labels.
    if len(header_cols) == 1 and len(next(iter(header_cols.values())).strip()) <= 2:
        return True
    if not item_tokens:
        return True
    matched_cols = 0
    for hdr_txt in header_cols.values():
        htoks = _tokenize_label(hdr_txt)
        if htoks & item_tokens or any(
            len(ht) >= 4 and len(it) >= 4 and (it.startswith(ht) or ht.startswith(it))
            for ht in htoks for it in item_tokens
        ):
            matched_cols += 1
    needed = 2 if len(header_cols) >= 3 else 1
    return matched_cols >= needed


def _evidence_has_repeated_structure(
    evidence: Any,
    *,
    item_spec: dict[str, Any] | None = None,
    resolve=None,
) -> bool:
    """Whether parsed `evidence` exhibits >=2 schema-compatible table rows or >=2 repeated list items."""
    if evidence is None:
        return True
    passages = getattr(evidence, "passages", None)
    if passages is None and isinstance(evidence, dict):
        passages = evidence.get("passages")
    if not passages:
        return False

    item_tokens = _item_schema_tokens(item_spec, resolve) if (item_spec is not None and resolve is not None) else set()
    list_run = 0
    for p in passages:
        label = (getattr(p, "label", None) if not isinstance(p, dict) else p.get("label")) or ""
        text = (getattr(p, "text", None) if not isinstance(p, dict) else p.get("text")) or ""
        table = getattr(p, "table", None) if not isinstance(p, dict) else p.get("table")
        if table is not None:
            cells = getattr(table, "cells", None) if not isinstance(table, dict) else table.get("cells") or []
            rows_cells: dict[int, list[Any]] = {}
            for c in cells:
                r = getattr(c, "row", 0) if not isinstance(c, dict) else c.get("row", 0)
                rows_cells.setdefault(r, []).append(c)
            populated_data_rows = 0
            for r_cells in rows_cells.values():
                if any((getattr(c, "role", None) if not isinstance(c, dict) else c.get("role")) == "column_header" for c in r_cells):
                    continue
                if any(str((getattr(c, "text", "") if not isinstance(c, dict) else c.get("text")) or "").strip() for c in r_cells):
                    populated_data_rows += 1
            if populated_data_rows >= 2 and _table_matches_item_schema(table, item_tokens):
                return True
        if label.lower() == "list-item" and text.strip():
            list_run += 1
            if list_run >= 2:
                return True
        elif label not in ("SectionHeader", "Title", "PageHeader", "PageFooter", "Footnote") and text.strip():
            list_run = 0

    return False


def _evidence_has_interrupted_tables(evidence: Any, item_nodes: list[dict[str, Any]] | None = None) -> bool:
    if evidence is None or isinstance(evidence, dict) or not hasattr(evidence, "passages"):
        return False
    try:
        from kei_exp.kie.extract import discovery
    except ImportError:
        parsing_src = str(Path(__file__).resolve().parents[2] / "apps" / "parsing_service" / "src")
        if parsing_src not in sys.path:
            sys.path.insert(0, parsing_src)
        from kei_exp.kie.extract import discovery
    return discovery.has_interrupted_regular_tables(evidence, schema_nodes=item_nodes or None)


def select_strategy(
    schema_dict: dict[str, Any],
    evidence: Any = None,
    *,
    allow_lift: bool = True,
) -> tuple[str, str | None]:
    """Select `'catalog'` (with collection name) or `'article'` (`None`) using schema + evidence structure.

    Candidate Catalog rule:
    - Public schema has **exactly 1** property of type `array` with `items.type == "object"`.
    - Low external complexity: all other top-level properties are simple scalars / non-array metadata
      (<= `_MAX_EXTERNAL_SCALAR_LEAVES` leaves total, no additional arrays); requires `allow_lift=True`
      when external properties are present.
    - No reserved `_item_text` list-child name.
    - When `evidence` is supplied, the source exhibits repeated visible list/table structure
      (a single `Table` with >= 2 populated data rows or >= 2 repeated list items in the same list),
      and does NOT exhibit Docling-split / interrupted same-column or schema-matched tables separated
      by non-furniture, non-heading passages.
    """
    resolve = _make_resolver(schema_dict)
    root = resolve(schema_dict)
    if root.get("type") != "object":
        return "article", None
    props = root.get("properties") or {}
    if not props:
        return "article", None

    object_arrays: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
    other_props: list[tuple[str, dict[str, Any]]] = []

    for name, raw in props.items():
        spec = resolve(raw)
        branches = spec.get("_union_branches") or [spec]
        array_branches = [b for b in branches if b.get("type") == "array"]
        if array_branches:
            if len(branches) > 1 and len(array_branches) != len(branches):
                return "article", None
            item_spec = resolve(array_branches[0].get("items") or {})
            if item_spec.get("type") == "object" and (item_spec.get("properties") or {}):
                object_arrays.append((name, array_branches[0], item_spec))
                continue
            return "article", None
        other_props.append((name, spec))

    if len(object_arrays) != 1:
        return "article", None
    if not allow_lift:
        return "article", None

    collection_name, collection_spec, item_spec = object_arrays[0]
    if _has_reserved_item_name(collection_spec, resolve):
        return "article", None

    external_leaves = 0
    for _, spec in other_props:
        cnt = _external_scalar_count(spec, resolve)
        if cnt is None:
            return "article", None
        external_leaves += cnt
    if external_leaves > _MAX_EXTERNAL_SCALAR_LEAVES:
        return "article", None

    if evidence is not None and not _evidence_has_repeated_structure(evidence, item_spec=item_spec, resolve=resolve):
        return "article", None
    if evidence is not None and _evidence_has_interrupted_tables(
        evidence, _build_nodes(item_spec, resolve, (collection_name,)),
    ):
        return "article", None

    return "catalog", collection_name


def _namespace_meta_name(name: str, used_names: set[str]) -> str:
    candidate = f"__free_meta__{name}"
    if candidate not in used_names:
        return candidate
    idx = 2
    while f"__free_meta_{idx}__{name}" in used_names:
        idx += 1
    return f"__free_meta_{idx}__{name}"


def _public_meta_name_for_node(node: dict[str, Any]) -> str:
    name = node["name"]
    match = _META_PREFIX_RE.fullmatch(name)
    if match:
        candidate = match.group(2)
        if node.get("id") == str(uuid5(NAMESPACE_URL, json.dumps((candidate,)))):
            return candidate
    return name


def _finalize_description(description: str, fields: list[dict[str, Any]]) -> str:
    if len(description) > 1000 and fields:
        split = description.rfind(". ", 0, 1000) + 1 or 1000
        fields[0]["description"] = "\n".join(
            filter(None, (fields[0].get("description"), "Document: " + description[split:].strip()))
        )
        description = description[:split]
    return description


def prepare_metadata_schema(schema: dict[str, Any]) -> dict[str, Any] | None:
    """Build an Article `document`-scope schema containing only the non-collection metadata fields."""
    resolve = _make_resolver(schema)
    root = resolve(schema)
    props = root.get("properties") or {}
    meta_props = {}
    for name, raw in props.items():
        spec = resolve(raw)
        if spec["type"] == "array" and resolve(spec["items"])["type"] == "object":
            continue
        meta_props[name] = raw
    if not meta_props:
        return None
    meta_parent = {"type": "object", "properties": meta_props}
    fields = _build_nodes(meta_parent, resolve, ())
    desc = _finalize_description(_notes(root), fields)
    return {
        "recordDescription": desc or "Document metadata",
        "recordScope": "document",
        "schemaNodes": fields,
    }


def prepare(
    schema: dict[str, Any],
    evidence: Any = None,
    *,
    separate_header_read: bool = False,
    allow_lift: bool = True,
) -> tuple[dict[str, Any], str | None]:
    """Translate a public JSON Schema into a FREE SchemaDefinition, routing eligible schemas to Catalog."""
    resolve = _make_resolver(schema)
    root = resolve(schema)
    strategy, collection = select_strategy(schema, evidence, allow_lift=allow_lift)
    root_desc = _notes(root)

    if strategy == "article" or collection is None:
        fields = _build_nodes(root, resolve, ())
        desc = _finalize_description(root_desc, fields)
        return {
            "recordDescription": desc or "Document",
            "recordScope": "document",
            "schemaNodes": fields,
        }, None

    props = root.get("properties") or {}
    col_raw = props[collection]
    col_spec = resolve(col_raw)
    item_spec = resolve(col_spec["items"])
    row_nodes = _build_nodes(item_spec, resolve, (collection,))
    used_names = {n["name"] for n in row_nodes}

    meta_nodes: list[dict[str, Any]] = []
    if not separate_header_read:
        for name, raw in props.items():
            if name == collection:
                continue
            built = _build_nodes({"type": "object", "properties": {name: raw}}, resolve, ())
            for node in built:
                node["valueSource"] = "document"
                if node["name"] in used_names:
                    orig = node["name"]
                    node["name"] = _namespace_meta_name(orig, used_names)
                    existing_desc = node.get("description", "")
                    prefix = f"Document-level {orig}"
                    node["description"] = f"{prefix}: {existing_desc}" if existing_desc else prefix
                used_names.add(node["name"])
                meta_nodes.append(node)

    all_nodes = [*row_nodes, *meta_nodes]
    desc = " ".join(filter(None, (collection, _notes(col_spec, collection), _notes(item_spec), root_desc)))
    desc = _finalize_description(desc, all_nodes)
    return {
        "recordDescription": desc or "Document",
        "recordScope": "records",
        "schemaNodes": all_nodes,
    }, collection


def _project_citations(
    evidence_links: list[dict[str, Any]],
    data: Any,
    sizes: dict[int, tuple[float, float]],
    *,
    collection: str | None,
    record_count: int,
    meta_public_map: dict[str, str],
    citations: dict[tuple[str, int], tuple[int, dict[tuple[float, float, float, float] | None, None]]],
    from_metadata_read: bool = False,
) -> None:
    for link in evidence_links:
        if (
            link.get("kind") == "proposal"
            or link.get("reason") == "value_not_in_quote"
            or link.get("support") == "proposal"
        ):
            continue
        path = link.get("path", [])
        if len(path) < 3 or path[0] != "records" or type(path[1]) is not int:
            continue
        index = path[1]
        if from_metadata_read:
            if index != 0:
                continue
            parts = list(path[2:])
        else:
            if not (0 <= index < record_count) or (not collection and index):
                continue
            parts = list(path[2:])
            if collection:
                if parts and parts[0] in meta_public_map:
                    continue
                parts = [collection, index, *parts]
        value: Any = data
        field = ""
        for part in parts:
            if isinstance(part, str) and isinstance(value, dict) and part in value:
                field += ("." if field else "") + part
            elif type(part) is int and isinstance(value, list) and 0 <= part < len(value):
                field += f"[{part}]"
            else:
                value = None
                break
            value = value[part]
        if value is None or (isinstance(value, str) and not value.strip()) or isinstance(value, (dict, list)):
            continue

        def _resolve_page(source: dict[str, Any], fallback_page: int | None = None) -> int | None:
            page = source.get("page")
            if type(page) is int and page >= 1:
                return page
            seg = source.get("segment")
            if isinstance(seg, str):
                match = _SEG_PAGE_RE.match(seg)
                if match:
                    return int(match.group(1))
            return fallback_page

        def add(source: dict[str, Any], priority: int, boxes: list[Any], *, fallback_page: int | None = None) -> None:
            page = _resolve_page(source, fallback_page)
            if type(page) is not int or page < 1:
                return
            valid = [b for box in boxes if (b := normalized(box, sizes.get(page)))]
            if not valid:
                priority = 0
            key = (field, page)
            if key not in citations or priority > citations[key][0]:
                citations[key] = (priority, {})
            if citations[key][0] == priority:
                citations[key][1].update(dict.fromkeys(valid or [None]))

        def supports(source: dict[str, Any]) -> bool:
            if (
                source.get("kind") == "proposal"
                or source.get("reason") == "value_not_in_quote"
                or source.get("support") == "proposal"
            ):
                return False
            has_reported = "value" in source or "modelValue" in source
            reported = source["value"] if "value" in source else source.get("modelValue")
            return (
                source.get("path", path) == path
                and source.get("record", index) == index
                and (not has_reported or (reported == value and isinstance(reported, bool) == isinstance(value, bool)))
            )

        if not supports(link):
            continue
        link_page = _resolve_page(link)
        add(link, 1, [link.get("bbox_pt")])
        for group in link.get("alternative_boxes_pt") or []:
            if isinstance(group, dict):
                group_boxes = list(group.get("boxes_pt") or ([group["bbox_pt"]] if "bbox_pt" in group else []))
                group_page = _resolve_page(group)
                if group_page is None:
                    for gspan in group.get("spans") or ():
                        if isinstance(gspan, dict):
                            group_page = _resolve_page(gspan)
                            if group_page is not None:
                                break
                add(group, 3, group_boxes, fallback_page=group_page or link_page)
            else:
                add(link, 3, [group], fallback_page=link_page)
        add(link, 3, link.get("value_boxes_pt") or [])
        for span in (link.get("location") or link).get("spans") or []:
            if isinstance(span, dict) and supports(span):
                add(span, 2, [span.get("bbox_pt")], fallback_page=link_page)


def _raw_allows_null(raw_spec: dict[str, Any], root_schema: dict[str, Any], seen: set[str] | None = None) -> bool:
    if not isinstance(raw_spec, dict):
        return False
    if "$ref" in raw_spec:
        ref = raw_spec["$ref"]
        if isinstance(ref, str) and ref.startswith("#/"):
            seen_refs = set(seen or ())
            if ref in seen_refs:
                return False
            seen_refs.add(ref)
            target: Any = root_schema
            for name in ref[2:].split("/"):
                target = target[name.replace("~1", "/").replace("~0", "~")]
            if _raw_allows_null(target, root_schema, seen_refs):
                return True
    t = raw_spec.get("type")
    if t == "null" or (isinstance(t, list) and "null" in t):
        return True
    for key in ("anyOf", "oneOf", "allOf"):
        for branch in raw_spec.get(key) or ():
            if _raw_allows_null(branch, root_schema, seen):
                return True
    return False


def _select_union_object_branch(val: dict[str, Any], raw_node: dict[str, Any], root_schema: dict[str, Any], resolve) -> dict[str, Any] | None:
    node = dict(raw_node)
    while "$ref" in node:
        ref = node.pop("$ref")
        if not isinstance(ref, str) or not ref.startswith("#/"):
            break
        target: Any = root_schema
        for name in ref[2:].split("/"):
            target = target[name.replace("~1", "/").replace("~0", "~")]
        node = dict(target) | node
    obj_branches: list[dict[str, Any]] = []
    for key in ("oneOf", "anyOf"):
        if isinstance(node.get(key), list):
            for raw_b in node[key]:
                if isinstance(raw_b, dict) and raw_b.get("type") != "null":
                    rb = resolve(raw_b)
                    if rb.get("type") == "object" or "properties" in rb:
                        obj_branches.append(rb)
    if len(obj_branches) < 2:
        return None
    best_branch: dict[str, Any] | None = None
    best_score = (-10**9, -10**9)
    for b in obj_branches:
        b_props = b.get("properties") or {}
        b_req = set(b.get("required") or ())
        disqualified = False
        score = 0
        for p_k, p_raw in b_props.items():
            p_spec = resolve(p_raw)
            v_k = val.get(p_k)
            if "const" in p_spec and v_k is not None:
                if v_k == p_spec["const"]:
                    score += 10
                else:
                    disqualified = True
                    break
            elif isinstance(p_spec.get("enum"), list) and v_k is not None:
                if v_k in p_spec["enum"]:
                    score += 5
                else:
                    disqualified = True
                    break
        if disqualified:
            continue
        non_null_hits = sum(1 for k in b_props if val.get(k) is not None)
        missing_req = sum(1 for k in b_req if val.get(k) is None)
        cand_score = (score + non_null_hits * 2 - missing_req * 3, -len(b_req))
        if cand_score > best_score:
            best_score = cand_score
            best_branch = b
    return best_branch


def _sanitize_for_public_schema(data: Any, public_schema: dict[str, Any]) -> Any:
    try:
        import adapter_constraints
        helper = getattr(adapter_constraints, "sanitize_for_public_schema", None)
        if callable(helper):
            return helper(data, public_schema)
    except Exception:
        pass
    resolve = _make_resolver(public_schema)

    def _clean(val: Any, raw_node: dict[str, Any]) -> Any:
        union_obj = _select_union_object_branch(val, raw_node, public_schema, resolve) if isinstance(val, dict) else None
        spec = union_obj if union_obj is not None else resolve(raw_node)
        kind = spec.get("type")
        if isinstance(val, dict) and kind == "object":
            props = spec.get("properties") or {}
            req = set(spec.get("required") or ())
            out: dict[str, Any] = {}
            for k, item_v in val.items():
                raw_prop = props.get(k)
                if raw_prop is None:
                    if union_obj is None:
                        out[k] = item_v
                    continue
                prop_spec = resolve(raw_prop)
                nullable = _raw_allows_null(raw_prop, public_schema)
                if item_v is None:
                    if k in req:
                        if prop_spec.get("type") == "array" and not nullable:
                            out[k] = []
                        else:
                            out[k] = None
                    elif nullable:
                        out[k] = None
                    continue
                out[k] = _clean(item_v, raw_prop)
            return out
        if isinstance(val, list) and kind == "array" and isinstance(spec.get("items"), dict):
            return [_clean(elem, spec["items"]) for elem in val]
        return val

    return _clean(data, public_schema)


def project(
    collection: str | None,
    result: dict[str, Any],
    sizes: dict[int, tuple[float, float]],
    *,
    metadata_result: dict[str, Any] | None = None,
    public_schema: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Project FREE extraction output into public `extracted_data` and COCO `field_citations`.

    Handles `unified.py` L3102-3104 metadata lifting when `records` is non-empty, strips lifted
    document/filename metadata from each collection item while preserving colliding row field names,
    reverse-maps `__free_meta__` namespaced metadata fields, and optionally merges a separate
    Article `metadata_result` (`separate_header_read=True`).
    """
    records = result["records"]
    schema_nodes = (result.get("schema") or {}).get("schemaNodes") or []
    meta_nodes = [
        n for n in schema_nodes
        if isinstance(n, dict) and n.get("valueSource") in ("document", "source-filename")
    ]
    meta_public_map = {n["name"]: _public_meta_name_for_node(n) for n in meta_nodes}
    internal_meta_names = set(meta_public_map)

    raw_doc_values = result.get("document_values") or {}
    shared: dict[str, Any] = {
        meta_public_map.get(k, k): v for k, v in raw_doc_values.items()
    }
    if metadata_result is not None and metadata_result.get("records"):
        for k, v in metadata_result["records"][0].items():
            shared[k] = v
    elif collection and not shared and meta_nodes:
        if records:
            shared = {
                meta_public_map[n["name"]]: records[0].get(n["name"])
                for n in meta_nodes
            }
        else:
            shared = {meta_public_map[n["name"]]: None for n in meta_nodes}

    if collection:
        data: dict[str, Any] = {
            **shared,
            collection: [
                {k: v for k, v in row.items() if k not in internal_meta_names}
                for row in records
            ],
        }
    else:
        data = {**shared, **(records[0] if records else {})}

    citations: dict[tuple[str, int], tuple[int, dict[tuple[float, float, float, float] | None, None]]] = {}
    _project_citations(
        result.get("evidence", []),
        data,
        sizes,
        collection=collection,
        record_count=len(records),
        meta_public_map=meta_public_map,
        citations=citations,
        from_metadata_read=False,
    )
    if metadata_result is not None:
        _project_citations(
            metadata_result.get("evidence", []),
            data,
            sizes,
            collection=collection,
            record_count=len(metadata_result.get("records", [])),
            meta_public_map={},
            citations=citations,
            from_metadata_read=True,
        )

    if public_schema is not None:
        data = _sanitize_for_public_schema(data, public_schema)

    return {
        "extracted_data": data,
        "field_citations": [
            {"field_path": field, "page": page, "bbox": list(box) if box else None}
            for (field, page), (_, boxes) in citations.items()
            for box in boxes
        ],
    }


def combine_accounting(
    primary_result: dict[str, Any],
    metadata_result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Sum calls, input/output tokens, and wall-clock seconds across primary and optional separate header read."""
    results = [primary_result, *([metadata_result] if metadata_result is not None else [])]
    calls = [c for r in results for c in (r.get("calls") or ())]
    return {
        "calls": len(calls),
        "input_tokens": sum((c.get("input_tokens") or 0) for c in calls),
        "output_tokens": sum((c.get("output_tokens") or 0) for c in calls),
        "seconds": round(sum(float(r.get("seconds") or 0.0) for r in results), 3),
    }
