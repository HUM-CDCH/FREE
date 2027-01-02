"""Provider failures and persistence failures stop admission before compilation."""
import inspect
import json
from dataclasses import asdict
from copy import deepcopy
from types import SimpleNamespace

import pytest
import requests

from kei_exp.kie.extract.calls import Call
from kei_exp.kie.extract import models
from kei_exp.workflows import durable_extract as worker


@pytest.mark.parametrize("context,reading", [("full", True), ("full", False), ("bounded", True), ("full", None)])
@pytest.mark.parametrize("adapter", ["instruct", "codex-cli", "claude-code"])
def test_explicit_article_settings_are_frozen_and_restored_without_serializer_conflicts(monkeypatch,context,reading,adapter):
    from kei_exp.kie.extract.models import ExtractModel
    key = "codex:gpt-6.1-sol" if adapter == "codex-cli" else "instruct"
    repo = {"codex-cli": "gpt-6.1-sol", "claude-code": "claude-test-1"}.get(adapter, "fixture/model")
    monkeypatch.setitem(models.EXTRACT_MODELS,"instruct",ExtractModel("instruct",repo,
        {"codex-cli": "codex://local", "claude-code": "claude://local"}.get(adapter,
         "http://127.0.0.1:12345/v1/chat/completions"),adapter,frozenset({"fields","reasoning"})))
    class Lease:
        state={"selection":{"schemaTree":{"recordDescription":"A document","recordScope":"document",
            "schemaNodes":[{"id":"title","name":"title","type":"string"}]},
            "resolved":{"options":{"strategy":"article","models":{"fields":key,"reasoning":key},
                "article":{"context":context,"context_tokens":8192},"start_page":2}}}}
        saved=None
        def call(self,routine,value):
            assert routine=="resolve_selection"
            if value is not None:
                assert self.saved is None
                self.saved={"configuration":deepcopy(value)}
            return deepcopy(self.saved)
    lease=Lease()
    if reading is None:
        del lease.state["selection"]["resolved"]["options"]["article"]
    elif reading:
        lease.state["selection"]["resolved"]["options"]["article"]["reading"] = "source_batch"
    request,router=worker.effective(lease)
    captured=deepcopy(lease.saved)
    assert request.options.article.reading == ("source_batch" if reading and context == "full" else None)
    assert request.options.article.context==context
    assert captured["configuration"]["options"]["article"]==request.options.article.model_dump()
    assert captured["configuration"]["options"]["start_page"]==2
    assert captured["configuration"]["models"]["fields"]["key"] == key
    assert captured["configuration"]["models"]["fields"]["adapter"] == adapter
    monkeypatch.delitem(models.EXTRACT_MODELS,"instruct")
    resumed,resumed_router=worker.effective(lease)
    assert resumed.options.article==request.options.article
    assert resumed.options.start_page==2
    assert resumed_router.models==router.models=={"fields":repo,"reasoning":repo}
    assert lease.saved==captured


@pytest.mark.parametrize("checkpoint",[False,True])
def test_failed_reply_is_reported_failed_on_first_execution_and_saved_replay(monkeypatch,checkpoint):
    output={"parsed":None,"calls":[{"ok":False,"recovered":False}]}
    events=[]
    class Lease:
        def __init__(self,*_):pass
        def __enter__(self):return self
        def __exit__(self,*_):pass
        def call(self,routine,*args):
            events.append(routine)
            if routine=="read_call":return {"checkpoint":{"output":output} if checkpoint else None,"intent":"RUN",
                "input":{"digest":"fixed","request":{"composer":1,"provider":{},"budget":{},"body":{"httpRequest":{},"max_whitespace":1,"kind":"native"}}}}
            if routine=="begin_call":return True
    monkeypatch.setattr(worker,"Lease",Lease)
    monkeypatch.setattr(worker,"coordinator",lambda:None)
    monkeypatch.setattr(worker,"chat_for",lambda _:SimpleNamespace())
    provider=[]
    def structure(*_,**__):
        provider.append(True)
        return None,Call("entry",0,None,None,0,None,False,"bad reply")
    monkeypatch.setattr(worker.calls,"structure",structure)
    result=inspect.unwrap(worker.invoke_capture)("extraction","attempt","capture")
    assert result=={"ok":False,"capture":"capture"}
    assert provider==([] if checkpoint else [True])
    assert events==(["read_call"] if checkpoint else ["read_call","begin_call","commit_output"])


def test_returned_output_is_retried_then_halts_admission_without_claiming_saved(monkeypatch):
    events=[]
    class Lease:
        def __init__(self,*_):pass
        def __enter__(self):return self
        def __exit__(self,*_):pass
        def call(self,routine,*args):
            events.append(routine)
            if routine=="read_call":return {"checkpoint":None,"intent":"RUN","input":{"digest":"fixed",
                "request":{"composer":1,"provider":{},"budget":{},"body":{"kind":"native"}}}}
            if routine=="begin_call":return True
            if routine=="commit_output":raise OSError("disposable save fault")
    monkeypatch.setattr(worker,"Lease",Lease)
    monkeypatch.setattr(worker,"coordinator",lambda:None)
    monkeypatch.setattr(worker,"chat_for",lambda _:SimpleNamespace())
    monkeypatch.setattr(worker.calls,"structure",lambda *_,**__:({"flag":False},Call("entry",0,1,0,0,None,True)))
    with pytest.raises(RuntimeError,match="could not be saved"):
        inspect.unwrap(worker.invoke_capture)("extraction","attempt","capture")
    assert events==["read_call","begin_call","commit_output","commit_output","commit_output","fail_call"]


@pytest.mark.parametrize("strategy,error,save_failure", [
    ("article", requests.Timeout, False), ("article", requests.HTTPError, False),
    ("catalog", requests.Timeout, False), ("catalog", requests.HTTPError, False),
    ("article", requests.Timeout, True),
])
def test_article_resolution_transport_failures_are_saved_before_fallback(monkeypatch, strategy, error, save_failure):
    from kei_exp.kie.extract import captured_provider
    events, committed = [], {}

    class Lease:
        state = {"selection": {"resolved": {"options": {"strategy": strategy}}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            events.append(routine)
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": {"digest": "fixed", "request": {
                    "composer": 1, "provider": {"model": "fixture/model", "url": "http://model", "timeout": 5},
                    "budget": {"context": 4096, "counted": 120, "reserve": 256},
                    "body": {"stage": "arbitration", "record": 0, "system": "s", "user": "u", "schema": {},
                             "max_tokens": 256, "httpRequest": {"model": "fixture/model", "messages": []}}}}}
            if routine == "begin_call":
                return True
            if routine == "commit_output":
                if save_failure:
                    raise OSError("disposable save fault")
                committed["output"] = args[2]
                return {"recoverable": True}

    def post(*args, **kwargs):
        raise error("do-not-log-provider-details")

    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    monkeypatch.setattr(captured_provider.requests, "post", post)
    def invoke():
        return inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
    if save_failure:
        with pytest.raises(RuntimeError, match="could not be saved"):
            invoke()
        assert events == ["read_call", "begin_call", "commit_output", "commit_output", "commit_output", "fail_call"]
    elif strategy == "catalog":
        assert invoke() == {"ok": False, "reason": error.__name__}
        assert events == ["read_call", "begin_call", "fail_call"] and not committed
    else:
        assert invoke() == {"ok": True, "capture": "capture"}
        assert events == ["read_call", "begin_call", "commit_output"]
        assert committed["output"]["parsed"] is None
        (call,) = committed["output"]["calls"]
        assert not call["ok"] and not call["recovered"] and error.__name__ in call["error"]
        assert (call["counted_input_tokens"], call["context_tokens"], call["max_output_tokens"]) == (120, 4096, 256)
        assert "do-not-log-provider-details" not in json.dumps(committed)


@pytest.mark.parametrize("scheduled", [True, False])
def test_a_call_asks_with_its_priority_only_a_server_that_schedules_by_it_and_saves_its_request_unchanged(
        monkeypatch, scheduled):
    from kei_exp.kie.extract import captured_provider
    from kei_exp.kie.extract.llm import OpenAIChat
    schema = {"type": "object"}
    http_request = OpenAIChat(model="fixture/model").request_body(system="s", user="u", schema=schema, max_tokens=256)
    saved = {"digest": "fixed", "request": {
        "composer": 1, "provider": {"model": "fixture/model", "url": "http://model", "timeout": 5},
        "budget": {"context": 4096, "counted": 120, "reserve": 256},
        "body": {"stage": "record", "record": 0, "system": "s", "user": "u", "schema": schema, "max_tokens": 256,
                 "max_whitespace": None, "httpRequest": http_request}}}
    committed, posted = [], []

    class Lease:
        state = {"selection": {"resolved": {"fieldPreviewVersion": 1, "options": {"strategy": "article"}}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": deepcopy(saved)}
            if routine == "commit_output":
                committed.append(args[1:])
                return {}
            return True
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    monkeypatch.setattr(worker.config, "PRIORITY_URLS", frozenset({"http://model"} if scheduled else {"http://other"}))
    monkeypatch.setattr(captured_provider.requests, "post", lambda url, json, **_: posted.append(json) or Streamed("{}"))
    assert inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture", 2)["capture"] == "capture"
    assert posted == [{**saved["request"]["body"]["httpRequest"], "stream": True, "stream_options": {"include_usage": True},
                       **({"priority": 2} if scheduled else {})}]
    assert committed[0][0] == "fixed"  # the output is saved against the request as it was finalized


@pytest.mark.parametrize("stage", ["extract", "continue", "verification"])
@pytest.mark.parametrize("adapter,scheduled", [("instruct", True), ("instruct", False), ("openai-compatible", True)])
def test_pdf_priority_only_changes_the_scheduled_vllm_transport(tmp_path, monkeypatch, stage, adapter, scheduled):
    from kei_exp.kie.extract import captured_provider
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.vision.prompt import envelope_response_schema

    schema = envelope_response_schema(Schema(recordDescription="Document", recordScope="document", schemaNodes=[
        {"id": "l", "name": "label", "type": "string"},
    ]))
    template = {"model": "reader", "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]}
    body = {"stage": stage, "system": "s", "user": "u", "schema": schema, "max_tokens": 256,
            "httpRequest": template, "imageRefs": [{"page": 1}]}
    if stage == "continue":
        body["replyPolicy"] = {"missing": [], "prior": ["a" * 64], "lineLimits": {"1": 1}}
    saved = {"digest": "fixed", "request": {
        "composer": 2, "provider": {"model": "reader", "url": "http://model", "timeout": 5, "adapter": adapter},
        "budget": {"context": 4096, "counted": 2000, "reserve": 256}, "body": body}}
    before = deepcopy(saved)
    committed, posted = [], []

    class Lease:
        state = {"source": {"runId": "source"}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": saved}
            if routine == "commit_output":
                committed.append(args[1:])
            return True

    response = SimpleNamespace(status_code=200, raise_for_status=lambda: None, json=lambda: {
        "choices": [{"message": {"content": '{"data":{"label":"A"}}'}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 120, "completion_tokens": 20},
    })
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    monkeypatch.setattr(worker.runs, "directory_of", lambda _: tmp_path)
    monkeypatch.setattr(worker.config, "PRIORITY_URLS", frozenset({"http://model"} if scheduled else ()))
    monkeypatch.setattr(captured_provider, "render_vision_images", lambda *_: [("image/png", b"page")])
    monkeypatch.setattr(captured_provider, "_http_post", lambda url, json, **_: posted.append(json) or response)
    assert inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture", 2) == {"ok": True, "capture": "capture"}
    assert saved == before and committed[0][0] == "fixed"
    payload, = posted
    assert payload.get("priority") == (2 if scheduled and adapter == "instruct" else None)
    assert payload["messages"][1]["content"][1]["type"] == "image_url"


@pytest.mark.parametrize("checkpoint", [False, True])
@pytest.mark.parametrize("stage", ["discovery", "record", "arbitration"])
def test_recoverable_reply_allows_the_planner_to_continue(monkeypatch, checkpoint, stage):
    call = Call(stage, None, 20395, 4096, 0.1, "length", False,
                "the reply was cut off (finish_reason length)" if stage == "discovery" else
                "the reply ran into a whitespace loop (finish_reason length)")
    output = {"parsed": None, "calls": [asdict(call)]}
    events = []
    class Lease:
        state = {"selection": {"resolved": {"options": {"strategy": "article" if stage == "record" else "catalog"}}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            events.append(routine)
            if routine == "read_call":
                return {"checkpoint": {"output": output, "recoverable": True} if checkpoint else None, "intent": "RUN",
                        "input": {"digest": "fixed", "request": {"composer": 1, "provider": {},
                                  "budget": {"context": 32768, "counted": 20395},
                                  "body": {"stage": stage, "record": None, "httpRequest": {}}}}}
            if routine == "begin_call": return True
            if routine == "commit_output": return {"output": output, "recoverable": True}
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    monkeypatch.setattr(worker.calls, "complete", lambda *_, **__: (None, [call]))
    result = inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
    assert result == {"ok": True, "capture": "capture"}
    assert events == (["read_call"] if checkpoint else ["read_call", "begin_call", "commit_output"])


def jsonb(value):
    """`value` as PostgreSQL jsonb returns it: object keys sorted shortest first, then bytewise; arrays kept."""
    if isinstance(value, dict):
        return {key: jsonb(value[key]) for key in sorted(value, key=lambda key: (len(key.encode()), key.encode()))}
    return [jsonb(item) for item in value] if isinstance(value, list) else value


def test_a_replayed_capture_sends_its_schema_in_field_order_not_jsonb_order(monkeypatch):
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.schema import Node, json_schema
    schema = json_schema([Node.model_validate(node) for node in [
        {"id": "r", "name": "reference_number", "type": "integer"},
        {"id": "a", "name": "authors", "type": "array", "itemType": "string"},
        {"id": "m", "name": "methods", "type": "array", "children": [
            {"id": "n", "name": "method", "type": "string"}, {"id": "t", "name": "td", "type": "number"}]},
        {"id": "y", "name": "year", "type": "integer"}]])
    composed = OpenAIChat(url="http://model", model="m").request_body(system="s", user="u", schema=schema,
                                                                      max_tokens=4096)
    body = {"stage": "record", "record": 0, "system": "s", "user": "u", "schema": schema, "max_tokens": 4096,
            "max_whitespace": None, "httpRequest": composed}
    assert list(jsonb(composed)["response_format"]["json_schema"]["schema"]["properties"])[0] == "year"
    sent = []
    class Lease:
        state = {"selection": {"resolved": {"options": {"strategy": "article"}}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": {"digest": "fixed", "request": jsonb(
                    {"composer": 1, "provider": {}, "budget": {"context": 32768, "counted": 120}, "body": body})}}
            if routine == "begin_call": return True
            if routine == "commit_output": return {"output": args[2]}
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    def complete(client, **logical):
        sent.append((client.payload, logical["schema"]))
        return None, [Call("record", 0, 120, 4, 0.1, "stop", True, None)]
    monkeypatch.setattr(worker.calls, "complete", complete)
    inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
    payload, logical = sent[0]
    replayed = payload["response_format"]["json_schema"]["schema"]
    assert payload == composed  # same content; dict equality ignores the key order checked below
    assert list(replayed["properties"]) == ["reference_number", "authors", "methods", "year"]
    assert list(replayed["properties"]["methods"]["items"]["properties"]) == ["method", "td"]
    assert list(logical["properties"]) == list(schema["properties"])


class Streamed:
    """A provider's server-sent reply: one data line per piece, then the finish, the usage and [DONE]."""
    status_code = 200
    text = ""
    headers = {"content-type": "text/event-stream; charset=utf-8"}

    def __init__(self, reply, *, size=7, prompt=120):
        pieces = [reply[at:at + size] for at in range(0, len(reply), size)]
        self.lines = [f"data: {json.dumps({'choices': [{'delta': {'content': piece}, 'finish_reason': None}]})}".encode()
                      for piece in pieces]
        self.lines += [b"", f"data: {json.dumps({'choices': [{'delta': {}, 'finish_reason': 'stop'}]})}".encode(),
                       f"data: {json.dumps({'choices': [], 'usage': {'prompt_tokens': prompt, 'completion_tokens': 40}})}".encode(),
                       b"data: [DONE]"]

    def __enter__(self): return self
    def __exit__(self, *_): pass
    def raise_for_status(self): pass
    def iter_lines(self): return iter(self.lines)


REPLY = '{"places":[["L1","record","1"],["L2","record","2","Valley\\tfinds"]],"begins_inside_record":false,"ends_inside_record":false}'


def test_streamed_places_are_only_the_closed_ones():
    from kei_exp.kie.extract.discovery import StreamedPlaces
    places, completed = StreamedPlaces(), []
    for at in range(0, len(REPLY), 5):
        if places.feed(REPLY[at:at + 5]):
            completed.append(len(places.places))
    assert places.places == json.loads(REPLY)["places"]
    assert completed == [1, 2]


@pytest.mark.parametrize("stage", ["discovery", "record"])
def test_streamed_progress_saves_the_same_output_in_one_request(monkeypatch, stage):
    from kei_exp.kie.extract import captured_provider
    posted, shown, committed = [], [], {}
    def post(url, json, timeout, stream=False, *, allow_redirects):
        assert not allow_redirects
        posted.append((url, json, stream))
        return Streamed(REPLY)
    monkeypatch.setattr(captured_provider.requests, "post", post)
    monkeypatch.setattr(worker, "show", lambda key, value: shown.append((key, deepcopy(value))))
    saved_request = {"model": "fixture/model", "messages": [{"role": "user", "content": "[L1] 1. Hill"}]}
    class Lease:
        state = {"selection": {"resolved": {"fieldPreviewVersion": 1, "options": {"strategy": "article"}}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, routine, *args):
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": {"digest": "fixed", "request": {"composer": 1,
                    "provider": {"url": "http://model/v1/chat/completions", "timeout": 5, "model": "fixture/model",
                                 "adapter": "instruct", "adapterVersion": 1, "maxTokens": 4096},
                    "budget": {"context": 32768, "counted": 120, "reserve": 4096},
                    "body": {"stage": stage, "record": None, "system": "s", "user": "u", "schema": {},
                             "max_tokens": 4096, "max_whitespace": None, "httpRequest": deepcopy(saved_request)}}}}
            if routine == "begin_call": return True
            if routine == "commit_output":
                committed["output"] = args[2]
                return {"output": args[2]}
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    result = inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
    assert result == {"ok": True, "capture": "capture"}
    # Only the transport asks for the stream: the saved request is otherwise sent as it was captured.
    assert posted == [("http://model/v1/chat/completions", {**saved_request, "stream": True,
                       "stream_options": {"include_usage": True}}, True)]
    assert committed["output"]["parsed"] == json.loads(REPLY)
    assert committed["output"]["calls"][0] | {"seconds": 0} == asdict(Call(stage, None, 120, 40, 0, "stop", True,
                                                                         None, 120, 32768, 4096))
    if stage == "discovery":
        assert shown[-1] == ("places", json.loads(REPLY)["places"])
    else:
        assert shown[-1] == ("fields", {"values": json.loads(REPLY), "open": [], "record": None})


def test_a_server_that_ignores_the_stream_is_read_as_the_unstreamed_reply(monkeypatch):
    from kei_exp.kie.extract import captured_provider
    class Whole(Streamed):
        headers = {"content-type": "application/json"}
        def json(self):
            return {"choices": [{"message": {"content": REPLY}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 120, "completion_tokens": 40}}
    monkeypatch.setattr(captured_provider.requests, "post", lambda *_, **__: Whole(REPLY))
    pieces = []
    reply = captured_provider.CapturedChat({"url": "http://model", "timeout": 5, "model": "m"}, {}, on_text=pieces.append).complete()
    assert (reply.text, reply.finish, reply.input_tokens, pieces) == (REPLY, "stop", 120, [REPLY])


class Calls:
    """Durable calls run by a fake scheduler: the earliest started call ends first; `fails` end unsaved."""

    def __init__(self, roles, *, fails=(), boundary=lambda calls: False, priorities=None):
        self.roles, self.fails, self.boundary, self.priorities = roles, set(fails), boundary, priorities
        self.left, self.running, self.ended, self.peak, self.events = list(roles), [], {}, {}, []
        self.started, self.sent = None, {}

    def plan(self, extraction, attempt):
        self.events.append(("plan", len(self.running)))
        if self.boundary(self):
            return {"boundary": True}
        if not self.left:
            return {"result": {"records": [], "completeness": {"processing": True}}, "scopes": {}}
        work = {"pending": list(self.left), "roles": {capture: self.roles[capture] for capture in self.left}}
        return {**work, "priorities": self.priorities or dict.fromkeys(self.roles, 0)}

    def start(self, workflow, extraction, attempt, capture, priority):
        assert self.started == f"kei-call:{attempt}:{capture}"
        self.sent[capture] = priority
        self.running.append(capture)
        role = self.roles[capture]
        self.peak[role] = max(self.peak.get(role, 0), sum(self.roles[each] == role for each in self.running))
        return SimpleNamespace(workflow_id=self.started)

    def wait_first(self, handles, polling_interval_sec):
        capture = self.running.pop(0)
        self.ended[f"kei-call:a:{capture}"] = capture not in self.fails
        if capture not in self.fails:
            self.left.remove(capture)
        return next(handle for handle in handles if handle.workflow_id == f"kei-call:a:{capture}")


def run_loop(monkeypatch, calls, chunks=2):
    from contextlib import contextmanager

    @contextmanager
    def named(workflow_id):
        calls.started = workflow_id
        yield
    monkeypatch.setattr(worker.config, "CATALOG_CHUNKS", chunks)
    monkeypatch.setattr(worker.DBOS, "start_workflow", calls.start)
    monkeypatch.setattr(worker.DBOS, "wait_first", calls.wait_first)
    monkeypatch.setattr(worker, "SetWorkflowID", named)
    monkeypatch.setattr(worker, "settled", lambda ids: {each: calls.ended[each] for each in ids if each in calls.ended})
    monkeypatch.setattr(worker, "plan_next", calls.plan)
    monkeypatch.setattr(worker, "publish_result", lambda *_: calls.events.append(("publish", len(calls.running))))
    monkeypatch.setattr(worker, "acknowledge", lambda e, a, complete, failure:
                        calls.events.append(("ack", len(calls.running), complete, failure)) or "ACK")
    return inspect.unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": "x", "attempt_id": "a"})


def test_a_call_is_started_as_soon_as_another_of_its_role_ends_and_never_more_than_chunks_at_once(monkeypatch):
    roles = {**{f"d{n}": "reasoning" for n in range(5)}, **{f"e{n}": "fields" for n in range(4)}}
    calls = Calls(roles)
    assert run_loop(monkeypatch, calls) == {"status": "ACK"}
    assert calls.peak == {"reasoning": 2, "fields": 2}
    plans = [event for event in calls.events if event[0] == "plan"]
    assert len(plans) == len(roles) + 1 and all(running == 3 for _, running in plans[1:-3])  # one ended per round
    assert calls.events[-2:] == [("publish", 0), ("ack", 0, True, None)]


def test_chat_calls_keep_their_priority_and_native_calls_start_without_one(monkeypatch):
    roles = {"d0": "reasoning", "e0": "fields", "e1": "fields", "native": "fields"}
    calls = Calls(roles, priorities={"d0": 0, "e0": 3, "e1": 1})
    assert run_loop(monkeypatch, calls) == {"status": "ACK"}
    assert calls.sent == {"d0": 0, "e0": 3, "e1": 1, "native": 0}


@pytest.mark.parametrize("ending,failure", [("boundary", None), ("failure", {"code": "capture_failed"})])
def test_a_pause_or_a_failed_call_is_acknowledged_once_every_started_call_has_ended(monkeypatch, ending, failure):
    roles = {f"d{n}": "reasoning" for n in range(4)}
    calls = Calls(roles, fails={"d0"} if ending == "failure" else (),
                  boundary=lambda calls: ending == "boundary" and len(calls.ended) == 1)
    run_loop(monkeypatch, calls)
    assert calls.events[-2:] == [("plan", 0), ("ack", 0, False, failure)]  # drained, compiled, then acknowledged
    assert len(calls.ended) == 2  # the call running beside the first was awaited; nothing new started


def test_a_capture_planned_again_after_its_call_ended_stops_the_attempt(monkeypatch):
    calls = Calls({"d0": "reasoning"})
    calls.wait_first = lambda handles, polling_interval_sec: (calls.running.pop(0), calls.ended.update(
        {"kei-call:a:d0": True}), handles[0])[-1]  # it ended without saving an output
    assert run_loop(monkeypatch, calls) == {"status": "ACK"}
    assert calls.events[-1] == ("ack", 0, False, {"code": "capture_replanned"})


@pytest.mark.parametrize("strategy,stage,requires_object", [
    ("article", "document", True), ("article", "record", True),
    ("article", "grounding", False), ("article", "arbitration", False),
    ("catalog", "discovery", False), ("catalog", "entry", False), ("catalog", "document", False),
    ("catalog", "verification", False), ("catalog", "arbitration", False),
])
def test_captured_non_object_reply_policy(monkeypatch, strategy, stage, requires_object):
    from contextlib import nullcontext
    from tests.helpers.chat import FakeChat

    body = {"stage": stage, "record": 0, "system": "", "user": "", "schema": {"type": "object"},
            "max_tokens": 256, "httpRequest": {}}
    saved = {"digest": "fixed", "request": {"composer": 1, "provider": {}, "body": deepcopy(body),
                                            "budget": {"context": 4096, "counted": 10}}}
    outputs = []

    def coordinate(routine, *args):
        if routine == "read_call":
            return {"checkpoint": None, "intent": "RUN", "input": saved}
        if routine == "begin_call":
            return True
        assert routine == "commit_output"
        outputs.append(args[2])
        return {}

    lease = SimpleNamespace(state={"selection": {"resolved": {"options": {"strategy": strategy}}, "schemaTree": {"schemaNodes": []}}}, call=coordinate)
    chat = FakeChat(lambda *_: [])
    chat.token_scores = None
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: chat)
    monkeypatch.setattr(worker, "CapturedChat", lambda *_, **__: chat)
    result = inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
    output, = outputs
    assert saved["request"]["body"] == body
    assert result["ok"] == output["calls"][-1]["ok"] == (not requires_object)
    assert output["parsed"] == (None if requires_object else [])
