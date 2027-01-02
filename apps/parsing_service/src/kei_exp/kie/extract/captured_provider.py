"""Captured transport for version 1 text requests and version 2 (`composer=2`) reference-only multimodal
hydration: sends the saved HTTP body without recomposition (attaching verified `image_url` data URIs
strictly in memory for `composer=2`), and adds only the provider's stream and usage options."""
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
import json
import threading
import time
import unicodedata

import requests

from kei_exp.provider_http import post, require_success
from kei_exp.kie.extract.calls import WHITESPACE_LOOP
from kei_exp.kie.extract.llm import UNSUPPORTED, ModelOutputError, RateLimitError, Reply, _reply, _with_images


_THREAD_LOCAL = threading.local()


def _http_post(url, **options):
    return post(url, pool=_THREAD_LOCAL, **options)


def render_vision_images(image_refs: list[dict], pdf_path: Path) -> list[tuple[str, bytes]]:
    """Render the same verified images for the durable worker and Desktop."""
    from kei_exp.kie.vision.page_index import durable_index
    from kei_exp.kie.vision.protocol import ImageRef

    doc = durable_index(pdf_path, ocr_words=False)
    if doc.error is not None:
        raise ValueError(f"cannot hydrate vision imageRefs: {doc.error}")
    return doc.verified_images([ImageRef(**ref) for ref in image_refs])


def hydrate_vision_http_request(body: dict, pdf_path: Path, *, adapter: str = "instruct") -> dict:
    """Keep operator CLI and HTTP templates text-only at rest. Hydrate only after digest checks."""
    from kei_exp.kie.extract.durable import vision_image_reserve

    http_request = body["httpRequest"]
    refs = body.get("imageRefs")
    if not refs or len(refs) > 4:
        raise ValueError("invalid vision image count")
    rendered = render_vision_images(refs, pdf_path)
    if adapter in ("codex-cli", "claude-code"):
        return {**http_request, "images": rendered, "image_reserve": vision_image_reserve(refs)}
    messages = [dict(msg) for msg in http_request.get("messages") or ()]
    if len(messages) != 2 or messages[1].get("role") != "user" or not isinstance(messages[1].get("content"), str):
        raise ValueError("vision httpRequest requires text-only template messages before hydration")
    messages[1]["content"] = _with_images(messages[1]["content"], rendered)
    return {**http_request, "messages": messages}

# Consecutive whitespace between JSON tokens that ends a first schema-constrained reply as a loop. The longest run in
# normal entry replies measured 13; the 2026-12-02 loops reached 256 within 364 characters, not at the 32k context.
WHITESPACE_RUN = 256


class FormatRefused(Exception):
    """A saved refusal allows a separate, captured format fallback."""


class WhitespaceLoop(ModelOutputError):
    """A reply closed inside a whitespace run: the same failure as a length cut ending in the loop, so the saved
    whitespace recovery (`calls.looped`, commit_output) retries it with the bounded grammar."""
    finish = "length"


class _WhitespaceRunGuard:
    """Count consecutive whitespace between JSON tokens. Whitespace inside strings is copied source text."""

    def __init__(self, started):
        self.started, self.run, self.quoted, self.escaped = started, 0, False, False

    def feed(self, text):
        for char in text:
            if self.quoted:
                if self.escaped:
                    self.escaped = False
                elif char == "\\":
                    self.escaped = True
                elif char == '"':
                    self.quoted = False
            elif char in " \t\r\n":
                self.run += 1
                if self.run >= WHITESPACE_RUN:
                    raise WhitespaceLoop(f"{WHITESPACE_LOOP} ({self.run} consecutive whitespace characters outside "
                                         f"JSON strings; stream closed after {time.monotonic() - self.started:.3f}s)")
            else:
                self.quoted, self.run = char == '"', 0


class _ItemRepetitionGuard:
    """Scan complete direct array objects without interpreting or altering the reply."""

    def __init__(self, source, started):
        self.source = " ".join(unicodedata.normalize("NFC", source).split())
        self.started = started
        self.stack = []
        self.quoted = False
        self.escaped = False

    def feed(self, text):
        for char in text:
            for frame in self.stack:
                if frame.get("item") is not None:
                    frame["item"].append(char)
            if self.quoted:
                if self.escaped:
                    self.escaped = False
                elif char == "\\":
                    self.escaped = True
                elif char == '"':
                    self.quoted = False
                continue
            if char == '"':
                self.quoted = True
            if self.stack and self.stack[-1]["kind"] == "array":
                array = self.stack[-1]
                if array["expect"] and not char.isspace() and char != "]":
                    array["expect"] = False
                    if char == "{":
                        array["item"] = [char]
                    else:
                        array["last"] = None
                        array["count"] = array["bytes"] = 0
                if char == ",":
                    array["expect"] = True
            if char in "[{":
                self.stack.append({"kind": "array", "expect": True, "item": None,
                                   "last": None, "count": 0, "bytes": 0} if char == "[" else {"kind": "object"})
            elif char in "]}" and self.stack:
                self.stack.pop()
                if char == "}" and self.stack and self.stack[-1]["kind"] == "array":
                    array = self.stack[-1]
                    if array["item"] is None:
                        continue
                    raw = "".join(array["item"])
                    array["item"] = None
                    try:
                        item = json.loads(raw, strict=False)
                        anchor = item.get("_item_text")
                        anchor = " ".join(unicodedata.normalize("NFC", anchor).split()) if isinstance(anchor, str) else ""
                        canonical = json.dumps(item, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
                    except (ValueError, AttributeError):
                        anchor, canonical = "", None
                    if not anchor or anchor not in self.source:
                        array["last"] = None
                        array["count"] = array["bytes"] = 0
                        continue
                    if canonical != array["last"]:
                        # Overlapping matches conservatively count every source-supported occurrence.
                        occurrences, offset = 0, 0
                        while (offset := self.source.find(anchor, offset)) != -1:
                            occurrences += 1
                            offset += 1
                        array.update(last=canonical, count=0, bytes=0, occurrences=occurrences)
                    array["count"] += 1
                    array["bytes"] += len(raw.encode("utf-8"))
                    if array["count"] > max(32, 2 * array["occurrences"] + 8) and array["bytes"] >= 2048:
                        raise ModelOutputError(
                            f"nuextract-item-text-v1: {array['count']} adjacent items, "
                            f"{array['bytes']} bytes, {array['occurrences']} source occurrences; "
                            f"elapsed {time.monotonic() - self.started:.3f}s")


@dataclass
class CapturedChat:
    provider: dict
    payload: dict
    # Given, the reply is streamed and each piece of its text handed here as it is generated: a view while the call
    # runs. Only the transport changes; the reply is read and saved as the unstreamed request's.
    on_text: Callable[[str], None] | None = None
    stage: str | None = None

    token_scores: dict | None = field(default=None, init=False)

    def capture_scores(self, text, logprobs):
        from kei_exp.kie.extract.token_lineage import capture_evidence
        self.token_scores = capture_evidence(text, logprobs)

    @property
    def model(self):
        return self.provider["model"]

    def complete(self, **logical_request):
        if self.provider.get("adapter") == "codex-cli":
            from kei_exp.kie.extract.codex import CodexChat
            return CodexChat(model=self.model, timeout=self.provider["timeout"]).complete_request(
                self.payload, on_text=self.on_text)
        if self.provider.get("adapter") == "claude-code":
            from kei_exp.kie.extract.claude_code import ClaudeCodeChat
            return ClaudeCodeChat(model=self.model, timeout=self.provider["timeout"]).complete_request(
                self.payload, on_text=self.on_text)
        started=time.monotonic()
        adapter = self.provider.get("adapter")
        # Only on field preview's streamed transport: earlier selections keep theirs (ADR 0017). A bounded retry sends
        # a grammar instead of `response_format`, and a prompt-only fallback neither: both pass unguarded.
        guard = (_ItemRepetitionGuard(logical_request["user"], started)
                 if adapter == "nuextract" and self.stage == "entry" else
                 _WhitespaceRunGuard(started)
                 if adapter == "instruct" and self.stage in ("record", "entry") and "response_format" in self.payload
                 and self.on_text is not None else None)
        if self.on_text is not None or guard is not None:
            return self._streamed(started, guard)
        response=_http_post(self.provider["url"],json=self.payload,timeout=self.provider["timeout"])
        if getattr(response, "status_code", None) == 429:
            raise RateLimitError("HTTP 429 rate limited", response=response)
        if "response_format" in self.payload and response.status_code==400 and UNSUPPORTED.search(response.text):
            raise FormatRefused()
        return _reply(response,started,(), on_content=self.capture_scores if self.payload.get("logprobs") else None)

    def _streamed(self, started, guard):
        body={**self.payload,"stream":True,"stream_options":{"include_usage":True}}
        with _http_post(self.provider["url"],json=body,timeout=self.provider["timeout"],stream=True) as response:
            if getattr(response, "status_code", None) == 429:
                raise RateLimitError("HTTP 429 rate limited", response=response)
            if "response_format" in self.payload and response.status_code==400 and UNSUPPORTED.search(response.text):
                raise FormatRefused()
            if not response.headers.get("content-type","").startswith("text/event-stream"):
                reply = _reply(response,started,(), on_content=self.capture_scores if self.payload.get("logprobs") else None)
                if isinstance(guard, _ItemRepetitionGuard):  # a whole reply has no loop left to stop
                    guard.feed(reply.text)
                if self.on_text is not None:
                    self.on_text(reply.text)
                return reply
            require_success(response)
            text,finish,usage=[],None,{}
            probabilities = [] if self.payload.get("logprobs") else None
            for line in response.iter_lines():
                # Server-sent events; a line never splits a UTF-8 character.
                data=line.decode("utf-8").removeprefix("data:").strip() if line.startswith(b"data:") else ""
                if not data or data=="[DONE]":
                    continue
                chunk=json.loads(data)
                usage=chunk.get("usage") or usage
                for choice in chunk.get("choices") or ():
                    if probabilities is not None:
                        probabilities.extend((choice.get("logprobs") or {}).get("content") or [])
                    piece=(choice.get("delta") or {}).get("content") or ""
                    if piece:
                        if guard is not None:
                            guard.feed(piece)
                        text.append(piece)
                        if self.on_text is not None:
                            self.on_text(piece)
                    finish=choice.get("finish_reason") or finish
        if finish is None:
            raise ModelOutputError("stream ended without a finish reason")
        if probabilities is not None:
            self.capture_scores("".join(text), {"content": probabilities})
        return Reply(text="".join(text),input_tokens=usage.get("prompt_tokens"),output_tokens=usage.get("completion_tokens"),
                     finish=finish,seconds=time.monotonic()-started)
