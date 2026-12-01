"""Paired Article value accuracy and attributed support at the pinned source generation."""
from __future__ import annotations

import json
from collections import Counter, defaultdict
from fractions import Fraction
from statistics import mean

from experiments.extraction import iterative_eval
from experiments.extraction.analyze import paired_interval
from experiments.extraction.manifest import digest
from kei_exp.kie.extract.stages import leaves
from kei_exp.kie.passages import Evidence

ARMS = ("baseline", "candidate")


def _json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _reference(gold):
    if "synthetic" in gold:
        from experiments.synthetic_pdf.generate import expected
        records = expected(gold["synthetic"], "article")
        fields = [node["name"] for node in gold["synthetic"]["schemas"]["article"]["schemaNodes"]]
        return records, fields, True
    records, fields = gold["records"], gold["fields"]
    if len(records) != 1 or not isinstance(records[0], dict):
        raise ValueError("Article gold requires one document root")
    if not fields or len(fields) != len(set(fields)) or set(records[0]) != set(fields):
        raise ValueError("gold fields must cover the Article root exactly once")
    if type(gold["exhaustive"]) is not bool:
        raise ValueError("gold must declare exhaustiveness")
    return records, fields, gold["exhaustive"]


def _claims(root, identities, *, reference=False):
    """The same leaf in differently ordered object arrays has the same identity and field.

    Ambiguous and missing object identities can enter review but cannot match an identified
    gold claim. Scalar arrays are multisets. Nested identities are scoped to their parents.
    """
    def walk(value, path, field, identity):
        if isinstance(value, dict):
            for name, item in value.items():
                yield from walk(item, (*path, name), (*field, name), identity)
        elif isinstance(value, list):
            name = identities.get(".".join(field), identities.get(field[-1]))
            counts = Counter(iterative_eval.compare_key(item[name]) for item in value
                             if isinstance(item, dict) and name in item)
            for index, item in enumerate(value):
                owner = identity
                if isinstance(item, dict):
                    key = item.get(name)
                    unique = (name and type(key) in (int, float, str) and str(key).strip()
                              and counts[iterative_eval.compare_key(key)] == 1)
                    if reference and not unique:
                        raise ValueError(f"gold object array requires a unique declared identity: {field}")
                    owner = [*identity, {"array": list(field), "field": name, "value": key}]
                    if not unique:
                        owner[-1]["ambiguous_index"] = index
                yield from walk(item, (*path, index), field, owner)
        else:
            for _, scalar in leaves(value):
                yield path, {"field": list(field), "identity": identity, "value": scalar}
    return dict(walk(root, ("records", 0), (), []))


def _claim_key(claim):
    owners = [(tuple(owner["array"]), owner["field"], iterative_eval.compare_key(owner["value"]),
               owner.get("ambiguous_index")) for owner in claim["identity"]]
    return tuple(claim["field"]), tuple(owners), iterative_eval.compare_key(claim["value"])


def _citation(evidence, link, proof):
    """Use the full selected label in the semantic arm; use only the attested quote in the candidate arm."""
    passage = evidence.by_id(link["segment"])
    cell_id = link.get("cell")
    cells = {c.cell_id: c for c in passage.table.cells} if passage.table else {}
    cell = cells[cell_id] if cell_id is not None else None
    box = cell.bbox_pt if cell else passage.bbox_pt
    if link["page"] != passage.page or box is None or list(box) != list(link["bbox_pt"]):
        raise ValueError("foreign page or geometry")
    if proof is not None:
        # The link falls back to the table box only when its precise source cell has no geometry.
        proof_cell = proof.get("cell")
        if proof["segment"] != passage.id or (cell_id != proof_cell and
                not (cell_id is None and proof_cell in cells and cells[proof_cell].bbox_pt is None)):
            raise ValueError("proof and linked origin disagree")
        cell = cells[proof_cell] if proof_cell is not None else None
    text = cell.text if cell else passage.text
    quote = proof["quote"] if proof is not None else text
    if not isinstance(quote, str) or not quote.strip() or quote not in text:
        raise ValueError("quote absent at origin")
    if proof and ("start" in proof or "end" in proof):
        start, end = proof["start"], proof["end"]
        low, high = (cell.start, cell.end) if cell else (0, len(passage.text))
        if not (type(start) is int and type(end) is int and low <= start < end <= high
                and passage.text[start:end] == quote):
            raise ValueError("quote bounds disagree with source")
    context = []
    for span in link.get("context", []):
        segment = evidence.by_id(span["segment"])
        start, end = span["start"], span["end"]
        if not (type(start) is int and type(end) is int and 0 <= start < end <= len(segment.text)):
            raise ValueError("invalid attribution range")
        context.append({"segment": segment.id, "start": start, "end": end, "quote": segment.text[start:end]})
    return {"quote": quote, "passage_text": passage.text, "origin": {"page": passage.page, "segment": passage.id,
                                      "cell": cell.cell_id if cell else None},
            "context": sorted(context, key=_json)}


def _citations(doc_id, gold, evidence, artifact, arm):
    if artifact is None:
        return [], 0
    records = artifact.get("records", [])
    if len(records) > 1:
        raise ValueError("Article must retain at most one document root")
    claims = _claims(records[0], gold.get("array_identities", {})) if records else {}
    proofs = {tuple(proof["path"]): proof for proof in artifact.get("quoted_support", [])}
    rows, invalid = [], 0
    for link in artifact.get("evidence", []):
        try:
            path = tuple(link["path"])
            claim = claims[path]
            proof = proofs[path] if arm == "candidate" else None
            citation = _citation(evidence, link, proof)
        except (KeyError, TypeError, ValueError):
            invalid += 1
            continue
        row = {"document": doc_id, "generation": evidence.generation, "digest": evidence.digest,
               **claim, **citation}
        rows.append((path, {"id": digest(_json(row).encode()), **row}))
    return rows, invalid


def _check_pair(artifacts, evidence):
    if set(artifacts) != set(ARMS):
        raise ValueError("both arms must be present, including terminal failures")
    for arm, artifact in artifacts.items():
        if artifact is None:
            continue
        if artifact.get("terminal_failure") and (artifact.get("records") or artifact.get("evidence")):
            raise ValueError("a terminal failure must be scored as an empty prediction")
        if any(artifact.get(key) != getattr(evidence, key)
               for key in ("generation", "digest", "run_id")):
            raise ValueError(f"{arm} does not belong to this pinned source")


def _synthetic_metrics(truth, evidence, artifact, arm):
    from experiments.synthetic_pdf.evaluate import evaluate

    if arm == "baseline":
        return evaluate(truth, artifact, evidence)
    # The shared synthetic scorer accepts links without quoted proofs for the semantic arm.
    # A missing or invalid candidate proof must still spend a predicted link and earn no credit.
    proofs = {tuple(p["path"]): p for p in artifact.get("quoted_support", [])}
    links = []
    for link in artifact.get("evidence", []):
        try:
            _citation(evidence, link, proofs[tuple(link["path"])])
            links.append(link)
        except (KeyError, TypeError, ValueError):
            links.append({"path": link.get("path", [])})  # scorer records a malformed link
    return evaluate(truth, {**artifact, "evidence": links}, evidence)


def review_packet(doc_id: str, gold: dict, evidence: Evidence, artifacts: dict) -> list[dict]:
    """One methods-blind union of field/identity/value and citation, in content-hash order."""
    _check_pair(artifacts, evidence)
    if "synthetic" in gold:
        return []
    packets = {}
    for arm in ARMS:
        citations, _ = _citations(doc_id, gold, evidence, artifacts[arm], arm)
        packets.update({row["id"]: row for _, row in citations})
    return [packets[key] for key in sorted(packets)]


def score_pair(doc_id: str, gold: dict, evidence: Evidence, artifacts: dict, judgments=None) -> dict:
    """Score one assigned pair. None is a terminal empty arm, never grounds for dropping a pair."""
    _check_pair(artifacts, evidence)
    records, fields, exhaustive = _reference(gold)
    top, _ = iterative_eval.artifact_fields({"records": records})
    sheet = {"path": doc_id, "sha256": digest(_json(gold).encode()), "fields": fields,
             "documents": {doc_id: [{field: top.get(field, []) for field in fields}]}}
    if not any(top.values()):
        raise ValueError("each document needs at least one populated gold claim")
    synthetic = "synthetic" in gold
    packet = review_packet(doc_id, gold, evidence, artifacts)
    judgments = {} if judgments is None else judgments
    if set(judgments) != {row["id"] for row in packet} or any(type(v) is not bool for v in judgments.values()):
        raise ValueError("need one final boolean judgment for each distinct review row in this document")
    expected = Counter() if synthetic else Counter(_claim_key(claim) for claim in
        _claims(records[0], gold.get("array_identities", {}), reference=True).values())
    result = {"document": doc_id, "exhaustive": exhaustive,
              "support_basis": "synthetic_location" if synthetic else "blinded_adjudication"}
    for arm in ARMS:
        artifact = artifacts[arm]
        scored = iterative_eval.score(sheet, {doc_id: artifact}, phase="paired", eval_id="U2",
                                      options={"exhaustive": exhaustive, "casefold": True, "numeric": True})
        saved = artifact or {}
        calls = saved.get("calls", [])
        cell = {"fields": scored["per_field"], **scored["per_document"][doc_id],
                "failed": artifact is None or saved.get("terminal_failure") is True,
                "calls": len(calls), "failed_calls": sum(not call["ok"] for call in calls),
                "issues": dict(Counter(issue["code"] for issue in saved.get("issues", []))),
                "tokens": saved.get("tokens", {}), "wall_seconds": saved.get("seconds"),
                "model_seconds": sum(call["seconds"] for call in calls),
                "rejected_candidates": dict(Counter(c["reason"] for c in saved.get("rejected", []))),
                "disagreements": len(saved.get("disagreements", []))}
        if synthetic:
            metrics = _synthetic_metrics(gold["synthetic"], evidence, {"strategy": "article", **saved}, arm)
            cell["synthetic"] = metrics
            numerator, denominator = metrics["evidence"]["supported_claims"], metrics["evidence"]["expected"]
        else:
            rows, invalid = _citations(doc_id, gold, evidence, artifact, arm)
            # Multiple approved links on one prediction earn one credit; clip the multiset by gold multiplicity.
            accepted = {path: _claim_key(row) for path, row in rows if judgments[row["id"]]}
            numerator, denominator = (Counter(accepted.values()) & expected).total(), expected.total()
            cell.update(invalid_origins=invalid, rejected_citations=sum(not judgments[row["id"]] for _, row in rows))
        cell.update(supported=numerator, gold_populated=denominator, supported_value_yield=numerator / denominator,
                    gold_without_supported_value=denominator - numerator)
        result[arm] = cell
    return result


def _paired_metric(pairs, key):
    # The gate is inclusive at -1/50 and strict at zero. Subtracting rounded rates
    # (e.g. 0.98 - 1.0) can put an exact boundary result on the wrong side.
    def rate(cell):
        if key == "f1":
            return Fraction(2 * cell["tp"], 2 * cell["tp"] + cell["fp"] + cell["fn"])
        if key == "recall":
            return Fraction(cell["tp"], cell["tp"] + cell["fn"])
        return Fraction(cell["supported"], cell["gold_populated"])

    return paired_interval([rate(pair["candidate"]) - rate(pair["baseline"]) for pair in pairs])


def summarize(pairs: list[dict]) -> dict:
    """Paired percentile intervals over documents; never pool synthetic and human support."""
    if not pairs or len({p["document"] for p in pairs}) != len(pairs):
        raise ValueError("need unique, nonempty paired documents")
    if len({(p["support_basis"], p["exhaustive"]) for p in pairs}) != 1:
        raise ValueError("separate cohorts by source of gold and exhaustiveness")
    pairs = sorted(pairs, key=lambda p: p["document"])
    exhaustive = pairs[0]["exhaustive"]
    fields_metric = "f1" if exhaustive else "recall"
    intervals = {key: _paired_metric(pairs, key) for key in (fields_metric, "supported_value_yield")}
    passes = (intervals["f1"]["percentile_95"][0] >= Fraction(-1, 50)
              and intervals["supported_value_yield"]["percentile_95"][0] > 0) if exhaustive else None
    for interval in intervals.values():
        interval["mean"] = float(interval["mean"])
        interval["percentile_95"] = [float(value) for value in interval["percentile_95"]]
    per_arm = {}
    for arm in ARMS:
        per_field = defaultdict(Counter)
        for p in pairs:
            for name, field in p[arm]["fields"].items():
                per_field[name].update({k: field[k] for k in ("tp", "fp", "fn", "exact_cells", "cells")})
        totals = sum(per_field.values(), Counter())
        def rates(counts):
            return iterative_eval._scores(counts["tp"], counts["fp"], counts["fn"], exhaustive=exhaustive)
        fields = {name: rates(counts) for name, counts in per_field.items()}
        macro = {}
        for key in ("precision", "recall", "f1"):
            defined = [f[key] for f in fields.values() if f[key] is not None]
            macro[key] = mean(defined) if defined else None
        per_arm[arm] = {"micro": rates(totals), "macro": macro, "per_field": fields,
                        "exact_cells": {"matched": totals["exact_cells"], "total": totals["cells"],
                                        "accuracy": totals["exact_cells"] / totals["cells"]}}
    return {"documents": pairs, "support_basis": pairs[0]["support_basis"], "per_arm": per_arm,
            "paired_intervals": intervals, "passes_thresholds": passes}
