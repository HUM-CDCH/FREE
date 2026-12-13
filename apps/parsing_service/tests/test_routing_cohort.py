"""Protocol tests with constructed inputs; no synthetic observation is included in cohort results."""
from random import Random

import pytest

from experiments.extraction.routing_align import unique_fragments
from experiments.extraction.routing_cohort import select
from experiments.extraction.routing_score import costs, score_case, summary
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


def test_freeze_is_document_disjoint_balanced_and_order_independent():
    corpus = {}
    for kind in ("single", "multiple", "unanswerable"):
        for long in (False, True):
            for i in range(6):
                doc = f"{kind}-{long}-{i}"
                paragraphs = [f"First point of {doc}", f"Second point of {doc}"]
                vote = {"unanswerable": kind == "unanswerable",
                        "evidence": paragraphs[:1] if kind == "single" else paragraphs if kind == "multiple" else []}
                corpus[doc] = {"title": doc, "abstract": "context " * (3500 if long else 10),
                               "full_text": [{"section_name": "Findings", "paragraphs": paragraphs}],
                               "figures_and_tables": [], "qas": [{"question_id": doc, "answers": [{"answer": vote}] * 2}]}
    selection = select(corpus)
    assert selection == select(dict(reversed(corpus.items())))
    assert len({c["doc_id"] for c in selection}) == 30
    assert sum(c["split"] == "dev" for c in selection) == 12
    assert {sum(c["stratum"] == kind and c["length_band"] == band for c in selection)
            for kind in ("single", "multiple", "unanswerable") for band in ("short", "long")} == {5}


def test_fragment_alignment_requires_unique_anchors_in_both_source_and_generation():
    rng = Random(31)
    needle = "".join(rng.choices("abcdefghij", k=300))
    hay = needle[150:] + needle[:150]
    origins = [("a" if i < 150 else "b", i % 150, i % 150 + 1) for i in range(300)]
    method, spans, coverage = unique_fragments(needle, hay, needle, origins)
    assert method == "unique_fragments" and coverage == 1
    assert spans == [{"segment": k, "start": 0, "end": 150} for k in ("a", "b")]
    assert unique_fragments(needle, hay, needle + "|" + needle, origins)[1] == []


def test_score_keeps_independent_reference_ballots_and_separates_cost_and_abstention():
    class Reader(CountingChat, OpenAIChat):
        pass
    doc = evidence(passages(["Setup. Old workshop closed.", "New workshop opened. Imprint.", "Another site."]))
    value = "The workshop moved."
    query = "What happened to the workshop?"
    schema = {"recordDescription": "Workshop report", "schemaNodes": [
        {"id": "answer", "name": "answer", "type": "string", "description": query, "evidencePolicy": "derived"}]}
    request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {"reading": "source_batch"}})
    fields = Reader(lambda *_: {"answer": {"value": value, "sources": [1, 2]}})
    reason = Reader(lambda *_: {"0": {"basis": "The old site shut and the new site opened.",
                                      "value": value, "sources": ["1.2", "2.1"]}})
    artifact = run.dispatch(None, doc, request, Router(fields, reason),
                            counter={role: WordCounter() for role in ("fields", "reasoning")})
    artifact["benchmark"] = {"elapsed_seconds": 4.5}
    gold = {"version": 2, "doc_id": doc.run_id, "question_id": "qid", "digest": doc.digest,
            "generation": doc.generation, "references_sha256": "ref",
            "paragraphs": {k: {"spans": [{"segment": p.id, "start": 0, "end": len(p.text)}]}
                           for k, p in zip(("first", "second", "other"), doc.passages)},
            "ballots": [{"unanswerable": False, "paragraphs": ["first"]},
                        {"unanswerable": False, "paragraphs": ["other"]}]}
    case = {"doc_id": doc.run_id, "question_id": "qid", "annotators": 2, "references_sha256": "ref",
            "stratum": "single", "length_band": "short", "split": "dev"}
    infer = {"doc_id": doc.run_id, "question_id": "qid", "question": query}
    # The paragraph unmentioned by either annotator must be outside their union.
    gold["paragraphs"].pop("second")
    row = score_case(doc, artifact, gold, case, infer)
    assert row["citation_reference_overlap"] == {"count": 1, "total": 2, "rate": 0.5}
    report = summary([row], 2)
    assert report["premise_region_recall"]["question_macro_mean"] == 0.5
    assert report["completed"]["rate"] == 0.5 and report["cost"]["elapsed_seconds"]["median"] == 4.5
    assert report["abstention_on_answerable"]["rate"] == 0
    assert report["abstention_on_unanswerable"]["rate"] is None
    with pytest.raises(ValueError, match="registered question"):
        score_case(doc, artifact, gold, case, {**infer, "question": "different question"})


def test_missing_usage_is_unknown_and_unsent_budget_check_has_zero_cost():
    result = costs({"calls": [{"input_tokens": None, "output_tokens": None, "error": "timeout"}]})
    assert result["input_tokens"] is result["output_tokens"] is result["elapsed_seconds"] is None
    assert costs({"calls": [{"error": "complete source was not sent"}]}, {"elapsed_seconds": 0}) == {
        "input_tokens": 0, "output_tokens": 0, "elapsed_seconds": 0, "ledger_rows": 1}
