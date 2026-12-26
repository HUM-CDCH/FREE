"""Compact vLLM wire formats for the retrospective Article experiment."""

from __future__ import annotations

import json
from dataclasses import dataclass, replace

from kei_exp.kie.extract.llm import ModelOutputError, Reply


def _tuple(fields: dict) -> dict:
    return {"type": "array", "prefixItems": list(fields.values()), "minItems": len(fields), "maxItems": len(fields)}


def _row(names: list[str], values: list) -> dict:
    if not isinstance(values, list) or len(values) != len(names):
        raise ModelOutputError("Incorrect positional reply width")
    return dict(zip(names, values, strict=True))


@dataclass(frozen=True)
class Wire:
    system: str
    schema: dict | None
    rows: dict[str, list[str]]
    lists: dict[str, list[str]]

    def decode(self, reply: Reply) -> Reply:
        if reply.finish != "stop" or not (self.rows or self.lists):
            return reply
        try:
            result = json.loads(reply.text)
            if not isinstance(result, dict) or result.keys() != self.schema["properties"].keys():
                raise ModelOutputError("Unexpected reply fields")
            for key, names in self.rows.items():
                values = result[key]
                if values is not None:
                    if not isinstance(values, list):
                        raise ModelOutputError("Expected rows")
                    result[key] = [_row(names, row) for row in values]
            for key, labels in self.lists.items():
                items = result[key]
                if not isinstance(items, dict) or items.keys() != set(labels):
                    raise ModelOutputError("Unexpected arbitration items")
                result[key] = {label: _row(["of", "label"], items[label]) for label in labels}
            return replace(reply, text=json.dumps(result, ensure_ascii=False, allow_nan=False))
        except (ValueError, KeyError, TypeError) as exc:
            raise ModelOutputError("Invalid compact Article reply") from exc


def _closed(spec: dict) -> bool:
    return (spec.get("type") == "object" and spec.get("additionalProperties") is False
            and list(spec.get("properties", {})) == spec.get("required") and bool(spec["required"]))


def _flat_rows(spec: dict) -> bool:
    item = spec.get("items", {})
    return (spec.get("type") == ["array", "null"] and _closed(item) and len(item["required"]) >= 3
            and all("items" not in v and "properties" not in v for v in item["properties"].values()))


def encode(system: str, schema: dict | None) -> Wire:
    """Write flat rows and arbitration pairs by position, under their own field and item labels.

    Evidence requests pass unchanged: answering each group as one array pointed many more correct values to the
    wrong evidence.
    """
    rows, lists = {}, {}
    if not schema or not _closed(schema):
        return Wire(system, schema, rows, lists)
    properties = dict(schema["properties"])
    if not schema.get("x-free-hidden"):
        for key, spec in properties.items():
            if _flat_rows(spec):
                rows[key] = spec["items"]["required"]
                properties[key] = {**spec, "items": _tuple(spec["items"]["properties"])}
        if rows:
            system += ("\nWrite each item of these arrays as a fixed-width JSON row in the given column order. "
                       "Use null for missing cells. Do not omit, add or shift cells. Columns by field: "
                       + json.dumps(rows, ensure_ascii=False))
    else:
        for key, spec in properties.items():
            if key.startswith("L") and _closed(spec) and all(
                _closed(item) and item["required"] == ["of", "label"] for item in spec["properties"].values()
            ):
                lists[key] = spec["required"]
                properties[key] = {**spec, "properties": {
                    label: _tuple(item["properties"]) for label, item in spec["properties"].items()
                }}
        if lists:
            system = system.replace('Answer each item as {"of": ..., "label": ...}', 'Answer each item as [of, label]')
    return Wire(system, {**schema, "properties": properties, "required": list(properties)}, rows, lists)
