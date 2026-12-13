"""Score one Article routing arm offline against the frozen QASPER cohort."""
from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import mean, median

from experiments.extraction.routing_cohort import INFERENCE_DIGEST, digest, encode
from experiments.extraction.synthesis_review import evaluate, rate
from kei_exp.kie.passages import load


def read(path):
    return json.loads(path.read_bytes())


def citation_precision(excerpts, gold, passages):
    """The union of independently annotated intervals; each nonblank cited character counts once per excerpt."""
    references = defaultdict(list)
    for paragraph in gold["paragraphs"].values():
        for span in paragraph["spans"]:
            references[span["segment"]].append((span["start"], span["end"]))
    hits = supported_chars = all_chars = 0
    for excerpt in excerpts:
        key, start, end = excerpt["segment"], excerpt["start"], excerpt["end"]
        text = passages[key].text
        overlaps = set()
        for left, right in references[key]:
            overlaps.update(i for i in range(max(start, left), min(end, right)) if not text[i].isspace())
        hits += bool(overlaps)
        supported_chars += len(overlaps)
        all_chars += sum(not ch.isspace() for ch in text[start:end])
    return rate(hits, len(excerpts)), rate(supported_chars, all_chars)


def costs(artifact, timing=None):
    calls = artifact["calls"]
    # Budget checks can produce ledger rows for a request the client never submitted.
    charged = [c for c in calls if "complete source was not sent" not in (c.get("error") or "")]
    result = {"ledger_rows": len(calls)}
    for key in ("input_tokens", "output_tokens"):
        counts = [c.get(key) for c in charged]
        if any(n is not None and (type(n) is not int or n < 0) for n in counts):
            raise ValueError(f"invalid reported {key}")
        result[key] = sum(counts) if all(n is not None for n in counts) else None
    wall = artifact.get("benchmark", {}).get("elapsed_seconds")
    if wall is None and timing is not None:
        wall = timing.get("elapsed_seconds")
    if wall is not None and (type(wall) not in (int, float) or not math.isfinite(wall) or wall < 0):
        raise ValueError("invalid end-to-end wall time")
    result["elapsed_seconds"] = wall
    return result


def score_case(source, artifact, gold, case, infer, timing=None):
    qid = case["question_id"]
    if (gold["version"] != 2 or gold["question_id"] != qid or gold["doc_id"] != case["doc_id"]
            or source.run_id != case["doc_id"] or gold["references_sha256"] != case["references_sha256"]
            or infer["question_id"] != qid or infer["doc_id"] != case["doc_id"]):
        raise ValueError(f"paper or reference identity mismatch for {qid}")
    nodes = artifact["schema"]["schemaNodes"]
    if not any(n.get("name") == "answer" and infer["question"] in (n.get("description") or "") for n in nodes):
        raise ValueError(f"artifact does not address the registered question {qid}")
    if len(gold["ballots"]) != case["annotators"]:
        raise ValueError(f"missing annotator for {qid}")
    unanswerable = case["stratum"] == "unanswerable"
    rows, ballots = None, []
    for vote in gold["ballots"]:
        if vote["unanswerable"] != unanswerable:
            raise ValueError(f"inconsistent answerability annotations for {qid}")
        groups = [gold["paragraphs"][p]["spans"] for p in vote["paragraphs"]]
        if any(not group for group in groups):
            raise ValueError(f"{qid}: a reference is unaligned; verify parsing coverage before scoring")
        annotation = {"digest": gold["digest"], "generation": gold["generation"], "claims": [{
            "path": ["records", 0, "answer"], "question": infer["question"], "answerable": not unanswerable, "premises": groups}]}
        packet, report = evaluate(source, artifact, annotation)
        if rows is not None and packet != rows:
            raise ValueError("blind answer and excerpts must be independent of the reference annotator")
        rows = packet
        ballots.append({k: report[k] for k in ("selection_block_recall", "premise_block_recall", "premise_region_recall")})
    excerpts = rows[0]["excerpts"] if rows else []
    precision, chars = citation_precision(excerpts, gold, {p.id: p for p in source.passages})
    bad_call = any(c.get("ok") is False and not c.get("recovered")
                   and "complete source was not sent" not in (c.get("error") or "") for c in artifact["calls"])
    bad_report = any(w["state"] in ("failed", "invalid") for field in artifact.get("premise_collection", {}).get("fields", [])
                     if field["path"] == ["records", 0, "answer"] for w in field["windows"])
    return {"doc_id": case["doc_id"], "question_id": qid, "stratum": case["stratum"],
            "length_band": case["length_band"], "split": case["split"], "unanswerable": unanswerable,
            "answered": bool(rows), "excerpts": len(excerpts), "ballots": ballots,
            "execution_failure_observed": bad_call or bad_report,
            "citation_reference_overlap": precision, "cited_character_overlap": chars,
            "cost": costs(artifact, timing)}


def pooled(rows, key):
    return rate(sum(row[key]["count"] for row in rows), sum(row[key]["total"] for row in rows))


def summary(rows, expected):
    positive = [c for c in rows if not c["unanswerable"]]
    negative = [c for c in rows if c["unanswerable"]]
    report = {"completed": rate(len(rows), expected),
              "abstention_on_unanswerable": rate(sum(not c["answered"] for c in negative), len(negative)),
              "abstention_on_answerable": rate(sum(not c["answered"] for c in positive), len(positive)),
              "citation_reference_overlap": pooled(rows, "citation_reference_overlap"),
              "cited_character_overlap": pooled(rows, "cited_character_overlap"),
              "answers_with_excerpts": rate(sum(bool(c["excerpts"]) for c in rows), sum(c["answered"] for c in rows))}
    report["execution_failures"] = rate(sum(c["execution_failure_observed"] for c in rows), len(rows))
    for label, cases in (("answerable", positive), ("unanswerable", negative)):
        clean = [c for c in cases if not c["execution_failure_observed"]]
        report["abstention_on_" + label + "_without_observed_failure"] = rate(sum(not c["answered"] for c in clean), len(clean))
    for key in ("selection_block_recall", "premise_block_recall", "premise_region_recall"):
        per_doc = []
        for case in positive:
            votes = [vote[key]["rate"] for vote in case["ballots"] if vote[key]["rate"] is not None]
            if votes:
                per_doc.append(mean(votes))
        report[key] = {"question_macro_mean": mean(per_doc) if per_doc else None,
                       "question_coverage": rate(len(per_doc), len(positive)),
                       "pooled_annotated_groups": pooled([vote for case in positive for vote in case["ballots"]], key)}
    report["cost"] = {}
    for key in ("elapsed_seconds", "input_tokens", "output_tokens"):
        known = sorted(row["cost"][key] for row in rows if row["cost"][key] is not None)
        report["cost"][key] = {"coverage": rate(len(known), len(rows)), "sum": sum(known) if known else None,
                               "median": median(known) if known else None,
                               "p95_nearest_rank": known[math.ceil(0.95 * len(known)) - 1] if known else None}
    return report


def score(root, predictions, split):
    manifest = read(root / "manifest.json")
    frozen = read(Path(__file__).with_name("routing-cohort-manifest.json"))
    if manifest != frozen:
        raise ValueError("manifest differs from the frozen cohort")
    cases = [case for case in manifest["cases"] if split == "all" or case["split"] == split]
    inference_input = read(root / "inference.json")
    if digest(encode(inference_input)) != INFERENCE_DIGEST:
        raise ValueError("inference questions differ from the frozen cohort")
    inputs = {c["question_id"]: c for c in inference_input["cases"]}
    pins = read(root / "alignment-pins.json")
    registry_path = predictions / "study.json"
    registration = read(registry_path) if registry_path.is_file() else None
    rows, missing = [], []
    for case in cases:
        qid = case["question_id"]
        infer = inputs[qid]
        if infer["run"] != "runs/" + case["doc_id"] or infer["split"] != case["split"]:
            raise ValueError(f"mismatched paper or split for {qid}")
        artifact = predictions / f"{qid}.json"
        if not artifact.is_file():
            missing.append(qid)
            continue
        ballots = read(root / "gold" / f"{qid}.source.json")
        gold = read(root / "gold" / f"{qid}.aligned.json")
        pin = pins[qid]
        if (digest(encode(gold)) != pin["aligned_sha256"] or gold["generation"] != pin["generation"]
                or gold["digest"] != pin["digest"]):
            raise ValueError(f"aligned reference differs from verified canonical generation for {qid}")
        expected = [{"unanswerable": b["unanswerable"], "paragraphs": [digest(p.encode()) for p in b["evidence"]]}
                    for b in ballots]
        if digest(encode(ballots)) != case["references_sha256"] or expected != gold["ballots"]:
            raise ValueError(f"reference ballots changed for {qid}")
        sidecar = predictions / f"{qid}.timing.json"
        prediction = read(artifact)
        receipt = prediction.get("benchmark", {}).get("inputs")
        if registration is not None or receipt is not None:
            expected_receipt = {**(registration or {}), "question_id": qid, "doc_id": case["doc_id"],
                                "generation": gold["generation"], "digest": gold["digest"]}
            if registration is None or receipt != expected_receipt:
                raise ValueError(f"{qid}: prediction differs from its registered arm or generation")
        rows.append(score_case(load(root / infer["run"]), prediction, gold, case, infer,
                               read(sidecar) if sidecar.exists() else None))
    groups = sorted({(c["stratum"], c["length_band"]) for c in cases})
    return {"selection": split, "summary": summary(rows, len(cases)), "by_stratum": {
        f"{kind}_{band}": summary([r for r in rows if (r["stratum"], r["length_band"]) == (kind, band)],
                                  sum((c["stratum"], c["length_band"]) == (kind, band) for c in cases))
        for kind, band in groups}, "missing_artifacts": missing, "cases": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("predictions", type=Path, help="directory with <question_id>.json artifacts from one arm")
    parser.add_argument("--split", choices=("dev", "holdout", "all"), required=True)
    args = parser.parse_args()
    print(json.dumps(score(args.root, args.predictions, args.split), indent=2, allow_nan=False))
