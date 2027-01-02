"""Codex protocol, isolation and conservative budgets through real child processes, without model access."""
import hashlib
import json
import sys
import time
from io import BytesIO

import pytest
from PIL import Image

from kei_exp.kie.extract.codex import CONTEXT_TOKENS, POLICY, CodexChat
from kei_exp.kie.extract.llm import ModelOutputError
from kei_exp.kie.extract.models import defaults, registry
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.tokens import counter_for
from kei_exp.workflows.durable_extract import PinnedCounter, chat_for

SCHEMA = {"type": "object", "properties": {"identifier": {"type": "string"}},
          "required": ["identifier"], "additionalProperties": False}


@pytest.fixture
def server(tmp_path, monkeypatch):
    def configure(*, activity=None, usage=True, input_tokens=100, output_tokens=20, window=272000,
                  status="completed", hang=False, stall=False, catalog=None, before_thread=None, session=None, stream=None):
        script = tmp_path / "fake-codex"
        recorded = tmp_path / "requests.jsonl"
        script.write_text(f"#!{sys.executable}\n" + """
import base64, hashlib, json, os, sys, time
settings = SETTINGS
recorded = RECORDED

def emit(event):
    print(json.dumps(event), flush=True)

for line in sys.stdin:
    request = json.loads(line)
    if request["method"] == "turn/start":
        # Record image digests only. An image or the source in process arguments/environment is a test failure.
        for item in request["params"]["input"]:
            if item["type"] != "image":
                continue
            prefix, encoded = item.pop("url").split(",", 1)
            assert encoded not in str(sys.argv) and encoded not in str(os.environ)
            source = request["params"]["input"][0]["text"].splitlines()[0]
            assert len(source) < 2 or source not in str(sys.argv)
            item["prefix"] = prefix
            item["digest"] = hashlib.sha256(base64.b64decode(encoded, validate=True)).hexdigest()
            assert not os.listdir()
            assert os.path.basename(os.environ["CODEX_HOME"]) == "operator-home"
            assert not {"CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL",
                        "KEI_SYSTEM_DATABASE_URL", "FREE_KEI_POSTGRES_PASSWORD"}.intersection(os.environ)
    with open(recorded, 'a') as saved:
        saved.write(json.dumps(request) + '\\n')
    method = request['method']
    if method == 'initialize':
        emit({'id': request['id'], 'result': {}})
        if settings['stall'] is True:
            time.sleep(60)
    if method == 'model/list':
        page = int(request['params'].get('cursor') or 0)
        catalog = settings['catalog'] or [{'data': [{'model': 'test-model', 'supportedReasoningEfforts': [{'reasoningEffort': 'low'}]}]}]
        emit({'id': request['id'], 'result': catalog[page]})
    if method == 'thread/start':
        if settings['before_thread']:
            emit(settings['before_thread'])
        result = {'model': request['params']['model'], 'modelProvider': 'openai',
                  'approvalPolicy': 'never', 'sandbox': {'type': 'readOnly', 'networkAccess': False},
                  'thread': {'id': 'test-thread', 'modelProvider': 'openai', 'ephemeral': True}}
        result.update(settings['session'] or {})
        emit({'id': request['id'], 'result': result})
        if settings['stall'] == 'turn':
            time.sleep(60)
    if method == 'turn/start':
        emit({'id': request['id'], 'result': {'turn': {'id': 'test-turn'}}})
        if settings['stream']:
            for _ in range(10):
                emit({'method': 'item/agentMessage/delta',
                      'params': {'threadId': 'test-thread',
                                 'turnId': 'other-turn' if settings['stream'] == 'unrelated' else 'test-turn',
                                 'delta': '' if settings['stream'] == 'empty' else 'x'}})
                time.sleep(0.1)
        if settings['hang']:
            time.sleep(60)
        if settings['activity'] == 'reroute':
            emit({'method': 'model/rerouted', 'params': {}})
        elif settings['activity']:
            emit({'method': 'item/started', 'params': {'item': {'type': settings['activity']}}})
        emit({'method': 'item/agentMessage/delta', 'params': {'delta': '{"identifier":"FREE-LOCAL-001"}'}})
        emit({'method': 'item/completed', 'params': {'item': {'type': 'agentMessage', 'text': '{"identifier":"FREE-LOCAL-001"}'}}})
        if settings['usage']:
            emit({'method': 'thread/tokenUsage/updated', 'params': {'tokenUsage': {
                'total': {'inputTokens': settings['input_tokens'], 'outputTokens': settings['output_tokens']},
                'modelContextWindow': settings['window']}}})
        emit({'method': 'turn/completed', 'params': {'turn': {'status': settings['status']}}})
""".replace("SETTINGS", repr(dict(activity=activity, usage=usage, input_tokens=input_tokens,
              output_tokens=output_tokens, window=window, status=status, hang=hang, stall=stall, catalog=catalog, stream=stream,
              before_thread=before_thread, session=session))).replace("RECORDED", repr(str(recorded))))
        script.chmod(0o700)
        monkeypatch.setenv("KEI_CODEX_BINARY", str(script))
        monkeypatch.setenv("CODEX_HOME", str(tmp_path / "operator-home"))
        return recorded
    return configure


def extract(chat=None):
    return (chat or CodexChat(model="test-model", timeout=3)).complete(
        system="Extract the identifier.", user="Document identifier: FREE-LOCAL-001.", schema=SCHEMA)


def test_one_isolated_structured_turn_and_reported_usage(server):
    recorded = server()
    reply = extract()
    assert json.loads(reply.text) == {"identifier": "FREE-LOCAL-001"}
    assert (reply.input_tokens, reply.output_tokens, reply.finish) == (100, 20, "stop")
    requests = [json.loads(line) for line in recorded.read_text().splitlines()]
    start = next(item['params'] for item in requests if item['method'] == 'thread/start')
    assert start['ephemeral'] and start['approvalPolicy'] == 'never' and start['sandbox'] == 'read-only'
    assert start['baseInstructions'] == 'Extract the identifier.'
    assert start['config']['mcp_servers'] == {} and not start['config']['features.shell_tool']
    assert not start['config']['features.multi_agent']
    turn = next(item['params'] for item in requests if item['method'] == 'turn/start')
    assert turn['outputSchema'] == SCHEMA
    assert turn["input"] == [{"type": "text", "text": "Document identifier: FREE-LOCAL-001.", "text_elements": []}]


def _page(fmt="PNG", size=(10, 12)):
    page = BytesIO()
    Image.new("RGB", size, "white").save(page, format=fmt)
    return "image/" + fmt.lower(), page.getvalue()


@pytest.mark.parametrize("captured", [False, True])
def test_images_use_one_ephemeral_stdin_turn_with_the_exact_page_budget(server, monkeypatch, captured):
    from kei_exp.kie.extract.captured_provider import CapturedChat

    for key in ("CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL",
                "KEI_SYSTEM_DATABASE_URL", "FREE_KEI_POSTGRES_PASSWORD"):
        monkeypatch.setenv(key, "synthetic-secret")
    images = [_page(), _page("JPEG", (1120, 1400))]
    chat = CodexChat(model="test-model", timeout=3)
    source = "Read these two pages.\n[L01] Café"
    text = chat.counter().request_tokens("S", source, SCHEMA)
    image_tokens = 1500 + 2128  # per-page floor plus a larger page at (1120 * 1400) // 784 + 128
    reserve = CONTEXT_TOKENS - text - image_tokens
    recorded = server(input_tokens=text + image_tokens)
    body = chat.request_body(system="S", user=source, schema=SCHEMA, max_tokens=reserve)
    assert body == {"system": "S", "user": source, "model": chat.model, "schema": SCHEMA,
                    "max_tokens": reserve, "policy": POLICY}
    if captured:
        shown = []
        payload = {**body, "images": images, "image_reserve": image_tokens}
        reply = CapturedChat({"adapter": "codex-cli", "model": chat.model, "timeout": 3},
                             payload, on_text=shown.append).complete(user="changed")
        assert "".join(shown) == reply.text
        assert payload == {**body, "images": images, "image_reserve": image_tokens}
    else:
        reply = chat.complete(system="S", user=source, schema=SCHEMA, max_tokens=reserve, images=images)
    assert (reply.input_tokens, reply.output_tokens) == (text + image_tokens, 20)
    requests = [json.loads(line) for line in recorded.read_text().splitlines()]
    assert [r["method"] for r in requests] == ["initialize", "initialized", "model/list", "thread/start", "turn/start"]
    start, turn = (r["params"] for r in requests[-2:])
    assert start["ephemeral"] and start["approvalPolicy"] == "never" and start["sandbox"] == "read-only"
    assert start["modelProvider"] == "openai" and start["allowProviderModelFallback"] is False
    assert start["model"] == turn["model"] == chat.model
    assert turn["outputSchema"] == SCHEMA
    assert turn["input"] == [
        {"type": "text", "text": source, "text_elements": []},
        *[{"type": "image", "prefix": f"data:{mime};base64", "digest": hashlib.sha256(data).hexdigest()}
          for mime, data in images],
    ]


def test_bad_pages_and_inconsistent_or_oversized_image_budgets_fail_before_launch(monkeypatch):
    monkeypatch.setenv("KEI_CODEX_BINARY", "/no/such/binary")
    chat = CodexChat(model="test-model")
    images = [_page()]
    body = chat.request_body(system="S", user="U", schema=SCHEMA)
    for invalid in ([], images * 5, [("image/png", b"synthetic-secret")], [("image/jpeg", images[0][1])],
                    [("image/png;synthetic-secret", images[0][1])], [("image/png", "synthetic-secret")]):
        with pytest.raises(ValueError, match="image") as error:
            chat.complete(system="S", user="U", schema=SCHEMA, images=invalid)
        assert "synthetic-secret" not in str(error.value)
    for extra in ({"images": images}, {"image_reserve": 1500},
                  *[{"images": images, "image_reserve": v} for v in (False, 1499, 1501, "1500")]):
        with pytest.raises(ValueError, match="image"):
            chat.complete_request({**body, **extra})
    reserve = CONTEXT_TOKENS - chat.counter().request_tokens("S", "U", SCHEMA) - 1499
    with pytest.raises(ModelOutputError, match="budget"):
        chat.complete(system="S", user="U", schema=SCHEMA, max_tokens=reserve, images=images)


def test_image_usage_is_bounded_and_untrusted_usage_cannot_leak_into_errors(server):
    chat = CodexChat(model="test-model", timeout=3)
    counted = chat.counter().request_tokens("S", "U", SCHEMA) + 1500
    for settings in ({"input_tokens": counted + 1}, {"input_tokens": "synthetic-secret"},
                     {"window": "synthetic-secret"}, {"output_tokens": 8193}):
        server(**settings)
        with pytest.raises(ModelOutputError, match="budget") as error:
            chat.complete(system="S", user="U", schema=SCHEMA, images=[_page()])
        assert "synthetic-secret" not in str(error.value)


@pytest.mark.parametrize("event", [
    {"method": "item/commandExecution/requestApproval", "id": 10, "params": {}},
    {"method": "thread/compacted", "params": {}},
    {"method": "model/rerouted", "params": {}},
    {"method": "item/mcpToolCall/progress", "params": {}},
    {"method": "item/started", "params": {"item": {"type": "commandExecution"}}},
    {"error": {"message": "synthetic-secret"}},
])
def test_forbidden_events_before_thread_acknowledgement_prevent_sending_pages(server, event):
    recorded = server(before_thread=event)
    with pytest.raises(ModelOutputError) as error:
        CodexChat(model="test-model", timeout=3).complete(system="S", user="U", schema=SCHEMA, images=[_page()])
    assert "synthetic-secret" not in str(error.value)
    assert "turn/start" not in recorded.read_text()


@pytest.mark.parametrize("session", [
    {"model": "other"}, {"modelProvider": "other"}, {"approvalPolicy": "on-request"},
    {"sandbox": {"type": "readOnly", "networkAccess": True}},
    {"sandbox": {"type": "workspaceWrite", "networkAccess": False}},
    {"thread": {"id": "test", "modelProvider": "openai", "ephemeral": False}},
    {"thread": {"id": "test", "modelProvider": "openai", "ephemeral": True, "path": "persisted"}},
])
def test_image_turn_requires_pinned_ephemeral_destination(server, session):
    recorded = server(session=session)
    with pytest.raises(ModelOutputError, match="ephemeral"):
        CodexChat("test-model", timeout=3).complete(system="S", user="U", schema=SCHEMA, images=[_page()])
    assert "turn/start" not in recorded.read_text()


def test_refusal_on_later_catalog_page_prevents_image_dispatch(server):
    model = {"model": "test-model", "supportedReasoningEfforts": [{"reasoningEffort": "low"}]}
    recorded = server(catalog=[{"data": [model], "nextCursor": "1"},
                               {"data": [{**model, "inputModalities": ["text"]}]}])
    with pytest.raises(ModelOutputError, match="image input"):
        CodexChat("test-model", timeout=3).complete(system="S", user="U", schema=SCHEMA, images=[_page()])
    assert "thread/start" not in recorded.read_text()


def test_a_stalled_image_write_cannot_outlive_the_deadline(server):
    server(stall="turn")
    page = BytesIO()
    Image.new("RGB", (256, 256)).save(page, format="PNG", compress_level=0)
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        CodexChat(model="test-model", timeout=0.5).complete(
            system="S", user="Read page", schema=SCHEMA, images=[("image/png", page.getvalue())])
    assert time.monotonic() - started < 3


def test_rerouted_turn_cannot_supply_a_result(server):
    server(activity="reroute")
    with pytest.raises(ModelOutputError, match="changed"):
        extract()


@pytest.mark.parametrize('activity', ['commandExecution', 'mcpToolCall', 'contextCompaction', 'collabAgentToolCall'])
def test_tools_and_compaction_are_refused(server, activity):
    server(activity=activity)
    with pytest.raises(ModelOutputError, match='tools or compaction'):
        extract()


@pytest.mark.parametrize('settings', [
    {'usage': False}, {'input_tokens': 50000}, {'window': 8192}, {'output_tokens': 8193}, {'status': 'failed'},
])
def test_unverified_or_exceeded_budgets_and_failed_turns_are_refused(server, settings):
    server(**settings)
    with pytest.raises(ModelOutputError):
        extract()


def test_active_turn_can_outlive_the_timeout_without_a_preview(server):
    server(stream="active")
    reply = extract(CodexChat(model="test-model", timeout=0.6))
    assert json.loads(reply.text)["identifier"] == "FREE-LOCAL-001"


@pytest.mark.parametrize("stream", ["empty", "unrelated"])
def test_empty_or_foreign_deltas_do_not_extend_a_turn(server, stream):
    server(stream=stream)
    with pytest.raises(TimeoutError):
        extract(CodexChat(model="test-model", timeout=0.6))


def test_a_hung_child_is_terminated_within_the_call_deadline(server):
    server(hang=True)
    with pytest.raises(TimeoutError):
        extract(CodexChat(model='test-model', timeout=0.2))


def test_a_child_that_stops_reading_cannot_block_a_write_past_the_deadline(server):
    # Within budget, yet its JSON-escaped instructions exceed the pipe buffer, so writing thread/start blocks.
    server(stall=True)
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        CodexChat(model='test-model', timeout=0.5, max_tokens=1024).complete(
            system='文' * 16000, user='Document identifier: FREE-LOCAL-001.', schema=SCHEMA)
    assert time.monotonic() - started < 3


def test_oversize_source_is_refused_before_starting_a_process(monkeypatch):
    monkeypatch.setenv('KEI_CODEX_BINARY', '/no/such/binary')
    with pytest.raises(ModelOutputError, match='budget'):
        CodexChat(model='test-model').complete(system='S', user='x' * CONTEXT_TOKENS, schema=SCHEMA)


def test_counter_labels_multilingual_bytes_as_an_upper_bound():
    chat = CodexChat(model='test-model')
    counter = counter_for(chat)
    assert counter.identity()['source'] == POLICY
    assert counter.identity()['input_counting'] == 'upper_bound'
    assert counter.request_tokens('S', '中文', SCHEMA) > counter.request_tokens('S', 'ab', SCHEMA)


def test_deployment_registry_pins_codex_for_both_roles_and_requires_a_model():
    models = registry({'KEI_EXTRACT_PROVIDER': 'codex-cli', 'KEI_EXTRACT_MODEL': 'test-model'})
    assert defaults(models) == {'fields': 'instruct', 'reasoning': 'instruct'}
    assert isinstance(models['instruct'].chat(), CodexChat)
    with pytest.raises(ValueError, match='requires KEI_EXTRACT_MODEL'):
        registry({'KEI_EXTRACT_PROVIDER': 'codex-cli'})


def test_durable_provider_and_budget_preserve_actual_usage_without_exact_equality(server):
    server()
    provider = {'adapterVersion': 1, 'adapter': 'codex-cli', 'model': 'test-model', 'url': 'codex://local',
                'timeout': 3, 'maxTokens': 8192}
    chat = chat_for(provider)
    counter = PinnedCounter({'context': CONTEXT_TOKENS, 'counted': 4500}, upper_bound=True)
    parsed, calls = complete(chat, stage='record', record=0, system='Extract the identifier.',
                             user='Document identifier: FREE-LOCAL-001.', schema=SCHEMA, counter=counter, max_tokens=8192)
    assert parsed == {'identifier': 'FREE-LOCAL-001'} and calls[-1].ok
    assert calls[-1].input_tokens == 100 and calls[-1].counted_input_tokens == 4500


def test_saved_provider_payload_is_sent_without_recomposition(server):
    from kei_exp.kie.extract.captured_provider import CapturedChat
    recorded = server()
    payload = CodexChat(model='test-model').request_body(system='Pinned instructions.', user='Pinned source.', schema=SCHEMA)
    reply = CapturedChat({'adapter': 'codex-cli', 'model': 'test-model', 'timeout': 3}, payload).complete(
        system='Changed instructions', user='Changed source', schema={})
    assert json.loads(reply.text)['identifier'] == 'FREE-LOCAL-001'
    requests = [json.loads(line) for line in recorded.read_text().splitlines()]
    assert next(item['params'] for item in requests if item['method'] == 'thread/start')['baseInstructions'] == 'Pinned instructions.'
    assert next(item['params'] for item in requests if item['method'] == 'turn/start')['input'][0]['text'] == 'Pinned source.'


def test_limited_exact_counters_do_not_need_identity_metadata():
    from types import SimpleNamespace
    from kei_exp.kie.extract.method import LimitedCounter
    from kei_exp.kie.extract.llm import Reply
    class ExactChat:
        model = 'test-model'
        def complete(self, **_):
            return Reply('{"identifier":"FREE-LOCAL-001"}', 120, 20, 'stop', 0.1)
    counter = LimitedCounter(SimpleNamespace(context_tokens=65536, request_tokens=lambda *_: 120), 32768)
    parsed, calls = complete(ExactChat(), stage='record', record=0, system='S', user='U', schema=SCHEMA,
                             max_tokens=8192, counter=counter)
    assert parsed['identifier'] == 'FREE-LOCAL-001' and calls[-1].ok


def test_limited_codex_counters_retain_the_explicit_usage_policy():
    from kei_exp.kie.extract.method import LimitedCounter
    counter = LimitedCounter(CodexChat(model='test-model').counter(), 32768)
    assert counter.upper_bound


def test_codex_catalog_populates_both_extraction_roles(monkeypatch):
    from kei_exp import api
    from kei_exp.kie.extract import codex, models
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "codex-cli", "KEI_EXTRACT_MODEL": "gpt-5.6-sol"}))
    def catalog(*, images=False):
        assert images is True
        return ["gpt-6.1-sol", "gpt-6-luna", "gpt-5.6-sol"]

    monkeypatch.setattr(codex, "available_models", catalog)
    listing = api.list_extraction_models()
    assert {m["repo"] for m in listing["models"]} == {"gpt-6.1-sol", "gpt-6-luna", "gpt-5.6-sol"}
    assert all(m["serving"] and m["reachable"] and m["roles"] == ["fields", "reasoning"] for m in listing["models"])
    assert listing["defaults"] == {"fields": "instruct", "reasoning": "instruct"}


def test_selected_codex_models_reach_the_clients_without_discovery_during_planning(monkeypatch):
    from kei_exp.kie.extract import codex, models
    from kei_exp.kie.extract.run import Options
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "codex-cli", "KEI_EXTRACT_MODEL": "gpt-5.6-sol"}))
    def no_discovery(*, images=False):
        raise AssertionError("Planning must not query model discovery")
    monkeypatch.setattr(codex, "available_models", no_discovery, raising=False)
    options = Options(models={"fields": "codex:gpt-6.1-sol", "reasoning": "codex:gpt-6-luna"})
    router = models.chats_for(options)
    assert router.fields.model == "gpt-6.1-sol" and router.reasoning.model == "gpt-6-luna"
    assert isinstance(router.fields, CodexChat) and isinstance(router.reasoning, CodexChat)



def test_model_discovery_reads_all_pages_without_starting_an_inference(server):
    from kei_exp.kie.extract.codex import available_models
    low = [{"reasoningEffort": "low", "description": ""}, {"reasoningEffort": "high", "description": ""}]
    recorded = server(catalog=[
        {"data": [{"id": "gpt-6.1-sol", "supportedReasoningEfforts": low},
                  {"id": "hidden", "hidden": True, "supportedReasoningEfforts": low}], "nextCursor": "1"},
        {"data": [{"model": "gpt-6-luna", "id": "display-only", "supportedReasoningEfforts": low},
                  {"id": "gpt-6.1-sol", "supportedReasoningEfforts": low},
                  # Extraction requests low effort; a model that would reject it is not offered.
                  {"id": "high-only", "supportedReasoningEfforts": low[1:]}, {"id": "unadvertised"}],
         "nextCursor": None}])
    assert available_models() == ["gpt-6.1-sol", "gpt-6-luna"]
    requests = [json.loads(line) for line in recorded.read_text().splitlines()]
    assert [r["method"] for r in requests] == ["initialize", "initialized", "model/list", "model/list"]
    assert requests[-1]["params"]["cursor"] == "1"


def test_vision_discovery_filters_input_modalities_on_all_pages_without_changing_text_discovery(server):
    from kei_exp.kie.extract.codex import available_models

    low = [{"reasoningEffort": "low"}]
    recorded = server(catalog=[
        {"data": [{"id": "text-only", "supportedReasoningEfforts": low, "inputModalities": ["text"]},
                  {"id": "default-modalities", "supportedReasoningEfforts": low}], "nextCursor": "1"},
        {"data": [{"id": "explicit", "supportedReasoningEfforts": low, "inputModalities": ["text", "image"]},
                  {"id": "malformed", "supportedReasoningEfforts": low, "inputModalities": "image"},
                  {"id": "empty", "supportedReasoningEfforts": low, "inputModalities": []},
                  {"id": "hidden", "hidden": True, "supportedReasoningEfforts": low, "inputModalities": ["image"]},
                  {"id": "no-low", "supportedReasoningEfforts": [], "inputModalities": ["image"]}], "nextCursor": None},
    ])
    assert available_models() == ["text-only", "default-modalities", "explicit", "malformed", "empty"]
    assert available_models(images=True) == ["default-modalities", "explicit"]
    assert "turn/start" not in recorded.read_text()


@pytest.mark.parametrize("catalog", [
    [{"data": [] , "nextCursor": "0"}, {"data": [], "nextCursor": "0"}],
    [{"data": "invalid"}],
])
def test_invalid_discovery_fails_without_leaking_the_process(server, catalog):
    from kei_exp.kie.extract.codex import available_models
    server(catalog=catalog)
    with pytest.raises(ModelOutputError, match="invalid model catalog"):
        available_models()


def test_failed_discovery_keeps_the_default_visible_but_unavailable(monkeypatch):
    from kei_exp import api
    from kei_exp.kie.extract import codex, models
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "codex-cli", "KEI_EXTRACT_MODEL": "old-model"}))
    def fail(*, images=False):
        raise TimeoutError("Unavailable")
    monkeypatch.setattr(codex, "available_models", fail)
    listing = api.list_extraction_models()
    assert listing["models"] == [{"key": "instruct", "repo": "old-model", "roles": ["fields", "reasoning"], "reachable": False, "serving": False}]


@pytest.mark.parametrize("provider,key", [("vllm", "codex:gpt-6.1-sol"), ("codex-cli", "codex:"),
                                          ("codex-cli", "codex:invalid model"), ("codex-cli", "codex:" + "a" * 123)])
def test_codex_choices_cannot_enable_a_backend_or_supply_an_invalid_id(monkeypatch, provider, key):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.run import Options
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": provider, "KEI_EXTRACT_MODEL": "default-model"}))
    with pytest.raises(ValueError, match="unknown extraction model"):
        Options(models={"fields": key})
