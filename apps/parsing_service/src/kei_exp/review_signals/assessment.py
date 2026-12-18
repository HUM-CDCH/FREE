"""Judge the populated scalar occurrences in one immutable extraction snapshot."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass

from kei_exp.review_signals import embedding

TOKEN_VERSION = "qwen3.8-27b-nvfp4:value-byte-mean-nll:v1"
TOKEN_THRESHOLD = 0.0007239653184273701


@dataclass(frozen=True)
class Scalar:
    value_id: str
    path: tuple[str | int, ...]
    field: tuple[str, ...] | None
    value: str | int | float | bool


def occurrences(values):
    def leaves(value_id, item, path, node, field):
        if isinstance(item, dict):
            children = {child["name"]: child for child in (node.get("children") or [])} if node else {}
            for name, child_value in item.items():
                child = children.get(name)
                child_field = (*field, child["id"]) if field is not None and child else None
                yield from leaves(value_id, child_value, (*path, name), child, child_field)
        elif isinstance(item, list):
            for index, child_value in enumerate(item):
                yield from leaves(value_id, child_value, (*path, index), node, field)
        elif item is not None and item != "":
            yield Scalar(value_id, path, field, item)

    for value in values:
        if value["processing"] == "saved":
            node = value["node"]
            yield from leaves(value["id"], value["modelValue"], tuple(value["path"]), node, (node["id"],))


def token_reading(scalar, signal):
    if signal is None:
        return None, "no_capture", None
    source = signal["modelValue"]
    if type(source) is not type(scalar.value) or source != scalar.value:
        return None, "value_changed", None
    score = signal.get("score")
    if score is None:
        return None, signal.get("reason") or "no_capture", None
    digest = signal.get("inputDigest")
    if (type(score) not in (int, float) or not math.isfinite(score) or score < 0 or
            not isinstance(digest, str) or re.fullmatch("[a-f0-9]{64}", digest) is None):
        return None, "invalid_capture", None
    return score, None, digest


def judgment(scalar, technique, version, threshold, score, reason, digest):
    entry = {"valueId": scalar.value_id, "path": list(scalar.path), "technique": technique, "version": version}
    if score is None:
        return {**entry, "status": "unavailable", "label": None, "reason": reason}
    return {**entry, "status": "ok", "label": 0 if score >= threshold else 1, "score": score, "inputDigest": digest}


def assess(snapshot, *, encode=None):
    if snapshot["strategy"] not in ("ARTICLE", "CATALOG") or snapshot["final"] is not True:
        raise ValueError("Review scoring requires a completed Article or Catalog snapshot")
    scalars = list(occurrences(snapshot["values"]))
    tokens = {(entry["valueId"], tuple(entry["path"])): entry for entry in snapshot["tokenSignals"]}
    # The last durable attempt must survive even a native crash in the encoder on every previous attempt.
    inputs = [(scalar.field, scalar.value) for scalar in scalars]
    distances = embedding.score_snapshot(inputs, retry_exhausted=snapshot.get("lastAttempt", False),
                                         **({"encode": encode} if encode is not None else {}))
    judgments = []
    for scalar, distance in zip(scalars, distances, strict=True):
        reading = token_reading(scalar, tokens.get((scalar.value_id, scalar.path)))
        judgments.append(judgment(scalar, "token", TOKEN_VERSION, TOKEN_THRESHOLD, *reading))
        judgments.append(judgment(scalar, "embedding", embedding.VERSION, embedding.THRESHOLD,
                                  distance.score, distance.reason, distance.input_digest))
    return judgments
