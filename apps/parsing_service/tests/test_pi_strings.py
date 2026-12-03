"""Lossless Unicode across Pi's JSON lines, canonical reads and the capture journal."""
from io import StringIO
import json
from types import SimpleNamespace

import pytest

from kei_exp.kie.extract import pi_bridge, pi_capture
from kei_exp.kie.extract.pi_session import PiSession
from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.workflows.durable_extract import save_capture_output
from tests.test_extract_stages import evidence, passages
from tests.test_pi_session_postgres import BODY, MODEL, admitted  # noqa: F401
from tests.test_pi_tools import schema


def test_bridge_sends_unicode_separators_in_one_frame():
    text = "A\u2028😀\u2029e\u0301"
    output = StringIO()
    pi_bridge.send(SimpleNamespace(stdin=output), {"text": text, "literal": r"\u2028"})
    frame, = output.getvalue().splitlines()
    assert json.loads(frame) == {"text": text, "literal": r"\u2028"}


@pytest.mark.parametrize("bad", ["\0", "\ud800"])
def test_source_and_session_reject_unrepresentable_text_before_recording(bad):
    source = evidence(passages(["A" + bad + "B"]))
    tools = ArticlePiTools(source, schema())
    with pytest.raises(ValueError, match="NUL or a lone surrogate"):
        tools.execute("read", {"segment": source.passages[0].id})
    assert tools.read_ends == {} and tools.execute("status", {})["nextUnread"] is not None
    session = PiSession(SimpleNamespace(call=lambda *args: pytest.fail("unexpected journal write")))
    session._state = {"entries": [], "turn": 0, "digest": None}
    with pytest.raises(ValueError, match="NUL or a lone surrogate"):
        session.checkpoint([{"message": {"content": bad}}], 0)


@pytest.mark.postgres
@pytest.mark.parametrize("bad,argument", [("\0", False), ("\ud800", True)])
def test_unrepresentable_response_becomes_durable_attempt_failure(admitted, monkeypatch, bad, argument):
    db, _, lease, _ = admitted
    capture = pi_capture.prepare_turn(lease, 0, BODY)["capture"]
    saved = lease.call("read_call", capture)
    message = {"role": "assistant", "content": "A" + bad + "B"}
    if argument:
        message = {"role": "assistant", "tool_calls": [{"id": "call", "type": "function", "function": {
            "name": "read", "arguments": json.dumps({"segment": bad})}}]}
    response = {"created": 1, "model": MODEL, "choices": [{"message": message,
                "finish_reason": "tool_calls" if argument else "stop"}],
                "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}}
    reply = SimpleNamespace(status_code=200, json=lambda: response)
    monkeypatch.setattr("requests.Session.post", lambda *args, **kwargs: reply)
    monkeypatch.setattr(pi_capture, "verify_model", lambda *args: None)
    monkeypatch.setattr(pi_capture, "verify_served_context", lambda *args: None)
    assert not pi_capture.invoke_turn(lease, capture, saved, save_capture_output)["ok"]
    assert db.execute('SELECT count(*) FROM extraction_runtime.checkpoint WHERE id=%s', (capture,)).fetchone() == (0,)
    failed = db.execute('SELECT output FROM extraction_runtime."callFailure" WHERE "captureId"=%s', (capture,)).fetchone()[0]
    assert failed["calls"][0]["ok"] is False
    if not argument:
        assert failed["response"] is None
