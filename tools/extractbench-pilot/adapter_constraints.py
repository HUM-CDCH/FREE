"""Translate public JSON Schemas and FREE extraction artifacts with full constraint fidelity.

Clean extension of the reference `adapter.py` pattern:
- Resolves local `$ref`, `anyOf`/`oneOf`, and `allOf` branches cleanly.
- Fixes `allowedValues` edge cases where `enum` contains empty/blank strings, non-strings,
  or `FIELD_TYPE_TOKENS` (`schema.py`), surfacing them safely as field notes instead.
- Formats `format`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
  `minLength`, `maxLength`, `multipleOf`, `const`, `examples`, and numeric/single-value `enum`
  into concise field descriptions without violating `OpenAIChat` strict `json_schema` rules.
- Preserves explicit `0`, `0.0`, and `False` values in constraints and projected citations.
"""
from __future__ import annotations

import json
import math
import re
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from jsonschema.validators import validator_for
from referencing import Registry

from adapter_base import citation_target

try:
    from kei_exp.kie.extract.schema import FIELD_TYPE_TOKENS
except Exception:  # pragma: no cover - standalone import fallback
    FIELD_TYPE_TOKENS = frozenset(
        {"verbatim-string", "string", "date", "number", "integer", "boolean", "object", "array"}
    )

_FORMAT_HINTS = {
    "date": "ISO date YYYY-MM-DD",
    "date-time": "ISO 8601 date-time",
    "time": "HH:MM:SS",
    "email": "email address",
    "uri": "URI",
    "uuid": "UUID",
}


def _merge_all_of(branches: list[dict[str, Any]]) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    props: dict[str, Any] = {}
    required: list[str] = []
    for branch in branches:
        for k, v in branch.items():
            if k == "properties" and isinstance(v, dict):
                props.update(v)
            elif k == "required" and isinstance(v, list):
                for item in v:
                    if item not in required:
                        required.append(item)
            else:
                merged[k] = v
    if props:
        merged["properties"] = props
    if required:
        merged["required"] = required
    return merged


def _summarize_branch(branch: dict[str, Any]) -> str:
    kind = str(branch.get("type") or "value")
    extras: list[str] = []
    if "const" in branch:
        extras.append(f"const={json.dumps(branch['const'], ensure_ascii=False)}")
    if isinstance(branch.get("enum"), list):
        vals = [v for v in branch["enum"] if v is not None]
        if vals:
            extras.append("enum=[" + ", ".join(json.dumps(v, ensure_ascii=False) for v in vals[:6]) + "]")
    if branch.get("format"):
        extras.append(f"format={branch['format']}")
    if branch.get("pattern"):
        extras.append(f"pattern={branch['pattern']}")
    bounds = [f"{op} {branch[k]}" for k, op in (("minimum", ">="), ("exclusiveMinimum", ">"), ("maximum", "<="), ("exclusiveMaximum", "<")) if branch.get(k) is not None]
    if bounds:
        extras.append(" ".join(bounds))
    return f"{kind} ({', '.join(extras)})" if extras else kind


def _format_constraint_notes(fields: dict[str, Any], extra_enum: list[Any] | None = None) -> str:
    parts: list[str] = []
    if fields.get("_union_note"):
        parts.append(str(fields["_union_note"]))
    if "const" in fields:
        parts.append(f"Required constant value (if stated): {json.dumps(fields['const'], ensure_ascii=False)}.")
    if extra_enum:
        formatted = ", ".join(json.dumps(v, ensure_ascii=False) for v in extra_enum)
        parts.append(f"Allowed values: {formatted}; null if unsupported.")
    if "format" in fields and fields["format"] is not None:
        fmt = str(fields["format"])
        hint = _FORMAT_HINTS.get(fmt)
        parts.append(f"Format: {fmt} ({hint})." if hint else f"Format: {fmt}.")
    if "pattern" in fields and fields["pattern"] is not None:
        parts.append(f"Pattern: {fields['pattern']}.")
    bounds: list[str] = []
    if "minimum" in fields and fields["minimum"] is not None:
        bounds.append(f">= {fields['minimum']}")
    if "exclusiveMinimum" in fields and fields["exclusiveMinimum"] is not None:
        bounds.append(f"> {fields['exclusiveMinimum']}")
    if "maximum" in fields and fields["maximum"] is not None:
        bounds.append(f"<= {fields['maximum']}")
    if "exclusiveMaximum" in fields and fields["exclusiveMaximum"] is not None:
        bounds.append(f"< {fields['exclusiveMaximum']}")
    if bounds:
        parts.append(f"Range: {' and '.join(bounds)}.")
    if "multipleOf" in fields and fields["multipleOf"] is not None:
        parts.append(f"Multiple of: {fields['multipleOf']}.")
    len_bounds: list[str] = []
    if "minLength" in fields and fields["minLength"] is not None:
        len_bounds.append(f">= {fields['minLength']}")
    if "maxLength" in fields and fields["maxLength"] is not None:
        len_bounds.append(f"<= {fields['maxLength']}")
    if len_bounds:
        parts.append(f"Length: {' and '.join(len_bounds)} characters.")
    if "examples" in fields and isinstance(fields["examples"], list) and fields["examples"]:
        exs = ", ".join(json.dumps(ex, ensure_ascii=False) for ex in fields["examples"][:3])
        parts.append(f"Examples: {exs}.")
    return " ".join(parts)


def _is_valid_allowed_values(kind: str, enum: list[Any]) -> bool:
    return (
        kind == "string"
        and len(enum) >= 2
        and all(isinstance(v, str) and bool(v.strip()) and v not in FIELD_TYPE_TOKENS for v in enum)
    )


def prepare(schema: dict[str, Any], *, allow_lift: bool = True) -> tuple[dict[str, Any], str | None]:
    def resolve(raw: dict[str, Any]) -> dict[str, Any]:
        part = dict(raw)
        while "$ref" in part:
            target: Any = schema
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
                        union_branches: list[dict[str, Any]] = []
                        for ob in obj_branches:
                            ob_props = ob.get("properties") or {}
                            for p_k, p_v in ob_props.items():
                                merged_props.setdefault(p_k, p_v)
                            union_branches.append({
                                "properties": sorted(str(p_k) for p_k in ob_props.keys()),
                                "required": sorted(str(r) for r in (ob.get("required") or ())),
                                "additionalProperties": ob.get("additionalProperties", True),
                            })
                        base_branch: dict[str, Any] = {
                            "type": "object",
                            "properties": merged_props,
                            "_union_note": note,
                            "_union_branches": union_branches,
                        }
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
                        all_constrained = all(isinstance(b.get("enum"), list) or "const" in b for b in non_null)
                        if len(unique_types) == 1 and chosen_type == "string" and merged_enums and all_constrained:
                            base_branch["enum"] = merged_enums
                    part = base_branch | part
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
                elif non_null_vals and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null_vals):
                    part["type"] = "number"
                else:
                    part["type"] = "string"
            else:
                part["type"] = "string"
        return part

    def notes(part: dict[str, Any], name: str = "") -> str:
        text = str(part.get("description") or "").strip()
        title = str(part.get("title") or "").strip()
        if title and title.casefold() != name.replace("_", " ").casefold() and not text.startswith(title):
            text = (title + " " + text).strip()
        return text

    def nodes(parent: dict[str, Any], prefix: tuple[str, ...] = ()):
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
                fields = resolve(spec["items"])
                if fields["type"] != "object":
                    node["itemType"] = fields["type"]
            if fields["type"] == "object":
                node["children"] = list(nodes(fields, path))
            descriptions = [notes(spec, name)]
            if fields is not spec:
                descriptions.append(notes(fields))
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
            yield node

    root = resolve(schema)
    collection: str | None = None
    description = notes(root)
    props = root.get("properties") or {}
    if allow_lift and len(props) == 1:
        name, raw = next(iter(props.items()))
        field = resolve(raw)
        if field["type"] == "array" and (item := resolve(field["items"]))["type"] == "object":
            collection, root = name, item
            description = " ".join(filter(None, (name, notes(field, name), notes(item), description)))
    fields = list(nodes(root, (collection,) if collection else ()))
    if len(description) > 1000 and fields:
        split = description.rfind(". ", 0, 1000) + 1 or 1000
        fields[0]["description"] = "\n".join(
            filter(None, (fields[0].get("description"), "Document: " + description[split:].strip()))
        )
        description = description[:split]
    return {
        "recordDescription": description or "Document",
        "recordScope": "records" if collection else "document",
        "schemaNodes": fields,
    }, collection


def normalized(box: Any, size: tuple[float, float] | None) -> tuple[float, float, float, float] | None:
    if not isinstance(box, (list, tuple)) or len(box) != 4 or not size or len(size) != 2:
        return None
    if any(type(n) not in (int, float) or not math.isfinite(n) for n in (*box, *size)):
        return None
    left, top, right, bottom = box
    width, height = size
    x, y = max(left, 0), max(top, 0)
    w, h = min(right, width) - x, min(bottom, height) - y
    if w > 0 and h > 0:
        return (x / width, y / height, w / width, h / height)
    return None


_META_PREFIX_RE = re.compile(r"^__free_meta(?:_(\d+))?__(.+)$")
_SEG_PAGE_RE = re.compile(r"^p(\d+)_")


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


def _public_meta_name(node: dict[str, Any]) -> str:
    name = node["name"]
    match = _META_PREFIX_RE.fullmatch(name)
    if match:
        candidate = match.group(2)
        if node.get("id") == str(uuid5(NAMESPACE_URL, json.dumps((candidate,)))):
            return candidate
    return name


def _resolve_public_node_with_seen(
    node: dict[str, Any],
    root: dict[str, Any],
    seen: frozenset[str] = frozenset(),
) -> tuple[dict[str, Any], frozenset[str]]:
    cur = dict(node)
    active_seen = seen
    while "$ref" in cur:
        target: Any = root
        ref = cur.pop("$ref")
        if not isinstance(ref, str) or not ref.startswith("#/") or ref in active_seen:
            break
        for part in ref[2:].split("/"):
            target = target[part.replace("~1", "/").replace("~0", "~")]
        if isinstance(target, dict):
            resolved_target, active_seen = _resolve_public_node_with_seen(target, root, active_seen | {ref})
            # A sibling constraint and its reference both apply to the same array.
            if "minItems" in resolved_target and "minItems" in cur:
                cur["minItems"] = max(resolved_target["minItems"], cur["minItems"])
            cur = resolved_target | cur
        else:
            break
    return cur, active_seen


def _resolve_public_node(
    node: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    return _resolve_public_node_with_seen(node, root, _seen)[0]


def _branch_specifies_type_or_union(
    branch: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> bool:
    rb, active_seen = _resolve_public_node_with_seen(branch, root, _seen)
    if "type" in rb or "properties" in rb or "items" in rb:
        return True
    for key in ("anyOf", "oneOf"):
        if isinstance(rb.get(key), list):
            return True
    all_of = rb.get("allOf")
    if isinstance(all_of, list):
        return any(
            isinstance(sub, dict) and _branch_specifies_type_or_union(sub, root, active_seen)
            for sub in all_of
        )
    return False


def _public_allows_null(
    node: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> bool:
    resolved, active_seen = _resolve_public_node_with_seen(node, root, _seen)
    t = resolved.get("type")
    if t == "null" or (isinstance(t, list) and "null" in t):
        return True
    for key in ("anyOf", "oneOf"):
        branches = resolved.get(key)
        if isinstance(branches, list) and any(
            isinstance(b, dict) and _public_allows_null(b, root, active_seen) for b in branches
        ):
            return True
    all_of = resolved.get("allOf")
    if isinstance(all_of, list) and all_of:
        if t is not None:
            return False
        constrained = [
            b for b in all_of
            if isinstance(b, dict) and _branch_specifies_type_or_union(b, root, active_seen)
        ]
        if constrained and all(_public_allows_null(b, root, active_seen) for b in constrained):
            return True
    return False


def _public_non_null_branches(
    node: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    resolved, active_seen = _resolve_public_node_with_seen(node, root, _seen)
    if resolved.get("type") == "null":
        return []
    for key in ("anyOf", "oneOf"):
        branches = resolved.get(key)
        if isinstance(branches, list):
            out: list[dict[str, Any]] = []
            for b in branches:
                if isinstance(b, dict):
                    out.extend(_public_non_null_branches(b, root, active_seen))
            return out if out else [resolved]
    all_of = resolved.get("allOf")
    if isinstance(all_of, list) and all_of:
        dict_branches = [b for b in all_of if isinstance(b, dict)]
        expanded_per_branch: list[list[dict[str, Any]]] = []
        for b in dict_branches:
            sub_branches = _public_non_null_branches(b, root, active_seen)
            if sub_branches:
                expanded_per_branch.append(sub_branches)
        if dict_branches and not expanded_per_branch:
            return []
        if len(expanded_per_branch) == 1 and not any(
            k in resolved for k in ("type", "properties", "items", "required", "additionalProperties")
        ):
            return expanded_per_branch[0]
        if any(len(sb) > 1 for sb in expanded_per_branch):
            outer_base = {k: v for k, v in resolved.items() if k != "allOf"}
            combos: list[list[dict[str, Any]]] = [[]]
            for sb in expanded_per_branch:
                next_combos: list[list[dict[str, Any]]] = []
                for prefix in combos:
                    for item in sb:
                        next_combos.append([*prefix, item])
                        if len(next_combos) >= 32:
                            break
                    if len(next_combos) >= 32:
                        break
                combos = next_combos
            return [
                {**outer_base, "allOf": combo} if (outer_base or len(combo) > 1) else combo[0]
                for combo in combos
            ]
    return [resolved]


def _public_primary_type(
    node: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> str | None:
    branches = _public_non_null_branches(node, root, _seen)
    for b in branches:
        t = b.get("type")
        if isinstance(t, str) and t != "null":
            return t
        if isinstance(t, list):
            non_null = [x for x in t if x != "null"]
            if non_null:
                return str(non_null[0])
        if "properties" in b:
            return "object"
        if "items" in b:
            return "array"
        all_of = b.get("allOf")
        if isinstance(all_of, list):
            for sub in all_of:
                if isinstance(sub, dict):
                    sub_type = _public_primary_type(sub, root, _seen)
                    if sub_type is not None:
                        return sub_type
    return None


def _find_items_schema(
    node: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> dict[str, Any] | None:
    for b in _public_non_null_branches(node, root, _seen):
        if isinstance(b.get("items"), dict):
            return b["items"]
        all_of = b.get("allOf")
        if isinstance(all_of, list):
            for sub in all_of:
                if isinstance(sub, dict):
                    found = _find_items_schema(sub, root, _seen)
                    if isinstance(found, dict):
                        return found
    return None


def _array_min_items(
    node: dict[str, Any], root: dict[str, Any], seen: frozenset[str] = frozenset(),
) -> int | None:
    """Find the array's lower bound through references, intersections and nullable unions."""
    spec, seen = _resolve_public_node_with_seen(node, root, seen)
    # Only alternatives that accept an array can lower a union's minimum.
    types = spec.get("type")
    if types is not None and types != "array" and not (isinstance(types, list) and "array" in types):
        return None
    if "const" in spec and not isinstance(spec["const"], list):
        return None
    if "enum" in spec and not any(isinstance(option, list) for option in spec["enum"]):
        return None
    minimum = spec.get("minItems") or 0
    for key in ("allOf", "anyOf", "oneOf"):
        limits = [
            limit for part in spec.get(key, [])
            if isinstance(part, dict) and (limit := _array_min_items(part, root, seen)) is not None
        ]
        if limits:
            minimum = max(minimum, max(limits) if key == "allOf" else min(limits))
    return minimum


def _merged_object_spec(node: dict[str, Any], root: dict[str, Any]) -> tuple[dict[str, Any], set[str]]:
    props: dict[str, Any] = {}
    required: set[str] = set()
    resolved = _resolve_public_node(node, root)
    candidates = [*_public_non_null_branches(resolved, root)]
    idx = 0
    while idx < len(candidates) and idx < 256:
        sub = candidates[idx]
        idx += 1
        if isinstance(sub.get("allOf"), list):
            for b in sub["allOf"]:
                if isinstance(b, dict):
                    candidates.extend(_public_non_null_branches(b, root))
    for cand in candidates:
        if isinstance(cand.get("properties"), dict):
            for k, v in cand["properties"].items():
                props.setdefault(k, v)
        if isinstance(cand.get("required"), list):
            required.update(str(r) for r in cand["required"])
    return props, required


def _branch_strict_additional(
    branch: dict[str, Any],
    root: dict[str, Any],
    _seen: frozenset[str] = frozenset(),
) -> bool:
    rb, active_seen = _resolve_public_node_with_seen(branch, root, _seen)
    if rb.get("additionalProperties") is False:
        return True
    all_of = rb.get("allOf")
    if isinstance(all_of, list):
        return any(
            isinstance(sub, dict) and _branch_strict_additional(sub, root, active_seen)
            for sub in all_of
        )
    return False


def _select_union_object_branch(
    value: dict[str, Any],
    branches: list[dict[str, Any]],
    root: dict[str, Any],
) -> tuple[dict[str, Any], set[str], bool, set[str]] | None:
    obj_specs: list[tuple[dict[str, Any], set[str], bool]] = []
    for raw_b in branches:
        b = _resolve_public_node(raw_b, root)
        if b.get("type") == "object" or "properties" in b or isinstance(b.get("allOf"), list):
            b_props, b_req = _merged_object_spec(b, root)
            if b_props:
                obj_specs.append((b_props, b_req, _branch_strict_additional(b, root)))
    if len(obj_specs) <= 1:
        return None
    all_branch_keys: set[str] = set()
    for b_props, _, _ in obj_specs:
        all_branch_keys.update(b_props.keys())

    def _matches_const_or_enum(val: Any, prop_schema: Any) -> bool:
        if not isinstance(prop_schema, dict):
            return False
        ps = _resolve_public_node(prop_schema, root)
        if "const" in ps:
            return val == ps["const"] and isinstance(val, bool) == isinstance(ps["const"], bool)
        if isinstance(ps.get("enum"), list):
            return any(val == item and isinstance(val, bool) == isinstance(item, bool) for item in ps["enum"])
        return False

    best: tuple[tuple[int, int, int, int, int], tuple[dict[str, Any], set[str], bool]] | None = None
    for b_props, b_req, strict_addl in obj_specs:
        req_match = 0
        prop_match = 0
        disc_match = 0
        excluded_non_null = 0
        missing_req = 0
        for r in b_req:
            v = value.get(r)
            if v is not None and not (isinstance(v, str) and not v.strip()):
                req_match += 1
            else:
                missing_req += 1
        for k, v in value.items():
            has_val = v is not None and not (isinstance(v, str) and not v.strip())
            if k in b_props:
                if has_val:
                    prop_match += 1
                    if _matches_const_or_enum(v, b_props[k]):
                        disc_match += 1
            elif strict_addl and has_val:
                excluded_non_null += 1
        score = (
            -excluded_non_null,
            disc_match,
            req_match - missing_req,
            prop_match,
            -len(b_req),
        )
        if best is None or score > best[0]:
            best = (score, (b_props, b_req, strict_addl))
    assert best is not None
    chosen_props, chosen_req, chosen_strict = best[1]
    other_keys = all_branch_keys - set(chosen_props.keys())
    return chosen_props, chosen_req, chosen_strict, other_keys


_INVALID_OBJECT = object()
_IndexMaps = dict[tuple[str | int, ...], dict[int, int]]


def _is_empty_row(value: Any) -> bool:
    """Whether an array item is an object in which no field, at any depth, holds a value."""

    def empty(part: Any) -> bool:
        if isinstance(part, dict):
            return all(empty(v) for v in part.values())
        if isinstance(part, list):
            return all(empty(v) for v in part)
        return part is None or (isinstance(part, str) and not part.strip())

    return isinstance(value, dict) and empty(value)


def _sanitize_value(
    value: Any,
    node: dict[str, Any],
    root: dict[str, Any],
    *,
    pre_path: tuple[str | int, ...] = (),
    allow_drop: bool = False,
    array_index_maps: _IndexMaps,
    drop_empty_rows: bool = False,
) -> Any:
    if isinstance(value, dict):
        resolved = _resolve_public_node(node, root)
        branches = _public_non_null_branches(resolved, root)
        union_choice = _select_union_object_branch(value, branches, root)
        other_branch_keys: set[str] = set()
        strict_addl = resolved.get("additionalProperties", True) is False
        if union_choice is not None:
            props, required, branch_strict, other_branch_keys = union_choice
            strict_addl = strict_addl or branch_strict
        else:
            props, required = _merged_object_spec(node, root)
        if not props:
            return value
        out: dict[str, Any] = {}
        for k, v in value.items():
            if k in other_branch_keys:
                continue
            prop_schema = props.get(k)
            if not isinstance(prop_schema, dict):
                if strict_addl:
                    continue
                out[k] = v
                continue
            child_allow_drop = allow_drop or (k not in required) or _public_allows_null(prop_schema, root)
            cleaned = _sanitize_value(
                v,
                prop_schema,
                root,
                pre_path=(*pre_path, k),
                allow_drop=child_allow_drop,
                array_index_maps=array_index_maps,
                drop_empty_rows=drop_empty_rows,
            )
            if cleaned is None or cleaned is _INVALID_OBJECT:
                if k in required:
                    if _public_primary_type(prop_schema, root) == "array" and not _public_allows_null(prop_schema, root):
                        out[k] = []
                    elif _public_allows_null(prop_schema, root):
                        out[k] = None
                    elif allow_drop:
                        return _INVALID_OBJECT
                    else:
                        out[k] = None
                elif _public_allows_null(prop_schema, root):
                    out[k] = None
                # Optional non-nullable key with value None (or collapsed object) is omitted.
            else:
                out[k] = cleaned
        for k in required:
            if k in out or k in value or k in other_branch_keys:
                continue
            prop_schema = props.get(k)
            if not isinstance(prop_schema, dict):
                if allow_drop:
                    return _INVALID_OBJECT
                continue
            if _public_primary_type(prop_schema, root) == "array" and not _public_allows_null(prop_schema, root):
                out[k] = []
            elif _public_allows_null(prop_schema, root):
                out[k] = None
            elif allow_drop:
                return _INVALID_OBJECT
            else:
                out[k] = None
        return out
    if isinstance(value, list):
        items_schema = _find_items_schema(node, root)
        if isinstance(items_schema, dict):
            item_allows_null = _public_allows_null(items_schema, root)
            candidates: list[tuple[int, Any, _IndexMaps]] = []
            for old_idx, item in enumerate(value):
                child_maps: _IndexMaps = {}
                cleaned = _sanitize_value(
                    item,
                    items_schema,
                    root,
                    pre_path=(*pre_path, old_idx),
                    allow_drop=True,
                    array_index_maps=child_maps,
                    drop_empty_rows=drop_empty_rows,
                )
                if cleaned is _INVALID_OBJECT:
                    continue
                if cleaned is None and not item_allows_null:
                    continue
                candidates.append((old_idx, cleaned, child_maps))

            # Invalid children can leave their parent empty. Only remaining rows count towards minItems.
            removable = len(candidates) - (_array_min_items(node, root) or 0) if drop_empty_rows else 0
            kept: list[Any] = []
            index_map: dict[int, int] = {}
            for old_idx, cleaned, child_maps in candidates:
                if removable > 0 and _is_empty_row(cleaned):
                    removable -= 1
                    continue
                array_index_maps.update(child_maps)
                index_map[old_idx] = len(kept)
                kept.append(cleaned)
            if len(kept) != len(value):
                array_index_maps[pre_path] = index_map
            return kept
        return value
    return value


def sanitize_for_public_schema_with_map(
    data: Any,
    public_schema: dict[str, Any],
    *,
    drop_empty_rows: bool = True,
) -> tuple[Any, _IndexMaps]:
    """Align projected `extracted_data` with strict public JSON Schemas and return `{pre_path: {old_idx: new_idx}}`.

    Remove empty rows only where the schema permits it. Citations must then follow the index maps.
    """
    if not isinstance(public_schema, dict):
        return data, {}
    array_index_maps: _IndexMaps = {}
    result = _sanitize_value(
        data,
        public_schema,
        public_schema,
        pre_path=(),
        allow_drop=False,
        array_index_maps=array_index_maps,
        drop_empty_rows=drop_empty_rows,
    )
    if result is _INVALID_OBJECT:
        result = data
    if drop_empty_rows and array_index_maps:
        # A constraint on a parent (e.g. allOf with contains) can require an otherwise empty row.
        # Check the whole projection using only local references. Rebuild the maps on fallback.
        validator = validator_for(public_schema)(public_schema, registry=Registry())
        if not validator.is_valid(result):
            return sanitize_for_public_schema_with_map(data, public_schema, drop_empty_rows=False)
    return result, array_index_maps


def sanitize_for_public_schema(data: Any, public_schema: dict[str, Any]) -> Any:
    """Align projected `extracted_data` with strict public JSON Schemas (omit optional non-nullable None, [] for req array).

    Keeps rows without any value, since the caller gets no index map to move citations with.
    """
    cleaned, _ = sanitize_for_public_schema_with_map(data, public_schema, drop_empty_rows=False)
    return cleaned


def remap_citation_parts(
    parts: list[str | int],
    array_index_maps: _IndexMaps,
) -> list[str | int] | None:
    """Remap pre-sanitization path segments to post-sanitization indices; return `None` if any element was pruned."""
    if not array_index_maps:
        return parts
    cur_pre_path: list[str | int] = []
    remapped_parts: list[str | int] = []
    for part in parts:
        if type(part) is int:
            pre_key = tuple(cur_pre_path)
            if pre_key in array_index_maps:
                new_idx = array_index_maps[pre_key].get(part)
                if new_idx is None:
                    return None
                remapped_parts.append(new_idx)
            else:
                remapped_parts.append(part)
            cur_pre_path.append(part)
        else:
            remapped_parts.append(part)
            cur_pre_path.append(part)
    return remapped_parts


def project(
    collection: str | None,
    result: dict[str, Any],
    sizes: dict[int, tuple[float, float]],
    *,
    public_schema: dict[str, Any] | None = None,
) -> dict[str, Any]:
    records = result["records"]
    schema_nodes = (result.get("schema") or {}).get("schemaNodes") or []
    meta_nodes = [
        n for n in schema_nodes
        if isinstance(n, dict) and n.get("valueSource") in ("document", "source-filename")
    ]
    meta_public_map = {n["name"]: _public_meta_name(n) for n in meta_nodes}
    internal_meta_names = set(meta_public_map)
    raw_doc_values = result.get("document_values") or {}
    shared: dict[str, Any] = {meta_public_map.get(k, k): v for k, v in raw_doc_values.items()}
    if collection and not shared and meta_nodes:
        if records:
            shared = {meta_public_map[n["name"]]: records[0].get(n["name"]) for n in meta_nodes}
        else:
            shared = {meta_public_map[n["name"]]: None for n in meta_nodes}
    if collection:
        data: dict[str, Any] = {
            **shared,
            collection: [{k: v for k, v in row.items() if k not in internal_meta_names} for row in records],
        }
    else:
        data = {**shared, **(records[0] if records else {})}
    array_index_maps: _IndexMaps = {}
    if public_schema is not None:
        data, array_index_maps = sanitize_for_public_schema_with_map(data, public_schema)
    citations: dict[tuple[str, int], tuple[int, dict[tuple[float, float, float, float] | None, None]]] = {}

    for link in result.get("evidence", []):
        if (
            link.get("kind") == "proposal"
            or link.get("reason") == "value_not_in_quote"
            or link.get("support") == "proposal"
        ):
            continue
        path = link.get("path", [])
        target = citation_target(path, len(records), collection, meta_public_map, raw_doc_values, data)
        if target is None:
            continue
        index, parts = target
        if collection and index is not None:
            if parts and parts[0] in meta_public_map:
                parts = [meta_public_map[parts[0]], *parts[1:]]
            else:
                parts = [collection, index, *parts]
        remapped_parts = remap_citation_parts(parts, array_index_maps)
        if remapped_parts is None:
            continue
        value: Any = data
        field = ""
        for part in remapped_parts:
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
            reported = source.get("value", source.get("modelValue", value))
            return (
                source.get("path", path) == path
                and source.get("record", index) == index
                and reported == value
                and isinstance(reported, bool) == isinstance(value, bool)
            )

        if not supports(link):
            continue
        link_page = _resolve_page(link)
        add(link, 1, link.get("boxes_pt") or [link.get("bbox_pt")])
        for alt in link.get("alternative_boxes_pt") or []:
            if isinstance(alt, dict):
                alt_boxes = alt.get("boxes_pt") or ([alt.get("bbox_pt")] if alt.get("bbox_pt") is not None else [])
                add(alt, 3, alt_boxes, fallback_page=link_page)
            else:
                add(link, 3, [alt], fallback_page=link_page)
        add(link, 3, link.get("value_boxes_pt") or [])
        for span in (link.get("location") or link).get("spans") or []:
            if isinstance(span, dict) and supports(span):
                add(span, 2, span.get("boxes_pt") or [span.get("bbox_pt")], fallback_page=link_page)

    return {
        "extracted_data": data,
        "field_citations": [
            {"field_path": field, "page": page, "bbox": list(box) if box else None}
            for (field, page), (_, boxes) in citations.items()
            for box in boxes
        ],
    }
