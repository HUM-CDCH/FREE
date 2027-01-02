"""Extraction model-call spans for Phoenix: what one call records, what only capture adds, and that a Catalog's chunk
threads stay on the extraction's trace."""
import json

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from kei_exp.kie.extract import calls
from kei_exp.kie.extract.llm import Reply
from tests.helpers.chat import FakeChat

FALLBACK = Reply(text='{"title": "Ur"}', input_tokens=12, output_tokens=4, finish="stop", seconds=0.1,
                 attempts=("HTTP 400: response_format is not supported",))


@pytest.fixture
def spans(monkeypatch):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(calls, "_TRACER", provider.get_tracer("test"))
    monkeypatch.setattr(calls, "CAPTURE", set())
    return exporter


def call(chat):
    return calls.complete(chat, stage="record", record=3, system="SYSTEM PROMPT", user="SOURCE TEXT",
                          schema={"type": "object"})


def test_a_call_records_its_model_tokens_and_refused_attempt_and_no_content_by_default(spans):
    call(FakeChat(lambda *_: FALLBACK))
    [span] = spans.get_finished_spans()
    assert span.name == "record"
    assert dict(span.attributes) == {"openinference.span.kind": "LLM", "llm.model_name": "fake/extractor",
                                     "llm.token_count.prompt": 12, "llm.token_count.completion": 4,
                                     "free.record": 3, "free.finish": "stop"}
    assert [(event.name, dict(event.attributes)) for event in span.events] == [
        ("refused attempt", {"attempt": 1})]
    assert span.status.status_code is StatusCode.UNSET


def test_capture_adds_the_prompt_the_raw_reply_and_the_parsed_answer(spans, monkeypatch):
    monkeypatch.setattr(calls, "CAPTURE", {"prompts", "responses", "parsed"})
    call(FakeChat(lambda *_: FALLBACK))
    [span] = spans.get_finished_spans()
    assert json.loads(span.attributes["input.value"]) == {"system": "SYSTEM PROMPT", "user": "SOURCE TEXT"}
    assert json.loads(span.attributes["llm.invocation_parameters"]) == {"response_schema": {"type": "object"},
                                                                        "max_tokens": None}
    assert span.attributes["llm.output_messages.0.message.content"] == '{"title": "Ur"}'
    assert json.loads(span.attributes["output.value"]) == {"title": "Ur"}


def test_a_failed_call_is_an_error_span(spans):
    call(FakeChat(lambda *_: Reply(text="not json", input_tokens=1, output_tokens=1, finish="stop", seconds=0.0)))
    [span] = spans.get_finished_spans()
    assert span.status.status_code is StatusCode.ERROR
    assert span.status.description is None


def recorded(span):
    return json.dumps({"attributes": dict(span.attributes), "status": span.status.description,
                       "events": [dict(event.attributes) for event in span.events]})


@pytest.mark.parametrize("capture", [set(), {"prompts", "responses", "parsed"}])
def test_malformed_reply_content_requires_response_capture(spans, monkeypatch, capture):
    monkeypatch.setattr(calls, "CAPTURE", capture)
    private = "PRIVATE MODEL RESPONSE"
    call(FakeChat(lambda *_: Reply(private, 1, 1, "stop", 0.0)))
    [span] = spans.get_finished_spans()
    assert span.status.status_code is StatusCode.ERROR
    assert span.status.description is None
    assert (private in recorded(span)) == ("responses" in capture)


@pytest.mark.parametrize("capture", [set(), {"prompts", "responses", "parsed"}])
def test_refusal_events_never_record_provider_response_bodies(spans, monkeypatch, capture):
    monkeypatch.setattr(calls, "CAPTURE", capture)
    private = "HTTP 400: response_format unsupported PRIVATE PROVIDER RESPONSE"
    _, attempts = call(FakeChat(lambda *_: Reply("{}", 1, 1, "stop", 0.0, (private,))))
    [span] = spans.get_finished_spans()
    assert private not in recorded(span)
    assert [(event.name, dict(event.attributes)) for event in span.events] == [("refused attempt", {"attempt": 1})]
    assert attempts[0].error == private  # Tracing does not rewrite the extraction's existing artifact diagnostics.


def test_raised_errors_keep_the_failure_without_exporting_their_content(spans):
    def fail(*_):
        raise RuntimeError("PRIVATE PROVIDER RESPONSE")

    with pytest.raises(RuntimeError, match="PRIVATE PROVIDER RESPONSE"):
        call(FakeChat(fail))
    [span] = spans.get_finished_spans()
    assert span.status.status_code is StatusCode.ERROR
    assert "PRIVATE PROVIDER RESPONSE" not in recorded(span)
    assert [(event.name, dict(event.attributes)) for event in span.events] == [
        ("exception", {"exception.type": "RuntimeError"})]


@pytest.mark.parametrize("outcome", ["ok", "invalid", "exception"])
def test_pdf_span_never_exports_content_even_under_full_text_capture(spans, monkeypatch, outcome):
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.vision.prompt import envelope_response_schema

    monkeypatch.setattr(calls, "CAPTURE", {"prompts", "responses", "parsed"})
    tree = Schema(recordDescription="Synthetic", recordScope="document",
                  schemaNodes=[{"id": "x", "name": "x", "type": "string"}])

    class Provider:
        model = "example"

        def complete(self, **kw):
            if outcome == "exception":
                raise ValueError("SENTINEL provider error")
            text = '{"data":{"x":"SENTINEL body"}}' if outcome == "ok" else "SENTINEL invalid"
            return Reply(text, 64, 15, "stop", .1, ("SENTINEL refusal",))

    def run():
        return calls.execute_pdf(Provider(), stage="extract", page_count=1, schema=envelope_response_schema(tree),
                                 policy=None, counted=8000, context=32768, reserve=4096,
                                 request={"user": "SENTINEL prompt"}, images=[("image/jpeg", b"SENTINEL image")])

    if outcome == "exception":
        with pytest.raises(ValueError):
            run()
    else:
        text, call, _ = run()
        assert bool(text) == call.ok == (outcome == "ok")
    [span] = spans.get_finished_spans()
    assert span.name == "extract" and span.attributes["llm.model_name"] == "example"
    assert (span.status.status_code == StatusCode.ERROR) == (outcome != "ok")
    assert "SENTINEL" not in recorded(span) and "input.value" not in span.attributes
    if outcome != "exception":
        assert span.attributes["llm.token_count.prompt"] == 64
        assert span.attributes["llm.token_count.completion"] == 15
        assert span.attributes["free.finish"] == "stop"
