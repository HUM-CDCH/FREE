"""Independently align reference paragraphs to one verified canonical generation per paper."""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

from experiments.extraction.routing_cohort import digest, encode, paper_blocks, write_json
from kei_exp.kie.extract.locate import normalise
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.passages import load
from kei_exp.pagefile import load_result


def compact_view(passages):
    """Keep the original address of each retained Unicode code point."""
    text, origins = [], []
    for p in passages:
        view = normalise(p.text)
        for char, (start, end) in zip(view.text, view.ranges):
            if not char.isspace():
                text.append(char)
                origins.append((p.id, start, end))
    return "".join(text), origins


def unique_range(haystack, needle):
    start = haystack.find(needle)
    if start < 0 or haystack.find(needle, start + 1) >= 0:
        return None
    return start, start + len(needle)


def slices(origins):
    spans = []
    for segment, start, end in origins:
        if spans and spans[-1]["segment"] == segment:
            spans[-1]["end"] = end
        else:
            spans.append({"segment": segment, "start": start, "end": end})
    return spans


QUOTE_FORMS = str.maketrans({ch: "'" for ch in "“”‘’\""})

def unique_fragments(needle, haystack, official, origins, width=24):
    """Only take verbatim pieces with a unique location in both the official and parsed full text."""
    covered, selected = set(), set()
    for offset in range(len(needle) - width + 1):
        key = needle[offset:offset + width]
        if sum(ch.isalnum() for ch in key) < width // 2:
            continue
        hit = unique_range(haystack, key)
        if hit is None or unique_range(official, key) is None:
            continue
        covered.update(range(offset, offset + width))
        selected.update(range(*hit))
    ratio = len(covered) / len(needle)
    if len(covered) < 96 or ratio < 0.25:
        return "unaligned", [], 0.0
    runs = []
    for pos in sorted(selected):
        if runs and runs[-1][1] == pos:
            runs[-1][1] = pos + 1
        else:
            runs.append([pos, pos + 1])
    spans = [s for left, right in runs for s in slices(origins[left:right])]
    return ("unique_fragments" if ratio >= 0.90 else "partial_unique_fragments"), spans, ratio


def align(paragraph, tools, compact, official):
    result = tools.grep(paragraph)
    if len(result["matches"]) == 1 and result["nextCursor"] is None:
        return "exact_normalized", [{k: s[k] for k in ("segment", "start", "end")} for s in result["matches"][0]["spans"]], 1.0
    if result["matches"]:
        return "ambiguous", [], 0.0
    needle = "".join(normalise(paragraph).text.split())
    haystack, origins = compact
    bounds = unique_range(haystack, needle)
    if bounds:
        start, end = bounds
        return "exact_without_whitespace", slices(origins[start:end]), 1.0
    needle, haystack = needle.translate(QUOTE_FORMS), haystack.translate(QUOTE_FORMS)
    bounds = unique_range(haystack, needle)
    if bounds:
        return "exact_typographic_quotes", slices(origins[bounds[0]:bounds[1]]), 1.0
    return unique_fragments(needle, haystack, official, origins)


def annotate(root, case):
    doc_id, qid = case["doc_id"], case["question_id"]
    run_root = root / "runs" / doc_id
    source = load(run_root)
    paper = json.loads((run_root / "paper.json").read_bytes())
    original = json.loads((root / "gold" / f"{qid}.source.json").read_bytes())
    if digest(encode(paper)) != case["source_sha256"] or digest(encode(original)) != case["references_sha256"]:
        raise ValueError(f"{qid}: paper or reference ballots differ from the frozen source")
    paragraphs = [text for tag, text in paper_blocks(paper) if tag == "p"]
    expected = sorted({p for vote in original for p in vote["evidence"]})
    tools = SourceTools(source)
    compact = compact_view(source.passages) if expected else None
    official = "\x00".join("".join(normalise(v).text.split()).translate(QUOTE_FORMS) for _, v in paper_blocks(paper))
    mapping = {}
    for paragraph in expected:
        if paragraphs.count(paragraph) != 1:
            raise ValueError(f"{qid}: a reference is not unique in the official paper")
        method, spans, coverage = align(paragraph, tools, compact, official)
        mapping[digest(paragraph.encode())] = {"method": method, "spans": spans, "normalized_character_coverage": coverage}
    ballots = [{"unanswerable": vote["unanswerable"], "paragraphs": [digest(p.encode()) for p in vote["evidence"]]}
               for vote in original]
    aligned = {"version": 2, "doc_id": doc_id, "question_id": qid, "generation": source.generation,
               "digest": source.digest, "references_sha256": case["references_sha256"],
               "ballots": ballots, "paragraphs": mapping}
    write_json(root / "gold" / f"{qid}.aligned.json", aligned)
    return aligned


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--ready-only", action="store_true", help="align only conversions already published")
    args = parser.parse_args()
    cases = json.loads((args.root / "manifest.json").read_bytes())["cases"]
    methods, docs, total, located = Counter(), 0, 0, 0
    pins, character_coverage = {}, []
    for case in cases:
        if args.ready_only and not (args.root / "runs" / case["doc_id"] / "result" / "result.json").exists():
            continue
        run = args.root / "runs" / case["doc_id"]
        pdf_hash = digest((run / "input.pdf").read_bytes())
        loaded = load_result(run / "result", source_sha256=pdf_hash, transcriber="native", require_complete=True)
        gold = annotate(args.root, case)
        pins[case["question_id"]] = {"generation": loaded.manifest.generation, "digest": loaded.manifest.digest,
                                     "pdf_sha256": pdf_hash, "aligned_sha256": digest(encode(gold)),
                                     "reflowed_pages": loaded.manifest.page_count}
        character_coverage.extend(p["normalized_character_coverage"] for p in gold["paragraphs"].values())
        methods.update(ref["method"] for ref in gold["paragraphs"].values())
        for ballot in gold["ballots"]:
            total += len(ballot["paragraphs"])
            located += sum(bool(gold["paragraphs"][p]["spans"]) for p in ballot["paragraphs"])
        docs += 1
    report = {"documents": docs, "aligned_annotated_paragraphs": located, "all_annotated_paragraphs": total,
              "unique_paragraph_methods": methods, "minimum_normalized_character_coverage": min(character_coverage, default=None)}
    if docs == len(cases):
        write_json(args.root / "alignment-pins.json", pins)
        write_json(args.root / "alignment-summary.json", report)
    print(json.dumps(report, indent=2))
