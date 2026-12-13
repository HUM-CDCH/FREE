"""Run one Article routing arm on a frozen, annotation-free cohort."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from functools import lru_cache
from pathlib import Path
from time import monotonic

import requests

from experiments.extraction.manifest import digest, write_new
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.tokens import counter_for, counting, forget
from kei_exp.kie.passages import load


class LlamaCounter:
    """Count the rendered prompt with the live GGUF and the 16-token reserve of the original QASPER study."""
    upper_bound = True

    def __init__(self, base, chat):
        self.base = base
        self.chat = chat
        reply = requests.get(f"{base}/props", timeout=10)
        reply.raise_for_status()
        self.context_tokens = reply.json()["default_generation_settings"]["n_ctx"]
        self._count = lru_cache(maxsize=256)(self._count)

    def _count(self, body):
        rendered = requests.post(f"{self.base}/apply-template", json=json.loads(body), timeout=30)
        rendered.raise_for_status()
        encoded = requests.post(f"{self.base}/tokenize", json={"content": rendered.json()["prompt"],
                                "parse_special": True, "add_special": True}, timeout=30)
        encoded.raise_for_status()
        return len(encoded.json()["tokens"]) + 16

    def request_tokens(self, system, user, schema):
        body = self.chat.tokenize_body(system=system, user=user, schema=schema)
        return self._count(json.dumps(body, ensure_ascii=False))


def code_digest():
    service = Path(__file__).resolve().parents[2]
    h = hashlib.sha256()
    for path in sorted([Path(__file__).resolve(), *service.joinpath("src/kei_exp/kie").rglob("*.py")]):
        h.update(path.relative_to(service).as_posix().encode() + b"\0")
        h.update(bytes.fromhex(digest(path.read_bytes().replace(b"\r\n", b"\n"))))
    return h.hexdigest()


def cases(path):
    data = json.loads(path.read_bytes())
    if data["version"] != 1 or not data["cases"]:
        raise ValueError("expected a nonempty version 1 inference manifest")
    ids = set()
    for case in data["cases"]:
        if set(case) != {"doc_id", "question_id", "question", "split", "run"}:
            raise ValueError("the inference manifest accepts only source, question, ID and split")
        key = case["question_id"]
        source = (path.parent / case["run"]).resolve()
        if (not re.fullmatch(r"[A-Za-z0-9_-]+", key) or key in ids or case["split"] not in {"dev", "holdout"}
                or not source.is_relative_to(path.parent.resolve()) or not case["question"].strip()):
            raise ValueError(f"invalid or duplicate inference case {key}")
        ids.add(key)
    return data["cases"]


def run_case(case, source, output, chat, counter, pin):
    started = monotonic()
    evidence = load(source)
    receipt = {**pin, "question_id": case["question_id"], "doc_id": case["doc_id"],
               "generation": evidence.generation, "digest": evidence.digest}
    if output.exists():
        previous = json.loads(output.read_bytes())
        if previous.get("benchmark", {}).get("inputs") != receipt:
            raise ValueError(f"inputs changed for {output.name}; choose a fresh output directory")
        return "resumed"

    schema = {"recordDescription": "A published research paper.",
              "schemaNodes": [{"id": "answer", "name": "answer", "type": "string", "evidencePolicy": "derived",
                               "description": case["question"]}]}
    request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "reading": "source_spans", "grounding_overflow": "windows", "document_overflow": "batches"}})
    routing = {} if pin["arm"] == "baseline" else {"premise_routing": pin["arm"]}
    try:
        with counting(case["question_id"]):
            result = run.dispatch(None, evidence, request, Router(chat, chat), chunks=pin["chunks"],
                                  counter={"fields": counter, "reasoning": counter}, **routing)
    finally:
        forget(case["question_id"])
    result["benchmark"] = {"inputs": receipt, "elapsed_seconds": monotonic() - started}
    write_new(output, result)
    return "completed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inference", type=Path)
    parser.add_argument("output", type=Path, help="directory for this arm and serving preset")
    parser.add_argument("--arm", required=True, choices=["baseline", "bm25_sections", "budgeted_sections"])
    parser.add_argument("--base-url", required=True, help="serving root, before /v1")
    parser.add_argument("--model", required=True)
    parser.add_argument("--model-revision", required=True, help="immutable weight revision or GGUF checksum")
    parser.add_argument("--serving-preset", required=True, type=Path, help="frozen server settings, hashed locally")
    parser.add_argument("--backend", choices=["vllm", "llama-cpp"], required=True)
    parser.add_argument("--chunks", type=int, default=1)
    parser.add_argument("--split", choices=["dev", "holdout"])
    args = parser.parse_args()
    if args.chunks < 1:
        parser.error("--chunks must be positive")
    cohort = cases(args.inference)
    base = args.base_url.rstrip("/")
    chat = OpenAIChat(url=f"{base}/v1/chat/completions", model=args.model, timeout=240)
    counter = LlamaCounter(base, chat) if args.backend == "llama-cpp" else counter_for(chat)
    pin = {"version": 1, "code_sha256": code_digest(), "inference_sha256": digest(args.inference.read_bytes()),
           "arm": args.arm, "backend": args.backend, "model": args.model, "model_revision": args.model_revision,
           "serving_sha256": digest(args.serving_preset.read_bytes()), "context": counter.context_tokens,
           "chunks": args.chunks}
    registration = args.output / "study.json"
    try:
        write_new(registration, pin)
    except FileExistsError:
        if json.loads(registration.read_bytes()) != pin:
            parser.error("output already registered with different inputs; choose a fresh directory")
    failures = []
    for case in cohort:
        if args.split is not None and case["split"] != args.split:
            continue
        key = case["question_id"]
        try:
            status = run_case(case, args.inference.parent / case["run"], args.output / f"{key}.json", chat, counter, pin)
        except Exception as error:
            failures.append(key)
            status = f"failed ({type(error).__name__}): {error}"
        print(key, status, flush=True)
    if failures:
        raise SystemExit(f"{len(failures)} unfinished cases")


if __name__ == "__main__":
    main()
