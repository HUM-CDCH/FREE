"""The review-signal benchmark from captured cells to its report (PROTOCOL.md §4-§7).

    python -m experiments.review_signals prepare DATASET RESULTS WORK     populations and the models' inputs.json
    (run models.py on the server: inputs.json -> scores.json in WORK)
    python -m experiments.review_signals report DATASET WORK TUNING      scores, thresholds, arms, metrics

TUNING is a JSON list of document IDs; their families tune thresholds and every other family is held out. A family is
a template and seed: translations, rescans and methods of one document stay together.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import random
import subprocess
import time
from itertools import combinations
from pathlib import Path

from experiments.extraction.manifest import read
from experiments.review_signals import adjudication as review, registration
from experiments.review_signals.population import population
from experiments.review_signals.snapshot import scalars as snapshot_scalars
from experiments.synthetic_pdf.run import checked

STUDIO = Path(__file__).resolve().parents[4] / "apps" / "studio"
MODELS = {"nli": {"repo": "MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7"},
          "embedding": {"repo": "intfloat/multilingual-e5-base"}}
TECHNIQUES = ("token", "nli", "embedding")
BUDGETS = (0.1, 0.2, 0.4)
NEIGHBOURS = 3
MINIMUM_POPULATIONS = (5, 10, 20)
QUANTILES = (0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95, 0.98, 0.99)
RANDOM_ORDERS = 10_000
ALPHA = 0.05


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def model_inputs(built: dict) -> dict:
    rows = built["scalars"]
    return {"pairs": [{"premise": text, "hypothesis": r["hypothesis"]} for r in rows for text in r["premises"]],
            "texts": [r["embedding_text"] for r in rows],
            "evidence_texts": [r.get("embedding_evidence_text") for r in rows]}


def prepare(dataset: Path, results: Path, work: Path, revisions: dict):
    work.mkdir(parents=True, exist_ok=True)
    (work / "populations").mkdir(exist_ok=True)
    documents, cells = {}, []
    manifest = read(results / "manifest.json")
    checked(dataset, manifest["dataset"])
    checked(dataset, read(dataset / "inputs.json")["files"])
    checked(dataset, read(dataset / "parses.json")["files"])
    checked(results, read(results / "seal.json")["files"])
    for entry in sorted(manifest["cells"], key=lambda c: c["id"]):
        cell = results / "cells" / entry["id"]
        status = read(cell / "finished.json")["status"] if (cell / "finished.json").exists() else "unfinished"
        if status != "completed":
            cells.append({"cell": cell.name, "status": status})
            continue
        built = population(dataset, cell)
        if not built["scalars"]:  # snapshot admission: a nonempty population (design_draft.md, «ammissione»)
            cells.append({"cell": cell.name, "status": "empty_population"})
            continue
        path = work / "populations" / f"{cell.name}.json"
        path.write_text(json.dumps(built, ensure_ascii=False))
        cells.append({"cell": cell.name, "status": "prepared", "replayed_exactly": built["replayed_exactly"],
                      "population_sha256": digest(path)})
        documents[cell.name] = model_inputs(built)
        print(f"prepared {cell.name}: {len(built['scalars'])} scalars, replayed exactly {built['replayed_exactly']}",
              flush=True)
    models = {name: {**spec, "revision": revisions[name]} for name, spec in MODELS.items()}
    (work / "inputs.json").write_text(json.dumps({"models": models, "documents": documents}, ensure_ascii=False))
    (work / "cells.json").write_text(json.dumps(cells, indent=1))


def _median(values: list[float]) -> float:
    ordered_vals = sorted(values)
    mid = len(ordered_vals) // 2
    return ordered_vals[mid] if len(ordered_vals) % 2 else (ordered_vals[mid - 1] + ordered_vals[mid]) / 2


def _knn_distances(rows: list[dict], vectors: list, *, missing_reason) -> tuple[list[tuple[float | None, str | None]], float]:
    """Compute same-Field cosine k-NN distances and elapsed seconds."""
    clock = time.monotonic()
    fields: dict[str, list[int]] = {}
    for index, row in enumerate(rows):
        fields.setdefault(row["field"], []).append(index)
    computed: list[tuple[float | None, str | None]] = []
    for index, row in enumerate(rows):
        row["field_size"] = len(fields[row["field"]])  # the Field's values, this one included
        own = vectors[index]
        others = [vectors[n] for n in fields[row["field"]] if n != index and vectors[n] is not None]
        distances = sorted(1 - sum(a * b for a, b in zip(own, other, strict=True)) for other in others) if own else []
        raw = sum(distances[:NEIGHBOURS]) / NEIGHBOURS if len(distances) >= NEIGHBOURS else None
        base = missing_reason(row) if own is None else None if raw is not None else "neighbours"
        computed.append((raw, base))
    return computed, time.monotonic() - clock


def scored(built: dict, scores: dict) -> tuple[list[dict], float, float | None]:
    """Each scalar with its doubts (higher is more doubtful) and each abstention's reason; plus k-NN seconds.
    Entailment abstains when any linked passage is past the model's limit: that passage could have entailed the value."""
    rows, at = built["scalars"], 0
    if len(scores["entailment"]) != sum(len(r["premises"]) for r in rows) or len(scores["vectors"]) != len(rows):
        raise ValueError(f"{built['cell']}: scores do not match its inputs")
    nli_probs = scores.get("nli_probs")
    if nli_probs is not None and len(nli_probs) != len(scores["entailment"]):
        raise ValueError(f"{built['cell']}: nli_probs do not match entailment inputs")
    for row in rows:
        span = len(row["premises"])
        found = scores["entailment"][at:at + span]
        found_probs = nli_probs[at:at + span] if nli_probs is not None else None
        at += span
        row["nli"] = 1 - max(found) if found and None not in found else None
        row["nli_reason"] = None if row["nli"] is not None else "input_limit" if found else "no_evidence"
        if found_probs and all(p and "entailment" in p and "contradiction" in p for p in found_probs):
            ratios = []
            for p in found_probs:
                ent, con = p["entailment"], p["contradiction"]
                if ent + con > 0:
                    ratios.append(ent / (ent + con))
            row["nli_ratio"] = 1 - max(ratios) if len(ratios) == len(found_probs) else None
        else:
            row["nli_ratio"] = None
    knn_results, knn_seconds = _knn_distances(rows, scores["vectors"], missing_reason=lambda _: "input_limit")
    for row, (raw, base) in zip(rows, knn_results, strict=True):
        row["embedding_raw"], row["embedding_base"] = raw, base

    by_field: dict[str, list[float]] = {}
    for row in rows:
        if row["embedding_raw"] is not None:
            by_field.setdefault(row["field"], []).append(row["embedding_raw"])
    stats = {}
    for field, vals in by_field.items():
        med = _median(vals)
        mad = _median([abs(v - med) for v in vals])
        stats[field] = (med, max(mad, 1e-6))
    for row in rows:
        if row["embedding_raw"] is not None:
            med, scale = stats[row["field"]]
            row["embedding_zscore_raw"] = (row["embedding_raw"] - med) / scale
        else:
            row["embedding_zscore_raw"] = None

    knn_ev_seconds = None
    if "evidence_vectors" in scores:
        ev_vectors = scores["evidence_vectors"]
        if len(ev_vectors) != len(rows):
            raise ValueError(f"{built['cell']}: evidence_vectors do not match its inputs")
        ev_results, knn_ev_seconds = _knn_distances(
            rows, ev_vectors, missing_reason=lambda r: "no_evidence" if not r["premises"] else "input_limit")
        for row, (raw, base) in zip(rows, ev_results, strict=True):
            row["embedding_evidence_raw"] = raw
            row["embedding_evidence_base"] = base
    return rows, knn_seconds, knn_ev_seconds


def embedding(rows: list[dict], minimum: int):
    """The minimum population is part of the technique's version: a smaller Field abstains."""
    for row in rows:
        small = row["field_size"] < minimum
        row["embedding"] = None if small else row["embedding_raw"]
        row["embedding_reason"] = "population" if small else row["embedding_base"]
        row["embedding_zscore"] = None if small else row.get("embedding_zscore_raw")
        if "embedding_evidence_raw" in row:
            row["embedding_evidence"] = None if small else row["embedding_evidence_raw"]
            row["embedding_evidence_reason"] = "population" if small else row.get("embedding_evidence_base")


# --- work and errors found -------------------------------------------------------------------------------------------

def curve(rows: list[dict], actions: list[dict]) -> list[tuple[int, list[dict]]]:
    """(cost so far, scalars newly inspected) after each action. One unit per original scalar, inspected once: an
    action on a whole value inspects its scalars not yet inspected, credited when the action ends; a table cell
    approved on its own inspects that cell; approving a cell already inspected with its value costs nothing."""
    leaves = {}
    for row in rows:
        leaves.setdefault(row["value"], []).append(row)
    done, points, cost = set(), [], 0
    by_key = {row["key"]: row for row in rows}
    for action in actions:
        if action["cell"]:
            fresh = [by_key[action["key"]]] if action["key"] not in done else []
        else:
            fresh = [row for row in leaves.get(action["owner"], []) if row["key"] not in done]
        done.update(row["key"] for row in fresh)
        cost += len(fresh)
        points.append((cost, fresh))
    if cost != len(rows):
        raise ValueError(f"a walk inspected {cost} of {len(rows)} scalars")
    return points


def found_by(points, total: int, budget_share: float, endpoint: str) -> list[dict]:
    """The errors found within ⌈share·W⌉ units of work; an action that ends past the budget gives no credit."""
    budget = math.ceil(budget_share * total)
    return [row for cost, fresh in points if cost <= budget for row in fresh if row[endpoint]]


def area(points, total: int, endpoint: str, until=0.4) -> float:
    """∫₀^0.4 errors found within ⌈b·W⌉ units db, divided by 0.4: exact for the step curve."""
    found, cumulative, at = {}, 0, 0
    for cost, fresh in points:
        cumulative += sum(bool(row[endpoint]) for row in fresh)
        found[cost] = cumulative
    integral, best = 0.0, 0
    for k in range(1, total + 1):
        if (k - 1) / total >= until:
            break
        best = found.get(k, best)
        integral += best * (min(k / total, until) - (k - 1) / total)
        at = k
    return integral / until if at else 0.0


def measured(rows, actions, endpoint) -> dict:
    points, total = curve(rows, actions), len(rows)
    result = {f"{endpoint}@{b}": len(found_by(points, total, b, endpoint)) for b in BUDGETS}
    result[f"{endpoint}@area"] = area(points, total, endpoint)
    if endpoint == "error":
        result["classes@0.2"] = {}
        for row in found_by(points, total, 0.2, endpoint):
            result["classes@0.2"][row["class"]] = result["classes@0.2"].get(row["class"], 0) + 1
    return result


def ordered(rows: list[dict], order: list[int]) -> list[dict]:
    """Actions of a researcher who takes scalars in `order`, deciding as the Studio walk does: a correct cell alone,
    anything else as its whole value."""
    actions, decided, approved = [], set(), set()
    for index in order:
        row = rows[index]
        if row["value"] in decided or row["key"] in approved:
            continue
        if row["cell"] and not row["error"]:
            approved.add(row["key"])
            actions.append({"key": row["key"], "owner": row["value"], "cell": True})
        else:
            decided.add(row["value"])
            actions.append({"key": row["key"], "owner": row["value"], "cell": False})
    return actions


def alone_order(rows: list[dict], technique: str) -> list[int]:
    """Scalar indices ordered by a technique: most doubtful first; ties and abstentions in document order."""
    judged = sorted((i for i, row in enumerate(rows) if row.get(technique) is not None), key=lambda i: -rows[i][technique])
    return judged + [i for i, row in enumerate(rows) if row.get(technique) is None]


def alone(rows: list[dict], technique: str) -> list[dict]:
    """A technique's order alone: most doubtful first; ties and abstentions in document order."""
    return ordered(rows, alone_order(rows, technique))


def oracle_order(rows: list[dict], endpoint: str) -> list[int]:
    """A walk for the oracle's area: positives first, their values densest in errors per scalar first, then negatives.
    Its per-budget counts are replaced by `attainable`, which can choose a different set of values at each budget."""
    leaves, found = {}, {}
    for row in rows:
        leaves[row["value"]] = leaves.get(row["value"], 0) + 1
        found[row["value"]] = found.get(row["value"], 0) + bool(row[endpoint])
    positives = sorted((i for i, row in enumerate(rows) if row[endpoint]),
                       key=lambda i: -found[rows[i]["value"]] / leaves[rows[i]["value"]])
    return positives + [i for i, row in enumerate(rows) if not row[endpoint]]


def attainable(rows: list[dict], endpoint: str) -> dict:
    """The most `endpoint` errors any whole-action review finds within each budget: a 0/1 knapsack over values, each
    costing its scalars and worth its errors (approving correct cells alone finds nothing)."""
    cost, worth = {}, {}
    for row in rows:
        cost[row["value"]] = cost.get(row["value"], 0) + 1
        worth[row["value"]] = worth.get(row["value"], 0) + bool(row[endpoint])
    result = {}
    for share in BUDGETS:
        budget = math.ceil(share * len(rows))
        best = [0] * (budget + 1)
        for value, errors in worth.items():
            for spent in range(budget, cost[value] - 1, -1) if errors else ():
                best[spent] = max(best[spent], best[spent - cost[value]] + errors)
        result[f"{endpoint}@{share}"] = best[budget]
    return result


def hint_order(rows: list[dict], hint: str) -> list[int]:
    return [i for i, r in enumerate(rows) if r[hint]] + [i for i, r in enumerate(rows) if not r[hint]]


def hint_alone(rows: list[dict], hint: str) -> list[dict]:
    return ordered(rows, hint_order(rows, hint))


def scalar_order_from_actions(rows: list[dict], actions: list[dict]) -> list[int]:
    """Convert Studio or whole-value action sequence to the order individual scalars are first inspected."""
    by_key = {row["key"]: index for index, row in enumerate(rows)}
    leaves: dict[str, list[int]] = {}
    for index, row in enumerate(rows):
        leaves.setdefault(row["value"], []).append(index)
    seen, order = set(), []
    for action in actions:
        targets = [by_key[action["key"]]] if action["cell"] else leaves.get(action["owner"], [])
        for index in targets:
            if index not in seen:
                seen.add(index)
                order.append(index)
    if len(order) != len(rows):
        raise ValueError(f"scalar order covered {len(order)} of {len(rows)} scalars")
    return order


def scalar_measured(rows: list[dict], order: list[int], endpoint: str) -> dict:
    """Unit-cost scalar-level recall curve (cost = 1 per scalar), decoupling signal ranking from whole-value collapse."""
    total = len(rows)
    points = [(cost, [rows[index]]) for cost, index in enumerate(order, 1)]
    result = {f"{endpoint}@{b}": len(found_by(points, total, b, endpoint)) for b in BUDGETS}
    result[f"{endpoint}@area"] = area(points, total, endpoint)
    return result


def scalar_random_arm(rows: list[dict]) -> dict:
    """Exact expected unit-cost recall under uniform random scalar order (zero Monte Carlo variance)."""
    total = len(rows)
    result = {}
    for endpoint in ("error", "wrong"):
        errors = sum(bool(r[endpoint]) for r in rows)
        for b in BUDGETS:
            result[f"{endpoint}@{b}"] = (errors * min(total, math.ceil(b * total)) / total) if total else 0.0
        until = 0.4
        integral = 0.0
        for k in range(1, total + 1):
            if (k - 1) / total >= until:
                break
            integral += (errors * k / total) * (min(k / total, until) - (k - 1) / total)
        result[f"{endpoint}@area"] = integral / until if total else 0.0
    return result


def _auroc_ap(scored_pairs: list[tuple[float, bool]]) -> tuple[float | None, float | None]:
    pos = [score for score, y in scored_pairs if y]
    neg = [score for score, y in scored_pairs if not y]
    if not pos or not neg:
        return None, None
    auroc = sum(1.0 if p > n else 0.5 if p == n else 0.0 for p in pos for n in neg) / (len(pos) * len(neg))
    # Tied scores form one threshold: their positives share the precision at the end of the tie, never row order.
    groups = {}
    for score, y in scored_pairs:
        size, hits = groups.get(score, (0, 0))
        groups[score] = (size + 1, hits + y)
    seen = found = 0
    ap_sum = 0.0
    for score in sorted(groups, reverse=True):
        size, hits = groups[score]
        seen, found = seen + size, found + hits
        ap_sum += hits * found / seen
    return auroc, ap_sum / len(pos)


def ranking_stats(rows: list[dict], technique: str, endpoint: str) -> dict:
    """Threshold-free AUROC and Average Precision on judged scalars and over all scalars (abstentions last)."""
    judged = [(float(r[technique]), bool(r[endpoint])) for r in rows if r.get(technique) is not None]
    all_pairs = [(float(r[technique]) if r.get(technique) is not None else -math.inf, bool(r[endpoint])) for r in rows]
    auroc_j, ap_j = _auroc_ap(judged)
    auroc_a, ap_a = _auroc_ap(all_pairs)
    return {"judged_auroc": auroc_j, "judged_ap": ap_j, "all_auroc": auroc_a, "all_ap": ap_a}


def random_arm(rows, seed) -> dict:
    """Mean errors found over seeded random orders, both endpoints."""
    rng, sums = random.Random(seed), {}
    for _ in range(RANDOM_ORDERS):
        order = list(range(len(rows)))
        rng.shuffle(order)
        actions = ordered(rows, order)
        for endpoint in ("error", "wrong"):
            for key, value in measured(rows, actions, endpoint).items():
                if not isinstance(value, dict):
                    sums[key] = sums.get(key, 0) + value / RANDOM_ORDERS
    return sums


# --- Studio arms -----------------------------------------------------------------------------------------------------

def check(rows: list[dict], flags: dict) -> dict:
    """The `check` a producer would save (durable-contract protocol 1): label 0 for a doubtful scalar, 1 for a judged
    one; an abstention has no judgment. `flags`: key -> True doubtful, False judged fine, None abstained."""
    by_value = {}
    for row in rows:
        flag = flags.get(row["key"])
        if flag is not None:
            by_value.setdefault(row["value"], []).append({"path": row["full_path"], "status": "ok", "label": 0 if flag else 1})
    return {value: {"protocol": 1, "model": {"benchmark": "phase-1"}, "judgments": judged}
            for value, judged in by_value.items()}


def flags_of(rows, thresholds: dict, techniques) -> dict:
    """One doubt is enough (draft: «Un segnale di dubbio basta»): one judgment per scalar, label 0 when any technique
    doubts it, 1 when one judged and none doubts. Separate judgments per technique would make opposite labels
    Studio's «Automatic checks disagree» instead; that is not the producer this measures."""
    flags = {}
    for row in rows:
        seen = [row[t] >= thresholds[t] for t in techniques if row[t] is not None]
        flags[row["key"]] = any(seen) if seen else None
    return flags


def distinct_reasons(rows: list[dict], thresholds: dict, techniques) -> dict[str, list[str]]:
    """Intended Phase 1 distinct-reason flags: each doubting technique by name, or ['no_signal'] when all abstain."""
    reasons = {}
    for row in rows:
        judged = [t for t in techniques if row[t] is not None]
        if not judged:
            reasons[row["key"]] = ["no_signal"]
        else:
            flagged = [t for t in judged if row[t] >= thresholds[t]]
            if flagged:
                reasons[row["key"]] = flagged
    return reasons


def studio_walks(documents: dict, work: Path, name: str) -> dict:
    """Run the Studio harness (apps/studio/experiments/review-signals) over every document and arm."""
    if len(documents) > 16:
        walked = {}
        names = list(documents)
        for start in range(0, len(names), 16):
            chunk = {key: documents[key] for key in names[start:start + 16]}
            walked.update(studio_walks(chunk, work, f"{name}-{start:04}"))
        return walked
    source, target = work / f"harness-{name}.json", work / f"walked-{name}.json"
    source.write_text(json.dumps(documents, ensure_ascii=False))
    subprocess.run(["pnpm", "exec", "vitest", "run", "--config", "experiments/review-signals/vitest.config.ts",
                    "experiments/review-signals/order.harness.tsx"], cwd=STUDIO, check=True, capture_output=True,
                   env={**os.environ, "REVIEW_SIGNALS_INPUT": str(source.resolve()),
                        "REVIEW_SIGNALS_OUTPUT": str(target.resolve())})
    return json.loads(target.read_text())


def harness_document(built: dict, rows: list[dict], arms: dict) -> dict:
    leaves = {}
    for row in rows:
        leaves.setdefault(row["value"], []).append({"key": row["key"], "path": row["full_path"], "error": row["error"]})
    return {"values": built["values"], "fieldOrder": built["fieldOrder"], "leaves": leaves, "arms": arms}


# --- report ----------------------------------------------------------------------------------------------------------

def family(built: dict) -> str:
    return f"{built['spec']['template']}-{built['spec']['seed']}"


def bootstrap(per_document: list[dict], first: str, second: str, key: str, comparisons: int, draws=4000,
              seed=7, *, arm_field: str = "arms") -> dict:
    """The aggregate recall difference first − second, resampling families, and its one-sided lower bound at
    ALPHA / comparisons (Bonferroni: simultaneous over the planned comparisons)."""
    rng = random.Random(seed)
    grouped = {}
    for each in per_document:
        grouped.setdefault(each["family"], []).append(each)
    names = sorted(grouped)

    def difference(chosen):
        errors = sum(d["errors"] for f in chosen for d in grouped[f])
        if not errors:
            return None
        return sum(d[arm_field][first][key] - d[arm_field][second][key] for f in chosen for d in grouped[f]) / errors
    samples = sorted(x for x in (difference([rng.choice(names) for _ in names]) for _ in range(draws)) if x is not None)
    level = ALPHA / comparisons
    return {"difference": difference(names), "lower": samples[int(level * len(samples))] if samples else None,
            "level": level, "families": len(names)}


def report(dataset: Path, work: Path, tuning_documents: set[str], *, decisions=None, provisional=False, registered=False, output=None):
    if registered and provisional:
        raise ValueError("a registered report requires completed blind review")
    built = review.populations(work)
    pending = review.cases(dataset, built, registered=registered)
    label_status = review.apply(pending, built, decisions, provisional=provisional)
    statuses = read(work / "cells.json")
    scores = read(work / "scores.json")
    if scores.get("inputs_sha256") != digest(work / "inputs.json"):
        raise ValueError("scores.json was not computed from this inputs.json")
    if set(scores["documents"]) != set(built):
        raise ValueError("score and population cell sets differ")
    if registered:
        pinned = {name: {**model, "revision": registration.REVISIONS[name]} for name, model in MODELS.items()}
        if scores["models"] != pinned:
            raise ValueError("scoring models differ from the registration")
        registration.verify(dataset, tuning_documents, built, statuses)
        inputs = read(work / "inputs.json")
        if (inputs["models"] != scores["models"] or set(inputs["documents"]) != set(built)
                or any(inputs["documents"][n] != model_inputs(pop) for n, pop in built.items())):
            raise ValueError("registered model inputs differ from the prepared population")
        del inputs
    output = work if output is None else output
    output.mkdir(parents=True, exist_ok=True)
    techniques = (*TECHNIQUES, *registration.CHALLENGERS)
    rows, knn_seconds, knn_ev_seconds = {}, {}, {}
    for name, each in built.items():
        rows[name], knn_seconds[name], knn_ev_seconds[name] = scored(each, scores["documents"][name])
    tuning = {family(each) for each in built.values() if each["document"] in tuning_documents}
    tune = [name for name, each in built.items() if family(each) in tuning]
    errors_in = lambda names, endpoint="error": sum(r[endpoint] for n in names for r in rows[n])  # noqa: E731

    def recall_at_20(names, walked_or_order):
        found = sum(len(found_by(curve(rows[n], walked_or_order(n)), len(rows[n]), 0.2, "error")) for n in names)
        return found / errors_in(names) if errors_in(names) else 0.0

    # The minimum population is the embedding's tuning choice: the one whose order alone finds most at 20% work,
    # the smaller on a tie (more coverage). Also record Evidence-embedding tuning recall (PROTOCOL.md §4).
    def alone_recall(candidate, key="embedding"):
        for name in rows:
            embedding(rows[name], candidate)
        return recall_at_20(tune, lambda n: alone(rows[n], key))
    minimum = max(MINIMUM_POPULATIONS, key=lambda candidate: (alone_recall(candidate), -candidate))
    for name in rows:
        embedding(rows[name], minimum)
    embedding_tuning_comparison = {
        "value_only_recall_at_20": alone_recall(minimum, "embedding"),
        "evidence_text_recall_at_20": alone_recall(minimum, "embedding_evidence")
        if any("embedding_evidence" in r for n in tune for r in rows[n]) else None,
    }

    for own in rows.values():
        for r in own:
            r["token_margin"] = r.get("token_margin")
            r["token_margin_reason"] = r["token_reason"] or ("no_top_two" if r["token_margin"] is None else None)
            r["nli_ratio_reason"] = r["nli_reason"] or ("no_class_probabilities" if r["nli_ratio"] is None else None)
            small = r["field_size"] < 10
            r["embedding_zscore"] = None if small else r["embedding_zscore_raw"]
            r["embedding_zscore_reason"] = "population" if small else r["embedding_base"]

    # Each threshold maximizes Studio + technique's recall at 20% work on tuning documents; fewer flags on a tie.
    # Candidates: the tuning multiset scores at fixed upper quantiles, their maximum, and no flag at all.
    thresholds, tuning_recall = {}, {}
    for technique in techniques:
        values = sorted(r[technique] for n in tune for r in rows[n] if r[technique] is not None)
        candidates = sorted({values[min(len(values) - 1, math.ceil(q * (len(values) - 1)))] for q in QUANTILES}
                            | {values[-1]}) + [math.inf] if values else [math.inf]
        arms = {f"{technique}@{n}": c for n, c in enumerate(candidates)}
        documents = {name: harness_document(built[name], rows[name], {
            arm: {"checks": check(rows[name], flags_of(rows[name], {technique: threshold}, [technique]))}
            for arm, threshold in arms.items()}) for name in tune}
        walked = studio_walks(documents, output, f"tune-{technique}")

        def objective(arm):
            flagged = sum(r[technique] is not None and r[technique] >= arms[arm] for n in tune for r in rows[n])
            return recall_at_20(tune, lambda n: walked[n][arm]), -flagged
        tuning_recall[technique] = {("none" if math.isinf(arms[arm]) else repr(arms[arm])): objective(arm)[0]
                                    for arm in arms}
        thresholds[technique] = arms[max(arms, key=objective)]

    arms = {"studio": {}, "studio-no_source": {"drop": "no_source"}, "studio-not_exact": {"drop": "not_exact"}}
    documents = {}
    for name in rows:
        own = dict(arms)
        for technique in techniques:
            own[f"studio+{technique}"] = {"checks": check(rows[name], flags_of(rows[name], thresholds, [technique]))}
        own["studio+all"] = {"checks": check(rows[name], flags_of(rows[name], thresholds, TECHNIQUES))}
        own["studio+all_distinct"] = {"distinct": distinct_reasons(rows[name], thresholds, TECHNIQUES)}
        documents[name] = harness_document(built[name], rows[name], own)
    walked = studio_walks(documents, output, "report")

    variant_keys = [k for k in ("token_max", "nli_ratio", "embedding_zscore", "embedding_evidence")
                    if any(r.get(k) is not None for n in rows for r in rows[n])]
    per_document = []
    for name, each in built.items():
        own = rows[name]
        spec = each["spec"]
        result = {"cell": name, "document": each["document"], "family": family(each),
                  "split": "tuning" if name in tune else "holdout", "method": each["method"],
                  "strategy": each["strategy"], "provider": each.get("provider"),
                  "cohort": registration.cohort(spec), "locale": spec.get("locale", "en"),
                  "injected_ocr": bool(spec.get("ocr_substitutions")), "scalars": len(own),
                  "errors": sum(r["error"] for r in own), "wrong": sum(r["wrong"] for r in own),
                  "replayed_exactly": each["replayed_exactly"], "excluded": each["excluded"],
                  "omissions": each.get("omissions"), "ambiguous": sum(r["ambiguous"] for r in own),
                  "ownership_disputed": sum(r.get("ownership_disputed", False) for r in own),
                  "realigned": sum(r.get("realigned", False) for r in own),
                  "classes": {}, "arms": {}, "scalar_arms": {}, "variants": {}, "ranking": {}, "coverage": {}}
        for r in own:
            if r["class"]:
                result["classes"][r["class"]] = result["classes"].get(r["class"], 0) + 1
        orders = dict(walked[name])
        scalar_orders = {arm: scalar_order_from_actions(own, actions) for arm, actions in walked[name].items()}
        for technique in techniques:
            orders[technique] = alone(own, technique)
            scalar_orders[technique] = alone_order(own, technique)
        for hint in ("no_source", "not_exact"):
            orders[hint] = hint_alone(own, hint)
            scalar_orders[hint] = hint_order(own, hint)
        for arm, actions in orders.items():
            result["arms"][arm] = {**measured(own, actions, "error"), **measured(own, actions, "wrong")}
        result["arms"]["oracle"] = {
            **measured(own, ordered(own, oracle_order(own, "error")), "error"), **attainable(own, "error"),
            **measured(own, ordered(own, oracle_order(own, "wrong")), "wrong"), **attainable(own, "wrong"),
        }
        result["arms"]["random"] = random_arm(own, seed=int(hashlib.sha256(name.encode()).hexdigest()[:8], 16))
        for arm, sorder in scalar_orders.items():
            result["scalar_arms"][arm] = {**scalar_measured(own, sorder, "error"),
                                          **scalar_measured(own, sorder, "wrong")}
        result["scalar_arms"]["oracle"] = {
            **scalar_measured(own, oracle_order(own, "error"), "error"),
            **scalar_measured(own, oracle_order(own, "wrong"), "wrong"),
        }
        result["scalar_arms"]["random"] = scalar_random_arm(own)
        for technique in techniques:
            result["ranking"][technique] = {
                "error": ranking_stats(own, technique, "error"),
                "wrong": ranking_stats(own, technique, "wrong"),
            }
        for variant in variant_keys:
            vorder = alone_order(own, variant)
            result["variants"][variant] = {
                "whole": {**measured(own, ordered(own, vorder), "error"),
                          **measured(own, ordered(own, vorder), "wrong")},
                "scalar": {**scalar_measured(own, vorder, "error"),
                           **scalar_measured(own, vorder, "wrong")},
                "ranking": {"error": ranking_stats(own, variant, "error"),
                            "wrong": ranking_stats(own, variant, "wrong")},
            }
        for technique in techniques:
            prerequisite = {"token": lambda r: r["token_reason"] != "no_logprobs",
                            "nli": lambda r: bool(r["premises"]),
                            "embedding": lambda r: r["field_size"] >= minimum,
                            "embedding_zscore": lambda r: r["field_size"] >= 10,
                            "nli_ratio": lambda r: bool(r["premises"]),
                            "token_margin": lambda r: r["token_reason"] != "no_logprobs"}[technique]
            eligible = [r for r in own if prerequisite(r)]
            reasons = {}
            for r in own:
                if r[technique] is None:
                    reason = r.get(f"{technique}_reason") or "abstained"
                    reasons[reason] = reasons.get(reason, 0) + 1
            result["coverage"][technique] = {
                "judged": sum(r[technique] is not None for r in own), "eligible": len(eligible),
                "judged_eligible": sum(r[technique] is not None for r in eligible),
                "errors_judged": sum(r[technique] is not None for r in own if r["error"]),
                "flagged": sum(r[technique] is not None and r[technique] >= thresholds[technique] for r in own),
                "flagged_errors": sum(r[technique] is not None and r[technique] >= thresholds[technique]
                                      for r in own if r["error"]),
                "abstentions": reasons}
        server = scores["documents"][name]
        result["seconds"] = {"token": each.get("token_seconds"), "nli": server["nli_seconds"],
                             "embedding": server["embedding_seconds"] + knn_seconds[name],
                             "embedding_evidence": (server["embedding_evidence_seconds"] + knn_ev_seconds[name])
                             if "embedding_evidence_seconds" in server and knn_ev_seconds[name] is not None else None}
        per_document.append(result)

    names = ["oracle", "random", "studio", "studio-no_source", "studio-not_exact", *techniques, "no_source",
             "not_exact", *(f"studio+{t}" for t in techniques), "studio+all", "studio+all_distinct"]

    def aggregate(selected, endpoint, arm_field="arms"):
        errors = sum(d["errors" if endpoint == "error" else "wrong"] for d in selected)
        return {arm: {k: (sum(d[arm_field][arm][f"{endpoint}@{k}"] for d in selected) / errors if errors else None)
                      for k in (*BUDGETS, "area")} for arm in names}

    def aggregate_macro(selected, endpoint, arm_field="arms"):
        denom_key = "errors" if endpoint == "error" else "wrong"
        with_errors = [d for d in selected if d[denom_key] > 0]
        if not with_errors:
            return {arm: dict.fromkeys((*BUDGETS, "area"), None) for arm in names}
        return {arm: {k: sum(d[arm_field][arm][f"{endpoint}@{k}"] / d[denom_key] for d in with_errors)
                      / len(with_errors) for k in (*BUDGETS, "area")} for arm in names}

    groups = {"all": per_document, "tuning": [d for d in per_document if d["split"] == "tuning"],
              "holdout": [d for d in per_document if d["split"] == "holdout"],
              "holdout, injected OCR": [d for d in per_document if d["split"] == "holdout" and d["injected_ocr"]],
              "holdout, no injection": [d for d in per_document if d["split"] == "holdout" and not d["injected_ocr"]]}
    for key in ("method", "locale", "cohort"):
        for value in sorted({d[key] for d in per_document}):
            groups[f"holdout, {key} {value}"] = [d for d in per_document if d["split"] == "holdout" and d[key] == value]
    summary = {group: {endpoint: aggregate(selected, endpoint, "arms") for endpoint in ("error", "wrong")}
               for group, selected in groups.items() if selected}
    macro_summary = {group: {endpoint: aggregate_macro(selected, endpoint, "arms") for endpoint in ("error", "wrong")}
                     for group, selected in groups.items() if selected}
    scalar_summary = {group: {endpoint: aggregate(selected, endpoint, "scalar_arms") for endpoint in ("error", "wrong")}
                      for group, selected in groups.items() if selected}
    scalar_macro_summary = {group: {endpoint: aggregate_macro(selected, endpoint, "scalar_arms")
                                    for endpoint in ("error", "wrong")}
                            for group, selected in groups.items() if selected}
    planned = [(f"studio+{t}", base, f"error@{b}") for t in (*TECHNIQUES, "all", "all_distinct")
               for base in ("studio", "random") for b in (0.1, 0.2)]
    comparisons = {f"{first} vs {base} {key}": bootstrap(groups["holdout"], first, base, key, len(planned))
                   for first, base, key in planned} if groups["holdout"] else {}
    scalar_comparisons = {
        f"{first} vs {base} {key}": bootstrap(groups["holdout"], first, base, key, len(planned), arm_field="scalar_arms")
        for first, base, key in planned
    } if groups["holdout"] else {}

    def p95(values):
        values = sorted(v for v in values if v is not None)
        return values[min(len(values) - 1, math.ceil(0.95 * len(values)) - 1)] if values else None
    latency = {technique: p95(d["seconds"][technique] / d["scalars"] * 100 for d in per_document
                              if d["seconds"][technique] is not None) for technique in TECHNIQUES}
    result = {"thresholds": {t: None if math.isinf(v) else v for t, v in thresholds.items()},
              "minimum_population": minimum, "embedding_tuning_comparison": embedding_tuning_comparison,
              "tuning_recall_at_20": tuning_recall, "tuning_families": sorted(tuning),
              "summary": summary, "macro_summary": macro_summary,
              "scalar_summary": scalar_summary, "scalar_macro_summary": scalar_macro_summary,
              "comparisons": comparisons, "scalar_comparisons": scalar_comparisons,
              "latency_p95_seconds_per_100_scalars": latency, "cells": statuses,
              "adjudication": len(pending), "label_status": label_status,
              "server": {k: scores[k] for k in ("device", "gpu", "torch", "transformers", "models", "load_seconds",
                                                 "peak_memory_bytes")},
              "documents": per_document}
    result["labels_sha256"] = review.fingerprint([
        (name, row["key"], row["error"], row["wrong"], row["class"], row["causes"])
        for name in sorted(built) for row in built[name]["scalars"]])
    if registered:
        result["registration"] = {"version": 1, "dataset_config_sha256": digest(dataset / "config.json"),
                                  "tuning_documents_sha256": review.fingerprint(sorted(tuning_documents))}
        result["registered_comparisons"] = registration.comparisons(per_document)
    if provisional and decisions is None:
        index = {(name, row["key"]): row for name, pop in built.items() for row in pop["scalars"]}
        queue = []
        for case in pending:
            row = index[case["cell"], case["key"]]
            reasons = [why for why, active in (("ambiguous_evidence", row["ambiguous"]),
                                               ("ownership_disputed", row.get("ownership_disputed"))) if active]
            queue.append({"cell": case["cell"], "key": row["key"], "field": row["field"], "value": row["scalar"],
                          "causes": row["causes"], "reasons": reasons})
        (output / "adjudication.json").write_text(json.dumps(queue, ensure_ascii=False, indent=1))
    (output / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=1))
    return result


def sentinel(results: Path) -> dict:
    """Whether asking for log-probabilities changes extraction: scalar-level (primary) and whole-value published
    agreement between providers with and without them, against repeat agreement within each provider."""
    from experiments.review_signals.snapshot import snapshot
    from experiments.synthetic_pdf.evaluate import canonical

    published_scalars, published_values = {}, {}
    for cell in sorted((results / "cells").iterdir()):
        started = read(cell / "started.json")["cell"]
        if not (cell / "finished.json").exists() or read(cell / "finished.json")["status"] != "completed":
            continue
        vals = [v for v in snapshot(cell) if v["processing"] == "saved"]
        by_id = {v["id"]: v for v in vals}
        key = (started["document"], started["method"], started["provider"], started["repeat"])
        published_values[key] = {json.dumps(v["path"]): canonical(v["modelValue"]) for v in vals}
        published_scalars[key] = {
            f"{json.dumps(by_id[s['value']]['path'])}#{json.dumps(s['path'])}": canonical(s["scalar"])
            for s in snapshot_scalars(vals)
        }

    def agreement(a, b):
        keys = set(a) | set(b)
        return sum(a.get(k) == b.get(k) for k in keys) / len(keys) if keys else 1.0
    pairs = {"same provider": [], "with and without": []}
    for (one, two) in combinations(sorted(published_scalars), 2):
        if one[:2] != two[:2]:
            continue
        kind = "same provider" if one[2] == two[2] else "with and without"
        pairs[kind].append({
            "document": one[0], "method": one[1], "cells": [list(one), list(two)],
            "scalar_agreement": agreement(published_scalars[one], published_scalars[two]),
            "value_agreement": agreement(published_values[one], published_values[two]),
        })
    return {
        kind: {
            "pairs": found,
            "mean": sum(p["scalar_agreement"] for p in found) / len(found) if found else None,
            "mean_scalar_agreement": sum(p["scalar_agreement"] for p in found) / len(found) if found else None,
            "mean_value_agreement": sum(p["value_agreement"] for p in found) / len(found) if found else None,
            "identical": sum(p["scalar_agreement"] == 1 for p in found),
            "identical_values": sum(p["value_agreement"] == 1 for p in found),
        }
        for kind, found in pairs.items()
    }
