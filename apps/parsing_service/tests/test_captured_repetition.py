"""The durable transport stops source-anchored runs of identical array objects, and whitespace loops of a first
schema-constrained instruction-model reply."""
import json
from unittest.mock import patch

import pytest

from kei_exp.kie.extract import calls
from kei_exp.kie.extract.captured_provider import (CapturedChat, WhitespaceLoop, _ItemRepetitionGuard,
                                                   _WhitespaceRunGuard)
from kei_exp.kie.extract.llm import ModelOutputError


class Stream:
    headers = {"content-type": "text/event-stream"}
    status_code = 200

    def __init__(self, pieces, finish=True):
        self.pieces, self.finish = pieces, finish
        self.read = 0
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.closed = True

    def raise_for_status(self):
        pass

    def iter_lines(self):
        for piece in self.pieces:
            self.read += 1
            yield ("data: " + json.dumps({"choices": [{"delta": {"content": piece}}]})).encode()
        if self.finish:
            yield b'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":34}}'


def chat(stage="entry", adapter="nuextract", on_text=None, payload=None):
    return CapturedChat({"url": "http://model", "model": "test", "timeout": 1, "adapter": adapter}, payload or {},
                        on_text=on_text, stage=stage)


SCHEMA_REPLY = {"response_format": {"type": "json_schema",
                                    "json_schema": {"name": "reply", "schema": {}, "strict": True}}}
# The 2026-12-02 production loop: the model never left an object it could not fill.
LOOP = ['{\n  "grave_number": {"value": 8, "quote": "Grav 8"},\n  "description": {\n    '] + ["\r    "] * 10_000


def item(anchor="anchor", **values):
    return json.dumps({"_item_text": anchor, "value": "x" * 65, **values}, ensure_ascii=False)


def test_runaway_fails_call_and_closes_before_exhausting_stream():
    response = Stream(["["] + [item() + ","] * 100 + ["{}]"])
    with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response):
        parsed, attempts = calls.complete(chat(), stage="entry", record=0, system="", user="anchor", schema={})
    call = attempts[0]
    assert parsed is None and not call.ok and call.finish is None
    assert call.input_tokens is None and call.output_tokens is None and call.seconds > 0
    assert "nuextract-item-text-v1" in call.error
    assert response.closed and response.read < len(response.pieces)


@pytest.mark.parametrize("count", [40, 600])
def test_supported_unicode_duplicates_and_arbitrary_boundaries(count):
    value = item("café   au lait", nested=[{"x": "escaped \\\" , }"}])
    text = "[" + ",".join([value] * count) + "]"
    guard = _ItemRepetitionGuard(("cafe\u0301\u00a0au\nlait ") * count, 0)
    for char in text:
        guard.feed(char)


def test_intervening_values_and_type_changes_reset_runs():
    first = item(flag=True)
    second = item(flag=1)
    text = "[" + ",".join([first] * 25 + [second] * 25 + ["null"] + [first] * 25 +
                          ["[]"] + [first] * 25 + [item("missing")] + [first] * 25) + "]"
    _ItemRepetitionGuard("anchor", 0).feed(text)


def test_overlapping_occurrences_and_nested_arrays():
    value = item("aa")
    guard = _ItemRepetitionGuard("a" * 20, 0)
    guard.feed("[[" + ",".join([value] * 40) + "]]")
    with pytest.raises(ModelOutputError, match="33 adjacent items"):
        _ItemRepetitionGuard("aaa", 0).feed(
            "[[" + ",".join([value] * 47) + "]]")


def test_long_distinct_and_unlocated_items_are_accepted():
    values = [item(index=i) for i in range(100)] + [item("absent")] * 50
    _ItemRepetitionGuard("anchor", 0).feed("[" + ",".join(values) + "]")


def test_normal_stream_callback_usage_and_missing_finish():
    pieces = []
    response = Stream(['{"ok":', 'true}'])
    with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response):
        reply = chat(stage="discovery", adapter="instruct", on_text=pieces.append).complete()
    assert pieces == ['{"ok":', 'true}'] and reply.finish == "stop"
    assert (reply.input_tokens, reply.output_tokens) == (12, 34)
    response = Stream(['{"ok":true}'], finish=False)
    with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response):
        with pytest.raises(ModelOutputError, match="without a finish"):
            chat().complete(user="anchor")
    assert response.closed


def test_buffered_reply_is_guarded():
    class Buffered(Stream):
        headers = {"content-type": "application/json"}
        def json(self):
            return {"choices": [{"message": {"content": "[" + ",".join([item()] * 40) + "]"},
                                 "finish_reason": "length"}]}
    response = Buffered([])
    with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response):
        with pytest.raises(ModelOutputError, match="nuextract-item-text-v1"):
            chat().complete(user="anchor")
    assert response.closed


def test_durable_retry_uses_finalized_input_and_successful_checkpoint_is_reused(monkeypatch):
    import inspect
    from copy import deepcopy
    from types import SimpleNamespace
    from kei_exp.workflows import durable_extract as worker

    request = {"composer": 1, "provider": {"adapter": "nuextract", "model": "test", "url": "http://model",
                                                  "timeout": 1},
               "budget": {"context": 4096, "counted": 12, "reserve": 256},
               "body": {"stage": "entry", "record": 0, "system": "s", "user": "anchor", "schema": {},
                        "max_tokens": 256, "httpRequest": {"messages": [{"content": "legacy"}]}}}
    saved = {"checkpoint": None, "intent": "RUN", "input": {"digest": "fixed", "request": deepcopy(request)}}
    committed, posted = [], []
    class Lease:
        state = {"selection": {"resolved": {"options": {"strategy": "catalog"}}, "schemaTree": {"schemaNodes": []}}}
        def __init__(self, *_): pass
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def call(self, name, *args):
            if name == "read_call": return deepcopy(saved)
            if name == "begin_call": return True
            if name == "commit_output":
                committed.append(args[2])
                return {"recoverable": False}
            raise AssertionError(name)
    def post(*args, **kwargs):
        posted.append(kwargs["json"])
        return Stream(["["] + [item() + ","] * 100)
    monkeypatch.setattr(worker, "Lease", Lease)
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "chat_for", lambda _: SimpleNamespace())
    monkeypatch.setattr(worker, "drop_stale_counts", lambda *args, **kwargs: None)
    monkeypatch.setattr("kei_exp.kie.extract.captured_provider.requests.post", post)
    invoke = inspect.unwrap(worker.invoke_capture)
    assert invoke("extraction", "retry", "capture") == {"ok": False, "capture": "capture"}
    call = committed[0]["calls"][0]
    assert call["finish"] is None and "nuextract-item-text-v1" in call["error"]
    assert posted[0]["messages"] == request["body"]["httpRequest"]["messages"]
    assert saved["input"]["request"] == request
    saved["checkpoint"] = {"output": {"parsed": {}, "calls": [{"ok": True}]}}
    assert invoke("extraction", "retry", "capture") == {"ok": True, "capture": "capture"}
    assert len(posted) == 1


def test_only_nuextract_entry_is_guarded():
    class Buffered(Stream):
        headers = {"content-type": "application/json"}
        def json(self):
            return {"choices": [{"message": {"content": "[" + ",".join([item()] * 40) + "]"},
                                 "finish_reason": "stop"}]}
    for adapter, stage in [("instruct", "entry"), ("nuextract", "discovery")]:
        response = Buffered([])
        with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response) as post:
            reply = chat(adapter=adapter, stage=stage).complete(user="anchor")
        assert reply.finish == "stop" and not post.call_args.kwargs.get("stream")


def test_nested_array_runs_do_not_share_adjacency():
    value = item()
    _ItemRepetitionGuard("anchor", 0).feed("[[" + ",".join([value] * 25) + "],[" +
                                          ",".join([value] * 25) + "]]")


@pytest.mark.parametrize("stage", ["record", "entry"])
def test_whitespace_run_closes_the_stream_as_the_loop_the_bounded_retry_recovers(stage):
    response = Stream(LOOP)
    with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response) as post:
        parsed, attempts = calls.complete(chat(stage, "instruct", on_text=lambda _: None, payload=SCHEMA_REPLY),
                                          stage=stage, record=0, system="", user="", schema={})
    call = attempts[0]
    sent = post.call_args.kwargs
    assert sent["stream"] and sent["json"]["response_format"] == SCHEMA_REPLY["response_format"]
    # commit_output grants the bounded retry to exactly this: a failed length call of the stage, loop error first.
    assert parsed is None and calls.looped(call) and (call.finish, call.stage) == ("length", stage)
    assert "256 consecutive whitespace characters" in call.error
    assert call.input_tokens is None and call.output_tokens is None and call.seconds > 0
    assert response.closed and response.read < 60


def test_whitespace_inside_strings_and_runs_below_the_limit_pass_at_any_chunk_boundary():
    text = ('{"a":' + " " * 255 + '"' + " " * 1000 + '\\" \\\\' + " " * 300 + '",' + "\n" * 255 +
            '"b": {' + "\t" * 255 + "}}")
    guard = _WhitespaceRunGuard(0)
    for char in text:
        guard.feed(char)
    guard = _WhitespaceRunGuard(0)
    with pytest.raises(WhitespaceLoop, match=f"^{calls.WHITESPACE_LOOP}"):
        for piece in ["{", " \t\r\n" * 32, " \t\r\n" * 32]:
            guard.feed(piece)


def test_bounded_retries_prompt_only_fallbacks_and_other_stages_are_not_cut():
    bounded = {"structured_outputs": {"grammar": "GRAMMAR 16"}}
    for adapter, stage, payload in [("instruct", "entry", bounded), ("instruct", "entry", {}),
                                    ("instruct", "discovery", SCHEMA_REPLY), (None, "entry", SCHEMA_REPLY)]:
        response = Stream(LOOP[:100])
        with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=response):
            reply = chat(stage, adapter, on_text=lambda _: None, payload=payload).complete()
        assert reply.finish == "stop" and response.read == 100


def test_earlier_selections_keep_their_buffered_transport_and_a_whole_reply_is_never_cut():
    class Buffered(Stream):
        headers = {"content-type": "application/json"}
        def json(self):
            return {"choices": [{"message": {"content": '{"x":' + " " * 256 + "1}"}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 34}}
    for on_text in (None, lambda _: None):  # no field preview pin; a field preview server that ignores the stream
        with patch("kei_exp.kie.extract.captured_provider.requests.post", return_value=Buffered([])) as post:
            reply = chat("entry", "instruct", on_text=on_text, payload=SCHEMA_REPLY).complete()
        assert (reply.finish, reply.input_tokens, reply.output_tokens) == ("stop", 12, 34)
        assert bool(post.call_args.kwargs.get("stream")) is (on_text is not None)


def test_compressed_quantity_can_trip_the_guard_without_changing_values():
    """One source phrase can support many real items: this remains an explicit failure."""
    value = item('a box of 40 beads')
    with pytest.raises(ModelOutputError, match='nuextract-item-text-v1'):
        _ItemRepetitionGuard('a box of 40 beads', 0).feed('[' + ','.join([value] * 40) + ']')
