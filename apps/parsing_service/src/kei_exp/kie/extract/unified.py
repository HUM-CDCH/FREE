"""The unified Catalog: one method for every new Catalog Extraction, result version 3.

The request's `options.unified` pins the defaults version and any overrides of its five controls (input ceiling,
reply reserve, overlap, heading context, context-candidate ceiling). Before any model call the effective per-stage budgets are
resolved from the served context into the execution record; general record discovery (`discovery.py`) follows, and
each entry's work is bound to that discovery's digest. All three live in the artifact. Durable execution resumes from
its own committed call outputs (`retained.py`), never from files beside the run. A request the server refuses is a
failed call of its window; a backend that is not ready ends the planning step.
An instruction-model entry call that loops on whitespace gets one bounded-grammar recovery with the same input
and output budget. Both calls remain recorded; only a successful recovery marks the first call recovered.

Every entry is read whole through counted windows of its own text (overlap within the entry), beside the record-free
lines before it when heading context is on. The fields model returns `{value, quote}` candidates, and `_item_text`
for each object in a list. Code, never the model, checks them: the value conforms to its field, the quote is text of
that entry (or, for an inherited scalar, admitted context), and a value is literal where its
printed form lies inside the quote; a yes/no, an allowed label or a derived field may instead be supported by a
quoted passage of the entry, never by a fabricated literal span. Heading context grounds only printed non-Boolean
values; explicitly derived fields may retain supporting heading passages as proposals. A value code locates in its
record's own text is accepted with code's link (`lexical`); a value located outside the record (inherited from a
heading) is accepted only when a separate, independent reading of its field agrees (`verification`).
Typed readings with unmatched values or quotes remain proposals for review. A record field's whose located quote does
not print its value (`value_not_in_quote`) keeps that quote as its Evidence where its record keeps the proposal,
supporting and never verbatim: where the model read it, accepted by nothing (`_links`). The others have no Evidence.
A field's evidence policy can also leave its reading as a proposal.

Merging keeps structure and doubt. Equal observations are one; accepted scalars that disagree go to one counted
arbitration over the supplied candidates, or stay unresolved. A list item is one item across windows only when two
windows saw it with the same occurrence, values and support; an unmatched item at a window cut is kept as a partial
proposal, never joined with another. Document-level fields are read from their own windows over all admitted text.
The lexical document pin links printed scalar metadata after assembly. Earlier selections keep it unverified.
Source accounting, processing and evidence are reported apart. Recall is not measured.
"""
from __future__ import annotations

import contextvars
import hashlib
import json
import re
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, date as _cal_date, datetime
from decimal import Decimal, InvalidOperation
from difflib import SequenceMatcher
from functools import partial
from itertools import pairwise
from pathlib import Path
from typing import Any, Literal, Self

import requests
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from kei_exp.canonical import canonical_json
from kei_exp.failures import TransientBackendError, classify
from kei_exp.kie.blocks import Span
from kei_exp.kie.extract import catalog_selections, discovery, gliformer, tokens
from kei_exp.kie.extract.acceptance import typed_value
from kei_exp.kie.extract.calls import MAX_WHITESPACE, Call, complete, looped
from kei_exp.kie.extract.catalog_result import evidence_link, place, spans_json
from kei_exp.kie.extract.contexts import FURNITURE, HEADINGS, assemble_document, printed_once_in, repeated_section_headers
from kei_exp.kie.extract.discovery import Window, occurrences, plan, ranges_json, split, text_of
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.grounding import running_footer_copies
from kei_exp.kie.extract.locate import GAP, BlockText, _spans, forms, locate, nearly, normalise, printed, raw_range, unspaced
from kei_exp.kie.extract.llm import bounded
from kei_exp.kie.extract.method import stop_requested
from kei_exp.kie.extract.models import ROLE, Router, instruction_chat
from kei_exp.kie.extract.schema import Node, Schema, conform, evidence_policy, json_schema, notes, typed_reading
from kei_exp.kie.extract.source_tools import SourceTools, repeated_header_parts
from kei_exp.kie.extract.stages import Issue, merge
from kei_exp.kie.extract.tokens import counters_for
from kei_exp.kie.extract.windows import Unit
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.pagefile import PageTable, TableCell

EXTRACTION_VERSION = 3
PROMPT_VERSION = 12  # 3: compact discovery places; 4: discovery WINDOW labels name their layout kinds;
# 5: entry, verification and document input retain the horizontal whitespace delimiting empty table cells.
# 6 (defaults 5): verification may correct a scalar, with its complete source quote.
# 7 (defaults 6): the entry call shows the requested value structure and asks for complete values.
# 8: every defaults version shows the full reply schema, included in token counts; replaces the unwrapped structure.
# 9 (defaults 7): ordered heading excerpts, counted selection and literal scalar inheritance.
# 10 (defaults 8): a child record's entry and verification calls read it beside its enclosing record's text
# (`CHILD`; the child verification prompt went with the verification switch).
# 11 (defaults 9): schema-defined peer records versus containers/indices, and complete text expressions.
# 12 (defaults 12): the independent readings of an inherited value (`VERIFY_RECORD` and `VERIFY_RECORDS`, which
# defaults 11 added under version 11) answer with the value alone; no other word of either prompt changed.
RECORD_VERSION = 1  # the execution record's layout
# The entry records' layout and checks, versioned apart from the execution record.
# 2: a value printed in the table row whose cell the quote names is literal there.
# 3: that row is searched cell by cell (a cell spanning rows no longer widens it to them), and only for a quote found in
# exactly one place.
# 4: a list item's values are looked for in its own located occurrence first, so a cell printed in several rows ("Niv.
# 6") is its own row's, never one at a window cut; and text a model copied nearly verbatim is repaired to the source
# (`NEAR`): a quote found nowhere, or a value not printed in its quote, within a few edits of exactly one place.
# 5: an item's unique single-row table occurrence takes priority over repeats in prose; its quoted values are
# located in that row's individual cells first, including repeated partial quotes. A verbatim value continuing
# across segments may extend its partial quote, with every segment kept in the value's evidence.
# 6: an item whose own text is not located (no `_item_text`, or one printed in several rows) is the table row its
# values name, when each value printed in exactly one single-row cell names the same row; its values are then looked
# for in that row first, so a value printed in every row ("Tand, human") is its own row's cell.
# 7: the entry prompt shows the full reply schema instead of a separate unwrapped value structure.
# 8 (defaults 7): shown heading literals may supply scalars; derived and incomplete context stays proposed.
# 9: a proposal its record keeps whose located quote does not print its value (`value_not_in_quote`) links that quote
# as supporting Evidence, never verbatim, the quote's other places as its alternatives. It stays a proposal: nothing
# compares the value with the quote (`_links`). Before, the researcher was shown no source for it.
# 10: a direct field of a top-level list item with a known table row can use only quotes touching its row without crossing a sibling.
# 11: instruction models select a verbatim field's exact source ranges in place of restating it.
# 12: entry prompt notes blank-key cross-page table continuations when object lists span one; checker grounds aligned
# cross-page continuations across non-empty trailing columns, folio/furniture, and repeated headers, and falls
# back to a unique key cell when _item_text is missing or multi-cell.
# 13: discovery excludes repeated top/bottom-margin SectionHeaders after their first observed page (when corroborated
# by parser-labelled furniture or appearing on consecutive pages in that margin slot uncontested by other heading/Title
# or furniture text), adds prompt guidance for cross-break labeled continuations (`DISCOVERY_V13`), isolates
# non-contiguous/masked fragments across all enclosing and nested item-anchored leaves — including repeated identifying
# text within a fragment, direct-field table-row restrictions relative to each owning nested list item (with nested
# direct-key row inference independent of an enclosing row while retaining enclosing fragment constraints), and strict
# exact-single-cell cross-page continuation across literal, supporting, repaired, alternatives, inherited table
# recovery, split identifying cells, and masked furniture — reads outstanding document metadata from the canonical
# unmasked source, reconciles native GLiFormer row scopes (`primary_ranges` for row 0, `{ranges, row}` for sibling
# rows >= 1) with in-progress window publication on Pause/Stop, records reconciled display units on v13 adoption plans
# while keeping historical pins' plans and owner-scope filtering immutable (deriving collision-free per-row scopes and
# complete canonical `completedScopes` coverage from persisted overlapping/multi-row native outputs and reconciling
# interrupted pre-upgrade empty placeholders), and emits non-mutating duplicate-label diagnostics for non-adjacent repeats when `recordIdentity` is unset.
ENTRY_VERSION_WITHOUT_PIN = 9
DEFAULT_ENTRY_VERSION = 13
# How the document-level fields' windows are assembled, in the artifact and its fingerprint. 2: by
# `contexts.assemble_document`, every list occurrence kept (1 was `reconcile_values`' exact union, which dropped equal
# items, a single window's included). 3: an item two windows returned is joined only when their shared source
# prints it as exactly one occurrence.
DOCUMENT_VERSION = 3
ITEM = "_item_text"  # a list item's occurrence in the record: its identity, apart from its values' evidence
# Approximate repair for entry quotes of at least `NEAR` normalised characters searches within max(3, length // 50)
# edits for a unique source match. Copies of 75, 478 and 655 characters in an excavation report (13 October 2026,
# NuExtract3-FP8) were off by 3, 8 and 3 edits. A successful repair restores the printed text and records
# `quote_repaired`.
NEAR = 40
# The versioned service defaults: engineering choices. Reserves are sized for replies that list many boundaries or
# candidates; Auto input is the served context minus the stage's reserve; heading context on; a failed
# window is halved at most six times. 1: discovery windows cut by the budget alone, one unit of overlap. 2: discovery
# windows never cross a printed page, ingestion's unit (`discovery.groups_of`), three units of overlap. Measured on one
# scanned 3-page catalogue excerpt (29 numbered entries; Qwen3.8-27B and NuExtract3, 7 October 2026, two runs each):
# version 1's single window read each entry's body as record-free, so no find type was extracted (0/29, value accuracy
# 0.52); page windows 16/29 (0.65); windows at ingestion's column cuts 24/29 (0.72), but over the excerpt repeated five
# times (145 entries) they missed 3 starts in a short column, page windows none. Moving to column windows is a new
# version with `"windows": "column"`, once `experiments/extraction/discovery_windows.py --windows column` holds on more
# than this one catalogue. 3: version 2, pipelined: a durable run reads the entries of the windows already read while
# later windows are still asked, and verifies them once discovery has ended (`extract`); the artifact is version 2's
# but for its execution record. 4: version 3, and an entry's reply may use the served context its counted input leaves,
# its reserve the floor that still sizes the windows (`_Budget.ask`); an explicit reply override or a native fields
# model keeps the reserve. Measured on one excavation report (13 October 2026, NuExtract3-FP8, 32768-token context): a
# record whose reply passed the 4096-token reserve was read again in halves, and an item at their cut was lost.
# 5: discovery uses the token budget across page breaks; the same verification call may correct scalar candidates
# with source-grounded values. Its reply reserve is 4096 to hold complete passages; list identities stay unchanged.
# 6: version 5 read in a single pass (`single_pass`): the entry call is the only reading of a value, shown the
# requested value structure; code grounds each candidate, and verification is off, so no call reads the scalars
# again. A located candidate is accepted with code's link (`linked_by` lexical), never called verified; one whose
# quote is missing or found nowhere stays in the record, a proposal without Evidence, as does a value of a field whose
# evidence policy is not `quoted`; a value printed neither in its located quote nor in source text enclosing it is
# still rejected. Arbitration of disagreeing located scalars is kept.
# 7: version 6 with counted, newest-first heading selection that skips oversized excerpts. Shown heading literals
# can supply scalars outside lists; derived values and values behind omitted excerpts stay proposals. Record/list
# ownership is unchanged. This keeps usable standing headings without accepting unseen supersession.
# The verification switch, since retired, judged the fixed candidates; nothing re-extracted them.
# Unplaceable discovery boundaries use the existing split bound; superseded replies retain calls and issues,
# while only final readings own source text (discovery version 10). Defaults 1–6 keep discovery version 8.
# 10: version 9 with its children pass pipelined too (`"children": "pipelined"`): the same discovery and entry
# readings, asked earlier. A durable run carves the records the read windows settle while discovery still reads
# (`discovery.children`, whose windows end where a discovery window settles its records), reads each entry once its
# ranges and context are final, and admits a children call before the next discovery window (`retained.ahead`).
# Versions 8 and 9 still read no entry before the whole discovery. Measured on one scanned 45-page catalogue
# (12 November 2026, Qwen3.8-27B-NVFP4): version 9's first saved value came 18 to 23 minutes after the start.
# 11: keep record attribution ranges. Before accepting a scalar inherited from outside those ranges, independently
# read its field in the intervening source and require agreement; local values keep version 10's single-pass path.
# The records under one admitted heading share that reading, one call per field (`_Run._shared`). Measured on one
# 13-record catalogue whose records all inherit one field (15 November 2026, Qwen3.8-27B-NVFP4, the frozen values of
# two field models): 2 calls and 3,790 tokens against 26 calls and 19,842 with one call per record; the 6 wrong
# values stayed rejected and the 4 correct ones the single calls rejected were linked, also with 4 or 7 records a call.
# 12: version 11 whose independent reading answers with the value alone, where 11's also quoted its source and code
# located that quote: a candidate the reading equals keeps the place code located for the entry's quote, so no second
# quote is generated or located. Measured on three documents of 13, 81 and 7 records (21 November 2026,
# Qwen3.8-27B-NVFP4 on a shared GPU, the frozen replies of two field models): the readings' output fell from 293 to
# 84, 2,328 to 926 (3,861 to 1,390) and 307 to 109 tokens, 4 to 77 s a document; two documents kept every link, the
# third went from 264 to 270 (308 to 307).
_RESERVES = {"discovery": 4096, "entry": 4096, "verification": 2048, "arbitration": 512, "document": 2048}
# Only `DEFAULTS_VERSION` is admitted; the notes above record how its choices were reached. A change of behaviour
# replaces it under a new number, never beside it: the number is the execution's provenance, not a switch. Behaviour
# every admitted run has (budget windows, pipelined entries and children, nearby boundaries, one reading per value,
# complete text values, record evidence) is code, not a default. The verification switch (Studio's Pro mode, which
# also judged every value a record states) is retired, unmeasured on this version; version 5's corrections with it.
DEFAULTS_VERSION = 12
DEFAULTS = {DEFAULTS_VERSION: {"reserves": _RESERVES, "overlap": 3, "headings": True, "splits": 6,
                               "entry_reply": "context"}}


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
        value = getattr(self, name, None)
        if name == "candidates":
            return discovery.CANDIDATES if value is None else value
        return DEFAULTS[self.defaults][name] if value is None else value


class BudgetRefused(ValueError):
    """The pinned budgets cannot be honored here, or no valid minimum request fits them. Nothing is clipped."""


# --- budgets and calls -----------------------------------------------------------------------------------------------

@dataclass
class _Budget:
    chat: Router
    counters: dict
    stages: dict[str, dict]  # stage -> {role, input_tokens, output_tokens}
    spare: frozenset[str] = frozenset()  # stages whose reply may use the context their counted input leaves

    def fits(self, stage: str, system: str, user: str, schema: dict) -> bool:
        return self.counters[ROLE[stage]].request_tokens(system, user, schema) <= self.stages[stage]["input_tokens"]

    def ask(self, stage: str, record: int | None, system: str, user: str, schema: dict, calls: list,
            issues: list, unit: str | None = None, page: int | None = None) -> dict | None:
        """One counted call; None when it failed or its reply is not the object asked.
        A request the server refused (an HTTP 500 on this request) is a failed call of this window, so the window is
        halved or fails alone; a backend that is not ready (`failures.classify`) ends the step for its retry."""
        clock = time.monotonic()
        attempts = []
        counter, ceiling, floor = self.counters[ROLE[stage]], self.stages[stage]["output_tokens"], None
        try:
            if stage in self.spare:  # a durable call's reply is trimmed to what its input leaves once it is captured
                floor = ceiling
                ceiling = counter.context_tokens if self.chat.runtime is not None else \
                    max(floor, counter.context_tokens - counter.request_tokens(system, user, schema))
            answer, attempts = complete(self.chat, stage=stage, record=record, system=system, user=user,
                                        schema=schema, max_tokens=ceiling, counter=counter,
                                        minimum_reply_tokens=floor, unit=unit, page=page)
            # Durable recovery reuses the finalized parent input in CapturePlanner; it must not be recomposed here.
            recovery = (bounded(self.chat.fields, MAX_WHITESPACE) if self.chat.runtime is None and stage == "entry"
                        and len(attempts) == 1 and looped(attempts[-1])
                        and getattr(self.chat.fields, "max_whitespace", None) is None else None)
            if recovery is not None:
                clock = time.monotonic()
                answer, again = complete(replace(self.chat, fields=recovery), stage=stage, record=record,
                    system=system, user=user, schema=schema, max_tokens=ceiling, counter=counter,
                    minimum_reply_tokens=floor, unit=unit, page=page)
                if again[-1].ok:
                    attempts[-1] = replace(attempts[-1], recovered=True)
                attempts += again
        except requests.RequestException as error:
            if isinstance(classify(error), TransientBackendError):
                raise
            status = getattr(error.response, "status_code", None)
            answer = None
            attempts += [Call(stage, record, None, None, time.monotonic() - clock, None, False,
                                           type(error).__name__ + (f": HTTP {status}" if status else ""), None,
                                           counter.context_tokens, ceiling)]
        # A call an earlier attempt saved under a unit carries the number its entry had then.
        calls += attempts if unit is None else [replace(call, record=record) for call in attempts]
        if not attempts[-1].ok:
            issues.append(Issue("call_failed", attempts[-1].error or f"{stage} call failed", record))
            return None
        if not isinstance(answer, dict) or any(name not in answer for name in schema.get("required", [])):
            issues.append(Issue("reply_malformed", f"the {stage} reply is not the requested object", record))
            return None
        return answer


def digest(record: dict) -> str:
    """The digest a record is embedded under: SHA-256 of its canonical JSON."""
    return hashlib.sha256(canonical_json(record)).hexdigest()


def _execution(evidence: Evidence, schema: Schema, options: UnifiedOptions, chat: Router, counters: dict) -> dict:
    """The execution record: the pins, and each stage's effective budget resolved from its role's served context."""
    native = isinstance(chat.fields, gliformer.GLiFormerFields)
    stages = {}
    for stage, reserve in DEFAULTS[options.defaults]["reserves"].items():
        context = counters[ROLE[stage]].context_tokens
        if type(context) is not int or context <= 0:
            raise BudgetRefused(f"the {ROLE[stage]} model's server reports no context size to budget against")
        output = 0 if native and ROLE[stage] == "fields" else options.output_tokens or reserve
        if (options.input_tokens or 0) + output > context:
            raise BudgetRefused(f"input {options.input_tokens} + reply {output} tokens exceed the {ROLE[stage]} "
                                f"model's served context of {context}")
        stages[stage] = {"role": ROLE[stage], "input_tokens": options.input_tokens or context - output,
                         "output_tokens": output}
    return {"version": RECORD_VERSION,
            "source": {"run_id": evidence.run_id, "generation": evidence.generation, "digest": evidence.digest},
            "schema_sha256": digest(schema.model_dump(by_alias=True, exclude_none=True)),
            "method": options.dumped(), "defaults": DEFAULTS[options.defaults],
            "effective": {name: options.setting(name) for name in ("overlap", "headings", "splits")}
            | {"entry_reply": DEFAULTS[options.defaults]["entry_reply"]}
            | {"candidates": options.setting("candidates")}
            | ({"entry_version": options.entry_version} if options.entry_version else {})
            | ({"row_blocks": options.row_blocks} if options.row_blocks is not None else {})
            | ({"document_links": options.document_links} if options.document_links else {})
            | {"stages": stages} | ({"headings": False} if native else {})
            | ({"entry_reply": "reserve"} if native or options.output_tokens else {}),
            "models": chat.models,
            "prompt_version": PROMPT_VERSION, "discovery_version": discovery.VERSION,
            "entry_version": options.entry_version or ENTRY_VERSION_WITHOUT_PIN,
            "tokenizers": {role: {**counter.identity(), "context_tokens": counter.context_tokens}
                           for role, counter in counters.items()}}



def _call_json(call: Call) -> dict:
    """A call as a record keeps it: whole milliseconds, so the record's canonical bytes hold no float."""
    dumped = asdict(call)
    dumped["milliseconds"] = round(dumped.pop("seconds") * 1000)
    return dumped


def _call_of(call: dict) -> Call:
    return Call(**{key: value for key, value in call.items() if key != "milliseconds"},
                seconds=call["milliseconds"] / 1000)


def _issue_json(issue: Issue) -> dict:
    return {**asdict(issue), "path": list(issue.path) if issue.path else None}


def work_order(entries: list[dict], pages: dict[str, int], start_page: int | None) -> list[int]:
    """Entry indices in the order they are read (service README, start_page): by distance of each entry's first page
    from `start_page`, an entry whose page is unknown last, ties in source order; without a start page, source order.
    Assembly keeps source order whatever this returns, so the artifact is the same."""
    def distance(number: int) -> tuple[float, int]:
        ranges = entries[number].get("ranges") or []
        page = pages.get(ranges[0]["segment"]) if ranges else None
        return (0.0 if start_page is None else abs(page - start_page) if page is not None else float("inf"), number)
    return sorted(range(len(entries)), key=distance)


# --- extraction ----------------------------------------------------------------------------------------------------

def mark_passages(passages: Sequence[Passage], options: UnifiedOptions) -> Sequence[Passage]:
    """Keep the original OCR call sequence for Catalog entry v9, including its durable replay."""
    if options.entry_version is not None:
        return passages
    return [p for p in passages if not (p.label == "Table" and p.ocr and p.table is None)]


def extract(run_dir: Path | None, evidence: Evidence, request, chat: Router, *, counter=None, chunks: int = 1,
            should_stop: Callable[[], bool] | None = None) -> dict:
    """The version 3 artifact for `request` (the validated `run.ExtractRequest`) over `evidence`; the execution,
    discovery and entry records live only in the artifact (`run_dir` is read only for the PDF the retained links'
    value marks are placed from, ADR 0031). Entries run `chunks` at a time, nearest `options.start_page` first
    (`work_order`), assembled in source order. A durable run's planning reads the entries of
    the windows already read while discovery still waits on later ones (`NeedsCall`), publishing them under
    `unified-prefix`, and verifies them once discovery is complete; a run that is not durable reads discovery whole
    first, so its artifact is the same."""
    started, clock = datetime.now(UTC).isoformat(), time.monotonic()
    schema, options = request.schema_, request.options.unified
    if isinstance(chat.fields, gliformer.GLiFormerFields):
        gliformer.native_schema(schema)
        if options.headings is True:
            raise ValueError("GLiFormer pure extraction cannot use heading context")
    durable = getattr(chat, "runtime", None) is not None
    if options.row_blocks == "auto":
        if durable:
            raise ValueError("row_blocks='auto' is not supported for durable catalog runs")
        if isinstance(chat.fields, gliformer.GLiFormerFields):
            raise ValueError("row_blocks='auto' is not supported for GLiFormer extraction")
        if schema.identity_node is not None:
            raise ValueError("row_blocks='auto' is not supported when schema.identity_node is declared")
    counters = counter if isinstance(counter, dict) else (counters_for(chat) if counter is None
                                                           else dict.fromkeys(("fields", "reasoning"), counter))
    execution = _execution(evidence, schema, options, chat, counters)
    execution_sha256 = digest(execution)
    effective = execution["effective"]
    budget = _Budget(chat, counters, effective["stages"],
                     frozenset({"entry"}) if effective["entry_reply"] == "context" else frozenset())
    from kei_exp.kie.extract.durable import Boundary
    from kei_exp.kie.extract.retained import ahead, discovering, plan_execution, plan_records, saved_record
    from kei_exp.kie.extract.value_mark import place_links
    pdf = None if run_dir is None else run_dir / "input.pdf"
    placement = mark_passages(evidence.passages, options)
    # Durable runs keep it in their plans (`plan_execution`), one stage per distinct record: a resumed round whose
    # record changed (a deploy, a served context) adds a row instead of conflicting with the first.
    plan_execution(chat, f"unified-execution:{execution_sha256[:16]}", execution)
    # Durable planning never waits on a model: an `ask` replays a saved reply or captures the call and raises
    # `NeedsCall`, so it reads in turn, without threads; the calls run in their own workflows (durable_extract).
    stopped: list[Boundary] = []

    def ask(*args) -> dict | None:
        """A discovery call; one that may not start (the run is pausing or stopping) is a window not read yet, so the
        entries already decided are still compiled before planning ends."""
        try:
            return budget.ask("discovery", *args)
        except Boundary as boundary:
            stopped.append(boundary)
            raise NeedsCall() from None

    entry_version = effective.get("entry_version", ENTRY_VERSION_WITHOUT_PIN)
    is_v13 = entry_version >= 13
    repeated_headers = repeated_section_headers(evidence.canonical_passages or evidence.passages) if is_v13 else frozenset()
    deadline_stopped = False
    extra_issues: list[Issue] = []
    if should_stop is not None:
        effective_stop: Callable[[], bool] | None = should_stop
    else:
        _stop_ctx = contextvars.copy_context()
        effective_stop = (lambda: _stop_ctx.run(stop_requested)) if not durable else None

    if options.row_blocks == "auto" and schema.record_nodes:
        row_block_result = _extract_row_blocks(
            run_dir=run_dir,
            evidence=evidence,
            request=request,
            chat=chat,
            counters=counters,
            execution=execution,
            execution_sha256=execution_sha256,
            effective=effective,
            budget=budget,
            chunks=chunks,
            started=started,
            clock=clock,
            repeated_headers=repeated_headers,
            is_v13=is_v13,
            should_stop=effective_stop,
        )
        if row_block_result is not None:
            return row_block_result

    def discover() -> tuple[dict, bool]:
        identity = schema.identity_node
        description = schema.record_description + DISCOVERY_SCOPE
        if identity is not None:
            note = f" ({identity.instruction_description})" if identity.instruction_description else ""
            description += (
                f" Each record is uniquely identified by its {identity.name}{note}. "
                f"Always use that exact printed {identity.name} as the record's printed label when present; "
                f"if the same {identity.name} appears again later in the document (including as a repeated entry, "
                f"continuation, or cross-reference), give it that exact same printed label so its occurrences are merged."
            )
        body = discovery.discover(evidence, description, partial(budget.fits, "discovery"),
                                  ask, overlap=effective["overlap"],
                                  splits=effective["splits"], workers=chunks,
                                  progress=partial(discovering, chat), frontier=True,
                                  unanswered=(NeedsCall,) if durable else (),
                                  nearby=True, shared_context=True,
                                  unique_labels=identity is not None,
                                  exclude_repeated_headers=is_v13,
                                  continuation_prompt=is_v13,
                                  repeated_headers=repeated_headers,
                                  respect_masks=is_v13,
                                  should_stop=effective_stop if not durable else None)
        if body is None:
            raise BudgetRefused("not even one character of source fits a discovery request beside its instructions")
        complete, early = body.get("complete", True), durable
        body = discovery.table_notes(body, evidence, complete, exclude_repeated_headers=is_v13,
                                     repeated_headers=repeated_headers, canonical_order=is_v13)
        if complete or early:
            try:  # the bare description: DISCOVERY_SCOPE keeps enclosing records whole
                with ahead(chat):  # carving the records found goes before looking for more
                    body = discovery.children(body, evidence, schema.record_description,
                                              partial(budget.fits, "discovery"), ask,
                                              cuts=body["cuts"],
                                              progress=partial(discovering, chat) if complete else None,
                                              unanswered=(NeedsCall,) if early else (),
                                              exclude_repeated_headers=is_v13,
                                              repeated_headers=repeated_headers,
                                              canonical_withheld_order=is_v13)
            except NeedsCall:
                if stopped:  # a pause or stop, not a call still to make
                    raise stopped[0] from None
                raise
        final_complete = body.get("complete", True)
        issues = list(body["issues"])
        if is_v13 and identity is None and final_complete:
            issues.extend(discovery.duplicate_label_issues(body["entries"]))
        return {"version": execution["discovery_version"], "execution_sha256": execution_sha256, "entries": body["entries"],
                "ledger": body["ledger"], "windows": body["windows"],
                **({"children": body["children"]} if "children" in body else {}),
                "issues": [_issue_json(issue) for issue in issues],
                "calls": [_call_json(call) for call in body["calls"]]}, final_complete
    found, complete = discover()
    break_index = (
        discovery._ledger_rows(
            found["ledger"], evidence, repeated_headers,
            canonical_withheld_order=True,
        )
        if is_v13
        else None
    )
    entry_breaks = (
        discovery.all_fragment_breaks(
            found["entries"], found["ledger"], evidence,
            repeated_headers=repeated_headers,
            canonical_withheld_order=is_v13,
        )
        if is_v13 or schema.identity_node is not None
        else {}
    )
    context_breaks_by_entry = (
        discovery.all_context_breaks(
            found["entries"], found["ledger"], evidence,
            repeated_headers=repeated_headers,
            canonical_withheld_order=True,
        )
        if is_v13
        else {}
    )
    selectable = (options.entry_version == 11 and instruction_chat(chat.fields)
                  and (catalog_selections.fields(schema.record_nodes) or catalog_selections.fields(schema.document_nodes)))
    inferred_furniture = (running_footer_copies(evidence.passages) | repeated_header_parts(evidence.passages)
                          | repeated_headers)
    run = _Run(schema, budget, {passage.id: passage.text for passage in evidence.passages}, effective,
               {passage.id: passage.table for passage in evidence.passages if passage.table is not None},
               found["entries"], entry_breaks=entry_breaks, context_breaks=context_breaks_by_entry,
               break_index=break_index,
               masked_ranges=evidence.masked_ranges if is_v13 else (),
               source_tools=SourceTools(evidence) if selectable else None,
               passages=evidence.passages, withheld=evidence.withheld, inferred_furniture=inferred_furniture,
               should_stop=effective_stop)
    passages = {passage.id: passage for passage in evidence.passages}
    pages = {passage.id: passage.page for passage in (*evidence.passages, *evidence.withheld)}
    native_fields = isinstance(chat.fields, gliformer.GLiFormerFields)
    native_v13 = native_fields and is_v13

    def read(entries: list[dict]) -> list:
        """Every entry's work, nearest the start page first; the first failure in entry order is raised, and an entry
        never read is None. Durable planning reads every entry in turn: one that waits on a call (`NeedsCall`, or
        `Boundary` when no call may start) lets the next one in, and the workflow runs `chunks` calls of each role at
        once (durable_extract), so an entry waiting on its verification holds no entry back. A run that is
        not durable reads `chunks` entries at once, and its first failure stops the rest. Until discovery is complete,
        verification waits, so that the reasoning model reads discovery's windows; candidates are shown meanwhile."""
        from kei_exp.kie.extract.retained import allocate_catalog_ordinals, record_identity, remap_record_links
        hist_snap = chat.runtime.historical.get("snapshot") if durable else None
        source_revision = chat.runtime.lease.state["source"]["sourceRevisionId"] if durable else None
        entry_target_ordinals = (
            allocate_catalog_ordinals(source_revision, [entry["ranges"] for entry in entries], hist_snap)
            if durable and hist_snap and not native_v13
            else list(range(len(entries)))
        )
        partial_natives: list[list[dict]] = [[] for _ in entries]

        def one(number: int) -> _Work:
            entry = entries[number]
            unit = f"{entry['id']}#{digest(entry['ranges'])[:16]}"
            page = pages.get(entry["ranges"][0]["segment"]) if entry.get("ranges") else None  # as `work_order` reads it
            # A finished entry is a function of these, its counts and its saved replies: an earlier round of the
            # attempt that read and saved it leaves nothing to read or save again (a phase change, verification once
            # discovery is complete, is another key).
            place, kept = tokens.compiled([execution_sha256, number, entry, complete, unit],
                                         counters.values()) if durable else (None, None)
            if kept is not None:  # its scope is listed with every entry's (`plan_records`)
                return kept
            work = run.entry(number, entry, verify=complete, unit=unit, page=page,
                             partial_native=partial_natives[number] if native_fields else None)
            if not work.failed and not work.undecided:
                if not native_fields:
                    # A finished entry's accepted values are settled: their links are the final artifact's, so the
                    # researcher sees them on the source while the other entries are still read.
                    target_record = entry_target_ordinals[number]
                    links = _links(work, number, passages, entry["ranges"])
                    place_links(links, placement, pdf)  # as `run.dispatch` places the artifact's
                    if target_record != number:
                        links = remap_record_links(links, number, target_record)
                    saved_record(chat, work.record, entry["ranges"], record=target_record, primary=entry["ranges"],
                                 links=links, scope_index=number)
                if place is not None:
                    tokens.keep_compiled(place, work)
            return work
        order, works = work_order(entries, pages, request.options.start_page), [None] * len(entries)
        raised: dict[int, BaseException] = {}
        if durable:
            for number in order:
                try:
                    works[number] = one(number)
                except (NeedsCall, Boundary) as waiting:  # the entries after it are still compiled
                    raised[number] = waiting
                except BaseException as error:  # noqa: BLE001 - raised below, the first in entry order
                    raised[number] = error
                    break
        else:
            halt = threading.Event()

            def guarded(number: int) -> _Work | None:
                if halt.is_set() or (effective_stop is not None and effective_stop()):
                    return None
                try:
                    res = one(number)
                except BaseException:
                    halt.set()
                    raise
                if res.windows == 0 and not res.calls and any(i.code == "deadline_partial" for i in res.issues):
                    return None
                return res
            with ThreadPoolExecutor(max_workers=max(1, chunks), thread_name_prefix="catalog-entry") as pool:
                futures = {number: pool.submit(guarded, number) for number in order}
            for number, future in futures.items():
                if (error := future.exception()) is not None:
                    raised[number] = error
                else:
                    works[number] = future.result()
        if native_fields and durable and not any(not isinstance(err, (NeedsCall, Boundary)) for err in raised.values()):
            from kei_exp.kie.extract.retained import allocate_catalog_ordinals
            latest_snap = chat.runtime.lease.call("read_latest_snapshot") or {}
            existing_by_rec: dict[str, int] = {}
            for snap in (hist_snap or {}, latest_snap):
                for row_val in snap.get("values", []):
                    path = row_val.get("path")
                    if (isinstance(path, list) and len(path) >= 2 and isinstance(path[1], int)
                            and not row_val.get("node", {}).get("valueSource")):
                        existing_by_rec[row_val["recordId"]] = path[1]
            committed_ordinals = set(existing_by_rec.values())
            # Reserve reconciled historical-aware entry ordinals so 1-row-per-entry splits stay stable across both
            # completion orders, while variable-cardinality native entries keep non-colliding provisional live slots
            # before compacting into contiguous source-ordered sibling groups at final publication.
            planned_entry_ordinals = (
                allocate_catalog_ordinals(source_revision, [entry["ranges"] for entry in entries], hist_snap)
                if hist_snap
                else list(range(len(entries)))
            )
            taken = committed_ordinals | set(planned_entry_ordinals)
            for number, work in enumerate(works):
                if work is not None:
                    if work.failed or work.undecided:
                        continue
                    completed_windows = work.native or ()
                else:
                    completed_windows = partial_natives[number]
                if not completed_windows:
                    continue
                preferred_ord = planned_entry_ordinals[number]
                emitted_for_entry = 0
                for window in completed_windows:
                    rows = window["output"]["record"]
                    if not rows:
                        continue
                    primary = window.get("primary_ranges") or window["ranges"]
                    window_scopes = [_native_row_scope(primary, r_idx) for r_idx in range(len(rows))]
                    for row_idx, row in enumerate(rows):
                        scope = window_scopes[row_idx]
                        rec_id = record_identity(source_revision, scope)
                        if rec_id in existing_by_rec:
                            record_ordinal = existing_by_rec[rec_id]
                        elif emitted_for_entry == 0 and preferred_ord not in committed_ordinals:
                            record_ordinal = preferred_ord
                            taken.add(record_ordinal)
                            committed_ordinals.add(record_ordinal)
                            existing_by_rec[rec_id] = record_ordinal
                        else:
                            record_ordinal = 0
                            while record_ordinal in taken:
                                record_ordinal += 1
                            taken.add(record_ordinal)
                            committed_ordinals.add(record_ordinal)
                            existing_by_rec[rec_id] = record_ordinal
                        emitted_for_entry += 1
                        saved_record(chat, row, scope, record=record_ordinal,
                                     primary=primary, coverage_scopes=window_scopes, links=[], scope_index=-1)
        if raised:
            raise raised[min(raised)]
        return works
    if not complete:
        if not durable and effective_stop is not None and effective_stop():
            deadline_stopped = True
            extra_issues.append(Issue("deadline_partial", "Cooperative deadline reached during discovery."))
            entries = read(found["entries"]) if found["entries"] else []
        else:
            # Each entry of the windows read so far is final, so its number is: it is read and listed now.
            try:
                read(found["entries"])
            finally:
                if found["entries"]:
                    plan_records(chat, "unified-prefix", [entry["ranges"] for entry in found["entries"]], partial=True)
            raise stopped[0] if stopped else NeedsCall()
    else:
        discovering(chat, None, None)
        from kei_exp.kie.extract.retained import catalog_display_units
        hist_snapshot = chat.runtime.historical.get("snapshot") if durable else None
        source_rev = chat.runtime.lease.state["source"]["sourceRevisionId"] if durable else None
        if not native_v13:
            entry_scopes = [entry["ranges"] for entry in found["entries"]]
            # Keep historical entry pins' (omitted/9..12) immutable `unified-records` manifests byte-identical on replay;
            # Studio's repository reconciles retained display records downstream. Only v13 records reconciled display units
            # (including `entryOrdinal` for active discovery entries) in the plan manifest itself.
            display_units = (
                catalog_display_units(source_rev, entry_scopes, hist_snapshot, include_entry_ordinal=True)
                if is_v13 and durable and hist_snapshot
                else None
            )
            plan_records(chat, "unified-records", entry_scopes, display_units=display_units)
            entries = read(found["entries"])
            if native_fields and durable:
                # Keep historical native `unified-records` manifests immutable while deriving per-row canonical
                # scopes from actual returned native windows (and normalizing persisted pre-upgrade planner outputs
                # from `native_fields.windows` at `publish_final()`) so 0-row, multi-row, or multi-window outputs
                # never shift attribution.
                hist_native_scopes = [
                    _native_row_scope(
                        window.get("primary_ranges") or window["ranges"],
                        row_idx,
                    )
                    for work in entries if work is not None
                    for window in work.native or ()
                    for row_idx, _ in enumerate(window["output"]["record"])
                ]
                chat.runtime.scopes.clear()
                chat.runtime.scopes.update({idx: scope for idx, scope in enumerate(hist_native_scopes)})
        else:
            try:
                entries = read(found["entries"])
            except NeedsCall:
                if found["entries"]:
                    plan_records(chat, "unified-prefix", [entry["ranges"] for entry in found["entries"]], partial=True)
                raise
            native_scopes = [
                _native_row_scope(
                    window.get("primary_ranges") or window["ranges"],
                    row_idx,
                )
                for work in entries if work is not None
                for window in work.native or ()
                for row_idx, _ in enumerate(window["output"]["record"])
            ]
            display_units = catalog_display_units(source_rev, native_scopes, hist_snapshot) if durable and hist_snapshot else None
            plan_records(chat, "unified-records", native_scopes, display_units=display_units)
    completed_pairs = [
        (orig_idx, meta, work)
        for orig_idx, (meta, work) in enumerate(zip(found["entries"], entries, strict=True))
        if work is not None
    ]
    if len(completed_pairs) < len(entries) or any(
        any(i.code == "deadline_partial" for i in work.issues) for _, _, work in completed_pairs
    ):
        deadline_stopped = True
        if len(completed_pairs) < len(entries):
            extra_issues.append(Issue(
                "deadline_partial",
                f"Cooperative deadline reached after {len(completed_pairs)}/{len(entries)} entries.",
            ))
    entry_index_map = (
        {orig_idx: new_idx for new_idx, (orig_idx, _, _) in enumerate(completed_pairs)}
        if len(completed_pairs) < len(entries)
        else None
    )
    completed_metas = [meta for _, meta, _ in completed_pairs]
    entries = [work for _, _, work in completed_pairs]
    doc_evidence = (
        replace(evidence, passages=evidence.canonical_passages)
        if evidence.canonical_passages and (is_v13 or not evidence.passages)
        else evidence
    )
    if schema.document_nodes and not (not durable and effective_stop is not None and effective_stop()):
        if doc_evidence is evidence:
            doc_run = run
        else:
            doc_selectable = (
                options.entry_version == 11 and instruction_chat(chat.fields)
                and bool(catalog_selections.fields(schema.document_nodes))
            )
            doc_run = _Run(
                schema, budget,
                {passage.id: passage.text for passage in doc_evidence.passages},
                effective,
                {passage.id: passage.table for passage in doc_evidence.passages if passage.table is not None},
                (),
                source_tools=SourceTools(doc_evidence) if doc_selectable else None,
                passages=doc_evidence.passages,
                withheld=doc_evidence.withheld,
                should_stop=effective_stop,
            )
        document = doc_run.document(doc_evidence)
        if any(i.code == "deadline_partial" for i in document.issues):
            deadline_stopped = True
    else:
        if schema.document_nodes and not durable and effective_stop is not None and effective_stop():
            deadline_stopped = True
            extra_issues.append(Issue("deadline_partial", "Cooperative deadline reached before document metadata."))
        document = None
    if deadline_stopped:
        has_doc_values = document is not None and any(_has_populated_scalar(v) for v in document.values.values())
        if not entries and not has_doc_values:
            raise TimeoutError("catalog_deadline_exceeded: cooperative deadline reached before any entry or document value completed")
    result = _artifact(evidence, request, chat, started, clock, execution, found, entries, document,
                       doc_evidence=doc_evidence, entry_metas=completed_metas,
                       deadline_stopped=deadline_stopped, discovery_complete=complete,
                       extra_issues=extra_issues, entry_index_map=entry_index_map)
    if native_fields and durable:
        result["nativeScopesNormalized"] = True
        empty_native_scopes = [
            entry["ranges"]
            for entry, work in zip(found["entries"], entries, strict=True)
            if not work.failed and not work.undecided
            and not any(window["output"]["record"] for window in (work.native or ()))
        ]
        if empty_native_scopes:
            result["emptyNativeScopes"] = empty_native_scopes
    if document is not None:
        from kei_exp.kie.extract.retained import document_complete, document_conflicts as extract_doc_conflicts, saved_document
        saved_document(chat, document.values, complete=document_complete(result), links=result["evidence"],
                       conflicts=extract_doc_conflicts(result))
    return result


# --- candidates ----------------------------------------------------------------------------------------------------

@dataclass
class _Found:
    """One candidate a window returned, as code checked it."""
    path: tuple                       # below the record: field names, and list positions local to the window
    value: Any
    quote: str | None
    window: int
    spans: list[Span] = field(default_factory=list)
    alternatives: list[list[Span]] = field(default_factory=list)
    support: str | None = None        # literal | supporting
    kind: str = "candidate"           # candidate, then accepted | proposed | rejected
    reason: str | None = None
    item: tuple | None = None         # (list path, window, local position) of the outermost list item it is in
    anchor: tuple | None = None       # that item's occurrence in the entry, when it was located exactly once
    repaired: bool = False            # its quote was restored from the source
    verified: bool = False
    token_sources: list[dict] = field(default_factory=list, compare=False, repr=False)
    selected: bool = False
    selected_in_record: bool = False


def _value(node: Node) -> dict:
    """A scalar field's value schema, null included: a candidate's value, and an independent reading's whole answer."""
    return json_schema([node])["properties"][node.name]


def _leaf(node: Node) -> dict:
    return {"type": ["object", "null"], "properties": {"value": _value(node), "quote": {"type": "string"}},
            "required": ["value", "quote"], "additionalProperties": False}


def candidates_schema(nodes: list[Node]) -> dict:
    """The reply schema of an entry or document call: a `{value, quote}` candidate or null at every scalar."""
    return {"type": "object", "properties": {node.name: _candidate(node) for node in nodes},
            "required": [node.name for node in nodes], "additionalProperties": False}


def _scalar_nodes(nodes: Sequence[Node], path: tuple = ()) -> Iterator[tuple[tuple, Node]]:
    for node in nodes:
        key = (*path, node.name)
        if node.type == "object":
            yield from _scalar_nodes(node.children or [], key)
        elif node.type != "array":
            yield key, node


def _candidate(node: Node) -> dict:
    if node.type == "array" and node.item_type is not None:
        return {"type": ["array", "null"], "items": _leaf(Node(id=node.id, name=node.name, type=node.item_type))}
    if node.type == "array":
        item = candidates_schema(node.children or [])
        return {"type": ["array", "null"], "items": {**item, "properties": {**item["properties"],
                ITEM: {"type": ["string", "null"]}}, "required": [*item["required"], ITEM]}}
    if node.type == "object":
        return {**candidates_schema(node.children or []), "type": ["object", "null"]}
    return _leaf(node)


def located(view: BlockText, text: str, *, within: tuple[int, int] | None = None,
            numeric: bool = False) -> list[list[Span]]:
    """`locate`, which requires word boundaries; text that starts or ends in a script written without spaces also
    where it occurs unbounded."""
    found = locate(view, text, within=within, numeric=numeric)
    edge = text.strip()
    if found or numeric or not edge or not (unspaced(edge[0]) or unspaced(edge[-1])):
        return found
    return [_spans(view, start, end) for start, end in occurrences(view.text, edge)
            if within is None or within[0] <= start and end <= within[1]]


def _key(spans: list[Span]) -> tuple:
    return tuple((span.segment_id, span.start, span.end) for span in spans)


def _field_path(path: tuple) -> tuple:
    return tuple(step for step in path if isinstance(step, str))


_FOLIO_RE = re.compile(r"\s*(?:(?:side|page|s\.|p\.)\s*)?\d{1,4}\s*", re.IGNORECASE)


def _has_object_array(nodes: Sequence[Node]) -> bool:
    """Whether `nodes` contains at least one object-array field (recursively)."""
    return any(
        (node.type == "array" and bool(node.children)) or (bool(node.children) and _has_object_array(node.children))
        for node in nodes
    )


def _encloses(outer: Sequence[Span], inner: Sequence[Span]) -> bool:
    """Canonical interval enclosure: every span in `inner` lies within some span in `outer`."""
    return bool(inner) and all(
        any(s.segment_id == q.segment_id and s.start <= q.start and q.end <= s.end for s in outer)
        for q in inner
    )


def _pair_spans_key(spans: Sequence[Span]) -> tuple[tuple[str, int, int], ...]:
    return tuple((s.segment_id, s.start, s.end) for s in spans)


def _texts_from_view(view: BlockText, passages: Sequence[Passage]) -> dict[str, str]:
    texts = {p.id: p.text for p in passages}
    if texts:
        return texts
    reconstructed: dict[str, dict[int, str]] = {}
    for idx, origin in enumerate(view.origins):
        if origin is not None:
            seg, off = origin
            reconstructed.setdefault(seg, {})[off] = view.text[idx]
    out: dict[str, str] = {}
    for seg, chars in reconstructed.items():
        if not chars:
            continue
        mx = max(chars)
        out[seg] = "".join(chars.get(i, " ") for i in range(mx + 1))
    return out


class _Checker:
    """Check quotes and values against the source, allowing supplied context for scalars outside lists."""

    def __init__(self, view: BlockText, shown: tuple[int, int], window: int, nodes: list[Node],
                 tables: dict[str, PageTable] | None = None, *, repair: bool = True, enclosing: bool = False,
                 context: BlockText | None = None, heading_context: bool = False,
                 fragments: tuple[tuple[int, int], ...] = (), table_row_grounding: bool = False,
                 select=None, select_fields=frozenset(), entry_version: int = ENTRY_VERSION_WITHOUT_PIN,
                 passages: Sequence[Passage] = (), withheld: Sequence[Passage] = (),
                 inferred_furniture: frozenset[str] = frozenset(), texts: Mapping[str, str] | None = None):
        self.view, self.shown, self.window, self.nodes = view, shown, window, nodes
        self.tables, self.repair, self.enclosing = tables or {}, repair, enclosing
        self.context, self.heading_context = context, heading_context
        self.fragments = fragments
        self.table_row_grounding = table_row_grounding
        self.select, self.select_fields = select, select_fields
        self.entry_version = entry_version
        self.passages = tuple(passages)
        self.withheld = tuple(withheld)
        self.inferred_furniture = inferred_furniture
        self._texts = dict(texts) if texts is not None else _texts_from_view(view, self.passages)
        self._passage_pos = {p.id: i for i, p in enumerate(self.passages)}
        self._withheld_order = sorted((p.page, p.index) for p in self.withheld)
        self._view_offsets: dict[str, set[int]] = {}
        self._view_first_idx: dict[str, int] = {}
        self._view_last_idx: dict[str, int] = {}
        for idx, origin in enumerate(self.view.origins):
            if origin is None:
                continue
            seg, off = origin
            self._view_offsets.setdefault(seg, set()).add(off)
            if seg not in self._view_first_idx:
                self._view_first_idx[seg] = idx
            self._view_last_idx[seg] = idx

    def _is_v12(self) -> bool:
        return self.entry_version >= 12

    def _fragment_index(self, spans: list[Span]) -> int | None:
        """Index of the contiguous non-GAP fragment enclosing `spans`, or None if outside or crossing a GAP."""
        if not spans:
            return None
        try:
            start, end = raw_range(self.view, spans)
        except IndexError:
            return None
        for index, (lo, hi) in enumerate(self.fragments):
            if lo <= start and end <= hi:
                return index
        return None

    def _first_fragment_unique(self, candidates: list[list[Span]]) -> list[list[Span]]:
        """When a reconciled record spans non-contiguous fragments and `candidates` occurs multiple times,
        prefer the unique occurrence in the earliest fragment that has one."""
        if len(candidates) <= 1 or len(self.fragments) <= 1:
            return candidates
        by_fragment: dict[int, list[list[Span]]] = {}
        for spans in candidates:
            start = raw_range(self.view, spans)[0]
            fragment = next((index for index, (lo, hi) in enumerate(self.fragments) if lo <= start < hi), None)
            if fragment is not None:
                by_fragment.setdefault(fragment, []).append(spans)
        if not by_fragment:
            return candidates
        earliest = by_fragment[min(by_fragment)]
        return earliest if len(earliest) == 1 else candidates

    def reply(self, answer: dict) -> list[_Found]:
        from kei_exp.kie.extract.token_lineage import CapturedAnswer
        found = [each for node in self.nodes for each in self._field((node.name,), node, answer.get(node.name))]
        if isinstance(answer, CapturedAnswer):
            for each in found:
                member = "quote" if each.selected else "value"
                each.token_sources = [answer.source((*each.path, member), each.value)]
        return found

    def _rejected(self, path, value, reason, item=None, anchor=None) -> _Found:
        return _Found(path, value, None, self.window, kind="rejected", reason=reason, item=item, anchor=anchor)

    def _field(self, path: tuple, node: Node, answer: Any, item: tuple | None = None,
               anchor: tuple | None = None, item_anchors: tuple[tuple, ...] = (),
               allowed_fragments: frozenset[int] | None = None,
               owner_item: tuple | None = None,
               owner_row: tuple[str, TableCell, bool, list[Span] | None] | None = None) -> list[_Found]:
        if answer is None:
            return []
        if node.type == "object":
            if not isinstance(answer, dict):
                return [self._rejected(path, answer, "malformed_candidate", item, anchor)]
            return [found for child in node.children or []
                    for found in self._field((*path, child.name), child, answer.get(child.name), item, anchor,
                                             item_anchors, allowed_fragments, owner_item, owner_row)]
        if node.type != "array":
            return [self._scalar(path, node, answer, item, anchor, item_anchors, allowed_fragments,
                                 owner_item, owner_row)]
        if not isinstance(answer, list):
            return [self._rejected(path, answer, "malformed_candidate", item, anchor)]
        found: list[_Found] = []
        for index, entry in enumerate(answer):
            inner = item or (path, self.window, index)
            local_owner = (path, self.window, index)
            if node.item_type is not None:
                found.append(self._scalar((*path, index), Node(id=node.id, name=node.name, type=node.item_type),
                                          entry, inner, anchor, item_anchors, allowed_fragments,
                                          local_owner, owner_row))
            elif not isinstance(entry, dict):
                found.append(self._rejected((*path, index), entry, "malformed_candidate", inner, anchor))
            else:
                spot = anchor
                local_anchors = item_anchors
                local_allowed = allowed_fragments
                local_row: tuple[str, TableCell, bool, list[Span] | None] | None = None
                if self._is_v13() and anchor is not None and anchor not in local_anchors:
                    local_anchors = (*local_anchors, anchor)
                if item is None and isinstance(entry.get(ITEM), str) and entry[ITEM].strip():
                    places = self._first_fragment_unique(self._places(entry[ITEM]))
                    if self._is_v13():
                        table_places = self._first_fragment_unique(
                            [spans for spans in places if self._single_row_cell(spans) is not None]
                        )
                        own = (
                            table_places
                            if (len(table_places) == 1 or self._unambiguous_row(table_places) is not None)
                            else places
                        )
                        local_row = self._unambiguous_row(own)
                    else:
                        table_places = self._first_fragment_unique([spans for spans in places if self._item_row(spans)])
                        own = table_places if len(table_places) == 1 else places
                    spot = _key(own[0]) if len(own) == 1 else None
                    if self._is_v13() and own:
                        own_frags = frozenset(idx for spans in own if (idx := self._fragment_index(spans)) is not None)
                        if own_frags:
                            local_allowed = own_frags if local_allowed is None else (local_allowed & own_frags)
                elif item is not None and self._is_v13() and isinstance(entry.get(ITEM), str) and entry[ITEM].strip():
                    # Under v13, resolve each nested object-array item's own anchor, unambiguous single-row table
                    # identity (including repeated identifiers inside one cell/row or multi-cell single-row anchors),
                    # and fragment constraints independently of the outer merge identity.
                    places = self._first_fragment_unique(self._places(entry[ITEM]))
                    table_places = self._first_fragment_unique(
                        [spans for spans in places if self._single_row_cell(spans) is not None]
                    )
                    own = (
                        table_places
                        if (len(table_places) == 1 or self._unambiguous_row(table_places) is not None)
                        else places
                    )
                    local_row = self._unambiguous_row(own)
                    own_frags = frozenset(idx for spans in own if (idx := self._fragment_index(spans)) is not None)
                    if own_frags:
                        local_allowed = own_frags if local_allowed is None else (local_allowed & own_frags)
                    local_spot = _key(own[0]) if len(own) == 1 else None
                    if local_spot is not None:
                        if local_spot not in local_anchors:
                            local_anchors = (*local_anchors, local_spot)
                        spot_has_row = spot is not None and bool(
                            self._single_row_cell([Span(segment_id=s, start=a, end=b) for s, a, b in spot])
                        )
                        if spot is None or local_row is not None or not spot_has_row:
                            spot = local_spot

                enclosing_row = owner_row if (self._is_v13() and item is not None) else None
                inherited_row = local_row if local_row is not None else enclosing_row

                def children(
                    spot: tuple | None,
                    row_owner: tuple[str, TableCell, bool, list[Span] | None] | None = inherited_row,
                ) -> list[_Found]:
                    child_anchors = (
                        (*local_anchors, spot)
                        if self._is_v13() and spot is not None and spot not in local_anchors
                        else local_anchors
                    )
                    return [each for child in node.children or []
                            for each in self._field((*path, index, child.name), child, entry.get(child.name), inner,
                                                    spot, child_anchors, local_allowed, local_owner, row_owner)]
                nested_v13_infer = self._is_v13() and item is not None and local_row is None
                enclosing_has_row = (
                    (enclosing_row is not None)
                    or (spot is not None and bool(
                        self._single_row_cell([Span(segment_id=s, start=a, end=b) for s, a, b in spot])
                    ))
                ) if nested_v13_infer else False
                if nested_v13_infer and enclosing_has_row:
                    # Under v13, evaluate a nested item's own direct fields without the enclosing table-row filter
                    # (while retaining all enclosing fragment constraints in `local_anchors`) so a nested direct key
                    # on a different row is not suppressed before row inference runs.
                    probe_leaves = children(None, None)
                    direct_probe = [
                        leaf for leaf in probe_leaves
                        if not any(isinstance(step, int) for step in leaf.path[len(path) + 1:])
                    ]
                    leaves = probe_leaves if len(direct_probe) >= 2 else children(spot)
                    infer_row = len(direct_probe) >= 2
                else:
                    leaves = children(spot)
                    has_table_row = (local_row is not None) or (spot is not None and bool(
                        self._item_row([Span(segment_id=s, start=a, end=b) for s, a, b in spot])
                    ))
                    infer_row = (
                        (item is None and (spot is None or (self._is_v12() and not has_table_row)))
                        or nested_v13_infer
                    )
                if infer_row:
                    # Its own text not located, an item is the table row its values name. A value of the item (not of
                    # a list inside it) printed in one table place only, a single-row cell (or under v13 all
                    # occurrences resolving to one unambiguous single row), names that row; others abstain.
                    rows: dict[tuple, list[list[Span]]] = {}
                    row_owners: dict[tuple, tuple[str, TableCell, bool, list[Span] | None]] = {}
                    for leaf in leaves:
                        nested = any(isinstance(step, int) for step in leaf.path[len(path) + 1:])
                        if leaf.support != "literal" or nested:
                            continue
                        tabled = self._first_fragment_unique([spans for spans in (leaf.spans, *leaf.alternatives)
                                  if any(span.segment_id in self.tables for span in spans)])
                        if self._is_v13():
                            rc = self._unambiguous_row(tabled)
                            if rc is not None:
                                rkey = (rc[0], rc[1].row)
                                rows.setdefault(rkey, []).append(tabled[0])
                                existing_owner = row_owners.get(rkey)
                                if existing_owner is None or (rc[2] and not existing_owner[2]) or rc[1].column < existing_owner[1].column:
                                    row_owners[rkey] = rc
                        elif len(tabled) == 1 and self._item_row(tabled[0]):
                            rows.setdefault(tuple(self._item_row(tabled[0])), []).append(tabled[0])
                    if len(rows) > 1 and len(self.fragments) > 1:
                        def row_fragment(row_key: tuple) -> int:
                            if self._is_v13():
                                seg, cell, _, anc = row_owners[row_key]
                                fidx = self._fragment_index(anc) if anc else None
                                if fidx is None:
                                    cspan = self._cell_view_span(seg, cell)
                                    if cspan is not None:
                                        fidx = next((i for i, (lo, hi) in enumerate(self.fragments) if lo <= cspan[0] < hi), None)
                                return len(self.fragments) if fidx is None else fidx
                            return next((i for i, (lo, hi) in enumerate(self.fragments) if lo <= row_key[0][0] < hi),
                                        len(self.fragments))
                        earliest_frag = min(row_fragment(k) for k in rows)
                        frag_rows = {k: v for k, v in rows.items() if row_fragment(k) == earliest_frag}
                        if len(frag_rows) == 1:
                            rows = frag_rows
                    if self._is_v12() and len(rows) > 1:
                        col0_rows: dict[tuple, list[list[Span]]] = {}
                        for row_key, cells in rows.items():
                            col0_cells = [
                                spans for spans in cells
                                if (
                                    ((rc := self._single_row_cell(spans)) is not None and rc[1].column == 0 and rc[1].rowspan == 1)
                                    if self._is_v13()
                                    else ((cell := self._cell(spans)) is not None and cell.column == 0 and cell.rowspan == 1)
                                )
                            ]
                            if col0_cells:
                                col0_rows[row_key] = col0_cells
                        if len(col0_rows) == 1:
                            rows = col0_rows
                        else:
                            cont_rows: dict[tuple, list[list[Span]]] = {}
                            for row_key, cells in rows.items():
                                ordered = sorted(
                                    ((cell, spans) for spans in cells if (cell := self._cell(spans)) is not None),
                                    key=lambda pair: (pair[0].column, pair[1][0].start),
                                )
                                for cand_cell, cand_spans in ordered:
                                    cont_ctx = self._continuation_context(cand_spans[0].segment_id, cand_cell)
                                    if cont_ctx is None:
                                        continue
                                    pairs = cont_ctx[3]
                                    if any(
                                        not any(isinstance(step, int) for step in leaf.path[len(path) + 1:])
                                        and isinstance(leaf.quote, str) and leaf.quote.strip()
                                        and (not leaf.spans or (
                                            (rc := self._single_row_cell(leaf.spans)) is None or (rc[0], rc[1].row) != row_key
                                            if self._is_v13()
                                            else tuple(self._item_row(leaf.spans)) != row_key
                                        ))
                                        and any(self._locate_in_pair(pv, tpv, leaf.quote) for _, _, pv, tpv in pairs)
                                        for leaf in leaves
                                    ):
                                        cont_rows[row_key] = cells
                                        break
                            if len(cont_rows) == 1:
                                rows = cont_rows
                    if len(rows) == 1:
                        # Its first cell: what the model quotes as an item's own text is mostly its number.
                        (row_key, cells), = rows.items()
                        best_spans = min(cells, key=lambda spans: spans[0].start)
                        if self._is_v13():
                            inferred_owner = row_owners[row_key]
                            next_spot = _key(best_spans) if inferred_owner[2] else spot
                            leaves = children(next_spot, inferred_owner)
                        else:
                            leaves = children(_key(best_spans))
                    elif nested_v13_infer and enclosing_has_row:
                        # No unambiguous nested row could be inferred from direct keys; fall back to enclosing row.
                        leaves = children(spot)
                found += leaves
        return found

    def _cell(self, spans: list[Span]) -> TableCell | None:
        if len(spans) == 1 and spans[0].segment_id in self.tables:
            span = spans[0]
            return next((cell for cell in self.tables[span.segment_id].cells
                         if cell.start <= span.start and span.end <= cell.end), None)
        return None

    def _single_row_cell(self, spans: list[Span]) -> tuple[str, TableCell] | None:
        """Under v13, resolve one representative single-row cell even when `spans` covers multiple cells of the same row."""
        cell = self._cell(spans)
        if cell is not None:
            return (spans[0].segment_id, cell) if cell.rowspan == 1 else None
        if not spans:
            return None
        segs = {span.segment_id for span in spans}
        if len(segs) != 1:
            return None
        seg = next(iter(segs))
        if seg not in self.tables:
            return None
        touched: list[TableCell] = []
        for span in spans:
            cells = sorted(
                (c for c in self.tables[seg].cells if max(c.start, span.start) < min(c.end, span.end)),
                key=lambda c: c.start,
            )
            if not cells:
                return None
            cursor = span.start
            gaps = []
            for c in cells:
                if cursor < c.start:
                    gaps.append((cursor, c.start))
                cursor = max(cursor, c.end)
            if cursor < span.end:
                gaps.append((cursor, span.end))
            if gaps:
                offset = raw_range(self.view, [span])[0] - span.start
                if any(self.view.text[offset + lo:offset + hi].replace("|", "").strip() for lo, hi in gaps):
                    return None
            touched.extend(cells)
        if not touched or any(c.rowspan != 1 for c in touched) or len({c.row for c in touched}) != 1:
            return None
        return seg, min(touched, key=lambda c: c.column)

    def _unambiguous_row(
        self, candidate_places: list[list[Span]],
    ) -> tuple[str, TableCell, bool, list[Span] | None] | None:
        """Under v13, return `(segment, cell, exact_single_cell, anchor_spans)` when every occurrence in
        `candidate_places` resolves to the exact same single-row table row."""
        if not candidate_places:
            return None
        resolved: list[tuple[str, TableCell]] = []
        for spans in candidate_places:
            rc = self._single_row_cell(spans)
            if rc is None:
                return None
            resolved.append(rc)
        if len({(seg, cell.row) for seg, cell in resolved}) != 1:
            return None
        seg = resolved[0][0]
        rep_cell = min((cell for _, cell in resolved), key=lambda c: c.column)
        exact_single_cell = len(candidate_places) == 1 and self._cell(candidate_places[0]) is not None
        anchor_spans = candidate_places[0] if len(candidate_places) == 1 else None
        return seg, rep_cell, exact_single_cell, anchor_spans

    def _item_row(self, spans: list[Span]) -> list[tuple[int, int]]:
        """An item's identity must name one row, never a cell shared by several rows."""
        cell = self._cell(spans)
        return self._row(spans) if cell and cell.rowspan == 1 else []

    def _cell_in_view(self, segment: str, cell: TableCell) -> bool:
        offs = self._view_offsets.get(segment)
        if not offs:
            return False
        text = self._texts.get(segment, "")
        s, e = cell.start, cell.end
        if e > len(text):
            return False
        while s < e and text[s].isspace():
            s += 1
        while e > s and text[e - 1].isspace():
            e -= 1
        if s >= e:
            return segment in self._view_offsets
        return all(pos in offs for pos in range(s, e))

    def _is_v13(self) -> bool:
        return self.entry_version >= 13

    def _cell_view_span(self, segment: str, cell: TableCell) -> tuple[int, int] | None:
        text = self._texts.get(segment, "")
        s, e = cell.start, cell.end
        if e > len(text):
            return None
        while s < e and text[s].isspace():
            s += 1
        while e > s and text[e - 1].isspace():
            e -= 1
        if s >= e:
            return None
        try:
            return raw_range(self.view, [Span(segment_id=segment, start=s, end=e)])
        except IndexError:
            return None

    def _same_fragment_cells(self, seg_a: str, cell_a: TableCell, seg_b: str, cell_b: TableCell) -> bool:
        span_a = self._cell_view_span(seg_a, cell_a)
        span_b = self._cell_view_span(seg_b, cell_b)
        if span_a is None or span_b is None:
            return False
        return GAP not in self.view.text[min(span_a[0], span_b[0]):max(span_a[1], span_b[1])]

    def _view_fragment_bounds(self, spans: list[Span]) -> tuple[int, int] | None:
        """Contiguous non-GAP slice of `self.view.text` containing `spans`, or None if `spans` is absent or crosses GAP."""
        if not spans:
            return None
        try:
            lo, hi = raw_range(self.view, spans)
        except IndexError:
            return None
        if GAP in self.view.text[lo:hi]:
            return None
        left_gap = self.view.text.rfind(GAP, 0, lo)
        right_gap = self.view.text.find(GAP, hi)
        return (0 if left_gap == -1 else left_gap + 1), (len(self.view.text) if right_gap == -1 else right_gap)

    def _spans_same_fragment(self, spans_a: list[Span], spans_b: list[Span]) -> bool:
        frag_a = self._view_fragment_bounds(spans_a)
        frag_b = self._view_fragment_bounds(spans_b)
        return frag_a is not None and frag_b is not None and frag_a == frag_b

    def _spans_same_fragment_as_cell(self, spans: list[Span], segment: str, cell: TableCell) -> bool:
        cell_span = self._cell_view_span(segment, cell)
        if cell_span is None:
            return False
        for sp in spans:
            try:
                sp_lo, sp_hi = raw_range(self.view, [sp])
            except IndexError:
                return False
            if GAP in self.view.text[min(cell_span[0], sp_lo):max(cell_span[1], sp_hi)]:
                return False
        return True

    def _has_gap_between(self, seg_a: str, seg_b: str) -> bool:
        last_a = self._view_last_idx.get(seg_a)
        first_b = self._view_first_idx.get(seg_b)
        if last_a is None or first_b is None or last_a >= first_b:
            return True
        return GAP in self.view.text[last_a:first_b]

    def _next_table_segment(self, segment: str) -> str | None:
        """Adjacent table passage on the next page, skipping only furniture and isolated page numbers."""
        idx = self._passage_pos.get(segment)
        if idx is None or segment not in self.tables:
            return None
        src = self.passages[idx]
        page = src.page
        table_src = self.tables[segment]

        for cand in self.passages[idx + 1:]:
            if cand.status != "ok" or cand.page < page or cand.page > page + 1:
                return None
            for wp, wi in self._withheld_order:
                if (src.page, src.index) < (wp, wi) < (cand.page, cand.index):
                    return None
            is_skippable = (
                cand.label in FURNITURE
                or cand.id in self.inferred_furniture
                or (
                    cand.table is None
                    and cand.label not in HEADINGS
                    and cand.label not in ("Caption", "Footnote", "Table")
                    and (not cand.text.strip() or bool(_FOLIO_RE.fullmatch(cand.text)))
                )
            )
            if is_skippable:
                continue
            if cand.page != page + 1 or cand.table is None:
                return None
            following = cand.id
            if following not in self.tables or following not in self._view_offsets:
                return None
            if self.tables[following].columns != table_src.columns or self._has_gap_between(segment, following):
                return None
            return following
        return None

    def _continuation_row(self, segment: str, following: str, item: TableCell) -> int | None:
        """Continuation row index on `following` (skipping a repeated header) when its key cell is blank."""
        table_prev = self.tables[segment]
        table_next = self.tables[following]
        prev_row0_cells = [c for c in table_prev.cells if c.row == 0]
        row0_cells = [c for c in table_next.cells if c.row == 0]
        prev_row0 = {c.column: normalise(c.text).text for c in prev_row0_cells}
        next_row0_nonempty = [c for c in row0_cells if c.text.strip()]
        repeated_header = (
            any(c.role == "column_header" for c in prev_row0_cells)
            and any(v for v in prev_row0.values())
            and bool(next_row0_nonempty)
            and all(normalise(c.text).text == prev_row0.get(c.column, "") for c in next_row0_nonempty)
        )
        cont_row_idx = 1 if repeated_header else 0
        if cont_row_idx >= table_next.rows:
            return None
        key_cells = [
            c for c in table_next.cells
            if c.row == cont_row_idx and c.column == item.column and c.colspan == item.colspan
        ]
        if len(key_cells) != 1:
            return None
        key_cell = key_cells[0]
        if key_cell.rowspan != 1 or key_cell.text.strip():
            return None
        return cont_row_idx

    def has_crosspage_table_continuation(self) -> bool:
        """Whether `view` contains an adjacent cross-page blank-key continuation row."""
        if not self._is_v12():
            return False
        for seg in self._view_offsets:
            table_prev = self.tables.get(seg)
            if table_prev is None or table_prev.rows <= 0:
                continue
            following = self._next_table_segment(seg)
            if following is None:
                continue
            last_row = table_prev.rows - 1
            last_row_cells = sorted(
                (c for c in table_prev.cells if c.row == last_row and c.rowspan == 1
                 and c.text.strip() and self._cell_in_view(seg, c)),
                key=lambda c: c.column,
            )
            if not last_row_cells:
                continue
            cont_row_idx = self._continuation_row(seg, following, last_row_cells[0])
            if cont_row_idx is None:
                continue
            table_next = self.tables[following]
            if any(
                c.row == cont_row_idx and c.rowspan == 1 and c.start < c.end and self._cell_in_view(following, c)
                and (not self._is_v13() or self._same_fragment_cells(seg, last_row_cells[0], following, c))
                for c in table_next.cells
            ):
                return True
        return False

    def _continuation_context(
        self, segment: str, item_cell: TableCell | None
    ) -> tuple[str, int, list[TableCell], list[tuple[TableCell, TableCell, BlockText, BlockText | None]]] | None:
        """Build isolated continuation cells and 2-cell `BlockText` pairs for `item_cell` on `segment`'s last row."""
        if not self._is_v12() or item_cell is None or item_cell.rowspan != 1 or segment not in self.tables:
            return None
        table_prev = self.tables[segment]
        if item_cell.row != table_prev.rows - 1:
            return None
        following = self._next_table_segment(segment)
        if following is None:
            return None
        cont_row_idx = self._continuation_row(segment, following, item_cell)
        if cont_row_idx is None:
            return None
        table_next = self.tables[following]
        cont_cells = [
            c for c in table_next.cells
            if c.row == cont_row_idx and c.rowspan == 1 and c.start < c.end and self._cell_in_view(following, c)
            and (not self._is_v13() or self._same_fragment_cells(segment, item_cell, following, c))
        ]
        if not cont_cells:
            return None
        prev_cells = [
            c for c in table_prev.cells
            if c.row <= item_cell.row < c.row + c.rowspan
            and c.row + c.rowspan - 1 == item_cell.row
            and c.start < c.end
            and self._cell_in_view(segment, c)
            and (not self._is_v13() or self._same_fragment_cells(segment, item_cell, segment, c))
        ]
        cont_by_col = {(c.column, c.colspan): c for c in cont_cells}
        text_prev = self._texts.get(segment, "")
        text_next = self._texts.get(following, "")
        pairs: list[tuple[TableCell, TableCell, BlockText, BlockText | None]] = []
        for cell_pN in prev_cells:
            cell_pN1 = cont_by_col.get((cell_pN.column, cell_pN.colspan))
            if cell_pN1 is None:
                continue
            # Under v13, both `prev_cells` and `cont_cells` already share `item_cell`'s contiguous fragment,
            # so `cell_pN` and `cell_pN1` belong to the same fragment by transitivity.
            pv = BlockText.of([
                (segment, text_prev, Span(segment_id=segment, start=cell_pN.start, end=cell_pN.end)),
                (following, text_next, Span(segment_id=following, start=cell_pN1.start, end=cell_pN1.end)),
            ])
            tpv: BlockText | None = None
            if cell_pN.text[-1:].isalpha() and cell_pN1.text[:1].islower():
                tight_text = text_prev[cell_pN.start:cell_pN.end] + text_next[cell_pN1.start:cell_pN1.end]
                tight_origins = tuple((segment, off) for off in range(cell_pN.start, cell_pN.end)) + tuple(
                    (following, off) for off in range(cell_pN1.start, cell_pN1.end)
                )
                tpv = BlockText(tight_text, tight_origins)
            pairs.append((cell_pN, cell_pN1, pv, tpv))
        return following, cont_row_idx, cont_cells, pairs

    def _item_support(self, spans: list[Span], segment: str, item: TableCell, *,
                      anchor_spans: list[Span] | None = None,
                      allow_continuation: bool = True) -> bool:
        """A verbatim continuation may join the last row to an aligned cell with a blank key on the next page."""
        following_v12: str | None = None
        skipped: frozenset[str] = frozenset()
        if (
            self._is_v12()
            and allow_continuation
            and item.rowspan == 1
            and segment in self.tables
            and item.row == self.tables[segment].rows - 1
        ):
            following_v12 = self._next_table_segment(segment)
            if following_v12 is not None:
                i_seg = self._passage_pos.get(segment)
                i_fol = self._passage_pos.get(following_v12)
                if i_seg is not None and i_fol is not None and i_seg < i_fol:
                    skipped = frozenset(p.id for p in self.passages[i_seg + 1 : i_fol])

        touched: dict[str, list[TableCell]] = {}
        skipped_seen = False
        for span in spans:
            if span.segment_id in skipped:
                skipped_seen = True
                continue
            if span.segment_id not in self.tables:
                return False
            cells = sorted((cell for cell in self.tables[span.segment_id].cells
                            if max(cell.start, span.start) < min(cell.end, span.end)), key=lambda cell: cell.start)
            if not cells:
                return False
            # Canonical offsets can leave a note outside the table cells but in the very same segment.
            cursor = span.start
            gaps = []
            for cell in cells:
                if cursor < cell.start:
                    gaps.append((cursor, cell.start))
                cursor = max(cursor, cell.end)
            if cursor < span.end:
                gaps.append((cursor, span.end))
            if gaps:
                offset = raw_range(self.view, [span])[0] - span.start
                if any(self.view.text[offset + lo:offset + hi].replace("|", "").strip() for lo, hi in gaps):
                    return False
            touched.setdefault(span.segment_id, []).extend(cells)
        local = touched.pop(segment, [])
        if any(not cell.row <= item.row < cell.row + cell.rowspan for cell in local):
            return False
        if not self._is_v12():
            if not local:
                return False
            if not touched:
                return True
            if len(touched) != 1 or item.row != self.tables[segment].rows - 1:
                return False
            following, continuation = next(iter(touched.items()))
            page = segment.partition("_")[0].removeprefix("p")
            if not page.isdecimal() or not following.startswith(f"p{int(page) + 1}_"):
                return False
            if list(dict.fromkeys(span.segment_id for span in spans)) != [segment, following]:
                return False
            table = self.tables[following]
            columns = {(cell.column, cell.colspan) for cell in local}
            if (table.columns != self.tables[segment].columns or len(columns) != 1 or not continuation
                    or any(cell.row != 0 or cell.rowspan != 1 or (cell.column, cell.colspan) not in columns
                           for cell in continuation)):
                return False
            return any(cell.row == 0 and cell.column == item.column and cell.colspan == item.colspan
                       and not cell.text.strip() for cell in table.cells)
        if self._is_v13():
            if anchor_spans:
                if not self._spans_same_fragment(anchor_spans, spans):
                    return False
            elif not self._spans_same_fragment_as_cell(spans, segment, item):
                return False
        if not touched:
            return bool(local) and not skipped_seen
        if not allow_continuation:
            return False
        if len(touched) != 1 or item.rowspan != 1 or item.row != self.tables[segment].rows - 1:
            return False
        following, continuation = next(iter(touched.items()))
        if following != following_v12:
            return False
        cont_row_idx = self._continuation_row(segment, following, item)
        if cont_row_idx is None:
            return False
        if local:
            cont_data = [cell for cell in continuation if cell.row == cont_row_idx]
            if (
                not cont_data
                or any(cell.row != cont_row_idx and not (cont_row_idx == 1 and cell.row == 0) for cell in continuation)
                or any(cell.rowspan != 1 for cell in cont_data)
            ):
                return False
            if any(cell.row + cell.rowspan - 1 != item.row for cell in local):
                return False
            seg_order = list(dict.fromkeys(span.segment_id for span in spans))
            if seg_order[0] != segment or seg_order[-1] != following or any(s not in skipped for s in seg_order[1:-1]):
                return False
            columns = {(cell.column, cell.colspan) for cell in local}
            cont_cols = {(cell.column, cell.colspan) for cell in cont_data}
            return len(cont_cols) == 1 and cont_cols.issubset(columns)
        if skipped_seen or not continuation or any(cell.row != cont_row_idx or cell.rowspan != 1 for cell in continuation):
            return False
        prev_cols = {
            (c.column, c.colspan)
            for c in self.tables[segment].cells
            if c.row <= item.row < c.row + c.rowspan and c.row + c.rowspan - 1 == item.row
        }
        cont_cols = {(cell.column, cell.colspan) for cell in continuation}
        return len(cont_cols) == 1 and cont_cols.issubset(prev_cols)

    def _row_for_cell(
        self, segment: str, cell: TableCell, anchor_spans: list[Span] | None = None,
    ) -> list[tuple[int, int]]:
        cells = self.tables[segment].cells
        anchor_frag: tuple[int, int] | None = None
        if self._is_v13():
            if anchor_spans:
                anchor_frag = self._view_fragment_bounds(anchor_spans)
            else:
                cell_span = self._cell_view_span(segment, cell)
                if cell_span is not None:
                    left_gap = self.view.text.rfind(GAP, 0, cell_span[0])
                    right_gap = self.view.text.find(GAP, cell_span[1])
                    anchor_frag = (
                        (0 if left_gap == -1 else left_gap + 1),
                        (len(self.view.text) if right_gap == -1 else right_gap),
                    )
            if anchor_frag is None:
                return []
        ranges = []
        for each in cells:
            if each.start < each.end and each.row <= cell.row < each.row + each.rowspan:
                if self._is_v13():
                    assert anchor_frag is not None
                    frag_lo, frag_hi = anchor_frag
                    positions = [
                        idx for idx in range(frag_lo, frag_hi)
                        if (origin := self.view.origins[idx]) is not None
                        and origin[0] == segment
                        and each.start <= origin[1] < each.end
                    ]
                    if positions:
                        ranges.append((positions[0], positions[-1] + 1))
                    continue
                try:
                    ranges.append(raw_range(self.view, [Span(segment_id=segment, start=each.start,
                                                             end=each.end)]))
                except IndexError:  # the cell lies outside this view
                    continue
        return ranges

    def _row(self, spans: list[Span]) -> list[tuple[int, int]]:
        """The view range of each cell of the table row whose cell holds the whole quote, from the parse's own cells;
        none when the quote is not inside one table cell. Cells are searched apart, never as one range from the first to
        the last: a cell spanning several rows (or the text between cells) would otherwise widen it over other rows.
        Under v13, every returned cell range is intersected with the anchor's contiguous non-GAP fragment so neither
        sibling cells nor a split identifying cell can match across a historical mask or break."""
        cell = self._cell(spans)
        if cell is None:
            return []
        return self._row_for_cell(spans[0].segment_id, cell, anchor_spans=spans)

    def _places(self, text: str, within: tuple[int, int] | None = None, numeric: bool = False) -> list[list[Span]]:
        """Occurrences in the view, those inside the text this window showed first."""
        places = located(self.view, text, within=within, numeric=numeric)
        return sorted(places, key=lambda spans: not self.shown[0] <= raw_range(self.view, spans)[0] < self.shown[1])

    def _near(self, text: str, within: tuple[int, int] | None = None) -> list[Span] | None:
        """The one place `text` was nearly copied from (`NEAR`), or None when it is short or is not one place."""
        length = len(normalise(text).text)
        if length < NEAR:
            return None
        places = nearly(self.view, text, max(3, length // 50), within=within)
        return places[0] if len(places) == 1 else None

    def _text(self, spans: list[Span]) -> str:
        """The source text a repaired quote or value stores, as an exact one is compared (`locate.printed`)."""
        start, end = raw_range(self.view, spans)
        return printed(self.view.text[start:end])

    def _near_in_pairs(
        self,
        pairs: Sequence[tuple[TableCell, TableCell, BlockText, BlockText | None]],
        quote: str,
    ) -> tuple[list[Span], str] | None:
        norm_q = normalise(quote).text
        length = len(norm_q)
        if length < NEAR:
            return None
        bound = max(3, length // 50)
        by_key: dict[tuple, tuple[list[Span], bool, float]] = {}
        for _, _, pv, tpv in pairs:
            for block, is_tight in ((pv, False), (tpv, True)):
                if block is None:
                    continue
                for spans in nearly(block, quote, bound):
                    k = _pair_spans_key(spans)
                    sep = "" if is_tight else "\n"
                    frag = printed(sep.join(self._texts[s.segment_id][s.start:s.end] for s in spans))
                    score = SequenceMatcher(None, normalise(frag).text, norm_q).ratio()
                    prev_entry = by_key.get(k)
                    if prev_entry is None or score > prev_entry[2]:
                        by_key[k] = (spans, is_tight, score)
        if len(by_key) != 1:
            return None
        near, is_tight, _ = next(iter(by_key.values()))
        sep = "" if is_tight else "\n"
        repaired_text = printed(sep.join(self._texts[s.segment_id][s.start:s.end] for s in near))
        return near, repaired_text

    def _locate_in_pair(
        self, pv: BlockText, tpv: BlockText | None, text: str, *, numeric: bool = False
    ) -> list[list[Span]]:
        found = list(located(pv, text, numeric=numeric))
        if tpv is not None:
            seen = {_pair_spans_key(s) for s in found}
            for spans in located(tpv, text, numeric=numeric):
                k = _pair_spans_key(spans)
                if k not in seen:
                    seen.add(k)
                    found.append(spans)
        return found

    def _scalar(self, path: tuple, node: Node, candidate: Any, item: tuple | None, anchor: tuple | None,
                item_anchors: tuple[tuple, ...] = (),
                allowed_fragments: frozenset[int] | None = None,
                owner_item: tuple | None = None,
                owner_row: tuple[str, TableCell, bool, list[Span] | None] | None = None) -> _Found:
        if self.select and _field_path(path) in self.select_fields:
            pointer = candidate.get("quote") if isinstance(candidate, dict) and set(candidate) == {"quote"} else None
            item_spans = [Span(segment_id=s, start=a, end=b) for s, a, b in anchor] if anchor else []
            direct = item is not None and not any(isinstance(step, int) for step in path[len(item[0]) + 1:])
            cell = self._cell(item_spans) if direct else None
            identified_row = cell is not None and cell.rowspan == 1
            try:
                value, spans, owned = self.select(pointer, allow_heading=item is None,
                                                  allow_table_continuation=identified_row)
                if owned and len(self.fragments) > 1:
                    start, end = raw_range(self.view, spans)
                    if not any(lo <= start and end <= hi for lo, hi in self.fragments):
                        raise ValueError("selection crosses a record fragment")
                if identified_row and not self._item_support(spans, item_spans[0].segment_id, cell):
                    raise ValueError("selection outside the identified item's row")
            except (KeyError, ValueError):
                return self._rejected(path, None, "invalid_source_selection", item, anchor)
            return _Found(path, value, value, self.window, spans=spans, support="literal", item=item, anchor=anchor,
                          selected=True, selected_in_record=owned)
        if not isinstance(candidate, dict):
            return self._rejected(path, candidate, "malformed_candidate", item, anchor)
        value, quote = candidate.get("value"), candidate.get("quote")
        found = self._rejected(path, value, None, item, anchor)
        found.quote = quote if isinstance(quote, str) else None
        typed = typed_value(value, node)
        if typed is None:
            found.reason = "no_value" if value is None and self.heading_context else "type_mismatch"
            return found
        found.value = typed
        # A list item's values are its own occurrence's first: a cell printed in several rows is this row's.
        item_spans = [Span(segment_id=s, start=a, end=b) for s, a, b in anchor] if anchor else []
        anchor_keys = list(item_anchors) if self._is_v13() else []
        if anchor is not None and anchor not in anchor_keys:
            anchor_keys.append(anchor)
        anchor_span_groups = [
            [Span(segment_id=s, start=a, end=b) for s, a, b in key]
            for key in anchor_keys
        ]
        own = raw_range(self.view, item_spans) if item_spans else None
        # Under v13, apply direct-field table-row restrictions relative to the nearest owning list item
        # (`owner_item`), keeping `item` as the outer merge identity and supporting unambiguous repeated or
        # multi-cell single-row anchors (`owner_row`); v10..v12 keep top-level `item` behavior.
        direct_owner = owner_item if (self._is_v13() and owner_item is not None) else item
        direct_item = direct_owner is not None and not any(isinstance(step, int) for step in path[len(direct_owner[0]) + 1:])
        row = self._item_row(item_spans)
        item_seg: str | None = None
        item_cell: TableCell | None = None
        exact_single_cell = False
        row_anchor_spans: list[Span] | None = item_spans or None
        if self.table_row_grounding and direct_item:
            if self._is_v13() and owner_row is not None:
                item_seg, item_cell, exact_single_cell, row_anchor_spans = owner_row
                row = self._row_for_cell(item_seg, item_cell, anchor_spans=row_anchor_spans)
            else:
                anchor_cell = self._cell(item_spans) if item_spans else None
                if anchor_cell is not None and (bool(row) or (self._is_v13() and anchor_cell.rowspan == 1)):
                    item_seg, item_cell, exact_single_cell = item_spans[0].segment_id, anchor_cell, True

        def belongs(spans: list[Span]) -> bool:
            # Under v13, EVERY leaf carrying fragment constraints (including repeated identifying text within
            # a fragment) or one or more enclosing/local item anchors (direct or nested, single-cell, multi-cell,
            # or spanning) must stay within the intersection of every applicable contiguous non-GAP fragment.
            if self._is_v13():
                if allowed_fragments is not None:
                    frag_idx = self._fragment_index(spans)
                    if frag_idx is None or frag_idx not in allowed_fragments:
                        return False
                if anchor_span_groups and not all(
                    self._spans_same_fragment(group, spans) for group in anchor_span_groups
                ):
                    return False
            if item_cell is None or item_seg is None:
                return True
            return self._item_support(
                spans, item_seg, item_cell,
                anchor_spans=row_anchor_spans,
                allow_continuation=(exact_single_cell if self._is_v13() else True),
            )

        cont_ctx = (
            self._continuation_context(item_seg, item_cell)
            if (self._is_v12() and item_cell is not None and item_seg is not None and exact_single_cell)
            else None
        )
        policy = evidence_policy(self.nodes, _field_path(path))
        passage = isinstance(typed, bool) or node.allowed_values is not None or \
            policy == "derived"  # a passage may support it, unprinted
        free = self.repair and node.type in ("string", "verbatim-string") and not passage
        row_quotes: list[list[Span]] = []
        cont_quotes: list[list[Span]] = []
        pair_quotes: list[list[Span]] = []
        quoted: list[list[Span]] = []
        if found.quote and found.quote.strip():
            row_quotes = [spans for within in row for spans in self._places(quote, within)]
            if self._is_v12() and not row_quotes and cont_ctx is not None:
                following, _, cont_cells, pairs = cont_ctx
                for c in cont_cells:
                    try:
                        within = raw_range(self.view, [Span(segment_id=following, start=c.start, end=c.end)])
                    except IndexError:
                        continue
                    for spans in self._places(quote, within):
                        if spans not in cont_quotes:
                            cont_quotes.append(spans)
                if not cont_quotes:
                    seen_pq: set[tuple] = set()
                    for _, _, pv, tpv in pairs:
                        for spans in self._locate_in_pair(pv, tpv, quote):
                            k = _pair_spans_key(spans)
                            if k not in seen_pq:
                                seen_pq.add(k)
                                pair_quotes.append(spans)
                quoted = (
                    row_quotes
                    or cont_quotes
                    or pair_quotes
                    or (self._places(quote, own) if own else [])
                    or self._places(quote)
                )
            else:
                quoted = row_quotes or (self._places(quote, own) if own else []) or self._places(quote)
            if not quoted and free:
                if own and (near := self._near(quote, own)):
                    quoted, found.quote, found.repaired = [near], self._text(near), True
                elif self._is_v12() and cont_ctx is not None and (pair_near := self._near_in_pairs(cont_ctx[3], quote)):
                    near, repaired_text = pair_near
                    quoted, found.quote, found.repaired = [near], repaired_text, True
                elif near := self._near(quote):
                    quoted, found.quote, found.repaired = [near], self._text(near), True
        if quoted and ((not row_quotes and item_cell is not None)
                       or (self._is_v13() and (anchor_span_groups or allowed_fragments is not None))):
            quoted = [spans for spans in quoted if belongs(spans)]
            if not quoted:
                found.kind = "proposed"
                found.reason = "quote_outside_item_row" if item_cell is not None else "quote_not_in_source"
                found.quote, found.repaired = quote, False
                return found
        if not quoted:
            if self.context is not None and item is None:
                # Context grounds printed literals only; an explicitly derived field may retain a supporting
                # passage as a proposal. Disable repair so source metadata and near copies cannot become evidence.
                inherited = _Checker(self.context, (0, len(self.context.text)), self.window, self.nodes,
                                     self.tables, repair=False, heading_context=True,
                                     entry_version=self.entry_version, passages=self.passages,
                                     withheld=self.withheld, inferred_furniture=self.inferred_furniture,
                                     texts=self._texts)._scalar(
                                         path, node, candidate, item, anchor)
                if inherited.support == "literal" or (policy == "derived" and inherited.support == "supporting"):
                    return inherited
            found.reason = "quote_not_in_source" if found.quote and found.quote.strip() else "no_quote"
            return found
        numeric = isinstance(typed, (int, float)) and not isinstance(typed, bool)
        literal: list[list[Span]] = []
        for spans in quoted:
            if self._is_v12() and len(spans) > 1 and cont_ctx is not None and len({s.segment_id for s in spans}) > 1:
                _, _, _, pairs = cont_ctx
                for text in forms(typed):
                    for _, _, pv, tpv in pairs:
                        for each in self._locate_in_pair(pv, tpv, text, numeric=numeric):
                            if _encloses(spans, each) and belongs(each) and each not in literal:
                                literal.append(each)
            else:
                within = raw_range(self.view, spans)
                for text in forms(typed):
                    # Every `spans` in `quoted` already satisfied `belongs(spans)` above, so any sub-interval
                    # located within `spans` lies inside the same contiguous non-GAP fragment and cells.
                    literal += [each for each in self._places(text, within, numeric)
                                if each not in literal and (bool(row_quotes) or belongs(each))]
        # A quoted row identifier may locate a value in another cell. For a boolean, a neighbouring
        # field's true/false says nothing about the quoted field: keep its supporting passage.
        unique_quoted = self._first_fragment_unique(quoted)
        if not literal and len(unique_quoted) == 1 and not isinstance(typed, bool):
            row_ranges = row if item_cell is not None else self._row(unique_quoted[0])
            if self._is_v12() and cont_ctx is not None and cont_quotes:
                following, _, cont_cells, _ = cont_ctx
                for c in cont_cells:
                    try:
                        row_ranges = [*row_ranges, raw_range(self.view, [Span(segment_id=following, start=c.start, end=c.end)])]
                    except IndexError:
                        continue
            for within in row_ranges:
                for text in forms(typed):
                    # When `item_cell is None`, `unique_quoted[0]` already passed `belongs()` and `_row()`
                    # restricts every returned cell range to that quote's contiguous non-GAP fragment under v13.
                    literal += [each for each in self._places(text, within, numeric)
                                if each not in literal and (not self._is_v12() or item_cell is None or belongs(each))]
        if not literal and free and len(unique_quoted) == 1:
            # A page break can divide the printed value beyond its quoted cell. Locate the complete value in
            # contiguous source text, enclosing that quote; never infer or join a table continuation. A single pass
            # (`enclosing`) also takes a whole passage quoted by part of it: nothing reads that value again.
            quote_spans = unique_quoted[0]
            for text in forms(typed):
                for spans in self._places(text):
                    if (len(spans) < 2 and not self.enclosing) or not belongs(spans):
                        continue
                    if self._is_v12():
                        if _encloses(spans, quote_spans):
                            literal.append(spans)
                    else:
                        start, end = raw_range(self.view, spans)
                        if any(start <= a and b <= end for a, b in (raw_range(self.view, quote) for quote in unique_quoted)):
                            literal.append(spans)
                if self._is_v12() and cont_ctx is not None:
                    _, _, _, pairs = cont_ctx
                    for _, _, pv, tpv in pairs:
                        for spans in self._locate_in_pair(pv, tpv, text, numeric=numeric):
                            if belongs(spans) and _encloses(spans, quote_spans) and spans not in literal:
                                literal.append(spans)
        if literal:
            found.support, found.spans, found.alternatives = "literal", literal[0], literal[1:]
        elif passage:
            found.support, found.spans, found.alternatives = "supporting", quoted[0], quoted[1:]
        else:
            # A field whose policy takes no Evidence is a proposal for that reason, printed in its quote or not.
            reason = "value_not_in_quote" if policy == "quoted" else f"evidence_policy_{policy}"
            found.kind, found.reason, found.spans, found.alternatives = "proposed", reason, quoted[0], quoted[1:]
            return found
        found.kind, found.reason = "candidate", None
        return found


# --- prompts (pinned versions stay byte-identical) -----------------------------------------------------------------

# The schema fixes granularity; indices are not duplicate records, and children stay nested.
DISCOVERY_SCOPE = (
    ' The record definition sets the unit to separate. A table title or section is not an enclosing record '
    'unless it itself matches that definition. When the requested records are presented as table entries '
    'without a requested enclosing record, each matching data row starts its own record; mark the shared '
    'title and column headers as other. An index, concordance or summary that only lists records described '
    'elsewhere is other, not additional record starts. Keep each requested enclosing record whole in this '
    'pass: its internal headings, tables, citations and numbered items belong to it, including separately '
    'identified entities printed inside it; they do not start peer records. Use other only for text '
    'outside every requested record, not sections inside one.'
)
COMPLETE_TEXT_V9 = ("\nFor each text field, return the complete source expression that answers it, including qualifying "
                    "phrases, parentheses and appositions that belong to the value. Do not shorten it to a familiar "
                    "name or a normalized fragment unless the field explicitly asks for normalization or labels. "
                    "Distinguish value from quote: the quote copies the source exactly, including adjoining note "
                    "markers; the value excludes markers explicitly defined as notes in the shown source, unless "
                    "the field requests them. Preserve punctuation that belongs to the value itself.")
ENTRY = ("You extract structured data from one record of a source document. A record is: {description}\n{notes}"
         "Answer every field with null when the record does not give it, or with an object: \"value\" (typed as the "
         "field) and \"quote\" (the exact text of the record that states or supports the value, copied character "
         "for character). For each object in a list also give \"_item_text\": the exact text of the record where that "
         "item appears, or null. Read values from the RECORD text; EARLIER and LATER text belongs to the same record "
         "and is shown so that a value crossing the cut is whole; CONTEXT is not part of the record. Never invent a "
         "value. Return only the JSON object.")
# Ask the entry call for complete values so a quote in the record can support a value without a second reading.
SINGLE_PASS = ("\nGive each value complete: a descriptive field's whole passage across paragraphs or pages, without "
               "text of other fields.")
CROSS_PAGE_TABLE_ROW_V12 = (
    "\nWhen a table continues across a page break (even across a page number or header/footer), "
    "a leading data row on the next page whose identifying column is blank continues the "
    "preceding row: merge its continued cell text into that preceding row's item and "
    "do not emit a separate list item with a null key."
)
# No request shows a candidate "to be judged" any more (the retired verification switch did), yet that sentence stays:
# the value-only readings were measured with it, and without it one catalogue with child records lost right links
# (21 November 2026, Qwen3.8-27B-NVFP4, the values of two field models: 115 against 118, and 101 against 106).
VERIFY_RECORD = (
    "Read the source independently of any shown candidate value, for one record. A record is: {description}\n{notes}\n"
    "Candidates are of two kinds. One shown with only its field path is a field to read again: return its value for "
    "THIS RECORD, or null if the source does not give it. One shown with a value and quote is to be judged: answer "
    "supported, unsupported or unclear; its value must belong to this subject or list item in the RECORD. Read each "
    "field's meaning, not just a matching word. "
    "CONTEXT contains surrounding source, including other records: only an applicable shared heading or an "
    "explicitly shared table qualification may supply a value from it. When CONTEXT names the enclosing record, a "
    "scalar may inherit what is stated for that whole record or a group containing this child, never what belongs "
    "only to its parent or another record. Follow headings in source order: a later statement replaces an earlier "
    "value only when it changes the same field for this record; preserve compatible higher-level context. A group "
    "heading that follows this record does not apply to it. Attribute each value to the requested subject and "
    "relationship; do not transfer properties from related entities unless the source supports that attribution. "
    "Return only the requested JSON object. Do not infer missing values.")
# One reading per record of a field the records under one admitted heading may inherit from it (`_Run._shared`).
VERIFY_RECORDS = (
    "Read the source independently for each marked record. A record is: {description}\n{notes}\n"
    "FIELD names one field to read again. For each record label return that field's value for THAT RECORD, or null "
    "if the source does not give it. Read every record on its own, and the field's meaning, not just a matching "
    "word. "
    "CONTEXT contains surrounding source, including other records: only an applicable shared heading or an "
    "explicitly shared table qualification may supply a value from outside a record's own text; another record's "
    "text never supplies it. Follow headings in source order: a later statement replaces an earlier value only "
    "when it changes the same field for the records that follow it; preserve compatible higher-level context. A "
    "group heading that follows a record does not apply to it. Attribute each value to the requested subject and "
    "relationship; do not transfer properties from related entities unless the source supports that attribution. "
    "Return only the requested JSON object. Do not infer missing values.")
# shortcut: a fixed number of records per shared reading, sized so that their replies stay well inside the
# verification reserve (2048 tokens; a reading measured 21 to 44 when it also quoted its source); count the replies if
# readings grow longer.
SHARED = 16
_ALONE = object()  # no shared reading: the record's own verification call reads it

CHILD = ("You extract structured data from one record of a source document. A record is: {description}\n{notes}"
         "The RECORD is printed inside another record, whose own text (before and after it in the source) is shown as "
         "CONTEXT. Answer every field with null when the shown source does not support it, or with an object: "
         "\"value\" (typed as the field) and \"quote\" (the exact source text that states or supports the value, "
         "copied character for character). For each object in a list also give \"_item_text\": the exact text of the "
         "record where that item appears, or null. Read values from the RECORD text; EARLIER and LATER text belongs to "
         "the same record and is shown so that a value crossing the cut is whole. For a scalar field outside lists, "
         "CONTEXT may supply the value only when it states it for the enclosing record as a whole or for a group that "
         "contains this record (such as where it lies or how it is dated); quote that statement. A value CONTEXT gives "
         "for another record, or a property of the enclosing record that does not hold for what it contains, is not "
         "this record's, and the RECORD's own statement wins over a conflicting one. List items and all their values "
         "must come from the RECORD. Never invent a value. Return only the JSON object.")

ARBITRATION = ("Several candidate values, each located in the record's text, were found in one record of a source "
               "document for one field. Choose the label of the candidate whose value is correct for the field, given "
               "its source text, or NONE when none is. Return only the JSON object.")

DOCUMENT = ("You extract fields that describe a whole source document, not one record.\n{notes}"
            "Answer every field with null when the text shown does not give it, or with an object: \"value\" (typed "
            "as the field) and \"quote\" (the exact supporting text, copied character for character). For each object "
            "in a list also give \"_item_text\": the exact text where that item appears, or null. Never invent a "
            "value. Return only the JSON object.")

REPAIRED = "a nearly verbatim quote was restored from the source"

UNCITED = ("no_quote", "quote_not_in_source")


def _notes(nodes: list[Node]) -> str:
    return "".join(f"{line}\n" for line in notes(nodes))


def _source_text(units: Sequence[Unit], texts: dict[str, str], tables: dict[str, PageTable],
                 breaks: frozenset[int] = frozenset(), label=None) -> str:
    """Discovery owns nonblank ranges; model input restores the empty columns beside each table line.

    When `breaks` marks non-contiguous record fragments, separates fragments with `[...]` so the model sees that
    intervening source text was omitted.
    """
    shown: list[Unit] = []
    for unit in units:
        start, end = unit.start, unit.end
        if unit.segment in tables:
            text = texts[unit.segment]
            while start > 0 and text[start - 1] in " \t":
                start -= 1
            while end < len(text) and text[end] in " \t":
                end += 1
        shown.append(Unit(unit.segment, start, end))
    labels = [label(unit) for unit in units] if label else None
    if not breaks:
        return text_of(shown, texts, labels)
    cuts = [0, *(index for index in sorted(breaks) if 0 < index < len(shown)), len(shown)]
    return "\n\n[...]\n\n".join(text_of(shown[first:last], texts, labels[first:last] if labels else None)
                         for first, last in pairwise(cuts))


def _user(window: Window, texts: dict[str, str], marker: str, tables: dict[str, PageTable], *,
          heading_context: bool = False, parent: bool = False, breaks: frozenset[int] = frozenset(),
          context_breaks: frozenset[int] = frozenset(), label=None) -> str:
    def source(units, unit_breaks: frozenset[int] = frozenset()):
        return _source_text(units, texts, tables, unit_breaks, label)
    if parent:
        return "\n\n".join(([f"### CONTEXT (the enclosing record's own text, in source order)\n{source(window.heading, context_breaks)}"]
                             if window.heading else []) +
                            ([f"### EARLIER TEXT\n{source(window.before)}"] if window.before else []) +
                            [f"### {marker}\n{source(window.primary, breaks)}\n### END {marker}"] +
                            ([f"### LATER TEXT\n{source(window.after)}"] if window.after else []))
    if heading_context:
        heading = [f"#### CONTEXT {index}/{len(window.heading)} "
                   f"({'latest' if index == len(window.heading) else 'earlier'} shown; source {unit.segment})\n"
                   f"{source([unit])}" for index, unit in enumerate(window.heading, 1)]
        context = "Excerpt labels are metadata, not source text.\n" + "\n".join(heading)
    else:
        context = source(window.heading, context_breaks)
    parts = ([f"### CONTEXT (not part of the record)\n{context}"] if window.heading else []) + \
        ([f"### EARLIER TEXT\n{source(window.before)}"] if window.before else []) + \
        [f"### {marker}\n{source(window.primary, breaks)}\n### END {marker}"] + \
        ([f"### LATER TEXT\n{source(window.after)}"] if window.after else [])
    return "\n\n".join(parts)


def _view(units: list[Unit], texts: dict[str, str], breaks: frozenset[int] = frozenset()) -> BlockText:
    return BlockText.of(
        [(unit.segment, texts[unit.segment], Span(segment_id=unit.segment, start=unit.start, end=unit.end))
         for unit in units],
        breaks=breaks,
    )


def _native_row_scope(primary_ranges: list[dict], row_index: int) -> list[dict] | dict:
    """Stable unique scope for one native GLiFormer output row: row 0 uses the canonical primary-range list
    (matching ordinary Catalog scopes across reader transitions), while sibling rows (`row_index >= 1`) emitted
    from the same window use `{ranges, row}`."""
    return list(primary_ranges) if row_index == 0 else {"ranges": primary_ranges, "row": row_index}


def _remap_breaks(units: Sequence[Unit], breaks: frozenset[int], selected: Sequence[Unit],
                  texts: dict[str, str] | None = None, order: dict[str, int] | None = None,
                  *, strict_omissions: bool = False) -> frozenset[int]:
    """Map fragment breaks on `units` onto an ordered subsequence (or sub-sliced units) `selected`.

    When `strict_omissions` is enabled (v13 context/shared rendering), also introduce a break whenever consecutive
    selected units skip an original unit in `units`, omit intervening nonblank text, overlap, or reverse direction.
    """
    if len(selected) < 2 or (not breaks and not strict_omissions):
        return frozenset()
    by_segment: dict[str, list[tuple[int, int, int, int]]] = {}
    fragment = 0
    for index, unit in enumerate(units):
        if index in breaks:
            fragment += 1
        by_segment.setdefault(unit.segment, []).append((unit.start, unit.end, index, fragment))

    def locate_unit(unit: Unit) -> tuple[int, int] | None:
        for start, end, orig_idx, frag in by_segment.get(unit.segment, ()):
            if start <= unit.start and unit.end <= end:
                return orig_idx, frag
        return None

    mapped: set[int] = set()
    prev_info = locate_unit(selected[0])
    for index in range(1, len(selected)):
        prev_unit, curr_unit = selected[index - 1], selected[index]
        curr_info = locate_unit(curr_unit)
        broken = False
        if prev_info is None or curr_info is None:
            broken = strict_omissions
        else:
            prev_idx, prev_frag = prev_info
            curr_idx, curr_frag = curr_info
            if curr_frag != prev_frag:
                broken = True
            elif strict_omissions and curr_idx != prev_idx + 1:
                # Allow consecutive sub-slices of the same original unit only when directly contiguous.
                same_contiguous_slice = (
                    curr_idx == prev_idx
                    and prev_unit.segment == curr_unit.segment
                    and prev_unit.end == curr_unit.start
                )
                if not same_contiguous_slice:
                    broken = True
        if strict_omissions and not broken:
            if order is not None and (prev_unit.segment not in order or curr_unit.segment not in order
                                      or (order[curr_unit.segment], curr_unit.start) < (order[prev_unit.segment], prev_unit.end)):
                broken = True
            elif (texts is not None and prev_unit.segment == curr_unit.segment
                  and texts.get(prev_unit.segment, "")[prev_unit.end:curr_unit.start].strip()):
                broken = True
        if broken:
            mapped.add(index)
        prev_info = curr_info
    return frozenset(mapped)


def _fragment_ranges(units: list[Unit], breaks: frozenset[int]) -> tuple[tuple[int, int], ...]:
    """View `[start, end)` offsets for each contiguous fragment when `breaks` splits `units`."""
    if not breaks or not units:
        return ()
    ranges: list[tuple[int, int]] = []
    frag_start = 0
    at = 0
    for index, unit in enumerate(units):
        if index > 0:
            if index in breaks:
                ranges.append((frag_start, at))
                frag_start = at + 1
            at += 1
        at += unit.end - unit.start
    ranges.append((frag_start, at))
    return tuple(ranges)


def _position(units: list[Unit], segment: str, offset: int) -> int:
    """Where a raw offset of `segment` lies in the view built from `units`."""
    at = 0
    for unit in units:
        if unit.segment == segment and unit.start <= offset <= unit.end:
            return at + offset - unit.start
        at += unit.end - unit.start + 1
    return 0


# --- one entry and the document ------------------------------------------------------------------------------------

@dataclass
class _Work:
    """What one entry's (or the document's) windows produced."""
    found: list[_Found] = field(default_factory=list)
    record: dict = field(default_factory=dict)
    contest: list[dict] = field(default_factory=list)
    items: list[dict] = field(default_factory=list)
    omitted: list[dict] = field(default_factory=list)
    calls: list = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    windows: int = 0
    failed: int = 0
    undecided: int = 0
    values: dict = field(default_factory=dict)
    conflicts: list = field(default_factory=list)
    native: list[dict] | None = None
    unit: str | None = None  # the entry's capture identity apart from its number (`calls.complete`)
    # The calls and issues of the readings this entry shares with others, by reading: counted once (`_artifact`).
    shared: dict = field(default_factory=dict)
    page: int | None = None  # the entry's first page, for its calls' priority (`calls.complete`)


class _Run:
    def __init__(self, schema: Schema, budget: _Budget, texts: dict[str, str], effective: dict,
                 tables: dict[str, PageTable] | None = None, entries: Sequence[dict] = (),
                 *, entry_breaks: dict[str, frozenset[int]] | None = None,
                 context_breaks: dict[str, frozenset[int]] | None = None,
                 break_index=None,
                 masked_ranges: Sequence[tuple[str, int, int, int, int]] = (),
                 source_tools=None,
                 passages: Sequence[Passage] = (), withheld: Sequence[Passage] = (),
                 inferred_furniture: frozenset[str] = frozenset(),
                 should_stop: Callable[[], bool] | None = None):
        self.schema, self.budget, self.texts, self.effective = schema, budget, texts, effective
        self.tables = tables or {}
        self.should_stop = should_stop
        self.nodes = schema.record_nodes
        self.scalars = dict(_scalar_nodes(self.nodes))
        self.order = {segment: index for index, segment in enumerate(texts)}  # each segment's place in source order
        self.entries = entries
        self.entry_breaks = entry_breaks or {}
        self.context_breaks = context_breaks or {}
        self.break_index = break_index
        self.masked_by_segment = discovery._masked_by_segment(masked_ranges) if masked_ranges else {}
        self.source_tools = source_tools
        self.passages = tuple(passages)
        self.withheld = tuple(withheld)
        self.inferred_furniture = inferred_furniture
        self.source_label = catalog_selections.source_labels(source_tools) if source_tools else None
        self.select_fields = catalog_selections.fields(self.nodes) if source_tools else set()
        # Entry number -> (the earliest heading admitted for it, the entries sharing that heading in source order).
        # Complete discovery alone decides it, so every member composes the same shared reading (`_shared`). A child,
        # or an entry with context that does not precede it (a table qualification), is in none and reads alone.
        self.groups: dict[int, tuple[Unit, tuple[int, ...]]] = {}
        self._readings: dict[tuple, Any] = {}
        self._asking: dict[tuple, threading.Lock] = {}  # per reading: its members wait for it, other readings run
        if effective["headings"]:
            at = lambda each: (self.order[each["segment"]], each["start"])
            under: dict[tuple, list[int]] = {}
            for number, entry in enumerate(entries):
                if entry.get("parent") is None and entry["ranges"] and entry["context"] \
                        and all(at(each) < at(entry["ranges"][0]) for each in entry["context"]):
                    earliest = min(entry["context"], key=at)
                    under.setdefault((earliest["segment"], earliest["start"], earliest["end"]), []).append(number)
            for heading, members in under.items():
                group = (Unit(*heading), tuple(members))
                self.groups.update((number, group) for number in members)

    def _stopped(self) -> bool:
        return not getattr(self.budget.chat, "runtime", None) and (
            self.should_stop() if self.should_stop is not None else stop_requested()
        )

    def _read(self, stage: str, number: int | None, units: list[Unit], system: str, schema: dict, marker: str,
              heading: tuple[Unit, ...], out: _Work, *, parent: bool = False,
              breaks: frozenset[int] = frozenset(), context_breaks: frozenset[int] = frozenset(),
              strict_context: bool = False, label=None) -> list[tuple[Window, dict | None]]:
        """Every window's reply in source order; a failed window is halved up to the versioned number of times.
        For a child record (`parent`), select excerpts of its enclosing record from `heading` within the request budget."""
        selected = parent
        break_starts = {(units[index].segment, units[index].start) for index in breaks}

        def window_breaks(primary: Sequence[Unit]) -> frozenset[int]:
            if not break_starts:
                return frozenset()
            return frozenset(
                index for index, unit in enumerate(primary)
                if index > 0 and (unit.segment, unit.start) in break_starts
            )

        def ctx_breaks(shown_heading: Sequence[Unit]) -> frozenset[int]:
            if not strict_context:
                return frozenset()
            return _remap_breaks(heading, context_breaks, shown_heading, self.texts, self.order, strict_omissions=True)

        def fits(window: Window) -> bool:
            cb = ctx_breaks(window.heading)
            user = _user(window, self.texts, marker, self.tables,
                         parent=parent, breaks=window_breaks(window.primary), context_breaks=cb, label=label) + \
                "\n\nReturn the JSON object now."
            return self.budget.fits(stage, system, user, schema)
        windows = plan(units, self.texts, fits, overlap=self.effective["overlap"], heading=heading,
                       candidates=self.effective["candidates"],
                       heading_context=selected)
        if windows is None:
            raise BudgetRefused(f"not even one character of source fits a {stage} request beside its instructions")
        if breaks and len(windows) > 1:
            cuts = [0, *(index for index in sorted(breaks) if 0 < index < len(units)), len(units)]
            windows = []
            for start, stop in pairwise(cuts):
                part_windows = plan(units[start:stop], self.texts, fits, overlap=self.effective["overlap"],
                                    heading=heading, candidates=self.effective["candidates"],
                                    heading_context=selected)
                if part_windows is None:
                    raise BudgetRefused(
                        f"not even one character of source fits a {stage} request beside its instructions")
                windows.extend(part_windows)
        replies = []
        queue = [(window, 0) for window in windows]
        while queue:
            if not getattr(self.budget.chat, "runtime", None) and (
                self.should_stop() if self.should_stop is not None else stop_requested()
            ):
                out.issues.append(Issue("deadline_partial", f"Cooperative deadline reached during {stage}.", number))
                out.failed += 1
                break
            window, depth = queue.pop(0)
            wb = window_breaks(window.primary)
            cb = ctx_breaks(window.heading)
            user = _user(window, self.texts, marker, self.tables,
                         parent=parent, breaks=wb, context_breaks=cb, label=label) + \
                "\n\nReturn the JSON object now."
            answer = self.budget.ask(stage, number, system, user, schema, out.calls, out.issues, out.unit, out.page)
            if answer is None and len(window.primary) > 1 and depth < self.effective["splits"]:
                if wb:
                    mid = sorted(wb)[len(wb) // 2]
                    halves = [
                        replace(window, primary=window.primary[:mid], after=()),
                        replace(window, primary=window.primary[mid:], before=()),
                    ]
                else:
                    halves = split(window, self.texts, fits, overlap=self.effective["overlap"],
                                   candidates=self.effective["candidates"],
                                   heading_context=selected)
                queue[0:0] = [(half, depth + 1) for half in halves]
                continue
            out.omitted += [{"stage": stage, "record": number, "kind": kind, **ranges_json([unit])[0]}
                            for kind, unit in window.omitted]
            if answer is None:
                out.failed += 1
                out.issues.append(Issue(f"{stage}_window_failed", f"no valid {stage} reply for "
                                        f"{discovery._where(window)}", number))
            replies.append((window, answer))
        out.windows += len(replies)
        return replies

    def entry(self, number: int, entry: dict, *, verify: bool = True, unit: str | None = None,
              page: int | None = None, partial_native: list | None = None) -> _Work:
        """The entry's windows read and checked, its candidates settled. Code settles a value located in the record at
        once; only a value inherited from a heading other records may share waits on `verify` (discovery complete), a
        proposal meanwhile (`_shared`). `unit` names it
        for the capture identity of its calls, `page` for their priority."""
        out = _Work(unit=unit, page=page)
        entry_version = self.effective.get("entry_version", ENTRY_VERSION_WITHOUT_PIN)
        is_v13 = entry_version >= 13
        breaks = self.entry_breaks.get(entry["id"], frozenset()) if "id" in entry and self.entry_breaks else frozenset()
        if isinstance(self.budget.chat.fields, gliformer.GLiFormerFields):
            out.native = partial_native if partial_native is not None else []
            if entry["end"] not in ("validated", "source_end"):
                out.failed = 1
                out.issues.append(Issue("entry_boundary_unresolved", "GLiFormer did not read an entry with an "
                                        "unresolved end", number))
                return out
            out.native, calls = gliformer.read_entry(
                self.budget.chat.fields, self.budget.counters["fields"], self.schema, entry, self.texts,
                ceiling=self.budget.stages["entry"]["input_tokens"], overlap=self.effective["overlap"],
                number=number, unit=unit, breaks=breaks if is_v13 else frozenset(),
                window_identity=is_v13, outputs=out.native)
            out.calls = [replace(call, record=number) for call in calls]
            out.windows = len(out.native)
            return out
        if not self.nodes:
            return out
        units = [Unit(each["segment"], each["start"], each["end"]) for each in entry["ranges"]]
        heading = tuple(Unit(each["segment"], each["start"], each["end"]) for each in entry["context"]) \
            if self.effective["headings"] else ()
        parent_id = entry.get("parent")
        parent = parent_id is not None
        if parent:  # a child record's context is its enclosing record's text, whatever the heading setting
            heading = tuple(Unit(each["segment"], each["start"], each["end"]) for each in entry["context"])
        elif is_v13 and heading:
            heading = tuple(discovery.canonical_context_units(heading, self.order))
        # Gate new enclosing-context and non-parent context fragment isolation behind v13 so historical pins keep
        # byte-identical prompts and capture identities on replay.
        context_breaks = (
            self.entry_breaks.get(parent_id, frozenset())
            if is_v13 and parent and self.entry_breaks
            else (self.context_breaks.get(entry["id"], frozenset())
                  if is_v13 and "id" in entry and self.context_breaks
                  else frozenset())
        )
        heading_context = parent
        system = (CHILD if parent else ENTRY).format(
            description=self.schema.record_description, notes=_notes(self.nodes))
        system += SINGLE_PASS + COMPLETE_TEXT_V9
        view = _view(units, self.texts, breaks=breaks)
        if (
            entry_version >= 12
            and _has_object_array(self.nodes)
            and _Checker(
                view, (0, len(view.text)), 0, self.nodes, self.tables,
                entry_version=entry_version, passages=self.passages,
                withheld=self.withheld, inferred_furniture=self.inferred_furniture,
                texts=self.texts,
            ).has_crosspage_table_continuation()
        ):
            system += CROSS_PAGE_TABLE_ROW_V12
        reply_schema = candidates_schema(self.nodes)
        if self.select_fields:
            catalog_selections.apply_schema(reply_schema, self.select_fields)
            system += "\n" + catalog_selections.READ
        replies = self._read("entry", number, units, system, reply_schema, "RECORD", heading, out,
                             parent=parent, breaks=breaks, context_breaks=context_breaks,
                             strict_context=is_v13,
                             label=self.source_label if self.select_fields else None)
        fragments = _fragment_ranges(units, breaks)
        found: list[_Found] = []
        for index, (window, answer) in enumerate(replies):
            if answer is not None:
                first, last = (*window.before, *window.primary)[0], (*window.primary, *window.after)[-1]
                shown = (_position(units, first.segment, first.start), _position(units, last.segment, last.end))
                cb = (
                    _remap_breaks(heading, context_breaks, window.heading, self.texts, self.order, strict_omissions=True)
                    if is_v13 and parent
                    else frozenset()
                )
                found += _Checker(view, shown, index, self.nodes, self.tables, enclosing=True,
                                  context=_view(list(window.heading), self.texts, breaks=cb)
                                  if heading_context and window.heading else None,
                                  heading_context=heading_context, fragments=fragments,
                                  table_row_grounding=entry_version >= 10,
                                  select=partial(catalog_selections.select, tools=self.source_tools, window=window)
                                  if self.select_fields else None, select_fields=self.select_fields,
                                  entry_version=entry_version, passages=self.passages, withheld=self.withheld,
                                  inferred_furniture=self.inferred_furniture, texts=self.texts).reply(answer)
        for each in found:
            if each.reason == "invalid_source_selection":
                out.undecided += 1
                out.issues.append(Issue(each.reason, "Verbatim selection outside its permitted source or ambiguous",
                                        number, ("records", number, *each.path)))
        out.issues += [Issue("quote_repaired", REPAIRED, number, ("records", number, *path))
                       for path in sorted({_field_path(each.path) for each in found if each.repaired})]
        out.found, out.items = _merged(found, view, _edges(replies), out.issues, number)
        replies = self._record_evidence(units, heading, parent, replies, out, view,
                                        context_breaks=context_breaks, strict_context=is_v13)
        # A pending verification keeps this frame via NeedsCall until the other entries have been planned.
        # Release the block and its lookup indexes before that suspension.
        del view
        self._verify(number, replies, out, owned=units, parent=parent, settled=verify,
                     breaks=breaks, admitted=heading, context_breaks=context_breaks, strict_breaks=is_v13)
        in_source = lambda unit: (self.order[unit.segment], unit.start, unit.end)
        settle_units = sorted({*(unit for window, _ in replies for unit in window.heading), *units}, key=in_source)
        settle_breaks = (
            discovery.gap_breaks_in(settle_units, self.break_index, self.texts)
            if is_v13 and self.break_index is not None
            else frozenset()
        )
        out.contest = self._settle(number, out, _view(settle_units, self.texts, breaks=settle_breaks))
        # Keep an extracted value whose quote remains missing or unlocated, without Evidence.
        for each in out.found:
            if each.kind == "rejected" and each.reason in UNCITED:
                each.kind = "proposed"
        kept = _kept_in_items(out.found)
        _renumbered(out.found, kept)
        from kei_exp.kie.extract.retained import _reviewable_scalars
        out.record = _reviewable_scalars(conform(_placed(out.found, kept), self.nodes), self.nodes,
                                         [{"path": ["records", number, *each.path], "value": each.value}
                                          for each in out.found if each.kind == "proposed" and each.item is None],
                                         number)
        return out

    def _record_evidence(self, units: list[Unit], admitted: tuple[Unit, ...], parent: bool, replies: list, out: _Work,
                         view: BlockText, *, context_breaks: frozenset[int] = frozenset(),
                         strict_context: bool = False) -> list:
        """Keep candidates fixed; include intervening source so a misassigned heading cannot hide supersession.
        `admitted` is the context `entry` admits: its headings, or a child's enclosing record."""
        first = units[0]
        order = self.order
        heading = admitted
        prior = [unit for unit in admitted if (order[unit.segment], unit.start) < (order[first.segment], first.start)]
        if prior and not parent:
            earliest = min(prior, key=lambda unit: (order[unit.segment], unit.start))
            if strict_context:
                span_units: list[Unit] = []
                for segment in self.texts:
                    if order[earliest.segment] <= order[segment] <= order[first.segment] and (segment != first.segment or first.start):
                        lo = earliest.start if segment == earliest.segment else 0
                        hi = first.start if segment == first.segment else len(self.texts[segment])
                        masked = self.masked_by_segment.get(segment, ())
                        span_units.extend(
                            discovery.split_unmasked(segment, self.texts[segment], lo, hi, masked)
                            if masked
                            else discovery.trimmed(segment, self.texts[segment], lo, hi)
                        )
                heading = tuple(discovery.canonical_context_units(
                    (*span_units, *(unit for unit in admitted if unit not in prior)), self.order
                ))
            else:
                # Intervening records expose supersession; only admitted context may ground an inherited quote.
                heading = tuple(Unit(segment, earliest.start if segment == earliest.segment else 0,
                                     first.start if segment == first.segment else len(self.texts[segment]))
                                for segment in self.texts if order[earliest.segment] <= order[segment] <= order[first.segment]
                                and (segment != first.segment or first.start)) + tuple(unit for unit in admitted if unit not in prior)
        if admitted and strict_context:
            if parent:
                admitted_units = list(admitted)
                ctx_breaks = _remap_breaks(admitted, context_breaks, admitted_units, self.texts, self.order,
                                           strict_omissions=True)
            else:
                admitted_units = discovery.canonical_context_units(admitted, self.order)
                ctx_breaks = (
                    discovery.gap_breaks_in(admitted_units, self.break_index, self.texts)
                    if self.break_index is not None
                    else context_breaks
                )
            context = _view(admitted_units, self.texts, breaks=ctx_breaks)
        else:
            context = _view(list(admitted), self.texts) if admitted else None
        entry_version = self.effective.get("entry_version", ENTRY_VERSION_WITHOUT_PIN)
        for index, found in enumerate(out.found):
            if found.reason in UNCITED and found.path in self.scalars and context is not None:
                recovered = _Checker(view, (0, len(view.text)), found.window, self.nodes, self.tables,
                                     repair=False, context=context, heading_context=True,
                                     entry_version=entry_version, passages=self.passages,
                                     withheld=self.withheld, inferred_furniture=self.inferred_furniture,
                                     texts=self.texts)._scalar(
                                         found.path, self.scalars[found.path],
                                         {"value": found.value, "quote": found.quote}, found.item, found.anchor)
                if recovered.kind == "candidate":
                    recovered.token_sources = found.token_sources
                    out.found[index] = recovered
        return [(replace(window, heading=heading), answer) for window, answer in replies]

    def _shared(self, number: int, path: tuple, out: _Work) -> Any:
        """This record's independent reading of `path`, the field's value alone or null, from the one call the records
        under its heading share, or `_ALONE`. The request shows the source from that heading to the last of up to
        `SHARED` records once, each record under its label and everything else as context, so a heading between them
        that supersedes it is still seen, and it holds no candidate value. It is composed from discovery alone:
        whichever record asks first asks for all, a durable round captures it once, and no record waits on another's
        entry call. A request over the budget or without a valid reply is asked again in halves; a record left alone
        reads alone."""
        if number not in self.groups:
            return _ALONE
        earliest, members = self.groups[number]
        first = members.index(number) // SHARED * SHARED
        chunk = members[first:first + SHARED]
        system = VERIFY_RECORDS.format(description=self.schema.record_description, notes=_notes(self.nodes))
        node = self.scalars[path]
        names = list(self.texts)
        order = self.order

        is_v13 = self.effective.get("entry_version", ENTRY_VERSION_WITHOUT_PIN) >= 13

        def between(start: tuple[int, int], end: tuple[int, int]) -> list[Unit]:
            out_units: list[Unit] = []
            for index in range(start[0], end[0] + 1):
                seg = names[index]
                lo = start[1] if index == start[0] else 0
                hi = end[1] if index == end[0] else len(self.texts[seg])
                masked = self.masked_by_segment.get(seg, ()) if is_v13 else ()
                if masked:
                    out_units.extend(discovery.split_unmasked(seg, self.texts[seg], lo, hi, masked))
                else:
                    out_units.extend(discovery.trimmed(seg, self.texts[seg], lo, hi))
            return out_units
        while len(chunk) > 1:
            key = (chunk, path)
            with self._asking.setdefault(key, threading.Lock()):  # setdefault is atomic: one lock per reading
                if key not in self._readings:
                    labels = [f"R{n}" for n in range(1, len(chunk) + 1)]
                    owned = sorted(((Unit(each["segment"], each["start"], each["end"]), label)
                                    for label, member in zip(labels, chunk, strict=True)
                                    for each in self.entries[member]["ranges"]),
                                   key=lambda each: (order[each[0].segment], each[0].start))
                    blocks: list[tuple[str | None, list[Unit]]] = []
                    at = (order[earliest.segment], earliest.start)
                    for unit, label in owned:
                        for owner, units in ((None, between(at, (order[unit.segment], unit.start))), (label, [unit])):
                            if units and blocks and blocks[-1][0] == owner:
                                blocks[-1][1].extend(units)
                            elif units:
                                blocks.append((owner, units))
                        at = max(at, (order[unit.segment], unit.end))
                    label_entry = {label: self.entries[member] for label, member in zip(labels, chunk, strict=True)}

                    def shared_breaks(owner: str | None, block_units: list[Unit]) -> frozenset[int]:
                        if not is_v13 or len(block_units) < 2:
                            return frozenset()
                        if owner is not None:
                            member_entry = label_entry[owner]
                            member_units = [Unit(r["segment"], r["start"], r["end"]) for r in member_entry["ranges"]]
                            member_breaks = self.entry_breaks.get(member_entry["id"], frozenset())
                            return _remap_breaks(member_units, member_breaks, block_units, self.texts, self.order,
                                                 strict_omissions=True)
                        if self.break_index is not None:
                            return discovery.gap_breaks_in(block_units, self.break_index, self.texts)
                        return frozenset()

                    user = "\n\n".join(
                        f"### CONTEXT (not part of the records)\n{_source_text(units, self.texts, self.tables, shared_breaks(None, units))}"
                        if owner is None else
                        f"### RECORD {owner}\n{_source_text(units, self.texts, self.tables, shared_breaks(owner, units))}\n### END RECORD {owner}"
                        for owner, units in blocks) + \
                        f"\n\n### FIELD\n{'.'.join(str(step) for step in _field_path(path))}" \
                        "\n\nReturn the JSON object now."
                    schema = {"type": "object", "properties": dict.fromkeys(labels, _value(node)),
                              "required": labels, "additionalProperties": False}
                    calls: list = []
                    issues: list = []
                    try:
                        answer = self.budget.ask(
                            "verification", chunk[0], system, user, schema, calls, issues,
                            out.unit and f"heading:{earliest.segment}:{earliest.start}", out.page) \
                            if self.budget.fits("verification", system, user, schema) else None
                        if answer is not None and any(isinstance(answer[label], (dict, list)) for label in labels):
                            answer = None  # a reading is the field's value alone, or null
                        self._readings[key] = (answer, calls, issues)
                    except BaseException as waiting:  # noqa: BLE001 - asking again this round would be another call
                        self._readings[key] = waiting
                kept = self._readings[key]
            if isinstance(kept, BaseException):
                raise kept
            answer, calls, issues = kept
            if calls or issues:
                out.shared[key] = (calls, issues)
            if answer is not None:
                return answer[f"R{chunk.index(number) + 1}"]
            half = len(chunk) // 2
            chunk = chunk[:half] if chunk.index(number) < half else chunk[half:]
        return _ALONE

    def _verify(self, number: int, replies: list[tuple[Window, dict | None]], out: _Work, *,
                owned: list[Unit], parent: bool = False, settled: bool = True,
                breaks: frozenset[int] = frozenset(), admitted: tuple[Unit, ...] = (),
                context_breaks: frozenset[int] = frozenset(), strict_breaks: bool = False) -> None:
        """Code accepts a value it located in the record (linked `lexical`). A field with a scalar located outside it
        (inherited from a heading) is read again, independently and never shown its candidate, in counted requests per
        window that are halved on failure; the reading answers with the value alone, and a candidate it equals is
        accepted where code located the entry's quote. `settled` says discovery is complete, so the records sharing a
        heading, which share that reading, are known (`_shared`)."""
        # A lexical match outside the record is never accepted without that reading.
        outside = lambda found: any(not any(own.segment == span.segment_id and own.start <= span.start
                                            and span.end <= own.end for own in owned) for span in found.spans)
        for found in out.found:
            if found.kind != "candidate":
                continue
            policy = evidence_policy(self.nodes, _field_path(found.path))
            if policy != "quoted":
                found.kind, found.reason = "proposed", f"evidence_policy_{policy}"
            elif found.selected_in_record or not outside(found):  # code located this candidate in the record: linked `lexical`
                found.kind, found.reason = "accepted", None
        system = VERIFY_RECORD.format(description=self.schema.record_description, notes=_notes(self.nodes))
        # The candidates left are quoted values code located outside the record, each read again. Only a scalar is: a
        # list item would need its identity rediscovered, and code locates its values in the record's own text alone
        # (`_Checker` admits context for scalars only).
        for index, (window, _) in enumerate(replies):
            batch = [found for found in out.found if found.window == index and found.kind == "candidate"]
            # A value located outside the record is read with the records sharing its heading. Which those are is
            # known once discovery is complete: until then it waits as a proposal, and the entry is read again.
            shared, waiting = {}, None
            if number in self.groups:
                for found in batch:
                    if not settled:
                        found.kind, found.reason = "proposed", "verification_pending"
                        continue
                    try:
                        reading = self._shared(number, found.path, out)
                    except NeedsCall as captured:  # the other fields' readings are captured in this round too
                        waiting = captured
                        continue
                    if reading is not _ALONE:
                        shared[id(found)] = reading
            if waiting is not None:
                raise waiting
            alone = [found for found in batch if id(found) not in shared and found.reason != "verification_pending"]
            pending = [[found] for found in batch if id(found) in shared] + ([alone] if alone else [])
            while pending:
                group = pending.pop(0)
                labels = [f"C{n}" for n in range(1, len(group) + 1)]
                fits = True
                if id(group[0]) in shared:
                    answer = {labels[0]: shared[id(group[0])]}
                elif self._stopped():
                    out.issues.append(Issue("deadline_partial", "Cooperative deadline reached before verification.", number))
                    out.failed += 1
                    for f_item in group:
                        f_item.kind, f_item.reason = "proposed", "verification_pending"
                    for rem_group in pending:
                        for f_item in rem_group:
                            f_item.kind, f_item.reason = "proposed", "verification_pending"
                    break
                else:
                    user = _user(
                        window, self.texts, "RECORD", self.tables,
                        heading_context=True,
                        parent=parent,
                        breaks=(_remap_breaks(owned, breaks, window.primary, self.texts, self.order, strict_omissions=True)
                                if strict_breaks else frozenset()),
                        context_breaks=(_remap_breaks(admitted, context_breaks, window.heading, self.texts, self.order,
                                                      strict_omissions=True)
                                        if strict_breaks and parent else frozenset()),
                    ) + "\n\n### CANDIDATES\n" + "\n".join(
                        f"{label}: {'.'.join(str(step) for step in _field_path(found.path))}"
                        for label, found in zip(labels, group, strict=True)) + "\n\nReturn the JSON object now."
                    schema = {"type": "object", "properties": {
                        label: _value(self.scalars[found.path]) for label, found in zip(labels, group, strict=True)},
                              "required": labels, "additionalProperties": False}
                    fits = self.budget.fits("verification", system, user, schema)
                    answer = self.budget.ask("verification", number, system, user, schema, out.calls, out.issues,
                                             out.unit, out.page) if fits else None
                if answer is not None and all(not isinstance(answer[label], (dict, list)) for label in labels):
                    for label, found in zip(labels, group, strict=True):
                        # The reading is the value alone. Its own candidate, when equal, keeps the spans, alternatives
                        # and support code located for the entry's quote; a null or another value rejects it.
                        if typed_value(answer[label], self.scalars[found.path]) == found.value:
                            found.kind, found.reason, found.verified = "accepted", None, True
                        else:
                            found.kind, found.reason = "rejected", "verification_rejected"
                elif len(group) > 1:
                    pending[0:0] = [group[:len(group) // 2], group[len(group) // 2:]]
                elif not fits:  # one value whose check never fits this budget: final, left for review
                    group[0].kind, group[0].reason = "proposed", "verification_over_budget"
                    out.issues.append(Issue("verification_over_budget", "the value's own check does not fit the "
                                            "verification budget", number, ("records", number, *group[0].path)))
                else:
                    group[0].kind, group[0].reason = "proposed", "verification_unresolved"
                    out.undecided += 1

    def _settle(self, number: int, out: _Work, view: BlockText) -> list[dict]:
        """One accepted value per scalar field: equal values join as alternative places; values that disagree go to
        one counted arbitration over all of them, or all stay unresolved proposals."""
        groups: dict[tuple, list[_Found]] = {}
        for found in out.found:
            if found.kind == "accepted" and found.item is None:
                groups.setdefault(found.path, []).append(found)
        contest = []
        for path, group in groups.items():
            values: dict[str, list[_Found]] = {}
            for found in group:
                values.setdefault(json.dumps(found.value, sort_keys=True), []).append(found)
            for same in values.values():
                first, *rest = same
                first.alternatives += [spans for each in rest for spans in (each.spans, *each.alternatives)
                                       if spans != first.spans and spans not in first.alternatives]
                for each in rest:
                    first.token_sources.extend(each.token_sources)
                    out.found.remove(each)
            if len(values) == 1:
                continue
            candidates = [same[0] for same in values.values()]
            if self._stopped():
                out.issues.append(Issue("deadline_partial", "Cooperative deadline reached before arbitration.", number))
                out.failed += 1
                for found in candidates:
                    found.kind, found.reason = "proposed", "competing_value"
                contest.append({"path": ["records", number, *path], "outcome": "unresolved", "chosen": None,
                                "candidates": [{"value": found.value, "spans": spans_json(found.spans),
                                                "window": found.window} for found in candidates]})
                continue
            labels = [f"C{n}" for n in range(1, len(candidates) + 1)]
            user = f"### Field\n{'.'.join(path)}\n\n### Candidates\n" + "\n".join(
                f"{label}: {json.dumps(found.value, ensure_ascii=False)} — …{_snippet(view, found.spans)}…"
                for label, found in zip(labels, candidates, strict=True)) + "\n\nReturn the JSON object now."
            schema = {"type": "object", "properties": {"choice": {"type": "string", "enum": [*labels, "NONE"]}},
                      "required": ["choice"], "additionalProperties": False}
            system = ARBITRATION
            answer = self.budget.ask("arbitration", number, system, user, schema, out.calls, out.issues,
                                     out.unit, out.page) \
                if self.budget.fits("arbitration", system, user, schema) else None
            choice = answer.get("choice") if answer else None
            chosen = labels.index(choice) if choice in labels else None
            for position, found in enumerate(candidates):
                if position != chosen:
                    found.kind, found.reason = "proposed", "competing_value"
            if chosen is None:
                out.issues.append(Issue("competitors_unresolved", f"{len(candidates)} located values disagree",
                                        number, ("records", number, *path)))
            contest.append({"path": ["records", number, *path], "outcome": "unresolved" if chosen is None
                            else "arbitrated", "chosen": chosen,
                            "candidates": [{"value": found.value, "spans": spans_json(found.spans),
                                            "window": found.window} for found in candidates]})
        return contest

    def document(self, evidence: Evidence) -> _Work:
        """Document-level fields from their own windows over every admitted nonblank range. The
        windows' answers are assembled by `contexts.assemble_document`: every list occurrence kept, an equal item two
        windows both returned joined once when the source both were shown prints it (`overlap_items_joined`), equal
        items from other windows named (`possible_repeated_items`), a disagreeing scalar null with its conflict."""
        from kei_exp.kie.extract.retained import document_inputs
        document_schema,carried=document_inputs(self.budget.chat,self.schema)
        nodes = document_schema.document_nodes
        out = _Work()
        if not nodes:
            out.values=carried
            return out
        system = DOCUMENT.format(notes=_notes(nodes))
        units = discovery.units_of(evidence.passages)
        select_fields = catalog_selections.fields(nodes) if self.source_tools else set()
        reply_schema = candidates_schema(nodes)
        if select_fields:
            catalog_selections.apply_schema(reply_schema, select_fields)
            system += "\n" + catalog_selections.READ
        replies = self._read("document", None, units, system, reply_schema, "SOURCE", (), out,
                             label=self.source_label if select_fields else None)
        per_window, shown_units = [], []

        def retained(leaf: _Found) -> bool:
            return leaf.kind in ("candidate", "proposed")

        for index, (window, answer) in enumerate(replies):
            if answer is None:
                continue
            shown = [*window.before, *window.primary, *window.after]
            found = _Checker(_view(shown, self.texts), (0, 0), index, nodes, self.tables, repair=False,
                             select=partial(catalog_selections.select, tools=self.source_tools, window=window)
                             if select_fields else None, select_fields=select_fields).reply(answer)
            invalid = [each for each in found if each.reason == "invalid_source_selection"]
            if invalid:
                out.failed += 1
                out.issues.extend(Issue(each.reason, "Unusable verbatim document selection", path=each.path)
                                  for each in invalid)
            per_window.append(conform(_placed(found, retained), nodes))
            _renumbered(found, retained)
            out.found += found
            shown_units.append(shown)

        def shared(first: int, second: int, item) -> bool:
            common = "\n".join(self.texts[a.segment][max(a.start, b.start):min(a.end, b.end)]
                               for a in shown_units[first] for b in shown_units[second]
                               if a.segment == b.segment and a.start < b.end and b.start < a.end)
            return printed_once_in(item, common)
        out.values, out.conflicts, repeats, joined = (assemble_document(per_window, shared) if len(per_window) > 1
            else (per_window[0], [], [], []) if per_window else ({}, [], [], []))
        out.issues += [Issue(code, json.dumps(each, ensure_ascii=False), None, tuple(each["path"]))
                       for code, group in (("possible_repeated_items", repeats), ("overlap_items_joined", joined))
                       for each in group]
        out.values = {**carried,**conform(out.values, nodes)}
        link_scalars = (self.effective.get("document_links") == "lexical" and not out.failed
                        and not discovery.units_of(evidence.withheld))
        for found in out.found:
            if found.kind != "candidate":
                continue
            # Only a settled scalar can inherit its exact location. Item indices still belong to their windows.
            if (link_scalars and len(found.path) == 1 and found.support == "literal" and found.spans
                    and evidence_policy(nodes, found.path) == "quoted" and _holds(out.values, found)):
                found.kind = "accepted"
            else:
                found.kind, found.reason = "proposed", "document_unverified"
        return out


def _accepted(leaf: _Found) -> bool:
    return leaf.kind == "accepted"


def _kept_in_items(found: list[_Found]) -> Callable[[_Found], bool]:
    """What a single pass's record keeps: an accepted value, and a proposal inside a list item code located by another
    of its values, so the item stays whole, with Evidence where it has it. An item none of whose values code located
    has no occurrence to tell it from an equal item another window read, nor a place in the list: it stays a proposal
    (a partial item, at a null position, stays out too). A scalar field's proposals are settled as
    `retained._reviewable_scalars` settles them."""
    located = {leaf.item for leaf in found if leaf.kind == "accepted" and leaf.item is not None}
    return lambda leaf: leaf.kind == "accepted" or (leaf.kind == "proposed" and leaf.item in located
                                                     and None not in leaf.path)


def _renumbered(found: list[_Found], kept: Callable[[_Found], bool] = _accepted) -> None:
    """List positions made dense over the items that kept a value, at every list level, as `conform` compacts the
    record's lists: evidence then names the item it supports. An item left without one takes a null position."""
    retained: dict[tuple, set[int]] = {}
    for leaf in found:
        if kept(leaf):
            for depth, step in enumerate(leaf.path):
                if isinstance(step, int):
                    retained.setdefault(leaf.path[:depth], set()).add(step)
    positions = {prefix: {raw: dense for dense, raw in enumerate(sorted(indices))}
                 for prefix, indices in retained.items()}

    def remap(path: tuple) -> tuple:
        steps: list = []
        for depth, step in enumerate(path):
            if isinstance(step, int):
                step = positions.get(path[:depth], {}).get(step)
                if step is None:
                    return (*steps, None, *path[depth + 1:])
            steps.append(step)
        return tuple(steps)
    paths = [remap(leaf.path) for leaf in found]
    for leaf, path in zip(found, paths, strict=True):
        leaf.path = path


def _placed(found: list[_Found], kept: Callable[[_Found], bool] = _accepted) -> dict:
    record: dict = {}
    for each in found:
        if kept(each) and None not in each.path:
            place(record, each.path, each.value)
    return record


def _snippet(view: BlockText, spans: list[Span]) -> str:
    start, end = raw_range(view, spans)
    lo = max(0, start - 80)
    hi = min(len(view.text), end + 80)
    if GAP in view.text[lo:hi]:
        left_gap = view.text.rfind(GAP, lo, start)
        if left_gap != -1:
            lo = left_gap + 1
        right_gap = view.text.find(GAP, end, hi)
        if right_gap != -1:
            hi = right_gap
    return view.text[lo:hi].replace(GAP, " [...] ").replace("\n", " ")


# --- list items ----------------------------------------------------------------------------------------------------

def _edges(replies: list[tuple[Window, dict | None]]) -> dict[int, list[Unit]]:
    """Per window of an entry read in several, the units where an item it saw may continue in another window. On a
    side with overlap, that is the context shown there: an item whose evidence reaches into it crosses the cut. On a
    side without (overlap 0, or context left out to fit), the window cannot see past its own edge unit, so an item
    there may continue unseen."""
    last = len(replies) - 1
    return {index: [*(window.before or window.primary[:1]) * (index > 0),
                    *(window.after or window.primary[-1:]) * (index < last)]
            for index, (window, _) in enumerate(replies)} if last else {}


def _spans_of(leaves: list[_Found]) -> list[Span]:
    anchor = [Span(segment_id=s, start=a, end=b) for s, a, b in leaves[0].anchor or ()]
    return anchor + [span for leaf in leaves for span in leaf.spans]


def _merged(found: list[_Found], view: BlockText, edges: dict[int, list[Unit]], issues: list[Issue],
            number: int) -> tuple[list[_Found], list[dict]]:
    """The candidates with equal observations joined, and each list's observed, resolved and partial item counts.

    A list item is one item across windows only when its windows are distinct and every one saw the same occurrence,
    values and support; one window's matching items are kept apart and flagged. An unmatched item that touches a window
    cut may be incomplete: its values become partial proposals under a null position, never joined to another item."""
    kept: list[_Found] = []
    items: dict[tuple, list[_Found]] = {}
    for each in found:
        if each.item is not None:
            items.setdefault(each.item, []).append(each)
        elif not any(each.path == other.path and each.value == other.value and each.spans == other.spans
                     and each.kind == other.kind for other in kept):
            kept.append(each)
    groups: dict[tuple, list[tuple]] = {}
    counts: dict[tuple, dict] = {}
    for key, leaves in items.items():
        path = key[0]
        scalar = len(leaves) == 1 and len(leaves[0].path) == len(path) + 1
        identity = _key(leaves[0].spans) if scalar else leaves[0].anchor
        values = tuple(sorted((_field_path(leaf.path[len(path) + 1:]), json.dumps(leaf.value, sort_keys=True),
                               _key(leaf.spans)) for leaf in leaves if leaf.kind == "candidate"))
        groups.setdefault((path, identity if values else None, values), []).append(key)
        counts.setdefault(path, {"observed": 0, "resolved": 0, "partial": 0})["observed"] += 1
    placed: dict[tuple, list[tuple]] = {}
    for (path, identity, values), keys in groups.items():
        windows = [key[1] for key in keys]
        if identity is not None and len(keys) > 1 and len(set(windows)) == len(windows):
            placed.setdefault(path, []).append(keys[0])  # one whole item that several windows saw alike
            counts[path]["resolved"] += 1
            continue
        if values and len(keys) > 1:  # without one located occurrence per window, equal items may be one or several
            issues.append(Issue("item_identity_ambiguous", f"{len(keys)} list items share values and support but no "
                                "one-to-one occurrence; each is kept", number, ("records", number, *path)))
        for key in keys:
            leaves = items[key]
            scalar = len(leaves) == 1 and len(leaves[0].path) == len(path) + 1
            if not scalar and any(span.segment_id == unit.segment and span.start < unit.end and unit.start < span.end
                                  for span in _spans_of(leaves) for unit in edges.get(key[1], [])):
                counts[path]["partial"] += 1
                for leaf in leaves:
                    leaf.path = (*path, None, *leaf.path[len(path) + 1:])
                    if leaf.kind == "candidate":
                        leaf.kind, leaf.reason = "proposed", "partial_item"
                    kept.append(leaf)
                continue
            placed.setdefault(path, []).append(key)
            counts[path]["resolved"] += 1
    for path, keys in placed.items():
        def first(key: tuple) -> tuple:
            spans = _spans_of(items[key])
            start = min((raw_range(view, [span])[0] for span in spans), default=len(view.text))
            return start, key[1], key[2]
        for position, key in enumerate(sorted(keys, key=first)):
            for leaf in items[key]:
                leaf.path = (*path, position, *leaf.path[len(path) + 1:])
                kept.append(leaf)
    return kept, [{"path": ["records", number, *path], **count} for path, count in counts.items()]


# --- the artifact --------------------------------------------------------------------------------------------------

def _link(found: _Found, number: int | None, passages: dict, ranges: Sequence[dict] = ()) -> dict:
    """An accepted value's Evidence, `linked_by` who accepted it: `verification`, the independent reading of an
    inherited value; `lexical`, code alone, which located the model's quote and the value in it. `_links` builds a
    kept proposal's quote with it too, as `lexical` and supporting: code located that quote only. Its context is its
    record's identity, from source ownership, not another extracted field: a list item's own located occurrence, else
    `ranges`, its entry's own."""
    path = ("records", number, *found.path) if number is not None else ("document_values", *found.path)
    shared = evidence_link(path, found.spans, found.alternatives, passages)
    if found.selected:
        shared["raw"] = found.value
    item = [{"segment": s, "start": a, "end": b} for s, a, b in found.anchor] if found.anchor else None
    return {**shared, "verbatim": found.support == "literal", "support": found.support,
            "linked_by": "verification" if found.verified else "lexical",
            "item": item, **({"context": [dict(each) for each in item or ranges]} if ranges else {})}


def _document_links(work: _Work, evidence: Evidence) -> list[dict]:
    """Keep a single anchor per document field, with distinct printings across windows in reading order."""
    linked: dict[tuple, _Found] = {}
    for leaf in work.found:
        if leaf.kind != "accepted":
            continue
        if leaf.path not in linked:
            linked[leaf.path] = replace(leaf, alternatives=[])
        first = linked[leaf.path]
        for spans in (leaf.spans, *leaf.alternatives):
            if spans != first.spans and spans not in first.alternatives:
                first.alternatives.append(spans)
    passages = {p.id: p for p in evidence.passages}
    return [_link(leaf, None, passages) for leaf in linked.values()]


def _links(work: _Work, number: int, passages: dict, ranges: Sequence[dict]) -> list[dict]:
    """A record's Evidence: each accepted value's link, and the located quote of each proposal the record keeps whose
    value that quote does not print (`value_not_in_quote`), as a supporting passage, so never verbatim. Such a link
    accepts nothing, and the value is not compared with the quote: it shows where the model read the value, for the
    researcher to check. A proposal the record does not keep (a contested scalar, an item no value of which was
    located) links nothing, nor does one of a field whose policy takes no Evidence. An item two windows read alike
    keeps its first window's readings (`_merged`): a quote only a later window cited is not linked."""
    kept, settled, links = _kept_in_items(work.found), {each.path for each in work.found if each.kind == "accepted"}, []
    for each in work.found:
        if each.kind == "accepted":
            links.append(_link(each, number, passages, ranges))
        elif each.kind == "proposed" and each.reason == "value_not_in_quote" and each.spans \
                and each.path not in settled \
                and (kept(each) if each.item is not None else _holds(work.record, each)):
            settled.add(each.path)  # equal proposals of several windows are one published value: one quote links it
            links.append({**_link(each, number, passages, ranges),
                          "support": "supporting", "kind": "proposal", "reason": "value_not_in_quote"})
    return links


def _holds(record: dict, found: _Found) -> bool:
    """Whether the record's value at a scalar proposal's path is that proposal's, by the equality
    `_reviewable_scalars` fills it with (`2` and `2.0` are one number)."""
    value = record
    for step in found.path:
        value = value.get(step) if isinstance(value, dict) else None
    return value is not None and value == found.value


def _review(found: _Found, number: int | None, texts: dict[str, str]) -> dict:
    return {"path": ["records", number, *found.path] if number is not None else list(found.path),
            "value": found.value, "quote": found.quote, "support": found.support, "spans": spans_json(found.spans),
            "alternatives": [spans_json(spans) for spans in found.alternatives], "window": found.window,
            "reason": found.reason,
            "raw": found.value if found.selected else
            "".join(texts[span.segment_id][span.start:span.end] for span in found.spans) or None,
            "item": {"window": found.item[1], "index": found.item[2]} if found.item and None in found.path else None}


def _total(values) -> int | None:
    known = [value for value in values if value is not None]
    return sum(known) if known else None


def _token_rows(work, record, *, document_fields=False):
    """Winning per-occurrence readings in the published record. An unmatched promotion or several windows with
    unrecorded contributors abstain, just as in the registered benchmark."""
    from kei_exp.kie.extract.token_lineage import contributor_sources, scalar_leaves, signal_row
    kept = _kept_in_items(work.found)
    accepted, proposed = {}, {}
    for leaf in work.found:
        if kept(leaf) and not document_fields:
            accepted.setdefault(leaf.path, []).append(leaf)
        elif (leaf.kind == "proposed" or (document_fields and _accepted(leaf))) and (document_fields or leaf.item is None):
            proposed.setdefault(leaf.path, []).append(leaf)
    for path, value in scalar_leaves(work.values if document_fields else work.record):
        if work.windows > 1 and (not document_fields or any(type(step) is int for step in path)):
            yield signal_row(("records", record, *path), value, [{"reason": "several_windows"}])
            continue
        contributors = accepted.get(path) or proposed.get(path, [])
        sources = [source for leaf in contributors
                   for source in contributor_sources(leaf.value, value, leaf.token_sources)]
        yield signal_row(("records", record, *path), value, sources)


def _has_populated_scalar(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, dict):
        return any(_has_populated_scalar(v) for v in value.values())
    if isinstance(value, list):
        return any(_has_populated_scalar(item) for item in value)
    return True


def _artifact(evidence: Evidence, request, chat: Router, started: str, clock: float, execution: dict,
              found: dict, entries: list[_Work], document: _Work | None, *,
              doc_evidence: Evidence | None = None, entry_metas: Sequence[dict] | None = None,
              deadline_stopped: bool = False, discovery_complete: bool = True,
              extra_issues: Sequence[Issue] = (), entry_index_map: Mapping[int, int] | None = None,
              extra_failed_entries: int = 0, extra_discovery_failed: int = 0,
              extra_calls: Sequence[Call] = ()) -> dict:
    metas = list(entry_metas) if entry_metas is not None else found["entries"]
    schema = request.schema_
    texts = {passage.id: passage.text for passage in evidence.passages}
    doc_texts = {passage.id: passage.text for passage in (doc_evidence or evidence).passages}
    passages = {passage.id: passage for passage in evidence.passages}
    native = isinstance(chat.fields, gliformer.GLiFormerFields)
    native_windows, ungrounded = [], []
    entry_record_span: list[tuple[int, int]] = []
    if native:
        records = []
        for index, entry in enumerate(entries):
            start = len(records)
            for window in entry.native or []:
                rows = window["output"]["record"]
                exported = {key: value for key, value in window.items() if key != "primary_ranges"}
                native_windows.append({**exported, "entry": metas[index]["id"],
                                       "record_start": len(records), "record_count": len(rows)})
                records.extend(rows)
            entry_record_span.append((start, len(records) - start))
        ungrounded = [path for index, record in enumerate(records)
                      for path in gliformer.leaves(record, ("records", index))]
    else:
        records = [merge(entry.record, document.values if document else {}, evidence.source_name, schema)
                   for entry in entries]
    if native:
        artifact_discovery_issues = []
        for issue in found["issues"]:
            if issue.get("code") == "possible_duplicate_record_label" and isinstance(issue.get("record"), int):
                orig_idx = issue["record"]
                entry_idx = entry_index_map.get(orig_idx) if entry_index_map is not None else orig_idx
                if entry_idx is not None and 0 <= entry_idx < len(entry_record_span):
                    record_start, record_count = entry_record_span[entry_idx]
                    mapped = record_start if record_count > 0 else None
                else:
                    mapped = None
                artifact_discovery_issues.append({**issue, "record": mapped})
            else:
                artifact_discovery_issues.append(issue)
    elif entry_index_map is not None:
        artifact_discovery_issues = [
            ({**issue, "record": entry_index_map.get(issue["record"])}
             if issue.get("code") == "possible_duplicate_record_label" and isinstance(issue.get("record"), int)
             else issue)
            for issue in found["issues"]
        ]
    else:
        artifact_discovery_issues = list(found["issues"])
    # A shared reading is every sharing entry's, whichever round or thread asked it: its calls and issues count once.
    shared = {key: each for work in entries for key, each in work.shared.items()}
    calls = [_call_of(call) for call in found["calls"]] + \
        [call for work in (*entries, *([document] if document else [])) for call in work.calls] + \
        [call for each, _ in shared.values() for call in each] + \
        list(extra_calls)
    unresolved = [row for row in found["ledger"] if row["disposition"] == "unresolved"]
    unread = [row for row in found["ledger"] if row["disposition"] == "withheld"]
    processing = {
        "discovery": {"windows": len(found["windows"]), "failed": sum(not window["ok"] for window in found["windows"])
                      + found.get("children", {}).get("failed", 0) + extra_discovery_failed,
                      **({"children_windows": found["children"]["windows"]} if "children" in found else {})},
        "entries": {"entries": len(entries), "windows": sum(each.windows for each in entries),
                    "failed": sum(each.failed for each in entries) + extra_failed_entries},
        "verification": {"undecided": sum(each.undecided for each in entries)},
        "document": {"applicable": document is not None, "windows": document.windows if document else 0,
                     "failed": document.failed if document else 0},
        "source": {"unread": len(unread)}}
    completeness = {
        "accounting": True,  # every nonblank canonical range has one disposition in the ledger
        "boundaries": discovery_complete and not unresolved and all(
            entry["end"] in ("validated", "source_end") for entry in found["entries"]
        ),
        # Withheld text the engine never read was extracted from by no stage, wherever in the source it lies: a run
        # over it is as incomplete as a failed call. Unread is `_unread_after`'s rule, any nonblank withheld line:
        # there is no recipe here whose figure labels could excuse a skipped segment that carries text.
        "processing": not deadline_stopped and not any(processing[stage]["failed"] for stage in ("discovery", "entries", "document"))
        and not processing["verification"]["undecided"] and not unread,
        "evidence": not ungrounded and not any(each.kind == "proposed" for entry in entries for each in entry.found)
        and not any(contest["outcome"] == "unresolved" for entry in entries for contest in entry.contest),
        "recall": "unmeasured"}
    doc_links = _document_links(document, doc_evidence or evidence) if document else []
    linked_names = {link["path"][1] for link in doc_links}
    unverified = [node.name for node in schema.document_nodes if node.name not in linked_names]
    doc_status = "unverified" if not doc_links else "partial" if unverified else "grounded"
    result = {
        "extraction_version": EXTRACTION_VERSION, "run_id": evidence.run_id, "generation": evidence.generation,
        "digest": evidence.digest, "strategy": "catalog", "model": chat.model, "models": chat.models,
        "prompt_version": execution["prompt_version"], "document_version": DOCUMENT_VERSION,
        "schema": schema.model_dump(by_alias=True, exclude_none=True),
        "options": request.options.dumped(), "started": started, "seconds": round(time.monotonic() - clock, 3),
        "execution": execution, "execution_sha256": digest(execution),
        "discovery": found, "discovery_sha256": digest(found),
        "records": records,
        "evidence": [link for number, entry in enumerate(entries)
                     for link in _links(entry, number, passages, metas[number]["ranges"])] + doc_links,
        "proposed": [_review(each, number, texts) for number, entry in enumerate(entries) for each in entry.found
                     if each.kind == "proposed"],
        "rejected": [_review(each, number, texts) for number, entry in enumerate(entries) for each in entry.found
                     if each.kind == "rejected"],
        "competitors": [contest for entry in entries for contest in entry.contest],
        "items": [count for entry in entries for count in entry.items],
        "document": {"status": doc_status, "applicable": document is not None,
                     "candidates": [_review(each, None, doc_texts) for each in (document.found if document else [])],
                     "conflicts": document.conflicts if document else []},
        "context_omitted": [row for work in (*entries, *([document] if document else [])) for row in work.omitted],
        "ungrounded": ungrounded, "unverified": unverified,
        "processing": processing, "completeness": completeness,
        "complete": completeness["boundaries"] and completeness["processing"] and completeness["evidence"],
        "issues": [*artifact_discovery_issues, *(_issue_json(issue) for work in (*entries, *([document] if document else []))
                                                 for issue in work.issues),
                   *(_issue_json(issue) for _, each in shared.values() for issue in each),
                   *(_issue_json(issue) for issue in extra_issues)],
        "calls": [asdict(call) for call in calls],
        "tokens": {"input": _total(call.input_tokens for call in calls),
                   "output": _total(call.output_tokens for call in calls)},
    }
    if doc_links or (not records and (document is not None or schema.filename_nodes)):
        filenames = {node.name: evidence.source_name for node in schema.filename_nodes}
        result["document_values"] = {**(document.values if document is not None else {}), **filenames}
    if not native and any(leaf.token_sources for work in [*entries, *([document] if document else [])]
                          for leaf in work.found):
        result["reviewTokenSignals"] = [row for number, entry in enumerate(entries)
                                         for row in _token_rows(entry, number)]
        if document is not None:
            result["reviewTokenSignals"].extend(_token_rows(document, 0, document_fields=True))
    if native:
        result["native_fields"] = {"backend": "gliformer", "windows": native_windows}
    result["fingerprint"] = hashlib.sha256(canonical_json({
        "generation": evidence.generation, "digest": evidence.digest, "schema": result["schema"],
        "options": result["options"], "models": chat.models, "prompt_version": execution["prompt_version"],
        "document_version": DOCUMENT_VERSION,
        "execution_sha256": result["execution_sha256"], "discovery_sha256": result["discovery_sha256"]})).hexdigest()
    return result


# --- generalized row-block table reading (gated by UnifiedOptions.row_blocks="auto") -------------------------------

_NUM_TOKEN_RE = re.compile(
    r"\(\s*[$€£¥]?\s*(?:\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)\s*\)"
    r"|(?:[+\-\u2212]\s*(?:[$€£¥]\s*)?)?(?:\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)"
)
_MONTH_MAP = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7,
    "august": 8, "aug": 8, "september": 9, "sep": 9, "sept": 9,
    "october": 10, "oct": 10, "november": 11, "nov": 11, "december": 12, "dec": 12,
}
_SPELLED_DATE_RE = re.compile(
    r"\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})\b|\b(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\b"
)


def _row_schema_leaves(nodes: Sequence[Node], prefix: tuple[str, ...] = ()) -> list[tuple[tuple[str, ...], Node]]:
    """Scalar and scalar-array leaves of `nodes` in schema order."""
    out: list[tuple[tuple[str, ...], Node]] = []
    for node in nodes:
        path = (*prefix, node.name)
        if node.type == "object":
            out.extend(_row_schema_leaves(node.children or (), path))
        elif node.type == "array" and node.children:
            out.extend(_row_schema_leaves(node.children, path))
        else:
            out.append((path, node))
    return out


def _norm_header_tokens(text: str) -> list[str]:
    return [t for t in re.sub(r"[^a-z0-9]+", " ", text.casefold()).split() if t]


def _deterministic_column_map(
    leaves: Sequence[tuple[tuple[str, ...], Node]],
    headers: Sequence[str],
) -> tuple[dict[tuple[str, ...], list[int]], bool]:
    """Match column headers to schema leaf paths deterministically. Returns (mapping, exact_1to1)."""
    hdr_norms = [" ".join(_norm_header_tokens(h)) for h in headers]
    hdr_token_sets = [set(_norm_header_tokens(h)) for h in headers]
    mapping: dict[tuple[str, ...], list[int]] = {}
    used_cols: set[int] = set()
    exact_all = bool(leaves)
    for path, node in leaves:
        name_norm = " ".join(_norm_header_tokens(path[-1]))
        desc_norm = " ".join(_norm_header_tokens(node.instruction_description or ""))
        exact_hits = [
            col for col, h in enumerate(hdr_norms)
            if h and (h == name_norm or (desc_norm and h == desc_norm))
        ]
        if len(exact_hits) == 1 and exact_hits[0] not in used_cols:
            mapping[path] = [exact_hits[0]]
            used_cols.add(exact_hits[0])
            continue
        exact_all = False
        name_tokens = set(_norm_header_tokens(path[-1]))
        desc_tokens = set(_norm_header_tokens(node.instruction_description or ""))
        # Strip short schema prefix token like "wh_" or "rc_" when comparing tokens
        stripped_tokens = set(name_tokens)
        if "_" in path[-1]:
            parts = path[-1].split("_", 1)
            if len(parts[0]) <= 6:
                stripped_tokens |= set(_norm_header_tokens(parts[1]))
        best_col, best_score = None, 0.0
        for col, htoks in enumerate(hdr_token_sets):
            if not htoks:
                continue
            overlap = len(htoks & (stripped_tokens | desc_tokens))
            if overlap:
                score = overlap / max(1, len(htoks))
                if col not in used_cols:
                    score += 0.1
                if score > best_score:
                    best_score = score
                    best_col = col
        if best_col is not None:
            mapping[path] = [best_col]
            used_cols.add(best_col)
        else:
            mapping[path] = []
    return mapping, exact_all


def _format_row_line(row: discovery.LogicalTableRow, columns: int) -> str:
    parts: list[str] = []
    for col in range(columns):
        cells = [c.text.strip() for c in row.cells_by_col.get(col, ()) if c.text.strip()]
        if not cells:
            continue
        text = " ".join(" ".join(cells).split())
        rendered = json.dumps(text, ensure_ascii=False) if any(ch in text for ch in ("|", "\n", "=", '"')) else text
        parts.append(f"C{col}={rendered}")
    return f"[R{row.index}] " + (" | ".join(parts) if parts else "(empty)")


def _column_map_keys(leaves: Sequence[tuple[tuple[str, ...], Node]]) -> list[str]:
    """Use flat dotted labels when unambiguous, falling back to collision-free JSON path strings if any segment has '.'."""
    has_dot = any("." in step for path, _ in leaves for step in path)
    dotted = [".".join(path) for path, _ in leaves]
    if not has_dot and len(set(dotted)) == len(dotted):
        return dotted
    return [json.dumps(list(path), ensure_ascii=False) for path, _ in leaves]


def _map_table_columns(
    analysis: discovery.RegularTableAnalysis,
    schema: Schema,
    budget: _Budget,
    calls: list,
    issues: list,
    should_stop: Callable[[], bool] | None,
) -> tuple[discovery.RegularTableAnalysis, dict[tuple[str, ...], list[int]], list[int], int]:
    """Map table columns to schema fields and detect leading header / key columns."""
    leaves = _row_schema_leaves(schema.record_nodes)
    fallback_map, exact_1to1 = _deterministic_column_map(leaves, analysis.headers)
    if exact_1to1 and analysis.has_explicit_headers:
        return analysis, fallback_map, [0], 0
    if should_stop is not None and should_stop():
        return analysis, fallback_map, [0], 1

    col_labels = [f"C{c}" for c in range(analysis.columns)]
    path_strs = _column_map_keys(leaves)
    field_lines = [
        f"- {p_str} ({node.type}): {node.instruction_description or 'no description'}"
        for (path, node), p_str in zip(leaves, path_strs, strict=True)
    ]
    header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(analysis.headers))
    sample_lines = [_format_row_line(row, analysis.columns) for row in analysis.raw_rows[:3]]
    system = (
        "Map the columns of a regular table to the extraction schema fields.\n"
        "For each schema field return the list of source column IDs (e.g. [\"C0\"]), or [] if not present as a column.\n"
        "In \"key_columns\", list the column ID(s) that hold each record's primary identifier/label "
        "(whose blank cell on a subsequent line indicates a wrapped continuation row)."
    )
    if not analysis.has_explicit_headers:
        system += "\nAlso answer \"first_row_is_header\": true if row [R0] is a column-header row, else false."
    user = "\n".join([
        f"Record: {schema.record_description}",
        "Schema fields:",
        *field_lines,
        f"\nTable headers: {header_line}",
        *(["Sample rows:", *sample_lines] if sample_lines else ["(No data rows in table)"]),
        "\nReturn the JSON object now.",
    ])
    col_array = {"type": "array", "items": {"type": "string", "enum": col_labels}}
    props: dict[str, Any] = {
        "columns": {
            "type": "object",
            "properties": {p_str: col_array for p_str in path_strs},
            "required": path_strs,
            "additionalProperties": False,
        },
        "key_columns": col_array,
    }
    required = ["columns", "key_columns"]
    if not analysis.has_explicit_headers:
        props["first_row_is_header"] = {"type": "boolean"}
        required.append("first_row_is_header")
    map_schema = {"type": "object", "properties": props, "required": required, "additionalProperties": False}
    if not budget.fits("entry", system, user, map_schema):
        issues.append(Issue("table_mapping_failed", "Table column mapping request exceeded budget.", None))
        return analysis, fallback_map, [0], 1
    answer = budget.ask("entry", None, system, user, map_schema, calls, issues)
    if not isinstance(answer, dict):
        issues.append(Issue("table_mapping_failed", "Table column mapping call failed or returned invalid JSON.", None))
        return analysis, fallback_map, [0], 1
    raw_cols = answer.get("columns")
    raw_keys = answer.get("key_columns")
    if not isinstance(raw_cols, dict) or not isinstance(raw_keys, list):
        issues.append(Issue("table_mapping_failed", "Table column mapping returned null/invalid columns or key_columns.", None))
        return analysis, fallback_map, [0], 1
    key_cols = [int(lbl[1:]) for lbl in raw_keys if isinstance(lbl, str) and lbl in col_labels]
    if not key_cols or len(key_cols) != len(raw_keys):
        issues.append(Issue("table_mapping_failed", "Table column mapping returned invalid/empty key_columns.", None))
        return analysis, fallback_map, [0], 1
    col_map: dict[tuple[str, ...], list[int]] = {}
    for (path, _), p_str in zip(leaves, path_strs, strict=True):
        picked = raw_cols.get(p_str)
        if not isinstance(picked, list) or any(not isinstance(lbl, str) or lbl not in col_labels for lbl in picked):
            issues.append(Issue("table_mapping_failed", f"Table column mapping returned invalid column list for {p_str}.", None))
            return analysis, fallback_map, [0], 1
        col_map[path] = [int(lbl[1:]) for lbl in picked]
    if not analysis.has_explicit_headers and answer.get("first_row_is_header") is True:
        analysis = discovery.promote_row0_as_header(analysis)
    return analysis, col_map, key_cols, 0


def _is_valid_calendar_date(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", val):
        return True
    try:
        _cal_date.fromisoformat(val)
        return True
    except ValueError:
        return False


def _validate_row_fields(raw_row: dict, nodes: Sequence[Node], record_idx: int | None = None) -> tuple[dict, list[Issue]]:
    """Conform and strictly validate scalar types, enums, and calendar dates in an extracted row."""
    cleaned, invalid = typed_reading(raw_row, nodes)
    issues = [Issue("invalid_value", json.dumps(detail, ensure_ascii=False), record_idx) for detail in invalid]

    def _prune_dates(obj: Any, schema_nodes: Sequence[Node], path: tuple = ()) -> None:
        if not isinstance(obj, dict):
            return
        for node in schema_nodes:
            val = obj.get(node.name)
            if val is None:
                continue
            subpath = (*path, node.name)
            if node.type == "object":
                _prune_dates(val, node.children or (), subpath)
            elif node.type == "array" and isinstance(val, list):
                if node.item_type == "date":
                    for i, elem in enumerate(val):
                        if elem is not None and not _is_valid_calendar_date(elem):
                            val[i] = None
                            issues.append(Issue("invalid_value", json.dumps({"path": [*subpath, i], "reason": "invalid_calendar_date", "value": elem}), record_idx))
                    obj[node.name] = [e for e in val if e is not None] or None
                elif node.item_type is None:
                    for i, elem in enumerate(val):
                        _prune_dates(elem, node.children or (), (*subpath, i))
            elif node.type == "date" and not _is_valid_calendar_date(val):
                obj[node.name] = None
                issues.append(Issue("invalid_value", json.dumps({"path": list(subpath), "reason": "invalid_calendar_date", "value": val}), record_idx))

    _prune_dates(cleaned, nodes)
    return cleaned, issues


def _node_at_path(nodes: Sequence[Node], field_path: tuple[str, ...]) -> Node | None:
    curr = nodes
    found_node: Node | None = None
    for idx, step in enumerate(field_path):
        found_node = next((n for n in curr if n.name == step), None)
        if found_node is None:
            return None
        if idx < len(field_path) - 1:
            curr = found_node.children or ()
    if found_node is not None and found_node.type == "array" and found_node.item_type is not None:
        kwargs: dict[str, Any] = {"id": found_node.id, "name": found_node.name, "type": found_node.item_type}
        if found_node.evidence_policy is not None:
            kwargs["evidence_policy"] = found_node.evidence_policy
        if found_node.allowed_values is not None:
            kwargs["allowed_values"] = found_node.allowed_values
        return Node(**kwargs)
    return found_node


def _clear_record_path(record: Any, path: tuple) -> None:
    if not path or not isinstance(record, dict):
        return
    if len(path) == 1:
        if path[0] in record:
            record[path[0]] = None
        return
    child = record.get(path[0])
    if isinstance(path[1], int) and isinstance(child, list) and 0 <= path[1] < len(child):
        if len(path) == 2:
            child[path[1]] = None
        else:
            _clear_record_path(child[path[1]], path[2:])
    elif isinstance(child, dict):
        _clear_record_path(child, path[1:])


def _verify_table_continuations(
    analysis: discovery.RegularTableAnalysis,
    key_columns: Sequence[int],
    schema: Schema,
    budget: _Budget,
    calls: list,
    issues: list,
    should_stop: Callable[[], bool] | None,
) -> tuple[list[discovery.LogicalTableRow], set[int]]:
    """Verify ONLY candidate blank-key split/wrapped boundary rows; merge confirmed and flag unverified."""
    raw_rows = analysis.raw_rows
    if len(raw_rows) < 2:
        return list(raw_rows), set()
    candidates: list[int] = []
    key_set = set(key_columns)
    for i in range(1, len(raw_rows)):
        prev_row, curr_row = raw_rows[i - 1], raw_rows[i]
        keys_blank = not any(
            c.text.strip() for col in key_set for c in curr_row.cells_by_col.get(col, ())
        )
        if not keys_blank:
            continue
        non_key_nonempty = any(
            c.text.strip() for col, cells in curr_row.cells_by_col.items()
            if col not in key_set for c in cells
        )
        if not non_key_nonempty:
            continue
        cross_page = curr_row.parts[0].passage.id != prev_row.parts[-1].passage.id
        nonempty_cols = {
            col for col, cells in curr_row.cells_by_col.items() if any(c.text.strip() for c in cells)
        }
        if cross_page or len(nonempty_cols) <= max(1, analysis.columns // 2):
            candidates.append(i)
    if not candidates:
        return list(raw_rows), set()
    if should_stop is not None and should_stop():
        unverified_raw = {i for idx in candidates for i in (idx - 1, idx)}
        return list(raw_rows), unverified_raw

    confirmed: set[int] = set()
    verified_candidates: set[int] = set()
    header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(analysis.headers))
    system = (
        "Decide whether Row 2 in each boundary pair is a 'continuation' (wrapped/split cell text belonging to Row 1 "
        "across a page or line break) or a 'new_row' (a separate record whose key column is blank)."
    )
    for start in range(0, len(candidates), 20):
        if should_stop is not None and should_stop():
            break
        batch = candidates[start:start + 20]
        labels = [f"B{k}" for k in range(len(batch))]
        blocks = []
        for lbl, idx in zip(labels, batch, strict=True):
            blocks.append(
                f"{lbl}:\n"
                f"  Row 1: {_format_row_line(raw_rows[idx - 1], analysis.columns)}\n"
                f"  Row 2: {_format_row_line(raw_rows[idx], analysis.columns)}"
            )
        user = "\n".join([
            f"Record: {schema.record_description}",
            f"Headers: {header_line}",
            *blocks,
            "\nReturn the JSON object now.",
        ])
        verdict_schema = {
            "type": "object",
            "properties": {lbl: {"type": "string", "enum": ["continuation", "new_row"]} for lbl in labels},
            "required": labels,
            "additionalProperties": False,
        }
        if not budget.fits("verification", system, user, verdict_schema):
            continue
        answer = budget.ask("verification", None, system, user, verdict_schema, calls, issues)
        if isinstance(answer, dict):
            for lbl, idx in zip(labels, batch, strict=True):
                verdict = answer.get(lbl)
                if verdict in ("continuation", "new_row"):
                    verified_candidates.add(idx)
                if verdict == "continuation":
                    confirmed.add(idx)
    unverified_raw = {i for idx in candidates if idx not in verified_candidates for i in (idx - 1, idx)}
    merged = discovery.merge_table_continuations(raw_rows, confirmed)
    unverified_logical: set[int] = set()
    for lrow in merged:
        if any(
            raw_i in unverified_raw
            for raw_i, r_row in enumerate(raw_rows)
            if r_row.parts[0] in lrow.parts
        ):
            unverified_logical.add(lrow.index)
    return merged, unverified_logical


_BOOL_TRUE_TOKENS = frozenset({"true", "yes", "y", "1", "[x]", "x", "☑", "✓", "✔"})
_BOOL_FALSE_TOKENS = frozenset({"false", "no", "n", "0", "[ ]", "☐"})


def _match_numeric_in_cell(val: int | float, view: BlockText) -> tuple[list[Span], str] | None:
    try:
        target = Decimal(str(val))
    except InvalidOperation:
        return None
    exact_forms = set(forms(val))
    if isinstance(val, float) and not val.is_integer():
        exact_forms.add(str(val))
    elif isinstance(val, float) and val.is_integer():
        exact_forms.add(str(val))
    matches: list[tuple[int, int, str]] = []
    distinct_values: set[Decimal] = set()
    for match in _NUM_TOKEN_RE.finditer(view.text):
        start, end = match.start(), match.end()
        # Never split a decimal/comma/slash/hyphen/colon-separated number ("12,50", "12.50", "12/50", "0. 5",
        # "12-03-2026", "12/03/2026", "12:30"), an en/em-dash prefixed number ("–12", "—12"),
        # an alphanumeric identifier ("A12", "12A"), or space-separated digit groups ("1 001").
        if start > 0 and (view.text[start - 1] in "0123456789.,+-\u2212\u2013\u2014/_:" or view.text[start - 1].isalpha()):
            continue
        if re.search(
            r"(?:\d\s*[-/\u2212\u2013\u2014:]\s*|\d,\s+|(?:^|[\d\s])\.\s+|[\u2013\u2014]\s*(?:[$€£¥]\s*)?)$",
            view.text[:start],
        ):
            continue
        if end < len(view.text) and (view.text[end] in "0123456789.,-/\u2212\u2013\u2014_:" or view.text[end].isalpha()):
            continue
        if end < len(view.text) and re.match(r"^\s*(?:\d|[-+\u2212\u2013\u2014/:]\s*\d)", view.text[end:]):
            continue
        raw_tok_orig = match.group(0)
        is_paren = raw_tok_orig.startswith("(") and raw_tok_orig.endswith(")")
        cleaned = re.sub(r"[\s()$€£¥]+", "", raw_tok_orig).replace("\u2212", "-")
        if is_paren and not cleaned.startswith("-"):
            cleaned = "-" + cleaned.lstrip("+")
        if "," in cleaned and "." not in cleaned and re.fullmatch(r"[+-]?\d+,\d{1,2}", cleaned):
            raw_tok = cleaned.replace(",", ".")
        else:
            raw_tok = cleaned.replace(",", "")
        try:
            parsed = Decimal(raw_tok)
        except InvalidOperation:
            continue
        distinct_values.add(parsed)
        if parsed == target:
            matches.append((start, end, raw_tok_orig))
    if not matches or len(distinct_values) > 1:
        return None
    start, end, matched_raw = matches[0]
    spans = _spans(view, start, end)
    if not spans:
        return None
    # Normalized/formatted currency, spaced signs ("- 12", "-$12", "($12.50)"), or trailing-zero numbers are supporting.
    is_exact = (
        not re.search(r"[\s()$€£¥]", matched_raw)
        and matched_raw in exact_forms
        and not any(ch in "$€£¥" for ch in view.text[:start])
    )
    return spans, ("literal" if is_exact else "supporting")


def _match_date_in_cell(val: str, view: BlockText) -> tuple[list[Span], str, list[list[Span]]] | None:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", val):
        return None
    try:
        parsed_target = _cal_date.fromisoformat(val)
    except ValueError:
        return None
    y, m, d = parsed_target.year, parsed_target.month, parsed_target.day
    literal_hits = located(view, val, numeric=False)
    spelled_hits: list[list[Span]] = []
    for match in _SPELLED_DATE_RE.finditer(view.text):
        if match.group(1) is not None:
            mon = _MONTH_MAP.get(match.group(1).casefold())
            day, year = int(match.group(2)), int(match.group(3))
        else:
            mon = _MONTH_MAP.get(match.group(5).casefold())
            day, year = int(match.group(4)), int(match.group(6))
        if mon is None:
            continue
        try:
            if _cal_date(year, mon, day) != parsed_target:
                continue
        except ValueError:
            continue
        spans = _spans(view, match.start(), match.end())
        if spans:
            spelled_hits.append(spans)
    seen_keys: set[tuple] = set()
    ordered_alts: list[list[Span]] = []
    for hit_list in (literal_hits, spelled_hits):
        for s_list in hit_list:
            key = tuple((s.segment_id, s.start, s.end) for s in s_list)
            if key not in seen_keys:
                seen_keys.add(key)
                ordered_alts.append(s_list)
    if literal_hits:
        primary = literal_hits[0]
        primary_key = tuple((s.segment_id, s.start, s.end) for s in primary)
        alts = [s for s in ordered_alts if tuple((x.segment_id, x.start, x.end) for x in s) != primary_key]
        return primary, "literal", alts
    if spelled_hits:
        primary = spelled_hits[0]
        primary_key = tuple((s.segment_id, s.start, s.end) for s in primary)
        alts = [s for s in ordered_alts if tuple((x.segment_id, x.start, x.end) for x in s) != primary_key]
        return primary, "supporting", alts
    return None


_NEGATION_PREFIX_RE = re.compile(r"(?:\b(?:not|non|no|neither)\s+|non-)$", re.IGNORECASE)
_VERBATIM_NUM_RE = re.compile(r"^[+-]?\d+(?:[.,]\d+)?$")


def _match_boolean_in_cell(val: bool, view: BlockText, all_spans: list[Span]) -> tuple[list[Span], str] | None:
    norm = " ".join(view.text.split()).casefold()
    words = set(re.findall(r"[a-z]+", norm))
    has_pos_marker = norm in _BOOL_TRUE_TOKENS or "[x]" in norm or any(ch in view.text for ch in ("☑", "✓", "✔"))
    has_neg_marker = norm in _BOOL_FALSE_TOKENS or "[ ]" in norm or "☐" in view.text
    has_neg_word = bool(words & {"no", "false", "off", "unchecked"})
    has_pos_word = bool(words & {"yes", "true", "on"})
    if has_pos_marker and (has_neg_marker or has_neg_word):
        return None
    if has_neg_marker and (has_pos_marker or has_pos_word):
        return None
    if val is True:
        return (all_spans, "supporting") if has_pos_marker else None
    return (all_spans, "supporting") if has_neg_marker else None


def _match_leaf_in_row(
    val: Any,
    node: Node,
    field_path: tuple[str, ...],
    logical_row: discovery.LogicalTableRow,
    cell_segment: dict[int, str],
    col_map: dict[tuple[str, ...], list[int]],
    texts: dict[str, str],
    *,
    policy: str | None = None,
    alternatives_out: list[list[Span]] | None = None,
) -> tuple[list[Span], str] | None:
    """Locate `val` strictly inside `logical_row`'s mapped column `TableCell`s (never unmapped columns)."""
    mapped_cols = col_map.get(field_path, [])
    if not mapped_cols:
        return None
    numeric = isinstance(val, (int, float)) and not isinstance(val, bool)
    effective_policy = policy or evidence_policy_for_leaf(node)
    for col in mapped_cols:
        col_cells = [c for c in logical_row.cells_by_col.get(col, ()) if c.text.strip()]
        if not col_cells:
            continue
        parts = [(cell_segment[id(c)], texts[cell_segment[id(c)]], Span(segment_id=cell_segment[id(c)], start=c.start, end=c.end))
                 for c in col_cells]
        cell_view = BlockText.of(parts)
        all_spans = [Span(segment_id=cell_segment[id(c)], start=c.start, end=c.end) for c in col_cells]

        if isinstance(val, bool):
            matched_bool = _match_boolean_in_cell(val, cell_view, all_spans)
            if matched_bool is not None:
                return matched_bool
            continue

        if node.allowed_values is not None:
            hits = located(cell_view, str(val), numeric=False)
            filtered_hits = []
            for hit in hits:
                first_sp = hit[0]
                owning = next(
                    (c for c in col_cells if cell_segment[id(c)] == first_sp.segment_id and c.start <= first_sp.start < c.end),
                    None,
                )
                prefix = owning.text[:first_sp.start - owning.start] if owning is not None else ""
                if not _NEGATION_PREFIX_RE.search(prefix):
                    filtered_hits.append(hit)
            if filtered_hits:
                return filtered_hits[0], "literal"
            if normalise(str(val)).text == normalise(cell_view.text).text:
                return all_spans, "literal"
            continue

        if node.type == "date" and isinstance(val, str):
            if not _is_valid_calendar_date(val):
                return None
            date_match = _match_date_in_cell(val, cell_view)
            if date_match is not None:
                spans, support, alts = date_match
                if alternatives_out is not None:
                    alternatives_out.extend(alts)
                return spans, support
            hits = located(cell_view, val, numeric=False)
            if hits:
                if alternatives_out is not None:
                    alternatives_out.extend(hits[1:])
                return hits[0], "literal"
            continue

        if numeric:
            num_match = _match_numeric_in_cell(val, cell_view)
            if num_match is not None:
                return num_match
            continue

        if node.type == "verbatim-string" and node.allowed_values is None and isinstance(val, str):
            if val:
                is_num_lit = bool(_VERBATIM_NUM_RE.fullmatch(val))
                signed_lit = val[0] in "+-"
                exact_hits: list[tuple[TableCell, int]] = []
                boundary_hits: list[tuple[TableCell, int]] = []
                for c in col_cells:
                    if c.text == val:
                        exact_hits.append((c, 0))
                    search_from = 0
                    while (pos := c.text.find(val, search_from)) >= 0:
                        search_from = pos + 1
                        left_ok = not (val[0].isalnum() and pos > 0 and c.text[pos - 1].isalnum())
                        right_ok = not (val[-1].isalnum() and pos + len(val) < len(c.text) and c.text[pos + len(val)].isalnum())
                        if is_num_lit:
                            if pos > 0 and c.text[pos - 1] in ".,0123456789":
                                left_ok = False
                            if not signed_lit and (
                                (pos > 0 and c.text[pos - 1] in "+-\u2212\u2013\u2014")
                                or re.search(r"[+\-\u2212\u2013\u2014]\s+$", c.text[:pos])
                            ):
                                left_ok = False
                            if re.search(r"\d\s*[-/\u2212\u2013\u2014:]\s*$", c.text[:pos]):
                                left_ok = False
                            if pos + len(val) < len(c.text) and c.text[pos + len(val)] in ".,0123456789":
                                right_ok = False
                            if re.match(r"^\s*[-/\u2212\u2013\u2014:]\s*\d", c.text[pos + len(val):]):
                                right_ok = False
                        if left_ok and right_ok:
                            boundary_hits.append((c, pos))
                if len(exact_hits) == 1 and len(boundary_hits) <= 1:
                    c, pos = exact_hits[0]
                    return [Span(segment_id=cell_segment[id(c)], start=c.start + pos, end=c.start + pos + len(val))], "literal"
                if len(boundary_hits) == 1:
                    c, pos = boundary_hits[0]
                    return [Span(segment_id=cell_segment[id(c)], start=c.start + pos, end=c.start + pos + len(val))], "literal"
            continue

        for form in forms(val):
            hits = located(cell_view, form, numeric=False)
            if hits:
                in_one_cell = any(
                    all(s.segment_id == cell_segment[id(c)] and c.start <= s.start and s.end <= c.end for s in hits[0])
                    for c in col_cells
                )
                return hits[0], ("literal" if in_one_cell else "supporting")
        if isinstance(val, str) and len(col_cells) >= 2:
            norm_val = normalise(val).text
            joined_space = normalise(" ".join(c.text for c in col_cells)).text
            joined_tight = normalise("".join(c.text for c in col_cells)).text
            if norm_val and (norm_val == joined_space or norm_val == joined_tight):
                return all_spans, "supporting"
        if effective_policy == "derived":
            return all_spans, "supporting"
    return None


def evidence_policy_for_leaf(node: Node) -> str:
    return node.evidence_policy or "quoted"


def _walk_conformed_leaves(
    value: Any,
    nodes: Sequence[Node],
    path: tuple = (),
    item: tuple | None = None,
) -> Iterator[tuple[tuple, Node, Any, tuple | None]]:
    if not isinstance(value, dict):
        return
    for node in nodes:
        child = value.get(node.name)
        if child is None:
            continue
        subpath = (*path, node.name)
        if node.type == "object":
            yield from _walk_conformed_leaves(child, node.children or (), subpath, item)
        elif node.type == "array":
            if not isinstance(child, list):
                continue
            if node.item_type is not None:
                elem_kwargs: dict[str, Any] = {"id": node.id, "name": node.name, "type": node.item_type}
                if node.evidence_policy is not None:
                    elem_kwargs["evidence_policy"] = node.evidence_policy
                if node.allowed_values is not None:
                    elem_kwargs["allowed_values"] = node.allowed_values
                elem_node = Node(**elem_kwargs)
                for idx, elem in enumerate(child):
                    if elem is not None:
                        yield (*subpath, idx), elem_node, elem, item or (subpath, 0, idx)
            else:
                for idx, elem in enumerate(child):
                    if isinstance(elem, dict):
                        yield from _walk_conformed_leaves(elem, node.children or (), (*subpath, idx), item or (subpath, 0, idx))
        else:
            yield subpath, node, child, item


def _validate_targeted_row_against_columns(
    targeted: _Work,
    logical_row: discovery.LogicalTableRow,
    nodes: Sequence[Node],
    col_map: dict[tuple[str, ...], list[int]],
    cell_segment: dict[int, str],
    texts: dict[str, str],
) -> None:
    """Enforce `col_map` cell ownership on targeted `run.entry` re-reads."""
    row_passage_ids = {part.passage.id for part in logical_row.parts}
    for leaf in targeted.found:
        if leaf.value is None or leaf.kind == "rejected":
            continue
        field_path = _field_path(leaf.path)
        if field_path not in col_map:
            continue
        mapped_cols = col_map[field_path]
        allowed_ranges = [
            (cell_segment[id(c)], c.start, c.end)
            for col in mapped_cols
            for c in logical_row.cells_by_col.get(col, ())
        ]
        # Filter alternative spans to enforce col_map ownership on every alternative span too.
        if leaf.alternatives:
            kept_alts = tuple(
                alt for alt in leaf.alternatives
                if all(
                    s.segment_id not in row_passage_ids
                    or any(s.segment_id == seg and cs <= s.start and s.end <= ce for seg, cs, ce in allowed_ranges)
                    for s in alt
                )
            )
            leaf.alternatives = kept_alts
        in_row_spans = [s for s in leaf.spans if s.segment_id in row_passage_ids]
        if not in_row_spans:
            continue
        spans_in_allowed_cols = all(
            any(s.segment_id == seg and cs <= s.start and s.end <= ce for seg, cs, ce in allowed_ranges)
            for s in in_row_spans
        )
        leaf_node = _node_at_path(nodes, field_path)
        policy = evidence_policy(nodes, field_path)
        strict_match = (
            _match_leaf_in_row(
                leaf.value, leaf_node, field_path, logical_row, cell_segment, col_map, texts, policy=policy,
            )
            if leaf_node is not None and spans_in_allowed_cols
            else None
        )
        if not spans_in_allowed_cols or (leaf.kind == "accepted" and strict_match is None):
            leaf.kind = "rejected"
            leaf.reason = "wrong_table_column"
            leaf.spans = []
            leaf.alternatives = ()
            _clear_record_path(targeted.record, leaf.path)


def _extract_row_blocks(
    *,
    run_dir: Path | None,
    evidence: Evidence,
    request,
    chat: Router,
    counters: dict,
    execution: dict,
    execution_sha256: str,
    effective: dict,
    budget: _Budget,
    chunks: int,
    started: str,
    clock: float,
    repeated_headers: frozenset[str],
    is_v13: bool,
    should_stop: Callable[[], bool] | None,
) -> dict | None:
    """Generalized row-block extraction for regular multi-column tables when `row_blocks='auto'`."""
    analyses = discovery.extract_regular_table_groups(
        evidence, repeated_headers=repeated_headers, schema_nodes=request.schema_.record_nodes,
    )
    if not analyses:
        return None
    if discovery.has_interrupted_regular_tables(
        evidence, analyses, repeated_headers=repeated_headers, schema_nodes=request.schema_.record_nodes,
    ):
        return None
    if should_stop is not None and should_stop():
        raise TimeoutError("catalog_deadline_exceeded: cooperative deadline reached before row-block mapping")

    from kei_exp.kie.extract.retained import _reviewable_scalars, discovering

    map_calls: list[Call] = []
    map_issues: list[Issue] = []
    map_failed = 0
    group_analyses: list[discovery.RegularTableAnalysis] = []
    group_col_maps: list[dict[tuple[str, ...], list[int]]] = []
    row_group: dict[int, int] = {}
    logical_rows: list[discovery.LogicalTableRow] = []
    unverified_boundaries: set[int] = set()
    for grp_idx, analysis in enumerate(analyses):
        mapped_analysis, grp_col_map, key_columns, grp_map_failed = _map_table_columns(
            analysis, request.schema_, budget, map_calls, map_issues, should_stop,
        )
        map_failed += grp_map_failed
        grp_rows, grp_unverified = _verify_table_continuations(
            mapped_analysis, key_columns, request.schema_, budget, map_calls, map_issues, should_stop,
        )
        offset = len(logical_rows)
        local_to_global: dict[int, int] = {}
        for lrow in grp_rows:
            gidx = len(logical_rows)
            local_to_global[lrow.index] = gidx
            row_group[gidx] = grp_idx
            logical_rows.append(replace(lrow, index=gidx))
        for local_u in grp_unverified:
            if local_u in local_to_global:
                unverified_boundaries.add(local_to_global[local_u])
        group_analyses.append(mapped_analysis)
        group_col_maps.append(grp_col_map)
    body = discovery.build_table_discovery(
        evidence, logical_rows, calls=map_calls, issues=map_issues,
        unverified_entries=unverified_boundaries,
    )
    if is_v13 and request.schema_.identity_node is None:
        body["issues"].extend(discovery.duplicate_label_issues(body["entries"]))
    found = {
        "version": execution["discovery_version"],
        "execution_sha256": execution_sha256,
        "entries": body["entries"],
        "ledger": body["ledger"],
        "windows": [],
        "issues": [_issue_json(issue) for issue in body["issues"]],
        "calls": [_call_json(call) for call in body["calls"]],
    }
    discovering(chat, None, None)

    schema = request.schema_
    texts = {p.id: p.text for p in evidence.passages}
    tables = {p.id: p.table for p in evidence.passages if p.table is not None}
    inferred_furniture = (running_footer_copies(evidence.passages) | repeated_header_parts(evidence.passages)
                          | repeated_headers)
    selectable = (request.options.unified.entry_version == 11 and instruction_chat(chat.fields)
                  and (catalog_selections.fields(schema.record_nodes) or catalog_selections.fields(schema.document_nodes)))
    run = _Run(
        schema, budget, texts, effective, tables, found["entries"],
        source_tools=SourceTools(evidence) if selectable else None,
        passages=evidence.passages, withheld=evidence.withheld, inferred_furniture=inferred_furniture,
        should_stop=should_stop,
    )

    # Batch logical rows and read them via row-block LLM calls.
    leaves = _row_schema_leaves(schema.record_nodes)
    base_row_schema = json_schema(schema.record_nodes)
    index_key = "__row_idx__"
    while index_key in base_row_schema["properties"]:
        index_key = f"_{index_key}_"
    row_obj_schema = {
        "type": "object",
        "properties": {index_key: {"type": "integer"}, **base_row_schema["properties"]},
        "required": [index_key, *base_row_schema["required"]],
        "additionalProperties": False,
    }
    batch_schema = {
        "type": "object",
        "properties": {"rows": {"type": "array", "items": row_obj_schema}},
        "required": ["rows"],
        "additionalProperties": False,
    }
    system = (
        "You extract structured records from consecutive rows of a table.\n"
        f"Record definition: {schema.record_description}\n"
        f"{_notes(schema.record_nodes)}"
        "Each input row is labelled [R<index>] with its column values (a row split across a page break shows its "
        "merged cell text). Return one object in \"rows\" for EVERY input row in exact order, preserving its exact "
        f"\"{index_key}\". Never skip, merge, or deduplicate identical rows. Return null for any blank or unsupported field."
    )
    fields_counter = counters["fields"]
    est_per_row = max(48, 18 * max(1, len(leaves)))
    target_output = min(8192, max(2048, fields_counter.context_tokens // 4))
    max_rows_cap = max(1, min(40, target_output // est_per_row))

    def render_batch(batch_rows: Sequence[discovery.LogicalTableRow]) -> str:
        grp_analysis = group_analyses[row_group[batch_rows[0].index]]
        grp_header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(grp_analysis.headers))
        ctx_units = tuple(
            Unit(c["segment"], c["start"], c["end"])
            for r in batch_rows for c in r.heading
        )
        seen_ctx: list[Unit] = []
        for u in ctx_units:
            if u not in seen_ctx:
                seen_ctx.append(u)
        ctx_block = (
            f"### CONTEXT (not part of the rows)\n{text_of(seen_ctx, texts)}\n\n"
            if effective["headings"] and seen_ctx
            else ""
        )
        row_lines = "\n".join(_format_row_line(r, grp_analysis.columns) for r in batch_rows)
        return f"{ctx_block}### TABLE HEADERS\n{grp_header_line}\n\n### ROWS\n{row_lines}\n\nReturn the JSON object now."

    def batch_fits(batch_rows: Sequence[discovery.LogicalTableRow]) -> bool:
        user = render_batch(batch_rows)
        counted = fields_counter.request_tokens(system, user, batch_schema)
        if counted > effective["stages"]["entry"]["input_tokens"]:
            return False
        return counted + len(batch_rows) * est_per_row <= fields_counter.context_tokens

    schema_prop_names = set(base_row_schema["properties"])
    schema_req_names = tuple(base_row_schema.get("required") or ())
    batches: list[list[discovery.LogicalTableRow]] = []
    oversized_results: list[tuple[list[discovery.LogicalTableRow], list[dict] | None, list[Call], list[Issue], bool]] = []
    pos = 0
    while pos < len(logical_rows):
        curr_grp = row_group[logical_rows[pos].index]
        grp_end = pos + 1
        while grp_end < len(logical_rows) and row_group[logical_rows[grp_end].index] == curr_grp and (grp_end - pos) < max_rows_cap:
            grp_end += 1
        end = discovery._longest(pos, grp_end, lambda hi, start=pos: batch_fits(logical_rows[start:hi]))
        if end == pos:
            oversized_row = logical_rows[pos]
            oversized_results.append((
                [oversized_row],
                None,
                [],
                [Issue("over_budget", f"Row {oversized_row.index} exceeds entry input token budget.", oversized_row.index)],
                True,
            ))
            pos += 1
            continue
        batches.append(list(logical_rows[pos:end]))
        pos = end

    def _validate_batch_rows(batch_rows: Sequence[discovery.LogicalTableRow], rows_out: Any) -> tuple[bool, list[dict] | None, list[Issue]]:
        if not isinstance(rows_out, list) or len(rows_out) != len(batch_rows):
            return False, None, []
        cleaned_rows: list[dict] = []
        val_issues: list[Issue] = []
        all_ok = True
        for row_obj, item in zip(batch_rows, rows_out, strict=True):
            if not isinstance(item, dict) or item.get(index_key) != row_obj.index:
                return False, None, []
            if any(k not in item for k in schema_req_names):
                return False, None, []
            if schema_prop_names and not any(k in item for k in schema_prop_names):
                return False, None, []
            cleaned, row_issues = _validate_row_fields(item, schema.record_nodes, row_obj.index)
            cleaned_rows.append(cleaned)
            if row_issues:
                all_ok = False
                val_issues.extend(row_issues)
        return all_ok, cleaned_rows, val_issues

    def run_batch(batch_rows: list[discovery.LogicalTableRow], depth: int = 0) -> list[tuple[list[discovery.LogicalTableRow], list[dict] | None, list[Call], list[Issue], bool]]:
        if should_stop is not None and should_stop():
            return []
        user = render_batch(batch_rows)
        b_calls: list[Call] = []
        b_issues: list[Issue] = []
        first_page = batch_rows[0].parts[0].passage.page
        answer = budget.ask("entry", batch_rows[0].index, system, user, batch_schema, b_calls, b_issues, page=first_page)
        rows_out = answer.get("rows") if isinstance(answer, dict) else None
        valid, cleaned_rows, val_issues = _validate_batch_rows(batch_rows, rows_out)
        if not valid and len(batch_rows) > 1 and depth < effective["splits"] and not (should_stop is not None and should_stop()):
            mid = len(batch_rows) // 2
            left = run_batch(batch_rows[:mid], depth + 1)
            right = run_batch(batch_rows[mid:], depth + 1)
            combined = [*left, *right]
            if len(left) + len(right) >= 2 and all(parsed is not None for _, parsed, _, _, _ in combined):
                b_calls = [replace(c, recovered=True) if not c.ok else c for c in b_calls]
            if combined:
                r0, p0, c0, i0, o0 = combined[0]
                combined[0] = (r0, p0, [*b_calls, *c0], [*b_issues, *i0], o0)
            return combined
        if not valid:
            # At batch size 1: repair individually typed/enum-invalid leaves if some valid schema fields survived;
            # reject stub rows cleanly to targeted fallback.
            if cleaned_rows is not None and len(batch_rows) == 1 and any(v is not None for v in cleaned_rows[0].values()):
                return [(batch_rows, cleaned_rows, b_calls, [*b_issues, *val_issues], False)]
            return [(batch_rows, None, b_calls, [*b_issues, *val_issues], False)]
        return [(batch_rows, cleaned_rows, b_calls, b_issues, False)]

    extra_issues: list[Issue] = []
    extra_calls: list[Call] = []
    batch_results: list[tuple[list[discovery.LogicalTableRow], list[dict] | None, list[Call], list[Issue], bool]] = list(oversized_results)
    if batches:
        halt = threading.Event()
        max_workers = max(1, chunks)

        def exec_batch(b: list[discovery.LogicalTableRow]):
            if halt.is_set() or (should_stop is not None and should_stop()):
                return None
            return run_batch(b, 0)

        with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="row-block") as pool:
            pending = {}
            next_idx = 0
            while (next_idx < len(batches) or pending) and not (should_stop is not None and should_stop()):
                while next_idx < len(batches) and len(pending) < max_workers and not (should_stop is not None and should_stop()):
                    fut = pool.submit(exec_batch, batches[next_idx])
                    pending[fut] = next_idx
                    next_idx += 1
                if not pending:
                    break
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                for fut in sorted(done, key=lambda f: pending[f]):
                    pending.pop(fut)
                    res = fut.result()
                    if res is None:
                        halt.set()
                    else:
                        batch_results.extend(res)
                if halt.is_set():
                    break
            if should_stop is not None and should_stop():
                halt.set()
            still_running = [fut for fut in list(pending) if not fut.cancel()]
            if still_running:
                wait(still_running)
            for fut in sorted(still_running, key=lambda f: pending[f]):
                try:
                    res = fut.result()
                except Exception as exc:
                    extra_issues.append(Issue(
                        "row_block_worker_error",
                        f"Row-block worker failed during drain: {type(exc).__name__}: {exc}",
                    ))
                    res = None
                if res is not None:
                    batch_results.extend(res)
        batch_results.sort(key=lambda item: item[0][0].index if item[0] else 0)

    stopped_now = should_stop is not None and should_stop()
    completed_row_count = sum(len(r) for r, _, _, _, _ in batch_results)
    deadline_stopped = bool(batches) and stopped_now and completed_row_count < len(logical_rows)

    entries: list[_Work] = []
    completed_metas: list[dict] = []
    completed_orig_indices: list[int] = []
    excluded_tables = tuple(dict.fromkeys(pid for a in analyses for pid in getattr(a, "excluded_tables", ())))
    if excluded_tables:
        extra_issues.append(Issue(
            "excluded_table_groups",
            f"Excluded {len(excluded_tables)} non-empty candidate table passage(s) outside selected row-block groups: "
            + ", ".join(excluded_tables),
        ))
    row_blocks_discovery_complete = (not excluded_tables) and (map_failed == 0)
    over_budget_failed = 0

    for batch_idx, (sub_rows, parsed_rows, b_calls, b_issues, is_oversized) in enumerate(batch_results):
        for local_i, logical_row in enumerate(sub_rows):
            meta = found["entries"][logical_row.index]
            raw_row = parsed_rows[local_i] if parsed_rows is not None else None
            cell_segment = {id(c): part.passage.id for part in logical_row.parts for c in part.cells}

            if is_oversized:
                over_budget_failed += 1
                if local_i == 0 and b_issues:
                    extra_issues.extend(b_issues)
                continue

            row_col_map = group_col_maps[row_group[logical_row.index]]
            if raw_row is None:
                # Batch failed even after halving to size 1: try targeted single-row read unless stopped.
                if not (should_stop is not None and should_stop()):
                    work = run.entry(logical_row.index, meta, verify=True, page=logical_row.parts[0].passage.page)
                    _validate_targeted_row_against_columns(
                        work, logical_row, schema.record_nodes, row_col_map, cell_segment, texts,
                    )
                    work.shared[("row_block", batch_idx, local_i)] = (b_calls, b_issues)
                    entries.append(work)
                    completed_metas.append(meta)
                    completed_orig_indices.append(logical_row.index)
                else:
                    deadline_stopped = True
                    if local_i == 0:
                        if b_calls:
                            extra_calls.extend(b_calls)
                        if b_issues:
                            extra_issues.extend(b_issues)
                continue

            conformed = raw_row
            found_leaves: list[_Found] = []
            needs_targeted = False
            heading_units = [Unit(c["segment"], c["start"], c["end"]) for c in meta["context"]]
            heading_view = _view(heading_units, texts) if heading_units and effective["headings"] else None

            for path, node, val, item_id in _walk_conformed_leaves(conformed, schema.record_nodes):
                field_path = _field_path(path)
                policy = evidence_policy(schema.record_nodes, field_path)
                alts: list[list[Span]] = []
                match = _match_leaf_in_row(
                    val, node, field_path, logical_row, cell_segment, row_col_map, texts,
                    policy=policy, alternatives_out=alts,
                )
                if match is not None:
                    spans, support = match
                    leaf = _Found(path, val, None, 0, spans=spans, support=support,
                                  alternatives=tuple(alts),
                                  kind="accepted" if policy == "quoted" else "proposed",
                                  reason=None if policy == "quoted" else f"evidence_policy_{policy}",
                                  item=item_id)
                    found_leaves.append(leaf)
                    continue
                # Not found in row's own cells: check preceding heading context if enabled.
                if heading_view is not None and item_id is None:
                    numeric = isinstance(val, (int, float)) and not isinstance(val, bool)
                    ctx_hits = [hits[0] for form in forms(val) if (hits := located(heading_view, form, numeric=numeric))]
                    if ctx_hits:
                        found_leaves.append(_Found(
                            path, val, None, 0, spans=ctx_hits[0],
                            support="supporting" if isinstance(val, bool) or node.allowed_values is not None else "literal",
                            kind="proposed", reason="document_unverified", item=None,
                        ))
                        continue
                if policy == "quoted":
                    needs_targeted = True
                found_leaves.append(_Found(
                    path, val, None, 0, spans=[], support=None,
                    kind="proposed",
                    reason="quote_not_in_source" if policy == "quoted" else f"evidence_policy_{policy}",
                    item=item_id,
                ))

            extra_row_calls: list[Call] = []
            extra_row_issues: list[Issue] = []
            if needs_targeted and not (should_stop is not None and should_stop()):
                # Only verify the affected ambiguous row via single-row entry check, and enforce col_map grounding.
                targeted = run.entry(logical_row.index, meta, verify=True, page=logical_row.parts[0].passage.page)
                if not targeted.failed and not targeted.undecided:
                    _validate_targeted_row_against_columns(
                        targeted, logical_row, schema.record_nodes, row_col_map, cell_segment, texts,
                    )
                    if local_i == 0 and (b_calls or b_issues):
                        targeted.shared[("row_block", batch_idx)] = (b_calls, b_issues)
                        targeted.windows += 1
                    entries.append(targeted)
                    completed_metas.append(meta)
                    completed_orig_indices.append(logical_row.index)
                    continue
                extra_row_calls = list(targeted.calls)
                extra_row_issues = list(targeted.issues)

            work = _Work(found=found_leaves, calls=extra_row_calls, issues=extra_row_issues,
                         windows=1 if local_i == 0 else 0, page=logical_row.parts[0].passage.page)
            if local_i == 0 and (b_calls or b_issues):
                work.shared[("row_block", batch_idx)] = (b_calls, b_issues)
            work.record = _reviewable_scalars(
                conformed,
                schema.record_nodes,
                [{"path": ["records", logical_row.index, *each.path], "value": each.value}
                 for each in work.found if each.kind == "proposed" and each.item is None],
                logical_row.index,
            )
            entries.append(work)
            completed_metas.append(meta)
            completed_orig_indices.append(logical_row.index)

    if deadline_stopped:
        extra_issues.append(Issue(
            "deadline_partial",
            f"Cooperative deadline reached after {len(entries)}/{len(logical_rows)} table rows.",
        ))

    doc_evidence = (
        replace(evidence, passages=evidence.canonical_passages)
        if evidence.canonical_passages and (is_v13 or not evidence.passages)
        else evidence
    )
    if schema.document_nodes and not (should_stop is not None and should_stop()):
        if doc_evidence is evidence:
            doc_run = run
        else:
            doc_run = _Run(
                schema, budget, {p.id: p.text for p in doc_evidence.passages}, effective,
                {p.id: p.table for p in doc_evidence.passages if p.table is not None}, (),
                passages=doc_evidence.passages, withheld=doc_evidence.withheld,
                should_stop=should_stop,
            )
        document = doc_run.document(doc_evidence)
        if any(i.code == "deadline_partial" for i in document.issues):
            deadline_stopped = True
    else:
        if schema.document_nodes and should_stop is not None and should_stop():
            deadline_stopped = True
            extra_issues.append(Issue("deadline_partial", "Cooperative deadline reached before document metadata."))
        document = None

    if deadline_stopped:
        has_doc_values = document is not None and any(_has_populated_scalar(v) for v in document.values.values())
        if not entries and not has_doc_values:
            raise TimeoutError("catalog_deadline_exceeded: cooperative deadline reached before any row or document value completed")

    entry_index_map = (
        {orig_idx: new_idx for new_idx, orig_idx in enumerate(completed_orig_indices)}
        if len(completed_orig_indices) < len(logical_rows)
        else None
    )
    return _artifact(
        evidence, request, chat, started, clock, execution, found, entries, document,
        doc_evidence=doc_evidence, entry_metas=completed_metas,
        deadline_stopped=deadline_stopped, discovery_complete=row_blocks_discovery_complete,
        extra_issues=extra_issues, entry_index_map=entry_index_map,
        extra_failed_entries=over_budget_failed, extra_discovery_failed=map_failed,
        extra_calls=extra_calls,
    )
