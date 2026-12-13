"""Experimental BM25/section routing for a record consisting of derived scalars."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.contexts import Context, HEADINGS, partition
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.premise_windows import PremiseWindows
from kei_exp.kie.extract.routing import BM25Index
from kei_exp.kie.extract.source_batch import render_block
from kei_exp.kie.extract.stages import Issue
from kei_exp.kie.extract.token_lineage import Reading


VERSIONS = {"bm25_sections": 1, "budgeted_sections": 2}
FRONTIER = 2
PROBE_CHARS_PER_TOKEN = 8  # Performance cutoff for speculative tokenization, not a tokenizer bound.
TARGET_CHARS = 3200  # A retrieval window; the actual request is counted before sending.
GAP = "[Noncontiguous source blocks follow]"
COMPLEMENT = """Check these remaining source blocks for this question. Select the smallest set that adds a necessary
fact, qualification, exception, contradiction or correction to the preliminary findings. Include contrary passages
even when they rule out an answer. Skip redundant restatements. Addresses in the preliminary notes are not selectable.
Only blocks in the reading window are selectable. Return the same collection reports."""
REVISIT = """Re-read this window for premises the original reading may have missed, including contrary findings.
Use the meanings in the question, table labels and the actual document text. Keep the report empty when unsupported."""


def section_windows(passages):
    """Use canonical heading labels, carrying the active heading over subdivisions. Keep every passage intact."""
    groups, primary, heading, chars = [], [], None, 0
    for p in passages:
        if primary and (p.label in HEADINGS or (chars + len(p.text) > TARGET_CHARS and primary != [heading])):
            groups.append(Context(tuple(primary), overlap=(heading,) if heading and heading not in primary else ()))
            primary, chars = [], 0
        if p.label in HEADINGS:
            heading = p
        primary.append(p)
        chars += len(p.text)
    if primary:
        groups.append(Context(tuple(primary), overlap=(heading,) if heading and heading not in primary else ()))
    return groups


def read_ranked(evidence, schema, fields, chat, counters, workers, method):
    if type(workers) is not int or workers < 1:
        raise ValueError("chunks must be a positive integer")
    workers = min(workers, FRONTIER)
    reader = PremiseWindows(evidence, schema, {}, fields)
    eligible = [p for p in evidence.passages if p.text.strip() and p.id not in reader.tools.furniture]
    if not eligible:
        raise ValueError("no eligible source passages")
    sections = section_windows(eligible)
    texts = ["\n".join(p.text for p in group.passages) for group in sections]
    index = BM25Index(texts)
    by_field = {path: index.scores(node.name + " " + (node.instruction_description or "")) for path, node in fields.items()}
    ranked = [sorted(range(len(sections)), key=lambda i: (-scores[i], i)) for scores in by_field.values()]
    order = list(dict.fromkeys(i for turn in zip(*ranked) for i in turn))
    root = Reading({n.name: None for n in fields.values()}, {})
    calls, issues, groups, route = [], [], [], []
    reports = {path: [] for path in fields}
    counter = counters["fields"]
    reserve = max(192, len(fields) * 112)
    def request(group, phase, notes):
        system, spec = reader.system, reader.spec
        extra = COMPLEMENT if phase == "complement" else REVISIT if phase == "recovery" else ""
        lines = []
        previous = None
        ordered = group.passages
        if method == "budgeted_sections":
            ordered = sorted(ordered, key=lambda p: reader.tools.positions[p.id])
        for p in ordered:
            i = reader.tools.positions[p.id] + 1
            if previous is not None and previous != i - 1:
                lines.append(GAP)
            lines.append(render_block(i, p, cells=False))
            previous = i
        return system + ("\n" + extra if extra else ""), (notes + "\n" if notes else "") + "\n".join(lines), spec

    def send(job):
        group, phase, notes = job
        system, user, spec = request(group, phase, notes)
        return complete(chat, stage="record", record=0, system=system, user=user, schema=spec,
                        counter=counter, max_tokens=reserve, minimum_reply_tokens=reserve,
                        source_only=True, require_object=True)

    def visit(planned, phase, notes=""):
        for first in range(0, len(planned), workers):
            wave = planned[first:first+workers]
            jobs = [(group, phase, notes) for group in wave]
            if workers > 1 and len(wave) > 1 and chat.runtime is None:
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    responses = list(pool.map(send, jobs))
            else:
                responses, waiting = [], False
                for job in jobs:
                    try:
                        responses.append(send(job))
                    except NeedsCall:
                        waiting = True
                if waiting:
                    raise NeedsCall()
            for group, (answer, attempts) in zip(wave, responses, strict=True):
                calls.extend(attempts)
                index = len(groups)
                if attempts[-1].ok:
                    _, problems = reader.materialize(answer, group)
                    issues.extend(problems)
                route.append({"index": index, "phase": phase, "answered": attempts[-1].ok})
                for path in fields:
                    state, ids = reader.reports(path, [group])[0] if attempts[-1].ok else ("failed", [])
                    reports[path].append({"index": index, "state": state,
                                          "segments": [reader.tools.passages[i-1].id for i in ids]})
                groups.append(group)

    def selected(path):
        return sorted({reader.tools.positions[segment]+1 for w in reports[path] for segment in w["segments"]})

    def valid(path):
        return all(w["state"] in ("selected", "none") for w in reports[path])

    def size(group, phase, notes=""):
        return counter.request_tokens(*request(group, phase, notes))

    probe_limit = PROBE_CHARS_PER_TOKEN * counter.context_tokens
    # Charge each printed address and a possible discontinuity marker without assembling source strings.
    weights = {p.id: len(p.text) + len(f"@{reader.tools.positions[p.id]+1} [page {p.page}, {p.label}] ") + len(GAP) + 2
               for p in eligible} if method == "budgeted_sections" else {}

    def quick_fit(group, phase, notes=""):
        return (sum(weights[p.id] for p in group.passages) <= probe_limit
                and size(group, phase, notes) + reserve <= counter.context_tokens)

    def sized_sections(group, phase):
        # Preserve the section title as orientation on a subdivided, budget-limited read.
        if len(group.primary) == 1 or quick_fit(group, phase):
            return [group]
        heading = group.overlap or (group.primary[:1] if group.primary[0].label in HEADINGS else ())
        def oriented(primary):
            return Context(tuple(primary), tuple(p for p in heading if p not in primary))
        return [oriented(sub.primary) for sub in partition(group.primary,
            lambda pp: quick_fit(oriented(pp), phase))]

    def frontier_reads(chosen, phase):
        batch = [sections[i] for i in chosen]
        if method == "bm25_sections":
            return batch
        if workers == 1 and len(batch) > 1:
            primary = tuple(p for group in batch for p in group.primary)
            seen = {p.id for p in primary}
            headings = []
            for group in batch:
                for p in group.overlap:
                    if p.id not in seen:
                        headings.append(p)
                        seen.add(p.id)
            joined = Context(tuple(sorted(primary, key=lambda p: reader.tools.positions[p.id])), tuple(headings))
            if quick_fit(joined, phase):
                return [joined]
        return [part for group in batch for part in sized_sections(group, phase)]

    used = set()
    budget = {}
    if method == "budgeted_sections":
        estimate = None
        if sum(weights.values()) <= probe_limit:
            whole = Context(tuple(eligible))
            estimate = size(whole, "whole")
        budget = {"whole_input_tokens": estimate, "whole_probe": "skipped_size" if estimate is None else "counted",
                  "reply_tokens_reserved": reserve, "context_tokens": counter.context_tokens}
        if estimate is not None and estimate + reserve <= counter.context_tokens:
            visit([whole], "whole")
            used.update(order)
    for start in range(0, min(len(order), FRONTIER * 2), FRONTIER):
        if len(used) == len(order):
            break
        chosen = order[start:start+FRONTIER]
        phase = "ranked" if not start else "expansion"
        visit(frontier_reads(chosen, phase), phase)
        used.update(chosen)
        if all(selected(path) or not valid(path) for path in fields):
            break

    remaining = [p for i, group in enumerate(sections) if i not in used for p in group.primary]
    if remaining:
        # Notes orient this reading only. Writers and independent checks receive entire selected canonical passages.
        outlines = []
        for path, node in fields.items():
            samples = [reader.tools.passages[i-1].text[:100] for i in selected(path)[:4]]
            if samples:
                outlines.append(node.name + ": " + " / ".join(samples))
        notes = "Preliminary excerpts (context only):\n" + "\n".join(outlines) + "\nReading window:" if outlines else ""
        def fits(passages):
            group = Context(tuple(passages))
            if method == "budgeted_sections":
                return quick_fit(group, "complement", notes)
            return size(group, "complement", notes) + reserve <= counter.context_tokens
        if method == "bm25_sections":
            visit(partition(remaining, fits), "complement", notes)
        else:
            # Search only within bounded batches: a global binary search would repeatedly tokenize the
            # unvisited suffix of a large paper. An indivisible block still goes through real call admission.
            pending, chars = [], 0
            planned = []
            for p in remaining:
                if pending and chars + weights[p.id] > probe_limit:
                    planned.extend(partition(pending, fits))
                    pending, chars = [], 0
                pending.append(p)
                chars += weights[p.id]
            if pending:
                planned.extend(partition(pending, fits))
            visit(planned, "complement", notes)

    def answers(only):
        result = {}
        for path in only:
            ids = selected(path)
            if not valid(path):
                issues.append(Issue("derived_unavailable", "a collection window was invalid, uncertain or unanswered",
                                    0, ("records", 0, *path)))
                continue
            if ids:
                node = fields[path]
                root[node.name] = None
                result[path] = reader._answer(root, node, ids, chat, counters, calls, issues)
        return result

    answers_by_path = answers(fields)
    missing = [path for path in fields if valid(path) and not answers_by_path.get(path)]
    if missing:
        # Re-open the strongest section with previously unselected blocks. Prior counterevidence stays in the pool.
        prior = {path: selected(path) for path in fields}
        recovery_order = sorted(range(len(sections)), key=lambda i: (-max(by_field[path][i] for path in missing), i))
        for i in recovery_order:
            if any(any(reader.tools.positions[p.id]+1 not in prior[path] for p in sections[i].primary) for path in missing):
                visit(frontier_reads([i], "recovery"), "recovery")
                changed = [path for path in fields if selected(path) != prior[path] or not valid(path)]
                for path in changed:
                    answers_by_path.pop(path, None)
                    root[fields[path].name] = None
                    root.sources.pop(path, None)
                answers_by_path.update(answers(changed))
                break
    for path in fields:
        if valid(path) and not selected(path):
            issues.append(Issue("derived_without_premises", "no eligible window supplied premises", 0, ("records", 0, *path)))
    links = [link for field_links in answers_by_path.values() for link in field_links]
    collection = {"version": 2, "mode": "windows", "trigger": method, "fields": [
        {"path": ["records", 0, *path], "windows": rows} for path, rows in reports.items()]}
    answered = {p.id for group, row in zip(groups, route, strict=True) if row["answered"] for p in group.primary}
    audit = {"version": VERSIONS[method], "method": method, "fanout": workers, "reads": route, **budget,
             "unanswered_primary_segments": [p.id for p in eligible if p.id not in answered],
             "eligible_segments": [p.id for p in eligible],
             "sections": [{**group.dumped(), "field_scores": {node.name: round(by_field[path][i], 8)
                           for path, node in fields.items()}} for i, group in enumerate(sections)],
             "ranked_order": order}
    return root, links, calls, issues, groups, (collection, audit)
