"""Freeze a reproducible document-stratified QASPER cohort from the local official test archive."""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import tarfile
from collections import defaultdict
from pathlib import Path

ARCHIVE_SHA256 = "72a52a41193e2838b8074f80ac074b94f956b84886c36a61c58a7df4171bdd72"
INFERENCE_DIGEST = "f11e19f3e5d2e33c9056ac8bfdeec298b23489b9ff277c2dee87458bc7871dd5"
SEED = "free-routing-qasper-v1"
EXCLUDED = {"1911.04474"}  # previously used for protocol development


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def rank(*ids):
    return digest(encode([SEED, *ids]))


def write_json(path, data):
    raw = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8") + b"\n"
    if path.exists() and path.read_bytes() != raw:
        raise ValueError(f"refusing to overwrite different frozen data: {path}")
    if not path.exists():
        path.write_bytes(raw)


def paper_blocks(paper):
    yield "h1", paper["title"]
    yield "p", paper["abstract"]
    for section in paper["full_text"]:
        if section["section_name"]:
            yield "h2", section["section_name"]
        for paragraph in section["paragraphs"]:
            if paragraph.strip():
                yield "p", paragraph
    if paper["figures_and_tables"]:
        yield "h2", "Figure and table captions"
        for item in paper["figures_and_tables"]:
            if item.get("caption"):
                yield "p", item["caption"]


def stratum(question, text):
    votes = [a["answer"] for a in question["answers"]]
    if len(votes) < 2:
        return None
    if all(v["unanswerable"] and not v["evidence"] for v in votes):
        return "unanswerable"
    if any(v["unanswerable"] or not v["evidence"] for v in votes):
        return None
    groups = [set(v["evidence"]) for v in votes]
    if any(text.count(e) != 1 for group in groups for e in group):
        return None
    if all(len(group) == 1 for group in groups):
        return "single"
    if all(len(group) >= 2 for group in groups):
        return "multiple"
    return None


def select(corpus):
    candidates = defaultdict(list)
    for doc_id, paper in corpus.items():
        if doc_id in EXCLUDED:
            continue
        blocks = list(paper_blocks(paper))
        words = sum(len(v.split()) for _, v in blocks)
        evidence_text = [v for tag, v in blocks if tag == "p"]
        for q in paper["qas"]:
            kind = stratum(q, evidence_text)
            if kind:
                band = "short" if words < 3500 else "long"
                candidates[(kind, band)].append((doc_id, q["question_id"], words))
    if len(candidates) != 6:
        raise ValueError("the official corpus must supply all six strata")
    selected, seen = [], set()
    for (kind, band), choices in sorted(candidates.items(), key=lambda item: (len(item[1]), item[0])):
        count = 0
        for doc, q, words in sorted(choices, key=lambda x: rank("sample", *x[:2])):
            if doc in seen:
                continue
            seen.add(doc)
            selected.append(dict(doc_id=doc, question_id=q, stratum=kind, length_band=band, words=words,
                                 split="dev" if count < 2 else "holdout"))
            count += 1
            if count == 5:
                break
        if count != 5:
            raise ValueError(f"insufficient distinct papers for {kind} {band}")
    return sorted(selected, key=lambda c: (c["split"], rank("order", c["question_id"])))


def render_pdf(blocks, destination):
    import pymupdf as fitz
    body = "\n".join(f"<{tag}>{html.escape(value)}</{tag}>" for tag, value in blocks)
    page = fitz.paper_rect("a4")
    story = fitz.Story(html=body, user_css="body { font-family: sans-serif; font-size: 10pt; } p { margin-bottom: 10pt; }", em=10)
    pdf = story.write_with_links(lambda *_: (page, page + (42, 42, -42, -42), None))
    pdf.save(destination, no_new_id=True)


def freeze(archive, output):
    if digest(archive.read_bytes()) != ARCHIVE_SHA256:
        raise ValueError("expected the official QASPER v0.3 test archive")
    with tarfile.open(archive) as source:
        corpus = json.load(source.extractfile("qasper-test-v0.3.json"))
    cases = select(corpus)
    output.mkdir(parents=True, exist_ok=True)
    (output / "gold").mkdir(exist_ok=True)
    inference = []
    for case in cases:
        doc_id, qid = case["doc_id"], case["question_id"]
        paper = corpus[doc_id]
        question = next(q for q in paper["qas"] if q["question_id"] == qid)
        answers = question["answers"]
        if any(len({a[key] for a in answers}) != len(answers) for key in ("worker_id", "annotation_id")):
            raise ValueError(f"{qid}: reference ballots must come from distinct workers")
        body = {k: v for k, v in paper.items() if k != "qas"}
        labels = [{"unanswerable": a["answer"]["unanswerable"], "evidence": list(dict.fromkeys(a["answer"]["evidence"]))}
                  for a in question["answers"]]
        case.update(source_sha256=digest(encode(body)), references_sha256=digest(encode(labels)), annotators=len(labels))
        run_path = f"runs/{doc_id}"
        root = output / run_path
        root.mkdir(parents=True, exist_ok=True)
        write_json(root / "paper.json", body)
        write_json(output / "gold" / f"{qid}.source.json", labels)
        inference.append(dict(doc_id=doc_id, question_id=qid, question=question["question"], split=case["split"], run=run_path))
    write_json(output / "manifest.json", {"version": 1, "seed": SEED, "archive_sha256": ARCHIVE_SHA256, "cases": cases})
    inference_input = {"version": 1, "cases": inference}
    if digest(encode(inference_input)) != INFERENCE_DIGEST:
        raise ValueError("the inference inputs differ from the frozen cohort")
    write_json(output / "inference.json", inference_input)
    for case in inference:
        root = output / case["run"]
        if not (root / "input.pdf").exists():
            render_pdf(paper_blocks(corpus[case["doc_id"]]), root / "input.pdf")
    return cases


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(f"Frozen {len(freeze(args.archive, args.output))} cases.")
