"""Rebuild one native reading from the source and its committed model replies."""
from base64 import b64encode
from copy import deepcopy
from hashlib import file_digest
from itertools import chain
import json
import sys
import time
from dataclasses import asdict, replace
from pathlib import Path

from jsonschema import Draft202012Validator

from kei_exp.kie.extract import llm, retained, tokens
from kei_exp.kie.extract.calls import MAX_WHITESPACE, TRUNCATED_REPLY, WHITESPACE_LOOP, Call
from kei_exp.kie.extract.claude_code import ClaudeCodeCounter
from kei_exp.kie.extract.codex import CodexCounter
from kei_exp.kie.extract.durable import (
    CapturePlanner, NeedsCall, canonical, digest, field_meaning, validate_call_budget, vision_image_reserve,
)
from kei_exp.kie.extract.models import ROLE, Router, admitted_article, supports_source_batch
from kei_exp.kie.extract.run import PDF_READER, ExtractRequest, dispatch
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
    "cleanRestart",
    "cleanRestartAfterVersion",
})

_V3_EXCLUDED_BINDING_KEYS = _V2_EXCLUDED_BINDING_KEYS | frozenset({
    "nuExtractVersion",  # Native Fields have a distinct unit key. Keep Reasoning reusable.
    "target",
    "reasoningTarget",
    "model",
    "reasoningModel",
    "maxTokens",
    "contextTokens",
})


class Offline(llm.OpenAIChat):
    def complete(self, **kwargs):
        raise RuntimeError("Only captured calls may run")


class OfflineNuExtract(llm.NuExtractChat):
    def complete(self, **kwargs):
        raise RuntimeError("Only captured calls may run")


def _nuextract(spec: dict) -> bool:
    return spec["provider"] == "vllm" and "nuextract" in spec["model"].lower()


class Budget(TokenCounter):
    """Reserve one token per UTF-8 byte plus message framing, entirely offline."""
    upper_bound = True

    def request_tokens(self, system, user, schema=None):
        return 256 + len(canonical([system, user, schema]).encode())


class _CountingInterrupted(Exception):
    """The writer stopped preflight. It may still need the previous round's paid replies."""


def _count_via_writer(body: dict):
    print(json.dumps({"tokenize": body}, allow_nan=False, separators=(",", ":")), flush=True)
    response = json.loads(sys.stdin.buffer.readline())
    if isinstance(response, dict) and response.get("interrupted"):
        raise _CountingInterrupted()
    return response


class ServedCounter(TokenCounter):
    """Reuse the shared bounded, attempt-local count cache. Only the writer does I/O."""

    def __init__(self, role, spec, identity, probe, send):
        context = min(spec["contextTokens"], probe["context"])
        if context <= spec["maxTokens"]:
            raise ValueError("invalid_budget")
        super().__init__(tokens.SOURCE, spec["model"], context, _chat=self,
                         _serving=bytes.fromhex(digest([identity, probe["fingerprint"]])))
        self.role = role
        self.served_context = probe["context"]
        self.send = send

    def tokenize_body(self, *, system, user, schema=None):
        return {"role": self.role, "probe": False, "system": system, "user": user, "schema": schema}

    def _post(self, body):
        result = self.send(body)
        if (not isinstance(result, dict) or result.get("context") != self.served_context
                or type(result.get("count")) is not int or result["count"] < 1):
            raise ValueError("invalid_budget")
        return result


def _served_counters(inputs, history, send=_count_via_writer):
    """Pin each role's probe in the checkpoint. A legacy byte-budget replay must stay byte-budgeted."""
    if inputs.get("replayKeyVersion") != 3:
        return {}, {}
    fields, reasoning, dual = _resolve_role_targets(inputs)
    specs = {"fields": fields, **({"reasoning": reasoning} if dual else {})}
    counters, pins = {}, {}
    for role, spec in specs.items():
        if spec["provider"] != "vllm":
            continue
        target = inputs["target" if role == "fields" else "reasoningTarget"]
        identity = digest(_normalize_binding_target(target))
        if role == "fields" and inputs.get("nuExtractVersion") == 1:
            identity = digest(["nuextract-v1", identity])
        previous = set()
        for answers in history:
            for answer in (answers or {}).values():
                budget = (answer.get("request") or {}).get("budget") or {}
                tokenizers = budget.get("tokenizers") or {} if isinstance(budget, dict) else {}
                if isinstance(tokenizers, dict) and identity in tokenizers:
                    previous.add(tokenizers[identity])
        if any(history) and not previous:
            continue
        probe = send({"role": role, "probe": True, "system": tokens.PROBE_SYSTEM,
                      "user": tokens.PROBE_USER, "schema": tokens.PROBE_SCHEMA})
        if probe is None and not previous:
            continue
        if (not isinstance(probe, dict) or type(probe.get("context")) is not int
                or not isinstance(probe.get("fingerprint"), str) or len(probe["fingerprint"]) != 64
                or previous and previous != {probe["fingerprint"]}):
            raise ValueError("invalid_budget")
        pins[identity] = probe["fingerprint"]
        counters[role] = ServedCounter(role, spec, identity, probe, send)
    if not dual and "fields" in counters:
        counters["reasoning"] = counters["fields"]
    return counters, pins


def _drain_counting(state, replies):
    """Retain valid paid replies against their actual schemas, leaving the snapshot incomplete."""
    pending = {call["key"]: call for call in state["pending"]}
    rejected = []
    for key, reply in replies.items():
        if reply.get("finish") == "length":
            continue
        try:
            if Draft202012Validator(pending[key]["schema"]).is_valid(llm.parse_json(reply["text"])):
                continue
        except (KeyError, TypeError, ValueError, RecursionError):
            pass
        rejected.append(key)
    if len(rejected) == len(replies):
        raise ValueError("invalid_answer")
    return {"snapshot": state["snapshot"], "pending": [pending[key] for key in rejected],
            "rejected": rejected, "done": not rejected}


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


def _normalize_guidance(raw, *, include_id=False) -> list[dict]:
    """Normalize active project correction candidates into CapturePlanner._feedback's shape."""
    if not raw:
        return []
    out: list[dict] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        if "included" in item and not item["included"]:
            continue
        candidate = item["candidate"] if isinstance(item.get("candidate"), dict) else item
        cid = item.get("id", f"g:{index}")
        if not isinstance(candidate.get("fieldId"), str) or not isinstance(candidate.get("node"), dict):
            continue
        if include_id and "id" not in candidate:
            candidate = {**candidate, "id": cid}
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
    snapshot = {"id": snap_id, "values": values, "coverage": coverage}
    # A paid Catalog prefix has positions before it has completed coverage.
    if isinstance(adopted_snapshot.get("recordScopes"), dict):
        snapshot["recordScopes"] = deepcopy(adopted_snapshot["recordScopes"])
    return {
        "snapshot": snapshot,
        "manifest": {
            "coverage": {
                "snapshotId": snap_id,
                "reprocessValueIds": list(reprocess_value_ids or ()),
            },
        },
    }


def _normalize_binding_target(
    target_obj: dict,
    *,
    fallback_model=None,
    fallback_context=None,
    fallback_max=None,
) -> dict:
    """Normalize one target descriptor for replay binding and equality checks (excluding cosmetic `name`)."""
    normalized = {k: v for k, v in target_obj.items() if k != "name"}
    if "model" not in normalized and fallback_model is not None:
        normalized["model"] = fallback_model
    if "contextTokens" not in normalized and fallback_context is not None:
        normalized["contextTokens"] = fallback_context
    if "maxTokens" not in normalized and fallback_max is not None:
        normalized["maxTokens"] = fallback_max
    return normalized


def _resolve_target_spec(
    raw_target,
    *,
    fallback_model=None,
    fallback_context=None,
    fallback_max=None,
) -> dict:
    """Validate and extract `{provider, model, contextTokens, maxTokens}` for one role target."""
    if not isinstance(raw_target, dict):
        raise ValueError("invalid_budget")
    provider = raw_target.get("provider")
    model = raw_target["model"] if "model" in raw_target else fallback_model
    context = raw_target["contextTokens"] if "contextTokens" in raw_target else fallback_context
    limit = raw_target["maxTokens"] if "maxTokens" in raw_target else fallback_max
    if (
        not isinstance(provider, str) or not provider
        or not isinstance(model, str) or not model
        or type(limit) is not int or type(context) is not int
        or not 0 < limit < context
    ):
        raise ValueError("invalid_budget")
    return {
        "provider": provider,
        "model": model,
        "contextTokens": context,
        "maxTokens": limit,
    }


def _resolve_role_targets(inputs: dict) -> tuple[dict, dict, bool]:
    """Resolve and validate `(fields_spec, reasoning_spec, is_dual_target)` from `inputs`."""
    raw_fields = inputs.get("target")
    if not isinstance(raw_fields, dict):
        raise ValueError("invalid_budget")
    has_top_limit = "maxTokens" in inputs
    has_top_context = "contextTokens" in inputs
    top_limit = inputs.get("maxTokens") if has_top_limit else None
    top_context = inputs.get("contextTokens") if has_top_context else None
    if has_top_limit and (type(top_limit) is not int or top_limit <= 0):
        raise ValueError("invalid_budget")
    if has_top_context and (type(top_context) is not int or top_context <= 0):
        raise ValueError("invalid_budget")
    if has_top_limit and has_top_context and not 0 < top_limit < top_context:
        raise ValueError("invalid_budget")
    fields_spec = _resolve_target_spec(
        raw_fields,
        fallback_model=inputs.get("model"),
        fallback_context=top_context,
        fallback_max=top_limit,
    )
    raw_reasoning = inputs.get("reasoningTarget")
    reasoning_spec = fields_spec if raw_reasoning is None else _resolve_target_spec(raw_reasoning)
    if _nuextract(reasoning_spec):
        raise ValueError("reasoning_model_required")
    if raw_reasoning is None:
        return fields_spec, fields_spec, False
    fields_identity = _normalize_binding_target(
        raw_fields,
        fallback_model=inputs.get("model"),
        fallback_context=top_context,
        fallback_max=top_limit,
    )
    reasoning_identity = _normalize_binding_target(raw_reasoning)
    if reasoning_identity == fields_identity:
        return fields_spec, fields_spec, False
    return fields_spec, reasoning_spec, True


def _offline_target(spec: dict, vision: bool, *, native=False):
    kind = OfflineNuExtract if native else Offline
    chat = kind(url="", model=spec["model"], max_tokens=spec["maxTokens"])
    if vision and spec["provider"] not in ("codex-cli", "claude-code"):
        # HTTP counts the schema in the system message and the structured-output
        # constraint. CLI calls retain their own framing and schema counters.
        # All three counters add the page reserve separately in _vision_budget.
        chat.context_tokens = spec["contextTokens"]
        return chat, tokens.CompatibleCounter(chat)
    return chat, _make_budget(spec)


def _make_budget(spec: dict):
    provider, model, context = spec["provider"], spec["model"], spec["contextTokens"]
    if provider == "codex-cli":
        return CodexCounter(model, context)
    if provider == "claude-code":
        return ClaudeCodeCounter(model, context)
    return Budget("desktop-json-bytes-v1", model, context)


def _replay_binding(inputs: dict, source_digest: str, role: str | None = None) -> str:
    """Compute the selection replay binding, preserving legacy v1 through v3 digests verbatim."""
    version = inputs.get("replayKeyVersion")
    if (version == 4) != ((inputs.get("options") or {}).get("reader") == PDF_READER):
        raise ValueError("unsupported_reader")
    if version is None:
        return digest([inputs, source_digest])
    if type(version) is not int or version not in (2, 3, 4):
        raise ValueError("unsupported_reader")
    if version == 2:
        reduced = {k: v for k, v in inputs.items() if k not in _V2_EXCLUDED_BINDING_KEYS}
        if isinstance(reduced.get("options"), dict) and "start_page" in reduced["options"]:
            reduced["options"] = {k: v for k, v in reduced["options"].items() if k != "start_page"}
        return digest([reduced, source_digest])
    if role is not None and role not in ("fields", "reasoning"):
        raise ValueError("unsupported_reader")
    reduced = {k: v for k, v in inputs.items() if k not in _V3_EXCLUDED_BINDING_KEYS}
    if isinstance(reduced.get("options"), dict) and "start_page" in reduced["options"]:
        reduced["options"] = {k: v for k, v in reduced["options"].items() if k != "start_page"}
    raw_fields = inputs.get("target")
    if not isinstance(raw_fields, dict):
        raise ValueError("invalid_budget")
    fields_norm = _normalize_binding_target(
        raw_fields,
        fallback_model=inputs.get("model"),
        fallback_context=inputs.get("contextTokens"),
        fallback_max=inputs.get("maxTokens"),
    )
    raw_reasoning = inputs.get("reasoningTarget")
    if raw_reasoning is None:
        reasoning_norm = fields_norm
    elif isinstance(raw_reasoning, dict):
        reasoning_norm = _normalize_binding_target(raw_reasoning)
    else:
        raise ValueError("invalid_budget")
    if role == "fields":
        return digest([reduced, source_digest, {"role": "fields", "target": fields_norm}])
    if role == "reasoning":
        return digest([reduced, source_digest, {"role": "reasoning", "target": reasoning_norm}])
    return digest([reduced, source_digest, {"fields": fields_norm, "reasoning": reasoning_norm}])


def _is_local_codex_target(target_variant: dict) -> bool:
    """Whether `target_variant` identifies the local Codex CLI destination."""
    if target_variant.get("provider") not in ("codex-cli", "codex"):
        return False
    base_url = target_variant.get("baseUrl")
    return base_url is None or base_url == "" or base_url == "codex://local"


def _legacy_codex_target_variants(target_variant: dict) -> list[dict]:
    """Generate verified legacy `provider: 'codex'` target variants for the local Codex destination."""
    if not _is_local_codex_target(target_variant):
        return []
    without_base_url = {k: v for k, v in target_variant.items() if k != "baseUrl"}
    candidates = (
        {**target_variant, "provider": "codex"},
        {**without_base_url, "provider": "codex", "baseUrl": "codex://local"},
        {**without_base_url, "provider": "codex"},
        {**without_base_url, "provider": "codex", "baseUrl": ""},
        {**without_base_url, "provider": "codex", "baseUrl": None},
    )
    variants: list[dict] = []
    for candidate in candidates:
        if candidate != target_variant and candidate not in variants:
            variants.append(candidate)
    return variants


def _legacy_v2_replay_bindings(inputs: dict, source_digest: str, role: str) -> tuple[str, ...]:
    """Compute verified legacy v2 binding digest(s) that a single-target v2 job for `role` would have produced."""
    version = inputs.get("replayKeyVersion")
    if type(version) is not int or version != 3:
        return ()
    if role not in ("fields", "reasoning"):
        raise ValueError("unsupported_reader")
    raw_fields = inputs.get("target")
    if not isinstance(raw_fields, dict):
        raise ValueError("invalid_budget")
    fields_spec = _resolve_target_spec(
        raw_fields,
        fallback_model=inputs.get("model"),
        fallback_context=inputs.get("contextTokens"),
        fallback_max=inputs.get("maxTokens"),
    )
    fields_norm = _normalize_binding_target(
        raw_fields,
        fallback_model=fields_spec["model"],
        fallback_context=fields_spec["contextTokens"],
        fallback_max=fields_spec["maxTokens"],
    )
    raw_reasoning = inputs.get("reasoningTarget")
    if role == "fields" or raw_reasoning is None:
        raw_target = raw_fields
        spec = fields_spec
        norm_target = fields_norm
    elif isinstance(raw_reasoning, dict):
        raw_target = raw_reasoning
        spec = _resolve_target_spec(raw_reasoning)
        norm_target = _normalize_binding_target(raw_reasoning)
    else:
        raise ValueError("invalid_budget")

    base_reduced = {k: v for k, v in inputs.items() if k not in _V3_EXCLUDED_BINDING_KEYS}
    if isinstance(base_reduced.get("options"), dict) and "start_page" in base_reduced["options"]:
        base_reduced["options"] = {k: v for k, v in base_reduced["options"].items() if k != "start_page"}
    base_reduced["replayKeyVersion"] = 2

    base_variants: list[dict] = [dict(raw_target)]
    if norm_target not in base_variants:
        base_variants.append(norm_target)
    if role == "reasoning" and raw_reasoning is not None and norm_target == fields_norm:
        raw_fields_copy = dict(raw_fields)
        if raw_fields_copy not in base_variants:
            base_variants.append(raw_fields_copy)

    target_variants: list[dict] = list(base_variants)
    for variant in base_variants:
        for legacy_variant in _legacy_codex_target_variants(variant):
            if legacy_variant not in target_variants:
                target_variants.append(legacy_variant)

    prefer_top_budget = "maxTokens" in inputs or "contextTokens" in inputs
    bindings: list[str] = []
    for target_variant in target_variants:
        # Canonical v2 shape produced by `reader.py __main__` (which copies target's
        # `maxTokens`/`contextTokens` to top-level `inputs`) and direct fixtures with top-level budget.
        with_top = {
            **base_reduced,
            "target": target_variant,
            "model": spec["model"],
            "maxTokens": spec["maxTokens"],
            "contextTokens": spec["contextTokens"],
        }
        d_with_top = digest([with_top, source_digest])
        # Direct `step()` legacy v2 shape without top-level `maxTokens`/`contextTokens`, allowed only
        # when `target_variant` itself binds `model`, `maxTokens`, and `contextTokens`.
        d_without_top: str | None = None
        if (
            "model" in target_variant
            and "maxTokens" in target_variant
            and "contextTokens" in target_variant
        ):
            without_top = {
                **base_reduced,
                "target": target_variant,
                "model": spec["model"],
            }
            d_without_top = digest([without_top, source_digest])
        ordered = (d_with_top, d_without_top) if prefer_top_budget else (d_without_top, d_with_top)
        for candidate in ordered:
            if candidate is not None and candidate not in bindings:
                bindings.append(candidate)
    return tuple(bindings)


def _captured_reading(answer, reply, unit_key, stage, target, cached=None):
    """Only transport-verified spans from the calibrated model may enter native lineage."""
    from kei_exp.kie.extract import token_lineage

    tokens = reply.get("reviewTokens")
    if (not isinstance(tokens, list) or not tokens or stage not in token_lineage.STAGES
            or target["provider"] not in ("vllm", "openai-compatible")
            or target["model"] != token_lineage.MODEL or not isinstance(answer, dict)):
        return answer
    try:
        # Subsequent planning rounds replay the same immutable reply object.
        # Cache the compact scalar bindings, never the transient list of bytes.
        if cached is not None and cached.get("reviewReply") is reply:
            return token_lineage.CapturedAnswer(answer, unit_key, cached["reviewScores"],
                                                reply.get("promptDigest", unit_key))
        # The transport verified the original bytes. Store only widths and chosen
        # probabilities beside the existing immutable text, never alternative tokens.
        payload = reply["text"].encode("utf-8")
        offset, content = 0, []
        for width, probability in tokens:
            if type(width) is not int or width < 1 or offset + width > len(payload):
                return answer
            content.append({"bytes": list(payload[offset:offset + width]), "logprob": probability})
            offset += width
        if offset != len(payload):
            return answer
        scores = token_lineage.capture_scores(reply["text"], content)
        scores["responseDigest"] = token_lineage.source_digest([reply["text"], tokens])
        if cached is not None:
            cached.update(reviewReply=reply, reviewScores=scores)
        return token_lineage.CapturedAnswer(answer, unit_key, scores, reply.get("promptDigest", unit_key))
    except (TypeError, ValueError, OverflowError, RecursionError):
        return answer


def _review_kinds(review):
    from collections import Counter
    from kei_exp.review_signals import assessment, embedding

    populations = Counter(s.field for s in assessment.occurrences(review["values"]) if s.field is not None)
    kinds = []
    if any(n >= embedding.MINIMUM_POPULATION for n in populations.values()):
        kinds.append("embedding")
    if review["strategy"] == "CATALOG" and any(v.get("evidence") for v in review["values"]):
        kinds.append("support")
    return kinds


def _review_checks(review, directories):
    """Run on a completed immutable cut. Never resolve weights from the hub or ambient cache."""
    from kei_exp.review_signals import assessment, embedding, support

    def verified(kind):
        path = directories.get(kind)
        if isinstance(path, str) and Path(path).is_absolute() and Path(path).is_dir():
            return Path(path)
        return None

    def encode(texts):
        directory = verified("embedding")
        if directory is None:
            return {}
        try:
            return embedding._encode(texts, directory=directory)
        except Exception:
            return {}

    checks = {}
    for entry in assessment.assess(review, encode=encode):
        check = checks.setdefault(entry["valueId"], {"protocol": 2, "judgments": []})
        check["judgments"].append({k: entry[k] for k in ("path", "technique", "status", "label", "reason")
                                   if k in entry})
    if review["strategy"] == "CATALOG":
        directory = verified("support")
        try:
            judged = support.assess_support(
                review["values"], review["evidence"] if directory else None,
                score=lambda pairs: support._scores(pairs, directory=directory),
            )
        except Exception:
            judged = support.assess_support(review["values"], None)
        for key, result in judged.items():
            checks[key]["support"] = result
    return checks


class Publication:
    """The native retained producer writes into this round, never into the desktop archive."""

    def __init__(self, inputs, *, effective_options=None, pdf=None, passages=None, place_cache=None,
                 adopted_snapshot=None, reprocess_value_ids=()):
        self.attempt = inputs["selectionId"]
        self.token_signals = []
        self._source_revision = inputs["sourceRevisionId"]
        self.pdf = pdf
        self.passages = passages
        self.place_cache = place_cache if place_cache is not None else {}
        self.scan_deadline = None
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
            # A failed layout/OCR conversion does not imply a failed PDF window.
            "incompletePages": [] if inputs.get("replayKeyVersion") == 4 else inputs["incompletePages"],
        }
        if hist_cov.get("historicalProposals"):
            self.coverage["historicalProposals"] = deepcopy(hist_cov["historicalProposals"])
        adopted_scopes = (hist_snapshot or {}).get("recordScopes", {})
        self._adopted_gap_scopes: dict[str, object] = {
            str(k): deepcopy(v) for k, v in adopted_scopes.items() if v is not None
        }
        self._retained_by_rid: dict[str, tuple[int, object]] = {}
        self._retained_record_scopes: dict[str, object] = {}
        if hist_snapshot and inputs["schema"].get("recordScope") == "records":
            hist_ords = retained.historical_catalog_ordinals(hist_snapshot)
            hist_scopes = retained.historical_catalog_scopes(self._source_revision, hist_snapshot)
            adopted_by_rid = {
                retained.record_identity(self._source_revision, sc): sc
                for sc in adopted_scopes.values()
                if sc is not None
            }
            for rid, ordinal in hist_ords.items():
                scope = hist_scopes.get(rid)
                if scope is None:
                    scope = adopted_by_rid.get(rid)
                if scope is not None:
                    copied = deepcopy(scope)
                    self._retained_by_rid[rid] = (ordinal, copied)
                    self._retained_record_scopes[str(ordinal)] = copied
        self.display_record_scopes: dict[str, object] = deepcopy(self._retained_record_scopes)
        if self.display_record_scopes:
            self.state["recordScopes"] = deepcopy(self.display_record_scopes)

    def reconcile_catalog_display_units(self, scopes: list) -> list[tuple[int, object, int | None]]:
        """Reconcile current-attempt Catalog entry scopes against retained historical records
        without overwriting any retained record's ordinal, scope, or recordId."""
        hist_snapshot = self.historical.get("snapshot")
        by_rid: dict[str, tuple[int, object, int | None]] = {
            rid: (ordinal, deepcopy(scope), None)
            for rid, (ordinal, scope) in self._retained_by_rid.items()
        }
        targets = (
            retained.allocate_catalog_ordinals(self._source_revision, scopes, hist_snapshot)
            if hist_snapshot
            else list(range(len(scopes)))
        )
        for idx, (target, scope) in enumerate(zip(targets, scopes, strict=True)):
            rid = retained.record_identity(self._source_revision, scope)
            entry_ord = idx if idx != target else None
            by_rid[rid] = (target, scope, entry_ord)
        return sorted(by_rid.values(), key=lambda item: item[0])

    def _planned_from_units(self, units: list[dict]) -> list[dict]:
        planned = [
            {
                "ordinal": u["ordinal"],
                "scope": u["scope"],
                **({"entryOrdinal": u["entryOrdinal"]} if "entryOrdinal" in u else {}),
            }
            for u in units
        ]
        present = {str(u["ordinal"]) for u in planned}
        for ord_str, retained_scope in self._retained_record_scopes.items():
            if ord_str not in present and ord_str.isdigit():
                planned.append({"ordinal": int(ord_str), "scope": deepcopy(retained_scope)})
        planned.sort(key=lambda u: u["ordinal"])
        return planned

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
        from kei_exp.kie.extract.scan_mark import ROUND_SECONDS
        from kei_exp.kie.extract.value_mark import place_links
        # All intermediate and final placements in this round share a bounded
        # allowance. Only the original source PDF can supply printed positions.
        if self.scan_deadline is None:
            self.scan_deadline = time.monotonic() + ROUND_SECONDS
        counts = place_links([rep for _, rep in representatives], self.passages, self.pdf,
                             desktop_deadline=self.scan_deadline)
        timed_out = counts.get("scan: out of time", 0) > 0
        for key, rep in representatives:
            boxes = rep.get("value_boxes_pt")
            alt_boxes = rep.get("alternative_boxes_pt")
            expected_alts = len((rep.get("location") or {}).get("alternatives") or ())
            alt_occurrences = {
                group.get("occurrence")
                for group in (alt_boxes or ())
                if isinstance(group, dict) and group.get("occurrence") is not None
            }
            fully_placed = boxes is not None and (expected_alts == 0 or len(alt_occurrences) >= expected_alts)
            if not timed_out or fully_placed:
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
            self.token_signals = args[1]
            return None
        if operation == "publish_plan":
            stage = args[1] if len(args) >= 3 else ""
            manifest = args[-1]
            units = manifest.get("units", [])
            if self.coverage["recordScope"] == "records":
                if stage == "unified-records":
                    self.records_final = True
                    planned = self._planned_from_units(units)
                    self.planned_units = planned
                    self.display_record_scopes = {str(u["ordinal"]): u["scope"] for u in planned}
                    self.state["recordScopes"] = dict(self.display_record_scopes)
                elif isinstance(stage, str) and stage.startswith("unified-prefix:"):
                    planned = self._planned_from_units(units)
                    if not self.records_final:
                        self.planned_units = planned
                    self.display_record_scopes = {str(u["ordinal"]): u["scope"] for u in planned}
                    if planned:
                        self.state["recordScopes"] = dict(self.display_record_scopes)
                elif units:
                    planned = self._planned_from_units(units)
                    self.display_record_scopes = {str(u["ordinal"]): u["scope"] for u in planned}
                    self.state["recordScopes"] = dict(self.display_record_scopes)
            return {"digest": digest(manifest), "units": units}
        if operation != "publish_snapshot":
            raise ValueError("unexpected_publication")
        _, _, values, coverage = args
        self._place_unplaced(values)
        if "finalizedAttempt" in coverage:
            self.values = deepcopy(self._adopted_values)
        elif "incomplete_pages" in coverage.get("diagnostics", {}):
            diagnostics = coverage["diagnostics"]
            self.coverage["incompletePages"] = diagnostics["incomplete_pages"]
            if "issues" in diagnostics:
                self.coverage["diagnostics"] = {"issues": diagnostics["issues"]}
        for value in values:
            self.values[value["id"]] = value
        for key in ("completedScopes", "completedDocumentFields"):
            self.coverage[key].update(coverage.get(key, {}))
        if coverage.get("historicalProposals"):
            self.coverage.setdefault("historicalProposals", {}).update(coverage["historicalProposals"])

    def snapshot(self, result, *, planner_scopes=None):
        if result is not None and "incomplete_pages" in result:
            self.coverage["incompletePages"] = result["incomplete_pages"]
        complete = result is not None and retained.processing_complete(result) and not self.coverage["incompletePages"]
        if result is not None:
            if planner_scopes is not None and self.coverage["recordScope"] == "records":
                self.state["recordScopes"] = {str(k): v for k, v in planner_scopes.items()}
            retained.publish_final(self, result)
            self.coverage["diagnostics"] = {k: result[k] for k in ("strategy", "issues", "proposed") if k in result}
        self.coverage.update(processingComplete=complete, incomplete=not complete)
        values = list(self.values.values())
        if self.coverage["recordScope"] == "document":
            scopes = {"0": "document"} if (values or result is not None) else {}
        else:
            scopes = dict(self.display_record_scopes)
            max_value_index = max(
                (
                    value["path"][1]
                    for value in values
                    if value.get("lineage") != ["native-empty-reconciled"]
                    and not value["node"].get("valueSource")
                    and isinstance(value.get("path"), list)
                    and len(value["path"]) >= 2
                    and isinstance(value["path"][1], int)
                ),
                default=-1,
            )
            for idx in range(max_value_index):
                key = str(idx)
                if key not in scopes and key in self._adopted_gap_scopes:
                    scopes[key] = deepcopy(self._adopted_gap_scopes[key])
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
                 place_cache=None, adopted_snapshot=None, reprocess_value_ids=(), prior_answers=None,
                 post_adoption_answers=None, guidance=(), unit_cache=None):
        super().__init__(Publication(
            inputs,
            effective_options=effective_options,
            pdf=pdf,
            passages=passages,
            place_cache=place_cache,
            adopted_snapshot=adopted_snapshot,
            reprocess_value_ids=reprocess_value_ids,
        ))
        fields_spec, reasoning_spec, is_dual_target = _resolve_role_targets(inputs)
        self.fields_target = fields_spec
        self.reasoning_target = reasoning_spec
        self.dual_target = is_dual_target
        self.binding = _replay_binding(inputs, source_digest)
        self.bindings = {
            "fields": _replay_binding(inputs, source_digest, role="fields"),
            "reasoning": _replay_binding(inputs, source_digest, role="reasoning"),
        }
        if inputs.get("replayKeyVersion") == 3:
            self._legacy_v2_alias_bindings = {
                "fields": _legacy_v2_replay_bindings(inputs, source_digest, "fields"),
                "reasoning": _legacy_v2_replay_bindings(inputs, source_digest, "reasoning"),
            }
            self.legacy_v2_bindings = {
                "fields": self._legacy_v2_alias_bindings["fields"][0],
                "reasoning": self._legacy_v2_alias_bindings["reasoning"][0],
            }
        else:
            self._legacy_v2_alias_bindings = {"fields": (), "reasoning": ()}
            self.legacy_v2_bindings = {}
        self.answered = answered
        self.vision = inputs.get("replayKeyVersion") == 4

        def reusable(answers):
            if not isinstance(answers, dict):
                return {}
            # PDF checkpoints validate splits and continuations on every replay.
            # Text readers evict unrecovered cuts only from the current selection.
            if self.vision:
                return answers
            return {k: v for k, v in answers.items() if not (isinstance(v, dict) and v.get("finish") == "length")}

        self.prior_answers = reusable(prior_answers)
        self.post_adoption_answers = reusable(post_adoption_answers)
        self.guidance = _normalize_guidance(guidance, include_id=self.vision)
        self.guidance_digest = None if self.vision else digest(self.guidance)
        self.unit_cache = unit_cache if unit_cache is not None else {}
        self.rejected = set()
        self.truncated = []
        self.reading_records: set[int] = set()
        self.pending_records: dict[str, int] = {}
        self._init_reprocess_tracking(inputs, adopted_snapshot, reprocess_value_ids)
        self.fields_chat, fields_budget = _offline_target(
            fields_spec, self.vision, native=inputs.get("nuExtractVersion") == 1,
        )
        self.reasoning_chat, reasoning_budget = (
            _offline_target(reasoning_spec, self.vision) if is_dual_target else (self.fields_chat, fields_budget)
        )
        self.tokenizer_pins = {}
        self.budget = fields_budget
        self.budgets = {"fields": fields_budget, "reasoning": reasoning_budget}
        self.vision_index = None
        self._paid_images: dict[int, dict] = {}
        self.counters = self.budgets

    def _init_reprocess_tracking(self, inputs: dict, adopted_snapshot, reprocess_value_ids) -> None:
        self._record_scope = inputs["schema"]["recordScope"]
        self._source_revision = inputs["sourceRevisionId"]
        self._reprocess_ids = {str(vid) for vid in (reprocess_value_ids or ()) if vid is not None}
        self._reprocess_unknown = False
        self._reprocess_document_fields = False
        self._reprocess_article_root = False
        self._reprocessed_article_field_ids: set[str] = set()
        self._reprocessed_catalog_rids: set[str] = set()
        self._reprocessed_scope_hashes: set[str] = set()
        self._reprocessed_primaries: list[list[dict]] = []

        if not self._reprocess_ids:
            return
        hist_snapshot = self.historical.get("snapshot")
        if not isinstance(hist_snapshot, dict):
            self._reprocess_unknown = True
            return

        doc_fields_rid = retained.record_identity(self._source_revision, "document-fields")
        doc_root_rid = retained.record_identity(self._source_revision, "document")
        values_by_id = {
            v["id"]: v
            for v in (hist_snapshot.get("values") or ())
            if isinstance(v, dict) and isinstance(v.get("id"), str)
        }
        for vid in self._reprocess_ids:
            val = values_by_id.get(vid)
            if val is None:
                self._reprocess_unknown = True
                continue
            rid = val.get("recordId")
            if rid == doc_fields_rid:
                self._reprocess_document_fields = True
            elif rid == doc_root_rid:
                self._reprocess_article_root = True
                if isinstance(val.get("fieldId"), str):
                    self._reprocessed_article_field_ids.add(val["fieldId"])
            elif isinstance(rid, str):
                self._reprocessed_catalog_rids.add(rid)
            else:
                self._reprocess_unknown = True

        if not self._reprocessed_catalog_rids:
            return

        resolved_rids: set[str] = set()

        def _record_scope(sc, primary=None) -> None:
            if sc is None:
                return
            self._reprocessed_scope_hashes.add(digest(sc)[:16])
            prim = primary if primary else retained._scope_primary_ranges(sc)
            if prim:
                self._reprocessed_scope_hashes.add(digest(prim)[:16])
                self._reprocessed_primaries.append(prim)

        completed_scopes = (hist_snapshot.get("coverage") or {}).get("completedScopes") or {}
        if isinstance(completed_scopes, dict):
            for completed in completed_scopes.values():
                if not isinstance(completed, dict):
                    continue
                primary = completed.get("primary") or []
                member_scopes = list(completed.get("scopes") or ())
                if "scope" in completed and completed["scope"] not in member_scopes:
                    member_scopes.append(completed["scope"])
                matched = False
                for sc in member_scopes:
                    rid = retained.record_identity(self._source_revision, sc)
                    if rid in self._reprocessed_catalog_rids:
                        resolved_rids.add(rid)
                        _record_scope(sc, primary)
                        matched = True
                if matched:
                    if "scope" in completed:
                        _record_scope(completed["scope"], primary)
                    if primary:
                        self._reprocessed_scope_hashes.add(digest(primary)[:16])
                        self._reprocessed_primaries.append(primary)

        if isinstance(adopted_snapshot, dict):
            raw_record_scopes = adopted_snapshot.get("recordScopes") or {}
            if isinstance(raw_record_scopes, dict):
                for sc in raw_record_scopes.values():
                    rid = retained.record_identity(self._source_revision, sc)
                    if rid in self._reprocessed_catalog_rids:
                        resolved_rids.add(rid)
                        _record_scope(sc)

        if not self._reprocessed_catalog_rids.issubset(resolved_rids):
            self._reprocess_unknown = True

    def _scope_is_reprocessed(self, scope) -> bool:
        if scope is None:
            return False
        if retained.record_identity(self._source_revision, scope) in self._reprocessed_catalog_rids:
            return True
        if digest(scope)[:16] in self._reprocessed_scope_hashes:
            return True
        if self._reprocessed_primaries:
            prim = retained._scope_primary_ranges(scope)
            if prim and any(retained._ranges_overlap(prim, target) for target in self._reprocessed_primaries):
                return True
        return False

    def _bypasses_prior_answers(self, *, stage: str, record, unit) -> bool:
        """Whether a call targets an explicitly reprocessed scope/value and must bypass prior_answers."""
        if not self._reprocess_ids:
            return False
        if stage == "discovery":
            return False
        if stage == "document":
            return self._reprocess_document_fields or self._reprocess_unknown
        if self._reprocess_unknown:
            return True
        if self._record_scope == "document":
            if not self._reprocess_article_root:
                return False
            if isinstance(unit, str) and unit.startswith("premises:"):
                return unit[len("premises:"):] in self._reprocessed_article_field_ids
            return True
        if not self._reprocessed_catalog_rids:
            return False
        if isinstance(unit, str):
            if "#" in unit and unit.rsplit("#", 1)[1] in self._reprocessed_scope_hashes:
                return True
            if unit.startswith("heading:"):
                if not self.scopes:
                    return True
                return any(
                    (type(record) is not int or idx >= record) and self._scope_is_reprocessed(sc)
                    for idx, sc in self.scopes.items()
                )
        if type(record) is int and record in self.scopes and self._scope_is_reprocessed(self.scopes[record]):
            return True
        return False

    def plan_records(self, stage, scopes, *, partial=False, display_units=None):
        if display_units is None and self._record_scope == "records" and self.historical.get("snapshot"):
            display_units = self.lease.reconcile_catalog_display_units(scopes)
        return super().plan_records(stage, scopes, partial=partial, display_units=display_units)

    def _lookup_answer_map(
        self,
        answer_map: dict,
        stage_role: str,
        unit_key: str,
        unit_id,
        source_only: bool,
        base_request: dict,
    ):
        """Look up a non-truncated reply in `answer_map` under primary v3/v2/v1 key first, then verified legacy v2 aliases."""
        if not answer_map:
            return None
        reply = answer_map.get(unit_key)
        if reply is not None and not (isinstance(reply, dict) and reply.get("finish") == "length"):
            return reply
        for alias_binding in self._legacy_v2_alias_bindings.get(stage_role, ()):
            alias_key = digest([alias_binding, unit_id, source_only, base_request])
            if alias_key == unit_key:
                continue
            alias_reply = answer_map.get(alias_key)
            if alias_reply is not None and not (isinstance(alias_reply, dict) and alias_reply.get("finish") == "length"):
                return alias_reply
        return None

    def _lookup_prior_answer(
        self,
        stage_role: str,
        unit_key: str,
        unit_id,
        source_only: bool,
        base_request: dict,
        *,
        bypass_pre_adoption: bool = False,
    ):
        """Look up a non-truncated reply from post-adoption answers first (never bypassed), then pre-adoption prior answers."""
        post_reply = self._lookup_answer_map(
            self.post_adoption_answers, stage_role, unit_key, unit_id, source_only, base_request,
        )
        if post_reply is not None:
            return post_reply
        if bypass_pre_adoption:
            return None
        return self._lookup_answer_map(
            self.prior_answers, stage_role, unit_key, unit_id, source_only, base_request,
        )

    @staticmethod
    def check_index() -> None:
        # A long scan can exceed the writer's idle timeout. JSON permits leading
        # whitespace, so each page can signal progress without creating a frame.
        if __name__ == "__main__":
            print(" ", end="", flush=True)

    def pin_vision_index(self, index_digest: str) -> None:
        # A role switch on Resume can put this generation's paid calls in either
        # history map. Explicit adoption starts a new generation at its snapshot.
        prior = () if self.historical or self._reprocess_ids else self.prior_answers.items()
        for key, reply in chain(self.answered.items(), self.post_adoption_answers.items(), prior):
            audit = reply.get("request") if isinstance(reply, dict) else None
            budget = audit.get("budget") if isinstance(audit, dict) else None
            if not isinstance(budget, dict) or budget.get("indexDigest") != index_digest:
                raise ValueError("stale_source")
            logical = budget.get("windowDigest")
            if not isinstance(logical, str) or self._vision_windows.setdefault(logical, key) != key:
                raise ValueError("invalid_answer")
            refs = audit.get("imageRefs")
            if not isinstance(refs, list) or not refs:
                raise ValueError("invalid_answer")
            for ref in refs:
                if not isinstance(ref, dict) or type(ref.get("page")) is not int:
                    raise ValueError("invalid_answer")
                if self._paid_images.setdefault(ref["page"], ref) != ref:
                    raise ValueError("stale_source")
        self.vision_index = index_digest

    def _check_vision_images(self, image_refs):
        # The word index excludes rendered bytes. Check each paid page before
        # a changed render can cause a budget split or mint a new replay key.
        for ref in image_refs:
            saved = self._paid_images.get(ref.page)
            if saved is not None and canonical(saved) != canonical(asdict(ref)):
                raise ValueError("stale_source")

    def _vision_budget(self, chat, stage, system, user, schema, max_tokens, image_refs):
        role = ROLE.get(stage, "fields")
        spec = self.reasoning_target if role == "reasoning" else self.fields_target
        counted, context, reserve = validate_call_budget(
            self.budgets[role], system, user, schema, min(max_tokens, spec["maxTokens"]), None, chat,
        )
        counted += vision_image_reserve(image_refs)
        if counted + reserve > context:
            raise ValueError("context_exceeded")
        return {"source": "desktop-vision-v1", "indexDigest": self.vision_index,
                "counted": counted, "context": context, "reserve": reserve}

    def _vision_window_key(self, stage, window_id, schema, policy):
        # A change in the other role must not invalidate this role's answer.
        window = super()._vision_window_key(stage, window_id, schema, policy)
        return digest([self.bindings[ROLE.get(stage, "fields")], window])

    def vision_fits_budget(self, chat, *, stage, system, user, schema, max_tokens, image_refs,
                           window_id=None, reply_policy=None):
        self._check_vision_images(image_refs)
        if self._vision_window_key(stage, window_id, schema, reply_policy) in self._vision_windows:
            return True  # Never split a paid window on a new budget. Check the exact request on replay.
        if stage == "extract" and not reply_policy and self._has_saved_subwindow(image_refs):
            return False
        try:
            self._vision_budget(chat, stage, system, user, schema, max_tokens, image_refs)
        except ValueError:
            return False
        return True

    def _vision_feedback(self, stage, request, budget):
        if not self.guidance:
            return [], []
        if stage == "verification":
            return [], [{"id": item["id"], "reason": "stage"} for item in self.guidance]
        counter = self.budgets["fields"]
        images = vision_image_reserve(request["imageRefs"])
        system, user, schema = request["system"], request["user"], request["schema"]
        examples, omissions = self._feedback(
            self.guidance, system, user, schema, budget["reserve"] + images, counter,
        )
        if examples:
            request["system"] = system + self._guidance(examples)
            budget["counted"] = counter.request_tokens(request["system"], user, schema) + images
        # Match the writer's compact correction audit. The original source context
        # travels only in the prompt, never in the checkpoint or the unit cache.
        compact = [{k: ex[k] for k in ("id", "fieldId", "meaning", "value", "grounded") if k in ex}
                   for ex in examples]
        return compact, omissions

    def _vision_input_count(self, reply, key, request, base_digest, budget):
        """Check the original reservation without consulting today's corrections."""
        if not isinstance(reply, dict) or reply.get("stage") != request["stage"]:
            raise ValueError("invalid_answer")
        audit = reply.get("request")
        if not isinstance(audit, dict) or not isinstance(audit.get("budget"), dict):
            raise ValueError("invalid_answer")
        examples, omissions = audit.get("examples"), audit.get("omissions")
        if not isinstance(examples, list) or not isinstance(omissions, list):
            raise ValueError("invalid_answer")
        prompt = reply.get("promptDigest")
        counted = audit["budget"].get("counted")
        if type(counted) is not int or not isinstance(prompt, str) or len(prompt) != 64:
            raise ValueError("invalid_answer")
        if examples:
            if (request["stage"] == "vision:verification"
                    or not budget["counted"] <= counted <= budget["context"] - budget["reserve"]):
                raise ValueError("invalid_answer")
        elif prompt != base_digest or counted != budget["counted"]:
            raise ValueError("invalid_answer")
        expected = {"examples": examples, "omissions": omissions, "budget": {**budget, "counted": counted},
                    "imageRefs": request["imageRefs"]}
        # During this attempt bind the answer to the prompt we actually sent.
        # On resume the writer has already verified the full checkpoint digest.
        # Old unguided windows have no extra digest and still match exactly.
        capture = digest([key, prompt, expected]) if examples or omissions else None
        if (canonical(audit) != canonical(expected) or reply.get("captureDigest") != capture
                or self.unit_cache.get(key, capture) != capture):
            raise ValueError("invalid_answer")
        return counted

    def complete_vision(self, chat, *, stage, window_id, pages, image_refs, system, user, schema, max_tokens,
                        reply_policy=None):
        """Replay a verified window or hand its images to the writer for this call only."""
        from kei_exp.kie.extract.captured_provider import render_vision_images
        from kei_exp.kie.vision.reply import checkpoint_text

        if (not self.vision or self.lease.pdf is None or self.vision_index is None
                or stage not in ("extract", "continue", "verification")):
            raise ValueError("unsupported_reader")
        if not image_refs or tuple(ref.page for ref in image_refs) != pages:
            raise ValueError("stale_source")
        self._check_vision_images(image_refs)
        role = ROLE.get(stage, "fields")
        split_on_length = stage == "extract" and len(pages) > 1 and not (reply_policy or {}).get("synthesis")
        refs = [asdict(ref) for ref in image_refs]
        budget = self._vision_budget(chat, stage, system, user, schema, max_tokens, refs)
        request = {
            "stage": "vision:" + stage, "system": system, "user": user, "schema": schema,
            "max_tokens": budget["reserve"], "imageRefs": refs,
        }
        # Identify the window before amending its prompt. Start page and the
        # project's current corrections cannot invalidate a paid answer.
        base_digest = digest(request)
        logical = self._vision_window_key(stage, window_id, schema, reply_policy)
        budget["windowDigest"] = logical
        key = digest([logical, pages, base_digest, budget, reply_policy])
        if self._vision_windows.get(logical, key) != key:
            raise ValueError("stale_source")
        reply = self.answered.get(key)
        if reply is None:
            # One request may contain several records. A selected reread bypasses
            # every earlier window on that cut, including split continuations.
            reply = self.post_adoption_answers.get(key)
            if reply is None and not self._reprocess_ids:
                reply = self.prior_answers.get(key)
        if reply is not None:
            counted = self._vision_input_count(reply, key, request, base_digest, budget)
            used, sent = reply.get("inputTokens"), reply.get("outputTokens")
            if (type(used) is not int or type(sent) is not int or not 1 <= used <= counted
                    or not 0 <= sent <= budget["reserve"]):
                raise ValueError("invalid_budget")
            finish, text = reply.get("finish"), reply.get("text")
            if finish not in (None, "length") or not isinstance(text, str):
                raise ValueError("invalid_answer")
            if finish == "length" and len(pages) > 1 and not split_on_length:
                raise ValueError("invalid_answer")
            text = checkpoint_text(text, finish, stage, schema, len(pages), reply_policy)
            if text is None:
                raise ValueError("invalid_answer")
            return {"rawText": text, "calls": [{"stage": stage, "finish": finish or "stop",
                                                "input_tokens": used, "output_tokens": sent}]}

        examples, omissions = self._vision_feedback(stage, request, budget)
        audit = {"examples": examples, "omissions": omissions, "budget": budget, "imageRefs": refs}
        prompt_digest = digest(request) if examples else base_digest
        capture = digest([key, prompt_digest, audit]) if examples or omissions else None
        self.unit_cache[key] = capture
        rendered = render_vision_images(refs, self.lease.pdf)
        self.pending[key] = {
            **request, "key": key, "role": role,
            "promptDigest": prompt_digest, "budget": budget,
            "guidanceExamples": examples, "guidanceOmissions": omissions,
            **({"splitOnLength": True} if split_on_length else {}),
            **({"captureDigest": capture} if capture else {}),
            "images": [{"mimeType": mime, "base64": b64encode(data).decode("ascii")} for mime, data in rendered],
        }
        raise NeedsCall()

    def complete(self, chat, *, stage, record, system, user, schema, max_tokens=None, counter=None,
                 minimum_reply_tokens=None, unit=None, page=None, source_only=False):
        if self.vision:
            raise ValueError("unsupported_reader")
        if stage not in ROLE:
            raise ValueError(f"stage {stage!r} has no role")
        stage_role = ROLE[stage]
        emitted_role = stage_role if self.dual_target else "fields"
        counter = counter or self.budgets[stage_role]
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
        unit_id = record if unit is None else unit
        if isinstance(chat, OfflineNuExtract):
            # A pre-upgrade generic JSON response cannot satisfy a native template request.
            unit_id = ["nuextract-v1", unit_id]
        unit_key = digest([self.bindings[stage_role], unit_id, source_only, base_request])
        cached = self.unit_cache.get(unit_key)
        loop = self.answered.get("whitespace:" + unit_key)
        has_reply = False
        reply = None
        if unit_key in self.answered:
            reply = self.answered[unit_key]
            has_reply = True
        elif loop is None:
            prior_reply = self._lookup_prior_answer(
                stage_role,
                unit_key,
                unit_id,
                source_only,
                base_request,
                bypass_pre_adoption=self._bypasses_prior_answers(stage=stage, record=record, unit=unit),
            )
            if prior_reply is not None:
                reply = prior_reply
                has_reply = True
        if has_reply:
            counted = cached["counted"] if cached is not None else base_counted
            max_out = cached["request"]["max_tokens"] if cached is not None else base_request["max_tokens"]
            recorded_guidance = (
                isinstance(reply, dict)
                and isinstance(reply.get("request"), dict)
                and bool(reply["request"].get("examples"))
            )
            guided_replay = cached is not None or (
                stage != "discovery" and not source_only and (bool(self.guidance) or recorded_guidance)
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
                # The Article planner may split an ordinary truncation, but must see both failed
                # calls after a whitespace recovery, just as CapturePlanner._fallback does.
                parent = []
                if loop is not None:
                    budget = loop["request"]["budget"]
                    parent.append(Call(stage, record, loop["inputTokens"], loop["outputTokens"], 0, "length",
                                       False, WHITESPACE_LOOP, budget["counted"], budget["context"],
                                       budget["reserve"], recovered=finish is None))
                if finish == "length":
                    if reply.get("text") != "":
                        raise ValueError()
                    sig = (stage, record, used, sent, counted, counter.context_tokens, max_out)
                    self.truncated.append((unit_key, sig))
                    error = WHITESPACE_LOOP if reply.get("terminalWhitespace") is True else TRUNCATED_REPLY
                    return None, [*parent, Call(stage, record, used, sent, 0, "length", False, error,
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
                if reply.get("reviewTokens"):
                    target = self.fields_target if stage_role == "fields" else self.reasoning_target
                    parsed = _captured_reading(parsed, reply, unit_key, stage, target, cached)
                return parsed, [*parent, Call(stage, record, used, sent, 0, "stop", True, None, counted,
                                              counter.context_tokens, max_out)]

        use_guidance = stage != "discovery" and not source_only
        cache_guidance = self.guidance_digest if use_guidance else None
        if (loop is None and cached is not None and cached.get("guidance") == cache_guidance
                and "promptDigest" in cached):
            final_request = cached["request"]
            final_counted = cached["counted"]
            prompt_digest = cached["promptDigest"]
            examples = cached.get("examples", [])
            omissions = (
                cached.get("omissions", [])
                if use_guidance
                else [{"id": revision["id"], "reason": "stage"} for revision in self.guidance]
            )
        else:
            final_request, final_counted = base_request, base_counted
            examples, omissions = [], []
            if loop is not None:
                # A derived call must use exactly its parent's request, even after a pause or guidance edit.
                # The unit key already pins the source, schema and unguided prompt.
                if (stage not in ("record", "entry") or self.fields_target["provider"] != "vllm"
                        or isinstance(chat, OfflineNuExtract) or loop.get("stage") != stage
                        or loop.get("whitespaceLoop") not in ("stream", "length") or loop.get("finish") != "length"):
                    raise ValueError("invalid_answer")
                examples, omissions = loop["request"]["examples"], loop["request"]["omissions"]
                if examples:
                    guided_system = loop["guidedSystem"]
                    if not guided_system.startswith(system):
                        raise ValueError("invalid_answer")
            elif use_guidance and self.guidance:
                examples, omissions = self._feedback(self.guidance, system, user, schema, min_reply, counter)
                if examples:
                    guided_system = system + self._guidance(examples)
            elif not use_guidance:
                omissions = [{"id": revision["id"], "reason": "stage"} for revision in self.guidance]
            if examples:
                final_counted = counter.request_tokens(guided_system, user, schema)
                final_request = {**base_request, "system": guided_system,
                                 "max_tokens": min(limit, counter.context_tokens - final_counted)}
            prompt_digest = digest({
                "system": final_request["system"],
                "user": final_request["user"],
                "schema": final_request["schema"],
                "max_tokens": final_request["max_tokens"],
            })
            self.unit_cache[unit_key] = {
                "request": final_request,
                "counted": final_counted,
                "guidance": cache_guidance,
                "promptDigest": prompt_digest,
                "examples": examples,
                "omissions": omissions,
            }

        pending_entry = {
            "key": unit_key,
            "role": emitted_role,
            "promptDigest": prompt_digest,
            **final_request,
            "guidanceExamples": examples,
            "guidanceOmissions": omissions,
            "budget": {
                "counted": final_counted,
                # The long-document planner wraps counters in LimitedCounter.
                # It caps context while delegating counting to the same role.
                **({"source": tokens.SOURCE} if isinstance(self.budgets[stage_role], ServedCounter) else {}),
                **({"tokenizers": self.tokenizer_pins} if self.tokenizer_pins else {}),
                "context": counter.context_tokens,
                "reserve": final_request["max_tokens"],
            },
        }
        if loop is not None:
            if loop["promptDigest"] != prompt_digest or loop["request"]["budget"] != pending_entry["budget"]:
                raise ValueError("invalid_budget")
            try:
                pending_entry["whitespaceGrammar"] = llm.bounded_grammar(
                    llm.composed_order(llm._plain(schema)), MAX_WHITESPACE,
                )
            except Exception:
                # Allow the worker to save the failure and any paid peers before stopping. Never downgrade.
                pending_entry["whitespaceGrammar"] = ""
        if self._record_scope == "records" and stage not in ("discovery", "document") and type(record) is int and record >= 0:
            pending_entry["entryOrdinal"] = record
        self.pending[unit_key] = pending_entry
        if type(record) is int and record >= 0:
            self.pending_records[unit_key] = record
            self.reading_records.add(record)
        if stage == "discovery" and self.discovery is not None:
            self.discovery["windows"][unit_key] = getattr(self._lines, "value", None)
        raise NeedsCall()


def _effective_concurrency(inputs: dict, article_concurrency=1) -> int:
    if inputs.get("strategy") == "ARTICLE":
        return 2 if type(article_concurrency) is int and article_concurrency == 2 else 1
    if inputs.get("strategy") != "CATALOG":
        return 1
    raw = inputs.get("catalogConcurrency")
    if raw is None or isinstance(raw, bool):
        return 1
    try:
        return min(4, max(1, int(raw)))
    except (TypeError, ValueError):
        return 1


def _parse_round_message(raw, pending_keys: set[str], current_guidance):
    """Parse one interactive round message: either `{answered, guidance?}` or a raw `{key: reply}` map."""
    if not isinstance(raw, dict):
        raise ValueError("unexpected_reply")
    if "answered" in raw:
        if not set(raw.keys()) <= {"answered", "guidance"}:
            raise ValueError("unexpected_reply")
        replies = raw["answered"]
        if not isinstance(replies, dict):
            raise ValueError("unexpected_reply")
        if "guidance" in raw:
            if raw["guidance"] is not None and not isinstance(raw["guidance"], list):
                raise ValueError("unexpected_reply")
            next_guidance = raw["guidance"]
        else:
            next_guidance = current_guidance
    else:
        replies = raw
        next_guidance = current_guidance
    if not replies or not replies.keys() <= pending_keys:
        raise ValueError("unexpected_reply")
    return replies, next_guidance


def _resolve_optional(explicit, inputs: dict, *keys, default=None):
    if explicit is not None:
        return explicit
    for key in keys:
        if key in inputs and inputs[key] is not None:
            return inputs[key]
    return default


class _FieldPreview:
    """One capture's display state. Never feed projected fields back into the planner."""

    def __init__(self, schema, evidence, call):
        from kei_exp.kie.extract.streamed_fields import StreamedFields, catalog_values

        self.fields = StreamedFields()
        self.project = None
        self.length = 0
        if schema.record_scope == "records":
            nodes = schema.model_dump(by_alias=True, mode="json")["schemaNodes"]
            self.project = lambda view: catalog_values(view, nodes)
        elif call["stage"] == "record":
            from kei_exp.kie.extract.derived import derived_fields, without_derived
            from kei_exp.kie.extract.source_batch import BODY_PROMPT, BODY_PROMPT_V2, archive_fields, source_preview

            nodes = schema.record_nodes
            archive = archive_fields(nodes)
            if call["system"].startswith((BODY_PROMPT + "\n", BODY_PROMPT_V2 + "\n")):
                self.project = source_preview(
                    nodes, lambda: evidence, archive=archive,
                    allow_long_literal=call["system"].startswith(BODY_PROMPT_V2 + "\n"),
                )
            elif generated := derived_fields(nodes) | archive:
                self.project = lambda view: {
                    **view, "values": without_derived(view["values"], generated, keep_positions=True),
                }

    def feed(self, delta):
        self.length += len(delta)
        if self.length > 256 * 1024:
            return None
        self.fields.feed(delta)
        view = self.fields.preview()
        return self.project(view) if self.project else view


def _read_replies(previews):
    """Only the ordinary answered frame can end a round. A bad preview is disposable."""
    line = sys.stdin.buffer.readline()
    while line and previews:
        message = json.loads(line)
        if not isinstance(message, dict) or "fieldDelta" not in message:
            break
        output = '{"fieldPreview":null}'
        try:
            key, delta = message["fieldDelta"]
            item = previews.get(key)
            if item is not None and isinstance(delta, str):
                if not isinstance(item, _FieldPreview):
                    item = previews[key] = _FieldPreview(*item)
                encoded = json.dumps({"fieldPreview": item.feed(delta)}, allow_nan=False, separators=(",", ":"))
                if len(encoded) <= 1024 * 1024:
                    output = encoded
        except Exception:
            pass
        print(output, flush=True)
        line = sys.stdin.buffer.readline()
    return line


def step(inputs: dict, directory: Path, answered: dict, pdf: Path | None = None, fresh=(), *,
         article_concurrency=1, served=None, tokenizer_pins=None,
         adopted_snapshot=None, reprocess_value_ids=None, prior_answers=None, post_adoption_answers=None,
         guidance=None, place_cache=None, unit_cache=None, review=None, previews=None) -> dict:
    fields_spec, reasoning_spec, is_dual_target = _resolve_role_targets(inputs)
    native = inputs.get("nuExtractVersion")
    if native is not None and (type(native) is not int or native != 1 or not _nuextract(fields_spec)):
        raise ValueError("unsupported_reader")
    effective_options = dict(inputs["options"])
    vision = effective_options.get("reader") == PDF_READER
    if vision != (inputs.get("replayKeyVersion") == 4):
        raise ValueError("unsupported_reader")
    if vision:
        if _nuextract(fields_spec) or set(effective_options) != {"strategy", "reader"}:
            raise ValueError("unsupported_reader")
        if pdf is None:
            pdf = directory / "input.pdf"
        if pdf.is_symlink() or not pdf.is_file():
            raise ValueError("stale_source")
        with pdf.open("rb") as stream:
            if file_digest(stream, "sha256").hexdigest() != inputs["sourceSha256"]:
                raise ValueError("stale_source")
    elif "reader" in effective_options or "vision" in effective_options or not (
            "article" in effective_options or "unified" in effective_options):
        raise ValueError("unsupported_reader")
    if "start_page" not in effective_options and inputs.get("startPage") is not None:
        start_page = inputs["startPage"]
        if type(start_page) is not int or start_page < 1:
            raise ValueError("invalid_budget")
        effective_options["start_page"] = start_page
    request = ExtractRequest(schema=inputs["schema"], options=effective_options)
    if not request.schema_.record_scope or request.options.strategy.upper() != inputs["strategy"]:
        raise ValueError("record_scope_mismatch")
    article, catalog = request.options.article, request.options.unified
    if article is not None:
        # Studio uses the literal-field reader for bounded, structured and
        # non-semantic methods. Its options carry no source-spans-only pins.
        # Leave historical omitted pins absent: the raw options bind paid answers.
        source_spans = article.reading == "source_spans" and supports_source_batch(article)
        if (article.document_overflow != "batches"
                or article.model_fields_set & {"form_layout", "field_localization", "allow_partial_localization",
                                               "reply_budget"}
                or (article.reading is not None and not source_spans)
                or (article.batches_version is not None and (not source_spans or article.batches_version != 2))
                or ("row_blocks" in article.model_fields_set
                    and (article.row_blocks != "auto" or article.batches_version != 2))):
            raise ValueError("unsupported_reader")
    if catalog and catalog.entry_version not in (12, 13):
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
    prior_map = raw_prior if isinstance(raw_prior, dict) else {}
    post_adoption_map = post_adoption_answers if isinstance(post_adoption_answers, dict) else {}

    raw_evidence = replace(project(directory, loaded), source_name=inputs["sourceName"])
    replay = Replay(
        inputs,
        manifest.digest,
        answered,
        effective_options=effective_options,
        pdf=pdf,
        passages=None if vision else raw_evidence.passages,
        place_cache=place_cache,
        adopted_snapshot=raw_adopted,
        reprocess_value_ids=raw_reprocess,
        prior_answers=prior_map,
        post_adoption_answers=post_adoption_map,
        guidance=raw_guidance,
        unit_cache=unit_cache,
    )
    if served and not vision:
        replay.budgets.update(served)
        replay.budget = replay.budgets["fields"]
        replay.tokenizer_pins = tokenizer_pins
    # PDF windows use source positions. Only text readers mask prior passage ranges.
    evidence = raw_evidence if vision else replay.filter_evidence(raw_evidence)
    router = Router(replay.fields_chat, replay.reasoning_chat, runtime=replay)
    if not vision:
        request.options.article = admitted_article(
            article, request.schema_.record_nodes, router.fields, router.reasoning,
        )
    counters = dict(replay.budgets)
    conc = _effective_concurrency(inputs, article_concurrency)
    # With a durable runtime, chunks collects independent Article windows through
    # NeedsCall. Only the worker sends requests. Keep Catalog planning unchanged.
    chunks = conc if article is not None else 1
    with tokens.without_compiled_reuse():
        result = None
        if not vision and not evidence.passages and replay.historical.get("snapshot"):
            outstanding_doc, _ = retained.document_inputs(router, request.schema_)
            if not outstanding_doc.document_nodes and not retained.has_outstanding_filename_nodes(
                router, request.schema_, evidence.source_name,
            ):
                result = {"records": [], "completeness": {"processing": True}}
        if result is None:
            try:
                if vision:
                    result = dispatch(directory, evidence, request, router, counter=counters, pdf_path=pdf)
                else:
                    result = dispatch(None, evidence, request, router, counter=counters, chunks=chunks)
            except NeedsCall:
                if not replay.pending:
                    raise ValueError("missing_call") from None
    if replay.rejected and (not replay.rejected.issubset(fresh) or len(replay.rejected) == len(fresh)):
        raise ValueError("invalid_answer")
    unrecovered = []
    # PDF windows validate cuts before checkpointing. Every accepted split or
    # continuation is replayable even if a subsequent provider request fails.
    if result is not None and not retained.processing_complete(result) and replay.truncated:
        seen_counts: dict[tuple, int] = {}
        for _, sig in replay.truncated:
            seen_counts[sig] = seen_counts.get(sig, 0) + 1
        recovered_counts: dict[tuple, int] = {}
        for call in result.get("calls", ()):
            if (call.get("finish") == "length" and call.get("error") == TRUNCATED_REPLY
                    and not call.get("ok") and call.get("recovered")):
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
    pending_list = list(replay.pending.values())
    # The next round re-plans any remaining windows. Keep the pipe frame bounded
    # while still reporting rejected keys so a valid peer can be checkpointed.
    if chunks > 1:
        pending_list = [call for i, call in enumerate(pending_list)
                        if i < chunks or call["key"] in replay.rejected]
    reading = (
        sorted({
            replay.pending_records[p["key"]]
            for p in pending_list[:conc]
            if p["key"] in replay.pending_records
        })
        if result is None
        else []
    )
    snapshot = replay.lease.snapshot(result, planner_scopes=replay.scopes)
    review_info = {}
    if review is not None and snapshot["coverage"]["processingComplete"] and snapshot["values"]:
        review.update(strategy=inputs["strategy"], final=True, values=snapshot["values"],
                      tokenSignals=replay.lease.token_signals, evidence=raw_evidence)
        try:
            review_info["reviewKinds"] = _review_kinds(review)
        except Exception:
            review.clear()
    if previews is not None:
        for call in pending_list[:conc]:
            if call["stage"] in ("record", "entry", "document"):
                previews[call["key"]] = (request.schema_, evidence, call)
    return {
        "pending": pending_list,
        **({"fieldPreviewVersion": 1} if previews else {}),
        "done": result is not None,
        "rejected": sorted(replay.rejected),
        "truncated": unrecovered,
        "discovery": discovery,
        "reading": reading,
        "recordsFinal": bool(replay.lease.records_final or result is not None),
        **({"plannedUnits": replay.lease.planned_units} if replay.lease.planned_units is not None else {}),
        "snapshot": snapshot,
        **review_info,
    }


if __name__ == "__main__":
    # One short-lived pipe per attempt. The caller owns all provider I/O and commits.
    try:
        job = json.loads(sys.stdin.buffer.readline())
        inputs = job["inputs"]
        settings = inputs.get("target")
        if isinstance(settings, dict) and "maxTokens" in settings and "contextTokens" in settings:
            inputs.update(maxTokens=settings["maxTokens"], contextTokens=settings["contextTokens"])
        answers = job["answers"]
        adopted_snapshot = (
            job["adopted_snapshot"] if job.get("adopted_snapshot") is not None else job.get("adoptedSnapshot")
        )
        reprocess_value_ids = (
            job["reprocess_value_ids"]
            if job.get("reprocess_value_ids") is not None
            else job.get("reprocessValueIds")
        )
        prior_answers = (
            job["prior_answers"] if job.get("prior_answers") is not None else job.get("priorAnswers")
        )
        post_adoption_answers = (
            job["post_adoption_answers"]
            if job.get("post_adoption_answers") is not None
            else job.get("postAdoptionAnswers")
        )
        guidance = job.get("guidance")
        place_cache: dict = {}
        unit_cache: dict = {}
        served, tokenizer_pins = _served_counters(
            inputs, (answers, prior_answers, post_adoption_answers)
        ) if job.get("tokenize") else ({}, {})
        replies = {}
        review = {}
        while True:
            previews = {} if job.get("fieldPreviewVersion") == 1 else None
            try:
                # The reader process lives for exactly one attempt. Keep token counts across rounds
                # while disabling compiled-entry reuse so every fresh Publication emits all saved entries.
                with tokens.counting("desktop", reuse_compiled=False):
                    state = step(
                        inputs,
                        Path(job["directory"]),
                        answers,
                        Path(job["pdf"]) if job.get("pdf") else None,
                        replies,
                        served=served, tokenizer_pins=tokenizer_pins,
                        article_concurrency=job.get("articleConcurrency", 1),
                        adopted_snapshot=adopted_snapshot,
                        reprocess_value_ids=reprocess_value_ids,
                        prior_answers=prior_answers,
                        post_adoption_answers=post_adoption_answers,
                        guidance=guidance,
                        place_cache=place_cache,
                        unit_cache=unit_cache,
                        review=review, previews=previews,
                    )
            except _CountingInterrupted:
                if not replies:
                    raise
                print(json.dumps(_drain_counting(state, replies), allow_nan=False), flush=True)
                break
            print(json.dumps(state, allow_nan=False, separators=(",", ":")), flush=True)
            line = _read_replies(previews)
            # The worker already has the extraction before optional CPU inference.
            # A missing model, crash or timeout cannot invalidate paid answers.
            if line and state["done"] and review:
                directories = json.loads(line).get("reviewModels", {})
                checks = _review_checks(review, directories)
                print(json.dumps({"reviewChecks": checks}, allow_nan=False, separators=(",", ":")), flush=True)
            if not line or state["done"]:
                break
            replies, guidance = _parse_round_message(
                json.loads(line),
                {p["key"] for p in state["pending"]},
                guidance,
            )
            for key, reply in replies.items():
                # Mirror the worker's checkpoint keys. Only the derived answer may satisfy the logical unit.
                answers["whitespace:" + key if reply.get("whitespaceLoop") else key] = reply
    except Exception as error:
        allowed = {"invalid_answer", "invalid_budget", "context_exceeded", "stale_source"}
        print(json.dumps({"error": str(error) if str(error) in allowed else "reader_failed"}), flush=True)
        sys.exit(1)
