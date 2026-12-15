"""Evaluate source-block recall and prepare blinded review of Article synthesis, without inference."""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract.derived import derived_fields
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.models import supports_source_batch
from kei_exp.kie.extract.schema import Schema, typed
from kei_exp.kie.passages import load


class PremiseRange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    segment: str
    start: int
    end: int


class Claim(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: list[str | int]
    question: str = Field(min_length=1)
    premises: list[list[str | PremiseRange]]
    answerable: bool = True


class Annotations(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    generation: str
    digest: str
    claims: list[Claim] = Field(min_length=1)


def claim_path(path):
    if (not isinstance(path, list) or len(path) < 3 or path[:2] != ["records", 0]
            or any(type(step) not in (int, str) or type(step) is int and step < 0 for step in path)):
        raise ValueError(f"invalid Article claim path: {path!r}")
    return tuple(path)


def value_at(artifact, path):
    value = artifact
    for step in path:
        if value is None:
            return None
        if type(step) is int and isinstance(value, list):
            value = value[step] if step < len(value) else None
        elif isinstance(step, str) and isinstance(value, dict):
            value = value.get(step)
        else:
            raise ValueError(f"result shape disagrees with {path!r}")
    return value


def cited_excerpts(links, passages):
    excerpts = {}
    for link in links:
        # Only the derived check's cited context supplies premises. Neither a primary block alone nor a value mark does.
        if link.get("linked_by") != "model" or link.get("verbatim") is not False or not link.get("context"):
            continue
        for raw in link["context"]:
            segment, start, end = raw["segment"], raw["start"], raw["end"]
            p = passages.get(segment)
            if (not p or type(start) is not int or type(end) is not int or not 0 <= start < end <= len(p.text)
                    or not p.text[start:end].strip()):
                raise ValueError(f"invalid canonical premise interval {raw!r}")
            excerpts[segment, start, end] = {"segment": segment, "page": p.page, "start": start, "end": end,
                                              "text": p.text[start:end]}
        primary = link["context"][0]["segment"]
        if link.get("segment") != primary or type(link.get("page")) is not int or link["page"] != passages[primary].page:
            raise ValueError("derived link and first cited premise disagree")
    return list(excerpts.values())


def premise_groups(claim, passages):
    groups = []
    for alternatives in claim.premises:
        group = set()
        for ref in alternatives:
            segment = ref if isinstance(ref, str) else ref.segment
            passage = passages.get(segment)
            if passage is None:
                raise ValueError(f"unknown block in premise groups: {segment}")
            start, end = (0, len(passage.text)) if isinstance(ref, str) else (ref.start, ref.end)
            if not 0 <= start < end <= len(passage.text) or not passage.text[start:end].strip():
                raise ValueError(f"invalid annotated premise interval: {ref}")
            group.add((segment, start, end))
        if not group or group in groups:
            raise ValueError(f"expected distinct nonempty premise groups for {claim.path}")
        groups.append(group)
    return groups


def overlaps(ref, excerpt, passages):
    segment, start, end = ref
    if segment != excerpt["segment"]:
        return False
    return bool(passages[segment].text[max(start, excerpt["start"]):min(end, excerpt["end"])].strip())


class CollectionWindow(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    index: int = Field(ge=0)
    state: Literal["selected", "none", "uncertain", "invalid", "failed"]
    segments: list[str]


class CollectionField(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: list[str | int]
    windows: list[CollectionWindow] = Field(min_length=1)


class PremiseCollection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[2]
    mode: Literal["full", "windows"]
    trigger: str | None = None
    fields: list[CollectionField]


def collected_blocks(artifact, passages, nodes):
    if "premise_collection" not in artifact:
        return {}
    audit = PremiseCollection.model_validate(artifact["premise_collection"])
    if audit.mode == "full":
        windows = [set(passages)]
    else:
        windows = [set(window["primary"] + window["overlap"]) for window in artifact["value_contexts"][0]]
    collected = {}
    seen = set()
    for field in audit.fields:
        path = claim_path(field.path)
        shape = tuple(0 if type(step) is int else step for step in path[2:])
        if path in seen or shape not in nodes:
            raise ValueError(f"duplicate or unknown derived field in premise collection: {path}")
        seen.add(path)
        if sorted(w.index for w in field.windows) != list(range(len(windows))):
            raise ValueError(f"incomplete or duplicate premise collection windows for {path}")
        blocks = set()
        for window in field.windows:
            ids = set(window.segments)
            if (bool(ids) != (window.state == "selected") or len(ids) != len(window.segments)
                    or not ids.issubset(passages) or not ids.issubset(windows[window.index])):
                raise ValueError(f"invalid state or selected blocks in premise collection: {path}, window {window.index}")
            blocks.update(ids)
        # Collection indices precede array compaction. A matching numeric index alone cannot establish identity.
        if not any(type(step) is int for step in path[2:]):
            collected[path] = blocks
    return collected


def block_matches(groups, blocks):
    return sum(any(ref[0] in blocks for ref in group) for group in groups)


def rate(count, total):
    return {"count": count, "total": total, "rate": count / total if total else None}


def evaluate(source, artifact, annotations, judgments=None):
    """The annotation universe is frozen before predictions. An omitted or unanswered claim earns zero retrieved premises."""
    gold = Annotations.model_validate(annotations)
    if (artifact.get("run_id") != source.run_id or artifact.get("generation") != gold.generation
            or source.generation != gold.generation or artifact.get("digest") != gold.digest or source.digest != gold.digest):
        raise ValueError("source generation or digest differs from the artifact or annotations")
    if artifact.get("strategy") != "article" or len(artifact["records"]) != 1 or not isinstance(artifact["records"][0], dict):
        raise ValueError("expected a single-root Article result")
    nodes = derived_fields(Schema.model_validate(artifact["schema"]).record_nodes)
    passages = {p.id: p for p in source.passages if p.status == "ok"}
    collected = collected_blocks(artifact, passages, nodes)
    links = defaultdict(list)
    reader = artifact["options"].get("article")
    if reader is not None and supports_source_batch(ArticleOptions.model_validate(reader)):
        for link in artifact["evidence"]:
            links[claim_path(link["path"])].append(link)

    packet, covered_ids, paths = {}, set(), set()
    audited = selected_hits = selected_required = 0
    required = block_hits = region_hits = unanswerable = abstained = 0
    for claim in gold.claims:
        path = claim_path(claim.path)
        shape = tuple(0 if type(step) is int else step for step in path[2:])
        node = nodes.get(shape)
        if node is None or node.type not in ("string", "verbatim-string") or node.allowed_values is not None:
            raise ValueError(f"path must identify an open-ended derived text field: {path}")
        if path in paths or not claim.question.strip():
            raise ValueError(f"duplicate claim path or empty question: {path}")
        paths.add(path)
        groups = premise_groups(claim, passages)
        if bool(groups) != claim.answerable:
            raise ValueError(f"answerable claims require premises and unanswerable ones require empty premises: {path}")
        unanswerable += not claim.answerable
        required += len(groups)
        if groups and path in collected:
            audited += 1
            selected_required += len(groups)
            selected_hits += block_matches(groups, collected[path])
        excerpts = cited_excerpts(links[path], passages)
        value = value_at(artifact, path)
        if value is None:
            abstained += not claim.answerable
            if excerpts:
                raise ValueError(f"cited premises on an absent value: {path}")
            continue
        if not typed(value, node):
            raise ValueError(f"invalid derived value at {path}")
        cited = {row["segment"] for row in excerpts}
        block_hits += block_matches(groups, cited)
        matched = sum(any(overlaps(ref, excerpt, passages) for ref in group for excerpt in excerpts)
                      for group in groups)
        region_hits += matched
        row = {"question": claim.question, "answer": value, "excerpts": excerpts}
        row_id = sha256(canonical_json([source.generation, source.digest, list(path), row])).hexdigest()
        packet[row_id] = {"id": row_id, **row}
        if groups and matched == len(groups):
            covered_ids.add(row_id)

    if judgments is None:
        judgments = {}
    if not isinstance(judgments, dict) or set(judgments).difference(packet):
        raise ValueError("judgments must refer to rows of this blinded packet")
    for decision in judgments.values():
        if (not isinstance(decision, dict) or set(decision) != {"faithful", "complete"}
                or any(type(answer) is not bool for answer in decision.values())):
            raise ValueError("each judgment needs boolean faithful and complete decisions")
    covered_judgments = [judgments[key] for key in covered_ids.intersection(judgments)]
    report = {
        "source": {"generation": source.generation, "digest": source.digest},
        "answers": rate(len(packet), len(paths)),
        "selection_audit_coverage": rate(audited, len(paths) - unanswerable),
        "selection_block_recall": rate(selected_hits, selected_required),
        "premise_block_recall": rate(block_hits, required),
        "premise_region_recall": rate(region_hits, required),
        "claims_with_all_premises": rate(len(covered_ids), len(paths) - unanswerable),
        "abstention_on_unanswerable": rate(abstained, unanswerable),
        "judgment_coverage": rate(len(judgments), len(packet)),
        "quality_given_all_premises": {
            "judgment_coverage": rate(len(covered_judgments), len(covered_ids)),
            **{axis: rate(sum(j[axis] for j in covered_judgments), len(covered_judgments))
               for axis in ("faithful", "complete")},
        },
    }
    return [packet[key] for key in sorted(packet)], report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("packet", "score"))
    parser.add_argument("run", type=Path, help="directory with the pinned canonical result")
    parser.add_argument("artifact", type=Path, help="JSON result returned by run.dispatch")
    parser.add_argument("annotations", type=Path)
    parser.add_argument("--judgments", type=Path)
    args = parser.parse_args()
    if args.judgments and args.action != "score":
        parser.error("--judgments belongs to score")
    def read(path):
        return json.loads(path.read_bytes())
    packet, report = evaluate(load(args.run), read(args.artifact), read(args.annotations),
                              read(args.judgments) if args.judgments else None)
    print(json.dumps(packet if args.action == "packet" else report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
