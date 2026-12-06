"""Application persistence, workspace packing, delivery variants, and stop semantics for Pi v3."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
from uuid import uuid4

import pytest

from kei_exp.kie.extract import pi_runtime as runtime
from kei_exp.kie.extract.durable import field_meaning
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages


class Lease:
    def __init__(self, *, schema_nodes=None, passages_list=None):
        self.extraction, self.attempt = str(uuid4()), str(uuid4())
        self.source = evidence(passages_list or passages(["A title"]))
        nodes = schema_nodes or [{"id": "t", "name": "title", "type": "string"}]
        self.selection = {
            "id": str(uuid4()),
            "schemaRevisionId": str(uuid4()),
            "method": {"pi": {"version": 3, "sdk": "1.7.0", "contextTokens": 32768}},
            "schemaTree": {"recordDescription": "Article", "recordScope": "document", "schemaNodes": nodes},
        }
        self.state = {
            "selection": self.selection,
            "generation": 1,
            "source": {"generation": "g1", "contentDigest": "d1", "sourceRevisionId": str(uuid4())},
            "effective": {
                "models": {
                    "fields": {
                        "model": "fixture",
                        "url": "http://127.0.0.1:1/v1/chat/completions",
                        "maxTokens": 8192,
                        "timeout": 1,
                    }
                }
            },
        }
        self.snapshots, self.latest, self.intent, self.calls = {}, None, "RUN", []
        self.guidance = []

    def call(self, operation, *args):
        self.calls.append(operation)
        if operation == "read_latest_snapshot":
            return deepcopy(self.latest)
        if operation == "historical_coverage":
            return {"snapshot": None}
        if operation == "read_guidance":
            return deepcopy(self.guidance)
        if operation == "heartbeat":
            return self.intent
        assert operation == "publish_snapshot"
        identity, selection, values, coverage = args
        if identity not in self.snapshots:
            previous = {v["id"]: v for v in (self.latest or {}).get("values", [])}
            previous.update((v["id"], v) for v in values)
            self.latest = deepcopy({
                "id": identity,
                "selectionId": selection,
                "values": list(previous.values()),
                "coverage": coverage,
            })
            self.snapshots[identity] = self.latest
        return deepcopy(self.snapshots[identity])


def scripted(monkeypatch, frames, replies):
    opened = []

    @contextmanager
    def fake_worker(work_dir, *, home_dir=None):
        opened.append((Path(work_dir), Path(home_dir) if home_dir else None))
        yield object()

    iterator = iter(frames)

    def fake_exchange(_process, reply, **_):
        replies.append(deepcopy(reply))
        frame = next(iterator)
        if callable(frame):
            return frame(reply)
        if isinstance(frame, BaseException):
            raise frame
        return frame

    monkeypatch.setattr(runtime, "worker", fake_worker)
    monkeypatch.setattr(runtime, "exchange", fake_exchange)
    return opened


@pytest.mark.parametrize("bad", [{"version": 1}, {"version": 2}, {"sdk": "1.6.0"}])
def test_retired_or_wrong_sdk_pin_is_refused(tmp_path, bad):
    lease = Lease()
    lease.selection["method"]["pi"].update(bad)
    with pytest.raises(ValueError, match="unsupported Pi Article selection"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)


def test_pack_workspace_packs_pages_up_to_10kb_without_splitting_a_page(tmp_path):
    p1 = passages(["Page 1 " + "a" * 5000], page=1)[0]
    p2a, p2b = passages(["Page 2a " + "b" * 2000, "Page 2b " + "c" * 2000], page=2)
    p3 = passages(["Page 3 oversized " + "d" * 12000], page=3)[0]
    p4 = passages(["Page 4 small"], page=4)[0]
    src = evidence([p1, p2a, p2b, p3, p4])
    file_pages = runtime.pack_workspace(tmp_path, src)
    assert file_pages == {
        "pages-001-002.txt": [1, 2],
        "pages-003-003.txt": [3],
        "pages-004-004.txt": [4],
    }
    assert "@1 [page 1, Text]" in (tmp_path / "pages-001-002.txt").read_text(encoding="utf-8")
    assert "@3 [page 2, Text]" in (tmp_path / "pages-001-002.txt").read_text(encoding="utf-8")
    assert len((tmp_path / "pages-003-003.txt").read_text(encoding="utf-8").encode("utf-8")) > 10_240


def test_save_variant_partial_batch_guidance_and_prompt_contract(monkeypatch, tmp_path):
    nodes = [
        {"id": "uuid-title-111", "name": "title", "type": "string"},
        {"id": "uuid-count-222", "name": "count", "type": "integer"},
        {"id": "uuid-file-333", "name": "source_file", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes, passages_list=passages(["A title and count 42"]))
    lease.guidance = [{
        "id": "rev-1",
        "candidate": {
            "id": "cand-1",
            "fieldId": "uuid-title-111",
            "meaning": field_meaning(nodes[0]),
            "node": nodes[0],
            "value": "Guidance Pattern Title",
            "grounded": False,
        },
    }]
    replies = []

    def check_start_and_save(reply):
        assert reply["type"] == "start"
        assert "delivery" not in reply
        assert reply["pageFiles"] == ["pages-001-001.txt"]
        assert reply["model"] == {
            "id": "fixture",
            "baseUrl": "http://127.0.0.1:1/v1",
            "maxTokens": 4096,
            "contextTokens": 32768,
        }
        assert "timeout" not in reply["model"] and "timeoutMs" not in reply["model"]
        assert "uuid-title-111" not in reply["systemPrompt"]
        assert "uuid-count-222" not in reply["systemPrompt"]
        assert "source_file" not in reply["systemPrompt"]
        assert "Guidance Pattern Title" in reply["systemPrompt"]
        assert "pages-001-001.txt" in reply["systemPrompt"]
        assert len(reply["userMessage"].splitlines()) == 1
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1|A title"},
                    {"path": "count", "value": "not-an-integer"},
                ]
            },
        }

    def after_partial_save(reply):
        assert reply["type"] == "tool_result" and reply["id"] == 1 and reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 1}
        assert "[0] title: saved" in reply["text"]
        assert "[1] count: ERROR" in reply["text"]
        # Valid item was persisted before returning tool_result!
        assert lease.latest is not None
        assert "finalizedAttempt" not in lease.latest["coverage"]
        saved_vals = {v["fieldId"]: v for v in lease.latest["values"]}
        assert saved_vals["uuid-title-111"]["modelValue"] == "A title"
        assert lease.latest["coverage"]["diagnostics"]["piProgress"]["state"] == {"title": "@1|A title"}
        return {"type": "boundary", "id": 2, "openedFiles": ["pages-001-001.txt", "ignored.txt"], "turnIndex": 0}

    def after_boundary(reply):
        assert reply == {"type": "continue", "id": 2}
        return {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt", "ignored.txt"]}

    opened = scripted(monkeypatch, [check_start_and_save, after_partial_save, after_boundary], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    work_dir, agent_dir = opened[0]
    assert not work_dir.parent.exists()  # TemporaryDirectory cleaned up
    assert agent_dir.name == "agent" and work_dir.name == "work"
    assert result["records"] == [{"title": "A title", "count": None, "source_file": lease.source.source_name}]
    assert result["completeness"]["processing"] is True
    progress = result["piProgress"]
    assert "delivery" not in progress
    assert progress["pagesOpened"] == [1]
    assert progress["totalPages"] == [1]


def test_save_variant_pause_and_resume_seeding(monkeypatch, tmp_path):
    nodes = [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "c", "name": "count", "type": "integer"},
        {"id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "fn", "name": "fname", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes, passages_list=passages(["Title One 25 20 clay"]))
    replies = []

    def on_start(reply):
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1|Title One"},
                    {"path": "count", "value": 10},
                    {"path": "delta", "value": {"left": "@1|25", "right": "@1|20"}},
                    {"path": "tags[0]", "value": "clay"},
                ]
            },
        }

    def on_save_1(reply):
        assert reply["type"] == "tool_result" and reply["ok"] is True
        assert reply["details"] == {"saved": 4, "failed": 0}
        lease.intent = "PAUSE"
        return {"type": "boundary", "id": 2, "openedFiles": ["pages-001-001.txt"], "turnIndex": 0}

    def on_boundary_1(reply):
        assert reply == {"type": "stop", "id": 2}
        return {"type": "done", "stopReason": "boundary", "openedFiles": ["pages-001-001.txt"]}

    scripted(monkeypatch, [on_start, on_save_1, on_boundary_1], replies)
    paused = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert paused is None
    paused_progress = lease.latest["coverage"]["diagnostics"]["piProgress"]
    assert paused_progress["state"] == {
        "title": "@1|Title One",
        "count": 10,
        "delta": {"left": "@1|25", "right": "@1|20"},
        "tags": ["clay"],
    }

    lease.intent = "RUN"
    lease.attempt = str(uuid4())
    replies2 = []

    def on_resume_start(reply):
        assert "Already saved:" in reply["userMessage"]
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {"items": [{"path": "count", "value": None}]},
        }

    def on_resume_save(reply):
        assert reply["type"] == "tool_result" and reply["ok"] is True
        return {"type": "done", "stopReason": "stop", "openedFiles": []}

    scripted(monkeypatch, [on_resume_start, on_resume_save], replies2)
    final_res = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert final_res["records"] == [{"title": "Title One", "count": None, "delta": 5, "tags": ["clay"], "fname": lease.source.source_name}]
    assert final_res["completeness"]["processing"] is True


def test_zero_pages_zero_saved_fails_even_with_source_filename(monkeypatch, tmp_path):
    nodes = [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "fn", "name": "fname", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes)
    replies = []
    scripted(monkeypatch, [lambda _r: {"type": "done", "stopReason": "stop", "openedFiles": ["ignored.txt"]}], replies)
    with pytest.raises(RuntimeError, match="without opening any pages or saving any values"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert lease.latest is None


def test_opening_at_least_one_page_with_no_saved_values_completes_as_absent(monkeypatch, tmp_path):
    lease = Lease()
    replies = []
    scripted(monkeypatch, [lambda _r: {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt"]}], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"] == [{"title": None}]
    assert result["completeness"]["processing"] is True
    assert lease.latest["values"][0]["processing"] == "absent"


def test_boundary_stop_before_worker_publishes_and_returns_none(tmp_path):
    lease = Lease()
    lease.intent = "PAUSE"
    assert runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path) is None
    assert lease.latest is not None and "finalizedAttempt" not in lease.latest["coverage"]


def test_mid_run_publish_saves_record_and_document_fields_atomically_without_finalizing():
    lease = Lease(schema_nodes=[
        {"id": "t", "name": "title", "type": "string"},
        {"id": "u", "name": "unproduced", "type": "string"},
        {"id": "d", "name": "documentTitle", "type": "string", "valueSource": "document"},
    ])
    schema = Schema.model_validate(lease.selection["schemaTree"])
    from kei_exp.kie.extract.pi_values import compile_record
    compiled = compile_record({"title": "A", "documentTitle": "B"}, schema, lease.source)
    produced = compiled.record_field_ids | compiled.document_field_ids
    partial_fields = {n.name: compiled.fields[n.name] for n in schema.nodes if n.id in produced}
    progress = {"runtime": "pi-native-session-v3", "attemptId": lease.attempt,
                "sourceName": lease.source.source_name,
                "pagesOpened": [1], "totalPages": [1], "state": compiled.raw}
    publish_final(lease, {"strategy": "article", "records": [partial_fields], "evidence": compiled.links,
                          "disagreements": [], "completeness": {"processing": False}, "piProgress": progress},
                  final=False)
    assert "finalizedAttempt" not in lease.latest["coverage"]
    assert lease.latest["coverage"]["completedDocumentFields"] == {}
    assert lease.latest["coverage"]["incomplete"] is True
    assert {v["fieldId"]: (v["modelValue"], v["processing"], v["grounding"]) for v in lease.latest["values"]} == {
        "t": ("A", "saved", "provisional"),
        "d": ("B", "saved", "provisional"),
    }
