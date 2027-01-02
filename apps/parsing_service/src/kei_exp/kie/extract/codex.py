"""Deployment-owned Codex extraction: one isolated, tool-free app-server turn per durable call.

Codex reports usage after inference. Planning reserves UTF-8 bytes, framing overhead and any page-image
allowance as an upper bound. Reported usage must fit both the input and reply reservations. Compaction and
tool activity fail the call. Captures pin the text request, policy and any image references. Verified pages
enter the turn only through stdin.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import queue
import re
import signal
import subprocess
import tempfile
import threading
import time
from collections.abc import Sequence
from contextlib import contextmanager, nullcontext, suppress
from dataclasses import dataclass

from kei_exp.kie.extract.cli_inactivity import CliWatchdog
from kei_exp.kie.extract.llm import EXTRACT_TIMEOUT, ModelOutputError, Reply, _plain, image_token_reserve

CONTEXT_TOKENS = 65536
FRAMING_TOKENS = 12288
POLICY = "codex:utf8-budget-v1"
EFFORT = "low"
# The deployment login lives under CODEX_HOME (default ~/.codex). Never forward worker secrets,
# API keys, endpoint overrides, or another provider's credentials to the app server.
INHERITED = ("PATH", "LANG", "LC_ALL", "HOME", "CODEX_HOME", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
             "SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE")
# Keep the same restrictions as Studio's Codex connection. An empty working directory also excludes repository
# instructions and source files; the deployment login is the only host state this adapter needs.
RESTRICTIONS = {
    "mcp_servers": {}, "tools.web_search": False,
    **{f"features.{name}": False for name in (
        "apps", "browser_use", "code_mode_host", "computer_use", "context_management", "image_generation",
        "multi_agent", "shell_snapshot", "shell_tool", "tool_suggest", "unified_exec")},
    "model_auto_compact_token_limit": 1000000000,
}


@contextmanager
def _app_server(timeout):
    """One restricted process for discovery or extraction; close it on every success, timeout or failure."""
    with tempfile.TemporaryDirectory(prefix="free-codex-extract-") as directory:
        arguments = [os.environ.get("KEI_CODEX_BINARY", "codex"), "app-server"]
        for key, value in RESTRICTIONS.items():
            arguments += ["-c", f"{key}={json.dumps(value)}"]
        environment = {name: os.environ[name] for name in INHERITED if os.environ.get(name)}
        process = subprocess.Popen(arguments, cwd=directory, env=environment,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   text=True, encoding="utf-8", start_new_session=True)
        incoming = queue.Queue()
        watchdog = CliWatchdog(process.pid, timeout)

        def read_output():
            try:
                for line in process.stdout:
                    incoming.put(json.loads(line))
            except Exception:
                incoming.put(None)
            finally:
                incoming.put(None)

        reader = threading.Thread(target=read_output, daemon=True)
        reader.start()

        def ended():
            if watchdog.expired:
                return TimeoutError("Codex extraction call timed out")
            return ModelOutputError("Codex app server ended before completing extraction")

        def write(message):
            try:
                process.stdin.write(json.dumps(message) + "\n")
                process.stdin.flush()
            except OSError:
                raise ended() from None

        def send(identifier, method, params):
            write({"id": identifier, "method": method, "params": params})

        def receive():
            remaining = watchdog.remaining()
            if remaining <= 0:
                raise TimeoutError("Codex extraction call timed out")
            try:
                event = incoming.get(timeout=remaining)
            except queue.Empty:
                raise TimeoutError("Codex extraction call timed out") from None
            if event is None:
                raise ended()
            if not isinstance(event, dict):
                raise ModelOutputError("Codex wrote an unreadable event")
            # Requests from the server ask the client to approve an action. Never approve, execute, or return
            # document content through tools, even if a future CLI changes a feature flag's meaning.
            if "method" in event and "id" in event:
                raise ModelOutputError("Codex requested an action during tool-free extraction")
            if "error" in event:
                raise ModelOutputError("Codex rejected the extraction request")
            # Inspect notifications even before thread/start returns, before sending any page data.
            method = event.get("method", "")
            if not isinstance(method, str):
                raise ModelOutputError("Codex wrote an unreadable event")
            if method == "model/rerouted":
                raise ModelOutputError("Codex changed the requested extraction model")
            if method == "thread/compacted":
                raise ModelOutputError("Codex compacted the extraction source")
            if method.startswith(("item/commandExecution/", "item/fileChange/", "item/mcpToolCall/",
                                  "item/autoApprovalReview/", "hook/")):
                raise ModelOutputError("Codex attempted tools during extraction")
            if method in ("item/started", "item/completed"):
                if event["params"]["item"]["type"] not in ("userMessage", "agentMessage", "reasoning"):
                    raise ModelOutputError("Codex attempted tools or compaction during extraction")
            return event

        try:
            send(1, "initialize", {"clientInfo": {"name": "free-extraction", "version": "1"},
                                   "capabilities": {"experimentalApi": True}})
            while receive().get("id") != 1:
                pass
            write({"method": "initialized"})
            yield directory, send, receive, watchdog.progress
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
            reader.join(timeout=1)


MODEL_ID = re.compile(r"[a-zA-Z0-9_.:/-]{1,122}")


def available_models(*, images: bool = False, session=None) -> list[str]:
    """Check all pages in the listing process or in the session about to receive images."""
    models, cursors, refused = [], set(), set()
    with (_app_server(15) if session is None else nullcontext(session)) as (_, send, receive, _):
        cursor = None
        for identifier in range(4, 104):
            send(identifier, "model/list", {"includeHidden": False, "limit": 100, "cursor": cursor})
            while True:
                event = receive()
                if event.get("id") == identifier:
                    break
            result = event.get("result", {})
            entries = result.get("data") if isinstance(result, dict) else None
            if not isinstance(entries, list):
                raise ModelOutputError("Codex returned an invalid model catalog")
            for entry in entries:
                if not isinstance(entry, dict):
                    raise ModelOutputError("Codex returned an invalid model catalog")
                # ModelListResponse v2 defaults an omitted inputModalities to text and image.
                modalities = entry.get("inputModalities", ["text", "image"])
                model = entry.get("model", entry.get("id"))
                if images and (not isinstance(modalities, list) or "image" not in modalities):
                    if isinstance(model, str):
                        refused.add(model)
                    continue
                # Every extraction turn requests EFFORT; a model that does not advertise it is not offered.
                efforts = entry.get("supportedReasoningEfforts") or ()
                if (not entry.get("hidden", False) and isinstance(model, str) and MODEL_ID.fullmatch(model)
                        and model not in models and isinstance(efforts, list)
                        and any(isinstance(option, dict) and option.get("reasoningEffort") == EFFORT for option in efforts)):
                    models.append(model)
            cursor = result.get("nextCursor")
            if cursor is None:
                return [model for model in models if model not in refused]
            if not isinstance(cursor, str) or cursor in cursors:
                raise ModelOutputError("Codex returned an invalid model catalog cursor")
            cursors.add(cursor)
        raise ModelOutputError("Codex model catalog exceeded its page limit")


@dataclass
class CodexCounter:
    model: str
    context_tokens: int = CONTEXT_TOKENS
    source: str = POLICY
    upper_bound: bool = True

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        # Count schema bytes too: constrained output instructions can enter the model's input. This is deliberately
        # conservative for multilingual text and is never compared for equality with Codex's actual usage.
        return FRAMING_TOKENS + len(json.dumps(
            {"system": system, "user": user, "schema": schema}, ensure_ascii=False).encode("utf-8"))

    @property
    def _serving(self) -> bytes:
        # Counts are a pure function of this policy and model: work planned from them stays valid (`tokens.compiled`).
        return hashlib.sha256(json.dumps([self.source, FRAMING_TOKENS, self.context_tokens, self.model]).encode()).digest()

    def identity(self) -> dict:
        return {"source": self.source, "model": self.model, "model_digest": None, "template_tokens": None,
                "input_counting": "upper_bound"}


def _turn_input(user: str, images: Sequence[tuple[str, bytes]] | None) -> list[dict]:
    """Build v2 UserInput blocks only for the ephemeral turn/start write to stdin."""
    inputs: list[dict] = [{"type": "text", "text": user, "text_elements": []}]
    for mime, data in images or ():
        encoded = base64.b64encode(data).decode("ascii")
        inputs.append({"type": "image", "url": f"data:{mime};base64,{encoded}"})
    return inputs


@dataclass
class CodexChat:
    model: str
    url: str = "codex://local"
    timeout: float = EXTRACT_TIMEOUT
    max_tokens: int = 8192

    def counter(self) -> CodexCounter:
        return CodexCounter(self.model)

    def request_body(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> dict:
        return {"model": self.model, "system": system, "user": user, "schema": schema,
                "max_tokens": max_tokens or self.max_tokens, "policy": POLICY}

    def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None,
                 images: Sequence[tuple[str, bytes]] | None = None) -> Reply:
        payload = self.request_body(system=system, user=user, schema=schema, max_tokens=max_tokens)
        return self.complete_request(payload, images=images)

    def complete_request(self, payload: dict, on_text=None, *, images: Sequence[tuple[str, bytes]] | None = None) -> Reply:
        if payload.get("policy") != POLICY or payload.get("model") != self.model:
            raise ValueError("unsupported captured Codex request")
        counted = self.counter().request_tokens(payload["system"], payload["user"], payload["schema"])
        # Only a hydrated capture carries both fields. Direct callers supply the pages separately.
        if "images" in payload or "image_reserve" in payload:
            expected = payload.get("image_reserve")
            if images is not None or type(expected) is not int or expected != image_token_reserve(payload.get("images")):
                raise ModelOutputError("Codex image budget does not match the captured request")
            images = payload["images"]
            counted += expected
        elif images is not None:
            counted += image_token_reserve(images)
        reserve = payload["max_tokens"]
        if type(reserve) is not int or reserve <= 0 or counted + reserve > CONTEXT_TOKENS:
            raise ModelOutputError("Codex request exceeds its conservative input/reply budget")
        started = time.monotonic()
        with _app_server(self.timeout) as session:
            directory, send, receive, progress = session
            if images and self.model not in available_models(images=True, session=session):
                raise ModelOutputError("Codex model unavailable for image input")
            send(2, "thread/start", {"model": self.model, "cwd": directory, "ephemeral": True,
                 "modelProvider": "openai", "allowProviderModelFallback": False,
                 "approvalPolicy": "never", "sandbox": "read-only", "baseInstructions": payload["system"],
                 "developerInstructions": "Return only the requested JSON. Do not use tools or compact the source.",
                 "config": RESTRICTIONS})
            while True:
                event = receive()
                if event.get("id") == 2:
                    result = event["result"]
                    thread = result["thread"]
                    sandbox = result.get("sandbox") or {}
                    if (result.get("model") != self.model or result.get("modelProvider") != "openai"
                            or result.get("approvalPolicy") != "never" or sandbox.get("type") != "readOnly"
                            or sandbox.get("networkAccess") is not False
                            or thread.get("modelProvider") != "openai" or thread.get("ephemeral") is not True
                            or thread.get("path") is not None or thread.get("turns") or not thread.get("id")):
                        raise ModelOutputError("Codex did not confirm the requested ephemeral session")
                    break
            send(3, "turn/start", {"threadId": thread["id"], "model": self.model, "input": _turn_input(payload["user"], images),
                 "outputSchema": _plain(payload["schema"]), "effort": EFFORT})
            text, usage, window, turn = None, None, None, None
            while True:
                event = receive()
                method, params = event.get("method"), event.get("params", {})
                if event.get("id") == 3:
                    turn = event.get("result", {}).get("turn", {}).get("id")
                current = turn and params.get("threadId") == thread["id"] and params.get("turnId") == turn
                if current and method in ("item/agentMessage/delta", "item/reasoning/textDelta",
                                          "item/reasoning/summaryTextDelta"):
                    if isinstance(params.get("delta"), str) and params["delta"]:
                        progress()
                if method == "item/completed" and params["item"]["type"] == "agentMessage":
                    text = params["item"]["text"]
                    if current and text:
                        progress()
                if method == "item/agentMessage/delta" and on_text is not None:
                    if not isinstance(params.get("delta"), str):
                        raise ModelOutputError("Codex wrote an unreadable preview")
                    on_text(params["delta"])
                if method == "thread/tokenUsage/updated":
                    usage = params["tokenUsage"]["total"]
                    window = params["tokenUsage"].get("modelContextWindow")
                if method == "turn/completed":
                    if params["turn"]["status"] != "completed" or not isinstance(text, str):
                        raise ModelOutputError("Codex extraction did not complete successfully")
                    break
            if (not isinstance(usage, dict) or type(window) is not int or window < CONTEXT_TOKENS
                    or type(usage.get("inputTokens")) is not int or not 0 < usage["inputTokens"] <= counted):
                raise ModelOutputError("Codex input/context budget was not verified")
            if type(usage.get("outputTokens")) is not int or not 0 <= usage["outputTokens"] <= reserve:
                raise ModelOutputError("Codex reply exceeded its reserved output budget")
            return Reply(text, usage["inputTokens"], usage["outputTokens"], "stop", time.monotonic() - started)
