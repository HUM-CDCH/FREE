"""Decode historical Article and Catalog settings without loading their execution engines."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Literal, Self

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


# Before the PDF reader, Studio and the Parsing Service shared this explicit Article pin.
REFERENCE = ArticleOptions(grounding_overflow="windows", reading="source_spans",
                           document_overflow="batches", batches_version=2,
                           row_blocks="auto", object_batches="split")


# Pinned text-reader options. Execution and discovery are loaded only for a historical selection.
DEFAULT_ENTRY_VERSION = 13
DEFAULTS_VERSION = 12
ITEM = "_item_text"


class UnifiedOptions(BaseModel):
    """`options.unified`: the versioned defaults the method was admitted under and the overrides of its controls,
    absent where the defaults apply. Budgets change how primary text is partitioned, never how much of it is read."""
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)  # as Studio's schema: "yes" is no boolean
    defaults: Literal[12]  # DEFAULTS_VERSION
    input_tokens: int | None = Field(default=None, ge=512, le=1_048_576)
    output_tokens: int | None = Field(default=None, ge=64, le=65_536)
    overlap: int | None = Field(default=None, ge=0, le=4)
    candidates: int | None = Field(default=None, ge=1, le=1024)
    headings: bool | None = None
    entry_version: Literal[10, 11, 12, 13] | None = Field(default=None, exclude_if=lambda value: value is None)
    row_blocks: Literal["auto"] | None = Field(default=None, exclude_if=lambda value: value is None)
    document_links: Literal["lexical"] | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_validator("entry_version")
    @classmethod
    def _recorded_entry_version(cls, version: int | None) -> int:
        if version is None:
            raise ValueError("omit entry_version to use Catalog entry version 9")
        return version

    @model_validator(mode="after")
    def _validate_pins(self) -> Self:
        if "row_blocks" in self.model_fields_set and self.row_blocks is None:
            raise ValueError("omit row_blocks instead of passing null")
        if "document_links" in self.model_fields_set:
            if self.document_links is None:
                raise ValueError("omit document_links instead of passing null")
            if self.entry_version != 13:
                raise ValueError("document_links requires Catalog entry version 13")
        return self

    def dumped(self) -> dict:
        return self.model_dump(exclude_none=True)

    def setting(self, name: str) -> Any:
        from kei_exp.kie.extract import discovery
        from kei_exp.kie.extract.unified import DEFAULTS

        value = getattr(self, name, None)
        if name == "candidates":
            return discovery.CANDIDATES if value is None else value
        return DEFAULTS[self.defaults][name] if value is None else value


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
