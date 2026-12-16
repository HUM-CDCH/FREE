"""The document and record value stages as plain functions over passages and a chat (plan B rule 6).

This module owns Article's value prompts: the guardrail and schema instruction (`_instruction`), and the document and
record requests (`extract_document`, and `record_request`, which asks for Article's document-scope root under
`DOCUMENT`). Each requires an object reply. `validated_reading` uses `schema.typed_reading` to validate scalars, drop
invalid array members and report `invalid_value` issues. The merge orders a record's fields as the schema does and adds the document-level and
filename fields. The call itself — routing to a role's model, admission, invocation, reading the reply and its `Call`
accounting — is `calls.complete`. Article's value contexts live in `article.py`. Grounding the extracted values lives
in `grounding.py`, which uses the value helpers defined here.
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any

from kei_exp.kie.extract.calls import complete, refused_call
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.rendering import structured_source
from kei_exp.kie.extract.schema import Node, Schema, conform, json_schema, notes, typed_reading
from kei_exp.kie.extract.tokens import TokenCounter
from kei_exp.kie.passages import Evidence, Passage, text_of

if TYPE_CHECKING:
    from kei_exp.kie.extract.calls import Call

GUARDRAIL = ("You extract structured data from a source document. Use only the requested output fields. Copy "
             "values from the source as written unless the field defines normalized labels; do not invent "
             "unsupported information. A value the source does not give is null. Return only the JSON object.")
# Article's document scope: the document itself is the one object, so no identity is named and nothing is excluded.
DOCUMENT = ("The document is the one object to extract: the source below is all or part of it, and it holds no other "
            "records to tell apart. Every requested field, including every array, gathers everything the source "
            "states: an array lists every item given, in source order, each item with its own fields.")
# The least reply allowance Article's document root is given (`extract_record`).
REPLY_TOKENS = 4096
DOCUMENT_REPLY_TOKENS = 2048


@dataclass(frozen=True)
class Link:
    """One extracted value's evidence: the result path and the passage selected to support it."""
    path: tuple[str | int, ...]
    segment: str
    page: int
    bbox_pt: tuple[float, float, float, float]
    verbatim: bool                      # the value prints in the linked Evidence
    linked_by: str                      # model: the grounding call chose the passage
    cell: str | None = None             # local cell identity within segment, only with measured geometry
    precision: str = "segment"
    location: dict | None = None        # Article only: located printings, {spans: [{segment, start, end}], raw, alternatives?}
    context: tuple[dict, ...] = ()      # ranges attributing the value to its record, or the other half of a split word


@dataclass(frozen=True)
class Issue:
    code: str
    detail: str
    record: int | None = None
    path: tuple[str | int, ...] | None = None


def _instruction(schema: Schema, nodes: Sequence) -> str:
    lines = [GUARDRAIL, f"A record is: {schema.record_description}", *notes(nodes)]
    return "\n".join(lines)


def validated_reading(answer: dict, nodes: Sequence[Node], record: int | None = None, *,
                      input_paths: dict | None = None) -> tuple[dict, list[Issue]]:
    fields, invalid = typed_reading(answer, nodes, input_paths=input_paths)
    return fields, [Issue("invalid_value", json.dumps(detail, ensure_ascii=False), record) for detail in invalid]


def _value_reply(answer, attempts, nodes, *, read_fields=None):
    last = attempts[-1]
    if last.ok and not isinstance(answer, dict):
        # Legacy checkpoints can mark non-object JSON successful. Retry replays the immutable
        # checkpoint. Change inputs (generation + 1) to execute the call again.
        last = replace(last, ok=False, error=f"the {last.stage} reply is not a JSON object")
        attempts[-1] = last
    if not last.ok:
        return conform(None, nodes), attempts, [Issue("call_failed", last.error or f"{last.stage} extraction failed",
                                                     last.record)]
    fields, issues = (validated_reading(answer, nodes, last.record) if read_fields is None
                      else read_fields(answer, nodes))
    return fields, attempts, issues


def document_request(source: str, schema: Schema):
    nodes = schema.document_nodes
    return _instruction(schema, nodes), f"### Source document\n{source}\n\nReturn the JSON object now.", json_schema(nodes)


def extract_document(evidence: Evidence, schema: Schema, chat: Chat, *, counter: TokenCounter,
                     structured: bool = False) -> tuple[dict, list[Call], list[Issue]]:
    """The fields that belong to the document as a whole, from one counted call over its text."""
    nodes = schema.document_nodes
    if not nodes:
        return {}, [], []
    source = structured_source(evidence.passages) if structured else text_of(evidence.passages)
    system, user, output = document_request(source, schema)
    answer, attempts = complete(chat, stage="document", record=None, system=system, user=user, schema=output,
                                counter=counter, max_tokens=DOCUMENT_REPLY_TOKENS, require_object=True)
    return _value_reply(answer, attempts, nodes)


def extract_record(passages: Sequence[Passage], schema: Schema, chat: Chat, *, counter: TokenCounter,
                   record: int | None = None, structured: bool = False,
                   bounded_document: bool = False, page: int | None = None,
                   read_fields: Callable[[dict, Sequence[Node]], tuple[dict, list[Issue]]] | None = None, request=None,
                   allow_partial_reply: bool = False
                   ) -> tuple[dict, list[Call], list[Issue]]:
    """The document's own root (Article) from one structured-output call over one of its value contexts. The root
    restates every item its context gives, so its reply may use the served context its counted input leaves, and a
    context too full for `REPLY_TOKENS` is refused before sending (`calls.complete`). `page` is the page the call is
    read for, which sets its priority (`calls.complete`). Article passes its reading function so the offline
    tracer can observe the same validation step as durable extraction."""
    nodes = schema.record_nodes
    if not nodes:
        return {}, [], []
    if request is None:
        source = structured_source(passages) if structured else text_of(passages)
        request = record_request(source, schema)
    system, user, reply_schema = request
    counted = counter.request_tokens(system, user, reply_schema)
    if allow_partial_reply:
        remaining = (counter.context_tokens or 0) - counted
        if remaining < REPLY_TOKENS:
            # Refuse before durable capture, so the sibling groups can still be saved.
            return _value_reply(None, [refused_call("record", record, counted, counter.context_tokens, REPLY_TOKENS)], nodes)
        minimum_reply_tokens = min(remaining, max(REPLY_TOKENS, counted)) if bounded_document else REPLY_TOKENS
        max_tokens = remaining
    else:
        minimum_reply_tokens = max(REPLY_TOKENS, counted) if bounded_document else REPLY_TOKENS
        max_tokens = max(REPLY_TOKENS, (counter.context_tokens or 0) - counted)
    answer, attempts = complete(chat, stage="record", record=record, system=system, user=user,
                                schema=reply_schema, counter=counter, max_tokens=max_tokens,
                                minimum_reply_tokens=minimum_reply_tokens, page=page, require_object=True)
    return _value_reply(answer, attempts, nodes, read_fields=read_fields)


def record_request(source: str, schema: Schema):
    """Article's document-scope root request; the same prompt builder serves token admission and execution. Every
    record field is asked of the whole document under `DOCUMENT`, with no identity, record name or exclusion."""
    nodes = schema.record_nodes
    user = f"### Source document\n{source}\n\nReturn the JSON object now."
    return DOCUMENT + "\n" + _instruction(schema, nodes), user, json_schema(nodes)


def leaves(value: Any, path: tuple[str | int, ...] = ()) -> Iterator[tuple[tuple[str | int, ...], Any]]:
    """Every populated leaf: a non-blank string or a number. Booleans and nulls are not claims to ground."""
    if isinstance(value, dict):
        for key, item in value.items():
            yield from leaves(item, (*path, key))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from leaves(item, (*path, index))
    elif isinstance(value, bool) or value is None:
        return
    elif isinstance(value, str):
        if value.strip():
            yield path, value
    else:
        yield path, value


def normal(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _text(value: Any) -> str:
    """A value as the source would print it: an integral float (1827.0) as its integer."""
    return str(int(value)) if isinstance(value, float) and value.is_integer() else str(value)


def contains(haystack: str, value: Any) -> bool:
    """Whether `value` occurs in `haystack` as a bounded token: not inside a longer word or number."""
    return occurrences(haystack, value) > 0


def occurrences(haystack: str, value: Any) -> int:
    """How many times `value` occurs in `haystack` as a bounded token, as `contains` finds it."""
    needle, hay = normal(_text(value)), normal(haystack)
    if not needle:
        return 0
    found = 0
    for match in re.finditer(re.escape(needle), hay):
        before = hay[match.start() - 1] if match.start() > 0 else " "
        after = hay[match.end()] if match.end() < len(hay) else " "
        found += not before.isalnum() and not after.isalnum()
    return found


def merge(fields: dict, document: dict, filename: str, schema: Schema) -> dict:
    """One record in schema order: its own fields, then the document's, then the filename's."""
    merged: dict[str, Any] = {}
    for node in schema.nodes:
        if node.value_source == "document":
            merged[node.name] = document.get(node.name)
        elif node.value_source == "source-filename":
            merged[node.name] = filename
        else:
            merged[node.name] = fields.get(node.name)
    return merged
