"""Black-box acceptance tests for Pi Article v3 (`pi_runtime.py` <-> `session.ts`) over a mock OpenAI server."""
from __future__ import annotations

from collections.abc import Callable
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import threading
from typing import Any
from uuid import uuid4

import pytest

from kei_exp.kie.extract import pi_runtime
from kei_exp.kie.passages import Evidence, Passage

_EXTRACTION_SCHEMA = {
    "recordDescription": "Archaeological excavation article",
    "recordScope": "document",
    "schemaNodes": [
        {"id": "f_file", "name": "sourceFile", "type": "string", "valueSource": "source-filename"},
        {"id": "f_title", "name": "title", "type": "verbatim-string"},
        {"id": "f_year", "name": "year", "type": "integer"},
        {"id": "f_summary", "name": "summary", "type": "string", "evidencePolicy": "derived"},
        {
            "id": "f_authors",
            "name": "authors",
            "type": "array",
            "children": [{"id": "f_author_name", "name": "name", "type": "string"}],
        },
        {"id": "f_diff", "name": "countDiff", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
        {"id": "f_notes", "name": "notes", "type": "string"},
    ],
}

_FIELD_IDS = {"f_file", "f_title", "f_year", "f_summary", "f_authors", "f_author_name", "f_diff", "f_notes"}
_PAGE_FILE_RE = re.compile(r"pages-\d+-\d+\.txt")


def _build_evidence() -> Evidence:
    filler = "Background site stratigraphy filler line without target numbers.\n" * 375  # ~24.4 KB/page (p2+p3 <= 48 KiB; total > 48 KiB -> p1 isolated + p2-3)
    items = (
        Passage(
            id="p1_s0",
            page=1,
            index=0,
            text="Excavation of Hjortlund",
            label="Title",
            bbox_pt=(10.0, 10.0, 200.0, 30.0),
            extent="block",
        ),
        Passage(
            id="p1_s1",
            page=1,
            index=1,
            text="Published in 1998. Total finds: 25 artifacts. Prior finds: 10 artifacts.\n" + ("Site survey preface.\n" * 30),
            label="Text",
            bbox_pt=(10.0, 40.0, 400.0, 60.0),
            extent="block",
        ),
        Passage(
            id="p2_s0",
            page=2,
            index=0,
            text="Lead researcher: Alice Jensen.\n" + filler,
            label="Text",
            bbox_pt=(10.0, 10.0, 400.0, 200.0),
            extent="block",
        ),
        Passage(
            id="p3_s0",
            page=3,
            index=0,
            text="Co-author: Bob Lind.\n" + filler,
            label="Text",
            bbox_pt=(10.0, 10.0, 400.0, 200.0),
            extent="block",
        ),
    )
    return Evidence(
        run_id="run-v3-acceptance",
        generation="gen-1",
        digest="digest-1",
        source_name="hjortlund-1998.pdf",
        page_count=3,
        passages=items,
    )


class _AcceptanceLease:
    def __init__(self, base_url: str, *, context_tokens: int = 32768, max_tokens: int = 4096):
        self.extraction = str(uuid4())
        self.attempt = str(uuid4())
        self.source = _build_evidence()
        models = {"fields": "instruct", "reasoning": "instruct"}
        self.selection = {
            "id": str(uuid4()),
            "ordinal": 1,
            "schemaRevisionId": str(uuid4()),
            "method": {
                "models": models,
                "pi": {"version": 3, "sdk": "1.7.0", "contextTokens": context_tokens},
            },
            "resolved": {"options": {"strategy": "article", "models": models}},
            "schemaTree": deepcopy(_EXTRACTION_SCHEMA),
        }
        self.state = {
            "selection": self.selection,
            "generation": 1,
            "source": {
                "generation": self.source.generation,
                "contentDigest": self.source.digest,
                "sourceRevisionId": str(uuid4()),
            },
            "effective": {
                "models": {
                    "fields": {
                        "model": "fixture-qwen",
                        "url": f"{base_url}/chat/completions",
                        "maxTokens": max_tokens,
                        "timeout": 10,
                    }
                }
            },
        }
        self.snapshots: dict[str, dict[str, Any]] = {}
        self.published_history: list[dict[str, Any]] = []
        self.latest: dict[str, Any] | None = None
        self.intent = "RUN"
        self.calls: list[str] = []
        self.on_publish: Callable[[dict[str, Any]], None] | None = None

    def call(self, operation: str, *args: Any) -> Any:
        self.calls.append(operation)
        if operation == "read_latest_snapshot":
            return deepcopy(self.latest)
        if operation == "historical_coverage":
            return {"snapshot": None}
        if operation == "read_guidance":
            return []
        if operation == "heartbeat":
            return self.intent
        assert operation == "publish_snapshot", f"unexpected lease operation: {operation}"
        identity, selection, values, coverage = args
        if identity not in self.snapshots:
            previous = {v["id"]: v for v in (self.latest or {}).get("values", [])}
            previous.update((v["id"], v) for v in values)
            snapshot = deepcopy(
                {
                    "id": identity,
                    "selectionId": selection,
                    "values": list(previous.values()),
                    "coverage": coverage,
                }
            )
            self.latest = snapshot
            self.snapshots[identity] = snapshot
            self.published_history.append(deepcopy(snapshot))
            if self.on_publish is not None:
                self.on_publish(deepcopy(snapshot))
        return deepcopy(self.snapshots[identity])


class _MockOpenAIServer:
    """Minimal local HTTP OpenAI chat-completions SSE server for black-box Pi runs."""

    def __init__(self, handler_fn: Callable[[int, dict[str, Any]], dict[str, Any]]):
        self._handler_fn = handler_fn
        self.requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        owner = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                if not self.path.endswith("/chat/completions"):
                    self.send_response(404)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                body = json.loads(raw.decode("utf-8"))
                with owner._lock:
                    idx = len(owner.requests)
                    owner.requests.append(body)
                    spec = owner._handler_fn(idx, body)
                if "error_status" in spec:
                    payload = json.dumps({"error": {"message": spec.get("message", "error"), "type": "api_error"}})
                    encoded = payload.encode("utf-8")
                    self.send_response(spec["error_status"])
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(encoded)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(encoded)
                    self.wfile.flush()
                    return

                model_name = body.get("model", "fixture-qwen")
                tool_calls = spec.get("tool_calls") or []
                text = spec.get("text", "Done")
                usage = {
                    "prompt_tokens": 120,
                    "completion_tokens": 25,
                    "total_tokens": 145,
                    **(spec.get("usage") or {}),
                }
                finish_reason = spec.get("finish_reason") or ("tool_calls" if tool_calls else "stop")
                delta = (
                    {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "index": i,
                                "id": call["id"],
                                "type": "function",
                                "function": {
                                    "name": call["name"],
                                    "arguments": json.dumps(call["arguments"], ensure_ascii=False),
                                },
                            }
                            for i, call in enumerate(tool_calls)
                        ],
                    }
                    if tool_calls
                    else {"role": "assistant", "content": text}
                )
                chunks = [
                    {
                        "id": f"chatcmpl-mock-{idx}",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": model_name,
                        "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
                    },
                    {
                        "id": f"chatcmpl-mock-{idx}",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": model_name,
                        "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                    },
                    {
                        "id": f"chatcmpl-mock-{idx}",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": model_name,
                        "choices": [],
                        "usage": usage,
                    },
                ]
                sse = "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks) + "data: [DONE]\n\n"
                encoded = sse.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(encoded)
                self.wfile.flush()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}/v1"

    def __enter__(self) -> _MockOpenAIServer:
        self._thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def _system_text(body: dict[str, Any]) -> str:
    for msg in body.get("messages", []):
        if msg.get("role") == "system":
            content = msg.get("content", "")
            return content if isinstance(content, str) else json.dumps(content)
    return ""


def _user_text(body: dict[str, Any]) -> str:
    for msg in body.get("messages", []):
        if msg.get("role") == "user":
            content = msg.get("content", "")
            return content if isinstance(content, str) else json.dumps(content)
    return ""


def _tool_names(body: dict[str, Any]) -> set[str]:
    return {t["function"]["name"] for t in body.get("tools", []) if isinstance(t, dict) and "function" in t}


def _tool_messages(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [m for m in body.get("messages", []) if m.get("role") == "tool"]


def _pages_opened(latest_snapshot: dict[str, Any]) -> list[int]:
    diagnostics = latest_snapshot["coverage"]["diagnostics"]
    pi_progress = diagnostics["piProgress"]
    source_cov = diagnostics.get("source_coverage")
    if isinstance(source_cov, dict) and "pagesOpened" in source_cov:
        assert source_cov["pagesOpened"] == pi_progress["pagesOpened"]
        return source_cov["pagesOpened"]
    return pi_progress["pagesOpened"]


def _value_by_name(snapshot: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {v["node"]["name"]: v for v in snapshot.get("values", [])}


def test_variant_a_save_incremental_partial_batch_and_evidence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    has_rg = shutil.which("rg") is not None
    discovered_files: list[str] = []
    mid_run_snapshots_observed: list[dict[str, Any]] = []

    def script(turn: int, body: dict[str, Any]) -> dict[str, Any]:
        if turn == 0:
            sys_text = _system_text(body)
            assert _tool_names(body) == {"read", "grep", "save"}
            for field_id in _FIELD_IDS:
                assert field_id not in sys_text, f"schema UUID {field_id} leaked into system prompt"
            discovered_files[:] = sorted(set(_PAGE_FILE_RE.findall(sys_text)))
            assert len(discovered_files) >= 2, f"expected multi-file 48 KiB packing, got {discovered_files}"
            return {"tool_calls": [{"id": "c_read_1", "name": "read", "arguments": {"path": discovered_files[0]}}]}

        tool_msgs = _tool_messages(body)
        if has_rg:
            if turn == 1:
                assert "Excavation of Hjortlund" in str(tool_msgs[-1]["content"])
                return {"tool_calls": [{"id": "c_grep", "name": "grep", "arguments": {"pattern": "Bob Lind"}}]}
            if turn == 2:
                assert "Bob Lind" in str(tool_msgs[-1]["content"])
                return {"tool_calls": [{"id": "c_read_2", "name": "read", "arguments": {"path": discovered_files[1]}}]}
            save_turn, repair_turn, stop_turn = 3, 4, 5
        else:
            if turn == 1:
                assert "Excavation of Hjortlund" in str(tool_msgs[-1]["content"])
                return {"tool_calls": [{"id": "c_read_2", "name": "read", "arguments": {"path": discovered_files[1]}}]}
            save_turn, repair_turn, stop_turn = 2, 3, 4

        if turn == save_turn:
            # Partial-valid batch: 3 valid items + 1 invalid pointer item (@999 does not exist)
            return {
                "tool_calls": [
                    {
                        "id": "c_save_partial",
                        "name": "save",
                        "arguments": {
                            "items": [
                                {"path": "title", "value": "@1"},
                                {"path": "year", "value": "@2|1998"},
                                {"path": "summary", "value": "Excavation report", "sources": ["@1", "@2"]},
                                {"path": "authors[0].name", "value": "@999"},
                            ]
                        },
                    }
                ]
            }
        if turn == repair_turn:
            # Valid items from the partial batch must already be persisted mid-run before completion
            assert len(mid_run_snapshots_observed) >= 1
            mid_values = _value_by_name(lease.latest)
            assert mid_values["title"]["modelValue"] == "Excavation of Hjortlund"
            assert mid_values["year"]["modelValue"] == 1998
            assert mid_values["summary"]["modelValue"] == "Excavation report"
            assert "authors" not in mid_values or mid_values["authors"]["modelValue"] in (None, [])
            assert "finalizedAttempt" not in lease.latest["coverage"]
            # Tool feedback reports both saved outcomes and the rejected item
            save_reply = str(tool_msgs[-1]["content"])
            assert "999" in save_reply or "error" in save_reply.lower() or "invalid" in save_reply.lower()
            return {
                "tool_calls": [
                    {
                        "id": "c_save_rest",
                        "name": "save",
                        "arguments": {
                            "items": [
                                {"path": "authors[0].name", "value": "@3|Alice Jensen"},
                                {"path": "authors[1].name", "value": "@4|Bob Lind"},
                                {"path": "countDiff", "value": {"left": "@2|25", "right": "@2|10"}},
                            ]
                        },
                    }
                ]
            }
        assert turn == stop_turn
        return {"text": "Extraction complete."}

    with _MockOpenAIServer(script) as server:
        lease = _AcceptanceLease(server.base_url)
        lease.on_publish = lambda snap: mid_run_snapshots_observed.append(snap)
        result = pi_runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)

    assert result is not None
    assert result["completeness"]["processing"] is True
    record = result["records"][0]
    assert record["sourceFile"] == "hjortlund-1998.pdf"
    assert record["title"] == "Excavation of Hjortlund"
    assert record["year"] == 1998
    assert record["summary"] == "Excavation report"
    assert record["authors"] == [{"name": "Alice Jensen"}, {"name": "Bob Lind"}]
    assert record["countDiff"] == 15
    assert record.get("notes") is None

    assert lease.latest is not None
    assert lease.latest["coverage"]["finalizedAttempt"]["complete"] is True
    assert "delivery" not in lease.latest["coverage"]["diagnostics"]["piProgress"]
    assert _pages_opened(lease.latest) == [1, 2, 3]

    values = _value_by_name(lease.latest)
    assert values["title"]["grounding"] == "grounded"
    assert values["title"]["evidence"][0]["producer"]["segment"] == "p1_s0"
    assert values["year"]["grounding"] == "grounded"
    assert values["year"]["evidence"][0]["producer"]["segment"] == "p1_s1"
    assert values["summary"]["grounding"] == "grounded"
    assert len(values["summary"]["evidence"][0]["producer"]["context"]) == 2
    assert values["countDiff"]["grounding"] == "grounded"
    assert len(values["countDiff"]["evidence"][0]["producer"]["context"]) == 2
    author_links = values["authors"]["evidence"]
    assert {tuple(e["producer"]["path"]) for e in author_links} == {
        ("records", 0, "authors", 0, "name"),
        ("records", 0, "authors", 1, "name"),
    }
    assert values["notes"]["processing"] == "absent"


def test_zero_pages_zero_saved_natural_stop_fails_without_complete(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def script(_turn: int, _body: dict[str, Any]) -> dict[str, Any]:
        return {"text": "Nothing found, stopping now."}

    with _MockOpenAIServer(script) as server:
        lease = _AcceptanceLease(server.base_url)
        with pytest.raises(RuntimeError):
            pi_runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)

    for snap in lease.published_history:
        cov = snap["coverage"]
        assert cov.get("finalizedAttempt", {}).get("complete") is not True
        assert cov.get("processingComplete") is not True


@pytest.mark.parametrize("intent", ["PAUSE", "STOP"])
def test_forced_pause_boundary_halts_without_stray_compaction_or_retry_and_resumes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, intent: str
) -> None:
    phase = {"run": 1}
    discovered_files: list[str] = []

    def script(turn: int, body: dict[str, Any]) -> dict[str, Any]:
        if phase["run"] == 1:
            assert turn == 0, "forced boundary stop must not issue a second LLM request (compaction/retry/next turn)"
            discovered_files[:] = sorted(set(_PAGE_FILE_RE.findall(_system_text(body))))
            assert len(discovered_files) >= 2
            lease.intent = intent
            return {
                "tool_calls": [
                    {"id": "p_read_1", "name": "read", "arguments": {"path": discovered_files[0]}},
                    {
                        "id": "p_save_1",
                        "name": "save",
                        "arguments": {"items": [{"path": "authors[0].name", "value": "@3|Alice Jensen"}]},
                    },
                ],
                # Exceed 32K compaction trigger threshold (contextTokens - reserveTokens = 27648)
                # to prove setAutoCompactionEnabled(false) prevents stray compaction before ctx.abort()
                "usage": {"prompt_tokens": 28000, "completion_tokens": 500, "total_tokens": 28500},
            }

        # Resume run
        resume_turn = turn - phase["run2_offset"]
        if resume_turn == 0:
            user_msg = _user_text(body)
            assert "Alice Jensen" in user_msg or "authors" in user_msg
            return {
                "tool_calls": [
                    {"id": "p_read_2", "name": "read", "arguments": {"path": discovered_files[1]}},
                    {
                        "id": "p_save_2",
                        "name": "save",
                        "arguments": {"items": [{"path": "authors[1].name", "value": "@4|Bob Lind"}]},
                    },
                ]
            }
        assert resume_turn == 1
        return {"text": "Finished after resume."}

    with _MockOpenAIServer(script) as server:
        lease = _AcceptanceLease(server.base_url)
        paused = pi_runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
        assert paused is None
        assert len(server.requests) == 1
        assert "finalizedAttempt" not in lease.latest["coverage"]
        assert _value_by_name(lease.latest)["authors"]["modelValue"] == [{"name": "Alice Jensen"}]

        journals = list((tmp_path / ".pi").rglob("*.jsonl"))
        assert len(journals) == 1
        entries = [json.loads(line) for line in journals[0].read_text(encoding="utf-8").splitlines() if line.strip()]
        assert not any(entry.get("type") == "compaction" for entry in entries)

        # Resume cleanly with a new attempt
        phase["run"] = 2
        phase["run2_offset"] = len(server.requests)
        lease.intent = "RUN"
        lease.attempt = str(uuid4())
        resumed = pi_runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)

    assert resumed is not None
    assert resumed["completeness"]["processing"] is True
    assert resumed["records"][0]["authors"] == [{"name": "Alice Jensen"}, {"name": "Bob Lind"}]
    assert lease.latest["coverage"]["finalizedAttempt"]["complete"] is True
    journals_after = list((tmp_path / ".pi").rglob("*.jsonl"))
    assert len(journals_after) == 2
