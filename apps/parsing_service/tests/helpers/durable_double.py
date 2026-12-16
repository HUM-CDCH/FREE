"""Shared in-memory durable lease double for fast unit tests.

Mirrors core SQL validation rules of `runtime.sql:49-80`, `protocol.sql:144-155`, `disagreement.sql:2-124`,
and `publish.sql:12-50`:
- Plan manifest shape (`22023`: required keys, stage bounds, matching `selectionId` and `sourceGeneration`)
  and `(generation, stage)`-scoped immutability (`23505` on digest mismatch within the same generation)
- Duplicate snapshot identity checked BEFORE retained-value validation (`23505` on selection/digest mismatch;
  returns existing snapshot without rewinding head)
- Strict `finalizedAttempt` proof validation (`22023`: exact key set, matching attempt/selection/generation/bool,
  no in-flight captures tracked via `begin_call` / `commit_output` / `fail_call`)
- Producing-schema retained-value validation (`22023`: exact schema node & `schemaRevisionId`, typed `modelValue`,
  non-negative `path` steps, `str` `lineage`, exact `evidence` keys `anchorId`/`occurrenceIds`/`producer`,
  `processing`/`grounding` enums, and `valid_disagreement` checks with JSONB numeric equality `1 == 1.0`)
- ID-sorted value merging; shallow merging of `completedScopes`, `historicalProposals`, `completedDocumentFields`
- Review-token staging with checkpoint provenance enabled BY DEFAULT (`self.known_checkpoints = {}`, populated
  by `commit_output` or `register_checkpoint`; `22023` on unknown checkpoint / mismatched `inputDigest` / empty
  sources for numeric score, `55000` on post-publication modification, eligible-final acknowledgement, `23505` on
  pre-publication conflict)
- Authoritative intent synchronized between `self.intent` and `self.state["intent"]`.

Omitted SQL-only behaviors (covered by real PostgreSQL 17 suites `tests/test_convergence_postgres.py` and
`packages/extraction/src/durable-readers.postgres.check.ts`): PostgreSQL `body::text` `content_hash`,
restricted worker role privileges, database foreign-key constraints, and multi-session MVCC isolation.
"""
from __future__ import annotations

from copy import deepcopy
from decimal import Decimal
from math import trunc

from kei_exp.kie.extract.durable import digest
from tests.test_durable_extraction import MemoryLease

_REQUIRED_VALUE_KEYS = frozenset({
    "id", "recordId", "fieldId", "selectionId", "schemaRevisionId",
    "node", "modelValue", "evidence", "grounding", "processing", "lineage", "path",
})
_PROOF_KEYS = frozenset({"attemptId", "selectionId", "generation", "complete"})
_PLAN_KEYS = frozenset({"plannerVersion", "selectionId", "sourceGeneration", "units", "coverage"})
_EVIDENCE_KEYS = frozenset({"anchorId", "occurrenceIds", "producer"})
_DISAGREEMENT_KEYS = frozenset({"path", "alternatives"})
_ALTERNATIVE_KEYS = frozenset({"value", "segments"})


def _valid_value(node: dict, value) -> bool:
    """Mirror `extraction_runtime.valid_value(node, value)` (`runtime.sql:49-79`)."""
    if value is None:
        return True
    kind = node.get("type")
    if kind in ("verbatim-string", "string", "date"):
        if not isinstance(value, str):
            return False
    elif kind == "boolean":
        if type(value) is not bool:
            return False
    elif kind == "integer":
        if type(value) is bool or not isinstance(value, (int, float)) or value != trunc(value):
            return False
    elif kind == "number":
        if type(value) is bool or not isinstance(value, (int, float)):
            return False
    elif kind == "object":
        children = node.get("children")
        if not isinstance(value, dict) or not isinstance(children, list):
            return False
        child_by_name = {c["name"]: c for c in children if isinstance(c, dict) and "name" in c}
        if set(value) != set(child_by_name):
            return False
        return all(_valid_value(child_by_name[name], value[name]) for name in child_by_name)
    elif kind == "array":
        if not isinstance(value, list):
            return False
        if node.get("itemType") is not None:
            item_node = {"type": node["itemType"]}
        else:
            item_node = {**node, "type": "object"}
        return all(_valid_value(item_node, item) for item in value)
    else:
        return False
    allowed = node.get("allowedValues")
    if allowed is not None and isinstance(allowed, list) and len(allowed) > 0:
        return any(type(v) is type(value) and v == value for v in allowed)
    return True


def _jsonb_canonical(value):
    """Canonical representation matching PostgreSQL JSONB equality (notably numeric `1 == 1.0`, distinct from `True`)."""
    if value is None or type(value) is bool:
        return ("bool" if type(value) is bool else "null", value)
    if isinstance(value, (int, float)):
        return ("num", str(Decimal(str(value)).normalize()))
    if isinstance(value, str):
        return ("str", value)
    if isinstance(value, list):
        return ("arr", tuple(_jsonb_canonical(item) for item in value))
    if isinstance(value, dict):
        return ("obj", tuple((k, _jsonb_canonical(value[k])) for k in sorted(value)))
    return ("other", value)


def _valid_disagreement(node: dict, value, disagreement) -> bool:
    """Mirror `extraction_runtime.valid_disagreement(node, value, disagreement)` (`disagreement.sql:2-40`)."""
    if not isinstance(disagreement, list) or len(disagreement) == 0:
        return False
    seen_paths: list[list] = []
    for entry in disagreement:
        if (not isinstance(entry, dict)
                or set(entry) != _DISAGREEMENT_KEYS
                or not isinstance(entry["path"], list)
                or not isinstance(entry["alternatives"], list)):
            return False
        if entry["path"] in seen_paths:
            return False
        seen_paths.append(entry["path"])
        leaf = node
        at_value = value
        for child_id in entry["path"]:
            if (not isinstance(child_id, str)
                    or leaf.get("type") != "object"
                    or not isinstance(leaf.get("children"), list)
                    or not isinstance(at_value, dict)):
                return False
            child = next((c for c in leaf["children"] if isinstance(c, dict) and c.get("id") == child_id), None)
            if child is None:
                return False
            at_value = at_value.get(child["name"])
            leaf = child
        alts = entry["alternatives"]
        if at_value is not None or len(alts) < 2:
            return False
        seen_vals: set = set()
        for alt in alts:
            if (not isinstance(alt, dict)
                    or set(alt) != _ALTERNATIVE_KEYS
                    or alt["value"] is None
                    or not _valid_value(leaf, alt["value"])
                    or not isinstance(alt["segments"], list)
                    or len(alt["segments"]) == 0
                    or any(not isinstance(seg, str) or seg == "" for seg in alt["segments"])):
                return False
            vkey = _jsonb_canonical(alt["value"])
            if vkey in seen_vals:
                return False
            seen_vals.add(vkey)
    return True


def validate_plan_manifest(lease, stage, manifest) -> None:
    """Mirror `extraction_runtime.publish_plan` manifest validation (`protocol.sql:145-150`)."""
    selection = lease.state["selection"]
    source = lease.state["source"]
    if (not isinstance(stage, str)
            or not (1 <= len(stage) <= 128)
            or not isinstance(manifest, dict)
            or not _PLAN_KEYS.issubset(manifest)
            or manifest.get("selectionId") != selection["id"]
            or manifest.get("sourceGeneration") != source.get("generation")):
        raise ValueError(f"22023 invalid plan manifest: stage={stage!r}")


def validate_snapshot_envelope(lease, selection_id: str, values, coverage) -> None:
    """Envelope and `finalizedAttempt` checks executed BEFORE duplicate lookup (`disagreement.sql:51-64`)."""
    if selection_id != lease.state["selection"]["id"] or not isinstance(values, list) or not isinstance(coverage, dict):
        raise ValueError("22023 invalid result snapshot")
    if "finalizedAttempt" in coverage:
        fa = coverage["finalizedAttempt"]
        if (not isinstance(fa, dict)
                or set(fa) != _PROOF_KEYS
                or fa["attemptId"] != lease.attempt
                or fa["selectionId"] != selection_id
                or type(fa["generation"]) is not int
                or fa["generation"] != lease.state["generation"]
                or type(fa["complete"]) is not bool
                or getattr(lease, "in_flight_captures", set())):
            raise ValueError(f"22023 invalid final publication proof: {fa}")


def validate_retained_values(lease, selection_id: str, values: list) -> None:
    """Per-row schema, identity, evidence, and disagreement checks (`disagreement.sql:73-105`)."""
    selection = lease.state["selection"]
    nodes_by_id = {
        n["id"]: n for n in selection.get("schemaTree", {}).get("schemaNodes", [])
        if isinstance(n, dict) and "id" in n
    }
    expected_rev = selection.get("schemaRevisionId")
    for row in values:
        if (not isinstance(row, dict)
                or not _REQUIRED_VALUE_KEYS.issubset(row)
                or row["selectionId"] != selection_id):
            raise ValueError(f"22023 invalid retained values: {row}")
        node = nodes_by_id.get(row["fieldId"])
        if (node is None
                or row["node"] != node
                or row["schemaRevisionId"] != expected_rev
                or not _valid_value(node, row["modelValue"])
                or row["grounding"] not in ("grounded", "ungrounded", "provisional")
                or row["processing"] not in ("saved", "absent", "unprocessed", "failed")
                or not isinstance(row["id"], str)
                or not isinstance(row["recordId"], str)
                or not isinstance(row["path"], list)
                or not isinstance(row["lineage"], list)
                or not isinstance(row["evidence"], list)):
            raise ValueError(f"22023 retained value does not fit producing schema: {row}")
        if (any(not (isinstance(part, str) or (type(part) is not bool and isinstance(part, (int, float)) and part >= 0))
                for part in row["path"])
                or any(not isinstance(part, str) for part in row["lineage"])
                or any(
                    not isinstance(ev, dict)
                    or set(ev) != _EVIDENCE_KEYS
                    or not isinstance(ev.get("anchorId"), str)
                    or not isinstance(ev.get("occurrenceIds"), list)
                    or not isinstance(ev.get("producer"), dict)
                    for ev in row["evidence"]
                )):
            raise ValueError(f"22023 invalid retained identity or evidence: {row}")
        if "disagreement" in row and (
            row["processing"] != "saved" or not _valid_disagreement(node, row["modelValue"], row["disagreement"])
        ):
            raise ValueError(f"22023 invalid value disagreement: {row}")


def validate_snapshot_payload(lease, selection_id: str, values, coverage) -> None:
    """Combined envelope + retained-value validation."""
    validate_snapshot_envelope(lease, selection_id, values, coverage)
    validate_retained_values(lease, selection_id, values)


def validate_token_rows(rows, known_checkpoints: dict[str, str]) -> None:
    if not isinstance(rows, list):
        raise ValueError("22023 invalid token assessment stage")
    for row in rows:
        if (not isinstance(row, dict)
                or not isinstance(row.get("path"), list)
                or not isinstance(row.get("valueId"), str)
                or "modelValue" not in row
                or not isinstance(row.get("sources"), list)):
            raise ValueError(f"22023 invalid token assessment origin: {row}")
        score = row.get("score")
        if isinstance(score, (int, float)) and not isinstance(score, bool) and not row["sources"]:
            raise ValueError(f"22023 invalid token assessment origin (empty sources for numeric score): {row}")
        for src in row["sources"]:
            if (not isinstance(src, dict)
                    or not isinstance(src.get("captureId"), str)
                    or not isinstance(src.get("inputDigest"), str)):
                raise ValueError(f"22023 invalid token source reference: {src}")
            if known_checkpoints.get(src["captureId"]) != src["inputDigest"]:
                raise ValueError(f"22023 invalid token assessment origin (unknown checkpoint): {src}")


class DurableLeaseDouble(MemoryLease):
    """Shared in-memory durable lease double for Catalog and Article unit tests."""

    def __init__(self, tree: dict, *, strategy: str | None = None, entry_version: int | None = 13):
        super().__init__(tree)
        self.state["intent"] = "RUN"
        if strategy == "catalog":
            self.state["effective"]["options"] = {
                "strategy": "catalog",
                "unified": {"defaults": 12, **({"entry_version": entry_version} if entry_version is not None else {})},
            }
        self.latest_snapshot = None
        self.raw_publications: list[tuple[str, list, dict]] = []
        self.staged_tokens: dict[str, list] = {}
        self.staged_by_attempt: dict[tuple[str, str], list] = {}
        self.known_checkpoints: dict[str, str] = {}
        self.in_flight_captures: set[str] = set()
        self.snapshot_version: int = 0
        self._plans_by_gen: dict[tuple[int, str], dict] = {}

    def set_intent(self, intent: str) -> None:
        self.intent = intent
        self.state["intent"] = intent

    def register_checkpoint(self, capture_id: str, input_digest: str) -> None:
        self.known_checkpoints[capture_id] = input_digest

    def call(self, routine, *args):
        self.intent = self.state.get("intent", self.intent)
        self.state["intent"] = self.intent
        if routine == "begin_call":
            cap_id = args[0]
            self.in_flight_captures.add(cap_id)
            return True
        if routine == "fail_call":
            cap_id = args[0]
            self.in_flight_captures.discard(cap_id)
            return True
        if routine == "commit_output":
            cap_id, input_digest, output = args
            unit = next((u for u in self.units.values() if u["id"] == cap_id), None)
            if unit is None or unit["input"] is None or unit["input"]["digest"] != input_digest:
                raise ValueError(f"22023 invalid checkpoint commit for {cap_id}")
            unit["checkpoint"] = {"inputDigest": input_digest, "output": deepcopy(output)}
            self.known_checkpoints[cap_id] = input_digest
            self.in_flight_captures.discard(cap_id)
            return deepcopy(unit["checkpoint"])
        if routine == "stage_review_tokens":
            identity, rows = args
            if identity is None:
                raise ValueError("22023 invalid token assessment stage")
            validate_token_rows(rows, self.known_checkpoints)
            stage_key = (self.attempt, identity)
            if stage_key in self.staged_by_attempt and self.staged_by_attempt[stage_key] == rows:
                return True
            if identity in self.publications:
                existing_snap = self.publications[identity]
                fa = existing_snap.get("coverage", {}).get("finalizedAttempt")
                if (stage_key not in self.staged_by_attempt
                        and existing_snap.get("selectionId") == self.state["selection"]["id"]
                        and isinstance(fa, dict)
                        and fa.get("attemptId") == self.attempt
                        and fa.get("selectionId") == self.state["selection"]["id"]
                        and fa.get("generation") == self.state["generation"]
                        and isinstance(fa.get("complete"), bool)):
                    return True
                raise RuntimeError(f"55000 token stage must precede publication for {identity}")
            if stage_key in self.staged_by_attempt:
                raise RuntimeError(f"23505 conflicting review token stage for {identity}")
            self.staged_by_attempt[stage_key] = deepcopy(rows)
            self.staged_tokens[identity] = deepcopy(rows)
            return True
        if routine == "read_latest_snapshot":
            return deepcopy(self.latest_snapshot) if self.latest_snapshot is not None else {"values": [], "coverage": {}}
        if routine == "publish_plan":
            _, stage, manifest = args
            validate_plan_manifest(self, stage, manifest)
            d = digest(manifest)
            gen_key = (self.state["generation"], stage)
            existing = self._plans_by_gen.get(gen_key)
            if existing is not None:
                if existing["digest"] != d:
                    raise RuntimeError(f"23505 plan publication conflict on stage {stage}")
                return existing
            if self.intent != "RUN":
                return None
            plan_row = {"id": args[0], "stage": stage, "generation": self.state["generation"],
                        "digest": d, "manifest": deepcopy(manifest)}
            self._plans_by_gen[gen_key] = plan_row
            self.plans[stage] = plan_row
            return plan_row
        if routine == "publish_snapshot":
            identity, selection_id, values, coverage = args
            validate_snapshot_envelope(self, selection_id, values, coverage)
            pub_digest = digest({"values": values, "coverage": coverage})
            if identity in self.publications:
                existing = self.publications[identity]
                if (existing["selectionId"] != selection_id
                        or existing["coverage"].get("publicationDigest") != pub_digest):
                    raise RuntimeError(f"23505 snapshot publication conflict on {identity}")
                return deepcopy(existing)
            validate_retained_values(self, selection_id, values)
            self.raw_publications.append((identity, deepcopy(values), deepcopy(coverage)))
            prev = self.latest_snapshot or {"values": [], "coverage": {}}
            fresh_ids = {v["id"] for v in values}
            merged_values = sorted(
                [v for v in prev.get("values", []) if v["id"] not in fresh_ids] + deepcopy(list(values)),
                key=lambda v: v["id"],
            )
            merged_cov = {
                **deepcopy(coverage),
                "publicationDigest": pub_digest,
                "completedScopes": {
                    **deepcopy(prev.get("coverage", {}).get("completedScopes", {})),
                    **deepcopy(coverage.get("completedScopes", {})),
                },
                "historicalProposals": {
                    **deepcopy(prev.get("coverage", {}).get("historicalProposals", {})),
                    **deepcopy(coverage.get("historicalProposals", {})),
                },
                "completedDocumentFields": {
                    **deepcopy(prev.get("coverage", {}).get("completedDocumentFields", {})),
                    **deepcopy(coverage.get("completedDocumentFields", {})),
                },
            }
            self.snapshot_version += 1
            snap = {
                "id": identity, "version": self.snapshot_version, "selectionId": selection_id,
                "values": merged_values, "coverage": merged_cov,
            }
            self.latest_snapshot = snap
            self.publications[identity] = snap
            return deepcopy(snap)
        return super().call(routine, *args)
