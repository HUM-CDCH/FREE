"""Retrospective Article recovery on validated preparations. No frozen-run or score access."""

from __future__ import annotations

import json
import time
from dataclasses import asdict, dataclass
from pathlib import Path

import requests

from kei_exp.kie.extract import retained, run, tokens
# Load the value-mark dependencies (including desktop_tesseract.json) before spending any inference time.
from kei_exp.kie.extract import scan_mark as _scan_mark  # noqa: F401
from kei_exp.kie.extract.calls import Call, GroundingDeadline
from kei_exp.kie.extract.llm import OpenAIChat, Reply, _reply
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.scheduler import LocalCallScheduler
from recovery_wire import encode


def _write(path: Path, value) -> None:
    temp = path.with_suffix(".tmp")
    with temp.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    temp.replace(path)


@dataclass
class Journal:
    directory: Path
    saved: int = 0

    def __call__(self, key: str, answer, calls: list[Call]) -> None:
        # The local scheduler has already checked parsing and the exact served token count.
        if not calls or not calls[-1].ok or calls[-1].finish != "stop" or not isinstance(answer, dict):
            return
        call = calls[-1]
        if (type(call.output_tokens) is not int or call.max_output_tokens is None
                or not 0 < call.output_tokens <= call.max_output_tokens):
            return
        _write(self.directory / f"{key}.json", {"call": asdict(call), "answer": answer})
        self.saved += 1


@dataclass
class RecoveryChat(OpenAIChat):
    stop: float = 0

    def tokenize_body(self, *, system: str, user: str, schema: dict | None = None) -> dict:
        wire = encode(system, schema)
        return super().tokenize_body(system=wire.system, user=user, schema=wire.schema)

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
        wire = encode(system, schema)
        body = self.request_body(system=wire.system, user=user, schema=wire.schema, max_tokens=max_tokens)
        if "response_format" in body:
            spec = body.pop("response_format")["json_schema"]["schema"]
            body["structured_outputs"] = {"json": spec, "disable_any_whitespace": True}
        now = time.monotonic()
        remaining = self.stop - now
        if remaining <= 0:
            raise GroundingDeadline("deadline_partial")
        try:
            with requests.Session() as session:
                session.trust_env = False
                response = session.post(self.url, json=body, timeout=(min(5, remaining), remaining),
                                        allow_redirects=False)
                reply = _reply(response, now, ())
        except requests.Timeout as exc:
            if time.monotonic() < self.stop - 1:
                raise
            raise GroundingDeadline("deadline_partial") from exc
        return wire.decode(reply)


def _populated(value) -> bool:
    if isinstance(value, dict):
        return any(map(_populated, value.values()))
    if isinstance(value, list):
        return any(map(_populated, value))
    return value is not None and (not isinstance(value, str) or bool(value.strip()))


def recover(source: Path, output: Path, load, *, model: str, url: str, limit: float, prep: float,
            max_tokens: int = 8192, reserve: float = 23, chunks: int = 2) -> dict:
    """One cold attempt. load() validates the inputs and returns request, evidence and loaded result."""
    if not (0 <= prep < limit and 0 < reserve < limit - prep and chunks >= 1):
        raise ValueError("invalid recovery budget")
    started = time.monotonic()
    end = started + limit - prep
    stop = end - reserve
    output.mkdir(parents=True, mode=0o700, exist_ok=False)
    journal = Journal(output / "replies")
    journal.directory.mkdir(mode=0o700)
    info = dict(method="article", collection=False, model=model, limit=limit, prep_seconds=prep,
                reserve=reserve, chunks=chunks, max_tokens=max_tokens, status="error")
    attempt = str(output.resolve())
    try:
        request, evidence, loaded = load()
        if request.record_scope != "document" or request.options.strategy != "article":
            raise ValueError("expected document Article")
        manifest = loaded.manifest
        info.update(pdf_sha256=manifest.recipe["source_sha256"], generation=manifest.generation,
                    digest=manifest.digest, preparation=manifest.status)
        client = RecoveryChat(model=model, url=url, max_tokens=max_tokens, stop=stop)
        target = 8192 if any(n.type == "array" and len(n.children or []) >= 8
                             for n in request.schema_.record_nodes) else 12288

        def expired():
            return time.monotonic() >= stop

        with requests.Session() as session, tokens.counting(attempt):
            session.trust_env = False
            counter = tokens.counter_for(client, http=session)
            if counter.context_tokens != 32768:
                raise ValueError("unexpected serving context")
            info.update(context_tokens=counter.context_tokens, array_window_tokens=target)
            _write(output / "attempt.json", info)
            counters = dict.fromkeys(("fields", "reasoning"), counter)
            scheduler = LocalCallScheduler(chunks=chunks, start_page=request.options.start_page, counters=counters,
                                           should_stop=expired, on_result=journal, array_window_tokens=target)
            result = run.dispatch(source, evidence, request, Router(client, client, scheduler=scheduler),
                                  counter=counters, chunks=chunks, should_stop=expired)
        if (result["generation"] != manifest.generation or result["digest"] != manifest.digest
                or result["strategy"] != "article" or len(result["records"]) != 1):
            raise ValueError("inconsistent Article result")
        issues = sorted({item["code"] for item in result["issues"]})
        info.update(issues=issues, records=len(result["records"]))
        if not _populated(result["records"]) or not journal.saved:
            info["status"] = "unanswered"
        else:
            _write(output / "candidate.json", result)
            if time.monotonic() >= end:
                info["status"] = "timeout"
            else:
                (output / "candidate.json").rename(output / "native.json")
                complete = (manifest.status == "success" and "deadline_partial" not in issues
                            and retained.processing_complete(result))
                info["status"] = "complete" if complete else "partial"
    except Exception as exc:
        info["error"] = type(exc).__name__
        raise
    finally:
        tokens.forget(attempt)
        info.update(inference=time.monotonic() - started, saved=journal.saved)
        _write(output / "run.json", info)
    return info
