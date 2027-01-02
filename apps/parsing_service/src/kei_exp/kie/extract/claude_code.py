"""Deployment-owned Claude Code extraction: one isolated, tool-free `claude -p` turn per durable call.

Claude Code reports usage after inference. Planning reserves UTF-8 bytes, framing overhead and any page-image
allowance as an upper bound. Reported usage must fit both the input and reply reservations. Tools other than the
structured reply, other models and compaction fail the call. Captures pin the text request, policy and any image
references. Verified pages enter the turn only through stdin.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass

from kei_exp.kie.extract.cli_inactivity import CliWatchdog
from kei_exp.kie.extract.llm import EXTRACT_TIMEOUT, ModelOutputError, Reply, _plain, image_token_reserve

# The budget bounds system, source and schema bytes below Linux's 128 KiB limit on one argument, so the CLI's inline
# `--system-prompt` and `--json-schema` (it accepts no schema file) can always carry them.
CONTEXT_TOKENS = 65536
# Measured near 750 tokens for CLI 2.1.263 (its preamble and structured-output tool); the rest absorbs CLI updates.
FRAMING_TOKENS = 4096
POLICY = "claude:utf8-budget-v1"
EFFORT = "low"
URL = "claude://local"
# The CLI supplies its structured reply through this tool; it is the only one offered and the only one accepted.
REPLY_TOOL = "StructuredOutput"
BLOCKS = {"text", "thinking", "redacted_thinking", "tool_use"}
# One turn for the structured reply and one for its acknowledgement; a schema retry exhausts the limit and fails.
ARGUMENTS = ("-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--max-turns", "2",
             "--effort", EFFORT, "--tools", "", "--strict-mcp-config", "--setting-sources", "",
             "--no-session-persistence", "--disable-slash-commands")
# The child gets these from the worker and nothing else: no database credentials, and no host CLI configuration.
INHERITED = ("PATH", "LANG", "LC_ALL", "CLAUDE_CODE_OAUTH_TOKEN",
             "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS")
MODEL_ID = re.compile(r"[a-zA-Z0-9_.:/-]{1,122}")


def _unique_object(pairs: list[tuple[str, object]]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate event key")
    return obj


def _invalid_constant(_: str) -> None:
    raise ValueError("non-finite event constant")


_EVENT = json.JSONDecoder(object_pairs_hook=_unique_object, parse_constant=_invalid_constant)
_VALUE_SEPARATOR = re.compile(r"\s*:\s*")


def _structured_text(line: str) -> str:
    """Slice the validated result's top-level object before any float conversion can change the reply."""
    # The event has exactly one structured_output. Skip complete JSON values so
    # a string, nested key or escaped property name cannot redirect this slice.
    at = line.index("{") + 1
    while True:
        key, end = _EVENT.raw_decode(line, line.index('"', at))
        start = _VALUE_SEPARATOR.match(line, end).end()
        _, at = _EVENT.raw_decode(line, start)
        if key == "structured_output":
            return line[start:at]


def _environment(directory: str, max_tokens: int | None = None) -> dict[str, str]:
    # An empty home and configuration directory exclude user settings, memory, hooks and plugins; the deployment
    # credential comes from the environment. Non-essential traffic includes the CLI's own background model calls.
    environment = {name: os.environ[name] for name in INHERITED if os.environ.get(name)}
    environment |= {"HOME": directory, "CLAUDE_CONFIG_DIR": os.path.join(directory, ".claude"),
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
    if max_tokens is not None:
        environment["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = str(max_tokens)
    return environment


def _image_message(user: str, images: Sequence[tuple[str, bytes]]) -> str:
    """One SDKUserMessage on stdin. The CLI's ordinary text mode would interpret JSON as prose."""
    content: list[dict] = [{"type": "text", "text": user}]
    for mime, data in images:
        content.append({"type": "image", "source": {"type": "base64", "media_type": mime,
                                                    "data": base64.b64encode(data).decode("ascii")}})
    return json.dumps({"type": "user", "session_id": "", "parent_tool_use_id": None,
                       "message": {"role": "user", "content": content}}, ensure_ascii=False) + "\n"


def _model_output(event: dict) -> bool:
    if event.get("type") == "result":
        return isinstance(event.get("structured_output"), dict)
    if event.get("type") != "stream_event":
        return False
    delta = event["event"].get("delta")
    if not isinstance(delta, dict):
        return False
    key = {"input_json_delta": "partial_json", "text_delta": "text", "thinking_delta": "thinking"}.get(delta.get("type"))
    return key is not None and isinstance(delta.get(key), str) and bool(delta[key])


def _binary() -> str:
    return os.environ.get("KEI_CLAUDE_BINARY", "claude")


def logged_in() -> bool:
    """Whether the deployment credential is configured for the CLI; this starts no model turn."""
    with tempfile.TemporaryDirectory(prefix="free-claude-extract-") as directory:
        answer = subprocess.run([_binary(), "auth", "status", "--json"], cwd=directory, env=_environment(directory),
                                capture_output=True, text=True, encoding="utf-8", timeout=15)
    return answer.returncode == 0 and json.loads(answer.stdout).get("loggedIn") is True


@dataclass
class ClaudeCodeCounter:
    model: str
    context_tokens: int = CONTEXT_TOKENS
    source: str = POLICY
    upper_bound: bool = True

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        # The schema enters the model's input as the structured-output tool. Deliberately conservative for
        # multilingual text and never compared for equality with Claude Code's actual usage.
        return FRAMING_TOKENS + len(json.dumps(
            {"system": system, "user": user, "schema": schema}, ensure_ascii=False).encode("utf-8"))

    @property
    def _serving(self) -> bytes:
        # Counts are a pure function of this policy and model: work planned from them stays valid (`tokens.compiled`).
        return hashlib.sha256(json.dumps([self.source, FRAMING_TOKENS, self.context_tokens, self.model]).encode()).digest()

    def identity(self) -> dict:
        return {"source": self.source, "model": self.model, "model_digest": None, "template_tokens": None,
                "input_counting": "upper_bound"}


@dataclass
class ClaudeCodeChat:
    model: str
    url: str = URL
    timeout: float = EXTRACT_TIMEOUT
    max_tokens: int = 8192

    def counter(self) -> ClaudeCodeCounter:
        return ClaudeCodeCounter(self.model)

    def request_body(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> dict:
        return {"model": self.model, "system": system, "user": user, "schema": schema,
                "max_tokens": max_tokens or self.max_tokens, "policy": POLICY}

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None,
                 images: Sequence[tuple[str, bytes]] | None = None) -> Reply:
        payload = self.request_body(system=system, user=user, schema=schema, max_tokens=max_tokens)
        return self.complete_request(payload, images=images)

    def complete_request(self, payload: dict, on_text=None, *, images: Sequence[tuple[str, bytes]] | None = None) -> Reply:
        if payload.get("policy") != POLICY or payload.get("model") != self.model:
            raise ValueError("unsupported captured Claude Code request")
        counted = self.counter().request_tokens(payload["system"], payload["user"], payload["schema"])
        # Only a hydrated capture carries both fields. Direct callers supply the pages separately.
        if "images" in payload or "image_reserve" in payload:
            expected = payload.get("image_reserve")
            if images is not None or type(expected) is not int or expected != image_token_reserve(payload.get("images")):
                raise ModelOutputError("Claude Code image budget does not match the captured request")
            images = payload["images"]
            counted += expected
        elif images is not None:
            counted += image_token_reserve(images)
        reserve = payload["max_tokens"]
        if type(reserve) is not int or reserve <= 0 or counted + reserve > CONTEXT_TOKENS:
            raise ModelOutputError("Claude Code request exceeds its conservative input/reply budget")
        started = time.monotonic()
        result, line = self._run(payload, reserve, on_text, images)
        if result.get("subtype") != "success" or result.get("is_error") is not False \
                or not isinstance(result.get("structured_output"), dict):
            raise ModelOutputError("Claude Code extraction did not complete successfully")
        # The CLI reports each model it called; anything but the selected one received the source without a capture.
        models = result.get("modelUsage")
        if not isinstance(models, dict) or set(models) != {self.model} or not isinstance(models[self.model], dict):
            raise ModelOutputError("Claude Code usage must identify only the selected model")
        window = models[self.model].get("contextWindow")
        usage = result.get("usage")
        if not isinstance(usage, dict):
            raise ModelOutputError("Claude Code did not report usage")
        server_tools = usage.get("server_tool_use")
        if models[self.model].get("webSearchRequests") or server_tools is not None and (
                not isinstance(server_tools, dict) or any(server_tools.values())):
            raise ModelOutputError("Claude Code reported server tools during extraction")
        # Cached prompt tokens are input too: a long source is reported almost entirely as cache creation.
        parts = [usage.get(name) for name in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")]
        input_tokens = sum(parts) if all(type(part) is int and part >= 0 for part in parts) else None
        if (type(window) is not int or window < CONTEXT_TOKENS
                or input_tokens is None or not 0 < input_tokens <= counted):
            raise ModelOutputError("Claude Code input/context budget was not verified")
        if type(usage.get("output_tokens")) is not int or not 0 <= usage["output_tokens"] <= reserve:
            raise ModelOutputError("Claude Code reply exceeded its reserved output budget")
        return Reply(_structured_text(line), input_tokens, usage["output_tokens"], "stop", time.monotonic() - started)

    def _run(self, payload: dict, reserve: int, on_text, images: Sequence[tuple[str, bytes]] | None) -> tuple[dict, str]:
        """One restricted process in an empty directory; its final result event, once every event was allowed."""
        with tempfile.TemporaryDirectory(prefix="free-claude-extract-") as directory:
            arguments = [_binary(), *ARGUMENTS, "--model", self.model, "--system-prompt", payload["system"],
                         "--json-schema", json.dumps(_plain(payload["schema"]), ensure_ascii=False)]
            if images:
                arguments += ["--input-format", "stream-json"]
            process = subprocess.Popen(arguments, cwd=directory, env=_environment(directory, reserve),
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       text=True, encoding="utf-8", start_new_session=True)
            watchdog = CliWatchdog(process.pid, self.timeout)
            result = None
            try:
                try:
                    process.stdin.write(_image_message(payload["user"], images) if images else payload["user"])
                    process.stdin.close()
                except OSError:
                    pass  # the child ended; its output, or the deadline, says why
                for line in process.stdout:
                    try:
                        event = _EVENT.decode(line)
                    except (ValueError, RecursionError):
                        raise ModelOutputError("Claude Code wrote an unreadable event") from None
                    if self._allowed(event, on_text) is not None:
                        result = event, line
                    if _model_output(event):
                        watchdog.progress()
                watchdog.close()
                if watchdog.expired:
                    raise TimeoutError("Claude Code extraction call timed out")
                try:
                    process.wait(timeout=watchdog.remaining())
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    raise TimeoutError("Claude Code extraction call timed out") from None
                if result is None:
                    raise ModelOutputError("Claude Code ended before completing extraction")
                return result
            finally:
                watchdog.close()
                if process.poll() is None:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
                with suppress(OSError):  # unsent input after a kill
                    process.stdin.close()
                process.stdout.close()

    def _allowed(self, event: dict, on_text) -> dict | None:
        """Refuse any tool, server tool or compaction, even if a future CLI changes a flag's meaning; return a result."""
        if not isinstance(event, dict):
            raise ModelOutputError("Claude Code wrote an unreadable event")
        kind = event.get("type")
        if kind == "system" and event.get("subtype") == "init":
            if set(event.get("tools") or ()) - {REPLY_TOOL} or event.get("mcp_servers"):
                raise ModelOutputError("Claude Code offered tools during tool-free extraction")
        if kind == "system" and (event.get("subtype") == "compact_boundary" or event.get("status") == "compacting"):
            raise ModelOutputError("Claude Code compacted the extraction source")
        if (kind == "control_request" or kind == "tool_progress" and event.get("tool_name") != REPLY_TOOL
                or kind == "system" and event.get("subtype") == "permission_denied"
                or kind == "result" and (event.get("permission_denials") or event.get("deferred_tool_use"))):
            raise ModelOutputError("Claude Code requested tools or permission during extraction")
        if kind == "assistant":
            for block in event["message"]["content"]:
                _check_block(block)
        if kind == "stream_event":
            streamed = event["event"]
            if streamed.get("type") == "content_block_start":
                _check_block(streamed["content_block"])
            delta = streamed.get("delta")
            if on_text is not None and isinstance(delta, dict) and delta.get("type") == "input_json_delta":
                if not isinstance(delta.get("partial_json"), str):
                    raise ModelOutputError("Claude Code wrote an unreadable preview")
                on_text(delta["partial_json"])
        return event if kind == "result" else None


def _check_block(block: dict) -> None:
    if block["type"] not in BLOCKS or block["type"] == "tool_use" and block.get("name") != REPLY_TOOL:
        raise ModelOutputError("Claude Code attempted tools during extraction")
