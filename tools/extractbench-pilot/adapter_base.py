"""Baseline benchmark adapter (copied from historical ExtractBench adapter.py).

Documented baseline adjustment:
- In `prepare()`, guard `allowedValues` against empty/whitespace strings or FREE
  `FIELD_TYPE_TOKENS` (`schema.py` L78-81 rejects them with ValueError); such enum
  lists fall back to `constraints["enum"]` in the field description.
"""
import json
import math
import re
from uuid import NAMESPACE_URL, uuid5

_META_PREFIX_RE = re.compile(r"^__free_meta(?:_(\d+))?__(.+)$")


def _public_meta_name(node: dict) -> str:
    name = node["name"]
    match = _META_PREFIX_RE.fullmatch(name)
    if match:
        candidate = match.group(2)
        if node.get("id") == str(uuid5(NAMESPACE_URL, json.dumps((candidate,)))):
            return candidate
    return name

_FIELD_TYPE_TOKENS = frozenset(
    {"verbatim-string", "string", "date", "number", "integer", "boolean", "object", "array"}
)


def prepare(schema: dict, *, allow_lift: bool = True) -> tuple[dict, str | None]:
    def resolve(raw):
        part = dict(raw)
        if "$ref" in part:
            target = schema
            ref = part.pop("$ref")
            if not ref.startswith("#/"):
                raise ValueError("only local schema references are supported")
            for name in ref[2:].split("/"):
                target = target[name.replace("~1", "/").replace("~0", "~")]
            part = resolve(target) | part
        for key in ("anyOf", "oneOf"):
            if key in part:
                [branch] = [s for s in part.pop(key) if s.get("type") != "null"]
                part = resolve(branch) | part
        if isinstance(part.get("type"), list):
            [part["type"]] = [t for t in part["type"] if t != "null"]
        if "type" not in part:
            part["type"] = "object" if "properties" in part else "array" if "items" in part else "string"
        return part

    def notes(part, name=""):
        text = part.get("description", "").strip()
        title = part.get("title", "").strip()
        if title and title.casefold() != name.replace("_", " ").casefold() and not text.startswith(title):
            text = (title + " " + text).strip()
        return text

    def nodes(parent, prefix=()):
        for name, raw in parent["properties"].items():
            spec = resolve(raw)
            path = (*prefix, name)
            kind = spec["type"]
            node = dict(id=str(uuid5(NAMESPACE_URL, json.dumps(path))), name=name, type=kind)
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
            constraints = {
                k: fields[k]
                for k in ("format", "pattern", "minimum", "maximum", "minLength", "maxLength", "examples", "const")
                if k in fields
            }
            enum = [v for v in fields.get("enum", ()) if v is not None]
            if (
                kind == "string"
                and len(enum) >= 2
                and all(isinstance(v, str) and v.strip() and v not in _FIELD_TYPE_TOKENS for v in enum)
            ):
                node["allowedValues"] = enum
            elif enum:
                constraints["enum"] = enum
            if constraints:
                descriptions.append(json.dumps(constraints, ensure_ascii=False))
            description = " ".join(dict.fromkeys(d for d in descriptions if d))
            if description:
                node["description"] = description
            yield node

    root = resolve(schema)
    collection = None
    description = notes(root)
    # Only a single list can be lifted into records without losing the parent shape.
    if allow_lift and len(root["properties"]) == 1:
        name, raw = next(iter(root["properties"].items()))
        field = resolve(raw)
        if field["type"] == "array" and (item := resolve(field["items"]))["type"] == "object":
            collection, root = name, item
            description = " ".join(filter(None, (name, notes(field, name), notes(item), description)))
    fields = list(nodes(root, (collection,) if collection else ()))
    # FREE caps the record description. Preserve the continuation once in the
    # first field's notes, preferring to split between complete sentences.
    if len(description) > 1000:
        split = description.rfind(". ", 0, 1000) + 1 or 1000
        fields[0]["description"] = "\n".join(
            filter(None, (fields[0].get("description"), "Document: " + description[split:].strip()))
        )
        description = description[:split]
    return (
        dict(
            recordDescription=description or "Document",
            recordScope="records" if collection else "document",
            schemaNodes=fields,
        ),
        collection,
    )


def normalized(box, size):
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


def citation_target(path, record_count, collection, meta_public_map, document_values, data):
    """Resolve the producer's path before adding collection indices. Document links own no record."""
    if len(path) == 2 and path[0] == "document_values" and isinstance(path[1], str):
        public = meta_public_map.get(path[1])
        if not public or not document_values or path[1] not in document_values or not isinstance(data, dict):
            return None
        # A separate header reading may have replaced this field in the projection.
        original, projected = document_values[path[1]], data.get(public)
        if original != projected or isinstance(original, bool) != isinstance(projected, bool):
            return None
        return None, [public]
    if len(path) < 3 or path[0] != "records" or type(path[1]) is not int:
        return None
    index = path[1]
    if not (0 <= index < record_count) or (not collection and index):
        return None
    return index, list(path[2:])


def project(collection: str | None, result: dict, sizes: dict[int, tuple[float, float]]) -> dict:
    records = result["records"]
    schema_nodes = (result.get("schema") or {}).get("schemaNodes") or []
    meta_nodes = [
        n for n in schema_nodes
        if isinstance(n, dict) and n.get("valueSource") in ("document", "source-filename")
    ]
    meta_public_map = {n["name"]: _public_meta_name(n) for n in meta_nodes}
    internal_meta_names = set(meta_public_map)
    raw_doc_values = result.get("document_values") or {}
    shared = {meta_public_map.get(k, k): v for k, v in raw_doc_values.items()}
    if collection and not shared and meta_nodes:
        if records:
            shared = {meta_public_map[n["name"]]: records[0].get(n["name"]) for n in meta_nodes}
        else:
            shared = {meta_public_map[n["name"]]: None for n in meta_nodes}
    if collection:
        data = {
            **shared,
            collection: [{k: v for k, v in row.items() if k not in internal_meta_names} for row in records],
        }
    else:
        data = {**shared, **(records[0] if records else {})}
    citations = {}

    for link in result.get("evidence", []):
        path = link.get("path", [])
        if (
            link.get("kind") == "proposal"
            or link.get("reason") == "value_not_in_quote"
            or link.get("support") == "proposal"
        ):
            continue
        target = citation_target(path, len(records), collection, meta_public_map, raw_doc_values, data)
        if target is None:
            continue
        index, parts = target
        if collection and index is not None:
            if parts and parts[0] in internal_meta_names:
                parts = [meta_public_map[parts[0]], *parts[1:]]
            elif parts and (parts[0] in records[index] or parts[0] not in shared):
                parts = [collection, index, *parts]
        value, field = data, ""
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

        link_page = link.get("page")

        def _resolve_page(source: dict) -> int | None:
            pg = source.get("page")
            if type(pg) is int and pg >= 1:
                return pg
            for seg_key in ("segment", "id"):
                seg = source.get(seg_key)
                if isinstance(seg, str):
                    m = re.match(r"^p(\d+)(?:_|$)", seg)
                    if m and int(m.group(1)) >= 1:
                        return int(m.group(1))
            spans_ref = source.get("spans")
            if isinstance(spans_ref, list):
                for sp in spans_ref:
                    if isinstance(sp, str):
                        m = re.match(r"^p(\d+)(?:_|$)", sp)
                        if m and int(m.group(1)) >= 1:
                            return int(m.group(1))
            return link_page if (type(link_page) is int and link_page >= 1) else None

        def add(source, priority, boxes, *, fallback_page=True):
            page = _resolve_page(source) if fallback_page else source.get("page")
            if type(page) is not int or page < 1:
                return
            valid = [b for box in boxes if (b := normalized(box, sizes.get(page)))]
            if not valid:
                priority = 0
            key = field, page
            if key not in citations or priority > citations[key][0]:
                citations[key] = (priority, {})
            if citations[key][0] == priority:
                citations[key][1].update(dict.fromkeys(valid or [None]))

        def supports(source):
            reported = source.get("value", source.get("modelValue", value))
            return (
                source.get("path", path) == path
                and source.get("record", index) == index
                and reported == value
                and isinstance(reported, bool) == isinstance(value, bool)
            )

        if not supports(link):
            continue
        add(link, 1, [link.get("bbox_pt")], fallback_page=False)
        add(link, 3, link.get("value_boxes_pt") or [], fallback_page=False)
        for group in link.get("alternative_boxes_pt") or []:
            if isinstance(group, dict):
                add(group, 3, group.get("boxes_pt") or [])
        for span in (link.get("location") or link).get("spans") or []:
            if isinstance(span, dict) and supports(span):
                add(span, 2, [span.get("bbox_pt")])
    return {
        "extracted_data": data,
        "field_citations": [
            {"field_path": field, "page": page, "bbox": list(box) if box else None}
            for (field, page), (_, boxes) in citations.items()
            for box in boxes
        ],
    }
