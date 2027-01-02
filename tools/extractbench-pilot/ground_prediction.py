"""Replay a single development prediction against its cited PDF pages without a model."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import re
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

import pypdfium2

from grounding_match import eligible, locate
from grounding_words import Word, native, ocr


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def decode(raw):
    def unique(pairs):
        obj = dict(pairs)
        if len(pairs) != len(obj):
            raise ValueError("Duplicate JSON key")
        return obj

    data = json.loads(raw, object_pairs_hook=unique)
    encode(data)  # Reject non-finite numbers, including overflow.
    return data


def seconds(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("Invalid elapsed time")
    return value


@dataclass(frozen=True)
class Parent:
    info: dict
    prediction: dict
    key: str
    metadata_digest: str
    duration: float
    limit: float
    visual: bool


def load_parent(folder, pdf, schema, expected):
    """The visual pilot seals canonical JSON. The service pilot hashes only its inputs."""
    visual, classic = folder / "sealed.json", folder / "run.json"
    sealed = visual.is_file()
    if sealed == classic.is_file():
        raise ValueError("Expected one parent run")
    metadata = (visual if sealed else classic).read_bytes()
    info = decode(metadata)
    case = str(info.get("case", "")).lower()
    if ("holdout" in case or "_hold_" in case or info.get("freeze_verified", False) is not False
            or info.get("freeze_sha256") is not None or info.get("frozen", False) is not False):
        raise ValueError("Development predictions only")
    if info["status"] not in ("complete", "partial") or "prior" in info:
        raise ValueError("Expected a complete or partial first-stage prediction")
    if sealed:
        if type(info["id"]) is not int or info["id"] < 0:
            raise ValueError("Invalid visual identifier")
        if info["x"] != digest(pdf) or info["schema"] != digest(schema):
            raise ValueError("Different PDF or schema")
        key = info["key"]
        if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key):
            raise ValueError("Invalid sealed prediction key")
        with gzip.open(folder / f"{key}.json.gz") as stream:
            prediction = decode(stream.read())
        if digest(encode(prediction)) != key or (expected is not None and expected != key):
            raise ValueError("Prediction digest mismatch")
        duration = seconds(info["duration"])
        limit = 1800
    else:
        if info.get("freeze_verified") is not False or not isinstance(info.get("case"), str) or not case:
            raise ValueError("Expected an unfrozen pilot run")
        if (info["pdf_sha256"] != digest(pdf) or info["schema_file_sha256"] != digest(schema)
                or info["schema_sha256"] != digest(encode(decode(schema)))):
            raise ValueError("Different PDF or schema")
        raw = (folder / "prediction.json").read_bytes()
        key = digest(raw)
        if expected is None or expected != key:
            raise ValueError("Pass the original prediction.json SHA-256 with --prediction-sha256")
        prediction = decode(raw)
        duration = seconds(info["total_seconds"])
        limit = min(1800, seconds(info["limit_seconds"]))
    return Parent(info, prediction, key, digest(metadata), duration, limit, sealed)


def scalars(value, path=""):
    if isinstance(value, dict):
        for key, child in value.items():
            if not key or re.search(r"[.\[\]]", key):
                raise ValueError("Ambiguous projected path")
            yield from scalars(child, f"{path}.{key}" if path else key)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from scalars(child, f"{path}[{index}]")
    else:
        yield path, value


def validate(prediction, pages):
    values = dict(scalars(prediction["extracted_data"]))
    if not isinstance(prediction["field_citations"], list):
        raise ValueError("Expected a citation list")
    for ref in prediction["field_citations"]:
        if (not isinstance(ref, dict) or not isinstance(ref.get("field_path"), str) or ref["field_path"] not in values
                or type(ref.get("page")) is not int or not 1 <= ref["page"] <= pages):
            raise ValueError("Unknown leaf or invalid physical page")
        box = ref.get("bbox")
        if box is None:
            continue
        if not isinstance(box, list) or len(box) != 4 or any(type(v) not in (int, float) for v in box):
            raise ValueError("Invalid box")
        x, y, w, h = box
        if not (min(x, y) >= 0 and min(w, h) > 0 and x + w <= 1.0000001 and y + h <= 1.0000001):
            raise ValueError("Box outside page")
    return values


def verify(before, after, pages):
    """Allow only changing an empty box on an existing citation."""
    validate(after, pages)
    restored = []
    for old, new in zip(before["field_citations"], after["field_citations"], strict=True):
        ref = dict(new)
        if old.get("bbox") is None:
            ref.pop("bbox", None)
            if "bbox" in old:
                ref["bbox"] = None
        restored.append(ref)
    if encode(after | {"field_citations": restored}) != encode(before):
        raise ValueError("Changed the parent prediction")


def check_time(deadline):
    if time.monotonic() >= deadline:
        raise TimeoutError("Document budget exhausted")


def annotate(pdf, prediction, deadline, *, use_ocr=False):
    values = validate(prediction, len(pdf))
    citations = [dict(ref) for ref in prediction["field_citations"]]
    methods = ["existing" if ref.get("bbox") is not None else "unresolved" for ref in citations]
    groups = defaultdict(dict)
    anchors = defaultdict(dict)
    counts = Counter((r["page"], r["field_path"]) for r in citations)
    for i, ref in enumerate(citations):
        page, key = ref["page"], ref["field_path"]
        if counts[page, key] > 1:
            continue  # Multiple regions may belong to one value. Never collapse them.
        if ref.get("bbox") is not None:
            x, y, w, h = ref["bbox"]
            anchors[page][key] = Word("", x, y, x + w, y + h)
        elif eligible(key, values[key]):
            groups[page][key] = i

    for page_no, fields in groups.items():
        check_time(deadline)
        page = pdf[page_no - 1]
        try:
            targets = {key: values[key] for key in fields}
            hits, absent = locate(targets, native(page), anchors[page_no])
            for key, word in hits.items():
                citations[fields[key]]["bbox"] = word.box
                methods[fields[key]] = "pdf"
            if use_ocr and absent:
                check_time(deadline)
                # OCR missing text only. Never resolve a tie by losing one printing to OCR.
                extra, _ = locate({k: targets[k] for k in absent}, ocr(page, deadline), anchors[page_no] | hits)
                for key, word in extra.items():
                    citations[fields[key]]["bbox"] = word.box
                    methods[fields[key]] = "rapidocr"
        finally:
            page.close()
    result = prediction | {"field_citations": citations}
    verify(prediction, result, len(pdf))
    return result, methods


def replay(document, folder, output, *, expected=None, use_ocr=False):
    start = time.monotonic()
    for path in (document, folder, output):
        if any(part.lower() == "holdout" for p in (path, path.resolve()) for part in p.parts):
            raise ValueError("Development predictions only")
    if any(output.resolve().is_relative_to(root.resolve()) for root in (folder, document)):
        raise ValueError("Keep the output separate from both inputs")
    if output.exists():
        raise FileExistsError("Choose a fresh output directory")
    pdf = (document / "input.pdf").read_bytes()
    schema = (document / "schema.json").read_bytes()
    parent = load_parent(folder, pdf, schema, expected)
    deadline = start + (parent.limit - parent.duration)
    check_time(deadline)
    with pypdfium2.PdfDocument(pdf) as pages:
        result, methods = annotate(pages, parent.prediction, deadline, use_ocr=use_ocr)
    serialized = encode(result)
    check_time(deadline)
    output.mkdir(mode=0o700)
    output_key = digest(serialized)
    visual = parent.visual
    filename = f"{output_key}.json.gz" if visual else "prediction.json"
    payload = output / "prediction.pending"
    if visual:
        with gzip.open(payload, "xb") as file:
            file.write(serialized)
    else:
        payload.write_bytes(serialized)
    with gzip.open(output / "evidence.json.gz", "xb") as file:
        file.write(encode(methods))
    delta = time.monotonic() - start
    check_time(deadline)
    audit = dict(prior=parent.key, key=output_key, sources=dict(Counter(methods)),
                 parent_sha256=parent.metadata_digest, methods=["rapidocr"] if use_ocr else [],
                 ground_seconds=delta, duration=parent.duration + delta)
    if visual:
        name = "sealed.json"
        # Preserve the extraction provenance. Earlier evidence statistics belong to the parent.
        fields = ("id", "status", "x", "schema", "model", "calls", "omissions", "layout_only", "cell_ocr")
        metadata = {k: parent.info[k] for k in fields if k in parent.info} | audit
    else:
        name = "grounding.json"
        metadata = audit | {"status": parent.info["status"], "pdf_sha256": digest(pdf),
                            "schema_file_sha256": digest(schema)}
    pending = output / "pending.json"
    pending.write_bytes(encode(metadata))
    check_time(deadline)
    payload.rename(output / filename)
    pending.rename(output / name)
    return audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--document", type=Path, required=True, help="Blind directory with input.pdf and schema.json")
    parser.add_argument("--input", type=Path, required=True, help="One pilot case with run.json or sealed.json")
    parser.add_argument("--prediction-sha256", help="Original prediction.json digest, required for run.json")
    parser.add_argument("--output", type=Path, required=True, help="A fresh directory outside both inputs")
    parser.add_argument("--ocr", action="store_true", help="Use local RapidOCR on CPU for missing text")
    args = parser.parse_args()
    os.umask(0o077)
    audit = replay(args.document, args.input, args.output, expected=args.prediction_sha256, use_ocr=args.ocr)
    print(json.dumps(audit["sources"]))


if __name__ == "__main__":
    main()
