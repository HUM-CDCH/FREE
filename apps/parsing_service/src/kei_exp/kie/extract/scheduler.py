"""Local in-process parallel call scheduler reusing FREE's NeedsCall capture-and-replay contract."""
from __future__ import annotations

import concurrent.futures
import contextvars
import os
import threading
from collections.abc import Callable
from contextlib import contextmanager
from typing import Any

from kei_exp.kie.extract.calls import Call, execute_local
from kei_exp.kie.extract.durable import (
    NeedsCall,
    call_identity_key,
    call_priority,
    digest,
    planner_ahead,
    validate_call_budget,
)
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.method import stop_requested
from kei_exp.kie.extract.models import ROLE
from kei_exp.kie.extract.tokens import TokenCounter


def _is_deadline_stop(exc: BaseException) -> bool:
    return type(exc).__name__ == "_DeadlineStop"


_ACTIVE_SCHEDULER: contextvars.ContextVar["LocalCallScheduler | None"] = contextvars.ContextVar(
    "kei_exp_active_local_scheduler", default=None
)
_SCHEDULING_HINT: contextvars.ContextVar[tuple[int, int | None] | None] = contextvars.ContextVar(
    "kei_exp_scheduling_hint", default=None
)


def _env_nonneg_int(name: str) -> int:
    raw = os.environ.get(name, "0").strip()
    try:
        val = int(raw or "0")
    except ValueError:
        return 0
    return max(0, val)


def estimate_inflight_tokens(
    counted: int | None,
    max_tokens: int | None,
    *,
    system: str = "",
    user: str = "",
) -> int:
    """Estimate active KV-cache tokens for worker-boundary backpressure and LPT queue ordering."""
    base = counted if counted is not None else max(1, (len(system) + len(user)) // 4)
    reserve = min(max(0, int(max_tokens)), 4096) if max_tokens is not None else 0
    return max(0, int(base)) + reserve


@contextmanager
def scheduling_hint(*, group_idx: int = 0, est_tokens: int | None = None):
    """Attach optional worker-queue grouping/size hint without altering CapturePlanner identity."""
    token = _SCHEDULING_HINT.set((int(group_idx), int(est_tokens) if est_tokens is not None else None))
    try:
        yield
    finally:
        _SCHEDULING_HINT.reset(token)


class EndpointBackpressure:
    """Per-endpoint concurrency and in-flight KV-token gate enforced at worker execution boundaries.

    Includes an `inflight == 0` bypass on the token budget so single valid requests up to 32,768 tokens
    never deadlock when `max_tokens` is smaller than that single request.
    """

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._active: dict[str, dict[str, int]] = {}

    def acquire(
        self,
        endpoint: str,
        estimated_tokens: int,
        *,
        max_inflight: int = 0,
        max_tokens: int = 0,
    ) -> int:
        est = max(0, int(estimated_tokens))
        key = endpoint or ""
        with self._cond:
            while True:
                state = self._active.setdefault(key, {"requests": 0, "tokens": 0})
                cur_req = state["requests"]
                cur_tok = state["tokens"]
                req_ok = max_inflight <= 0 or cur_req < max_inflight
                tok_ok = max_tokens <= 0 or cur_req == 0 or (cur_tok + est <= max_tokens)
                if req_ok and tok_ok:
                    state["requests"] = cur_req + 1
                    state["tokens"] = cur_tok + est
                    return est
                self._cond.wait(timeout=0.5)

    def release(self, endpoint: str, estimated_tokens: int) -> None:
        key = endpoint or ""
        est = max(0, int(estimated_tokens))
        with self._cond:
            state = self._active.get(key)
            if state is None:
                return
            state["requests"] = max(0, state["requests"] - 1)
            state["tokens"] = max(0, state["tokens"] - est)
            if state["requests"] == 0 and state["tokens"] == 0:
                self._active.pop(key, None)
            self._cond.notify_all()

    @contextmanager
    def slot(
        self,
        endpoint: str,
        estimated_tokens: int,
        *,
        max_inflight: int = 0,
        max_tokens: int = 0,
    ):
        if max_inflight <= 0 and max_tokens <= 0:
            yield
            return
        charged = self.acquire(
            endpoint,
            estimated_tokens,
            max_inflight=max_inflight,
            max_tokens=max_tokens,
        )
        try:
            yield
        finally:
            self.release(endpoint, charged)

    def snapshot(self, endpoint: str = "") -> tuple[int, int]:
        with self._cond:
            state = self._active.get(endpoint or "", {})
            return state.get("requests", 0), state.get("tokens", 0)


SHARED_BACKPRESSURE = EndpointBackpressure()


def active_scheduler(target: Any = None) -> "LocalCallScheduler | None":
    """Return the explicit or active local scheduler for `target`, or None under durable runtime."""
    if target is not None:
        if getattr(target, "runtime", None) is not None:
            return None
        explicit = getattr(target, "scheduler", None)
        if explicit is not None:
            return explicit
    return _ACTIVE_SCHEDULER.get()


class LocalCallScheduler:
    """In-memory `NeedsCall` capture-and-replay driver for non-durable `run.dispatch(..., chunks > 1)`.

    Mirrors `CapturePlanner` + `extract_workflow` (`durable_extract.py:389-446`):
    - Same call identity keys (`digest([base, ordinal])`), priorities, budget checks, and `ahead()` ordering.
    - Never sets `Router.runtime`, keeping `durable = False` and avoiding any `retained.*` DB side effects.
    - Replays completed cached results even after `should_stop()` becomes True, gating only uncached admission.
    """

    def __init__(
        self,
        *,
        chunks: int = 1,
        start_page: int | None = None,
        counters: dict[str, Any] | None = None,
        should_stop: Callable[[], bool] | None = None,
        max_inflight_tokens: int | None = None,
        max_endpoint_inflight: int | None = None,
        backpressure: EndpointBackpressure | None = None,
    ) -> None:
        self.chunks = max(1, int(chunks))
        self.start_page = start_page
        self.counters = counters or {}
        self.user_should_stop = should_stop
        self.max_inflight_tokens = max_inflight_tokens
        self.max_endpoint_inflight = max_endpoint_inflight
        self._backpressure = backpressure if backpressure is not None else EndpointBackpressure()
        self._lock = threading.Lock()
        self._ordinals: dict[str, int] = {}
        self._results: dict[str, tuple[Any, list[Call]]] = {}
        self._pending: dict[str, tuple[str, int, Callable[[], tuple[Any, list[Call]]]]] = {}
        self._queue_meta: dict[str, tuple[int, int, int, int, int]] = {}
        self._ahead_depth: int = 0
        self.priorities: dict[str, int] = {}
        self.roles: dict[str, str] = {}
        self._prep_memo: dict[Any, Any] = {}
        self._admission_disabled: bool = False
        self._replayed_in_pass: int = 0
        self._replayed_keys: set[str] = set()
        self._seen_in_pass: set[str] = set()
        self._last_seen_in_pass: set[str] = set()
        self._expected_replay_keys: set[str] | None = None
        self._deadline_exc: BaseException | None = None

    @property
    def has_cached_results(self) -> bool:
        with self._lock:
            return bool(self._results)

    @property
    def admission_disabled(self) -> bool:
        return self._admission_disabled

    def memo(self, key: Any, factory: Callable[[], Any]) -> Any:
        """Memoize pure per-run source/table prep across replay rounds."""
        with self._lock:
            if key in self._prep_memo:
                return self._prep_memo[key]
        value = factory()
        with self._lock:
            return self._prep_memo.setdefault(key, value)

    @contextmanager
    def ahead(self):
        """Admit calls captured inside before earlier pending calls in the same round."""
        with self._lock:
            self._ahead_depth += 1
        try:
            with planner_ahead(self._pending):
                yield
        finally:
            with self._lock:
                self._ahead_depth -= 1

    def wrap_should_stop(self, should_stop: Callable[[], bool] | None) -> Callable[[], bool] | None:
        """Allow completed cached calls to replay before cooperative stop cuts off uncached work."""
        if should_stop is None:
            return None

        def _effective_stop() -> bool:
            with self._lock:
                disabled = self._admission_disabled
                if disabled and self._expected_replay_keys is not None:
                    if not self._expected_replay_keys.issubset(self._replayed_keys):
                        return False
                elif self._replayed_in_pass < len(self._results):
                    return False
            if disabled:
                return True
            return bool(should_stop())

        return _effective_stop

    def is_cached(
        self,
        chat: Chat,
        *,
        stage: str,
        record: int | None,
        system: str,
        user: str,
        schema: dict,
        max_tokens: int | None = None,
        unit: str | None = None,
        source_only: bool = False,
    ) -> bool:
        """Check without mutating ordinals whether the next matching call already has a cached reply."""
        scope = digest({"source": user, "stage": stage, "record": record if unit is None else unit})
        identity = {
            "scope": scope,
            "system": system,
            "schema": schema,
            "model": chat.model,
            "max_tokens": max_tokens,
            "bounded": getattr(chat, "max_whitespace", None),
        }
        if source_only:
            identity["sourceOnly"] = True
        base = digest(identity)
        with self._lock:
            ordinal = self._ordinals.get(base, 0)
            key = digest([base, ordinal])
            return key in self._results

    def complete(
        self,
        chat: Chat,
        *,
        stage: str,
        record: int | None,
        system: str,
        user: str,
        schema: dict,
        max_tokens: int | None = None,
        counter: TokenCounter | None = None,
        minimum_reply_tokens: int | None = None,
        unit: str | None = None,
        page: int | None = None,
        require_object: bool = False,
        source_only: bool = False,
    ) -> tuple[Any, list[Call]]:
        priority = call_priority(self.start_page, page)
        key, _scope, _ordinal = call_identity_key(
            self._ordinals,
            self._lock,
            stage=stage,
            record=record,
            system=system,
            user=user,
            schema=schema,
            model=chat.model,
            max_tokens=max_tokens,
            max_whitespace=getattr(chat, "max_whitespace", None),
            unit=unit,
            source_only=source_only,
        )
        with self._lock:
            self._seen_in_pass.add(key)
            cached = self._results.get(key)
            if cached is not None:
                self._replayed_in_pass += 1
                self._replayed_keys.add(key)
                return cached
            disabled = self._admission_disabled
            deadline_exc = self._deadline_exc

        if disabled:
            if stage == "grounding":
                if deadline_exc is not None:
                    raise type(deadline_exc)("deadline_partial")
                if hasattr(chat, "_should_stop"):
                    if stop_requested(chat._should_stop):
                        chat.complete(system="", user="", schema=None)
                    from kei_exp.kie.extract.article import _DeadlineStop
                    raise _DeadlineStop("deadline_partial")
            if hasattr(chat, "_should_stop") and stop_requested(chat._should_stop):
                chat.complete(system="", user="", schema=None)
            return None, [
                Call(stage, record, None, None, 0.0, None, False, "cooperative deadline reached")
            ]

        role = ROLE[stage]
        active_counter = counter or self.counters.get(role)
        counted_input: int | None = None
        reserve = max_tokens
        if active_counter is not None:
            count, context, reserve = validate_call_budget(
                active_counter, system, user, schema, max_tokens, minimum_reply_tokens, chat
            )
            counted_input = count
            if minimum_reply_tokens is not None:
                reserve = min(reserve, context - count)

        hint = _SCHEDULING_HINT.get()
        group_idx = hint[0] if hint is not None else 0
        est_tokens = (
            hint[1]
            if (hint is not None and hint[1] is not None)
            else estimate_inflight_tokens(counted_input, reserve, system=system, user=user)
        )
        exec_chat = (
            chat._inner
            if (hasattr(chat, "_should_stop") and hasattr(chat, "_inner"))
            else chat
        )
        endpoint_url = getattr(exec_chat, "url", None) or ""
        ep_cap = (
            0
            if not endpoint_url
            else (
                self.max_endpoint_inflight
                if self.max_endpoint_inflight is not None
                else (_env_nonneg_int("KEI_MAX_ENDPOINT_INFLIGHT") or self.chunks)
            )
        )
        tok_cap = (
            self.max_inflight_tokens
            if self.max_inflight_tokens is not None
            else _env_nonneg_int("KEI_MAX_INFLIGHT_TOKENS")
        )

        def _invoke() -> tuple[Any, list[Call]]:
            with self._backpressure.slot(endpoint_url, est_tokens, max_inflight=ep_cap, max_tokens=tok_cap):
                return execute_local(
                    exec_chat,
                    stage=stage,
                    record=record,
                    system=system,
                    user=user,
                    schema=schema,
                    max_tokens=reserve,
                    counter=active_counter,
                    require_object=require_object,
                )

        with self._lock:
            seq = len(self._pending)
            ahead_rank = 0 if self._ahead_depth > 0 else 1
            self._pending[key] = (role, priority, _invoke)
            self._queue_meta[key] = (ahead_rank, priority, group_idx, -est_tokens, seq)
            self.roles[key] = role
            self.priorities[key] = priority
        raise NeedsCall()

    def run(self, fn: Callable[[], Any]) -> Any:
        """Execute `fn` across capture-and-replay rounds until completion, deadline stop, or provider error."""
        running: dict[str, tuple[str, concurrent.futures.Future]] = {}
        ended: set[str] = set()
        stop_admitting = False
        provider_error: BaseException | None = None
        deadline_triggered = False

        def drain_one(*, wait: bool = True) -> None:
            nonlocal stop_admitting, provider_error, deadline_triggered
            if not running:
                return
            if wait:
                concurrent.futures.wait(
                    [fut for _, fut in running.values()],
                    return_when=concurrent.futures.FIRST_COMPLETED,
                )
            for key, (_, fut) in list(running.items()):
                if not fut.done():
                    continue
                ended.add(key)
                del running[key]
                try:
                    res = fut.result()
                except BaseException as exc:
                    if _is_deadline_stop(exc):
                        deadline_triggered = True
                        stop_admitting = True
                        with self._lock:
                            if self._deadline_exc is None:
                                self._deadline_exc = exc
                    else:
                        stop_admitting = True
                        if provider_error is None:
                            provider_error = exc
                else:
                    with self._lock:
                        self._results[key] = res

        def drain_all() -> None:
            while running:
                drain_one(wait=True)

        self._admission_disabled = False
        self._deadline_exc = None
        self._last_seen_in_pass = set()
        self._expected_replay_keys = None
        active_token = _ACTIVE_SCHEDULER.set(self)
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=self.chunks * 2) as pool:
                try:
                    while True:
                        if self.user_should_stop is not None and self.user_should_stop():
                            deadline_triggered = True
                            stop_admitting = True
                        if stop_admitting:
                            break
                        with self._lock:
                            self._ordinals.clear()
                            self._pending.clear()
                            self._queue_meta.clear()
                            self.roles.clear()
                            self.priorities.clear()
                            self._replayed_in_pass = 0
                            self._replayed_keys.clear()
                            self._seen_in_pass.clear()
                        try:
                            result = fn()
                        except NeedsCall:
                            with self._lock:
                                self._last_seen_in_pass = set(self._seen_in_pass)
                        else:
                            with self._lock:
                                self._last_seen_in_pass = set(self._seen_in_pass)
                            if running:
                                with self._lock:
                                    before = len(self._results)
                                drain_all()
                                if provider_error is not None:
                                    raise provider_error
                                if deadline_triggered or (
                                    self.user_should_stop is not None and self.user_should_stop()
                                ):
                                    deadline_triggered = True
                                    break
                                with self._lock:
                                    after = len(self._results)
                                if after > before:
                                    continue
                            return result

                        if self.user_should_stop is not None and self.user_should_stop():
                            deadline_triggered = True
                            stop_admitting = True
                            break

                        with self._lock:
                            pending_items = sorted(
                                self._pending.items(),
                                key=lambda kv: self._queue_meta.get(kv[0], (1, kv[1][1], 0, 0, 0)),
                            )

                        for key, (role, _priority, call_fn) in pending_items:
                            if key in running:
                                continue
                            if key in ended:
                                raise RuntimeError("capture_replanned")
                            if sum(1 for r, _ in running.values() if r == role) < self.chunks:
                                ctx = contextvars.copy_context()
                                running[key] = (role, pool.submit(ctx.run, call_fn))

                        if not running:
                            raise RuntimeError("nothing_planned")

                        drain_one(wait=True)
                        if provider_error is not None:
                            break
                        if deadline_triggered or (
                            self.user_should_stop is not None and self.user_should_stop()
                        ):
                            deadline_triggered = True
                            stop_admitting = True
                            break
                except BaseException:
                    drain_all()
                    raise

                drain_all()
                if provider_error is not None:
                    raise provider_error

            # Final replay-only pass after cooperative stop / _DeadlineStop (admission disabled)
            with self._lock:
                self._admission_disabled = True
                self._ordinals.clear()
                self._pending.clear()
                self._queue_meta.clear()
                self.roles.clear()
                self.priorities.clear()
                self._replayed_in_pass = 0
                self._replayed_keys.clear()
                self._seen_in_pass.clear()
                self._expected_replay_keys = self._last_seen_in_pass & set(self._results.keys())
            return fn()
        finally:
            _ACTIVE_SCHEDULER.reset(active_token)
            with self._lock:
                self._admission_disabled = False
                self._ordinals.clear()
                self._pending.clear()
                self._queue_meta.clear()
                self.roles.clear()
                self.priorities.clear()
                self._replayed_in_pass = 0
                self._replayed_keys.clear()
                self._seen_in_pass.clear()
                self._last_seen_in_pass.clear()
                self._expected_replay_keys = None
                self._prep_memo.clear()
