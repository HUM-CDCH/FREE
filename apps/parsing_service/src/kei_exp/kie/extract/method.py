"""Explicit experimental choices. Omitted options retain the captured production reference."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_serializer, model_validator

GroundingChoice = Literal["semantic", "quoted", "spans", "off"]

_STOP_CALLBACK: ContextVar[Callable[[], bool] | None] = ContextVar("extract_stop_callback", default=None)


@contextmanager
def cooperative_stop(callback: Callable[[], bool] | None) -> Iterator[None]:
    """Bind a cooperative wall-clock stop predicate for the current extraction dispatch."""
    if callback is None:
        yield
        return
    token = _STOP_CALLBACK.set(callback)
    try:
        yield
    finally:
        _STOP_CALLBACK.reset(token)


def stop_requested(callback: Callable[[], bool] | None = None) -> bool:
    """Whether the caller's cooperative deadline predicate requests stopping before admitting new work."""
    fn = callback if callback is not None else _STOP_CALLBACK.get()
    return bool(fn is not None and fn())


class ArticleOptions(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    context: Literal["full", "bounded"] = "full"
    context_tokens: int = Field(default=12288, ge=8192)
    overlap_passages: int = Field(default=0, ge=0, le=2)
    grounding: GroundingChoice = "semantic"
    evidence_policy: Literal["schema"] | None = None
    rendering: Literal["structured"] | None = None
    grouping: Literal["structural"] | None = None
    grounding_overflow: Literal["windows"] | None = None
    reading: Literal["source_batch", "source_spans"] | None = None
    document_overflow: Literal["batches"] | None = None
    batches_version: Literal[1, 2] | None = None
    form_layout: Literal["spatial"] | None = None
    field_localization: Literal["sections"] | None = None
    allow_partial_localization: bool | None = None
    reply_budget: Literal["context"] | None = None
    row_blocks: Literal["auto"] | None = None
    object_batches: Literal["split"] | None = None

    @field_validator("batches_version", mode="before")
    @classmethod
    def strict_batches_version(cls, value):
        # Enforce strict JSON integer representation: reject bools, strings, floats, and null.
        if value is None or isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("batches_version must be integer 1 or 2")
        return value

    @model_serializer(mode="wrap")
    def serialized(self, handler):
        result = handler(self)
        for key in ("evidence_policy", "rendering", "grouping", "grounding_overflow", "reading",
                    "document_overflow", "batches_version", "form_layout", "field_localization",
                    "allow_partial_localization", "reply_budget", "row_blocks", "object_batches"):
            if result.get(key) is None:
                result.pop(key, None)
        return result

    @model_validator(mode="after")
    def coherent(self):
        if self.evidence_policy is not None and self.grounding not in {"quoted", "spans"}:
            raise ValueError("schema evidence policy requires quoted or span grounding")
        if self.grounding_overflow is not None and self.grounding == "off":
            raise ValueError("grounding overflow windows require verification")
        if self.context == "full" and self.overlap_passages:
            raise ValueError("overlap applies to bounded contexts only")
        if self.grouping is not None and self.context != "bounded":
            raise ValueError("structural grouping requires bounded contexts")
        if self.allow_partial_localization is not None and self.field_localization is None:
            raise ValueError("allow_partial_localization requires field_localization")
        return self


# Article uses the same explicit defaults in Studio and the Parsing Service.
REFERENCE = ArticleOptions(grounding_overflow="windows", reading="source_spans",
                           document_overflow="batches", batches_version=2,
                           row_blocks="auto", object_batches="split")


class LimitedCounter:
    """Count the exact serving template while enforcing a fixed experimental context ceiling."""
    def __init__(self, counter, limit: int):
        self.counter = counter
        self.upper_bound = getattr(counter, "upper_bound", False)
        self.context_tokens = min(counter.context_tokens, limit)

    def request_tokens(self, system: str, user: str, schema=None) -> int:
        return self.counter.request_tokens(system, user, schema)

    def identity(self) -> dict:
        return self.counter.identity()
