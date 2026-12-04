"""Exercise the Python planning loop against real, killed and reconstructed Pi workers."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import signal
import threading
from types import SimpleNamespace

import psycopg
import pytest

from kei_exp.kie.extract import pi_bridge


def split_history(model="local", session_id="compact"):
    """Build the same Pi tool boundary for the fast check and the PostgreSQL interruption."""
    start = {"type": "start", "instructions": "Extract from the article.", "prompt": "Prior turn.",
             "model": {"id": model, "contextWindow": 16384, "maxTokens": 256}, "sessionId": session_id,
             "tools": [{"name": "read", "description": "Read", "parameters": {"type": "object", "properties": {}}}]}
    with pi_bridge.worker() as process:
        pi_bridge.send(process, start)
        first = json.loads(process.stdout.readline())
        assert first["type"] == "checkpoint"
    entries = first["entries"]

    def append(message):
        entries.append({"type": "message", "id": f"entry-{len(entries)}", "parentId": entries[-1]["id"],
                        "timestamp": "2026-01-01T00:00:00.000Z", "message": {**message, "timestamp": 10}})

    usage = {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 2,
             "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}}
    assistant = {"role": "assistant", "provider": "free", "api": "free-capture", "model": model, "usage": usage}
    append({**assistant, "content": [{"type": "text", "text": "Prior answer."}], "stopReason": "stop"})
    append({"role": "user", "content": "Read the canonical article."})
    for i in range(2):
        append({**assistant, "stopReason": "toolUse",
                "content": [{"type": "toolCall", "id": str(i), "name": "read", "arguments": {}}]})
        append({"role": "toolResult", "toolCallId": str(i), "toolName": "read", "isError": False,
                "content": [{"type": "text", "text": ("section " + str(i)) * 640}]})

    return start, entries


@pytest.mark.slow
def test_split_compaction_keeps_its_first_capture_ordinal(monkeypatch):
    start, entries = split_history()
    state = {"entries": entries, "turn": 3}
    requests, outputs, visits = {}, {}, []
    response = {"created": 10, "model": "local", "usage": {"prompt_tokens": 10, "completion_tokens": 1,
                "total_tokens": 11}, "choices": [{"finish_reason": "stop",
                "message": {"role": "assistant", "content": "Summary of prior readings."}}]}

    def prepare(_lease, turn, request, *, purpose):
        visits.append((turn, purpose))
        assert requests.setdefault(turn, request) == request
        return {"capture": str(turn), "response": outputs.get(turn)}

    def checkpoint(current, turn):
        assert current[:len(state["entries"])] == state["entries"]
        if current == state["entries"]:
            assert turn == state["turn"]
            return
        assert current[-1]["type"] == "compaction"
        state.update(entries=current, turn=turn)

    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    for turn in (3, 4, 5, 5):
        result = pi_bridge.drive_session(None, None, SimpleNamespace(checkpoint=checkpoint), dict(start), state)
        assert result["pending"] == [str(turn)]
        if turn < 5:
            assert state["turn"] == 3  # No half-compacted session was checkpointed.
            outputs[turn] = response
    assert visits == [(3, "compaction"), (3, "compaction"), (4, "compaction"),
                      (3, "compaction"), (4, "compaction"), (5, "turn"), (5, "turn")]
    assert "tools" not in requests[3] and "tools" not in requests[4]
    assert requests[3] != requests[4]
    assert state["turn"] == 5
    assert requests[5]["tools"][0]["function"]["name"] == "read"


@pytest.mark.slow
def test_tokenized_profile_keeps_byte_heavy_history_on_restore_and_after_a_tool(monkeypatch):
    from unittest.mock import Mock

    start, entries = split_history()
    assert pi_bridge.needs_compaction(entries, start["model"]["contextWindow"])
    read = {"id": "next-read", "type": "function", "function": {"name": "read", "arguments": "{}"}}
    continued = {"created": 10, "model": "local", "usage": {"prompt_tokens": 1024, "completion_tokens": 8,
                 "total_tokens": 1032}, "choices": [{"finish_reason": "tool_calls",
                 "message": {"role": "assistant", "tool_calls": [read]}}]}
    admitted = []

    def prepare(_lease, turn, request, *, purpose):
        admitted.append((turn, purpose))
        assert purpose == "turn" and "tools" in request
        return {"capture": str(turn), "response": continued if turn == 3 else None}

    saved = []
    worker = Mock(wraps=pi_bridge.worker)
    monkeypatch.setattr(pi_bridge, "worker", worker)
    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    journal = SimpleNamespace(checkpoint=lambda current, turn: saved.append((current, turn)),
                              apply_tool=lambda *_: {"ok": True, "value": {"parts": []}})
    result = pi_bridge.drive_session(None, None, journal, start, {"entries": entries, "turn": 3},
                                     byte_budgeted=False)
    assert result["pending"] == ["4"] and admitted == [(3, "turn"), (4, "turn")]
    latest, turn = saved[-1]
    assert turn == 4 and len(latest) > len(entries) and latest[-1]["message"]["role"] == "toolResult"
    assert worker.call_count == 1


@contextmanager
def summary_server(model):
    """The real HTTP transport receives a distinct, identifiable response for each summary."""
    wires = []
    summaries = ["Persisted history summary.", "Persisted unfinished-turn summary."]

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, body):
            raw = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path == "/api/version":
                self.reply({"version": "0.12.0"})
            elif self.path in ("/api/tags", "/api/ps"):
                self.reply({"models": [{"name": model, "digest": "a" * 64, "context_length": 16384}]})
            else:
                self.send_error(404)

        def do_POST(self):
            if self.path != "/v1/chat/completions" or len(wires) >= len(summaries):
                self.send_error(400)
                return
            text = summaries[len(wires)]
            wires.append(self.rfile.read(int(self.headers["Content-Length"])))
            self.reply({"created": 10, "model": model, "choices": [{"finish_reason": "stop",
                        "message": {"role": "assistant", "content": text}}],
                        "usage": {"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}})

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions", wires, summaries
        finally:
            server.shutdown()
            thread.join(timeout=5)


@pytest.mark.slow
@pytest.mark.postgres
def test_split_compaction_replays_committed_summary_after_process_death(database, coordination_database, monkeypatch):
    from kei_exp.kie.extract.durable import canonical
    from kei_exp.kie.extract.pi_capture import POLICY, invoke_turn, prepare_turn
    from kei_exp.kie.extract.pi_resources import resource_pins
    from kei_exp.kie.extract.pi_session import PiSession
    from kei_exp.workflows.coordination import CoordinationPool, Lease
    from kei_exp.workflows.durable_extract import save_capture_output
    from tests.test_durable_entry_reuse_postgres import seed

    model = "qwen2.5:test"
    with summary_server(model) as (url, wires, summaries), psycopg.connect(database, autocommit=True) as db:
        pin = {"version": 1, "sdk": "1.7.0", "tokenizer": POLICY, "contextTokens": 16384,
               "maxAttempts": 2, "maxTokens": 32768, "resources": resource_pins(url, model)}
        ids = seed(database, "compact", strategy="ARTICLE", method={"pi": pin}, options={"strategy": "article"})
        provider = {"key": "instruct", "adapter": "instruct", "adapterVersion": 1, "model": model,
                    "maxTokens": 256, "timeout": 5, "url": url}
        start, entries = split_history(model, ids["selection"])
        pool = CoordinationPool(coordination_database)
        try:
            with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
                lease.call("resolve_selection", {"models": {"fields": provider, "reasoning": provider}, "planner": 1,
                           "options": {"strategy": "article"}, "protocols": {"calls": 1, "source": "document"}})
                PiSession(lease).checkpoint(entries, 0)

                def plan():
                    journal = PiSession(lease)
                    work = pi_bridge.drive_session(lease, None, journal, dict(start), journal.load())
                    capture, = work["pending"]
                    return capture

                def invoke(capture):
                    saved = lease.call("read_call", capture)
                    assert invoke_turn(lease, capture, saved, save_capture_output)["ok"]
                    return saved["input"]["request"]["wire"].encode()

                first = plan()
                assert invoke(first) == wires[0]
                # Let Pi consume the committed history summary. Kill that very
                # process when it requests the second summary, before reservation.
                live = []
                real_worker = pi_bridge.worker

                @contextmanager
                def observed_worker():
                    with real_worker() as process:
                        live.append(process)
                        yield process

                interrupted = []

                def power_cut(active_lease, turn, request, *, purpose):
                    if turn == 1 and purpose == "compaction":
                        assert len(live) == 1
                        live[0].kill()
                        assert live[0].wait(timeout=10) == -signal.SIGKILL
                        interrupted.append(request)
                        raise InterruptedError("Pi stopped between summaries")
                    return prepare_turn(active_lease, turn, request, purpose=purpose)

                with monkeypatch.context() as patch:
                    patch.setattr(pi_bridge, "worker", observed_worker)
                    patch.setattr(pi_bridge, "prepare_turn", power_cut)
                    with pytest.raises(InterruptedError, match="between summaries"):
                        plan()
                assert len(wires) == 1 and PiSession(lease).load()["turn"] == 0
                second = plan()
                assert invoke(second) == wires[1] == canonical(interrupted[0]).encode()
                projected = plan()
                checkpoint = PiSession(lease).load()
                assert checkpoint["turn"] == 2 and checkpoint["entries"][-1]["type"] == "compaction"
                assert all(summary in checkpoint["entries"][-1]["summary"] for summary in summaries)
                assert plan() == projected  # reconstruct a new worker from the compacted transcript
                frozen = lease.call("read_call", projected)["input"]["request"]
                after = json.loads(frozen["wire"])
                assert frozen["purpose"] == "turn" and after["tools"][0]["function"]["name"] == "read"
                assert all(summary in json.dumps(after["messages"]) for summary in summaries)
                assert len(wires) == 2 and wires[0] != wires[1]
                charges = db.execute("""SELECT manifest#>>'{coverage,capture}' FROM extraction_runtime.plan
                    WHERE "extractionId"=%s AND stage LIKE 'pi-admission:%%' ORDER BY stage""", (lease.extraction,)).fetchall()
                assert charges == [(first,), (second,)]
                assert db.execute("""SELECT sum((o.output#>>'{response,usage,total_tokens}')::integer)
                    FROM extraction_runtime.capture c JOIN extraction_runtime.checkpoint o ON o.id=c.id
                    WHERE c."extractionId"=%s""", (lease.extraction,)).fetchone() == (22,)
        finally:
            pool.close()
