"""Extract one registered, quoted field from each Italian XFUND form using FREE Article."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from time import monotonic
from unittest.mock import patch
from urllib.parse import urlsplit

import requests

from experiments.extraction.manifest import digest, read, write_new
from experiments.extraction.routing_cohort import encode
from experiments.extraction.routing_run import LlamaCounter, code_digest
from experiments.extraction.routing_scans import INFERENCE_DIGEST
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.passages import Evidence, Passage

PROTOCOL = Path(__file__).with_name("routing-scan-extraction.json")


def project_ocr(ocr):
    """Image pixels are the study's page coordinates. Each OCR line gets its original rectangular extent."""
    doc = ocr["doc_id"]
    lines = []
    for i, line in enumerate(ocr["lines"]):
        if not line["text"].strip():
            continue
        x0, y0, x1, y1 = line["box"]
        if (line["text"] != " ".join(w["text"] for w in line["words"])
                or not (0 <= x0 < x1 <= ocr["image_width"] and 0 <= y0 < y1 <= ocr["image_height"])):
            raise ValueError(f"{doc}: inconsistent OCR words or line extent at index {i}")
        lines.append(Passage(id=f"p1_s{i}", page=1, index=i, text=line["text"], label="Text",
                             bbox_pt=(x0, y0, x1, y1), extent="block", ocr=True, page_height_pt=ocr["image_height"]))
    # This identity binds the materialized OCR snapshot, including engine settings and elapsed time.
    snapshot = digest(json.dumps(ocr, sort_keys=True, ensure_ascii=False).encode())
    return Evidence(doc, "tesseract-lines-v1-" + snapshot[:16], snapshot, doc + ".jpg", 1, tuple(lines))


def extract(case, ocr, config, chat, counter):
    doc = project_ocr(ocr)
    if doc.run_id != case["doc_id"]:
        raise ValueError("the OCR snapshot belongs to another form")
    field = dict(config["field"], description=config["description"].format(question=case["question"]))
    schema = {"recordDescription": config["recordDescription"], "schemaNodes": [field]}
    request = run.ExtractRequest(schema=schema, options=config["options"])
    events = []
    send = requests.sessions.Session.send

    def observe(session, req, **kwargs):
        if urlsplit(req.url).hostname != urlsplit(chat.url).hostname:
            raise ValueError("requested a host outside the local experiment")
        before = monotonic()
        response = send(session, req, **kwargs)
        if req.url == chat.url:
            events.append({"seconds": monotonic() - before, "status": response.status_code,
                           "usage": response.json().get("usage", {}), "request_sha256": digest(req.body)})
        return response

    started = monotonic()
    with patch.object(requests.sessions.Session, "send", observe):
        try:
            result = {"artifact": run.dispatch(None, doc, request, Router(chat, chat), chunks=1,
                                                counter={"fields": counter, "reasoning": counter})}
        except Exception as error:
            result = {"error": type(error).__name__, "detail": str(error)}
    return {**result, "doc_id": doc.run_id, "question_id": case["question_id"], "split": case["split"],
            "schema": schema, "document_digest": doc.digest, "line_count": len(doc.passages),
            "calls": events, "seconds": monotonic() - started}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("study", type=Path, help="directory containing inference.json and materialized OCR")
    parser.add_argument("output", type=Path, help="new directory for private predictions")
    parser.add_argument("--base-url", required=True, help="loopback llama.cpp server root")
    parser.add_argument("--model", required=True)
    parser.add_argument("--serving-preset", required=True, type=Path)
    parser.add_argument("--quoted-string-baseline", action="store_true",
                        help="use the original quoted string field instead of archival source selection")
    args = parser.parse_args()
    if urlsplit(args.base_url).hostname not in ("127.0.0.1", "::1", "localhost"):
        parser.error("this experiment accepts a local server only")
    os.environ["NO_PROXY"] = "localhost,127.0.0.1,::1"
    base = args.base_url.rstrip("/")
    chat = OpenAIChat(url=base + "/v1/chat/completions", model=args.model, timeout=240)
    registration = read(args.study / "inference.json")
    if digest(encode(registration)) != INFERENCE_DIGEST:
        parser.error("registered questions differ from the frozen cohort")
    config = read(PROTOCOL)
    if args.quoted_string_baseline:
        config["field"]["type"] = "string"
    props = requests.get(base + "/props", timeout=10)
    props.raise_for_status()
    server = props.json()
    if server["total_slots"] != 1 or server["default_generation_settings"]["n_ctx"] != 8192:
        parser.error("expected one slot with 8192 tokens")
    args.output.mkdir(parents=True, exist_ok=False)
    write_new(args.output / "study.json", {"protocol_sha256": digest(PROTOCOL.read_bytes()),
              "inference_sha256": INFERENCE_DIGEST, "serving_sha256": digest(args.serving_preset.read_bytes()),
              "field_type": config["field"]["type"], "extractor_sha256": digest(Path(__file__).read_bytes()),
              "core_code_sha256": code_digest(), "model": args.model})
    warm = {"doc_id": "synthetic", "image_width": 400, "image_height": 400, "lines": [
        {"text": word, "words": [{"text": word, "box": [0,y,100,y+20]}], "box": [0,y,100,y+20]}
        for y, word in ((0,"Colore"), (40,"Blu"))]}
    sample = {"doc_id": "synthetic", "question": "Qual è il valore del campo «Colore»?", "split": "warmup",
              "question_id": "synthetic"}
    outcome = extract(sample, warm, config, chat, LlamaCounter(base, chat))
    write_new(args.output / "warmup.json", outcome)
    if "error" in outcome:
        raise RuntimeError("synthetic warmup failed")
    for case in registration["cases"]:
        ocr = read(args.study / case["ocr"])
        outcome = extract(case, ocr, config, chat, LlamaCounter(base, chat))
        write_new(args.output / "predictions" / (case["question_id"] + ".json"), outcome)
        print(case["question_id"], "failed" if "error" in outcome else "completed", flush=True)


if __name__ == "__main__":
    main()
