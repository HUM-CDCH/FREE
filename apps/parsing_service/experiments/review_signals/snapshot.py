"""A benchmark cell's durable review snapshot, published by production's `publish_final`, and its scalar population.

The review a researcher sees is the published snapshot, not the raw artifact: Catalog document fields appear once,
and single uncited proposals become saved scalars (`retained._reviewable_scalars`). Ranking the artifact would change
both the work and the errors, so every measurement starts from this snapshot.
"""
from __future__ import annotations

from pathlib import Path

from experiments.extraction.manifest import read
from kei_exp.kie.extract.retained import publish_final


class RecordingLease:
    """The lease `publish_final` writes through, recording publications instead of calling the database. A fresh
    extraction has no history; values are upserted by ID, as the SQL publication does."""
    attempt = "benchmark-attempt"

    def __init__(self, schema: dict, generation: str, scopes: dict):
        self.state = {"generation": 1, "source": {"sourceRevisionId": "benchmark-source", "generation": generation},
                      "selection": {"id": "benchmark-selection", "schemaRevisionId": "benchmark-schema",
                                    "schemaTree": schema},
                      "recordScopes": scopes}
        self.values, self.coverages = {}, []

    def call(self, name, *args):
        if name == "historical_coverage":
            return {}
        if name != "publish_snapshot":
            raise ValueError(f"publish_final made an unexpected call: {name}")
        identity, _, values, coverage = args
        self.values.update({value["id"]: value for value in values})
        self.coverages.append(coverage)
        return {"snapshotId": identity}


def record_scopes(artifact: dict) -> dict:
    """The scopes the worker captures at the producer boundary (`durable_extract.publish_result`): Article reads the
    document; the unified Catalog plans one scope per discovered entry, in discovery order (`unified.py`)."""
    if artifact["strategy"] == "article":
        return {}
    entries = artifact["discovery"]["entries"]
    if len(entries) != len(artifact["records"]):
        raise ValueError("discovered entries and records differ in number")
    return {index: entry["ranges"] for index, entry in enumerate(entries)}


def snapshot(cell: Path) -> list[dict]:
    """The saved values of a completed cell, sorted by ID as the database returns them."""
    started, artifact = read(cell / "started.json"), read(cell / "artifact.json")
    lease = RecordingLease(started["request"]["schema"], started["generation"], record_scopes(artifact))
    publish_final(lease, artifact)
    return [lease.values[key] for key in sorted(lease.values)]


def scalars(values: list[dict]) -> list[dict]:
    """The scalar population: every populated leaf of a saved value's `modelValue`, primitive list members, 0 and
    false included, `null` and '' excluded. A Field is the schema leaf path without list indices."""
    found = []

    def walk(value, item, path, field):
        if isinstance(item, dict):
            for name, child in item.items():
                walk(value, child, (*path, name), (*field, name))
        elif isinstance(item, list):
            for index, child in enumerate(item):
                walk(value, child, (*path, index), field)
        elif item is not None and item != "":
            found.append({"value": value["id"], "record": value["path"][1], "name": value["node"]["name"],
                          "document_field": value["node"].get("valueSource") is not None, "path": list(path),
                          "field": "/".join(field), "scalar": item,
                          "disagreement": bool(value.get("disagreement"))})

    for value in values:
        if value["processing"] == "saved":
            walk(value, value["modelValue"], (), (value["node"]["name"],))
    return found


def excluded(values: list[dict]) -> dict:
    """Values outside the population, by processing state, declared beside it."""
    counts = {}
    for value in values:
        if value["processing"] != "saved":
            counts[value["processing"]] = counts.get(value["processing"], 0) + 1
    return counts
