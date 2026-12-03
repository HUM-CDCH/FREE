"""Exercise the Python planning loop against real, killed and reconstructed Pi workers."""
import json
from types import SimpleNamespace

import pytest

from kei_exp.kie.extract import pi_bridge


@pytest.mark.slow
def test_split_compaction_keeps_its_first_capture_ordinal(monkeypatch):
    start = {"type": "start", "instructions": "Extract from the article.", "prompt": "Prior turn.",
             "model": {"id": "local", "contextWindow": 16384, "maxTokens": 256}, "sessionId": "compact",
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
    assistant = {"role": "assistant", "provider": "free", "api": "free-capture", "model": "local", "usage": usage}
    append({**assistant, "content": [{"type": "text", "text": "Prior answer."}], "stopReason": "stop"})
    append({"role": "user", "content": "Read the canonical article."})
    for i in range(2):
        append({**assistant, "stopReason": "toolUse",
                "content": [{"type": "toolCall", "id": str(i), "name": "read", "arguments": {}}]})
        append({"role": "toolResult", "toolCallId": str(i), "toolName": "read", "isError": False,
                "content": [{"type": "text", "text": ("section " + str(i)) * 640}]})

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
