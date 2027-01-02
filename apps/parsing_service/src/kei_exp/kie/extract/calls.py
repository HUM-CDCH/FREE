"""Extraction call execution: one model call from a finished request to its JSON answer and its artifact diagnostics.

`complete` runs extraction model calls, including Article document reads and grounding, and unified Catalog
discovery, entry reads and independent checks of inherited values. Callers own the rendered source, prompt, reply
schema, interpretation, conformance, reconciliation and grounding.
This module owns only what every call shares:

- routing: a `models.Router` sends the call to the chat serving its stage's role (`models.ROLE`);
- served-context admission: a counted request must fit beside its output allowance. Reported input usage must match
  an exact count, or be positive and within the reservation for a counter that supplies an upper bound;
- invocation through the chat adapter (`llm.OpenAIChat`, `llm.NuExtractChat`), whose protocol, output-format
  fallback and HTTP request are its own;
- reading the reply: truncation and unreadable JSON fail the call. Article value stages also set `require_object`
  to reject non-object JSON for an object schema. Other stages interpret the parsed reply;
- accounting: every attempt, in order, as a `Call`, the artifact's record of a model call. A failed call's `error`
  may quote the start of the server's refusal or of the unreadable reply; it never carries the request.

The chat adapter can retry the output format once. Unified Catalog can retry an entry call after a whitespace loop
(`looped`). Durable execution captures that retry separately.

Each call is also a trace span (Phoenix, docs/operations/local-development.md) under the extraction's DBOS step, with
its model, tokens, outcome and refused attempts; each request it sends is a child span when the worker instruments
`requests`. The prompt, the raw reply and the parsed answer are recorded only when FREE_TRACE_CAPTURE lists
`prompts`, `responses` or `parsed` for text calls. PDF calls always omit content. Without a tracer provider
the span is a no-op.
"""
from __future__ import annotations

import json
import os
import time
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from opentelemetry import trace
from opentelemetry.trace import Span, StatusCode

from kei_exp.kie.extract.llm import Chat, ModelOutputError, parse_json
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.tokens import BudgetUnavailable, TokenCounter


@dataclass(frozen=True)
class Call:
    """One model call as the artifact reports it."""
    stage: str                          # a stage in `models.ROLE`
    record: int | None
    input_tokens: int | None
    output_tokens: int | None
    seconds: float
    finish: str | None
    ok: bool
    error: str | None = None
    counted_input_tokens: int | None = None
    context_tokens: int | None = None
    max_output_tokens: int | None = None
    recovered: bool = False             # a failed call handled by recovery or retained-value fallback: lost no value


_TRACER = trace.get_tracer("kei")
TRUNCATED_REPLY = "the reply was cut off (finish_reason length)"
WHITESPACE_LOOP = "the reply ran into a whitespace loop"
# The measured recovery bound: normal calls keep their original decoding policy.
MAX_WHITESPACE = 16
CAPTURE = set(os.environ.get("FREE_TRACE_CAPTURE", "").split(","))


class GroundingDeadline(TimeoutError):
    """The cooperative budget expired before a verification call was admitted."""


def _cut_off(text: str) -> str:
    """Name whitespace-dominated truncation between JSON tokens, including before a later token.
    Whitespace inside copied strings is source content, never evidence of a decoding loop."""
    whitespace, quoted, escaped = 0, False, False
    for char in text:
        if quoted:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
        elif char in " \t\r\n":
            whitespace += 1
    trailing = len(text) - len(text.rstrip())
    if text and whitespace * 2 >= len(text):
        detail = (f"{trailing} of {len(text)} characters trailing whitespace" if trailing * 2 >= len(text) else
                  f"{whitespace} of {len(text)} characters whitespace outside JSON strings")
        return f"{WHITESPACE_LOOP} ({detail}; finish_reason length)"
    return TRUNCATED_REPLY


def looped(call: Call) -> bool:
    """Whether `call` failed on a whitespace loop."""
    return not call.ok and (call.error or "").startswith(WHITESPACE_LOOP)


def complete(chat: Chat | Router, *, stage: str, record: int | None, system: str, user: str, schema: dict,
             max_tokens: int | None = None, counter: TokenCounter | None = None,
             minimum_reply_tokens: int | None = None, unit: str | None = None,
             page: int | None = None, require_object: bool = False, source_only: bool = False) -> tuple[Any, list[Call]]:
    """One call, read as JSON. A truncated or unreadable reply yields a failed call and a null answer.
    With `require_object`, an object schema also requires a JSON object. Attempts are returned in order.
    The last owns the reply, and a refused earlier attempt is recorded as a failed call too.
    A router sends the call to the model serving the stage's role. `unit` names the record the call reads apart from
    its number, for a durable run's capture identity, and `page` the page it reads, for the call's priority
    (`durable.CapturePlanner.complete`); nothing else reads them."""
    runtime = chat.runtime if isinstance(chat, Router) else None
    scheduler = chat.scheduler if isinstance(chat, Router) else None
    if runtime is None and scheduler is None:
        from kei_exp.kie.extract.scheduler import active_scheduler
        scheduler = active_scheduler(chat)
    if isinstance(chat, Router):
        chat = chat.for_stage(stage)
    if runtime is not None:
        return runtime.complete(chat, stage=stage, record=record, system=system, user=user,
                                schema=schema, max_tokens=max_tokens, counter=counter,
                                minimum_reply_tokens=minimum_reply_tokens, unit=unit, page=page, source_only=source_only)
    if scheduler is not None:
        return scheduler.complete(chat, stage=stage, record=record, system=system, user=user,
                                  schema=schema, max_tokens=max_tokens, counter=counter,
                                  minimum_reply_tokens=minimum_reply_tokens, unit=unit, page=page,
                                  require_object=require_object, source_only=source_only)
    return execute_local(chat, stage=stage, record=record, system=system, user=user, schema=schema,
                         max_tokens=max_tokens, counter=counter, require_object=require_object)


@contextmanager
def _model_span(stage, model):
    # Disable automatic exception capture. The message and stack can carry content or credentials.
    with _TRACER.start_as_current_span(stage, attributes={"openinference.span.kind": "LLM", "llm.model_name": model},
                                       record_exception=False, set_status_on_exception=False) as span:
        try:
            yield span
        except Exception as error:
            span.add_event("exception", {"exception.type": type(error).__name__})
            span.set_status(StatusCode.ERROR)
            raise


def execute_pdf(chat, *, stage, page_count, schema, policy, counted, context, reserve, request, images=(), parts=()):
    """One direct or captured read. Trace metadata only, even when text capture is enabled."""
    from kei_exp.kie.vision.reply import checkpoint_text, echoes_image, usage_error

    with _model_span(stage, chat.model) as span:
        reply = chat.complete(**request)
        used = reply.input_tokens if type(reply.input_tokens) is int else None
        sent = reply.output_tokens if type(reply.output_tokens) is int else None
        error = usage_error(used, sent, counted, reserve) if counted is not None else None
        text = None
        if not error:
            if not echoes_image(reply.text, images, parts):
                text = checkpoint_text(reply.text, reply.finish, stage, schema, page_count, policy)
            if text is None:
                error = "invalid vision reply"
        call = Call(stage, None, used, sent, reply.seconds,
                    reply.finish if reply.finish in ("stop", "length") else None, error is None,
                    error, counted, context, reserve)
        for i, _ in enumerate(reply.attempts, start=1):
            span.add_event("refused attempt", {"attempt": i})
        _trace(span, None, [call])
        return text or "", call, reply.attempts


def execute_local(chat: Chat, *, stage: str, record: int | None, system: str, user: str, schema: dict,
                  max_tokens: int | None = None, counter: TokenCounter | None = None,
                  require_object: bool = False) -> tuple[Any, list[Call]]:
    """Execute one non-durable model call with its OTel span."""
    with _model_span(stage, chat.model) as span:
        if "prompts" in CAPTURE:
            # The reply schema declares each field's shape; without it a trace cannot tell a text field from a group.
            span.set_attributes({"input.value": json.dumps({"system": system, "user": user}, ensure_ascii=False),
                                 "input.mime_type": "application/json",
                                 "llm.invocation_parameters": json.dumps(
                                     {"response_schema": schema, "max_tokens": max_tokens}, ensure_ascii=False)})
        parsed, calls = _complete(chat, stage, record, system, user, schema, max_tokens, counter, span,
                                  require_object=require_object)
        _trace(span, parsed, calls)
        return parsed, calls


def _trace(span: Span, parsed: Any, calls: list[Call]) -> None:
    last = calls[-1]
    for attempt, _ in enumerate(calls[:-1], start=1):
        span.add_event("refused attempt", {"attempt": attempt})
    span.set_attributes({key: value for key, value in {
        "llm.token_count.prompt": last.input_tokens, "llm.token_count.completion": last.output_tokens,
        "free.record": last.record, "free.finish": last.finish}.items() if value is not None})
    if not last.ok:
        span.set_status(StatusCode.ERROR)
    if parsed is not None and "parsed" in CAPTURE:
        span.set_attributes({"output.value": json.dumps(parsed, ensure_ascii=False),
                             "output.mime_type": "application/json"})


def structure(backend, *, record: int, text: str, schema: dict, identity: dict,
              counted: int, context: int, unit: str | None = None) -> tuple[dict, Call]:
    """A native encoder call: no generated reply budget, JSON repair or value conversion. `unit` as for `complete`."""
    if getattr(backend,"runtime",None) is not None:
        return backend.runtime.structure(backend,record=record,text=text,schema=schema,identity=identity,
                                         counted=counted,context=context,unit=unit)
    with _model_span("entry", backend.model) as span:
        if counted > context:
            raise ValueError("native fields request exceeds the served input context")
        if "prompts" in CAPTURE:
            span.set_attributes({"input.value": json.dumps({"text": text, "schema": schema}, ensure_ascii=False),
                                 "input.mime_type": "application/json"})
        started = time.monotonic()
        reply = backend.structure(text, schema, identity)
        if reply.get("input_tokens") != counted:
            raise ValueError("native fields tokenizer and inference counts disagree")
        call = Call("entry", record, counted, 0, time.monotonic() - started, None, True,
                    counted_input_tokens=counted, context_tokens=context, max_output_tokens=0)
        if "responses" in CAPTURE:
            span.set_attribute("llm.output_messages.0.message.content", json.dumps(reply, ensure_ascii=False))
        _trace(span, reply, [call])
        return reply, call


def refused_call(stage, record, counted, context, reserve):
    return Call(stage, record, None, None, 0.0, None, False,
                f"{counted} input + {reserve} output tokens exceed the served context {context}; "
                "complete source was not sent", counted, context, reserve)


def _complete(chat: Chat, stage: str, record: int | None, system: str, user: str, schema: dict, max_tokens: int | None,
              counter: TokenCounter | None, span: Span, *, require_object: bool = False) -> tuple[Any, list[Call]]:
    counted = None
    if counter is not None:
        assert max_tokens is not None
        counted = counter.request_tokens(system, user, schema)
        context = counter.context_tokens
        if type(context) is not int or context <= 0:
            raise BudgetUnavailable("Article requires the serving endpoint's context size")
        if counted + max_tokens > context:
            return None, [refused_call(stage, record, counted, context, max_tokens)]
    started = time.monotonic()
    try:
        reply = chat.complete(system=system, user=user, schema=schema, max_tokens=max_tokens)
    except ModelOutputError as error:  # a fake or a client that already judged the reply; a closed loop reads as length
        return None, [Call(stage, record, None, None, time.monotonic() - started, getattr(error, "finish", None),
                           False, str(error),
                           counted, counter.context_tokens if counter else None, max_tokens)]
    if "responses" in CAPTURE:
        span.set_attributes({"llm.output_messages.0.message.role": "assistant",
                             "llm.output_messages.0.message.content": reply.text})
    refused = [Call(stage, record, None, None, 0.0, None, False, attempt) for attempt in reply.attempts]
    parsed = None
    error = None
    if reply.finish == "length":
        error = _cut_off(reply.text)
    else:
        try:
            parsed = parse_json(reply.text)
        except ModelOutputError as exc:
            error = str(exc)
    if (error is None and require_object and isinstance(schema, dict) and schema.get("type") == "object"
            and not isinstance(parsed, dict)):
        error = f"the reply is not a JSON object ({type(parsed).__name__})"
    if error is None and counted is not None:
        upper_bound = getattr(counter, "upper_bound", False)
        if upper_bound:
            if type(reply.input_tokens) is not int or not 0 < reply.input_tokens <= counted:
                error = f"input usage {reply.input_tokens} exceeds the reserved upper bound {counted}"
            elif type(reply.output_tokens) is not int or not 0 <= reply.output_tokens <= max_tokens:
                error = f"output usage {reply.output_tokens} outside the reserved reply budget {max_tokens}"
        elif reply.input_tokens != counted:
            error = f"counted {counted} input tokens but the server reported {reply.input_tokens}"
    return parsed if error is None else None, [*refused, Call(stage, record, reply.input_tokens, reply.output_tokens, reply.seconds,
        reply.finish, error is None, error, counted, counter.context_tokens if counter else None, max_tokens)]
