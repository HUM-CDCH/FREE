"""Compatible HTTP budgets are explicit, local and pinned through durable replay."""
from copy import deepcopy
import json

import pytest
import requests

from kei_exp.kie.extract import models, run
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.captured_provider import CapturedChat
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
from kei_exp.kie.extract.llm import CompatibleChat
from kei_exp.kie.extract.method import LimitedCounter
from kei_exp.kie.extract.tokens import BudgetUnavailable, counter_for
from kei_exp.workflows import durable_extract as worker
from tests.test_durable_calls import Streamed
from tests.test_durable_extraction import MemoryLease
from tests.test_extract_stages import evidence, passages
from tests.test_extract_tokens import Http, Response

ENV = {"KEI_EXTRACT_PROVIDER": "openai-compatible", "KEI_EXTRACT_URL": "https://gateway.test/v1/chat/completions",
       "KEI_EXTRACT_MODEL": "fixture/reader", "KEI_EXTRACT_CONTEXT_TOKENS": "32768"}
TREE = {"recordDescription": "Archive", "schemaNodes": [{"id": "t", "name": "title", "type": "verbatim-string"}]}
CALL = {"stage": "record", "record": 0, "system": "Read the title.", "user": "Été",
        "schema": {"type": "object", "properties": {"title": {"type": "string"}}}, "max_tokens": 64}


@pytest.mark.parametrize("overrides", [
    {"KEI_EXTRACT_CONTEXT_TOKENS": value} for value in ("", "None", "-100", "3.14", "1024")
] + [{"KEI_EXTRACT_MODEL": ""}, {"KEI_EXTRACT_URL": "https://user@gateway.test/v1/chat/completions"},
     {"KEI_EXTRACT_URL": ENV["KEI_EXTRACT_URL"] + "?query=test"}, {"KEI_EXTRACT_URL": ""}])
def test_compatible_requires_explicit_deployment_settings(overrides):
    with pytest.raises(ValueError, match="openai-compatible requires"):
        models.registry({**ENV, **overrides})


def test_compatible_budget_counts_the_rendered_input_locally_while_vllm_still_requires_tokenization():
    http = Http({})
    chat = models.registry(ENV)["instruct"].chat()
    counter = counter_for(chat, http=http)
    body = chat.request_body(system="S", user="Été", schema=CALL["schema"])
    assert "chat_template_kwargs" not in body and "response_format" in body
    body.pop("max_tokens")
    assert counter.upper_bound and counter.identity()["input_counting"] == "upper_bound"
    assert counter.request_tokens("S", "Été", CALL["schema"]) == 1024 + len(json.dumps(body, ensure_ascii=False).encode())
    assert LimitedCounter(counter, 8192).upper_bound and not http.sent
    vllm = models.registry({**ENV, "KEI_EXTRACT_PROVIDER": "vllm"})["instruct"].chat()
    with pytest.raises(BudgetUnavailable):
        counter_for(vllm, http=http)
    assert http.sent[0][0] == "https://gateway.test/tokenize"


def test_compatible_endpoint_can_serve_multiple_models_and_read_source_selections_without_tokenize(monkeypatch):
    from kei_exp import api
    registry = models.registry(ENV)
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry)
    monkeypatch.setattr(models, "DEFAULTS", models.defaults(registry))
    server = Http({
        "/v1/models": {"data": [{"id": "other"}, {"id": ENV["KEI_EXTRACT_MODEL"]}]},
        "/v1/chat/completions": {"choices": [{"message": {"content": '{"title":"@1"}'}, "finish_reason": "stop"}],
                                 "usage": {"prompt_tokens": 200, "completion_tokens": 8}},
    })
    monkeypatch.setattr(requests, "get", server.get)
    monkeypatch.setattr(requests, "post", server.post)
    assert api.list_extraction_models()["models"][0]["serving"]
    request = run.ExtractRequest(schema=TREE, options=run.historical_options("article"))
    result = run.dispatch(None, evidence(passages(["Été"])), request, models.chats_for(request.options))
    assert result["records"] == [{"title": "Été"}]
    assert result["evidence"][0]["location"]["raw"] == "Été"
    assert [url for url, _ in server.sent] == [ENV["KEI_EXTRACT_URL"]]


@pytest.mark.parametrize("prompt,output", [(None, 1), (False, 1), (99999, 1), (10, None), (10, 65)])
def test_usage_is_required_and_must_fit_both_reserves(monkeypatch, prompt, output):
    chat = models.registry(ENV)["instruct"].chat()
    counter = counter_for(chat)
    response = Response(200, {"choices": [{"message": {"content": "{}"}, "finish_reason": "stop"}],
                              "usage": {"prompt_tokens": prompt, "completion_tokens": output}})
    monkeypatch.setattr(requests, "post", lambda *_args, **_kwargs: response)
    parsed, calls = complete(chat, counter=counter, **CALL)
    assert parsed is None and not calls[-1].ok and "usage" in calls[-1].error


def test_oversized_request_is_refused_before_sending(monkeypatch):
    chat = models.registry(ENV)["instruct"].chat()
    monkeypatch.setattr(requests, "post", lambda *_args, **_kwargs: pytest.fail("unexpected HTTP call"))
    parsed, calls = complete(chat, counter=counter_for(chat), **{**CALL, "user": "€" * 12000})
    assert parsed is None and not calls[-1].ok and calls[-1].counted_input_tokens > 32768


def test_durable_capture_and_stream_keep_original_endpoint_and_context_across_configuration_changes(monkeypatch):
    class Lease(MemoryLease):
        pinned = None

        def call(self, name, *args):
            if name != "resolve_selection":
                return super().call(name, *args)
            if args[0] is not None:
                self.pinned = {"configuration": deepcopy(args[0])}
            return deepcopy(self.pinned)

    registry = models.registry(ENV)
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry)
    monkeypatch.setattr(models, "DEFAULTS", models.defaults(registry))
    lease = Lease(TREE)
    lease.state["selection"]["resolved"] = {"options": {"strategy": "article", "article": {"reading": "source_spans"}}}
    worker.effective(lease)
    monkeypatch.setattr(models, "EXTRACT_MODELS", {})
    _, router = worker.effective(lease)
    assert isinstance(router.fields, CompatibleChat)
    assert counter_for(router.reasoning).context_tokens == 32768
    with pytest.raises(NeedsCall):
        CapturePlanner(lease).complete(router.fields, **CALL)
    unit, = lease.units.values()
    request = unit["input"]["request"]
    provider, budget, payload = request["provider"], request["budget"], request["body"]["httpRequest"]
    assert provider["contextTokens"] == budget["context"] == 32768
    assert request["tokenizer"]["source"] == "openai-compatible:utf8-budget-v1"
    assert set(payload) == {"model", "temperature", "max_tokens", "messages", "response_format"}
    seen = []

    def send(url, *, json, **kwargs):
        assert url == ENV["KEI_EXTRACT_URL"]
        assert json == {**payload, "stream": True, "stream_options": {"include_usage": True}}
        return Streamed('{"title":"Été"}', prompt=100)

    monkeypatch.setattr(requests, "post", send)
    chat = CapturedChat(provider, payload, on_text=seen.append, stage="record")
    counter = worker.PinnedCounter(budget, upper_bound=request["tokenizer"]["input_counting"] == "upper_bound")
    parsed, calls = complete(chat, counter=counter, **CALL)
    assert parsed == {"title": "Été"} and calls[-1].ok and calls[-1].counted_input_tokens > 100
    assert "".join(seen) == '{"title":"Été"}'


@pytest.mark.parametrize("metadata, images", [
    ({"input_modalities": ["text"]}, False),
    ({"inputModalities": ["text", "IMAGE"]}, True),
    ({"architecture": {"input_modalities": ["text"]}}, False),
    ({"capabilities": {"vision": False}}, False),
    ({"supports_vision": True}, True),
    ({"input_modalities": ["text", "image"], "capabilities": {"vision": False}}, False),
    ({"inputModalities": ["images"], "architecture": {"input_modalities": ["text"]}}, False),
    ({"input_modalities": ["vision"], "architecture": {"inputModalities": ["text"]}}, False),
    ({"supports_vision": True, "supportsVision": False}, False),
    ({"vision": True, "capabilities": {"supportsVision": False}}, False),
    ({"supportsVision": True, "capabilities": {"inputModalities": ["text"]}}, False),
    ({"architecture": {"vision": False}, "capabilities": {"supports_vision": True}}, False),
    ({"architecture": {"inputModalities": [" VISION "]}, "supports_vision": "false"}, True),
    ({"capabilities": {"supportsVision": True}}, True),
    ({"capabilities": ["chat"]}, None),
    ({"input_modalities": []}, None),
    ({}, None),
])
def test_pdf_destinations_respect_declared_modalities_before_checkpointing(monkeypatch, metadata, images):
    from kei_exp import api

    class Lease(MemoryLease):
        pinned = None

        def call(self, name, value):
            assert name == "resolve_selection"
            if value is not None:
                self.pinned = {"configuration": deepcopy(value)}
            return deepcopy(self.pinned)

    probes = []

    def catalog(url, **kwargs):
        assert url == "https://gateway.test/v1/models"
        assert kwargs == {"timeout": 3, "allow_redirects": False}
        probes.append(1)
        return Response(200, {"data": [
            {"id": "other", "supports_vision": False},
            {"id": ENV["KEI_EXTRACT_MODEL"], **metadata},
        ]})

    monkeypatch.setattr(models, "EXTRACT_MODELS", models.registry(ENV))
    monkeypatch.setattr(requests, "get", catalog)
    monkeypatch.setattr(requests, "post", lambda *_a, **_kw: pytest.fail("unexpected completion"))
    listed, = api.list_extraction_models()["models"]
    assert listed["serving"] and listed.get("images") is images
    assert ("images" in listed) == (images is not None)
    lease = Lease({**TREE, "recordScope": "document"})
    lease.state["selection"]["resolved"] = {"options": {"strategy": "article", "reader": "vision-v1"}}
    if images is False:
        with pytest.raises(ValueError, match="cannot read PDF images"):
            worker.effective(lease)
        with pytest.raises(ValueError, match="cannot read PDF images"):
            models.chats_for(run.Options())
        assert not lease.pinned
    else:
        worker.effective(lease)
        worker.effective(lease)  # A retry reopens the pinned selection without discovery.
        models.chats_for(run.Options())
    assert len(probes) == 3  # Listing, admission (one URL for both roles), direct CLI.


@pytest.mark.parametrize("expected", [None, "reader"])
@pytest.mark.parametrize("first, second, images", [
    ({"inputModalities": ["text", "image"]}, {"vision": False}, False),
    ({"vision": False}, {"supports_vision": True}, False),
    ({}, {"architecture": {"inputModalities": ["images"]}}, True),
    ({"vision": True}, {}, True),
    ({}, {}, None),
])
def test_one_listing_combines_only_declarations_for_the_same_model(monkeypatch, expected, first, second, images):
    from kei_exp.runtime import served_model

    probes = []

    def catalog(url, **kwargs):
        probes.append(url)
        return Response(200, {"data": [
            {"id": "reader", **first}, {"id": "other", "vision": False}, {"id": "reader", **second},
        ]})

    monkeypatch.setattr(requests, "get", catalog)
    assert served_model(ENV["KEI_EXTRACT_URL"], expected=expected) == (True, "reader", images)
    assert probes == ["https://gateway.test/v1/models"]
