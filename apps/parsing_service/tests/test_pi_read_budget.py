"""Pi read batches stay inside the wire allowance and retain every canonical text and cell cursor."""
from dataclasses import replace
import json
from types import SimpleNamespace

import pytest

from kei_exp.kie.extract import pi_bridge
from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.pi_tools import ArticlePiTools, MAX_READ_BYTES, read_wire_size
from kei_exp.pagefile import PageTable, TableCell
from tests.test_extract_stages import evidence, passages
from tests.test_pi_tools import schema


@pytest.mark.slow
def test_two_multibyte_reads_in_the_first_tool_batch_fit_the_next_model_turn(monkeypatch):
    text = "漢😀e\u0301\u2028\u2029" * 1200
    source = evidence(passages([text, text]))
    domain = ArticlePiTools(source, schema())
    start = {"type": "start", "instructions": pi_bridge.INSTRUCTIONS, "prompt": "Read both passages.",
             "model": {"id": "fixture", "contextWindow": 32768, "maxTokens": 8192},
             "tools": domain.definitions, "sessionId": "read-budgets"}
    receipts = []

    def apply(capture, name, call_id, args, execute):
        receipt = execute()
        assert receipt["ok"]
        receipts.append(receipt["value"])
        return receipt

    def prepare(lease, turn, request, *, purpose):
        assert purpose == "turn"
        if turn == 0:
            calls = [{"type": "function", "id": f"read-{i}", "function": {"name": "read",
                      "arguments": json.dumps({"segment": p.id})}} for i, p in enumerate(source.passages)]
            response = {"created": 1, "model": "fixture", "choices": [{"finish_reason": "tool_calls",
                        "message": {"role": "assistant", "tool_calls": calls}}],
                        "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}}
            return {"capture": "calls", "response": response}
        assert turn == 1 and len(receipts) == 2
        assert sum(read_wire_size(result) for result in receipts) <= MAX_READ_BYTES
        budget = len(canonical(request).encode()) + 512 + 64 * len(request["messages"]) + request["max_tokens"]
        assert budget <= start["model"]["contextWindow"]
        return {"capture": "next", "response": None}

    journal = SimpleNamespace(apply_tool=apply, checkpoint=lambda *args: None)
    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    result = pi_bridge.drive_session(None, domain, journal, start, {"entries": [], "turn": 0})
    assert result["pending"] == ["next"]
    seen = {p.id: set() for p in source.passages}

    def collect(result):
        for part in result["parts"]:
            seen[part["segment"]].update(range(part["start"], part["end"]))
            assert source.by_id(part["segment"]).text[part["start"]:part["end"]] == part["text"]

    for received in receipts:
        collect(received)
    for _ in range(32):
        cursor = domain.execute("status", {})["nextUnread"]
        if cursor is None:
            break
        collect(domain.execute("read", cursor))
    assert seen == {p.id: set(range(len(p.text))) for p in source.passages}
    assert domain.execute("finish", {"absentFields": ["t"]})["finished"]


def test_table_cell_cursor_survives_a_change_in_batch_size_after_replay():
    text = "漢😀" * 60
    cells = [TableCell(cell_id=f"r0_c{i}", row=0, column=i, rowspan=1, colspan=1, role=None, bbox_pt=None,
                       text="漢😀", start=i * 2, end=i * 2 + 2)
             for i in range(60)]
    p, = passages([text])
    source = evidence([replace(p, table=PageTable(rows=1, columns=60, cells=cells, producer="fixture"))])
    original = ArticlePiTools(source, schema())
    first = original.execute("read", {"segment": p.id}, read_bytes=1750)
    assert first["next"]["cellCursor"] > 0 and not original.read_ends
    recovered = ArticlePiTools(source, schema())
    recovered.restore("read", {"segment": p.id}, first)
    ids = [cell["id"] for part in first["parts"] for cell in part["cells"]]
    for _ in range(16):
        cursor = recovered.execute("status", {})["nextUnread"]
        if cursor is None:
            break
        result = recovered.execute("read", cursor, read_bytes=MAX_READ_BYTES)
        ids.extend(cell["id"] for part in result["parts"] for cell in part["cells"])
    assert ids == [cell.cell_id for cell in cells]
    assert recovered.execute("finish", {"absentFields": ["t"]})["finished"]


@pytest.mark.slow
@pytest.mark.parametrize("context_limit", [8192, 16384])
def test_small_context_keeps_room_for_read_after_compaction(monkeypatch, context_limit):
    from kei_exp.kie.extract.pi_capture import POLICY
    from kei_exp.kie.extract.pi_compaction import ollama_input_bound

    source = evidence(passages(["漢😀" * 2200]))
    next_read = {"segment": source.passages[0].id}
    purposes = []

    def apply(capture, name, call_id, args, execute):
        nonlocal next_read
        record = execute()
        assert record["ok"]
        if name == "read":
            next_read = record["value"]["next"]
        return record

    journal = SimpleNamespace(apply_tool=apply, checkpoint=lambda *args: None,
                              load=lambda: {"entries": [], "turn": 0, "tools": []})
    monkeypatch.setattr(pi_bridge, "PiSession", lambda _: journal)
    monkeypatch.setattr(pi_bridge, "local_resources", lambda: {})

    def prepare(lease, turn, request, *, purpose):
        assert turn == len(purposes) and turn < 64
        assert request["max_tokens"] <= context_limit // 4
        # The registry can reduce the output reserve. Even the full retained wire must fit first.
        assert ollama_input_bound(canonical(request), len(request["messages"])) < context_limit
        purposes.append(purpose)
        if purpose == "compaction":
            reason, message = "stop", {"content": "Prior source read."}
        else:
            name = "read" if next_read is not None else "finish"
            args = next_read if next_read is not None else {"absentFields": ["t"]}
            reason, message = "tool_calls", {"tool_calls": [{"type": "function", "id": f"tool-{turn}",
                "function": {"name": name, "arguments": json.dumps(args)}}]}
        response = {"created": 1, "model": "fixture", "choices": [{"finish_reason": reason,
                    "message": {"role": "assistant", **message}}],
                    "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}}
        return {"capture": str(turn), "response": response}

    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    lease = SimpleNamespace(state={"effective": {"models": {"fields": {"model": "fixture", "maxTokens": 8192}}}})
    selection = {"id": "small-context", "schemaTree": schema().model_dump(by_alias=True, exclude_none=True),
                 "method": {"pi": {"resources": {}, "tokenizer": POLICY, "contextTokens": context_limit}}}
    result = pi_bridge.plan_article(lease, source, selection)
    assert result["result"]["completeness"]["processing"] and purposes.count("compaction") >= 1
    assert purposes[-1] == "turn" and next_read is None
