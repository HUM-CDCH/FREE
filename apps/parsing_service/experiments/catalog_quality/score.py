"""Whole-record pairing and cell scoring. No extraction, matching or grounding code from the reader."""

import json
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass


def token(value):
    if isinstance(value, str):
        value = " ".join(unicodedata.normalize("NFC", value).split())
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def identity(record):
    key = record.get("record_id")
    kind = "id"
    if key is None:
        # Only unnumbered rows can match the sealed, unique null-ID titles.
        key, kind = record.get("title"), "unnumbered"
    if isinstance(key, str):
        folded = " ".join(unicodedata.normalize("NFKC", key).casefold().split())
        return (kind, folded) if folded else None
    if kind == "id" and type(key) in (int, float):
        return "number", key
    return None


@dataclass(frozen=True)
class Cell:
    value: str
    path: tuple  # actual indices for joining Evidence, independent of array order


def cells(record):
    """Align list members by sample ID or scalar value and occurrence within the owning list."""
    result = {}

    def visit(value, key, path):
        if isinstance(value, dict):
            for name, child in value.items():
                visit(child, (*key, name), (*path, name))
        elif isinstance(value, list):
            counts = Counter()
            for index, child in enumerate(value):
                member = token(child.get("sample_id") if isinstance(child, dict) else child)
                visit(child, (*key, (member, counts[member])), (*path, index))
                counts[member] += 1
        elif value is not None:
            result[key] = Cell(token(value), path)

    visit(record, (), ())
    return result


def _pairs(expected, actual, gold, predictions):
    by_key = {identity(row): i for i, row in enumerate(expected)}
    if None in by_key or len(by_key) != len(expected):
        raise ValueError("ambiguous gold identity")
    choices = defaultdict(list)
    for i, row in enumerate(actual):
        key = identity(row)
        if key in by_key:
            choices[by_key[key]].append(i)

    def rank(owner, i):
        matched = sum(k in gold[owner] and gold[owner][k].value == cell.value for k, cell in predictions[i].items())
        return matched, -len(predictions[i]), -i

    return {max(indices, key=lambda i: rank(owner, i)): owner for owner, indices in choices.items()}


def _overlap(box, target):
    """IoU against the printed cell, in displayed points. Whole-page boxes get no credit."""
    x0, y0, x1, y1 = box
    a, b, c, d = target
    if not (a <= (x0 + x1) / 2 <= c and b <= (y0 + y1) / 2 <= d):
        return False
    area = max(0, min(c, x1) - max(x0, a)) * max(0, min(d, y1) - max(y0, b))
    return area > 0 and area / ((c - a) * (d - b) + (x1 - x0) * (y1 - y0) - area) >= .35


def _grounding(counts, links, locations):
    if not links:
        counts["no_link"] += 1
        return
    if not all(any(link["page"] == page for page, _ in locations) for link in links):
        counts["wrong_page"] += 1
        return
    counts["page"] += 1
    page_only = False
    for link in links:
        if not link.get("boxes_pt"):
            page_only = True
            continue
        targets = [target for page, target in locations if page == link["page"]]
        if (link["kind"] != "box" or not link.get("text") or
                not all(any(_overlap(box, target) for target in targets) for box in link["boxes_pt"])):
            counts["wrong_box"] += 1
            return
    counts["page_only" if page_only else "grounded"] += 1


def score(case, records, document, done=None):
    """Return additive counts only. Unpaired predictions stay in every relevant denominator."""
    gold = {i: cells(row) for i, row in enumerate(case.records)}
    predictions = {i: cells(row) for i, row in enumerate(records)}
    pairs = _pairs(case.records, records, gold, predictions)
    counts = Counter(documents=1, expected_records=len(gold), predicted_records=len(predictions), paired=len(pairs),
                     empty=int(not gold), empty_correct=int(not gold and not predictions),
                     exact_records=0, duplicate_records=0, spurious_records=0,
                     duplicate_cells=0, misassigned_cells=0, spurious_cells=0)
    gold[None], predictions[None], pairs[None] = cells(case.document), cells(document), None
    counts["expected_cells"] = sum(map(len, gold.values()))
    counts["predicted_cells"] = sum(map(len, predictions.values()))
    counts["expected_document_cells"] = len(gold[None])
    counts["predicted_document_cells"] = len(predictions[None])
    links = defaultdict(list)
    if done is not None:
        counts.update(page=0, grounded=0, wrong_page=0, wrong_box=0, no_link=0, page_only=0,
                      misassigned_with_box=0, correct_conflicts=0)
        for link in done.links:
            links[tuple(link["path"])].append(link)

    # Did a wrong value actually belong to another record or sample at this same schema path?
    def field_value(cell):
        return tuple(k for k in cell.path if isinstance(k, str)), cell.value

    wanted = {field_value(cell) for row in gold.values() for cell in row.values()}

    def member_path(path):
        return tuple(p if isinstance(p, str) else p[0] for p in path)

    seen = {identity(records[i]) for i in pairs if i is not None}
    for i, row in predictions.items():
        key = identity(records[i]) if i is not None else None
        duplicate = i not in pairs and key is not None and key in seen
        if i not in pairs:
            counts["duplicate_records" if duplicate else "spurious_records"] += 1
            seen.add(key)
        expected = gold[pairs[i]] if i in pairs else {}
        prefix = ("records", i) if i is not None else ("document_values",)
        # Repeated members beyond the gold multiplicity can only be false positives.
        members = {member_path(k) for k in expected}
        matched = 0
        for k, cell in row.items():
            if k in expected and cell.value == expected[k].value:
                matched += 1
                if done is not None:
                    _grounding(counts, links[prefix + cell.path], case.locations[pairs[i], *expected[k].path])
            elif duplicate or (k not in expected and member_path(k) in members):
                counts["duplicate_cells"] += 1
            elif field_value(cell) in wanted:
                counts["misassigned_cells"] += 1
                if done is not None and any(link.get("boxes_pt") for link in links[prefix + cell.path]):
                    counts["misassigned_with_box"] += 1
            else:
                counts["spurious_cells"] += 1
        counts["matched"] += matched
        if i is None:
            counts["matched_document_cells"] = matched
        elif i in pairs and matched == len(row) == len(expected):
            counts["exact_records"] += 1

    counts["missing_records"] = counts["expected_records"] - counts["paired"]
    counts["missing_cells"] = counts["expected_cells"] - counts["matched"]
    if done is None:
        return counts

    # A conflict is right only when no value won and all typed readings kept their source pages.
    counts["expected_conflicts"] = len(case.conflicts)
    counts["predicted_conflicts"] = len(done.disagreements) + len(done.document_disagreements)
    pending = dict(case.conflicts)
    names = {node.id: node.name for node in case.schema.nodes}
    for conflict in [*done.disagreements, *done.document_disagreements]:
        i = conflict.get("record")
        if i not in pairs or len(conflict["path"]) != 1:
            continue
        key = pairs[i], conflict["path"][0]
        if key not in pending:
            continue
        field = names[key[1]]
        obj = records[i] if i is not None else document
        path = ("records", i, field) if i is not None else ("document_values", field)
        expected = sorted((token(v), [f"p{p}"]) for v, p in pending[key])
        actual = sorted((token(a["value"]), a["segments"]) for a in conflict["alternatives"])
        if field in obj and obj[field] is None and not links[path] and actual == expected:
            counts["correct_conflicts"] += 1
            del pending[key]

    unread = set(case.unread)
    complete = done.completeness
    if not complete["processing"]:
        counts["empty_correct"] = 0
    counts["pages"] = case.pages
    counts["read_pages"] = len(complete["read_pages"])
    counts["incomplete_pages"] = len(done.incomplete_pages)
    counts["coverage_correct"] = int(complete["processing"] == (not unread) and set(done.incomplete_pages) == unread
                                     and set(complete["read_pages"]) == set(range(1, case.pages + 1)) - unread)
    counts["calls"] = len(done.calls)
    counts["continuations"] = sum(c["stage"] == "continue" for c in done.calls)
    counts["failed_calls"] = sum(not c["ok"] for c in done.calls)
    return counts


def report(counts):
    def f1(metric, unit):
        total = counts["expected_" + unit] + counts["predicted_" + unit]
        return round(2 * counts[metric] / total, 6) if total else None

    metrics = {"record_f1": f1("paired", "records"), "exact_record_f1": f1("exact_records", "records"),
               "value_f1": f1("matched", "cells")}
    if "pages" in counts:
        metrics.update(page_f1=f1("page", "cells"), grounded_f1=f1("grounded", "cells"),
                       disagreement_f1=f1("correct_conflicts", "conflicts"))
    return {**metrics, "counts": dict(counts)}
