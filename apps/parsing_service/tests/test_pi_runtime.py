"""Application persistence around a native session, independent of Pi's inference transcript."""
from contextlib import contextmanager
from copy import deepcopy
from uuid import uuid4

import pytest

from kei_exp.kie.extract import pi_runtime as runtime
from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages


class Lease:
    def __init__(self):
        self.extraction, self.attempt = str(uuid4()), str(uuid4())
        self.source = evidence(passages(["A title"]))
        self.selection = {"id": str(uuid4()), "schemaRevisionId": str(uuid4()),
                          "method": {"pi": {"version": 2, "sdk": "1.7.0", "contextTokens": 8192}},
                          "schemaTree": {"recordDescription": "Article", "recordScope": "document",
                                         "schemaNodes": [{"id": "t", "name": "title", "type": "string"}]}}
        self.state = {"selection": self.selection, "generation": 1,
                      "source": {"generation": "g1", "contentDigest": "d1", "sourceRevisionId": str(uuid4())},
                      "effective": {"models": {"fields": {"model": "fixture", "url": "http://127.0.0.1:1/v1/chat/completions",
                                                          "maxTokens": 256, "timeout": 1}}}}
        self.snapshots, self.latest, self.intent, self.calls = {}, None, "RUN", []

    def call(self, operation, *args):
        self.calls.append(operation)
        if operation == "read_latest_snapshot":
            return deepcopy(self.latest)
        if operation == "historical_coverage":
            return {"snapshot": None}
        if operation == "read_guidance":
            return []
        if operation == "heartbeat":
            return self.intent
        assert operation == "publish_snapshot"
        identity, selection, values, coverage = args
        if identity not in self.snapshots:
            previous = {v["id"]: v for v in (self.latest or {}).get("values", [])}
            previous.update((v["id"], v) for v in values)
            self.latest = deepcopy({"id": identity, "selectionId": selection,
                                    "values": list(previous.values()), "coverage": coverage})
            self.snapshots[identity] = self.latest
        return deepcopy(self.snapshots[identity])


def tool(name, args, identity):
    return {"type": "tool", "name": name, "args": args, "id": identity, "toolCallId": f"tool-{identity}"}


def propose(value="A title", identity=2):
    return tool("propose", {"items": [{"path": ["t"], "value": value,
                                       "ungroundedReason": "fixture reading without a located quote"}]}, identity)


def scripted(monkeypatch, frames, replies):
    opened = []

    @contextmanager
    def process(*_):
        opened.append(object())
        yield opened[-1]

    iterator = iter(frames)

    def exchange(_process, reply, **_):
        replies.append(deepcopy(reply))
        frame = next(iterator)
        if callable(frame):
            return frame(reply)
        if isinstance(frame, BaseException):
            raise frame
        return frame

    monkeypatch.setattr(runtime, "worker", process)
    monkeypatch.setattr(runtime, "exchange", exchange)
    return opened


def test_native_session_saves_values_before_tool_ack_and_finishes_without_model_json(monkeypatch, tmp_path):
    lease, replies = Lease(), []

    def after_proposal(reply):
        assert reply["id"] == 2
        assert lease.latest["values"][0]["modelValue"] == "A title"
        assert "finalizedAttempt" not in lease.latest["coverage"]
        assert lease.latest["coverage"]["diagnostics"]["piProgress"]["state"]["candidates"]
        return tool("finish", {}, 3)

    opened = scripted(monkeypatch, [tool("read", {"segment": "p1_s0"}, 1), propose(), after_proposal,
                                   {"type": "done", "stopReason": "finish"}], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert len(opened) == 1 and result["records"] == [{"title": "A title"}]
    assert result["completeness"]["processing"] is True
    assert replies[0]["model"]["baseUrl"] == "http://127.0.0.1:1/v1"
    assert "entries" not in replies[0] and "messages" not in replies[0]
    assert lease.latest["coverage"]["diagnostics"]["piProgress"]["state"]["finished"]


def test_restart_after_commit_reuses_canonical_values_without_an_inference_receipt(monkeypatch, tmp_path):
    lease, replies = Lease(), []
    scripted(monkeypatch, [tool("read", {"segment": "p1_s0"}, 1), propose(), OSError("worker lost")], replies)
    with pytest.raises(OSError, match="worker lost"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    first = deepcopy(lease.latest["values"])
    scripted(monkeypatch, [propose(identity=20), tool("finish", {}, 21), {"type": "done", "stopReason": "finish"}], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"] == [{"title": "A title"}]
    assert len(result["piProgress"]["state"]["candidates"]) == 1
    assert [{**v, "grounding": "provisional"} for v in lease.latest["values"]] == first
    assert lease.latest["values"][0]["grounding"] == "ungrounded"
    assert "capture_unit" not in lease.calls and "commit_output" not in lease.calls


@pytest.mark.parametrize("intent", ["PAUSE", "STOP"])
def test_control_boundary_keeps_the_admitted_turn_before_stopping(monkeypatch, tmp_path, intent):
    lease, replies = Lease(), []

    def pause(_reply):
        lease.intent = intent
        return propose()

    def drained(reply):
        assert reply == {"id": 3, "result": {"stop": True}}
        assert lease.latest["values"][0]["modelValue"] == "A title"
        return {"type": "done", "stopReason": "boundary"}

    scripted(monkeypatch, [tool("read", {"segment": "p1_s0"}, 1), pause,
                          {"type": "boundary", "id": 3}, drained], replies)
    assert runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path) is None
    assert len(lease.latest["coverage"]["diagnostics"]["piProgress"]["state"]["candidates"]) == 1
    assert "read_guidance" not in lease.calls


def test_partial_retry_keeps_saved_values_and_read_coverage(monkeypatch, tmp_path):
    lease, replies = Lease(), []
    scripted(monkeypatch, [tool("read", {"segment": "p1_s0"}, 1), propose(),
                          tool("finish", {"outcome": "partial"}, 3), {"type": "done", "stopReason": "finish"}], replies)
    first = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert first["completeness"]["processing"] is False
    lease.attempt = str(uuid4())
    scripted(monkeypatch, [tool("finish", {}, 4), {"type": "done", "stopReason": "finish"}], replies)
    second = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert second["completeness"]["processing"] is True and second["records"] == first["records"]


def test_native_rejected_proposal_is_saved_before_finish_and_cannot_become_absence(monkeypatch, tmp_path):
    lease, replies = Lease(), []
    rejected = {**propose(), "error": "Pi rejected tool arguments"}

    def finish(reply):
        assert "finalizedAttempt" not in lease.latest["coverage"]
        state = lease.latest["coverage"]["diagnostics"]["piProgress"]["state"]
        assert state["failedPaths"] == [["t"]] and not state["candidates"]
        return tool("finish", {"absentFields": [["t"]]}, 3)

    def failed(reply):
        assert reply["result"]["details"]["finished"] is False
        return tool("finish", {"outcome": "failed"}, 4)

    scripted(monkeypatch, [tool("read", {"segment": "p1_s0"}, 1), rejected, finish, failed,
                          {"type": "done", "stopReason": "finish"}], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["completeness"]["processing"] is False
    assert result["piProgress"]["state"]["failedPaths"] == [["t"]]
    assert not result["piProgress"]["state"]["candidates"]


def test_mid_run_publish_saves_record_and_document_fields_atomically_without_finalizing():
    lease = Lease()
    lease.selection["schemaTree"]["schemaNodes"].extend([
        {"id": "u", "name": "unproduced", "type": "string"},
        {"id": "d", "name": "documentTitle", "type": "string", "valueSource": "document"},
    ])
    domain = ArticlePiTools(lease.source, Schema.model_validate(lease.selection["schemaTree"]))
    domain.execute("read", {"segment": "p1_s0"})
    domain.execute("propose", {"items": [
        {"path": ["t"], "value": "A", "ungroundedReason": "unlocated"},
        {"path": ["d"], "value": "B", "ungroundedReason": "unlocated"},
    ]})
    progress = {"runtime": "pi-native-session-v2", "attemptId": lease.attempt,
                "sourceName": lease.source.source_name, "state": domain.dump_state()}
    publish_final(lease, {**domain.artifact(final=False), "piProgress": progress}, final=False)
    assert lease.calls == ["historical_coverage", "publish_snapshot"]
    assert "finalizedAttempt" not in lease.latest["coverage"]
    assert lease.latest["coverage"]["completedDocumentFields"] == {}
    assert lease.latest["coverage"]["incomplete"] is True
    assert {v["fieldId"]: (v["modelValue"], v["processing"], v["grounding"]) for v in lease.latest["values"]} == {
        "t": ("A", "saved", "provisional"),
        "d": ("B", "saved", "provisional"),
    }


def test_post_finish_transport_failure_returns_committed_artifact(monkeypatch, tmp_path):
    lease, replies = Lease(), []
    scripted(monkeypatch, [
        tool("read", {"segment": "p1_s0"}, 1),
        propose(),
        tool("finish", {}, 3),
        OSError("worker pipe closed after finish"),
    ], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"] == [{"title": "A title"}]
    assert result["completeness"]["processing"] is True
    assert lease.latest["coverage"]["finalizedAttempt"]["attemptId"] == lease.attempt


@pytest.mark.parametrize("bad", [{"version": 1}, {"sdk": "1.6.0"}])
def test_retired_version_one_or_wrong_sdk_pin_is_refused(tmp_path, bad):
    lease = Lease()
    lease.selection["method"]["pi"].update(bad)
    with pytest.raises(ValueError, match="unsupported Pi Article selection"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
