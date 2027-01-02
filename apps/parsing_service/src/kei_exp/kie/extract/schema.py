"""The extraction schema as FREE's editor writes it, and what a model call is told about it.

Mirrors `packages/extraction/src/schema.ts` in FREE field for field, so a schema round-trips through FREE's UI
and this service unchanged: the JSON names are FREE's, the Python names ours. From the tree come the strict JSON
schema a structured-output call is constrained to (every field present, null when unknown, no other keys), the
notes a prompt lists for described fields, and `conform`, which restricts a model's answer to the schema.
"""
from __future__ import annotations

import math
import unicodedata

from collections.abc import Iterator, Sequence
from decimal import Decimal
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Scalar = Literal["verbatim-string", "string", "date", "number", "integer", "boolean"]
EvidencePolicy = Literal["quoted", "derived", "unverified"]
RECORD_IDENTITY_TYPES = frozenset({"verbatim-string", "string", "date", "number", "integer"})
SCALAR_JSON: dict[str, str] = {"verbatim-string": "string", "string": "string", "date": "string",
                               "number": "number", "integer": "integer", "boolean": "boolean"}
# FREE's FIELD_TYPES: an allowedValues member equal to one of these reads as a type marker, not a value.
FIELD_TYPE_TOKENS = frozenset(SCALAR_JSON) | {"object", "array"}


class Node(BaseModel):
    """One field: a scalar, an array of scalars, or an object or array of objects with children."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    description: str | None = Field(default=None, min_length=1)
    description_source: Literal["suggested"] | None = Field(default=None, alias="descriptionSource")
    value_source: Literal["document", "source-filename"] | None = Field(default=None, alias="valueSource")
    evidence_policy: EvidencePolicy | None = Field(default=None, alias="evidencePolicy")
    calculation: Literal["sum", "difference", "product", "ratio"] | None = None
    record_identity: Literal[True] | None = Field(default=None, alias="recordIdentity")
    unique_items: Literal[True] | None = Field(default=None, alias="uniqueItems")
    type: Literal["verbatim-string", "string", "date", "number", "integer", "boolean", "object", "array"]
    allowed_values: list[str] | None = Field(default=None, alias="allowedValues")
    item_type: Scalar | None = Field(default=None, alias="itemType")
    children: list[Node] | None = None

    @property
    def instruction_description(self) -> str | None:
        return None if self.description_source == "suggested" else self.description

    @field_validator("evidence_policy")
    @classmethod
    def _explicit_policy_is_not_null(cls, value):
        if value is None:
            raise ValueError("omit evidencePolicy to inherit; explicit null is not a policy")
        return value

    @field_validator("calculation")
    @classmethod
    def _explicit_calculation_is_not_null(cls, value):
        if value is None:
            raise ValueError("omit calculation when unset")
        return value

    @field_validator("record_identity")
    @classmethod
    def _explicit_record_identity_is_not_null(cls, value):
        if value is None:
            raise ValueError("omit recordIdentity when unset; explicit null is not allowed")
        return value

    @field_validator("unique_items", mode="before")
    @classmethod
    def _explicit_uniqueness(cls, value):
        if value is not True:
            raise ValueError("uniqueItems must be true or omitted")
        return value

    @model_validator(mode="after")
    def _one_shape(self) -> Self:
        if self.unique_items and self.type != "array":
            raise ValueError("uniqueItems is allowed only on arrays")
        if self.calculation is not None and (self.type not in ("integer", "number") or self.evidence_policy != "derived"):
            raise ValueError("calculation requires an integer or number field with evidencePolicy derived")
        if self.type in SCALAR_JSON and (self.item_type is not None or self.children is not None):
            raise ValueError(f"field {self.name!r}: a {self.type} field takes no itemType or children")
        if self.allowed_values is not None:
            if self.type != "string":
                raise ValueError(f"field {self.name!r}: allowedValues belong to a string field")
            if len(self.allowed_values) < 2:
                raise ValueError(f"field {self.name!r}: allowedValues needs two or more values")
            if any(not value.strip() for value in self.allowed_values):
                raise ValueError(f"field {self.name!r}: allowedValues cannot hold an empty value")
            if any(value in FIELD_TYPE_TOKENS for value in self.allowed_values):
                raise ValueError(f"field {self.name!r}: allowedValues cannot hold a field-type name")
        if self.type == "array" and (self.item_type is None) == (self.children is None):
            raise ValueError(f"field {self.name!r}: an array has either itemType or children")
        if self.type == "object" and (self.item_type is not None or self.children is None):
            raise ValueError(f"field {self.name!r}: an object has children and no itemType")
        if self.record_identity is True:
            if self.value_source is not None:
                raise ValueError(f"field {self.name!r}: recordIdentity cannot be combined with valueSource")
            if self.type not in RECORD_IDENTITY_TYPES:
                raise ValueError(
                    f"field {self.name!r}: recordIdentity is allowed only on "
                    "verbatim-string, string, date, number, or integer fields"
                )
        return self

    @model_validator(mode="after")
    def _children_differ_in_name(self) -> Self:
        _unique_names(self.children or [], f"field {self.name!r}")
        return self


def _fold_text(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def reading_key(value, node: Node | dict | None = None):
    """Compare typed readings without changing their spelling, order or multiplicity.

    PDF windows, independent checks and saved contributions use the same schema.
    Without a schema (historical list items and prefix checks) text stays exact.
    """
    if isinstance(node, Node):
        node = node.model_dump(by_alias=True, exclude_none=True)
    if isinstance(value, dict):
        children = {c["name"]: c for c in node.get("children") or ()} if node else {}
        return "object", frozenset((k, reading_key(v, children.get(k))) for k, v in value.items())
    if isinstance(value, list):
        return "array", tuple(reading_key(v, node) for v in value)
    if type(value) in (int, float, Decimal):
        return "number", Decimal(str(value)) if type(value) is float else value
    if node and isinstance(value, str) and (node.get("recordIdentity") or (
            (node.get("itemType") or node["type"]) == "string" and node.get("allowedValues") is None)):
        value = _fold_text(value)
    return type(value).__name__, value


def identity_key(value):
    """A missing or blank identifier never joins two Catalog records."""
    if isinstance(value, str):
        value = _fold_text(value)
    return None if value is None or value == "" else reading_key(value)


def _unique_names(nodes: Sequence[Node], where: str) -> None:
    """Siblings differ in name: a record is a JSON object, and the merge and the evidence paths address fields by
    name, so a repeated name would silently lose one value while evidence still pointed at it."""
    seen: set[str] = set()
    for node in nodes:
        if node.name in seen:
            raise ValueError(f"{where}: field name {node.name!r} is used twice")
        seen.add(node.name)


def _descendants(node: Node) -> Iterator[Node]:
    for child in node.children or []:
        yield child
        yield from _descendants(child)


RecordScope = Literal["document", "records"]


class Schema(BaseModel):
    """FREE's `SchemaDefinition`: what one record is, its fields and, when declared, the task's scope.

    `recordScope` is authoritative: "document" (Article) is one document-level object, "records" (Catalog) a
    collection of record objects; either may contain arrays. A Studio draft declares none until the researcher
    picks one, and Studio refuses to start it; the CLI and the research harness send none, and their request's task
    selection stands in (`run.ExtractRequest.record_scope`). It is echoed in the artifact's schema unchanged."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    record_description: str = Field(alias="recordDescription", min_length=1, max_length=1000)
    record_scope: RecordScope | None = Field(default=None, alias="recordScope")
    nodes: list[Node] = Field(alias="schemaNodes", min_length=1)

    @model_validator(mode="after")
    def _value_source_on_top_level_only(self) -> Self:
        for node in self.nodes:
            if node.value_source is not None and any(n.calculation for n in (node, *_descendants(node))):
                raise ValueError("calculation is allowed only on record fields")
            if any(child.value_source is not None for child in _descendants(node)):
                raise ValueError("valueSource is allowed only on top-level schema fields")
        return self

    @model_validator(mode="after")
    def _siblings_differ_in_name(self) -> Self:
        _unique_names(self.nodes, "schema")
        return self

    @model_validator(mode="after")
    def _record_identity_rules(self) -> Self:
        for node in self.nodes:
            if any(child.record_identity is not None for child in _descendants(node)):
                raise ValueError("recordIdentity is allowed only on top-level schema fields")
        if sum(1 for node in self.nodes if node.record_identity is True) > 1:
            raise ValueError("at most one schema field may be marked as recordIdentity")
        return self

    @property
    def identity_node(self) -> Node | None:
        return next((node for node in self.nodes if node.record_identity is True), None)

    @property
    def record_nodes(self) -> list[Node]:
        return [node for node in self.nodes if node.value_source is None]

    @property
    def document_nodes(self) -> list[Node]:
        return [node for node in self.nodes if node.value_source == "document"]

    @property
    def filename_nodes(self) -> list[Node]:
        return [node for node in self.nodes if node.value_source == "source-filename"]


def json_schema(nodes: Sequence[Node]) -> dict:
    """A strict object schema over `nodes`: every field present (null when unknown), no other keys."""
    return {"type": "object", "properties": {node.name: _field_schema(node) for node in nodes},
            "required": [node.name for node in nodes], "additionalProperties": False}


def _field_schema(node: Node) -> dict:
    """A field's JSON schema. A scalar also names FREE's own type under `x-free-type`, which JSON's types collapse
    (verbatim-string, string and date are all "string"): a template extractor reads it, and `llm.OpenAIChat` strips
    that annotation, but no field name, before a schema constrains decoding."""
    if node.type in SCALAR_JSON:
        if node.allowed_values is not None:
            return {"type": ["string", "null"], "enum": [*node.allowed_values, None]}
        return {"type": [SCALAR_JSON[node.type], "null"], "x-free-type": node.type}
    if node.type == "array":
        items = ({"type": SCALAR_JSON[node.item_type], "x-free-type": node.item_type} if node.item_type
                 else json_schema(node.children or []))
        return {"type": ["array", "null"], "items": items}
    return {**json_schema(node.children or []), "type": ["object", "null"]}


def notes(nodes: Sequence[Node], prefix: str = "", *, include_undescribed: bool = False) -> list[str]:
    """Field descriptions and permitted labels, including nested fields.

    Constrained decoding does not put the reply schema in the model's prompt: enum choices must be shown.
    """
    lines: list[str] = []
    for node in nodes:
        path = f"{prefix}{node.name}"
        description = node.instruction_description or ""
        if node.calculation:
            description += f" Declared calculation: {node.calculation}."
        if node.allowed_values is not None:
            description += f" Allowed labels: {', '.join(repr(value) for value in node.allowed_values)}; null if unsupported."
        if description or include_undescribed:
            lines.append(f"- {path}: {description.strip() or node.type}")
        lines.extend(notes(node.children or [], f"{path}.", include_undescribed=include_undescribed))
    return lines


def describe(nodes: Sequence[Node], path: Sequence[str | int], *, include_indices: bool = False) -> str:
    """The dotted field name a result path names, with its description when it has one; skips indices unless `include_indices`."""
    parts: list[str] = []
    current: Sequence[Node] = nodes
    found: Node | None = None
    for step in path:
        if isinstance(step, int):
            if include_indices and parts:
                parts[-1] = f"{parts[-1]}[{step}]"
            continue
        found = next((node for node in current if node.name == step), None)
        if found is None:
            break
        parts.append(found.name)
        current = found.children or []
    dotted = ".".join(parts) or ".".join(str(step) for step in path)
    description = found.instruction_description if found is not None else None
    return f"{dotted}: {description}" if description else dotted


def evidence_policy(nodes: Sequence[Node], path: Sequence[str | int]) -> EvidencePolicy:
    """Resolve explicit subtree policy, allowing a descendant to override its parent.

    Missing policy requires source support. This classifies eligibility only;
    `derived` does not attest that a value was computed or that it is correct.
    """
    policy: EvidencePolicy = "quoted"
    current = nodes
    for step in path:
        if isinstance(step, int):
            continue
        node = next((node for node in current if node.name == step), None)
        if node is None:
            raise ValueError(f"evidence policy path leaves schema: {path!r}")
        policy = node.evidence_policy or policy
        current = node.children or []
    return policy


def conform(value: Any, nodes: Sequence[Node]) -> dict:
    """A model's answer restricted to the schema: fields in schema order, unknown keys dropped, missing or
    empty values null, arrays and objects conformed the same way."""
    given = value if isinstance(value, dict) else {}
    return {node.name: _conform_field(given.get(node.name), node) for node in nodes}


def _conform_field(value: Any, node: Node) -> Any:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if node.type == "array":
        if not isinstance(value, list):
            return None
        if node.item_type is not None:
            kept = [item for item in value if item is not None and not (isinstance(item, str) and not item.strip())]
        else:
            kept = [conform(item, node.children or []) for item in value if isinstance(item, dict)]
        return kept or None
    if node.type == "object":
        return conform(value, node.children or []) if isinstance(value, dict) else None
    return value


def typed(value, node: Node) -> bool:
    """A non-null scalar of its declared type, without coercion."""
    types = {"string": (str,), "verbatim-string": (str,), "date": (str,), "integer": (int,),
             "number": (int, float), "boolean": (bool,)}.get(node.type, ())
    return not (type(value) not in types or (isinstance(value, str) and not value.strip()) or (
        type(value) is float and not math.isfinite(value)) or (
        node.allowed_values is not None and value not in node.allowed_values))


def typed_reading(answer: dict, nodes: Sequence[Node], *, input_paths: dict | None = None) -> tuple[dict, list[dict]]:
    """Conform an Article reply and validate its scalar leaves. Issues address the original reply.

    Walk source and destination paths together so dropping a list member moves its successors
    and their token sources by the same amount, even when two surviving values are identical.
    """
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, Reading

    invalid = []
    sources = {}

    def fields(value, children, original, destination):
        return {child.name: field(value.get(child.name), child, (*original, child.name), (*destination, child.name))
                for child in children}

    def field(value, node, original, destination):
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        if node.type == "array" and isinstance(value, list):
            element = (Node(id=node.id, name=node.name, type=node.item_type, allowed_values=node.allowed_values)
                       if node.item_type else Node(id=node.id, name=node.name, type="object", children=node.children))
            kept = []
            for index, item in enumerate(value):
                result = field(item, element, (*original, index), (*destination, len(kept)))
                if result is not None:
                    kept.append(result)
            return kept or None
        if node.type == "object" and isinstance(value, dict):
            return fields(value, node.children, original, destination)
        result = value
        if node.type == "integer" and type(value) is float and math.isfinite(value) and value.is_integer():
            result = int(value)
        if not typed(result, node):
            invalid.append({"path": original, "value": value})
            return None
        if input_paths is not None and original != destination:
            input_paths[destination] = original
        if isinstance(answer, CapturedAnswer):
            sources[destination] = [answer.source(original, value)]
        elif isinstance(answer, Reading):
            sources[destination] = answer.sources.get(original, [])
        if type(result) is not type(value) and destination in sources:
            sources[destination] = [{**source, "reason": "coerced"} for source in sources[destination]]
        return result

    result = fields(answer, nodes, (), ())
    if isinstance(answer, (CapturedAnswer, Reading)):
        result = Reading(result, sources)
    return result, invalid
