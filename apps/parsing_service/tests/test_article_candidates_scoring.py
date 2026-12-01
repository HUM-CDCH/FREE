"""U2 scoring is paired by document and support is adjudicated at the field and subject of the claim."""
import pytest

from experiments.article_candidates.scoring import review_packet, score_pair, summarize
from kei_exp.kie.passages import Evidence, Passage


def source(*texts):
    passages = tuple(Passage(f"p1_s{i}", 1, i, text, "Text", (0, i, 20, i + 1), "block")
                     for i, text in enumerate(texts))
    return Evidence("r", "g", "h", "source.pdf", 1, passages)


def link(pdf, path, index=0, **extra):
    p = pdf.passages[index]
    return {"path": ["records", 0, *path], "page": p.page, "bbox_pt": list(p.bbox_pt), "segment": p.id, **extra}


def pins(pdf):
    return {"run_id": pdf.run_id, "generation": pdf.generation, "digest": pdf.digest}


def test_blind_review_deduplicates_methods_and_retains_source_context():
    pdf = source("Riverton", "Article heading")
    gold = {"fields": ["title"], "records": [{"title": "riverton"}], "exhaustive": True}
    cited = link(pdf, ["title"], context=[{"segment": "p1_s1", "start": 0, "end": 15}])
    artifact = {**pins(pdf), "records": [{"title": "RIVERTON"}], "evidence": [cited, cited]}
    arms = {"baseline": artifact, "candidate": {**artifact, "quoted_support": [
        {"path": cited["path"], "quote": "Riverton", "segment": "p1_s0"}]}}
    [row] = review_packet("d", gold, pdf, arms)
    assert row["context"][0]["quote"] == "Article heading"
    assert not {"arm", "method", "linked_by"} & row.keys()
    with pytest.raises(ValueError, match="judgment"):
        score_pair("d", gold, pdf, arms, {})
    accepted = score_pair("d", gold, pdf, arms, {row["id"]: True})
    assert accepted["candidate"]["supported"] == accepted["baseline"]["supported"] == 1
    refused = score_pair("d", gold, pdf, arms, {row["id"]: False})
    assert refused["baseline"]["f1"] == 1 and refused["baseline"]["supported"] == 0


def test_attribution_keeps_wrong_subject_out_of_yield_and_in_field_f1():
    pdf = source("Alpha measured 20", "Beta measured 10")
    gold = {"fields": ["groups"], "exhaustive": True, "array_identities": {"groups": "id"},
            "records": [{"groups": [{"id": "Alpha", "n": 10}, {"id": "Beta", "n": 20}]}]}
    wrong = {**pins(pdf), "records": [{"groups": [{"id": "Beta", "n": 10}, {"id": "Alpha", "n": 20}]}],
             "evidence": [link(pdf, ["groups", 1, "n"]), link(pdf, ["groups", 0, "n"], 1)]}
    arms = {"baseline": wrong, "candidate": None}
    packet = review_packet("d", gold, pdf, arms)
    assert {r["identity"][0]["value"] for r in packet} == {"Alpha", "Beta"}
    result = score_pair("d", gold, pdf, arms, {r["id"]: True for r in packet})
    assert result["baseline"]["f1"] == 1
    assert result["baseline"]["gold_populated"] == 4
    assert result["baseline"]["supported"] == 0
    assert result["candidate"]["failed"] and result["candidate"]["fn"] == 4
    report = summarize([result])
    assert report["paired_intervals"]["f1"]["percentile_95"] == [-1, -1]
    assert report["paired_intervals"]["supported_value_yield"]["percentile_95"] == [0, 0]
    assert report["passes_thresholds"] is False


def test_bad_quote_wrong_generation_and_nonexhaustive_fields():
    pdf = source("butterflies")
    gold = {"fields": ["title"], "records": [{"title": "butterfly"}], "exhaustive": False}
    citation = link(pdf, ["title"])
    a = {**pins(pdf), "records": gold["records"], "evidence": [citation], "quoted_support": [
        {"path": citation["path"], "segment": "p1_s0", "quote": "butterfly"}]}
    arms = {"baseline": None, "candidate": a}
    assert review_packet("d", gold, pdf, arms) == []
    pair = score_pair("d", gold, pdf, arms)
    assert pair["candidate"]["invalid_origins"] == 1
    assert pair["candidate"]["f1"] is None and pair["candidate"]["recall"] == 1
    assert summarize([pair])["passes_thresholds"] is None
    a["generation"] = "different"
    with pytest.raises(ValueError, match="pinned source"):
        review_packet("d", gold, pdf, arms)


@pytest.mark.parametrize("fp,supported,passes", [(1, 1, True), (2, 1, False), (1, 0, False)])
def test_registered_bounds_are_inclusive_only_for_value_f1(fp, supported, passes):
    def arm(tp, fp, fn, supported):
        counts = {"tp": tp, "fp": fp, "fn": fn, "exact_cells": int(fp == fn == 0), "cells": 1}
        return {**counts, "fields": {"title": counts}, "supported": supported, "gold_populated": tp + fn}
    baseline = arm(50, 0, 0, 0)
    candidate = arm(49, fp, 1, supported)
    row = {"document": "bounds", "exhaustive": True, "support_basis": "fixture",
           "baseline": baseline, "candidate": candidate}
    assert summarize([row])["passes_thresholds"] is passes


def test_synthetic_supported_yield_uses_located_gold_on_the_same_denominator(tmp_path):
    pytest.importorskip("reportlab", reason="synthetic PDF benchmark dependency group")
    from experiments.synthetic_pdf.generate import expected, generate
    spec = {"id": "scorer-fixture", "template": "article", "seed": 17, "records": 2}
    truth = generate(spec, tmp_path / "corpus")
    annotations = truth["annotations"]
    passages = tuple(Passage(f"p{a['page']}_s{i}", a["page"], i, a["quote"], "Text",
                             tuple(a["bbox_pt"]), "block") for i, a in enumerate(annotations))
    pdf = Evidence("r", "g", "h", "synthetic.pdf", max(p.page for p in passages), passages)
    n = next(i for i, a in enumerate(annotations) if a["path"] == ["document_id"])
    cited = link(pdf, ["document_id"], n)
    artifact = {**pins(pdf), "records": expected(truth, "article"), "evidence": [cited],
                "quoted_support": [{"path": cited["path"], "segment": cited["segment"], "quote": annotations[n]["quote"]}]}
    arms = {"baseline": None, "candidate": artifact}
    pair = score_pair("generated", {"synthetic": truth}, pdf, arms)
    evidence = pair["candidate"]["synthetic"]["evidence"]
    assert evidence["source_valid"] == evidence["supported_claims"] == 1
    assert pair["candidate"]["supported_value_yield"] == 1 / evidence["expected"]
    assert pair["baseline"]["gold_populated"] == pair["candidate"]["gold_populated"]
    assert pair["candidate"]["f1"] == 1 and pair["baseline"]["f1"] == 0
    artifact.pop("quoted_support")
    no_proof = score_pair("generated", {"synthetic": truth}, pdf, arms)["candidate"]
    assert no_proof["f1"] == 1 and no_proof["supported_value_yield"] == 0
    assert no_proof["synthetic"]["evidence"]["predicted"] == 1
