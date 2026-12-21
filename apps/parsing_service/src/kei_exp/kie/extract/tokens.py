"""Input budgeting before a request is sent (design §8).

For vLLM, `/tokenize` renders the adapter's `tokenize_body` with the served model's chat template and tokenizer.
It returns the input count and served context (`max_model_len`). Exact counts are checked against the reported
prompt usage after inference. Compatible HTTP, Codex CLI and Claude Code have upper-bound policies. GLiFormer
supplies a native counter for field reads.
"""
from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

import requests

_ORIG_REQUESTS_POST = requests.post
_THREAD_LOCAL = threading.local()


def _session_post(url: str, *, json: dict, timeout: float, **kwargs):
    if requests.post is not _ORIG_REQUESTS_POST:
        return requests.post(url, json=json, timeout=timeout, **kwargs)
    session = getattr(_THREAD_LOCAL, "session", None)
    if session is None:
        session = requests.Session()
        _THREAD_LOCAL.session = session
    return session.post(url, json=json, timeout=timeout, **kwargs)

if TYPE_CHECKING:
    from kei_exp.kie.extract.models import Router

SOURCE = "vllm:/tokenize"
# Counts already made within one durable extraction attempt (`counting`). A durable planning round replays every earlier
# round's planning, so nearly all its counts repeat. A count is reused only inside the attempt that made it (attempts,
# and so tenants, share nothing), only at the same served tokenizer and template (`_serving`: the endpoint, model,
# request headers, served context and the token ids the server rendered for this round's probe) and only for the
# identical body, in the order it is sent. vLLM reports no tokenizer or template revision, so the probe is a fingerprint
# text (`PROBE_SYSTEM`, `PROBE_USER`: scripts, digits, whitespace, punctuation, JSON) that a changed tokenizer or template
# is very likely to render differently. Outside an attempt, when the server returns no probe token ids or no served
# context, or for a body that is not JSON, every count is sent. A change the fingerprint does not show (a replica behind
# the same URL with another tokenizer) is caught by the served prompt count each call reports: a call whose count
# differs fails and drops its attempt's counts (`forget`). Keys are fixed-size digests, so the cap is in bytes: the
# process keeps at most CACHED_COUNTS counts over all attempts (each under ENTRY_BYTES with its key and entry, so at
# most CACHED_BYTES), the least recently used first out, and at most CACHED_ATTEMPTS attempts; an attempt's counts are
# dropped when it is acknowledged. Durable planning reads saved replies and captures pending calls on one thread,
# so request sizing stays inside the attempt's counting context.
CACHED_BYTES = 16 * 1024 * 1024
ENTRY_BYTES = 256
CACHED_COUNTS = CACHED_BYTES // ENTRY_BYTES
CACHED_ATTEMPTS = 8
_attempts: OrderedDict[str, OrderedDict[bytes, int]] = OrderedDict()
_kept = 0  # counts kept over all attempts
_attempts_lock = threading.Lock()
_attempt: ContextVar[str | None] = ContextVar("counting_attempt", default=None)
_reuse_compiled: ContextVar[bool] = ContextVar("counting_reuse_compiled", default=True)
# Work a planning round compiled from kept counts and saved replies (`unified.extract`: a finished entry, read and
# published) is scoped to its attempt and served tokenizers. `forget` drops both caches, but their LRUs are independent:
# count eviction does not evict work, and work eviction leaves counts. Work keeps the last CACHED_ATTEMPTS attempts
# accessed for work, with no per-attempt byte or version cap: every distinct key, including successive tokenizer
# fingerprints and before/after-verification phases, stays until the attempt is forgotten or evicted from this cache.
# It is derived, never authoritative: a fresh process compiles it again.
_compiled: OrderedDict[str, dict[bytes, Any]] = OrderedDict()


@contextmanager
def counting(attempt: str, *, reuse_compiled: bool = True) -> Iterator[None]:
    """Counts made inside are kept for the rest of `attempt`'s planning rounds in this process."""
    token = _attempt.set(attempt)
    reuse_token = _reuse_compiled.set(reuse_compiled)
    try:
        yield
    finally:
        _reuse_compiled.reset(reuse_token)
        _attempt.reset(token)


@contextmanager
def without_compiled_reuse() -> Iterator[None]:
    """Keep token counts cached while disabling compiled-entry reuse (e.g. Desktop per-round Publications)."""
    token = _reuse_compiled.set(False)
    try:
        yield
    finally:
        _reuse_compiled.reset(token)


def forget(attempt: str) -> None:
    """Drop an attempt's kept counts and compiled work once it has ended, or once a count may be stale."""
    global _kept
    with _attempts_lock:
        _kept -= len(_attempts.pop(attempt, ()))
        _compiled.pop(attempt, None)


def compiled(key: Any, counters: Iterable[TokenCounter]) -> tuple[tuple | None, Any]:
    """The work kept under `key` for the attempt being planned (None if none is), and where to keep new work (None
    while the counts `counters` make are not kept: outside an attempt, or a counter without a `_serving` identity:
    a server without a probe fingerprint; Codex's and Claude Code's computed reservations have one from their policy and model)."""
    if not _reuse_compiled.get():
        return None, None
    attempt, servings = _attempt.get(), [getattr(counter, "_serving", None) for counter in counters]
    if attempt is None or not servings or None in servings:
        return None, None
    name = _digest([[serving.hex() for serving in servings], key])
    with _attempts_lock:
        kept = _compiled.setdefault(attempt, {})
        _compiled.move_to_end(attempt)
        while len(_compiled) > CACHED_ATTEMPTS:
            _compiled.popitem(last=False)
        return (kept, name), kept.get(name)


def keep_compiled(place: tuple, work: Any) -> None:
    kept, name = place
    with _attempts_lock:
        # `forget` or work-LRU eviction may detach this place while work is compiled. Even if the attempt re-enters
        # the cache meanwhile, the old place cannot restore it or write into its replacement.
        if _compiled.get(_attempt.get()) is kept:
            kept[name] = work


def kept() -> int:
    """How many counts the process keeps now, over all attempts."""
    with _attempts_lock:
        return _kept


def _keep(attempt: str, counted: OrderedDict[bytes, int], key: bytes, count: int) -> None:
    """Keep one count, evicting the least recently used ones over the caps; caller holds the lock."""
    global _kept
    if _attempts.get(attempt) is not counted:  # forgotten (or evicted) while this count was being sent
        return
    _attempts.move_to_end(attempt)
    if key not in counted:
        _kept += 1
    counted[key] = count
    counted.move_to_end(key)
    while len(_attempts) > CACHED_ATTEMPTS:
        _kept -= len(_attempts.popitem(last=False)[1])
    while _kept > CACHED_COUNTS:  # the current attempt is last: older attempts' counts go first
        oldest, entries = next(iter(_attempts.items()))
        if entries:
            entries.popitem(last=False)
            _kept -= 1
        if not entries and oldest != attempt:
            del _attempts[oldest]


def _digest(value: Any) -> bytes:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode()).digest()


# The text of the request that reads the served context, a fingerprint of the served tokenizer and chat template: many
# scripts, digits, whitespace runs, punctuation and JSON, so a changed tokenizer or template renders other token ids.
PROBE_SYSTEM = ("Fingerprint of the served tokenizer and chat template. Words, digits 0123456789 3.14159 -42 1e10 "
                "1,234.56 12/10/2026, punctuation !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~ tabs\tand  runs   of    spaces"
                "\nnew lines\r\nand\n\nparagraphs.")
PROBE_USER = ("Accents àèéìòù ÀÉÌ ÄÖÜß ñç œæ ø å, Ελληνικά, Русский, 中文字符, 日本語のかなカナ, 한국어, العربية, עברית, "
              "हिन्दी, ไทย, emoji 🙂🚀👍🏽, symbols € £ ¥ © ® ™ ° ± × ÷ → ∑ √ ∞ ≤ ≠. "
              '{"record": [{"id": 1, "name": "Ölmühle", "value": null, "ok": true}]} <tag a="x">text</tag> '
              "```code``` # Heading * item - item")
# The reply schema of the request that reads the served context: a template extractor renders no request without one.
PROBE_SCHEMA = {"type": "object", "properties": {"probe": {"type": ["string", "null"]}}, "required": ["probe"],
                "additionalProperties": False}


class BudgetUnavailable(Exception):
    """No verified way to count this endpoint's requests; the grounded path refuses before any extraction call."""


class Http(Protocol):
    def post(self, url: str, json: dict, timeout: float, **kwargs) -> Any: ...


class Countable(Protocol):
    """What a counter needs of a chat adapter."""
    url: str
    model: str
    headers: dict

    def tokenize_body(self, *, system: str, user: str, schema: dict | None = None) -> dict: ...


@dataclass
class TokenCounter:
    source: str
    model: str
    context_tokens: int | None
    _chat: Any = field(default=None, repr=False)
    _http: Any = field(default=None, repr=False)
    _base: str = ""
    _serving: bytes | None = None  # what fixes this endpoint's answers now; None keeps no count
    probes: list[dict] = field(default_factory=list)  # calibration requests sent to the model: none on /tokenize

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        """The input tokens of one system+user request as the server will count them."""
        body = self._chat.tokenize_body(system=system, user=user, schema=schema)
        attempt = _attempt.get()
        if attempt is None or self._serving is None:
            return self._post(body)["count"]
        try:  # the body as sent: key order is kept, a template may read it
            key = hashlib.sha256(self._serving + _digest(body)).digest()
        except (TypeError, ValueError):  # not JSON: the request itself will say so
            return self._post(body)["count"]
        with _attempts_lock:
            counted = _attempts.setdefault(attempt, OrderedDict())
            if key in counted:
                _attempts.move_to_end(attempt)
                counted.move_to_end(key)
                return counted[key]
        count = self._post(body)["count"]
        with _attempts_lock:
            _keep(attempt, counted, key, count)
        return count

    def identity(self) -> dict:
        return {"source": self.source, "model": self.model, "model_digest": None, "template_tokens": None}

    def _post(self, body: dict) -> dict:
        headers = getattr(self._chat, "headers", None)
        if self._http is requests and requests.post is _ORIG_REQUESTS_POST:
            response = _session_post(f"{self._base}/tokenize", json=body, timeout=60,
                                     **({"headers": headers} if headers else {}))
        else:
            response = self._http.post(f"{self._base}/tokenize", json=body, timeout=60,
                                       **({"headers": headers} if headers else {}))
        response.raise_for_status()
        return response.json()


class CompatibleCounter(TokenCounter):
    """Reserve UTF-8 bytes for the complete input, including a second copy of the schema in response_format."""
    upper_bound = True

    def __init__(self, chat):
        from kei_exp.kie.extract.llm import COMPATIBLE_FRAMING
        policy = "openai-compatible:utf8-budget-v1"
        self.framing = COMPATIBLE_FRAMING
        super().__init__(policy, chat.model, chat.context_tokens, _chat=chat,
                         _serving=_digest([policy, self.framing, chat.url, chat.model, chat.context_tokens]))

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        body = self._chat.request_body(system=system, user=user, schema=schema)
        body.pop("max_tokens")  # generation has its own reserve
        return self.framing + len(json.dumps(body, ensure_ascii=False).encode("utf-8"))

    def identity(self) -> dict:
        return {**super().identity(), "input_counting": "upper_bound"}


def counter_for(chat: Countable, *, http: Http = requests) -> TokenCounter:
    """The counter of the endpoint `chat` sends to, with the context that endpoint serves now."""
    from kei_exp.kie.extract.claude_code import ClaudeCodeChat
    from kei_exp.kie.extract.codex import CodexChat
    from kei_exp.kie.extract.llm import CompatibleChat
    if isinstance(chat, CompatibleChat):
        return CompatibleCounter(chat)
    if isinstance(chat, (CodexChat, ClaudeCodeChat)):
        return chat.counter()
    base = chat.url.split("/v1/", 1)[0].rstrip("/")
    counter = TokenCounter(SOURCE, chat.model, None, _chat=chat, _http=http, _base=base)
    try:
        answer = counter._post(chat.tokenize_body(system=PROBE_SYSTEM, user=PROBE_USER, schema=PROBE_SCHEMA))
    except Exception as error:  # any failure here means the budget cannot be enforced
        raise BudgetUnavailable(f"no /tokenize route counted a request for {chat.model!r} at {base}: {error}") from error
    if "count" not in answer:
        raise BudgetUnavailable(f"no /tokenize route counted a request for {chat.model!r} at {base}")
    counter.context_tokens = answer.get("max_model_len")
    if isinstance(answer.get("tokens"), list) and isinstance(counter.context_tokens, int):
        counter._serving = _digest([base, chat.model, getattr(chat, "headers", None), counter.context_tokens,
                                    answer["tokens"]])
    return counter


def counters_for(chat: Router) -> dict[str, TokenCounter]:
    """The counter of the endpoint each role's calls go to; roles one chat serves share one counter."""
    from kei_exp.kie.extract.gliformer import GLiFormerFields
    counters = {id(client): client.counter() if isinstance(client, GLiFormerFields) else counter_for(client)
                for client in chat.chats().values()}
    return {role: counters[id(client)] for role, client in chat.chats().items()}
