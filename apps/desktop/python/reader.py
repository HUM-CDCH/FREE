"""Rebuild one native reading from the source and its committed model replies."""
from copy import deepcopy
import json
import sys
from dataclasses import replace
from pathlib import Path

from jsonschema import Draft202012Validator

from kei_exp.kie.extract import llm, retained
from kei_exp.kie.extract.calls import TRUNCATED_REPLY, Call
from kei_exp.kie.extract.codex import CodexCounter
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall, canonical, digest, field_meaning
from kei_exp.kie.extract.models import Router, supports_source_batch
from kei_exp.kie.extract.run import ExtractRequest, dispatch
from kei_exp.kie.extract.tokens import TokenCounter
from kei_exp.kie.passages import project
from kei_exp.pagefile import load_result

_V2_EXCLUDED_BINDING_KEYS = frozenset({
    "selectionId",
    "catalogConcurrency",
    "startPage",
    "requestDigest",
    "schemaRevisionId",
    "schema",
    "historicalSnapshot",
    "reprocessValueIds",
    "adoptedSnapshot",
    "adopted_snapshot",
    "reprocess_value_ids",
    "priorAnswers",
    "prior_answers",
    "guidance",
})


class Offline(llm.OpenAIChat):
    def complete(self, **kwargs):
        raise RuntimeError("Only captured calls may run")


class Budget(TokenCounter):
    """Reserve one token per UTF-8 byte plus message framing, entirely offline."""
    upper_bound = True

    def request_tokens(self, system, user, schema=None):
        return 256 + len(canonical([system, user, schema]).encode())


def _link_place_key(link: dict):
    """Canonical per-attempt cache key `(segment, cell, canonical(spans))` for value-mark placement."""
    if link.get("precision") == "input":
        return None
    if link.get("location"):
        loc = link["location"]
        spans = [loc.get("spans"), loc.get("alternatives")]
    elif link.get("support", "literal") == "literal" and link.get("spans"):
        spans = [link.get("spans"), link.get("alternatives")]
    else:
        return None
    return (link.get("segment"), link.get("cell"), canonical(spans))


def _normalize_guidance(raw) -> list[dict]:
    """Normalize active project correction candidates into CapturePlanner._feedback's shape."""
    if not raw:
        return []
    out: list[dict] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        if "included" in item and not item["included"]:
            continue
        if isinstance(item.get("candidate"), dict):
            candidate = item["candidate"]
            cid = item.get("id", f"g:{index}")
        else:
            candidate = item
            cid = item.get("id", f"g:{index}")
        if not isinstance(candidate.get("fieldId"), str) or not isinstance(candidate.get("node"), dict):
            continue
        if "meaning" not in candidate:
            candidate = {**candidate, "meaning": field_meaning(candidate["node"])}
        out.append({"id": cid, "candidate": candidate})
    return out


def _build_historical(adopted_snapshot, reprocess_value_ids) -> dict:
    """Build the historical_coverage payload expected by CapturePlanner and retained.py."""
    if not isinstance(adopted_snapshot, dict):
        return {}
    snap_id = str(adopted_snapshot.get("id") or f"snapshot:{adopted_snapshot.get('version', 0)}")
    values = deepcopy(adopted_snapshot.get("values") or [])
    coverage = deepcopy(adopted_snapshot.get("coverage") or {})
    return {
        "snapshot": {"id": snap_id, "values": values, "coverage": coverage},
        "manifest": {
            "coverage": {
                "snapshotId": snap_id,
                "reprocessValueIds": list(reprocess_value_ids or ()),
            },
        },
    }


def _replay_binding(inputs: dict, source_digest: str) -> str:
    """Compute the selection replay binding, preserving legacy v1 digests verbatim."""
    version = inputs.get("replayKeyVersion")
    if version is None:
        return digest([inputs, source_digest])
    if version != 2:
        raise ValueError("unsupported_reader")
    reduced = {k: v for k, v in inputs.items() if k not in _V2_EXCLUDED_BINDING_KEYS}
    if isinstance(reduced.get("options"), dict) and "start_page" in reduced["options"]:
        reduced["options"] = {k: v for k, v in reduced["options"].items() if k != "start_page"}
    return digest([reduced, source_digest])


class Publication:
    """The native retained producer writes into this round, never into the desktop archive."""

    def __init__(self, inputs, *, effective_options=None, pdf=None, passages=None, place_cache=None,
                 adopted_snapshot=None, reprocess_value_ids=()):
        self.attempt = inputs["selectionId"]
        self.pdf = pdf
        self.passages = passages
        self.place_cache = place_cache if place_cache is not None else {}
        self.historical = _build_historical(adopted_snapshot, reprocess_value_ids)
        self.records_final = False
        self.planned_units: list[dict] | None = None
        self.state = {
            "source": {"sourceRevisionId": inputs["sourceRevisionId"], "generation": inputs["generation"]},
            "selection": {"id": self.attempt, "schemaTree": inputs["schema"],
                          "schemaRevisionId": inputs["schemaRevisionId"]},
            "effective": {"options": effective_options if effective_options is not None else (inputs.get("options") or {})},
            "generation": 1,
        }
        hist_snapshot = self.historical.get("snapshot")
        self._adopted_values = (
            {v["id"]: deepcopy(v) for v in hist_snapshot["values"]} if hist_snapshot else {}
        )
        self.values = deepcopy(self._adopted_values)
        hist_cov = hist_snapshot.get("coverage", {}) if hist_snapshot else {}
        self.coverage = {
            "sourceGeneration": inputs["generation"], "recordScope": inputs["schema"]["recordScope"],
            "completedScopes": deepcopy(hist_cov.get("completedScopes") or {}),
            "completedDocumentFields": deepcopy(hist_cov.get("completedDocumentFields") or {}),
            "incompletePages": inputs["incompletePages"],
        }
        if hist_cov.get("historicalProposals"):
            self.coverage["historicalProposals"] = deepcopy(hist_cov["historicalProposals"])
        self.display_record_scopes: dict[str, object] = {}
        if isinstance(adopted_snapshot, dict):
            for k, v in (adopted_snapshot.get("recordScopes") or {}).items():
                self.display_record_scopes[str(k)] = deepcopy(v)
        if hist_snapshot and inputs["schema"].get("recordScope") == "records":
            hist_ords = retained.historical_catalog_ordinals(hist_snapshot)
            hist_scopes = retained.historical_catalog_scopes(inputs["sourceRevisionId"], hist_snapshot)
            for rid, ordinal in hist_ords.items():
                if rid in hist_scopes:
                    self.display_record_scopes.setdefault(str(ordinal), deepcopy(hist_scopes[rid]))
        if self.display_record_scopes:
            self.state["recordScopes"] = dict(self.display_record_scopes)

    def _place_unplaced(self, values: list[dict]) -> None:
        if self.pdf is None or not self.passages or not values:
            return
        to_place: list[tuple[tuple, dict]] = []
        for value in values:
            for entry in value.get("evidence", ()):
                producer = entry.get("producer")
                if not isinstance(producer, dict):
                    continue
                if "value_boxes_pt" in producer or "alternative_boxes_pt" in producer:
                    continue
                key = _link_place_key(producer)
                if key is None:
                    continue
                cloned = dict(producer)
                entry["producer"] = cloned
                if key in self.place_cache:
                    boxes, alt_boxes = self.place_cache[key]
                    if boxes is not None:
                        cloned["value_boxes_pt"] = deepcopy(boxes)
                    if alt_boxes is not None:
                        cloned["alternative_boxes_pt"] = deepcopy(alt_boxes)
                else:
                    to_place.append((key, cloned))
        if not to_place:
            return
        by_key: dict[tuple, list[dict]] = {}
        representatives: list[tuple[tuple, dict]] = []
        for key, producer in to_place:
            if key not in by_key:
                by_key[key] = [producer]
                representatives.append((key, producer))
            else:
                by_key[key].append(producer)
        from kei_exp.kie.extract.value_mark import place_links
        place_links([rep for _, rep in representatives], self.passages, self.pdf)
        for key, rep in representatives:
            boxes = rep.get("value_boxes_pt")
            alt_boxes = rep.get("alternative_boxes_pt")
            self.place_cache[key] = (
                deepcopy(boxes) if boxes is not None else None,
                deepcopy(alt_boxes) if alt_boxes is not None else None,
            )
            for peer in by_key[key][1:]:
                if boxes is not None:
                    peer["value_boxes_pt"] = deepcopy(boxes)
                if alt_boxes is not None:
                    peer["alternative_boxes_pt"] = deepcopy(alt_boxes)

    def call(self, operation, *args):
        if operation == "historical_coverage":
            return self.historical
        if operation == "read_latest_snapshot":
            return {"values": list(self.values.values()), "coverage": self.coverage}
        if operation == "stage_review_tokens":
            return None
        if operation == "publish_plan":
            stage = args[1] if len(args) >= 3 else ""
            manifest = args[-1]
            units = manifest.get("units", [])
            if self.coverage["recordScope"] == "records":
                if stage == "unified-records":
                    self.records_final = True
                    self.planned_units = [
                        {
                            "ordinal": u["ordinal"],
                            "scope": u["scope"],
                            **({"entryOrdinal": u["entryOrdinal"]} if "entryOrdinal" in u else {}),
                        }
                        for u in units
                    ]
                    self.state["recordScopes"] = {str(u["ordinal"]): u["scope"] for u in units}
                    for u in units:
                        self.display_record_scopes[str(u["ordinal"])] = u["scope"]
                elif isinstance(stage, str) and stage.startswith("unified-prefix:"):
                    if not self.records_final:
                        self.planned_units = [
                            {
                                "ordinal": u["ordinal"],
                                "scope": u["scope"],
                                **({"entryOrdinal": u["entryOrdinal"]} if "entryOrdinal" in u else {}),
                            }
                            for u in units
                        ]
                    for u in units:
                        self.display_record_scopes[str(u["ordinal"])] = u["scope"]
                    if units:
                        self.state["recordScopes"] = {str(u["ordinal"]): u["scope"] for u in units}
                elif units:
                    self.state["recordScopes"] = {str(u["ordinal"]): u["scope"] for u in units}
                    for u in units:
                        self.display_record_scopes[str(u["ordinal"])] = u["scope"]
            return {"digest": digest(manifest), "units": units}
        if operation != "publish_snapshot":
            raise ValueError("unexpected_publication")
        _, _, values, coverage = args
        self._place_unplaced(values)
        if "finalizedAttempt" in coverage:
            self.values = deepcopy(self._adopted_values)
        for value in values:
            self.values[value["id"]] = value
        for key in ("completedScopes", "completedDocumentFields"):
            self.coverage[key].update(coverage.get(key, {}))
        if coverage.get("historicalProposals"):
            self.coverage.setdefault("historicalProposals", {}).update(coverage["historicalProposals"])

    def snapshot(self, result, *, planner_scopes=None):
        complete = result is not None and retained.processing_complete(result) and not self.coverage["incompletePages"]
        if result is not None:
            if planner_scopes is not None and self.coverage["recordScope"] == "records":
                self.state["recordScopes"] = {str(k): v for k, v in planner_scopes.items()}
            retained.publish_final(self, result)
            self.coverage["diagnostics"] = {k: result[k] for k in ("strategy", "issues", "proposed") if k in result}
        self.coverage.update(processingComplete=complete, incomplete=not complete)
        values = list(self.values.values())
        scopes = dict(self.display_record_scopes or self.state.get("recordScopes", {}))
        if self.coverage["recordScope"] == "document" and (values or result is not None):
            scopes = {"0": "document"}
        max_index = max(
            [int(k) for k in scopes if str(k).isdigit()]
            + [
                value["path"][1]
                for value in values
                if value.get("lineage") != ["native-empty-reconciled"]
                and not value["node"].get("valueSource")
                and isinstance(value.get("path"), list)
                and len(value["path"]) >= 2
                and isinstance(value["path"][1], int)
            ],
            default=-1,
        )
        record_count = max(len(scopes), max_index + 1) if max_index >= 0 else len(scopes)
        records = [{} for _ in range(record_count)]
        for value in values:
            if value.get("lineage") == ["native-empty-reconciled"]:
                continue
            path = value.get("path")
            if not isinstance(path, list) or len(path) < 3:
                continue
            _, index, name = path[0], path[1], path[2]
            if value["node"].get("valueSource"):
                targets = records
            elif isinstance(index, int) and 0 <= index < len(records):
                targets = [records[index]]
            else:
                continue
            for record in targets:
                record[name] = value["modelValue"]
        return {"values": values, "records": records, "recordScopes": scopes, "coverage": self.coverage}


class Replay(CapturePlanner):
    def __init__(self, inputs, source_digest, answered, *, effective_options=None, pdf=None, passages=None,
                 place_cache=None, adopted_snapshot=None, reprocess_value_ids=(), guidance=(), unit_cache=None):
        super().__init__(Publication(
            inputs,
            effective_options=effective_options,
            pdf=pdf,
            passages=passages,
            place_cache=place_cache,
            adopted_snapshot=adopted_snapshot,
            reprocess_value_ids=reprocess_value_ids,
        ))
        self.binding = _replay_binding(inputs, source_digest)
        self.answered = answered
        self.guidance = _normalize_guidance(guidance)
        self.unit_cache = unit_cache if unit_cache is not None else {}
        self.rejected = set()
        self.truncated = []
        self.reading_records: set[int] = set()
        self.budget = (CodexCounter(inputs["model"], inputs["contextTokens"])
                       if inputs["target"]["provider"] == "codex-cli" else
                       Budget("desktop-json-bytes-v1", inputs["model"], inputs["contextTokens"]))

    def complete(self, chat, *, stage, record, system, user, schema, max_tokens=None, counter=None,
                 minimum_reply_tokens=None, unit=None, page=None, source_only=False):
        counter = counter or self.budget
        base_counted = counter.request_tokens(system, user, schema)
        base_available = counter.context_tokens - base_counted
        limit = min(chat.max_tokens, max_tokens or chat.max_tokens)
        min_reply = min(limit, minimum_reply_tokens or limit)
        if base_available < min_reply:
            raise ValueError("context_exceeded")
        base_request = {
            "stage": stage,
            "system": system,
            "user": user,
            "schema": schema,
            "max_tokens": min(limit, base_available),
        }
        # Two-level unit -> finalized-request caching (`durable.py:279`):
        # unit_key identifies the unit BEFORE adding guidance, so later corrections never
        # invalidate already-answered calls.
        unit_key = digest([self.binding, record if unit is None else unit, source_only, base_request])
        cached = self.unit_cache.get(unit_key)
        if unit_key in self.answered:
            reply = self.answered[unit_key]
            counted = cached["counted"] if cached is not None else base_counted
            max_out = cached["request"]["max_tokens"] if cached is not None else base_request["max_tokens"]
            guided_replay = cached is not None or (
                bool(self.guidance) and stage != "discovery" and not source_only
            )
            try:
                if not isinstance(reply, dict):
                    raise TypeError()
                used, sent = reply["inputTokens"], reply["outputTokens"]
                if type(used) is not int or type(sent) is not int or used < 0 or sent < 0:
                    raise ValueError()
                if cached is not None or not guided_replay:
                    if used > counter.context_tokens - max_out or sent > max_out:
                        raise ValueError()
                else:
                    if sent > max_out or used + sent > counter.context_tokens:
                        raise ValueError()
                    max_out = min(max_out, counter.context_tokens - used)
                finish = reply.get("finish")
                if finish == "length":
                    if reply.get("text") != "":
                        raise ValueError()
                    sig = (stage, record, used, sent, counted, counter.context_tokens, max_out)
                    self.truncated.append((unit_key, sig))
                    return None, [Call(stage, record, used, sent, 0, "length", False, TRUNCATED_REPLY,
                                       counted, counter.context_tokens, max_out)]
                if finish is not None:
                    raise ValueError()
                parsed = llm.parse_json(reply["text"])
                if not Draft202012Validator(schema).is_valid(parsed):
                    raise ValueError()
            except (KeyError, TypeError, ValueError, RecursionError):
                # Leave this call pending so the native reader can still publish its peers.
                self.rejected.add(unit_key)
            else:
                return parsed, [Call(stage, record, used, sent, 0, "stop", True, None, counted, counter.context_tokens,
                                     max_out)]

        if cached is not None:
            final_request = cached["request"]
        elif self.guidance and stage != "discovery" and not source_only:
            examples, _ = self._feedback(self.guidance, system, user, schema, min_reply, counter)
            if examples:
                guided_system = system + self._guidance(examples)
                final_counted = counter.request_tokens(guided_system, user, schema)
                final_available = counter.context_tokens - final_counted
                final_request = {
                    "stage": stage,
                    "system": guided_system,
                    "user": user,
                    "schema": schema,
                    "max_tokens": min(limit, final_available),
                }
            else:
                final_counted = base_counted
                final_request = base_request
            self.unit_cache[unit_key] = {"request": final_request, "counted": final_counted}
        else:
            final_request = base_request
            self.unit_cache[unit_key] = {"request": final_request, "counted": base_counted}

        self.pending[unit_key] = {"key": unit_key, **final_request}
        if type(record) is int:
            self.reading_records.add(record)
        if stage == "discovery" and self.discovery is not None:
            self.discovery["windows"][unit_key] = getattr(self._lines, "value", None)
        raise NeedsCall()


def _resolve_optional(explicit, inputs: dict, *keys, default=None):
    if explicit is not None:
        return explicit
    for key in keys:
        if key in inputs and inputs[key] is not None:
            return inputs[key]
    return default


def step(inputs: dict, directory: Path, answered: dict, pdf: Path | None = None, fresh=(), *,
         adopted_snapshot=None, reprocess_value_ids=None, prior_answers=None, guidance=None,
         place_cache=None, unit_cache=None) -> dict:
    limit, context = inputs["maxTokens"], inputs["contextTokens"]
    if type(limit) is not int or type(context) is not int or not 0 < limit < context:
        raise ValueError("invalid_budget")
    effective_options = dict(inputs["options"])
    if "start_page" not in effective_options and inputs.get("startPage") is not None:
        start_page = inputs["startPage"]
        if type(start_page) is not int or start_page < 1:
            raise ValueError("invalid_budget")
        effective_options["start_page"] = start_page
    request = ExtractRequest(schema=inputs["schema"], options=effective_options)
    if not request.schema_.record_scope or request.options.strategy.upper() != inputs["strategy"]:
        raise ValueError("record_scope_mismatch")
    article, catalog = request.options.article, request.options.unified
    if ((article and (not supports_source_batch(article) or article.reading != "source_spans"
                      or article.document_overflow != "batches"
                      or article.batches_version not in (None, 2)))
            or (catalog and catalog.entry_version not in (12, 13))):
        raise ValueError("unsupported_reader")
    loaded = load_result(directory / "result", source_sha256=inputs["sourceSha256"])
    manifest = loaded.manifest
    missing = sorted(page for page, data in manifest.pages.items() if not data.complete)
    if (manifest.generation != inputs["generation"] or inputs["sourceDigest"] != manifest.digest
            or missing != inputs["incompletePages"] or any(type(n) is not int for n in inputs["incompletePages"])
            or len(loaded.pages) != manifest.page_count or (manifest.status == "success") != (not missing)):
        raise ValueError("stale_source")

    raw_adopted = _resolve_optional(adopted_snapshot, inputs, "adopted_snapshot", "adoptedSnapshot", "historicalSnapshot")
    if not isinstance(raw_adopted, dict):
        raw_adopted = None
    raw_reprocess = _resolve_optional(reprocess_value_ids, inputs, "reprocess_value_ids", "reprocessValueIds", default=())
    raw_prior = _resolve_optional(prior_answers, inputs, "prior_answers", "priorAnswers", default={})
    raw_guidance = _resolve_optional(guidance, inputs, "guidance", default=())
    effective_answers = {**(raw_prior if isinstance(raw_prior, dict) else {}), **answered}

    raw_evidence = replace(project(directory, loaded), source_name=inputs["sourceName"])
    replay = Replay(
        inputs,
        manifest.digest,
        effective_answers,
        effective_options=effective_options,
        pdf=pdf,
        passages=raw_evidence.passages,
        place_cache=place_cache,
        adopted_snapshot=raw_adopted,
        reprocess_value_ids=raw_reprocess,
        guidance=raw_guidance,
        unit_cache=unit_cache,
    )
    evidence = replay.filter_evidence(raw_evidence)
    chat = Offline(url="", model=inputs["model"], max_tokens=limit)
    router = Router(chat, chat, runtime=replay)
    if not evidence.passages and replay.historical.get("snapshot"):
        outstanding_doc, _ = retained.document_inputs(router, request.schema_)
        if not outstanding_doc.document_nodes and not retained.has_outstanding_filename_nodes(
            router, request.schema_, evidence.source_name,
        ):
            result = {"records": [], "completeness": {"processing": True}}
        else:
            try:
                result = dispatch(None, evidence, request, router,
                                  counter=dict.fromkeys(router.models, replay.budget))
            except NeedsCall:
                if not replay.pending:
                    raise ValueError("missing_call") from None
                result = None
    else:
        try:
            result = dispatch(None, evidence, request, router,
                              counter=dict.fromkeys(router.models, replay.budget))
        except NeedsCall:
            if not replay.pending:
                raise ValueError("missing_call") from None
            result = None
    if replay.rejected and (not replay.rejected.issubset(fresh) or len(replay.rejected) == len(fresh)):
        raise ValueError("invalid_answer")
    unrecovered = []
    if result is not None and not retained.processing_complete(result) and replay.truncated:
        seen_counts: dict[tuple, int] = {}
        for _, sig in replay.truncated:
            seen_counts[sig] = seen_counts.get(sig, 0) + 1
        recovered_counts: dict[tuple, int] = {}
        for call in result.get("calls", ()):
            if call.get("finish") == "length" and not call.get("ok") and call.get("recovered"):
                sig = (call.get("stage"), call.get("record"), call.get("input_tokens"),
                       call.get("output_tokens"), call.get("counted_input_tokens"),
                       call.get("context_tokens"), call.get("max_output_tokens"))
                recovered_counts[sig] = recovered_counts.get(sig, 0) + 1
        for key, sig in replay.truncated:
            if recovered_counts.get(sig, 0) < seen_counts[sig] and key in answered and key not in unrecovered:
                unrecovered.append(key)
    discovery = (
        {"found": replay.discovery["found"]}
        if result is None and replay.discovery is not None
        else None
    )
    return {
        "pending": list(replay.pending.values()),
        "done": result is not None,
        "rejected": sorted(replay.rejected),
        "truncated": unrecovered,
        "discovery": discovery,
        "reading": sorted(replay.reading_records) if result is None else [],
        "recordsFinal": bool(replay.lease.records_final or result is not None),
        **({"plannedUnits": replay.lease.planned_units} if replay.lease.planned_units is not None else {}),
        "snapshot": replay.lease.snapshot(result, planner_scopes=replay.scopes),
    }


if __name__ == "__main__":
    # One short-lived pipe per attempt. The caller owns all provider I/O and commits.
    try:
        job = json.loads(sys.stdin.buffer.readline())
        inputs = job["inputs"]
        settings = inputs["target"]
        inputs.update(maxTokens=settings["maxTokens"], contextTokens=settings["contextTokens"])
        answers = job["answers"]
        adopted_snapshot = job.get("adopted_snapshot", job.get("adoptedSnapshot"))
        reprocess_value_ids = job.get("reprocess_value_ids", job.get("reprocessValueIds"))
        prior_answers = job.get("prior_answers", job.get("priorAnswers"))
        guidance = job.get("guidance")
        place_cache: dict = {}
        unit_cache: dict = {}
        replies = {}
        while True:
            state = step(
                inputs,
                Path(job["directory"]),
                answers,
                Path(job["pdf"]) if job.get("pdf") else None,
                replies,
                adopted_snapshot=adopted_snapshot,
                reprocess_value_ids=reprocess_value_ids,
                prior_answers=prior_answers,
                guidance=guidance,
                place_cache=place_cache,
                unit_cache=unit_cache,
            )
            print(json.dumps(state, allow_nan=False, separators=(",", ":")), flush=True)
            line = sys.stdin.buffer.readline()
            if not line or state["done"]:
                break
            replies = json.loads(line)
            if not replies or not replies.keys() <= {p["key"] for p in state["pending"]}:
                raise ValueError("unexpected_reply")
            answers.update(replies)
    except Exception as error:
        allowed = {"invalid_answer", "invalid_budget", "context_exceeded", "stale_source"}
        print(json.dumps({"error": str(error) if str(error) in allowed else "reader_failed"}), flush=True)
        sys.exit(1)
