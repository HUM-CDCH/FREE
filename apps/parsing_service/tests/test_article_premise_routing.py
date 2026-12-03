"""Experimental routing preserves canonical support, checks omitted sections and reports each actual read."""
import json
import re
from dataclasses import replace
from threading import Barrier, Lock

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.premise_routing import section_windows
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class Instruction(CountingChat, OpenAIChat):
    pass


def source():
    contents = ["Zinc results", "Zinc control rose.", "Zinc tests", "Other zinc details.",
                "Notes", "Unrelated details.", "Appendix", "Later correction: Zinc control fell."]
    values = passages(contents)
    return evidence([replace(p, label="SectionHeader" if i % 2 == 0 else "Text") for i, p in enumerate(values)])


def routed(*, case="", workers=1, barrier=None, durable=None, method="bm25_sections", counter=None):
    doc = source()
    question = {"id": "q", "name": "finding", "type": "string", "evidencePolicy": "derived",
                "description": "What happened in the zinc results and zinc tests?"}
    request = run.ExtractRequest(schema={"recordDescription": "One study", "schemaNodes": [question]},
                                 options={"strategy": "article"})
    before, lock = [], Lock()
    def field(system, user, spec):
        if "collect premises in this window" in system:
            offered = {int(i) for i in re.findall(r"^@(\d+) \[page", user, re.MULTILINE)}
            with lock:
                first_wave = len(before) < 2
                before.append(offered)
            if barrier is not None and first_wave:
                barrier.wait(timeout=5)
            if case == "malformed" and 8 in offered:
                return {"finding": {"state": "selected", "sources": [999]}}
            if case == "uncertain" and 8 in offered:
                return {"finding": {"state": "uncertain", "sources": []}}
            ids = sorted(offered & {2, 8})
            if case == "recovery" and "Re-read this window" not in system:
                ids = []
            return {"finding": {"state": "selected" if ids else "none", "sources": ids}}
        if "Answer the field from the selected source blocks" in system:
            offered = {int(i) for i in re.findall(r"^@(\d+) \[page", user, re.MULTILINE)}
            if case != "recovery":
                assert offered == {2, 8}
            return {"finding": {"sources": sorted(offered), "scope": "local", "value": "A correction changed the finding."}}
        raise AssertionError(system)
    def verifier(system, user, spec):
        args = json.loads(user)
        sources = list(args["passages"])
        assert "Answer each field question independently" in system
        if case != "recovery":
            assert set(sources) == {"2", "8"}
        return {"0": {"sources": [s + ".1" for s in sources], "basis": "The printed observations.",
                      "local": case != "unsupported", "value": "A correction changed the finding."}}
    if durable:
        return durable(doc, request, field, verifier)
    models = Router(Instruction(field), Instruction(verifier))
    counter = counter or WordCounter()
    result = run.dispatch(None, doc, request, models, counter={role: counter for role in ("fields","reasoning")},
                          premise_routing=method, chunks=workers)
    return result, doc, before


def test_ranked_windows_precede_compact_complement_and_never_supply_evidence_by_rank():
    result, doc, _ = routed()
    assert result["records"] == [{"finding": "A correction changed the finding."}]
    route = result["premise_routing"]
    assert route["ranked_order"][:2] == [0, 1]
    assert [w["phase"] for w in route["reads"]] == ["ranked", "ranked", "complement"]
    assert set(route["eligible_segments"]) == {p.id for p in doc.passages}
    assert route["unanswered_primary_segments"] == []
    offered = result["value_contexts"][0]
    assert {s for ctx in offered for s in ctx["primary"]} == set(route["eligible_segments"])
    reports = result["premise_collection"]["fields"][0]["windows"]
    assert {s for w in reports for s in w["segments"]} == {doc.passages[1].id, doc.passages[7].id}
    assert [w["state"] for w in reports] == ["selected", "none", "selected"]
    assert all(set(w["segments"]) <= set(offered[w["index"]]["primary"] + offered[w["index"]]["overlap"]) for w in reports)
    assert {s["segment"] for s in result["evidence"][0]["context"]} == {doc.passages[1].id, doc.passages[7].id}


@pytest.mark.parametrize("case", ["uncertain", "malformed", "unsupported"])
def test_a_failed_or_uncertain_complement_or_rejected_scope_cannot_publish(case):
    result, _, _ = routed(case=case)
    assert result["records"] == [{"finding": None}] and not result["evidence"]


def test_enough_concurrency_to_overlap_the_top_two_reads_and_same_merge_order():
    sequential, _, _ = routed()
    parallel, _, _ = routed(workers=99, barrier=Barrier(2))
    assert parallel["premise_routing"]["fanout"] == 2
    for key in ("records", "evidence", "contexts", "premise_collection"):
        assert parallel[key] == sequential[key]


def test_empty_first_wave_expands_and_recovers_one_previously_unselected_section():
    result, _, _ = routed(case="recovery")
    assert result["records"][0]["finding"]
    assert [w["phase"] for w in result["premise_routing"]["reads"]] == [
        "ranked", "ranked", "expansion", "expansion", "recovery"]
    assert result["premise_collection"]["fields"][0]["windows"][-1]["segments"] == ["p1_s1"]


def test_subdivision_keeps_the_active_heading_and_each_primary_block_once():
    text = passages(["Section", "alpha " * 460, "beta " * 500, "Second", "gamma"])
    text = [replace(p, label="SectionHeader") if i in (0, 3) else p for i, p in enumerate(text)]
    groups = section_windows(text)
    assert [p for group in groups for p in group.primary] == text
    assert groups[1].overlap == (text[0],) and groups[-1].primary[0] == text[3]


def test_durable_route_captures_two_windows_then_replays_the_same_artifact(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
    from tests.test_durable_extraction import MemoryLease, finish

    monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat))

    def durable(doc, request, field, verifier):
        class Lease(MemoryLease):
            def call(self, name, *args):
                if name == "stage_review_tokens":
                    self.tokens = args[1]
                    return True
                return super().call(name, *args)
        lease = Lease(request.schema_.model_dump(by_alias=True, exclude_none=True))
        def model(system, user, spec):
            if "Answer each field question independently" in system:
                return verifier(system, user, spec)
            return field(system, user, spec)
        scripted = CountingChat(model)
        def dispatch(router, counter):
            return run.dispatch(None, doc, request, router, counter={r: counter for r in ("fields", "reasoning")},
                                chunks=2, premise_routing="bm25_sections")
        counter = WordCounter()
        def planner():
            return CapturePlanner(lease, {r: counter for r in ("fields", "reasoning")})
        first = planner()
        with pytest.raises(NeedsCall):
            dispatch(Router(scripted, scripted, first), counter)
        assert len(first.pending) == 2 and not scripted.calls
        artifact = finish(lease, scripted, dispatch)
        assert lease.tokens and all(row["path"] == ["records", 0, "finding"] for row in lease.tokens)
        count = len(scripted.calls)
        replay = dispatch(Router(scripted, scripted, planner()), counter)
        assert len(scripted.calls) == count
        for key in ("records", "evidence", "premise_collection", "premise_routing"):
            assert replay[key] == artifact[key]

    routed(durable=durable)


class TightCounter(WordCounter):
    upper_bound = True

    def request_tokens(self, system, user, schema):
        actual = super().request_tokens(system, user, schema)
        if "collect premises in this window" in system and "@1 [page" in user and "@8 [page" in user:
            return self.context_tokens - 191  # Just one token over the admission limit with its 192-token reply.
        return actual


def test_budgeted_collection_fits_the_whole_source_with_the_actual_reply_allowance():
    result, doc, sent = routed(method="budgeted_sections")
    route = result["premise_routing"]
    assert route["method"] == "budgeted_sections" and route["version"] == 2
    assert route["whole_input_tokens"] + route["reply_tokens_reserved"] <= route["context_tokens"]
    assert sent == [set(range(1, len(doc.passages) + 1))]
    assert [r["phase"] for r in route["reads"]] == ["whole"]
    assert result["records"] == [{"finding": "A correction changed the finding."}]
    assert [s["segment"] for s in result["evidence"][0]["context"]] == ["p1_s1", "p1_s7"]
    old, _, _ = routed()
    assert result["fingerprint"] != old["fingerprint"]


def test_one_token_over_budget_coalesces_ranked_sections_and_checks_remaining_blocks():
    result, _, sent = routed(method="budgeted_sections", counter=TightCounter())
    route = result["premise_routing"]
    assert route["whole_input_tokens"] + route["reply_tokens_reserved"] == route["context_tokens"] + 1
    assert [r["phase"] for r in route["reads"]] == ["ranked", "complement"]
    assert sent == [{1, 2, 3, 4}, {5, 6, 7, 8}]
    assert result["records"][0]["finding"] and not route["unanswered_primary_segments"]
    parallel, _, _ = routed(method="budgeted_sections", workers=2, counter=TightCounter())
    assert [row["phase"] for row in parallel["premise_routing"]["reads"]] == ["ranked", "ranked", "complement"]
    assert result["fingerprint"] != parallel["fingerprint"] and result["records"] == parallel["records"]


def test_indivisible_over_budget_passage_is_audited_and_blocks_publication():
    class Oversized(TightCounter):
        def request_tokens(self, system, user, schema):
            actual = super().request_tokens(system, user, schema)
            if "collect premises in this window" in system and "@8 [page" in user:
                return self.context_tokens
            return actual
    result, _, sent = routed(method="budgeted_sections", counter=Oversized())
    assert all(8 not in offered for offered in sent)
    assert result["premise_routing"]["unanswered_primary_segments"] == ["p1_s7"]
    reports = result["premise_collection"]["fields"][0]["windows"]
    assert reports[-1]["state"] == "failed" and reports[-1]["segments"] == []
    assert result["records"] == [{"finding": None}] and not result["evidence"]


@pytest.mark.parametrize("blocks", [["longtoken " * 220 + str(i) for i in range(24)], ["q"] * 1200],
                         ids=["long-source", "many-tiny-blocks"])
def test_large_sources_skip_the_whole_probe_and_never_tokenize_a_huge_complement(blocks):
    from kei_exp.kie.extract.premise_routing import PROBE_CHARS_PER_TOKEN

    class Limited(WordCounter):
        context_tokens = 2048

        def request_tokens(self, system, user, schema):
            # A compressed source might fit; no speculative full-document/suffix tokenization is allowed.
            assert len(user) < self.context_tokens * PROBE_CHARS_PER_TOKEN + 1024
            return super().request_tokens(system, user, schema)

    doc = evidence(passages(blocks))
    node = {"id": "one", "name": "one", "type": "string", "evidencePolicy": "derived"}
    req = run.ExtractRequest(schema={"recordDescription": "Study", "schemaNodes": [node]}, options={"strategy": "article"})
    model = Instruction(lambda *_: {"one": {"state": "none", "sources": []}})
    counter = Limited()
    result = run.dispatch(None, doc, req, Router(model, model), counter={r: counter for r in ("fields", "reasoning")},
                          premise_routing="budgeted_sections")
    route = result["premise_routing"]
    assert route["whole_probe"] == "skipped_size" and route["whole_input_tokens"] is None
    phases = {row["phase"] for row in route["reads"]}
    assert {"ranked", "recovery"} <= phases and "whole" not in phases
    if len(blocks) == 24:
        assert {"expansion", "complement"} <= phases
    assert not route["unanswered_primary_segments"]


def test_multiple_fields_interleave_deterministically_and_ties_preserve_document_order():
    doc = evidence([replace(p, label="SectionHeader") for p in passages(["Red", "Blue", "Blue"])])
    nodes = [{"id": name, "name": name, "description": term, "type": "string", "evidencePolicy": "derived"}
             for name, term in [("one", "Blue"), ("two", "Red")]]
    request = run.ExtractRequest(schema={"recordDescription": "Study", "schemaNodes": nodes}, options={"strategy": "article"})
    model = Instruction(lambda *_: {field: {"state": "none", "sources": []} for field in ("one", "two")})
    counter = WordCounter()
    result = run.dispatch(None, doc, request, Router(model, model), counter={r: counter for r in ("fields", "reasoning")},
                          premise_routing="bm25_sections")
    route = result["premise_routing"]
    assert route["ranked_order"] == [1, 0, 2]
    assert [s["field_scores"] for s in route["sections"]] == [
        {"one": 0, "two": 0.98082925}, {"one": 0.47000363, "two": 0}, {"one": 0.47000363, "two": 0}]
    assert result["records"] == [{"one": None, "two": None}]


def test_mixed_fields_require_the_normal_article_path():
    asked = run.ExtractRequest(schema={"recordDescription": "Report", "schemaNodes": [
        {"id":"t","name":"title","type":"string"}]}, options={"strategy":"article"})
    models = Router(Instruction(lambda *_: {}), Instruction(lambda *_: {}))
    counter = WordCounter()
    with pytest.raises(ValueError, match="only top-level derived"):
        run.dispatch(None, source(), asked, models, counter={r:counter for r in ("fields","reasoning")}, premise_routing="bm25_sections")
    assert not models.fields.calls and not models.reasoning.calls
