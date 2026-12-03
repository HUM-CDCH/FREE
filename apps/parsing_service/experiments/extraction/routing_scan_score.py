"""Reproduce the registered all-case and per-split metrics after all predictions have been written."""
import argparse
import json
import re
from pathlib import Path
from statistics import median

from experiments.extraction.manifest import read, write_new
from experiments.extraction.routing_cohort import digest, encode
from experiments.extraction.routing_scans import INFERENCE_DIGEST
from experiments.extraction.routing_scan_retrieval import exact as norm
from experiments.extraction.routing_scan_extract import project_ocr


def iou(a, b):
    if a is None:
        return None
    width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    height = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    area_a = (a[2] - a[0]) * (a[3] - a[1])
    area_b = (b[2] - b[0]) * (b[3] - b[1])
    return width * height / (area_a + area_b - width * height)


def word_rectangle(link, lines):
    spans = (link.get("location") or {}).get("spans") or link.get("context") or []
    boxes = []
    for span in spans:
        index = int(re.fullmatch(r"p1_s(\d+)", span["segment"])[1])
        line = lines[index]
        if not 0 <= span["start"] < span["end"] <= len(line["text"]):
            raise ValueError("span outside the materialized OCR")
        start = 0
        for word in line["words"]:
            end = start + len(word["text"])
            if max(start, span["start"]) < min(end, span["end"]):
                boxes.append(word["box"])
            start = end + 1
    if boxes:
        left, top, right, bottom = zip(*boxes)
        return min(left), min(top), max(right), max(bottom)
    return None


def score(case, study, predictions, pin):
    id_ = case["question_id"]
    out = read(predictions / (id_ + ".json"))
    ocr = read(study / case["ocr"])
    gold = read(study / "gold" / (id_ + ".json"))
    if (case["doc_id"] != out["doc_id"] or case["doc_id"] != ocr["doc_id"] or id_ != out["question_id"]
            or out["split"] != case["split"] or digest(encode(gold)) != pin["gold_sha256"]
            or out["document_digest"] != project_ocr(ocr).digest):
        raise ValueError(f"{id_}: OCR, annotation or prediction identity mismatch")
    artifact = out.get("artifact", {})
    vals = artifact.get("records", [])
    value = vals[0].get("value") if vals else None
    assert value is None or isinstance(value, str)
    target = gold["value"]
    assert isinstance(target, str) and target.strip()
    value = value or ""
    answered = bool(value.strip())
    links = [r for r in artifact.get("evidence", []) if r["path"] == ["records", 0, "value"]]
    assert len(links) <= 1
    link = links[0] if links else {}
    if not answered:
        assert not links
    primary = iou(link.get("bbox_pt"), gold["answer_box"])
    refit = iou(word_rectangle(link, ocr["lines"]), gold["answer_box"])
    exact = answered and norm(value) == norm(target)
    calls = out["calls"]
    assert all(c["usage"]["prompt_tokens_details"]["cached_tokens"] == 0 for c in calls if c["status"] == 200)
    tin = sum(c["usage"].get("prompt_tokens", 0) for c in calls)
    tout = sum(c["usage"].get("completion_tokens", 0) for c in calls)
    if artifact:
        assert artifact["tokens"] == {"input": tin, "output": tout}
    box_hit, word_hit = (primary or 0) >= 0.5, (refit or 0) >= 0.5
    return {"qid": id_, "split": case["split"], "strict": answered and value == target, "exact": exact,
            "answered": answered, "abstain": not answered and "error" not in out, "error": "error" in out,
            "linked": bool(links), "box": primary, "refit": refit, "box_pass": box_hit, "refit_pass": word_hit,
            "joint": exact and box_hit, "joint_refit": exact and word_hit,
            "ocr_contiguous": norm(target) in norm(" ".join(line["text"] for line in ocr["lines"])),
            "input": tin, "output": tout, "calls": len(calls), "seconds": out["seconds"],
            "http_seconds": sum(c["seconds"] for c in calls), "ocr_seconds": ocr["elapsed_seconds"]}


def aggregate(rows):
    countkeys = ("answered", "abstain", "error", "strict", "exact", "linked", "box_pass", "refit_pass",
                 "joint", "joint_refit", "ocr_contiguous")
    result = {"n": len(rows), "counts": {k: sum(r[k] for r in rows) for k in countkeys}}
    for k in ("input", "output", "calls", "seconds", "http_seconds", "ocr_seconds"):
        vals = [r[k] for r in rows]
        result[k] = {"total": sum(vals), "median": median(vals), "mean": sum(vals) / len(vals), "max": max(vals)}
    for k in ("box", "refit"):
        vals = [r[k] for r in rows if r[k] is not None]
        result[k] = {"available": len(vals), "median": median(vals) if vals else None}
    result["exact_by_ocr_presence"] = {}
    for present in (False, True):
        subset = [r for r in rows if r["ocr_contiguous"] == present]
        result["exact_by_ocr_presence"][str(present)] = {"count": sum(r["exact"] for r in subset), "total": len(subset)}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("study", type=Path, help="frozen OCR study containing inference and gold")
    parser.add_argument("predictions", type=Path, help="private folder of completed case predictions")
    parser.add_argument("output", type=Path, help="new aggregate metrics JSON file")
    args = parser.parse_args()
    registration = read(args.study / "inference.json")
    if digest(encode(registration)) != INFERENCE_DIGEST:
        parser.error("registered questions differ from the frozen cohort")
    pins = {r["question_id"]: r for r in read(Path(__file__).with_name("routing-scans-manifest.json"))["cases"]}
    cases = registration["cases"]
    if len(cases) != len(list(args.predictions.glob("*.json"))):
        parser.error("expected one completed prediction for every form")
    rows = [score(case, args.study, args.predictions, pins[case["question_id"]]) for case in cases]
    result = {"all": aggregate(rows)}
    for split in sorted({r["split"] for r in rows}):
        result[split] = aggregate([r for r in rows if r["split"] == split])
    write_new(args.output, result)
    print(json.dumps(result["all"], indent=2))


if __name__ == "__main__":
    main()
