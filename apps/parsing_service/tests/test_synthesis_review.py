"""Software checks on a generated fixture. These labels do not measure a model or reviewer."""
from copy import deepcopy

import pytest

from experiments.extraction.synthesis_review import evaluate
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


@pytest.fixture
def case():
    class Instruct(CountingChat, OpenAIChat):
        pass
    doc = evidence(passages(["Setup. Old workshop closed.", "New workshop opened. Imprint.", "Alternative notice."]))
    value = "The workshop moved."
    names = ("summary", "missing")
    schema = {"recordDescription": "Workshop report", "schemaNodes": [
        {"id": key, "name": key, "type": "string", "evidencePolicy": "derived"} for key in names]}
    request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {"reading": "source_batch"}})
    fields = Instruct(lambda *_: {"summary": {"value": value, "sources": [1, 2]}, "missing": None})
    reason = Instruct(lambda *_: {"0": {"basis": "The old site shut and the new site opened.",
                                         "value": value, "sources": ["1.2", "2.1"]}})
    artifact = run.dispatch(None, doc, request, Router(fields, reason),
                            counter={role: WordCounter() for role in ("fields", "reasoning")})
    claims = [{"path": ["records", 0, name], "question": f"What is the {name} finding?",
               "premises": [["p1_s0", "p1_s2"], ["p1_s1"]]} for name in names]
    return doc, artifact, {"generation": doc.generation, "digest": doc.digest, "claims": claims}


def test_review_uses_only_the_cited_text_and_keeps_unanswered_claims_in_recall(case):
    doc, artifact, gold = case
    [row], report = evaluate(doc, artifact, gold)
    assert set(row) == {"id", "question", "answer", "excerpts"}
    assert [excerpt["text"] for excerpt in row["excerpts"]] == ["Old workshop closed.", "New workshop opened."]
    assert report["premise_block_recall"] == {"count": 2, "total": 4, "rate": 0.5}
    assert report["claims_with_all_premises"]["count"] == 1
    assert report["answers"]["total"] == 2 and report["answers"]["count"] == 1
    assert report["judgment_coverage"]["count"] == 0 and report["quality_given_all_premises"]["faithful"]["rate"] is None
    votes = {row["id"]: {"faithful": True, "complete": False}}
    _, judged = evaluate(doc, artifact, gold, votes)
    assert judged["quality_given_all_premises"]["faithful"]["rate"] == 1
    assert judged["quality_given_all_premises"]["complete"]["rate"] == 0
    gold["claims"][0]["premises"] = [["p1_s0"], ["p1_s2"]]
    [same], partial = evaluate(doc, artifact, gold, votes)
    assert same == row and partial["judgment_coverage"]["rate"] == 1
    assert partial["quality_given_all_premises"]["faithful"]["total"] == 0
    assert partial["premise_block_recall"]["count"] == 1


def test_rejects_mismatched_generation_bad_paths_addresses_and_stale_reviews(case):
    doc, artifact, gold = case
    with pytest.raises(ValueError, match="generation or digest"):
        evaluate(doc, artifact, {**gold, "digest": "other"})
    with pytest.raises(ValueError, match="derived text field"):
        evaluate(doc, artifact, {**gold, "claims": [{**gold["claims"][0], "path": ["records", 0, "typo"]}]})
    with pytest.raises(ValueError, match="premise groups"):
        evaluate(doc, artifact, {**gold, "claims": [{**gold["claims"][0], "premises": [["p42_s0"]]}]})
    bad = deepcopy(artifact)
    bad["evidence"][0]["context"][0]["end"] = len(doc.passages[0].text) + 1
    with pytest.raises(ValueError, match="interval"):
        evaluate(doc, bad, gold)
    with pytest.raises(ValueError, match="judgments must refer"):
        evaluate(doc, artifact, gold, {"stale": {"faithful": True, "complete": True}})


def test_unanswerable_annotations_measure_abstention_without_awarding_empty_premise_coverage(case):
    doc, artifact, gold = case
    for claim in gold["claims"]:
        claim.update(answerable=False, premises=[])
    packet, report = evaluate(doc, artifact, gold)
    assert len(packet) == 1 and "answerable" not in packet[0]
    assert report["abstention_on_unanswerable"] == {"count": 1, "total": 2, "rate": 0.5}
    assert report["premise_block_recall"]["total"] == report["claims_with_all_premises"]["total"] == 0
    assert report["quality_given_all_premises"]["complete"]["rate"] is None


def test_disjoint_citation_within_gold_block_is_not_region_coverage(case):
    doc, artifact, gold = case
    gold["claims"] = gold["claims"][:1]
    ref = {"segment": "p1_s0", "start": 0, "end": 6}
    gold["claims"][0]["premises"] = [[ref]]
    [row], report = evaluate(doc, artifact, gold)
    assert row["excerpts"][0]["start"] > ref["end"] - 1
    assert report["premise_block_recall"]["rate"] == 1
    assert report["premise_region_recall"]["rate"] == report["claims_with_all_premises"]["rate"] == 0
    gold["claims"][0]["premises"][0].append({"segment": "p1_s1", "start": 1, "end": 8})
    assert evaluate(doc, artifact, gold)[1]["premise_region_recall"]["rate"] == 1
    ref["end"] = len(doc.passages[0].text) + 1
    with pytest.raises(ValueError, match="annotated premise interval"):
        evaluate(doc, artifact, gold)


def test_historical_reader_does_not_get_credit_for_legacy_links(case):
    doc, artifact, gold = case
    artifact["options"].pop("article")
    [row], report = evaluate(doc, artifact, gold)
    assert row["answer"] and row["excerpts"] == []
    assert report["premise_region_recall"]["count"] == 0


def test_upstream_recall_survives_abstention_and_missing_historical_audit_is_unknown(case):
    doc, artifact, gold = case
    artifact.pop("premise_collection", None)
    baseline = evaluate(doc, artifact, gold)[1]
    assert baseline["selection_block_recall"]["rate"] is None
    assert baseline["selection_audit_coverage"] == {"count": 0, "total": 2, "rate": 0}
    artifact["premise_collection"] = {"version": 2, "mode": "windows",
                                     "trigger": "full_request_exceeds_budget", "fields": [{
        "path": ["records", 0, "missing"], "windows": [
            {"index": 0, "state": "selected", "segments": ["p1_s1"]},
            {"index": 1, "state": "uncertain", "segments": []}]}]}
    artifact["value_contexts"] = [[{"primary": ["p1_s0", "p1_s1"], "overlap": []},
                                   {"primary": ["p1_s2"], "overlap": []}]]
    _, report = evaluate(doc, artifact, gold)
    assert report["selection_block_recall"] == {"count": 1, "total": 2, "rate": 0.5}
    assert report["selection_audit_coverage"]["rate"] == 0.5
    assert report["premise_region_recall"] == baseline["premise_region_recall"]
    artifact["premise_collection"]["fields"][0]["windows"][0]["segments"] = ["p1_s2"]
    with pytest.raises(ValueError, match="invalid state or selected blocks"):
        evaluate(doc, artifact, gold)
    artifact["premise_collection"]["fields"][0]["windows"].pop()
    with pytest.raises(ValueError, match="incomplete or duplicate"):
        evaluate(doc, artifact, gold)
