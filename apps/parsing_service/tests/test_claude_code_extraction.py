"""Claude Code isolation, event checks and conservative budgets through real child processes, without model access."""
import hashlib
import json
import os
import sys
import time
from io import BytesIO, StringIO
from unittest.mock import Mock

import pytest
from PIL import Image

from kei_exp.kie.extract.claude_code import CONTEXT_TOKENS, POLICY, ClaudeCodeChat
from kei_exp.kie.extract.llm import ModelOutputError
from kei_exp.kie.extract.models import defaults, registry
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.tokens import counter_for
from kei_exp.workflows.durable_extract import PinnedCounter, chat_for

SCHEMA = {"type": "object", "properties": {"identifier": {"type": "string", "x-free-type": "string"}},
          "required": ["identifier"], "additionalProperties": False}
PLAIN = {"type": "object", "properties": {"identifier": {"type": "string"}},
         "required": ["identifier"], "additionalProperties": False}
MODEL = "claude-test-1"


@pytest.fixture
def cli(tmp_path, monkeypatch):
    def configure(*, tools=("StructuredOutput",), mcp=(), blocks=None, compact=False, models=None,
                  usage=None, window=200000, result=None, structured=True, hang=False, stall=False,
                  logged_in=True, emit_result=True, extra_event=None, searches=0, stream=None):
        script = tmp_path / "fake-claude"
        recorded = tmp_path / "invocation.json"
        settings = dict(stream=stream, tools=list(tools), mcp=list(mcp), compact=compact, hang=hang, stall=stall,
                        extra_event=extra_event, searches=searches,
                        logged_in=logged_in, emit_result=emit_result, window=window, structured=structured,
                        blocks=blocks or [{"type": "thinking", "thinking": ""},
                                          {"type": "tool_use", "name": "StructuredOutput",
                                           "input": {"identifier": "FREE-LOCAL-001"}}],
                        models=models or [MODEL],
                        usage=usage or {"input_tokens": 2, "cache_read_input_tokens": 0,
                                        "cache_creation_input_tokens": 98, "output_tokens": 20},
                        result=result or {"subtype": "success", "is_error": False})
        script.write_text(f"#!{sys.executable}\n" + """
import base64, hashlib, json, os, sys, time
settings = SETTINGS

def emit(event):
    print(json.dumps(event), flush=True)

if sys.argv[1:3] == ['auth', 'status']:
    emit({'loggedIn': settings['logged_in'], 'authMethod': 'oauth_token'})
    sys.exit(0)
if settings['stall']:
    time.sleep(60)
source = sys.stdin.read()
if "--input-format" in sys.argv:
    assert source.endswith("\\n") and source.count("\\n") == 1
    source = json.loads(source)
    assert not os.listdir()
    # Keep only digests of the image blocks, and check the other channels before recording the invocation.
    for block in source["message"]["content"]:
        if block["type"] == "image":
            encoded = block["source"].pop("data")
            assert encoded not in str(sys.argv) and encoded not in str(os.environ)
            block["source"]["digest"] = hashlib.sha256(base64.b64decode(encoded, validate=True)).hexdigest()
safe = {"HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"}
environment = {k: v if k in safe else "set" for k, v in os.environ.items()}
with open(RECORDED, 'w') as saved:
    json.dump({'arguments': sys.argv[1:], 'source': source, 'cwd': os.getcwd(), 'environment': environment,
               'operator_token': os.environ.get('CLAUDE_CODE_OAUTH_TOKEN') == 'deployment-token'}, saved)
emit({'type': 'system', 'subtype': 'init', 'tools': settings['tools'], 'mcp_servers': settings['mcp'],
      'model': settings['models'][0]})
if settings['stream']:
    for _ in range(10):
        emit({'type': 'stream_event', 'event': {'type': 'content_block_delta',
              'delta': {'type': 'input_json_delta', 'partial_json': ' ' if settings['stream'] == 'active' else ''}}})
        time.sleep(0.1)
if settings['hang']:
    time.sleep(60)
if settings['extra_event']:
    emit(settings['extra_event'])
if settings['compact']:
    emit({'type': 'system', 'subtype': 'compact_boundary'})
for piece in ('{"ident', 'ifier":"FREE-LOCAL-001"}'):
    emit({'type': 'stream_event', 'event': {'type': 'content_block_delta',
          'delta': {'type': 'input_json_delta', 'partial_json': piece}}})
emit({'type': 'assistant', 'message': {'content': settings['blocks']}})
if settings['emit_result']:
    emit({'type': 'result', **settings['result'], 'usage': settings['usage'],
          **({'structured_output': {'identifier': 'FREE-LOCAL-001'}} if settings['structured'] else {}),
          'modelUsage': {model: {'contextWindow': settings['window'], 'webSearchRequests': settings['searches']}
                         for model in settings['models']}})
""".replace("SETTINGS", repr(settings)).replace("RECORDED", repr(str(recorded))))
        script.chmod(0o700)
        monkeypatch.setenv("KEI_CLAUDE_BINARY", str(script))
        monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "deployment-token")
        return recorded
    return configure


def extract(chat=None):
    return (chat or ClaudeCodeChat(model=MODEL, timeout=3)).complete(
        system="Extract the identifier.", user="Document identifier: FREE-LOCAL-001.", schema=SCHEMA)


def test_one_isolated_structured_turn_and_reported_usage(cli, monkeypatch):
    monkeypatch.setenv("FREE_KEI_POSTGRES_PASSWORD", "never-forwarded")
    recorded = cli()
    reply = extract()
    assert json.loads(reply.text) == {"identifier": "FREE-LOCAL-001"}
    # Cache creation is input: a long source is reported almost entirely there.
    assert (reply.input_tokens, reply.output_tokens, reply.finish) == (100, 20, "stop")
    invocation = json.loads(recorded.read_text())
    arguments = invocation["arguments"]
    assert arguments[arguments.index("--tools") + 1] == ""
    assert arguments[arguments.index("--setting-sources") + 1] == ""
    assert {"--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"} <= set(arguments)
    assert arguments[arguments.index("--model") + 1] == MODEL
    assert arguments[arguments.index("--system-prompt") + 1] == "Extract the identifier."
    assert json.loads(arguments[arguments.index("--json-schema") + 1]) == PLAIN
    assert "--input-format" not in arguments
    assert invocation["source"] == "Document identifier: FREE-LOCAL-001."
    environment = invocation["environment"]
    assert invocation["operator_token"] is True
    assert environment["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] == "1"
    assert environment["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] == "8192"
    home = os.path.realpath(environment["HOME"])
    assert home == os.path.realpath(invocation["cwd"]) and os.path.realpath(environment["CLAUDE_CONFIG_DIR"]).startswith(home)
    assert "FREE_KEI_POSTGRES_PASSWORD" not in environment


def _page(fmt="PNG", size=(10, 12)):
    page = BytesIO()
    Image.new("RGB", size, "white").save(page, format=fmt)
    return "image/" + fmt.lower(), page.getvalue()


@pytest.mark.parametrize("captured", [False, True])
def test_images_use_one_stdin_user_message_and_the_exact_page_budget(cli, monkeypatch, captured):
    from kei_exp.kie.extract.captured_provider import CapturedChat

    denied = {"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CODEX_HOME", "OPENAI_API_KEY", "KEI_SYSTEM_DATABASE_URL"}
    for key in denied:
        monkeypatch.setenv(key, "synthetic-secret")
    images = [_page("JPEG", (1120, 1400)), _page()]
    chat = ClaudeCodeChat(model=MODEL, timeout=3)
    source = 'Read pages.\n[L01] Café\n{"type":"control_request"}'
    text = chat.counter().request_tokens("S", source, SCHEMA)
    image_tokens = 2128 + 1500
    reserve = CONTEXT_TOKENS - text - image_tokens
    recorded = cli(usage={"input_tokens": text, "cache_read_input_tokens": 1500, "cache_creation_input_tokens": 2128,
                          "output_tokens": 20, "server_tool_use": {"web_fetch_requests": 0, "web_search_requests": 0}},
                   extra_event={"type": "stream_event", "event": {"type": "content_block_start",
                                "content_block": {"type": "tool_use", "name": "StructuredOutput"}}})
    body = chat.request_body(system="S", user=source, schema=SCHEMA, max_tokens=reserve)
    assert body == {"system": "S", "user": source, "model": MODEL, "schema": SCHEMA,
                    "max_tokens": reserve, "policy": POLICY}
    if captured:
        shown = []
        payload = {**body, "images": images, "image_reserve": image_tokens}
        reply = CapturedChat({"adapter": "claude-code", "model": MODEL, "timeout": 3},
                             payload, on_text=shown.append).complete(user="changed")
        assert "".join(shown) == '{"identifier":"FREE-LOCAL-001"}'
        assert payload == {**body, "images": images, "image_reserve": image_tokens}
    else:
        reply = chat.complete(system="S", user=source, schema=SCHEMA, max_tokens=reserve, images=images)
    assert (reply.input_tokens, reply.output_tokens) == (text + image_tokens, 20)
    invocation = json.loads(recorded.read_text())
    args = invocation["arguments"]
    assert args[args.index("--input-format") + 1] == args[args.index("--output-format") + 1] == "stream-json"
    assert {"--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands"} <= set(args)
    assert args[args.index("--tools") + 1] == "" and "--replay-user-messages" not in args
    assert json.loads(args[args.index("--json-schema") + 1]) == PLAIN
    assert "Read pages." not in str(args) and invocation["operator_token"] is True
    assert not denied.intersection(invocation["environment"])
    assert invocation["environment"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] == str(reserve)
    assert invocation["source"] == {
        "type": "user", "session_id": "", "parent_tool_use_id": None,
        "message": {"role": "user", "content": [
            {"type": "text", "text": source},
            *[{"type": "image", "source": {"type": "base64", "media_type": mime,
                                          "digest": hashlib.sha256(data).hexdigest()}} for mime, data in images],
        ]},
    }


def _raw_cli_reply(monkeypatch, output):
    # A CLI result is already JSON. Construct it without rounding its numbers
    # or dropping duplicate keys in the fixture itself.
    from kei_exp.kie.extract import claude_code

    event = json.dumps({
        "type": "result", "subtype": "success", "is_error": False,
        "usage": {"input_tokens": 1, "cache_read_input_tokens": 2, "cache_creation_input_tokens": 3,
                  "output_tokens": 4},
        "modelUsage": {MODEL: {"contextWindow": CONTEXT_TOKENS}},
        "extra": [{"structured_output": {}}, '"structured_output": { }'],
    })
    line = event[:-1] + r', "structured_\u006futput" : ' + output + ', "result": "done"}\n'
    process = Mock(stdin=StringIO(), stdout=StringIO(line))
    monkeypatch.setattr(claude_code.subprocess, "Popen", lambda *args, **kwargs: process)
    data = {"type": "object", "properties": {"n": {"type": "number"}}, "required": ["n"],
            "additionalProperties": False}
    schema = {"type": "object", "properties": {"data": data}, "required": ["data"], "additionalProperties": False}
    reply = ClaudeCodeChat(model=MODEL).complete(system="Read", user="Page", schema=schema, images=[_page()])
    return reply.text, schema


@pytest.mark.parametrize("token, valid", [
    ("0.1234567890123456789", False), ("1e-500", False), ("9007199254740993", False),
    ("-0", True), ("1.2500E+02", True),
])
def test_structured_reply_preserves_number_tokens_until_pdf_validation(monkeypatch, token, valid):
    from kei_exp.kie.vision.reply import checkpoint_text

    output = '{"data": {"n": ' + token + '}}'
    text, schema = _raw_cli_reply(monkeypatch, output)
    assert text == output
    assert checkpoint_text(text, "stop", "extract", schema, 1) == (text if valid else None)


@pytest.mark.parametrize("output", [
    r'{"data":{"n":1,"\u006e":2}}',
    r'{"data":{"n":1},"data":{"n":2}}',
    r'{"data":{"n":1}}, "structured_output":{"data":{"n":2}}',
    r'{"data":{"n":1},"refs":[{"private-field":1,"private-field":2}]}',
    r'{"data":{"n":NaN}}',
])
def test_structured_reply_refuses_ambiguous_cli_json_without_echo(monkeypatch, output):
    with pytest.raises(ModelOutputError, match="unreadable event") as error:
        _raw_cli_reply(monkeypatch, output)
    assert "private-field" not in str(error.value)


def test_invalid_or_over_budget_images_fail_before_launch(monkeypatch):
    monkeypatch.setenv("KEI_CLAUDE_BINARY", "/no/such/binary")
    chat = ClaudeCodeChat(model=MODEL)
    images = [_page()]
    body = chat.request_body(system="S", user="U", schema=SCHEMA)
    for invalid in ([], images * 5, [("image/png", b"synthetic-secret")], [("image/jpeg", images[0][1])],
                    [("image/svg+xml", images[0][1])], [("image/png", "synthetic-secret")]):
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


@pytest.mark.parametrize("event", [
    {"type": "control_request", "request": {"subtype": "can_use_tool"}},
    {"type": "system", "subtype": "permission_denied"},
    {"type": "tool_progress", "tool_name": "Bash"},
    {"type": "system", "subtype": "status", "status": "compacting"},
    {"type": "stream_event", "event": {"type": "content_block_start",
                                       "content_block": {"type": "server_tool_use", "name": "web_search"}}},
    {"type": "stream_event", "event": {"type": "content_block_start",
                                       "content_block": {"type": "tool_use", "name": "Bash"}}},
])
def test_forbidden_events_stop_an_image_call_before_any_preview(cli, event):
    cli(extra_event=event)
    chat = ClaudeCodeChat(model=MODEL, timeout=3)
    body = chat.request_body(system="S", user="U", schema=SCHEMA)
    shown = []
    with pytest.raises(ModelOutputError, match="tools|compacted"):
        chat.complete_request({**body, "images": [_page()], "image_reserve": 1500}, on_text=shown.append)
    assert not shown


@pytest.mark.parametrize("settings", [
    {"searches": 1},
    {"result": {"subtype": "success", "is_error": False, "permission_denials": [{"tool_name": "Bash"}]}},
    {"result": {"subtype": "success", "is_error": False, "deferred_tool_use": {"name": "Bash"}}},
    {"usage": {"input_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0,
               "output_tokens": 20, "server_tool_use": {"web_fetch_requests": 1}}},
])
def test_final_tool_reports_invalidate_an_otherwise_successful_image_call(cli, settings):
    cli(**settings)
    with pytest.raises(ModelOutputError, match="tools"):
        ClaudeCodeChat(model=MODEL, timeout=3).complete(system="S", user="U", schema=SCHEMA, images=[_page()])


def test_image_usage_includes_caching_and_untrusted_fields_stay_out_of_errors(cli):
    chat = ClaudeCodeChat(model=MODEL, timeout=3)
    counted = chat.counter().request_tokens("S", "U", SCHEMA) + 1500
    usage = {"input_tokens": counted, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 20}
    for settings in ({"usage": {**usage, "cache_read_input_tokens": 1}},
                     {"usage": {**usage, "cache_creation_input_tokens": -1}},
                     {"window": "synthetic-secret"}, {"models": [MODEL, "synthetic-secret"]},
                     {"usage": {**usage, "output_tokens": 8193}}):
        cli(**settings)
        with pytest.raises(ModelOutputError) as error:
            chat.complete(system="S", user="U", schema=SCHEMA, images=[_page()])
        assert "synthetic-secret" not in str(error.value)


def test_a_stalled_image_write_cannot_outlive_the_deadline(cli):
    cli(stall=True)
    page = BytesIO()
    Image.new("RGB", (256, 256)).save(page, format="PNG", compress_level=0)
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        ClaudeCodeChat(model=MODEL, timeout=0.5).complete(
            system="S", user="Read page", schema=SCHEMA, images=[("image/png", page.getvalue())])
    assert time.monotonic() - started < 3


@pytest.mark.parametrize("settings", [
    {"tools": ["StructuredOutput", "Bash"]},
    {"mcp": [{"name": "server", "status": "connected"}]},
    {"blocks": [{"type": "tool_use", "name": "Bash", "input": {}}]},
    {"blocks": [{"type": "server_tool_use", "name": "web_search", "input": {}}]},
])
def test_tools_are_refused(cli, settings):
    cli(**settings)
    with pytest.raises(ModelOutputError, match="tools"):
        extract()


def test_compaction_is_refused(cli):
    cli(compact=True)
    with pytest.raises(ModelOutputError, match="compacted"):
        extract()


def test_a_call_to_any_other_model_is_refused(cli):
    cli(models=[MODEL, "claude-background-1"])
    with pytest.raises(ModelOutputError, match="only the selected model"):
        extract()


@pytest.mark.parametrize("settings", [
    {"usage": {"output_tokens": 20}},
    {"usage": {"input_tokens": 50000, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 20}},
    {"window": 8192},
    {"usage": {"input_tokens": 100, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 8193}},
    {"result": {"subtype": "success", "is_error": True}},
    {"result": {"subtype": "error_max_turns", "is_error": False}},
    {"structured": False},
    {"emit_result": False},
])
def test_unverified_or_exceeded_budgets_and_failed_turns_are_refused(cli, settings):
    cli(**settings)
    with pytest.raises(ModelOutputError):
        extract()


def test_active_turn_can_outlive_the_timeout_without_a_preview(cli):
    cli(stream="active")
    reply = extract(ClaudeCodeChat(model=MODEL, timeout=0.6))
    assert json.loads(reply.text)["identifier"] == "FREE-LOCAL-001"


def test_empty_deltas_do_not_extend_a_turn(cli):
    cli(stream="empty")
    with pytest.raises(TimeoutError):
        extract(ClaudeCodeChat(model=MODEL, timeout=0.6))


def test_a_hung_child_is_terminated_within_the_call_deadline(cli):
    cli(hang=True)
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        extract(ClaudeCodeChat(model=MODEL, timeout=0.3))
    assert time.monotonic() - started < 3


def test_a_child_that_stops_reading_cannot_block_the_source_write_past_the_deadline(cli):
    cli(stall=True)
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        ClaudeCodeChat(model=MODEL, timeout=0.5, max_tokens=1024).complete(
            system="S", user="文" * 19000, schema=SCHEMA)
    assert time.monotonic() - started < 3


def test_oversize_source_is_refused_before_starting_a_process(monkeypatch):
    monkeypatch.setenv("KEI_CLAUDE_BINARY", "/no/such/binary")
    with pytest.raises(ModelOutputError, match="budget"):
        ClaudeCodeChat(model=MODEL).complete(system="S", user="x" * CONTEXT_TOKENS, schema=SCHEMA)


def test_counter_labels_multilingual_bytes_as_an_upper_bound():
    counter = counter_for(ClaudeCodeChat(model=MODEL))
    assert counter.identity()["source"] == POLICY
    assert counter.identity()["input_counting"] == "upper_bound"
    assert counter.request_tokens("S", "中文", SCHEMA) > counter.request_tokens("S", "ab", SCHEMA)


def test_deployment_registry_pins_claude_code_for_both_roles_and_requires_a_model():
    models = registry({"KEI_EXTRACT_PROVIDER": "claude-code", "KEI_EXTRACT_MODEL": MODEL})
    assert defaults(models) == {"fields": "instruct", "reasoning": "instruct"}
    assert isinstance(models["instruct"].chat(), ClaudeCodeChat)
    for invalid in ({}, {"KEI_EXTRACT_MODEL": "invalid model"}):
        with pytest.raises(ValueError, match="requires KEI_EXTRACT_MODEL"):
            registry({"KEI_EXTRACT_PROVIDER": "claude-code", **invalid})


def test_durable_provider_and_budget_preserve_actual_usage_without_exact_equality(cli):
    cli()
    provider = {"adapterVersion": 1, "adapter": "claude-code", "model": MODEL, "url": "claude://local",
                "timeout": 3, "maxTokens": 8192}
    chat = chat_for(provider)
    counter = PinnedCounter({"context": CONTEXT_TOKENS, "counted": 4500}, upper_bound=True)
    parsed, calls = complete(chat, stage="record", record=0, system="Extract the identifier.",
                             user="Document identifier: FREE-LOCAL-001.", schema=SCHEMA, counter=counter, max_tokens=8192)
    assert parsed == {"identifier": "FREE-LOCAL-001"} and calls[-1].ok
    assert calls[-1].input_tokens == 100 and calls[-1].counted_input_tokens == 4500


def test_saved_provider_payload_is_sent_without_recomposition_and_streamed(cli):
    from kei_exp.kie.extract.captured_provider import CapturedChat
    recorded = cli()
    payload = ClaudeCodeChat(model=MODEL).request_body(system="Pinned instructions.", user="Pinned source.", schema=SCHEMA)
    shown = []
    reply = CapturedChat({"adapter": "claude-code", "model": MODEL, "timeout": 3}, payload, on_text=shown.append).complete(
        system="Changed instructions", user="Changed source", schema={})
    assert json.loads(reply.text)["identifier"] == "FREE-LOCAL-001"
    assert "".join(shown) == '{"identifier":"FREE-LOCAL-001"}'
    invocation = json.loads(recorded.read_text())
    assert invocation["arguments"][invocation["arguments"].index("--system-prompt") + 1] == "Pinned instructions."
    assert invocation["source"] == "Pinned source."


def test_limited_claude_code_counters_retain_the_explicit_usage_policy():
    from kei_exp.kie.extract.method import LimitedCounter
    assert LimitedCounter(ClaudeCodeChat(model=MODEL).counter(), 32768).upper_bound


@pytest.mark.parametrize("logged_in", [True, False])
def test_listing_offers_the_deployment_model_once_a_credential_is_configured(cli, monkeypatch, logged_in):
    from kei_exp import api
    from kei_exp.kie.extract import models
    cli(logged_in=logged_in)
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "claude-code", "KEI_EXTRACT_MODEL": MODEL}))
    listing = api.list_extraction_models()
    assert listing["models"] == [{"key": "instruct", "repo": MODEL, "roles": ["fields", "reasoning"],
                                  "reachable": logged_in, "serving": logged_in}]
    assert listing["defaults"] == {"fields": "instruct", "reasoning": "instruct"}


def test_a_missing_cli_keeps_the_default_visible_but_unavailable(monkeypatch):
    from kei_exp import api
    from kei_exp.kie.extract import models
    monkeypatch.setenv("KEI_CLAUDE_BINARY", "/no/such/binary")
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "claude-code", "KEI_EXTRACT_MODEL": MODEL}))
    assert api.list_extraction_models()["models"][0]["reachable"] is False


@pytest.mark.parametrize("key", ["claude:" + MODEL, "codex:" + MODEL])
def test_choices_cannot_name_a_model_the_deployment_did_not_select(monkeypatch, key):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.run import Options
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry({"KEI_EXTRACT_PROVIDER": "claude-code", "KEI_EXTRACT_MODEL": MODEL}))
    with pytest.raises(ValueError, match="unknown extraction model"):
        Options(models={"fields": key})
