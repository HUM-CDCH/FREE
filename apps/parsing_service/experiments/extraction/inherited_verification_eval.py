"""Offline comparison of two inherited-value contracts on identical entry candidates and independent readings.

Run from the Parsing Service with .venv/bin/python -m experiments.extraction.inherited_verification_eval.
Pass --out-dir to retain the four-part synthetic rows. External audit inputs and their outputs are private.
"""
from __future__ import annotations

import argparse
import gzip
import json
import random
import re
import subprocess
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from kei_exp.kie.extract import unified
from kei_exp.kie.extract.models import as_router
from kei_exp.kie.extract.schema import Node, Schema
from tests.helpers.extraction import CountingChat, WordCounter

CONTRACTS = ("current_exact", "proposed")


def evaluate(case_id, dataset, catalog_id, original, source, node, labels, readings):
    """Score only annotated gold. A caught error is a wrong populated candidate removed by verification.
    A remaining error is a wrong final value or a source omission. A lost valid value is counted separately.
    """
    decisions, effects = {}, {}
    for mode in CONTRACTS:
        value, kind = original["value"], original["location_kind"]
        label, reading = labels[mode], readings[mode]
        agrees = None
        if kind == "inherited":
            if label is None:
                raise ValueError(f"{case_id}: missing inherited reading for {mode}")
            agrees = (unified.exact_reading_agrees(value, reading, node) if mode == "current_exact" else
                      unified.inherited_reading_agrees(value, reading, node, heading_text=source["admitted_heading"]))
            role, reason = "candidate", "verification_rejected"
            if agrees:
                reason = "typed_equality" if unified.exact_reading_agrees(value, reading, node) else "controlled_agreement"
            final, link = (value, "verification") if agrees else (None, None)
        else:
            role = "context_only_ignored" if label is not None else "not_called"
            reason = "already_lexical" if kind == "local" else "no_candidate"
            final, link = value, "lexical" if kind == "local" else None
        decisions[mode] = dict(prompt_role=role, label_asked=label, reading=reading, agrees=agrees, reason=reason)
        gold = source["gold_valid_variants"]
        scored = bool(source["gold_valid_variants"])
        def matches_gold(v):
            return any((v is None and variant is None) or unified.exact_reading_agrees(v, variant, node)
                       for variant in gold)
        valid = matches_gold(value)
        caught = scored and agrees is False and not valid
        lost = scored and agrees is False and valid
        remaining = scored and not caught and not lost and not matches_gold(final)
        effects[mode] = dict(outcome="accepted" if link else "rejected" if agrees is False else "empty",
                             final_value=final, linked_by=link, field_left_empty=final is None,
                             error_caught=caught, valid_lost=lost, error_remaining=remaining)
    return dict(case_id=case_id, dataset=dataset, catalog_id=catalog_id, original=original,
                source=source, verifier_decision=decisions, final_effect=effects)


def reconcile_flips(rows):
    """Count changed decisions and attribute duplicate reviews without changing their original gold."""
    flips = [row for row in rows if row["final_effect"]["current_exact"]["outcome"] == "rejected"
             and row["final_effect"]["proposed"]["outcome"] == "accepted"]
    reviewed_ids, reviewed_keys = set(), set()
    for row in rows:
        source = row["source"]
        if not source.get("reviewed", source["gold_source"] == "synthetic_annotation"):
            continue
        if not (row["final_effect"]["current_exact"]["valid_lost"]
                or source.get("audit_classification") == "valore_corretto_scartato_o_sospeso"):
            continue
        reviewed_ids.add(row["case_id"])
        if source.get("cross_run_key"):
            reviewed_keys.add((row["catalog_id"], source["cross_run_key"]))
    direct = sum(row["case_id"] in reviewed_ids for row in flips)
    duplicates = 0
    slots, keys = set(), set()
    for row in flips:
        source, catalog = row["source"], row["catalog_id"]
        key = source.get("cross_run_key")
        if key:
            keys.add(key)
        index = source.get("record_index")
        slots.add((catalog, index, row["original"]["field_path"]) if index is not None
                  else (catalog, key or row["case_id"]))
        if row["case_id"] not in reviewed_ids and not source.get("reviewed") and (
                source.get("cross_run_reviewed_decision_id") in reviewed_ids or (catalog, key) in reviewed_keys):
            duplicates += 1
    return dict(total_newly_accepted=len(flips), directly_reviewed=direct,
                cross_run_duplicates=duplicates, unjudged=len(flips) - direct - duplicates,
                distinct_cross_run_keys=len(keys), distinct_record_slots=len(slots))


def summarize(rows):
    result = {}
    for mode in CONTRACTS:
        decisions = [r["verifier_decision"][mode] for r in rows]
        effects = [r["final_effect"][mode] for r in rows]
        remaining = Counter(r["original"]["location_kind"] for r in rows if r["final_effect"][mode]["error_remaining"])
        caught = sum(e["error_caught"] for e in effects)
        result[mode] = dict(candidates_evaluated=sum(d["prompt_role"] == "candidate" for d in decisions),
                            agreed=sum(d["agrees"] is True for d in decisions),
                            rejected=sum(d["agrees"] is False for d in decisions),
                            errori_intercettati=caught, inherited_errors_caught=caught,
                            valori_corretti_persi=sum(e["valid_lost"] for e in effects),
                            errori_rimasti=dict(inherited_remaining=remaining["inherited"],
                                               local_remaining=remaining["local"], omissions=remaining["none"],
                                               total_remaining=sum(remaining.values())),
                            verdetti_ignorati=sum(d["prompt_role"] == "context_only_ignored" for d in decisions),
                            shared_labels=sum(bool(d["label_asked"] and d["label_asked"].startswith("R"))
                                              for d in decisions))
    return dict(cases=len(rows), catalogs=len({r["catalog_id"] for r in rows}),
                local_fields=sum(r["original"]["location_kind"] == "local" for r in rows),
                inherited_heading_changes=sum(r["source"]["intervening_heading_change"]
                                              and r["original"]["location_kind"] == "inherited" for r in rows),
                without_gold=sum(not r["source"]["gold_valid_variants"] for r in rows),
                unreviewed=sum(r["source"]["gold_source"] == "unreviewed" for r in rows),
                reconciliation=reconcile_flips(rows), **result)


@dataclass(frozen=True)
class Field:
    name: str
    kind: str
    value: Any
    quote: str | None
    reading: Any
    expected: Any
    location: str = "inherited"
    variants: tuple = ()
    allowed: tuple = ()

    def node(self):
        return Node(id=self.name, name=self.name, type=self.kind, allowed_values=list(self.allowed) or None)


@dataclass(frozen=True)
class Record:
    text: str
    fields: tuple[Field, ...]
    heading: str | None = None  # insert a section change immediately before this record
    admit_latest: bool = True


class _OriginalLabels(unified._Run):
    """Regime C originally labeled every discovered member whenever any member needed this field."""
    def _inherited_paths_for(self, number):
        return self.scalars.keys()


def _catalog(dataset, catalog_id, records):
    texts, entries, sources = {}, [], []
    nodes = {f.name: f.node() for r in records for f in r.fields}
    schema = Schema(recordDescription="One catalog entry", schemaNodes=list(nodes.values()))
    headings = []
    for i, record in enumerate(records):
        if record.heading:
            key = f"h{i}"
            texts[key] = record.heading
            headings.append(dict(segment=key, start=0, end=len(record.heading)))
        context = headings if record.admit_latest else headings[:1]
        admitted = "\n".join(texts[u["segment"]] for u in context)
        sources.append((admitted, "\n".join(texts.values()), len(headings) > 1))
        key = f"r{i}"
        texts[key] = record.text
        entries.append(dict(ranges=[dict(segment=key, start=0, end=len(record.text))], context=list(context)))
    by_text = {r.text: i for i, r in enumerate(records)}
    fields = [{f.name: f for f in r.fields} for r in records]
    traces = {}
    for mode, runner in zip(CONTRACTS, (_OriginalLabels, unified._Run), strict=True):
        trace = {}

        def answer(system, user, reply_schema):
            if system.startswith("Read the source independently for each marked record"):
                field = user.split("\n### FIELD\n")[1].splitlines()[0]
                marked = re.findall(r"^### RECORD (R\d+)\n(.*?)\n### END RECORD \1$", user, re.M | re.S)
                requested = [(label, by_text[body], field) for label, body in marked]
            else:
                body = user.split("### RECORD\n", 1)[1].split("\n### END RECORD", 1)[0]
                i = by_text[body]
                if system.startswith("You extract"):
                    reply = dict.fromkeys(nodes)
                    for name, f in fields[i].items():
                        if f.value is not None:
                            reply[name] = dict(value=f.value, quote=f.quote)
                    return reply
                requested = [(label, i, name) for label, name in re.findall(r"^(C\d+): (.+)$", user, re.M)]
            if [r[0] for r in requested] != list(reply_schema["properties"]):
                raise ValueError("record markers disagree with verifier reply schema")
            result = {}
            for label, i, name in requested:
                reading = fields[i][name].reading if name in fields[i] else None
                if (i, name) in trace:
                    raise ValueError(f"{catalog_id}: duplicate label for record {i}, field {name}")
                trace[i, name] = (label, reading)
                result[label] = reading
            return result

        counter = WordCounter()
        chat = as_router(CountingChat(answer))
        stages = {stage: dict(input_tokens=12000, output_tokens=2048) for stage in ("entry", "verification")}
        run = runner(schema, unified._Budget(chat, dict.fromkeys(("fields", "reasoning"), counter), stages),
                     texts, dict(headings=True, overlap=3, candidates=128, splits=6), entries=entries)
        works = [run.entry(i, entry) for i, entry in enumerate(entries)]
        traces[mode] = trace
    rows = []
    for i, record in enumerate(records):
        admitted, context, changed = sources[i]
        for f in record.fields:
            labels, readings = {}, {}
            for mode in CONTRACTS:
                labels[mode], readings[mode] = traces[mode].get((i, f.name), (None, None))
            row = evaluate(f"{catalog_id}/{i}/{f.name}", dataset, catalog_id,
                           dict(value=f.value, quote=f.quote, field_path=f.name, field_type=f.kind,
                                location_kind=f.location),
                           dict(admitted_heading=admitted, context_text=context, record_text=record.text,
                                intervening_heading_change=changed, gold_expected=f.expected,
                                gold_valid_variants=list(dict.fromkeys((f.expected, *f.variants))),
                                gold_source="synthetic_annotation"),
                           f.node(), labels, readings)
            actual = next((leaf for leaf in works[i].found if leaf.path == (f.name,) and leaf.kind == "accepted"), None)
            link = ("verification" if actual.verified else "lexical") if actual else None
            effect = row["final_effect"]["proposed"]
            if (works[i].record.get(f.name), link) != (effect["final_value"], effect["linked_by"]):
                raise ValueError(f"{row['case_id']}: annotation and production settlement disagree")
            rows.append(row)
    return rows


def build_synthetic_regime_c_suite():
    dataset = "synthetic_regime_c"
    def region(value, reading, gold, *, quote=None, location="inherited", variants=()):
        return Field("region", "string", value, quote if quote is not None else value, reading, gold,
                     location, variants)
    district = "District Oakridge"
    rows = _catalog(dataset, "mixed-register", [
        Record("Item A. First seal.", (region(district, "Oakridge", "Oakridge", variants=(district,)),), district),
        Record("Item B. Region Ashport.", (region("Ashport", "Ashport", "Ashport", location="local"),)),
        Record("Item C. Unassigned seal.", (region(None, None, None, location="none"),)),
        Record("Item D. Fourth seal.", (region(district, "District Pine", "District Pine"),), "District Pine", False)])
    # A longer independent reading can also confirm the short entry. A second reader can share an error:
    # both read the prior section even though the next one has superseded it.
    rows.extend(_catalog(dataset, "standing-heading", [
        Record("Item A. Stamped disc.", (region("Eldora", "District Eldora", "Eldora"),), "District Eldora"),
        Record("Item B. Cast disc.", (region("Eldora", "Eldora", "Valen"),), "District Valen", False)]))
    pairs = [
        ("the ward at Northgate", "Northgate", True), ("ward at Northgate", "Northgate", True),
        ("Province of Valen", "Valen", True), ("Côte d'Or", "Cote d'Or", True),
        ("Oakridge (Highland)", "Oakridge", True), ("Northgate", "Southport", False),
        ("New Haven", "Haven", False), ("East River", "River", False), ("Section 1", "Section", False),
        ("St-Veyra", "Veyra", False), ("District", "District Oakridge", False),
        ("Pine, Oakridge", "Oakridge", False), ("formerly Oakridge", "Oakridge", False),
        ("District Pine", "District Oakridge", False)]
    controls = [("string", *pair) for pair in pairs]
    controls.extend([("integer", 17, 18, False), ("date", "2132-04-03", "2132-04-13", False)])
    for i, (kind, candidate, reading, valid) in enumerate(controls):
        field = Field("section", kind, candidate, str(candidate), reading, reading,
                      variants=(candidate,) if valid else ())
        # The second section supersedes the first. Its old heading is still admitted by the frozen discovery.
        records = [Record("Item A. Initial piece.", (Field("section", kind, candidate, str(candidate),
                                                           candidate, candidate),), str(candidate))]
        records.append(Record("Item B. Next piece.", (field,), None if valid else str(reading), valid))
        rows.extend(_catalog(dataset, f"section-{i+1}", records))
    return rows


def build_synthetic_validation_suite():
    rows = []
    # Each source has five entries spanning two sections. Every entry has four annotated local fields.
    catalogs = [
        ("archaeological-registry", "District", "Velora", "Orrin", "material"),
        ("maritime-log", "Parish", "Pelora", "Aven", "address"),
        ("botanical-ledger", "Ward", "Torvale", "Miren", "mass"),
        ("parcel-inventory", "County of", "Eldora", "Keston", "sealed"),
        ("mint-register", "Province of", "Dovren", "Arlen", "sex")]
    for catalog, qualifier, first, second, special in catalogs:
        records = []
        for i in range(5):
            current = first if i == 0 else second
            heading = f"{qualifier} {current}"
            value = f"{qualifier} {first}" if i == 2 else heading if i % 2 == 0 else current
            inherited = Field("region", "string", value, value, current, current, variants=(heading,))
            number, footnote, date = 130+i, 31+i, f"2134-02-{i+10}"
            source = f"Item {number}. Footnote {footnote}. Date {date}. Mark VX-{i}."
            def local(name, kind, candidate, quote, expected, allowed=()):
                return Field(name, kind, candidate, quote, None, expected, "local", allowed=allowed)
            identifier = footnote if i == 1 else number
            local_fields = [local("id", "integer", identifier, str(identifier), number),
                            local("date", "date", date, date, date),
                            local("mark", "verbatim-string", f"VX-{i}", f"VX-{i}", f"VX-{i}")]
            if special == "material":
                source += " Case: tin. Contents: clay."
                v = "tin" if i == 3 else "clay"
                extra = local("material", "string", v, v, "clay", ("tin", "clay"))
            elif special == "address":
                source += " Destination: Moss Quay. Owner address: Fern Row."
                v = "Moss Quay" if i == 3 else "Fern Row"
                extra = local("owner_address", "string", v, v, "Fern Row")
            elif special == "mass":
                source += " Gross mass: 3.75. Dry mass: 2.25."
                v = 3.75 if i == 3 else 2.25
                extra = local("dry_mass", "number", v, str(v), 2.25)
            elif special == "sealed":
                source += " Container sealed. Parcel open."
                extra = local("parcel_sealed", "boolean", i == 3, "Container sealed" if i == 3 else "Parcel open", False)
            else:
                source += " Figure: female. Age depicted: 32."
                v = "32" if i == 3 else "female"
                extra = local("depicted_sex", "string", v, v, "female")
            records.append(Record(source, (inherited, *local_fields, extra), heading if i < 2 else None,
                                  admit_latest=i != 2))
        rows.extend(_catalog("synthetic_validation_5_catalogs", catalog, records))
    return rows


def replay_regime_c(path):
    groups = defaultdict(list)
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            o = row.get("observed", row)
            if o.get("unified_defaults", 12) != 12:
                continue
            groups[o["extraction_id"], o["capture_id"], o["field_path"]].append((o, row.get("interpretation", {})))
    rows = []
    for group in groups.values():
        group.sort(key=lambda pair: (pair[0].get("record_index") is None, pair[0].get("record_index")))
        targets = [o["decision_id"] for o, _ in group if o["entry_value"] is not None
                   and o.get("final_effect") != "not_applied_already_lexical"]
        for o, review in group:
            case, value = o["decision_id"], o["entry_value"]
            kind = "none" if value is None else "inherited" if case in targets else "local"
            field = o["field_path"]
            node = Node(id=field, name=field, type=o["field_type"], allowed_values=o.get("allowed_values"))
            shared = o.get("call_mode", "").startswith("shared")
            old = o["verification_label_local"]
            complete = len(group) == o.get("verification_batch_size", len(group))
            label = old
            if kind != "inherited":
                label = None
            elif shared and complete:
                label = f"R{targets.index(case)+1}" if len(targets) > 1 else "C1"
            # With an incomplete historic capture the omitted siblings' roles are unknown. Retain the observed
            # identifier and flag it, rather than inventing the new ordinal for this fixed reading.
            gold = review.get("expected_value")
            variants = review.get("gold_valid_variants", [gold])
            scored = review.get("reviewed", False) and (
                gold is not None or review.get("audit_classification") != "non_applicato_gia_lessicale")
            if review.get("audit_classification") in ("valore_corretto_scartato_o_sospeso", "corretto_accettato"):
                variants = list(dict.fromkeys([*variants, value]))
            heading = o.get("admitted_heading", o.get("entry_quote")) or ""
            original = dict(value=value, quote=o.get("entry_quote"), field_path=field, field_type=node.type,
                            location_kind=kind)
            gold_source = (review.get("evaluation_source") or "audit") if review.get("reviewed") else "unreviewed"
            source = dict(admitted_heading=heading, context_text=o.get("context_text"), record_text=o["record_text"],
                          intervening_heading_change=bool(o.get("intervening_heading_change") or
                                                          review.get("error_pattern") == "inherited_context_stale_heading"),
                          complete_capture=complete, gold_expected=gold, gold_valid_variants=variants if scored else [],
                          gold_source=gold_source)
            source.update(record_index=o.get("record_index"), reviewed=review.get("reviewed", False),
                          audit_classification=review.get("audit_classification"))
            for key in ("cross_run_key", "is_unique_cross_run", "cross_run_reviewed_decision_id"):
                source[key] = review[key] if review.get(key) is not None else o.get(key)
            row = evaluate(case, "regime_c_replay", o.get("document_sha256") or o.get("catalog_id") or o["extraction_id"],
                           original, source, node, dict(current_exact=old, proposed=label),
                           dict(current_exact=o["verdict_raw"], proposed=o["verdict_raw"] if label else None))
            row["final_effect"]["current_exact"].update(
                observed_outcome=o.get("final_effect"), observed_snapshot_value=o.get("final_snapshot_value"))
            rows.append(row)
    return rows


def _entry_captures(db):
    bodies = {v["id"]: v["request"]["body"] for v in db["inputs"] if "body" in v["request"]}
    replies = {v["id"]: v["output"].get("parsed") for v in db["checkpoints"]}
    entries = defaultdict(list)
    for cap in db["captures"]:
        key = cap["id"]
        if cap["descriptor"]["stage"] != "entry" or key not in bodies:
            continue
        body = bodies[key]
        match = re.search(r"^### RECORD\n(.*?)\n### END RECORD$", body["user"], re.M | re.S)
        if match:
            entries[cap["extractionId"], cap.get("selectionId"), body["record"]].append(
                (key, match[1], replies.get(key)))
    return entries


def _at_path(value, path):
    try:
        for step in path:
            value = value[step]
        return value
    except (KeyError, IndexError, TypeError):
        return None


def _lexical_fields(snapshot):
    """Object/list snapshot cells can carry several lexical producers, one per scalar path."""
    for cell in snapshot["values"]:
        root = cell["path"]
        if len(root) < 3 or root[0] != "records":
            continue
        seen = set()
        for evidence in cell.get("evidence", []):
            producer = evidence.get("producer") or {}
            path = producer.get("path", root)
            if producer.get("linked_by") != "lexical" or path[:len(root)] != root or tuple(path) in seen:
                continue
            seen.add(tuple(path))
            tail = path[len(root):]
            value = _at_path(cell["modelValue"], tail)
            if value is None or isinstance(value, (list, dict)):
                continue
            node = Node.model_validate(cell["node"])
            for step in tail:
                if isinstance(step, str):
                    node = next(child for child in node.children or [] if child.name == step)
            yield path, value, node, producer


def sample_live_local(path, size=100, seed=42):
    """Round-robin across documents and their schema fields, uniformly shuffled within each stratum."""
    if size < 1:
        raise ValueError("sample size must be positive")
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        db = json.load(stream)["live"]
    docs = {d["id"]: d["originalName"] for d in db["sourceDocuments"]}
    extractions = {e["id"]: e for e in db["extractions"]}
    executed = {(p["extractionId"], p["manifest"].get("selectionId")): p["manifest"]["execution"]["method"]["defaults"]
                for p in db.get("plans", []) if "execution" in p["manifest"]}
    captures = _entry_captures(db)
    strata = defaultdict(lambda: defaultdict(list))
    for snap in db["snapshots_latest"]:
        eid, selection = snap["extractionId"], snap.get("selectionId")
        extraction = extractions[eid]
        version = executed.get((eid, selection), extraction["requestedSettings"].get("unified", {}).get("defaults"))
        if version != 12:
            continue
        doc = extraction["sourceDocumentId"]
        for field_path, value, node, producer in _lexical_fields(snap):
            matched = []
            windows = captures[eid, selection, field_path[1]]
            for cid, record, parsed in windows:
                leaf = _at_path(parsed, field_path[2:])
                if isinstance(leaf, dict) and unified.exact_reading_agrees(leaf.get("value"), value, node):
                    matched.append((cid, record, leaf.get("quote")))
            # Keep ambiguous/missing matches visible. A lexical span alone cannot identify a window's quote.
            cid, record, quote = matched[0] if len(matched) == 1 else (None, None, None)
            stratum = tuple(s for s in field_path[2:] if isinstance(s, str))
            strata[doc][stratum].append(
                dict(document_name=docs[doc], extraction_id=eid, record_index=field_path[1], field_name=node.name,
                     field_description=node.description, field_path=field_path, modelValue=value,
                     raw=producer.get("raw"), quote=quote, record_text=record, capture_id=cid,
                     capture_matches=len(matched)))
    rng = random.Random(seed)
    documents = sorted(strata)
    rng.shuffle(documents)
    fields = {doc: sorted(strata[doc]) for doc in documents}
    for doc in documents:
        rng.shuffle(fields[doc])
        for field in sorted(strata[doc]):
            bucket = strata[doc][field]
            bucket.sort(key=lambda v: (v["extraction_id"], json.dumps(v["field_path"])))
            rng.shuffle(bucket)
    population = sum(len(bucket) for fs in strata.values() for bucket in fs.values())
    sample = []
    while documents and len(sample) < size:
        for doc in documents.copy():
            fs = fields[doc]
            field = fs.pop(0)
            bucket = strata[doc][field]
            sample.append(bucket.pop())
            if bucket:
                fs.append(field)
            if not fs:
                documents.remove(doc)
            if len(sample) == size:
                break
    return sample, dict(eligible_values=population, eligible_documents=len(strata), requested=size,
                        sampled=len(sample), seed=seed, missing_or_ambiguous_captures=sum(
                            v["capture_matches"] != 1 for v in sample),
                        by_document=dict(Counter(v["document_name"] for v in sample)),
                        by_field=dict(Counter(v["field_name"] for v in sample)))


def _write(directory, name, data):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / name).open("w", encoding="utf-8") as f:
        if name.endswith(".jsonl"):
            for row in data:
                print(json.dumps(row, ensure_ascii=False), file=f)
        else:
            print(json.dumps(data, ensure_ascii=False, indent=2), file=f)


def _private_export(value):
    path = Path(value).resolve()
    if not path.is_file():
        raise argparse.ArgumentTypeError("export must be a local file")
    tracked = subprocess.run(["git", "--literal-pathspecs", "ls-files", "--error-unmatch", "--", path.name],
                             cwd=path.parent, capture_output=True)
    if tracked.returncode == 0:
        raise argparse.ArgumentTypeError("use an untracked or gitignored local export")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--regime-c-jsonl", type=_private_export)
    parser.add_argument("--live-db-gz", type=_private_export)
    parser.add_argument("--local-sample-size", type=int, default=100)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    directory = args.out_dir
    reports = {}
    show_reconciliation = False
    if args.regime_c_jsonl or args.live_db_gz:
        directory = directory or Path(".scratch/inherited-verification")
        if args.regime_c_jsonl:
            rows = replay_regime_c(args.regime_c_jsonl)
            reports["regime_c_replay"] = summarize(rows)
            show_reconciliation = any(row["source"].get("cross_run_key") or row["source"]["gold_source"] == "unreviewed"
                                      for row in rows)
            _write(directory, "regime_c_replay.jsonl", rows)
            _write(directory, "regime_c_summary.json", reports["regime_c_replay"])
        if args.live_db_gz:
            rows, summary = sample_live_local(args.live_db_gz, args.local_sample_size, args.seed)
            _write(directory, f"live_local_sample_{args.local_sample_size}.jsonl", rows)
            _write(directory, "live_local_summary.json", summary)
            reports["live_local"] = {k: v for k, v in summary.items() if not k.startswith("by_")}
    else:
        for suite in (build_synthetic_regime_c_suite, build_synthetic_validation_suite):
            rows = suite()
            name = rows[0]["dataset"]
            reports[name] = summarize(rows)
            if directory:
                _write(directory, name + ".jsonl", rows)
                _write(directory, name + "_summary.json", reports[name])
    print(json.dumps(reports, indent=2))
    print("\n| Dataset | Contract | Errors caught | Valid lost | Errors remaining | Ignored labels |")
    print("| --- | --- | ---: | ---: | ---: | ---: |")
    for name, report in reports.items():
        for mode in CONTRACTS:
            if mode in report:
                m = report[mode]
                print(f"| {name} | {mode} | {m['errori_intercettati']} | {m['valori_corretti_persi']} | "
                      f"{m['errori_rimasti']['total_remaining']} | {m['verdetti_ignorati']} |")


    if show_reconciliation:
        counts = reports["regime_c_replay"]["reconciliation"]
        print(f"\nNewly accepted: {counts['total_newly_accepted']}, directly reviewed: {counts['directly_reviewed']}, "
              f"cross-run duplicates: {counts['cross_run_duplicates']}, unjudged: {counts['unjudged']}, "
              f"distinct keys: {counts['distinct_cross_run_keys']}, record slots: {counts['distinct_record_slots']}.")


if __name__ == "__main__":
    main()
