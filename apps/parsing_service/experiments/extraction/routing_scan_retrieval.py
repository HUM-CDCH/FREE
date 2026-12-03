"""Evaluate deterministic OCR retrieval on the frozen positive XFUND fields."""
from __future__ import annotations

import argparse
import json
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

from experiments.extraction.routing_cohort import digest, encode
from experiments.extraction.routing_scans import INFERENCE_DIGEST, normalized, parse_tsv


def exact(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def contains_center(outer, inner):
    x, y = (inner[0] + inner[2]) / 2, (inner[1] + inner[3]) / 2
    return outer[0] <= x < outer[2] and outer[1] <= y < outer[3]


def bbox(words):
    xs, ys, xe, ye = zip(*(w["box"] for w in words))
    return min(xs), min(ys), max(xe), max(ye)


def retrieve(label, page):
    """Match the label to observed OCR words and rank at most five nearby word groups. No annotation input."""
    query = normalized(label)
    width = len(query.split())
    if not width:
        return None, []
    best = None
    for i, line in enumerate(page["lines"]):
        words = line["words"]
        for n in range(max(1, width - 1), min(len(words), width + 1) + 1):
            for start in range(len(words) - n + 1):
                phrase = normalized(" ".join(w["text"] for w in words[start:start+n]))
                score = SequenceMatcher(None, query, phrase, autojunk=False).ratio()
                # Exact length, earlier read order, then shortest span settle ties.
                key = score, -abs(n-width), -i, -start, -n
                if best is None or key > best[0]:
                    best = key, i, start, start + n
    if best is None or best[0][0] < 0.60:
        return None, []
    _, index, start, stop = best
    line = page["lines"][index]
    anchor = bbox(line["words"][start:stop])
    x0, y0, x1, y1 = anchor
    w, h = page["image_width"], page["image_height"]
    candidates = []
    tail = line["words"][stop:]
    if tail:
        candidates.append(((0, 0), tail))
    for j, other in enumerate(page["lines"]):
        if j == index:
            continue
        a, b, _, d = other["box"]
        if a >= x1 and min(y1, d) > max(y0, b):
            candidates.append(((1, (a-x1)/w), other["words"]))
        elif b >= y0 and d > y1:
            candidates.append(((2, (b-y0)/h + abs(a-x0)/w), other["words"]))
    return anchor, [words for _, words in sorted(candidates, key=lambda p:p[0])[:5]]


def review(input_case, page, gold):
    if (input_case["doc_id"] != page["doc_id"] or gold["doc_id"] != page["doc_id"]
            or input_case["question_id"] != gold["question_id"]):
        raise ValueError("the raster, registered field and annotation are not from the same case")
    anchor, candidates = retrieve(input_case["field_label"], page)
    observed = [w for line in page["lines"] for w in line["words"]]
    def in_box(rect):
        return [w for w in observed if contains_center(rect, w["box"])]
    def joined(words):
        return " ".join(w["text"] for w in words)
    value = exact(gold["value"])
    inside_answer = in_box(gold["answer_box"])
    inside_question = in_box(gold["question_box"])
    word_count = word_hits = 0
    for word in gold["answer_words"]:
        if not exact(word["text"]):
            continue
        word_count += 1
        word_hits += exact(joined(in_box(word["box"]))) == exact(word["text"])
    hits = [any(contains_center(gold["answer_box"], w["box"]) for w in c) for c in candidates]
    return {"doc_id": page["doc_id"], "split": input_case["split"], "case_count": 1,
            "ocr_lines": len(page["lines"]), "ocr_words": len(observed), "ocr_seconds": page["elapsed_seconds"],
            "key_box_has_ocr": bool(inside_question), "answer_box_has_ocr": bool(inside_answer),
            "verbatim_key_in_box": exact(joined(inside_question)) == exact(input_case["field_label"]),
            "verbatim_value_in_box": exact(joined(inside_answer)) == value,
            "reference_answer_words": word_count, "exact_reference_answer_words": word_hits,
            "lexical_key_in_reference_box": bool(anchor and contains_center(gold["question_box"], anchor)),
            "retrieval_top1_box_hit": any(hits[:1]), "retrieval_top5_box_hit": any(hits),
            "retrieval_top1_value_exact": bool(candidates and exact(joined(candidates[0])) == value)}


def evaluate(root):
    manifest_data = json.loads((root / "manifest.json").read_bytes())
    if manifest_data != json.loads(Path(__file__).with_name("routing-scans-manifest.json").read_bytes()):
        raise ValueError("the manifest differs from the frozen public cohort")
    manifest = manifest_data["cases"]
    pins = {c["question_id"]: c for c in manifest}
    inference = json.loads((root / "inference.json").read_bytes())
    if digest(encode(inference)) != INFERENCE_DIGEST:
        raise ValueError("the registered questions changed")
    cases = inference["cases"]
    if len(cases) != 30 or len(pins) != 30 or len({c["question_id"] for c in cases}) != 30:
        raise ValueError("expected the frozen cohort of 30 different scanned forms")
    rows = []
    for case in cases:
        key = case["question_id"]
        pin = pins[key]
        gold = json.loads((root / "gold" / (key + ".json")).read_bytes())
        page = json.loads((root / case["ocr"]).read_bytes())
        observed_size, observed_lines = parse_tsv((root / "ocr" / (case["doc_id"] + ".tsv")).read_text(encoding="utf-8"))
        if observed_size != (page["image_width"], page["image_height"]) or observed_lines != page["lines"]:
            raise ValueError("cached OCR lines disagree with the source TSV")
        if (pin["doc_id"] != case["doc_id"] or pin["split"] != case["split"]
                or digest(encode(gold)) != pin["gold_sha256"] or page["ocr_settings"]["image_sha256"] != pin["image_sha256"]):
            raise ValueError("source or reference pin mismatch")
        rows.append(review(case, page, gold))
    counts = {}
    for split in ("dev", "holdout", "all"):
        selected = [r for r in rows if split == "all" or r["split"] == split]
        counts[split] = {k: sum(r[k] for r in selected) for k in rows[0] if k not in ("doc_id", "split")}
    return {"counts": counts, "cases": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.root), indent=2, allow_nan=False))
