"""Long Article windows gather premises alongside normal fields, then verify using only admitted blocks."""
import json

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class Instruction(CountingChat, OpenAIChat):
    pass


def read(*, problem="", reading="source_spans", durable=None):
    doc = evidence(passages(["Report. Opening balance was 20.", "irrelevant " * 2350,
                             "distractor " * 2350, "Closing balance was 25."]))
    fields = [{"id": "t", "name": "title", "type": "verbatim-string"},
              {"id": "s", "name": "summary", "type": "string", "evidencePolicy": "derived",
               "description": "Summarize the opening and closing balances."},
              {"id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived",
               "description": "Closing balance minus opening balance.", "calculation": "difference"}]
    if problem == "uncited count":
        fields[1].update(type="integer", description="Count the changes in the entire report.")
    asked = run.ExtractRequest(schema={"recordDescription": "A report", "schemaNodes": fields},
                               options={"strategy": "article", "article": {"reading": reading}})
    def operand(which):
        return ({"source": 1, "quote": "Opening balance was 20.", "number": "20"} if which == "right" else
                {"source": 4, "quote": "Closing balance was 25.", "number": "25"})
    def collect(system, source, spec):
        if "collect premises in this window" in system:
            ids = [i for i in (1, 4) if f"@{i} [page" in source]
            assert ids in ([1], [4])
            if problem == "window failed" and 4 in ids:
                return []  # Refused as a non-object checkpoint.
            assert "A value the source does not give is null" not in system
            def selected(sources):
                return {"state": "selected", "sources": sources}
            summary = {"state": problem, "sources": []} if problem in ("none", "uncertain") and 4 in ids else selected(ids)
            return {"title": "@1|Report" if 1 in ids else None, "summary": summary,
                    "delta": selected([1] if problem == "foreign window" and 4 in ids else ids)}
        if "Answer the field from the selected source blocks" in system:
            name, = spec["properties"]
            assert list(spec["properties"][name]["properties"])[0] == "sources"
            assert "@1 [page" in source and "irrelevant" not in source and "distractor" not in source
            if name == "summary" and problem == "none":
                assert "@4 [page" not in source
                return {name: {"sources": [1], "scope": "local", "value": "Opening balance was 20."}}
            assert "@4 [page" in source
            if name == "summary" and problem == "uncited count":
                return {name: {"sources": [1, 4], "scope": "local", "value": 2}}
            if name == "summary":
                return {name: {"sources": [1, 4], "scope": "local", "value": "Balances rose from 20 to 25."}}
            return {name: {"sources": [2] if problem == "foreign synthesis" else [1, 4],
                           "scope": "local", "left": operand("left"), "right": operand("right")}}
        if reading == "source_batch":
            return {"title": "Report" if "Opening balance" in source else None, "summary": "guess", "delta": 99}
        raise AssertionError(system)
    def verify(system, source, spec):
        if "Answer each field question independently" in system:
            payload = json.loads(source)
            assert list(spec["properties"]["0"]["properties"])[0] == "sources"
            claim = payload["claims"]["0"]
            if problem == "none" and claim["field"] == ["summary"]:
                assert set(payload["passages"]) == {"1"}
                return {"0": {"sources": ["1.2"], "basis": "Opening level.", "local": True, "value": "Opening balance was 20."}}
            assert set(payload["passages"]) == {"1", "4"}
            assert "proposed" not in claim and "value" not in claim
            resp = {"sources": ["1.2", "4.1"], "basis": "Opening and closing levels.",
                    "local": problem != "scope rejected" or claim["field"] == ["delta"]}
            if claim["field"] == ["delta"]:
                resp.update(left=operand("left"), right=operand("right"))
            else:
                resp["value"] = "Balances rose from 20 to 25."
            return {"0": resp}
        return {key: "E1" for key in spec["properties"]}
    if durable:
        return durable(doc, asked, collect, verify)
    models = Router(Instruction(collect), Instruction(verify))
    counter = WordCounter()
    counter.context_tokens = 8192
    result = run.dispatch(None, doc, asked, models, counter={role: counter for role in ("fields", "reasoning")})
    return result, models


@pytest.mark.parametrize(("problem", "delta", "summary"), [
    ("", 5, "Balances rose from 20 to 25."),
    ("foreign window", None, "Balances rose from 20 to 25."),
    ("foreign synthesis", None, "Balances rose from 20 to 25."), ("scope rejected", 5, None),
    ("none", 5, "Opening balance was 20."), ("uncertain", 5, None), ("uncited count", 5, None),
    ("window failed", None, None)])
def test_two_window_derived_fields_keep_independent_selections_or_abstain(problem, delta, summary):
    result, models = read(problem=problem)
    assert result["records"] == [{"title": "Report", "summary": summary, "delta": delta}]
    assert len(result["contexts"]) == 2
    audit = result["premise_collection"]
    assert audit["mode"] == "windows" and audit["version"] == 2
    reports = {f["path"][-1]: f["windows"] for f in audit["fields"]}
    for name in ("summary", "delta"):
        first, second = reports[name]
        state = ("failed" if problem == "window failed" else "invalid" if name == "delta" and problem == "foreign window"
                 else problem if name == "summary" and problem in ("none", "uncertain") else "selected")
        assert first == {"index": 0, "state": "selected", "segments": ["p1_s0"]}
        assert second == {"index": 1, "state": state, "segments": ["p1_s3"] if state == "selected" else []}
    assert len([c for c in models.fields.calls if "collect premises in this window" in c["system"]]) == 2
    if problem == "foreign window":
        assert any(i["code"] == "invalid_premise_selection" for i in result["issues"])
    if problem == "window failed":
        assert not any("Answer the field from" in c["system"] for c in models.fields.calls)
    links = {e["path"][-1]: e for e in result["evidence"]}
    assert ("summary" in links) == (summary is not None)
    if delta is not None:
        assert [ref["segment"] for ref in links["delta"]["context"][:2]] == ["p1_s3", "p1_s0"]
        assert not links["delta"]["verbatim"]
    else:
        assert "delta" not in links


def test_windowed_synthesis_replays_checkpoints_and_publishes_only_checked_values(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner
    from tests.test_durable_extraction import MemoryLease, final_snapshot, finish

    monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat))

    def durable(doc, asked, collect, verify):
        lease = MemoryLease(asked.schema_.model_dump(by_alias=True, exclude_none=True))
        def model(system, source, spec):
            if "collect premises in this window" in system or "Answer the field from the selected source blocks" in system:
                return collect(system, source, spec)
            return verify(system, source, spec)
        scripted = CountingChat(model)
        def dispatch(router, counter):
            counter.context_tokens = 8192
            return run.dispatch(None, doc, asked, router, counter={role: counter for role in ("fields", "reasoning")})
        result = finish(lease, scripted, dispatch)
        before = len(scripted.calls)
        assert before == 7  # Two windows, ordinary-field reconciliation, two proposals and two independent checks.
        counter = WordCounter()
        replayed = dispatch(Router(scripted, scripted, CapturePlanner(lease, {role: counter for role in ("fields", "reasoning")})), counter)
        assert before == len(scripted.calls) and replayed["evidence"] == result["evidence"]
        assert replayed["premise_collection"] == result["premise_collection"]
        final = {v["fieldId"]: v for v in final_snapshot(lease)["values"]}
        assert final["d"]["modelValue"] == 5 and final["s"]["modelValue"] == "Balances rose from 20 to 25."
        for cut in lease.publications.values():
            assert all(v["modelValue"] in (5, None) for v in cut["values"] if v["fieldId"] == "d")

    read(durable=durable)


def test_old_source_batch_does_not_dispatch_a_windowed_synthesis():
    result, models = read(reading="source_batch")
    assert result["records"] == [{"title": "Report", "summary": None, "delta": None}]
    assert "premise_collection" not in result
    assert all("collect premises in this window" not in c["system"] for c in models.fields.calls)
