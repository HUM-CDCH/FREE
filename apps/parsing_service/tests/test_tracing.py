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


@pytest.mark.parametrize("capture_content,bad", [(False, False), (True, False), (False, True)])
def test_pi_traces_each_admitted_http_call_with_the_shared_capture_policy(spans, monkeypatch, capture_content, bad):
    from types import SimpleNamespace
    from kei_exp.kie.extract import pi_capture

    if capture_content:
        monkeypatch.setattr(calls, "CAPTURE", {"prompts", "responses", "parsed"})
    response = {"model": "fixture", "internal-metadata": "PRIVATE SERVER METADATA", "created": 3, "choices": [{"message": {"role": "assistant", "content": "RAW ANSWER"},
                "finish_reason": "stop"}], "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}}
    monkeypatch.setattr(pi_capture, "verify_model", lambda *_: None)
    monkeypatch.setattr(pi_capture, "verify_served_context", lambda *_: None)
    monkeypatch.setattr(pi_capture.requests.Session, "post", lambda *_a, **_kw: SimpleNamespace(
        status_code=400 if bad else 200, json=lambda: response))
    lease = SimpleNamespace(state={"selection": {"method": {"pi": {"resources": {}}}}}, call=lambda *_: True,
                            attempt="attempt", epoch=1)
    request = {"provider": {"model": "fixture", "url": "http://invalid.local/secret", "timeout": 1},
               "budget": {"context": 8192, "counted": 128, "reserve": 64}, "tokenizer": pi_capture.POLICY,
               "wire": '{"messages":[{"role":"user","content":"PRIVATE DOCUMENT"}]}', "purpose": "compaction"}
    saved = {"input": {"request": request, "digest": "digest"}}
    result = pi_capture.invoke_turn(lease, "capture-id", saved, lambda *_: True)
    assert result["ok"] is not bad
    [span] = spans.get_finished_spans()
    attributes = dict(span.attributes)
    assert attributes["openinference.span.kind"] == "LLM"
    assert (span.name, attributes["llm.model_name"], attributes["free.pi.purpose"]) == ("pi-turn", "fixture", "compaction")
    assert "secret" not in repr(attributes) and "PRIVATE SERVER METADATA" not in repr(attributes)
    if bad:
        assert span.status.status_code == StatusCode.ERROR
        assert span.events[0].attributes["exception.type"] == "ValueError"
    else:
        assert (attributes["llm.token_count.prompt"], attributes["llm.token_count.completion"]) == (2, 1)
        assert attributes["free.finish"] == "stop"
    if capture_content:
        assert attributes["input.value"] == request["wire"]
        assert json.loads(attributes["llm.output_messages.0.message.content"]) == {"content": "RAW ANSWER"}
        assert json.loads(attributes["output.value"])["content"][0]["text"] == "RAW ANSWER"
    else:
        assert "PRIVATE DOCUMENT" not in repr(attributes) and "RAW ANSWER" not in repr(attributes)
    lease.call = lambda *_: False
    assert pi_capture.invoke_turn(lease, "capture-id", saved, lambda *_: True)["boundary"]
    assert len(spans.get_finished_spans()) == 1
