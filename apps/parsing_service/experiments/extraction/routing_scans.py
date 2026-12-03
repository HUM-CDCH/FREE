"""Freeze and OCR 30 physically scanned Italian XFUND forms using only local CPU Tesseract."""
from __future__ import annotations

import argparse
import csv
import io
import json
import os
import re
import subprocess
import time
import unicodedata
import urllib.request
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from experiments.extraction.routing_cohort import digest, encode, write_json

RELEASE = "https://github.com/doc-analysis/XFUND/releases/download/v1.0/"
LANG_URL = "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/ita.traineddata"
HASHES = {"it.val.json": "3a3d505790607b7cf3e2c581c29ba317abec9a4059f04f378cbb8c3fba47bb7a",
          "it.val.zip": "4e2232d9abb562bbd2b394cf8a2932ceda20f7402eeb61a7ef65859bbead9d16",
          "ita.traineddata": "b8f89e1e785118dac4d51ae042c029a64edb5c3ee42ef73027a6d412748d8827"}
INFERENCE_DIGEST = "b800a8a0bc8777e059c4267c5ee4c4b577edd677783b531a7dd450653a120a47"
SEED = "free-xfund-it-scans-v1"


def rank(*ids):
    return digest(encode([SEED, *ids]))


def normalized(text):
    return " ".join(re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold()))


def query_for(doc):
    entities = {e["id"]: e for e in doc["document"]}
    labels = Counter(normalized(e["text"]) for e in entities.values() if e["label"] == "question")
    answers = defaultdict(set)
    for entry in entities.values():
        for left, right in entry["linking"]:
            a, b = entities[left], entities[right]
            if a["label"] == "answer":
                a, b = b, a
            if a["label"] == "question" and b["label"] == "answer":
                answers[a["id"]].add(b["id"])
    options = []
    for key, values in answers.items():
        field = entities[key]
        label = normalized(field["text"])
        if not label or labels[label] != 1 or len(values) != 1:
            continue
        value = entities[next(iter(values))]
        if not normalized(value["text"]) or not value.get("words"):
            continue
        options.append((rank("field", doc["id"], key), field, value))
    if not options:
        return None
    _, field, answer = min(options, key=lambda x: x[0])
    return field, answer


def fetch(root):
    root.mkdir(parents=True, exist_ok=True)
    for name, expected in HASHES.items():
        dest = root / name
        if dest.exists():
            if digest(dest.read_bytes()) != expected:
                raise ValueError(f"{name} differs from its upstream pin")
            continue
        url = LANG_URL if name == "ita.traineddata" else RELEASE + name
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read()
        if digest(data) != expected:
            raise ValueError(f"{name} differs from its upstream pin")
        temp = dest.with_suffix(dest.suffix + ".tmp")
        temp.write_bytes(data)
        temp.replace(dest)


def freeze(root):
    for filename, expected in HASHES.items():
        if digest((root / filename).read_bytes()) != expected:
            raise ValueError(f"{filename} differs from the pinned upstream file")
    for folder in ("images", "gold", "ocr"):
        (root / folder).mkdir(exist_ok=True)
    corpus = json.loads((root / "it.val.json").read_bytes())["documents"]
    inputs, manifest = [], []
    with zipfile.ZipFile(root / "it.val.zip") as archive:
        for doc in sorted(corpus, key=lambda d: rank("document", d["id"])):
            pair = query_for(doc)
            if pair is None:
                continue
            field, answer = pair
            did = doc["id"]
            if not re.fullmatch(r"it_val_\d+", did) or doc["img"]["fname"] != did + ".jpg":
                raise ValueError("unexpected upstream filename")
            scan = archive.read(doc["img"]["fname"])
            image = root / "images" / (did + ".jpg")
            if image.exists() and image.read_bytes() != scan:
                raise ValueError("stored image differs from the release")
            if not image.exists():
                image.write_bytes(scan)
            qid = rank("case", did, field["id"])[:24]
            split = "dev" if len(inputs) < 12 else "holdout"
            label = field["text"].strip()
            inputs.append({"doc_id": did, "question_id": qid, "field_label": label,
                           "question": f"Qual è il valore del campo «{label}»?", "split": split, "ocr": f"ocr/{did}.json"})
            gold = {"doc_id": did, "question_id": qid, "value": answer["text"], "answer_box": answer["box"],
                    "answer_words": answer["words"], "question_box": field["box"], "field_entity": field["id"],
                    "answer_entity": answer["id"], "release_document_sha256": digest(encode(doc))}
            write_json(root / "gold" / (qid + ".json"), gold)
            manifest.append({"doc_id": did, "question_id": qid, "split": split, "image_sha256": digest(scan),
                             "gold_sha256": digest(encode(gold))})
            if len(inputs) == 30:
                break
    if len(inputs) != 30 or len({c["image_sha256"] for c in manifest}) != 30:
        raise ValueError("expected 30 distinct eligible scanned forms")
    inference = {"version": 1, "cases": inputs}
    if digest(encode(inference)) != INFERENCE_DIGEST:
        raise ValueError("the selection changed from the frozen cohort")
    write_json(root / "inference.json", inference)
    write_json(root / "manifest.json", {"version": 1, "seed": SEED, "release": RELEASE, "license": "CC-BY-NC-SA-4.0",
                                        "input_sha256": HASHES, "cases": manifest})


def parse_tsv(raw):
    lines = defaultdict(list)
    size = None
    for row in csv.DictReader(io.StringIO(raw), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] == "1":
            size = int(row["width"]), int(row["height"])
        if row["level"] != "5" or not row["text"].strip():
            continue
        left, top, width, height = (int(row[k]) for k in ("left", "top", "width", "height"))
        key = tuple(row[k] for k in ("page_num", "block_num", "par_num", "line_num"))
        lines[key].append({"text": row["text"], "box": [left, top, left + width, top + height]})
    if size is None:
        raise ValueError("Tesseract TSV has no page geometry")
    output = []
    for n, words in enumerate(lines.values(), 1):
        xs, ys, xe, ye = zip(*(w["box"] for w in words))
        output.append({"id": f"L{n:04d}", "text": " ".join(w["text"] for w in words),
                       "box": [min(xs), min(ys), max(xe), max(ye)], "words": words})
    return size, output


def ocr(root, executable, workers):
    if digest((root / "ita.traineddata").read_bytes()) != HASHES["ita.traineddata"]:
        raise ValueError("wrong Italian OCR weights")
    version = subprocess.run([executable, "--version"], check=True, capture_output=True).stdout.decode().splitlines()[0]
    inference = json.loads((root / "inference.json").read_bytes())
    if digest(encode(inference)) != INFERENCE_DIGEST:
        raise ValueError("the selection changed from the frozen cohort")
    cases = inference["cases"]
    def run(case):
        did = case["doc_id"]
        target = root / case["ocr"]
        image = root / "images" / (did + ".jpg")
        image_hash = digest(image.read_bytes())
        identity = {"image_sha256": image_hash, "version": version, "lang": "ita",
                    "model_sha256": HASHES["ita.traineddata"], "psm": 3}
        if target.exists():
            if json.loads(target.read_bytes())["ocr_settings"] != identity:
                raise ValueError(f"stale OCR: {target}")
            return did
        start = time.monotonic()
        result = subprocess.run([executable, str(image), "stdout", "--tessdata-dir", str(root), "-l", "ita",
                                 "--psm", "3", "-c", "tessedit_create_tsv=1"], capture_output=True, check=True,
                                env={**os.environ, "OMP_THREAD_LIMIT": "1"}, timeout=120)
        raw = result.stdout.decode("utf-8")
        (root / "ocr" / (did + ".tsv")).write_bytes(result.stdout)
        (width, height), lines = parse_tsv(raw)
        output = {"doc_id": did, "image_width": width, "image_height": height, "ocr_settings": identity,
                  "elapsed_seconds": time.monotonic() - start, "lines": lines}
        temp = target.with_suffix(".tmp")
        temp.write_bytes(encode(output))
        temp.replace(target)
        return did
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for did in pool.map(run, cases):
            print(did, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("fetch", "freeze", "ocr"))
    parser.add_argument("root", type=Path)
    parser.add_argument("--tesseract", default="tesseract")
    parser.add_argument("--workers", type=int, default=3)
    args = parser.parse_args()
    if args.action == "fetch":
        fetch(args.root)
    elif args.action == "freeze":
        freeze(args.root)
    else:
        ocr(args.root, args.tesseract, args.workers)
