"""One text-in, JSON-out chat completion against an OpenAI-compatible vLLM server, and how its reply is read.

A call shows the reply JSON schema in its system message and constrains decoding through `response_format`, with
thinking switched off in the chat template. Only an explicit refusal of structured output is asked once more without it
(the prompt's own "return only the JSON object" then has to do); a malformed schema, an overlong input or any other
refusal surfaces unchanged. The refused attempt is kept on the reply, so the artifact records every call. `finish`
is the server's finish_reason: "length" means the reply was cut off, which the caller treats as a failed call
rather than a short answer. `tokenize_body` is the same request as vLLM's `/tokenize` counts it. A chat `bounded` to a
whitespace limit sends the schema instead as xgrammar's grammar for it admitting at most that much whitespace between
JSON tokens (`bounded_grammar`), never falling back to unconstrained generation; recovery of a record or entry call
that already looped on whitespace uses it.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, Protocol

import requests

_ORIG_REQUESTS_POST = requests.post
_THREAD_LOCAL = threading.local()


def _http_post(url: str, *, json: dict, headers: dict[str, str], timeout: float):
    if requests.post is not _ORIG_REQUESTS_POST:
        return requests.post(url, json=json, headers=headers, timeout=timeout)
    session = getattr(_THREAD_LOCAL, "session", None)
    if session is None:
        session = requests.Session()
        _THREAD_LOCAL.session = session
    return session.post(url, json=json, headers=headers, timeout=timeout)

from kei_exp.files import load_dotenv

load_dotenv()
EXTRACT_URL = os.environ.get("KEI_EXTRACT_URL", "http://127.0.0.1:8002/v1/chat/completions")
EXTRACT_MODEL = os.environ.get("KEI_EXTRACT_MODEL", "Qwen/Qwen3.8-27B-FP8")
EXTRACT_TIMEOUT = float(os.environ.get("KEI_EXTRACT_TIMEOUT", "1800"))
# The template extractor's server; unset, the deployment has none and every call goes to the instruction model.
NUEXTRACT_URL = os.environ.get("KEI_NUEXTRACT_URL", "")
NUEXTRACT_MODEL = os.environ.get("KEI_NUEXTRACT_MODEL", "numind/NuExtract3-FP8")


class ModelOutputError(ValueError):
    """The model answered, but not with the JSON asked for; the message carries the start of the reply."""


class TemplateError(ValueError):
    """A reply schema a NuExtract template cannot express. NuExtract takes only the fields role, whose schemas are
    built from FREE fields and always expressible; anything else reaching it is an error, not a fallback."""


@dataclass(frozen=True)
class Reply:
    text: str
    input_tokens: int | None
    output_tokens: int | None
    finish: str | None
    seconds: float
    attempts: tuple[str, ...] = ()      # refused earlier attempts of this call, each as the server's words


# A refusal that names structured output as unsupported, in the wordings vLLM and OpenAI-compatible proxies
# use; nothing else earns a second attempt without the schema.
UNSUPPORTED = re.compile(r"(?is)(response_format|json_schema|structured output|guided).{0,80}"
                         r"(not supported|unsupported|not implemented)|(not supported|unsupported|does not support|"
                         r"not implemented).{0,80}(response_format|json_schema|structured output|guided)")


# No thinking: under greedy decoding a thinking model (Qwen3.x) can loop in its reasoning until max_tokens and return
# no answer at all. vLLM passes this to the chat template; the Qwen3.x and NuExtract3 templates honour it.
THINKING_OFF = {"enable_thinking": False}


def _messages(system: str, user: str, schema: dict | None) -> list[dict]:
    """Show the reply shape as well as constraining it; tokenization counts exactly these messages. A schema marked
    `x-free-hidden` (a stage whose instruction already states its reply's shape) constrains without being shown."""
    if schema is not None and not schema.get("x-free-hidden"):
        system += "\nReply JSON schema:\n" + json.dumps(_plain(schema), ensure_ascii=False, separators=(",", ":"))
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


class Chat(Protocol):
    model: str

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply: ...


@dataclass
class OpenAIChat:
    url: str = EXTRACT_URL
    model: str = EXTRACT_MODEL
    timeout: float = EXTRACT_TIMEOUT
    headers: dict[str, str] = field(default_factory=dict)
    max_tokens: int = 8192
    max_whitespace: int | None = None   # set: the schema goes as a bounded grammar (`bounded_grammar`)

    def tokenize_body(self, *, system: str, user: str, schema: dict | None = None) -> dict:
        """The body vLLM's /tokenize renders into exactly the prompt `complete` sends, including the reply schema."""
        return {"model": self.model, "add_generation_prompt": True, "messages": _messages(system, user, schema),
                "chat_template_kwargs": dict(THINKING_OFF)}

    def request_body(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> dict:
        payload: dict[str, Any] = {
            "model": self.model, "temperature": 0, "max_tokens": max_tokens or self.max_tokens,
            "messages": _messages(system, user, schema), "chat_template_kwargs": dict(THINKING_OFF),
        }
        if schema is None:
            constrained = payload
        elif self.max_whitespace is not None:
            constrained = {**payload, "structured_outputs": {
                "grammar": bounded_grammar(_plain(schema), self.max_whitespace)}}
        else:
            constrained = {**payload, "response_format": {"type": "json_schema", "json_schema": {
                "name": "reply", "schema": _plain(schema), "strict": True}}}
        return constrained

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
        constrained = self.request_body(system=system,user=user,schema=schema,max_tokens=max_tokens)
        payload = {key:value for key,value in constrained.items() if key != "response_format"}
        started = time.monotonic()
        attempts: tuple[str, ...] = ()
        response = _http_post(self.url, json=constrained, headers=self.headers, timeout=self.timeout)
        refusal = getattr(response, "text", "") or ""
        if "response_format" in constrained and response.status_code == 400 and UNSUPPORTED.search(refusal):
            attempts = (f"HTTP 400: {refusal[:300]}",)
            response = _http_post(self.url, json=payload, headers=self.headers, timeout=self.timeout)
        return _reply(response, started, attempts)


COMPATIBLE_FRAMING = 1024


@dataclass(kw_only=True)
class CompatibleChat(OpenAIChat):
    """Deployment-owned Chat Completions endpoint with a configured context and no vLLM extensions."""
    context_tokens: int

    def __post_init__(self):
        if type(self.context_tokens) is not int or self.context_tokens <= COMPATIBLE_FRAMING:
            raise ValueError("invalid compatible context size")

    def request_body(self, **args) -> dict:
        body = super().request_body(**args)
        body.pop("chat_template_kwargs")
        return body


def bounded(chat: Chat, max_whitespace: int) -> Chat | None:
    """`chat` sending its schema as a grammar admitting at most `max_whitespace` whitespace characters between JSON
    tokens, or None when it is not exactly an `OpenAIChat` (a subclass may override `complete` and ignore the limit)."""
    return replace(chat, max_whitespace=max_whitespace) if type(chat) is OpenAIChat else None


def bounded_grammar(schema: dict, max_whitespace: int) -> str:
    """xgrammar's EBNF for `schema` admitting at most `max_whitespace` whitespace characters between JSON tokens.
    Imported here: xgrammar imports torch, which the API process and ordinary calls must not load."""
    import xgrammar
    return str(xgrammar.Grammar.from_json_schema(json.dumps(schema), any_whitespace=True,
                                                 max_whitespace_cnt=max_whitespace))


@dataclass
class NuExtractChat:
    """NuExtract3: the reply schema becomes its template and the call's instructions its `instructions`, both in the
    chat template's kwargs; the stage's user message passes through unchanged. The June 2026 provider probe found vLLM
    follows message text over conflicting kwargs, so the controls travel in that one channel only. The template
    shapes the reply, so no `response_format` is sent."""
    url: str = NUEXTRACT_URL
    model: str = NUEXTRACT_MODEL
    timeout: float = EXTRACT_TIMEOUT
    headers: dict[str, str] = field(default_factory=dict)
    max_tokens: int = 8192

    def _controls(self, system: str, schema: dict | None) -> dict:
        if schema is None:
            raise TemplateError("NuExtract extracts into a template, and a call without a reply schema has none")
        template = json.dumps(nuextract_template(schema), ensure_ascii=False)
        return {"template": template, "instructions": system, **THINKING_OFF}

    def tokenize_body(self, *, system: str, user: str, schema: dict | None = None) -> dict:
        return {"model": self.model, "add_generation_prompt": True, "messages": [{"role": "user", "content": user}],
                "chat_template_kwargs": self._controls(system, schema)}

    def request_body(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> dict:
        payload = {"model": self.model, "temperature": 0, "max_tokens": max_tokens or self.max_tokens,
                   "messages": [{"role": "user", "content": user}],
                   "chat_template_kwargs": self._controls(system, schema)}
        return payload

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
        payload = self.request_body(system=system,user=user,schema=schema,max_tokens=max_tokens)
        started = time.monotonic()
        return _reply(_http_post(self.url, json=payload, headers=self.headers, timeout=self.timeout), started, ())


def _reply(response, started: float, attempts: tuple[str, ...], *, on_content=None) -> Reply:
    response.raise_for_status()
    body = response.json()
    choice = body["choices"][0]
    if on_content is not None:
        on_content(choice["message"].get("content") or "", choice.get("logprobs"))
    usage = body.get("usage") or {}
    return Reply(text=choice["message"].get("content") or "", input_tokens=usage.get("prompt_tokens"),
                 output_tokens=usage.get("completion_tokens"), finish=choice.get("finish_reason"),
                 seconds=time.monotonic() - started, attempts=attempts)


# The annotations FREE writes into a reply schema (`schema.json_schema`); constrained decoding never sees them.
_FREE_ANNOTATIONS = frozenset({"x-free-type", "x-free-hidden"})


def _plain(schema: Any) -> Any:
    """The schema without FREE's own annotations. A `properties` map's keys are field names, not keywords, so each
    field survives whatever its name and loses only FREE's annotations on its own schema."""
    if isinstance(schema, dict):
        return {key: ({name: _plain(field) for name, field in value.items()} if key == "properties" else _plain(value))
                for key, value in schema.items() if key not in _FREE_ANNOTATIONS}
    if isinstance(schema, list):
        return [_plain(item) for item in schema]
    return schema


def composed_order(value: Any) -> Any:
    """`value` with every object schema's `properties` back in its `required` order. A captured request is stored as
    PostgreSQL jsonb, which sorts object keys (shortest first) but keeps array order, and under constrained decoding a
    schema's property order is the reply's generation order: replayed unsorted, a reply would fill `year` before
    `title`. `schema.json_schema` requires every field in field order; an object whose `required` does not name exactly
    its properties is left as it is."""
    if isinstance(value, list):
        return [composed_order(item) for item in value]
    if not isinstance(value, dict):
        return value
    restored = {key: composed_order(item) for key, item in value.items()}
    properties, required = restored.get("properties"), restored.get("required")
    if isinstance(properties, dict) and isinstance(required, list) and sorted(required) == sorted(properties):
        restored["properties"] = {name: properties[name] for name in required}
    return restored


def nuextract_template(schema: dict) -> Any:
    """The NuExtract template with the shape of a reply `schema` built by `schema.json_schema` or the grounded
    candidate schema: an object maps its properties, an array wraps its item's template in a list, an enum is the
    list of its values (at least two, else it would read as an array of one type), a scalar is a type name. A
    nullable union collapses: NuExtract returns null (or []) for what the source does not give."""
    if not isinstance(schema, dict):
        raise TemplateError(f"not a schema: {schema!r}")
    if "enum" in schema:
        values = [value for value in schema["enum"] if value is not None]
        if len(values) < 2 or not all(isinstance(value, str) for value in values):
            raise TemplateError(f"a template enum lists two or more strings, not {schema['enum']!r}")
        return values
    kinds = schema.get("type")
    kinds = [kind for kind in ([kinds] if isinstance(kinds, str) else kinds or []) if kind != "null"]
    if len(kinds) != 1:
        raise TemplateError(f"a template field has exactly one type besides null, not {schema.get('type')!r}")
    if kinds[0] == "object":
        return {name: nuextract_template(item) for name, item in (schema.get("properties") or {}).items()}
    if kinds[0] == "array":
        return [nuextract_template(schema.get("items"))]
    if "x-free-type" in schema:
        return _free_leaf(schema["x-free-type"])
    # Unannotated strings are the grounded candidate's quote and key: text copied from the source.
    return {"string": "verbatim-string"}.get(kinds[0], kinds[0])


# FREE scalar types whose NuExtract type has the same name and meaning.
_SAME = {"verbatim-string", "string", "integer", "number", "boolean"}


def _free_leaf(free_type: str) -> str:
    """The NuExtract type a FREE scalar field is extracted as."""
    if free_type in _SAME:
        return free_type
    if free_type == "date":
        # Template readers copy printed dates. The source_spans instruction reader can also verify normalized days.
        return "verbatim-string"
    raise TemplateError(f"FREE field type {free_type!r} has no NuExtract type")


_THINK = re.compile(r"\A[ \t\r\n]*<think>.*?</think>[ \t\r\n]*", re.DOTALL)
_FENCE = re.compile(r"\A```(?:json)?[ \t\r\n]*|[ \t\r\n]*```\Z")
_SURROGATE = re.compile(r"[\ud800-\udfff]")


def _no_constant(token: str):
    raise ValueError(f"non-finite JSON number {token}")


def _finite_float(token: str) -> float:
    parsed = float(token)
    if not math.isfinite(parsed):
        raise ValueError(f"non-finite JSON number {token}")
    return parsed


def parse_json(text: str) -> Any:
    """Read a reply without rewriting copied source strings.

    Literal control characters inside strings are the only extension to RFC 8259
    syntax. Preserve them exactly as copied from tables and native PDF text.
    Reject NaN, infinities, numbers that overflow to infinity, and unpaired surrogates.
    """
    cleaned = _FENCE.sub("", _THINK.sub("", text).strip(" \t\r\n"))
    try:
        decoded = json.loads(cleaned, strict=False, parse_constant=_no_constant, parse_float=_finite_float)
        pending = [decoded]
        while pending:
            value = pending.pop()
            if isinstance(value, str) and _SURROGATE.search(value):
                raise ValueError("unpaired surrogate in JSON string")
            if isinstance(value, dict):
                pending.extend(value.keys())
                pending.extend(value.values())
            elif isinstance(value, list):
                pending.extend(value)
        return decoded
    except (ValueError, RecursionError) as error:
        raise ModelOutputError(f"the model did not return JSON ({error}): {text[:500]!r}") from error
