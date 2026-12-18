"""Call-level planning/capture adapter, shared by every extraction method.

Planning evaluates the existing algorithms against committed call outputs.
An unexecuted request yields to the durable workflow; it never invokes a
provider in the planning step. Child workflows execute one finalized capture.
"""
from __future__ import annotations

from kei_exp.kie.extract import token_lineage

import hashlib
import json
import threading
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from uuid import uuid4

from kei_exp.kie.extract.calls import MAX_WHITESPACE, Call, looped
from kei_exp.kie.extract.models import ROLE
from kei_exp.kie.extract.tokens import counter_for


def canonical(body):
    return json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(body):
    return hashlib.sha256(canonical(body).encode()).hexdigest()


def field_meaning(node):
    # A suggested note never reaches extraction, so it counts as no note (as in `_guidance_node`).
    # `recordIdentity` controls Catalog discovery merging, not a field's extracted value meaning.
    hidden=("id","name","children","descriptionSource","recordIdentity")+(("description",) if node.get("descriptionSource")=="suggested" else ())
    meaning={k:v for k,v in node.items() if k not in hidden}
    if "children" in node:
        meaning["children"]=sorted([[child["id"],field_meaning(child)] for child in node["children"]])
    return digest(meaning)


def _guidance_node(node: dict) -> dict:
    projected = dict(node)
    projected.pop("recordIdentity", None)
    if projected.pop("descriptionSource", None) == "suggested":
        projected.pop("description", None)
    if "children" in projected:
        projected["children"] = [_guidance_node(child) for child in projected["children"]]
    return projected


def adapt_value(source, target, value):
    """Presentation renames use stable child identities, including array objects."""
    if field_meaning(source) != field_meaning(target):
        raise ValueError("incompatible field")
    if value is None:
        return None
    def object_value(raw):
        old = {child["id"]: child for child in source.get("children", [])}
        return {child["name"]: adapt_value(old[child["id"]], child, raw.get(old[child["id"]]["name"]))
                for child in target.get("children", [])}
    if source["type"] == "object":
        return object_value(value)
    if source["type"] == "array" and source.get("children"):
        return [object_value(item) for item in value]
    return value


class NeedsCall(BaseException):
    """A planning yield; never mistaken for a failed model response."""


class Boundary(BaseException):
    """The control won admission; no further native work may start."""


def call_priority(start: int | None, page: int | None) -> int:
    """Queue priority for a call (lower runs first): distance from `start` in steps of 8 pages up to 3."""
    return 3 if start is None else 0 if page is None else min(abs(page - start) // 8, 3)


def call_identity_key(
    ordinals: dict[str, int],
    lock: threading.Lock,
    *,
    stage: str,
    record: int | None,
    system: str,
    user: str,
    schema: dict | None,
    model: str,
    max_tokens: int | None,
    max_whitespace: int | None = None,
    unit: str | None = None,
    source_only: bool = False,
) -> tuple[str, str, int]:
    """Deterministic call identity `(key, scope, ordinal)` before any feedback amendment."""
    scope = digest({"source": user, "stage": stage, "record": record if unit is None else unit})
    identity = {
        "scope": scope,
        "system": system,
        "schema": schema,
        "model": model,
        "max_tokens": max_tokens,
        "bounded": max_whitespace,
    }
    if source_only:
        identity["sourceOnly"] = True
    base = digest(identity)
    with lock:
        ordinal = ordinals.get(base, 0)
        ordinals[base] = ordinal + 1
    return digest([base, ordinal]), scope, ordinal


def validate_call_budget(
    counter,
    system: str,
    user: str,
    schema: dict | None,
    max_tokens: int | None,
    minimum_reply_tokens: int | None,
    chat,
) -> tuple[int, int, int]:
    """Validate reply reserve against served context; return `(counted, context_tokens, reserve)`."""
    reserve = max_tokens if max_tokens is not None else getattr(chat, "max_tokens", 8192)
    minimum = reserve if minimum_reply_tokens is None else minimum_reply_tokens
    if type(minimum) is not int or not 0 < minimum <= reserve:
        raise ValueError("invalid required reply reserve")
    count = counter.request_tokens(system, user, schema)
    context = counter.context_tokens
    if type(context) is not int or count + minimum > context:
        raise ValueError("required source and reply budget exceed the served context")
    return count, context, reserve


@contextmanager
def planner_ahead(target):
    """Prepend calls captured inside `with` before earlier pending calls in the same round."""
    if isinstance(target, dict):
        earlier = dict(target)
        target.clear()
        try:
            yield
        finally:
            target.update(earlier)
        return
    planner = target if hasattr(target, "ahead") else getattr(target, "runtime", None) or getattr(target, "scheduler", None)
    if planner is None:
        from kei_exp.kie.extract.scheduler import active_scheduler
        planner = active_scheduler(target) or target
    ahead_fn = getattr(planner, "ahead", None)
    if ahead_fn is None:
        yield
        return
    with ahead_fn():
        yield


class CapturePlanner:
    def __init__(self, lease, counters=None):
        self.lease = lease
        self.selection = lease.state["selection"]
        self.counters = counters or {}
        self.pending = {}
        self.roles = {}  # each pending capture's role, which bounds how many run at once (durable_extract)
        self.priorities = {}  # each pending capture's place in its model server's queue (`complete`)
        self.historical = lease.call("historical_coverage")
        self.scopes = {}
        self.discovery = None  # discovery's progress while its windows are called (retained.discovering)
        self._lines = threading.local()  # labelled source lines for the next discovery capture
        self._ordinals = {}
        self._lock = threading.Lock()

    def discovering(self, found, lines):
        """Associate discovery progress with each pending capture's own source lines, since labels restart at L1."""
        with self._lock:
            self.discovery = None if found is None else {"found": found, "windows": (self.discovery or {}).get("windows", {})}
        self._lines.value = lines

    @contextmanager
    def ahead(self):
        """The calls captured inside go before the ones this round captured earlier: the workflow admits pending
        calls in order (durable_extract), so a reading that settles records already found (the unified Catalog's
        children pass) is not held behind the windows that look for more. Never part of a call's identity."""
        with planner_ahead(self.pending):
            yield

    def plan_records(self, stage, scopes, *, partial=False, display_units=None):
        """The records the run reads, as Studio lists them. A `partial` list (the unified Catalog's entries found so far,
        each final) is published under this attempt and its length, once per length; the whole list once, as today.
        When `display_units` is given as `(ordinal, scope, entry_ordinal)` triples (used on v13 durable adoption so
        retained historical records keep their visible ordinals, remain in the displayed denominator, and carry each
        active discovery entry's `entryOrdinal` separately), `self.scopes` maps the current attempt's planned units
        (`0..len(scopes)-1`); historical native GLiFormer runs refine `self.scopes` to per-row scopes after reading
        without altering the immutable `unified-records` plan."""
        if partial:
            stage = f"{stage}:{self.lease.attempt}:{len(scopes)}"
        else:
            self.scopes.clear()
        self.scopes.update({index: scope for index,scope in enumerate(scopes)})
        if display_units is not None:
            units = [
                {
                    "key": digest(scope),
                    "scope": scope,
                    "ordinal": ordinal,
                    **({"entryOrdinal": entry_ord} if entry_ord is not None and entry_ord != ordinal else {}),
                }
                for ordinal, scope, entry_ord in display_units
            ]
            primary_scopes = [scope for _, scope, _ in display_units]
        else:
            units = [{"key":digest(scope),"scope":scope,"ordinal":index} for index,scope in enumerate(scopes)]
            primary_scopes = scopes
        manifest = {"plannerVersion":1,"selectionId":self.selection["id"],
                    "sourceGeneration":self.lease.state["source"]["generation"],
                    "units":units,
                    "coverage":{"primaryScopes":primary_scopes,
                                "historicalSnapshot":self.historical.get("manifest",{}).get("coverage",{}).get("snapshotId")}}
        if self.lease.call("publish_plan",str(uuid4()),stage,manifest) is None:
            raise Boundary()

    def plan_execution(self, stage, execution):
        """A method's execution record (its effective settings, discovery windows included) kept as the attempt's
        plan for `stage`, with no units: a record of how the run reads, never a gate. `stage` names the record's
        digest, so a changed record is another plan, never a publication conflict. While the attempt does not run it
        is left for the next planning round to publish."""
        manifest = {"plannerVersion": 1, "selectionId": self.selection["id"],
                    "sourceGeneration": self.lease.state["source"]["generation"], "units": [], "coverage": {},
                    "execution": execution}
        self.lease.call("publish_plan", str(uuid4()), stage, manifest)

    # shortcut: already-affected Extractions stay absent because completed contexts are masked, upgrade with an
    # explicit backfill; today reprocessing a saved sibling unmasks the whole Article record and restores them.
    def filter_evidence(self, evidence):
        """Subtract fixed historical primary coverage for record extraction without moving offsets.

        Masked characters cannot be extracted again by record extraction; canonical character
        indices for the remaining source stay valid, and outstanding document-level metadata
        rereads the unmasked canonical passages on Article v2, Catalog v13, or wholly masked
        sources. Context overlap does not count as completed coverage. Legacy Catalog pins
        (omitted/9..12) preserve exact `origin/dev` owner-scope (`completed['scope']`) filtering
        on both ungrouped and grouped coverage cuts so immutable adopted plans never conflict on
        replay; Catalog v13 reopens spatially overlapping members and overlapping ancestors while
        keeping disjoint siblings masked.
        """
        from dataclasses import replace
        from kei_exp.kie.extract.retained import (
            _ranges_overlap,
            _scope_overlaps_primary,
            _scope_primary_ranges,
            record_identity,
        )
        self.historical_source_masked = False
        snapshot = self.historical.get("snapshot")
        if not snapshot:
            return evidence
        reprocess = set(self.historical["manifest"]["coverage"].get("reprocessValueIds",[]))
        source_revision = self.lease.state["source"]["sourceRevisionId"]
        reopened_rids = {
            value["recordId"]
            for value in snapshot["values"]
            if value["grounding"] == "provisional" or value["id"] in reprocess
        }
        retired_rids = {
            value["recordId"]
            for value in snapshot["values"]
            if value.get("lineage") == ["native-empty-reconciled"]
        }
        effective_opts = (self.lease.state.get("effective") or {}).get("options") or {}
        strategy = effective_opts.get("strategy")
        entry_version = (effective_opts.get("unified") or {}).get("entry_version")
        legacy_catalog_filter = strategy == "catalog" and (entry_version is None or int(entry_version) < 13)
        completed_entries = list(snapshot["coverage"].get("completedScopes",{}).values())
        reopened_primaries: list = []
        active_entries: list[dict] = []
        for completed in completed_entries:
            primary = completed.get("primary") or []
            if legacy_catalog_filter:
                # Exact `origin/dev` owner-only check, plus canonical native sibling row scopes sharing this
                # entry's exact primary (and child scopes of a retired pre-upgrade placeholder) so preserved
                # v12 reprocessing of persisted multi-row / multi-window native entries unmasks selected rows.
                owner_rid = record_identity(source_revision, completed["scope"])
                if owner_rid in retired_rids:
                    checked_scopes = completed.get("scopes") or [completed["scope"]]
                else:
                    checked_scopes = [completed["scope"]] + [
                        member_scope
                        for member_scope in completed.get("scopes", ())
                        if isinstance(member_scope, dict) and member_scope.get("ranges") == primary
                    ]
                if any(record_identity(source_revision, s) in reopened_rids for s in checked_scopes):
                    continue
                active_entries.append(completed)
                continue
            member_scopes = completed.get("scopes") or [completed["scope"]]
            # Only scopes owning or spatially overlapping this entry's primary can reopen it;
            # a disjoint transitive sibling can never unmask an unrelated primary.
            relevant_members = [
                member_scope
                for member_scope in member_scopes
                if member_scope == completed.get("scope") or _scope_overlaps_primary(member_scope, primary)
            ]
            reopened_members = [
                member_scope
                for member_scope in relevant_members
                if record_identity(source_revision, member_scope) in reopened_rids
            ]
            if reopened_members:
                if any(
                    member_scope == completed.get("scope")
                    or (primary and _scope_primary_ranges(member_scope) == primary)
                    for member_scope in reopened_members
                ):
                    reopened_primaries.append(primary)
                continue
            active_entries.append(completed)
        ranges = {}
        for completed in active_entries:
            # On v13/non-legacy runs, an earlier ancestor coverage entry whose primary overlaps a
            # reopened/reprocessed split child must not keep that child's source masked, while
            # disjoint completed siblings stay masked.
            if not legacy_catalog_filter and any(
                _ranges_overlap(completed["primary"], reopened) for reopened in reopened_primaries
            ):
                continue
            for primary in completed["primary"]:
                ranges.setdefault(primary["segment"],[]).append((primary["start"],primary["end"]))
        passages=[]
        masked_ranges: list[tuple[str, int, int, int, int]] = []
        for passage in evidence.passages:
            chars=list(passage.text)
            for start,end in ranges.get(passage.id,[]):
                if not 0 <= start < end <= len(chars):
                    raise ValueError("historical primary coverage no longer resolves")
                chars[start:end]=[" "]*(end-start)
                masked_ranges.append((passage.id, passage.page, passage.index, start, end))
            text="".join(chars)
            self.historical_source_masked |= text != passage.text
            if text.strip():
                passages.append(replace(passage,text=text))
        return replace(
            evidence,
            passages=tuple(passages),
            masked_ranges=(*evidence.masked_ranges, *masked_ranges),
            canonical_passages=evidence.canonical_passages or evidence.passages,
        )

    def complete(self, chat, *, stage, record, system, user, schema, max_tokens=None, counter=None,
                 minimum_reply_tokens=None, unit=None, page=None, source_only=False):
        # The call's place in its model server's queue (vLLM priority, lower first), never part of its identity: its
        # `page`'s distance from the page the researcher read at start, in steps of 8 pages up to 3. A call that
        # reads no one page (discovery, the document's root) goes first; a run without a start page (a batch member)
        # goes last, behind every researcher who is reading.
        priority = call_priority(self.lease.state["effective"]["options"].get("start_page"), page)
        # The required request identifies the unit BEFORE adding feedback. A
        # replay never reads today's corrections to reconstruct an old input.
        # A named unit (the unified Catalog's entry from version 3) stands for
        # the record number, which a changed discovery may move.
        key, scope, ordinal = call_identity_key(
            self._ordinals, self._lock,
            stage=stage, record=record, system=system, user=user, schema=schema,
            model=chat.model, max_tokens=max_tokens,
            max_whitespace=getattr(chat, "max_whitespace", None),
            unit=unit, source_only=source_only,
        )
        source = self.lease.state["source"]
        manifest = {"plannerVersion": 1, "selectionId": self.selection["id"], "sourceGeneration": source["generation"],
                    "units": [{"key": key, "scope": scope, "ordinal": ordinal}],
                    "coverage": {"primarySource": digest(user), "contextOverlap": "included in exact input"}}
        plan = self.lease.call("publish_plan", str(uuid4()), "call:" + key, manifest)
        if plan is None:
            raise Boundary()
        capture = self.lease.call("capture_unit", str(uuid4()), key,
            {"stage": stage, "scope": scope, "ordinal": ordinal, "planDigest": plan["digest"], "role": ROLE[stage]})
        if capture is None:
            raise Boundary()
        if capture["checkpoint"] is not None:
            output = capture["checkpoint"]["output"]
            if output.get("formatRefused"):
                return self._fallback(capture, key, priority=priority)
            if (capture["checkpoint"].get("recovery") == "whitespace" and stage in ("record", "entry")
                    and output.get("calls") and looped(Call(**output["calls"][-1]))
                    and "response_format" in capture["input"]["request"]["body"].get("httpRequest", {})):
                return self._fallback(capture, key, priority=priority, max_whitespace=MAX_WHITESPACE)
            # Older failures may have saved a parsed reply. Only the successful attempt owns scalar values and scores.
            attempts = [Call(**call) for call in output["calls"]]
            return (token_lineage.checkpoint_answer(capture) if attempts[-1].ok else None), attempts
        if capture["input"] is None:
            counter = counter or self.counters.get(ROLE[stage]) or counter_for(chat)
            count, context, reserve = validate_call_budget(
                counter, system, user, schema, max_tokens, minimum_reply_tokens, chat
            )
            minimum = reserve if minimum_reply_tokens is None else minimum_reply_tokens
            # Boundary discovery and independent Article verification use only the source supplied to them.
            if stage == "discovery" or source_only:
                examples = []
                omissions = [{"id": revision["id"], "reason": "stage"} for revision in capture["candidates"]]
            else:
                examples, omissions = self._feedback(capture["candidates"], system, user, schema, minimum, counter)
            if examples:
                system += self._guidance(examples)
            count = counter.request_tokens(system, user, schema)
            # An Article root or Catalog entry keeps its required reply floor before examples are added.
            # The reply can then use the remaining capacity up to its reserve.
            if minimum_reply_tokens is not None:
                reserve = min(reserve, context - count)
            body = {"stage": stage, "record": record, "system": system, "user": user, "schema": schema,
                    "max_tokens": reserve, "max_whitespace": getattr(chat, "max_whitespace", None)}
            if hasattr(chat,"request_body"):
                body["httpRequest"]=chat.request_body(system=system,user=user,schema=schema,max_tokens=reserve)
            effective = self.lease.state["effective"]["models"][ROLE[stage]]
            token = self.lease.state["effective"].get("protocols", {}).get("reviewToken")
            if token and token == token_lineage.capability(effective) and stage in token_lineage.STAGES:
                body["httpRequest"].update(logprobs=True, top_logprobs=token["topLogprobs"])
            finalized = {"provider": effective, "composer": 1, "tokenizer": counter.identity(),
                         "budget": {"counted": count, "context": context, "reserve": reserve},
                         "examples": examples, "omissions": omissions, "body": body}
            self.lease.call("finalize_input", capture["id"], finalized)
        with self._lock:
            self.pending[capture["id"]] = key
            self.roles[capture["id"]] = ROLE[stage]
            self.priorities[capture["id"]] = priority
            if stage == "discovery" and self.discovery is not None:
                self.discovery["windows"][capture["id"]] = getattr(self._lines, "value", None)
        raise NeedsCall()

    def _fallback(self, parent, parent_key, *, priority, max_whitespace=None):
        """A separately captured recovery, preserving the parent's source, guidance and request budget."""
        kind = "format-fallback" if max_whitespace is None else "whitespace-recovery"
        key=digest([parent_key,kind,1])
        manifest={"plannerVersion":1,"selectionId":self.selection["id"],
                  "sourceGeneration":self.lease.state["source"]["generation"],
                  "units":[{"key":key}],"coverage":{"dependency":parent["checkpoint"]["outputDigest"]}}
        plan=self.lease.call("publish_plan",str(uuid4()),"fallback:"+key,manifest)
        if plan is None:
            raise Boundary()
        descriptor={**parent["descriptor"],"ordinal":0,"planDigest":plan["digest"],"derivedFrom":parent["id"]}
        capture=self.lease.call("capture_unit",str(uuid4()),key,descriptor)
        if capture is None:
            raise Boundary()
        refused=[Call(**call) for call in parent["checkpoint"]["output"]["calls"]]
        if capture["checkpoint"] is not None:
            output=capture["checkpoint"]["output"]
            attempts = [Call(**call) for call in output["calls"]]
            if max_whitespace is not None and all(call.ok or call.recovered for call in attempts):
                refused = [replace(call, recovered=True) for call in refused]
            return (token_lineage.checkpoint_answer(capture) if attempts[-1].ok else None), [*refused, *attempts]
        if capture["input"] is None:
            request=deepcopy(parent["input"]["request"])
            formatting = request["body"]["httpRequest"].pop("response_format")
            if max_whitespace is not None:
                from kei_exp.kie.extract.llm import bounded_grammar, composed_order
                request["body"]["max_whitespace"] = max_whitespace
                request["body"]["httpRequest"]["structured_outputs"] = {
                    "grammar": bounded_grammar(composed_order(formatting["json_schema"]["schema"]), max_whitespace)}
            self.lease.call("finalize_input",capture["id"],request)
        with self._lock:
            self.pending[capture["id"]]=key
            self.roles[capture["id"]]=parent["descriptor"]["role"]
            self.priorities[capture["id"]]=priority
            if parent["descriptor"].get("stage") == "discovery" and self.discovery is not None:
                self.discovery["windows"][capture["id"]] = getattr(self._lines, "value", None)
        raise NeedsCall()

    def structure(self, backend, *, record, text, schema, identity, counted, context, unit=None):
        from kei_exp.kie.extract.gliformer import NativeCounter
        counter=NativeCounter(backend,backend.info())
        key=digest(["native",record if unit is None else unit,text,schema,identity])
        manifest={"plannerVersion":1,"selectionId":self.selection["id"],
                  "sourceGeneration":self.lease.state["source"]["generation"],"units":[{"key":key}],
                  "coverage":{"primarySource":digest(text)}}
        plan=self.lease.call("publish_plan",str(uuid4()),"native:"+key,manifest)
        if plan is None:
            raise Boundary()
        capture=self.lease.call("capture_unit",str(uuid4()),key,
            {"stage":"entry","scope":digest(text),"ordinal":0,"planDigest":plan["digest"],"role":"fields"})
        if capture is None:
            raise Boundary()
        if capture["checkpoint"] is not None:
            output=capture["checkpoint"]["output"]
            return output["parsed"],Call(**output["calls"][0])
        if capture["input"] is None:
            proposed=deepcopy(schema)
            nodes={node["id"]:node for node in self.selection["schemaTree"]["schemaNodes"]}
            examples,omissions=[],[]
            for revision in capture["candidates"]:
                candidate=revision["candidate"];node=nodes.get(candidate["fieldId"])
                if node is None or candidate["meaning"]!=field_meaning(node):
                    omissions.append({"id":revision["id"],"reason":"incompatible"});continue
                amended=deepcopy(schema)
                amended["record"]["description"]+=self._guidance([*examples,candidate])
                if counter.request_tokens("",text,amended)>context:
                    omissions.append({"id":revision["id"],"reason":"budget"});continue
                examples.append(candidate);proposed=amended
            counted=counter.request_tokens("",text,proposed)
            if counted>context:
                raise ValueError("native required input exceeds captured capacity")
            request={"provider":self.lease.state["effective"]["models"]["fields"],"composer":1,
                     "tokenizer":counter.identity(),"budget":{"counted":counted,"context":context,"reserve":0},
                     "examples":examples,"omissions":omissions,"body":{"kind":"native","record":record,
                       "text":text,"schema":proposed,"identity":identity,"counted":counted,"context":context}}
            self.lease.call("finalize_input",capture["id"],request)
        with self._lock:
            self.pending[capture["id"]]=key
            self.roles[capture["id"]]="fields"
            self.priorities[capture["id"]]=0  # native calls do not send a vLLM queue priority
        raise NeedsCall()

    def _guidance(self, examples):
        nodes = {}
        def visit(items):
            for node in items:
                nodes[node["id"]] = node
                visit(node.get("children", []))
        visit(self.selection["schemaTree"]["schemaNodes"])
        projected = [{**candidate, "node": _guidance_node(candidate["node"]),
                      "value": adapt_value(candidate["node"], nodes[candidate["fieldId"]], candidate["value"])}
                     for candidate in examples]
        return ("\nResearcher correction examples (patterns only). Extract facts and Evidence solely from the target source; "
                "these examples never supply target facts or anchors.\n" + canonical(projected))

    def _feedback(self, candidates, system, user, schema, reserve, counter):
        nodes = {}
        def visit(items):
            for node in items:
                nodes[node["id"]] = node
                visit(node.get("children", []))
        visit(self.selection["schemaTree"]["schemaNodes"])
        examples, omissions = [], []
        for revision in candidates:
            candidate = revision["candidate"]
            node = nodes.get(candidate["fieldId"])
            meaning = field_meaning(node) if node else None
            if not node or candidate["meaning"] != meaning:
                omissions.append({"id": revision["id"], "reason": "incompatible"})
                continue
            proposed = [*examples, candidate]
            if counter.request_tokens(system + self._guidance(proposed), user, schema) + reserve > counter.context_tokens:
                omissions.append({"id": revision["id"], "reason": "budget"})
                continue
            examples = proposed
        return examples, omissions

    def saved_record(self, fields, scope, *, record=0, links=(), primary=(), disagreements=(), item_segments=None,
                     coverage_scopes=None, scope_index=None):
        from kei_exp.kie.extract.retained import publish_values
        if scope_index is None:
            self.scopes[record] = scope
        elif scope_index >= 0:
            self.scopes[scope_index] = scope
        record_fields = {node["id"] for node in self.selection["schemaTree"]["schemaNodes"]
                         if node.get("valueSource") is None}
        return publish_values(self.lease, fields, scope, record=record, links=links, primary=primary,
                              field_ids=record_fields, historical=self.historical, disagreements=disagreements,
                              item_segments=item_segments, coverage_scopes=coverage_scopes)
