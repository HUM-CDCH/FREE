"""Retained values are produced from validated stage objects, never debug files."""
from __future__ import annotations

from collections import defaultdict, deque
from contextlib import nullcontext
from uuid import NAMESPACE_URL, UUID, uuid5

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.schema import Schema, conform, typed


def record_identity(source_revision: str, scope) -> str:
    return digest(["record", source_revision, scope])


def saved_record(router, fields: dict, scope, *, record: int = 0, links=(), primary=(), disagreements=(),
                 item_segments=None):
    if getattr(router,"runtime",None) is not None:
        router.runtime.saved_record(fields, scope, record=record, links=links, primary=primary,
                                    disagreements=disagreements, item_segments=item_segments)


def discovering(router, found, lines):
    """Show discovered record starts and the current window's labelled lines during durable discovery.
    A `found` value of None clears the progress view."""
    if getattr(router,"runtime",None) is not None:
        router.runtime.discovering(found, lines)


def ahead(router):
    """A scope whose calls a durable run admits before the round's earlier ones (`CapturePlanner.ahead`)."""
    runtime = getattr(router,"runtime",None)
    return nullcontext() if runtime is None else runtime.ahead()


def plan_execution(router, stage, execution):
    if getattr(router,"runtime",None) is not None:
        router.runtime.plan_execution(stage,execution)


def plan_records(router, stage, scopes, *, partial=False):
    if getattr(router,"runtime",None) is not None:
        router.runtime.plan_records(stage,scopes,partial=partial)


def _item_key(value):
    """Compare JSON objects independent of key order and numbers by their stored decimal value."""
    if isinstance(value, dict):
        return frozenset((name, _item_key(item)) for name, item in value.items())
    if isinstance(value, list):
        return tuple(_item_key(item) for item in value)
    return scalar_key(value)


def _at(value, path):
    for step in path:
        if isinstance(step, int):
            value = value[step] if isinstance(value, list) and step < len(value) else None
        else:
            value = value.get(step) if isinstance(value, dict) else None
    return value


def _leaf_choices(value, path, choices):
    if isinstance(value, dict):
        return {p: c for k, v in value.items() for p, c in _leaf_choices(v, (*path, k), choices).items()}
    if isinstance(value, list):
        return {p: c for i, v in enumerate(value) for p, c in _leaf_choices(v, (*path, i), choices).items()}
    return {path: choices[path] if path in choices else ({_item_key(value)} if value is not None else set())}


def _spans_map(links):
    regions, owners = defaultdict(list), defaultdict(set)
    for link in links:
        path = tuple(link["path"][3:])
        key = _item_key(link["alternativeValue"]) if "alternativeValue" in link else None
        spans = (link.get("location") or {}).get("spans") or link.get("context") or ()
        coords = [(s["segment"], s["start"], s["end"]) for s in spans]
        regions[path, key].extend(coords)
        if coords and len(path) >= 2 and isinstance(path[-2], int) and (link.get("location") or link.get("verbatim")):
            owners[path[:-2], path[-1], tuple(coords)].add(path[-2])
    return regions, owners


def _match_item(earlier, item, source, destination, available, old_choices, new_choices, old_info, new_info):
    old_spans, old_owners = old_info
    new_spans, new_owners = new_info
    incoming = _leaf_choices(item, source, new_choices)
    best, best_score, tie = None, None, False
    for i in available:
        target = (*destination, i)
        previous_item = earlier[i]
        witnesses = 0
        if isinstance(item, dict) and isinstance(previous_item, dict):
            for field, value in item.items():
                previous_value = previous_item.get(field)
                p, q = (*target, field), (*source, field)
                if (previous_value is None or value is None or isinstance(value, (list, dict))
                        or p in old_choices or q in new_choices):
                    continue
                key = _item_key(value)
                if key != _item_key(previous_value):
                    continue
                a = old_spans.get((p, key)) or old_spans.get((p, None), ())
                b = new_spans.get((q, key)) or new_spans.get((q, None), ())
                if (a and a == b
                        and old_owners.get((p[:-2], p[-1], tuple(a))) == {p[-2]}
                        and new_owners.get((q[:-2], q[-1], tuple(b))) == {q[-2]}):
                    witnesses += 1
        if witnesses:
            score = (2, witnesses, 0)
            if best_score is None or score > best_score:
                best, best_score, tie = i, score, False
            elif score == best_score:
                tie = True
            continue
        saved = _leaf_choices(previous_item, target, old_choices)
        matches = span_hits = disjoint = 0
        for p, in_vals in incoming.items():
            rel = p[len(source):]
            q = (*target, *rel)
            old_vals = saved.get(q, set())
            if not in_vals or not old_vals:
                continue
            common = in_vals & old_vals
            if not common:
                if q not in old_choices and p not in new_choices and not any(isinstance(s, int) for s in rel):
                    disjoint += 1
                continue
            matches += 1
            for key in common:
                a = old_spans.get((q, key)) or old_spans.get((q, None), ())
                b = new_spans.get((p, key)) or new_spans.get((p, None), ())
                if a and b:
                    if any(s == t and x < v and u < y for s, x, y in a for t, u, v in b):
                        span_hits += 1
                    else:
                        disjoint += 1
        if matches and not disjoint:
            score = (1 if span_hits else 0, span_hits, matches)
            if best_score is None or score > best_score:
                best, best_score, tie = i, score, False
            elif score == best_score:
                tie = True
    return None if tie else best


def merge_contribution(node, earlier, later, conflicts, held=None, path=(), *, reread: bool = False,
                       fresh_subtrees=None, matched_subtrees=None, historical_segments=frozenset(),
                       item_segments=None, names=(), indexed=None, destination=()):
    """Merge one adopted Article value. On request, record (reading path, published path) for each
    fresh or confirmed subtree. Only fresh subtrees supply token signals. Conflict paths use schema IDs."""
    if held and path in held:  # a carried Value Disagreement keeps its place empty
        if later is not None and later not in held[path]:
            conflicts.append({"path": list(path), "historical": None, "proposed": later})
        elif matched_subtrees is not None and any(isinstance(step, int) for step in destination):
            matched_subtrees.append((names, destination))
        return None
    if later is None:
        return earlier
    if earlier is None:
        if fresh_subtrees is not None:
            fresh_subtrees.append((names, destination))
        return later
    if node["type"] == "object":
        return {child["name"]: merge_contribution(child, earlier.get(child["name"]), later.get(child["name"]),
                    conflicts, held, (*path, child["id"]), reread=reread,
                    fresh_subtrees=fresh_subtrees, matched_subtrees=matched_subtrees, names=(*names, child["name"]),
                    historical_segments=historical_segments, item_segments=item_segments, indexed=indexed,
                    destination=(*destination, child["name"]))
                for child in node.get("children", [])}
    if node["type"] == "array":
        # A reread can account for each historical occurrence once, in any order.
        remaining = defaultdict(deque)
        indexed_list = bool(indexed and (
            any(p[:len(destination)] == destination and len(p) > len(destination) and isinstance(p[len(destination)], int) for p in indexed[0])
            or any(p[:len(names)] == names and len(p) > len(names) and isinstance(p[len(names)], int) for p in indexed[1])
        ))
        available = dict.fromkeys(range(len(earlier))) if reread and indexed_list else {}
        if reread and not indexed_list:
            for index, item in enumerate(earlier):
                remaining[_item_key(item)].append(index)
        merged = list(earlier)
        for i, item in enumerate(later):
            source = (*names, i)
            segments = item_segments.get(source) if item_segments else None
            if reread and not (historical_segments and segments and segments.isdisjoint(historical_segments)):
                if indexed_list:
                    index = _match_item(earlier, item, source, destination, available, *indexed)
                    available.pop(index, None)
                else:
                    matches = remaining.get(_item_key(item))
                    index = matches.popleft() if matches else None
                if index is not None:
                    target = (*destination, index)
                    if indexed_list and isinstance(item, dict) and node.get("children"):
                        if matched_subtrees is not None:
                            matched_subtrees.append((source, target))
                        merged[index] = merge_contribution(
                            {"type": "object", "children": node["children"]}, earlier[index], item, conflicts, held,
                            (*path, str(index)), reread=True, fresh_subtrees=fresh_subtrees,
                            matched_subtrees=matched_subtrees, historical_segments=historical_segments,
                            item_segments=item_segments, names=source, indexed=indexed, destination=target)
                    elif matched_subtrees is not None:
                        matched_subtrees.append((source, target))
                    continue
            if fresh_subtrees is not None:
                fresh_subtrees.append((source, (*destination, len(merged))))
            merged.append(item)
        return merged
    if later == earlier:
        if matched_subtrees is not None:
            matched_subtrees.append((names, destination))
        return earlier
    conflicts.append({"path":list(path),"historical":earlier,"proposed":later})
    return earlier


def _reading_path(node, path):
    names = []
    for step in path:
        if node["type"] == "array":
            names.append(int(step))
            node = {"type": "object", "children": node["children"]} if "children" in node else {"type": node["itemType"]}
        else:
            node = next(child for child in node["children"] if child["id"] == step)
            names.append(node["name"])
    return tuple(names)


def adopted(node, earlier, carried, later, fresh, *, reread: bool = False, fresh_subtrees=None,
            matched_subtrees=None, historical_segments=frozenset(), item_segments=None, occurrence_links=((), ())):
    """Retain historical disagreements. An appended or reordered item takes its published index."""
    held = {tuple(entry["path"]): [a["value"] for a in entry["alternatives"]] for entry in carried}
    conflicts, kept, incoming = [], [], []
    fresh_subtrees = [] if fresh_subtrees is None else fresh_subtrees
    matched_subtrees = [] if matched_subtrees is None else matched_subtrees
    indexed = None
    if reread and (carried or fresh):
        old_choices = {_reading_path(node, e["path"]): {_item_key(a["value"]) for a in e["alternatives"]} for e in carried}
        new_choices = {_reading_path(node, e["path"]): {_item_key(a["value"]) for a in e["alternatives"]} for e in fresh}
        indexed = (old_choices, new_choices, _spans_map(occurrence_links[0]), _spans_map(occurrence_links[1]))
    value = merge_contribution(node, earlier, later, conflicts, held, reread=reread, fresh_subtrees=fresh_subtrees,
                               matched_subtrees=matched_subtrees, historical_segments=historical_segments,
                               item_segments=item_segments, indexed=indexed)
    destinations = dict([*fresh_subtrees, *matched_subtrees])
    for entry in fresh:
        path = tuple(entry["path"])
        names = _reading_path(node, path)
        if any(isinstance(step, int) for step in names):
            prefix = next((names[:n] for n in range(len(names), -1, -1) if names[:n] in destinations), None)
            if prefix is None:
                continue
            names = (*destinations[prefix], *names[len(prefix):])
            path = tuple(str(name) if isinstance(name, int) else step for name, step in zip(names, path))
        previous = _at(earlier, names)
        if path not in held and previous is None:
            kept.append({**entry, "path": list(path)})
        else:
            incoming += [{"path": list(path), "historical": previous, "proposed": a["value"]}
                          for a in entry["alternatives"] if a["value"] not in held.get(path, [previous])]
    return value, [*carried, *kept], incoming + conflicts


def _adapt_evidence(old_node, node, old_evidence, record):
    """Carry verified links and their anchor metadata through presentation renames."""
    entries = []
    for entry in old_evidence:
        producer = entry["producer"]
        path = producer["path"]
        if path[:3] != ["records", record, old_node["name"]]:
            continue
        source, target = old_node, node
        adapted = ["records", record, node["name"]]
        for step in path[3:]:
            if isinstance(step, int):
                adapted.append(step)
            else:
                source = next(child for child in source["children"] if child["name"] == step)
                target = next(child for child in target["children"] if child["id"] == source["id"])
                adapted.append(target["name"])
        entries.append({**entry, "producer": {**producer, "path": adapted}})
    return entries


def _remap_adopted_links(links, record, node_name, subtrees):
    """Only links below a contributing reading path describe the published value."""
    targets = dict(subtrees)
    root = ("records", record, node_name)
    entries = []
    for link in links:
        path = tuple(link.get("path", ()))
        if path[:3] != root:
            continue
        suffix = path[3:]
        for depth in range(len(suffix) + 1):
            target = targets.get(suffix[:depth])
            if target is not None:
                entries.append({"anchorId": "a_" + link["segment"] + ("_" + link["cell"] if link.get("cell") else ""),
                                "occurrenceIds": [], "producer": {**link, "path": [*root, *target, *suffix[depth:]]}})
                break
    return entries


def _adopted_evidence(old, node, record, links, fresh, matched, *, reading=None):
    # A check of a partial Article root must see the adopted record attribution again.
    previous = [entry for entry in old.get("evidence", []) if not entry["producer"].get("partialRecord")]
    historical = _adapt_evidence(old["node"], node, previous, record)
    added = _remap_adopted_links(links, record, node["name"], fresh)
    choices = {_reading_path(node, entry["path"]): [_item_key(a["value"]) for a in entry["alternatives"]]
               for entry in old.get("disagreement", ())}
    indexed = {path for path in choices if any(isinstance(i, int) for i in path)}
    if matched:
        covered = {tuple(entry["producer"]["path"]) for entry in historical}
        for entry in _remap_adopted_links(links, record, node["name"], matched):
            producer = entry["producer"]
            path = tuple(producer["path"])
            place = path[3:]
            if place in indexed:
                if "alternativeValue" not in producer:
                    src, dst = next((src, dst) for src, dst in matched if place[:len(dst)] == dst)
                    value = _at(reading, (*src, *place[len(dst):]))
                    if _item_key(value) not in choices[place]:
                        continue
                    producer["alternativeValue"] = value
                if _item_key(producer["alternativeValue"]) in choices[place]:
                    added.append(entry)
            elif old["grounding"] == "provisional" and path not in covered:
                added.append(entry)
    unique = {}
    for entry in [*historical, *added]:
        producer = entry["producer"]
        key = (entry["anchorId"], tuple(producer["path"]), producer.get("segment"), producer.get("cell"))
        support = producer.get("location") or producer.get("context")
        if support and ("alternativeValue" in producer or tuple(producer["path"][3:]) in indexed):
            key += (canonical(support),)
        if "alternativeValue" in producer:
            key += (canonical(producer["alternativeValue"]),)
        unique.setdefault(key, entry)
    return list(unique.values())


def _reading_segments(item_segments, links, record):
    """Index provenance by field name and relative item path. Verified links take precedence."""
    grounded = defaultdict(set)
    for link in links:
        path = tuple(link.get("path", ()))
        for depth, step in enumerate(path[3:], start=3):
            if isinstance(step, int):
                grounded[path[:depth + 1]].add(link["segment"])
    fields = defaultdict(dict)
    for path, segments in ((item_segments or {}) | grounded).items():
        if path[:2] == ("records", record):
            fields[path[2]][path[3:]] = segments
    return fields


def _compile_values(state, fields: dict, scope, *, historical, record=0, links=(), complete=False, field_ids=None,
                    disagreements=(), item_segments=None, republished_ids=()):
    """Compile this scope against the generation's pinned cut, including the fresh subtrees for token staging."""
    selection = state["selection"]
    raw = selection["schemaTree"]
    schema = Schema.model_validate(raw)
    produced = set(fields)
    fields = conform(fields, schema.nodes, disputed={tuple(d.get("names", ())) for d in disagreements})
    source_revision = state["source"]["sourceRevisionId"]
    record_id = record_identity(source_revision, scope)
    old_snapshot = historical.get("snapshot") or {}
    completed_document_fields = old_snapshot.get("coverage", {}).get("completedDocumentFields", {})
    prior = {v["fieldId"]: v for v in old_snapshot.get("values", []) if v["recordId"] == record_id}
    reprocess = set(historical.get("manifest", {}).get("coverage", {}).get("reprocessValueIds", []))
    reread = scope == "document" and any(
        v.get("grounding") == "provisional" or v["id"] in reprocess for v in prior.values()
    )
    completed_scopes = old_snapshot.get("coverage", {}).get("completedScopes", {})
    historical_segments = {span["segment"] for entry in completed_scopes.values() if entry.get("scope") == "document"
                           for span in entry.get("primary", [])} if reread else set()
    reading_segments = _reading_segments(item_segments, links, record) if historical_segments else {}
    values, proposals, adopted_subtrees = [], {}, {}
    for node in raw["schemaNodes"]:
        if field_ids is not None and node["id"] not in field_ids:
            continue
        value = fields.get(node["name"])
        disagreement = [{"path": entry["path"][1:], "alternatives": entry["alternatives"]} for entry in disagreements
                        if entry["path"][0] == node["id"]]
        old = prior.get(node["id"])
        lineage = []
        evidence = None
        if old and old["id"] not in reprocess:
            from kei_exp.kie.extract.durable import field_meaning, adapt_value
            same_meaning = field_meaning(old["node"]) == field_meaning(node)
            # An identical completed rereading still finishes a provisional document field.
            confirms_document = (
                complete and scope == "document-fields" and node.get("valueSource") == "document"
                and node["name"] in produced and value == old["modelValue"]
                and old["grounding"] == "provisional" and not completed_document_fields.get(old["id"])
                and same_meaning
            )
            adopts_article = scope == "document" and same_meaning
            confirms_article = complete and adopts_article and (
                old["grounding"] == "provisional" or old["id"] in republished_ids
            )
            # Empty remaining-source output never erases a saved contribution; a fresh disagreement is saved.
            # Even an identical Article object can contain new occurrences in a disjoint reading.
            merge_composite = adopts_article and isinstance(value, (list, dict))
            backfill = adopts_article and old["grounding"] == "provisional" and bool(links)
            if not confirms_document and not confirms_article and not backfill and not disagreement and (
                value is None or (value == old["modelValue"] and not merge_composite)
            ):
                continue
            if same_meaning:
                conflicts = []
                if scope == "document":
                    fresh, matched = [], []
                    adopted_subtrees[node["id"]] = fresh
                    reading = value
                    occurrence_links = (), ()
                    if reread and (old.get("disagreement") or disagreement):
                        previous = _adapt_evidence(old["node"], node, old.get("evidence", ()), record)
                        occurrence_links = ([entry["producer"] for entry in previous],
                                            [link for link in links if tuple(link["path"][:3]) == ("records", record, node["name"])])
                    value, disagreement, conflicts = adopted(
                        node, adapt_value(old["node"], node, old["modelValue"]), old.get("disagreement", []),
                        value, disagreement, reread=reread, fresh_subtrees=fresh, matched_subtrees=matched,
                        historical_segments=historical_segments, item_segments=reading_segments.get(node["name"]),
                        occurrence_links=occurrence_links)
                    evidence = _adopted_evidence(old, node, record, links, fresh, matched, reading=reading)
                if conflicts:
                    proposals[old["id"]] = {"selectionId":selection["id"],"historicalSnapshotId":old_snapshot["id"],"conflicts":conflicts}
                if (not confirms_document and not confirms_article and value == old["modelValue"]
                        and disagreement == old.get("disagreement", [])
                        and (evidence is None or evidence == old.get("evidence", []))):
                    continue
                lineage = [old_snapshot["id"] + ":" + old["id"]]
        if evidence is None:
            evidence = _remap_adopted_links(links, record, node["name"], [((), ())])
        # Composite values need leaf-by-leaf accounting before being called
        # grounded. A value published before the run completes stays
        # provisional even with its Evidence shown: adoption re-reads its record.
        grounded = bool(evidence) and node["type"] not in ("object", "array")
        absent = complete or (scope != "document-fields" and node["name"] in produced)
        values.append({"id": digest([record_id, node["id"]]), "recordId": record_id, "fieldId": node["id"],
                       "path": ["records", record, node["name"]], "selectionId": selection["id"],
                       "schemaRevisionId": selection["schemaRevisionId"], "node": node, "modelValue": value,
                       "evidence": evidence, "grounding": ("grounded" if grounded else "ungrounded") if complete else "provisional",
                       "processing": "saved" if value is not None or disagreement else "absent" if absent else "unprocessed", "lineage": lineage,
                       **({"disagreement": disagreement} if disagreement else {})})
    return values, proposals, adopted_subtrees


def publish_values(lease, fields: dict, scope, *, record=0, links=(), complete=False, primary=(), field_ids=None,
                   metadata=None, historical=None, disagreements=(), item_segments=None):
    selection = lease.state["selection"]
    if historical is None:
        historical = lease.call("historical_coverage")
    values, proposals, _ = _compile_values(
        lease.state, fields, scope, historical=historical, record=record, links=links, complete=complete,
        field_ids=field_ids, disagreements=disagreements, item_segments=item_segments)
    publication = digest([selection["id"], scope, values, complete, primary, metadata, proposals])
    identity = str(UUID(publication[:32], version=5))
    coverage = {"sourceGeneration": lease.state["source"]["generation"], "primaryScope": scope,
                "recordScope": selection["schemaTree"].get("recordScope"), "processingComplete": complete,
                "denominator": None, "incomplete": not complete,
                "completedScopes": {digest(primary): {"scope": scope, "primary": list(primary)}} if primary else {},
                "historicalProposals":proposals,
                "completedDocumentFields":{value["id"]:True for value in values} if complete and scope == "document-fields" else {}}
    if metadata is not None:
        coverage["diagnostics"] = metadata
    return lease.call("publish_snapshot", identity, selection["id"], values, coverage)


def processing_complete(result):
    if any(issue.get("code") == "source_unread" for issue in result.get("issues", [])):
        return False
    return result.get("completeness", {}).get("processing",
        all(call.get("ok") or call.get("recovered") for call in result.get("calls", [])))


def document_complete(result):
    """Whether every document window succeeded and all source text was available to it."""
    processing = result.get("processing", {})
    if processing.get("source", {}).get("unread") or any(
        issue.get("code") == "source_unread" for issue in result.get("issues", [])
    ):
        return False
    failed = processing.get("document", {}).get("failed")
    if failed is not None:
        # Catalog counts terminal windows after splitting a failed parent into smaller reads.
        return failed == 0
    return all(call.get("ok") or call.get("recovered") for call in result.get("calls", [])
               if call.get("stage") == "document")


def _reviewable_scalars(fields, nodes, proposals, record):
    """Unified fills an empty field in its Catalog record with one uncontested, schema-valid scalar value across proposals.
    Each proposal and its spans stay in `proposed`. Accepted links enter `evidence`, and with them the located quote
    of a kept record-field proposal with the reason `value_not_in_quote`, never verbatim (`unified._links`).
    Durable publication applies the same idempotent projection to the records in `publish_final`.
    Lists keep their occurrence identities and competing proposals stay in diagnostics."""
    choices = {}
    for proposal in proposals:
        path = proposal["path"]
        if path[:2] == ["records", record]:
            choices.setdefault(tuple(path[2:]), []).append(proposal["value"])

    def fill(values, children, path=()):
        out = dict(values) if isinstance(values, dict) else {}
        for node in children:
            key = (*path, node.name)
            if node.type == "object":
                nested = fill(out.get(node.name), node.children or [], key)
                if nested:
                    out[node.name] = nested
            elif node.type != "array" and out.get(node.name) is None:
                proposed = choices.get(key, [])
                if proposed and all(typed(value, node) and value == proposed[0] for value in proposed):
                    out[node.name] = proposed[0]
        return out
    return fill(fields, nodes)


def _published_token_rows(signals, published_values):
    """Join fresh extraction occurrences to their typed published paths and value IDs. New values and
    confirmed provisional document fields use the complete reading. Adopted Article fields only use the
    subtrees the merger took from the reading, including the new indices for appended items."""
    from kei_exp.kie.extract.token_lineage import scalar_leaves
    occurrences = {}
    for value, subtrees in published_values:
        if value["node"].get("valueSource") == "source-filename":
            continue
        root = tuple(value["path"])
        for source, target in subtrees:
            subtree = value["modelValue"]
            for step in target:
                subtree = subtree[step]
            for suffix, scalar in scalar_leaves(subtree):
                occurrences[(*root, *source, *suffix)] = (value["id"], [*root, *target, *suffix], scalar)
    rows = []
    for row in signals:
        if any(type(step) not in (str, int) for step in row["path"]):
            continue
        occurrence = occurrences.get(tuple(row["path"]))
        if occurrence is not None:
            value_id, path, scalar = occurrence
            if type(row["modelValue"]) is type(scalar) and row["modelValue"] == scalar:
                rows.append({**row, "valueId": value_id, "path": path})
    return rows


def publish_final(lease, result, *, final: bool = True):
    """Publish readings, run diagnostics and attempt proof on one cut (`final=False` for mid-run progress)."""
    records = result["records"]
    metadata = {key: value for key, value in result.items()
                if key not in ("records", "document_values", "reviewTokenSignals", "articleItemSegments")}
    selection = lease.state["selection"]
    raw_nodes = selection["schemaTree"]["schemaNodes"]
    historical = lease.call("historical_coverage")
    signals = result.get("reviewTokenSignals")
    values_by_id, proposals, published_values = {}, {}, []

    def compile_scope(fields, scope, *, complete=True, **kwargs):
        values, local_proposals, subtrees = _compile_values(lease.state, fields, scope, historical=historical,
                                                            complete=complete, **kwargs)
        # Sequential publications replaced a colliding ID with its last reading.
        values_by_id.update((value["id"], value) for value in values)
        proposals.update(local_proposals)
        if signals and complete:
            published_values.extend((value, subtrees.get(value["fieldId"], [((), ())])) for value in values)
        return values

    document_ids = {node["id"] for node in raw_nodes if node.get("valueSource") == "document"}
    filename_ids = {node["id"] for node in raw_nodes if node.get("valueSource") == "source-filename"}
    record_ids = {node["id"] for node in raw_nodes if node.get("valueSource") is None}
    # Catalog's aggregate processing flag also includes undecided verification.
    # An explicit partial/failed finish or mid-run snapshot leaves the published scope provisional.
    incomplete = not final or result.get("completeness", {}).get("outcome") in ("partial", "failed")
    completed_document_values = []
    document_fields = records[0] if records else result.get("document_values")
    if document_fields is not None:
        if not final:
            produced_doc = {node["id"] for node in raw_nodes if node["name"] in document_fields}
            active_doc = (document_ids | filename_ids) & produced_doc
            if active_doc:
                compile_scope(document_fields, "document-fields", field_ids=active_doc, complete=False,
                              disagreements=result.get("disagreements", ()))
        else:
            complete_ids = filename_ids
            if document_ids and (incomplete or not document_complete(result)):
                compile_scope(document_fields, "document-fields", field_ids=document_ids, complete=False,
                              disagreements=result.get("disagreements", ()))
            else:
                complete_ids = filename_ids | document_ids
            if complete_ids:
                completed_document_values = compile_scope(document_fields, "document-fields", field_ids=complete_ids,
                                                          disagreements=result.get("disagreements", ()))
    # Record scopes were captured at the producer boundary.
    scopes = lease.state.get("recordScopes", {})
    if records and result["strategy"] == "catalog":
        record_nodes = Schema.model_validate(selection["schemaTree"]).record_nodes
    republished_ids = set()
    cut = historical.get("snapshot")
    if records and result["strategy"] == "article" and cut:
        # A partial root may append an item that resolution drops or grounding later matches to history.
        # Even when the final merge equals the pinned cut, replace that live row. Its lineage also
        # identifies the row after final publication, so retry compiles exactly the same snapshot.
        latest = lease.call("read_latest_snapshot") or {}
        republished_ids = {row["id"] for row in latest.get("values", []) if row["selectionId"] == selection["id"]
                           and row["lineage"] == [cut["id"] + ":" + row["id"]]}
    item_segments = {tuple(path): set(segments) for path, segments in result.get("articleItemSegments", ())}
    for index, fields in enumerate(records):
        scope = scopes.get(str(index), scopes.get(index))
        if result["strategy"] == "article":
            scope = "document"
        if scope is None:
            raise ValueError("record has no canonical source scope")
        if result["strategy"] == "catalog":
            fields = _reviewable_scalars(fields, record_nodes, result.get("proposed", []), index)
        active_rec = record_ids & {node["id"] for node in raw_nodes if node["name"] in fields} if not final else record_ids
        if active_rec:
            compile_scope(fields, scope, complete=not incomplete, record=index, links=result.get("evidence", []),
                          field_ids=active_rec, disagreements=result.get("disagreements", ()),
                          item_segments=item_segments, republished_ids=republished_ids)
    values = list(values_by_id.values())
    if incomplete:
        # A composite with saved siblings stays reviewable; diagnostics identify its failed leaves.
        failed = {path[0] for path in result.get("completeness", {}).get("failedPlaces", ())}
        for value in values:
            if value["processing"] == "unprocessed" and value["fieldId"] in failed:
                value["processing"] = "failed"
    coverage = {
        "sourceGeneration": lease.state["source"]["generation"],
        **({"finalizedAttempt": {"attemptId": lease.attempt, "generation": lease.state["generation"],
                                 "selectionId": selection["id"], "complete": bool(processing_complete(result))}}
           if final else {"primaryScope": "document", "recordScope": selection["schemaTree"].get("recordScope"),
                          "processingComplete": False, "incomplete": True}),
        "completedScopes": {},
        "historicalProposals": proposals,
        "completedDocumentFields": {value["id"]: True for value in completed_document_values},
        "diagnostics": metadata,
    }
    identity = str(uuid5(NAMESPACE_URL, canonical(["final-snapshot" if final else "progress-snapshot", selection["id"], values, coverage])))
    if final and signals:
        lease.call("stage_review_tokens", identity, _published_token_rows(signals, published_values))
    lease.call("publish_snapshot", identity, selection["id"], values, coverage)


def saved_document(router, fields: dict, *, complete=False):
    runtime = getattr(router, "runtime", None)
    if runtime is None or not fields:
        return
    ids = {node["id"] for node in runtime.selection["schemaTree"]["schemaNodes"]
           if node.get("valueSource") is not None and node["name"] in fields}
    if ids:
        publish_values(runtime.lease, fields, "document-fields", complete=complete, field_ids=ids)


def document_inputs(router, schema):
    """Carry immutable completed document fields; call only for added/unfinished ones."""
    runtime=getattr(router,"runtime",None)
    if runtime is None:
        return schema, {}
    from kei_exp.kie.extract.durable import field_meaning, adapt_value
    source=runtime.lease.state["source"]["sourceRevisionId"]
    identity=record_identity(source,"document-fields")
    historical=runtime.historical.get("snapshot") or {}
    values={v["fieldId"]:v for v in historical.get("values",[]) if v["recordId"]==identity and v["processing"] in ("saved","absent")
            and historical.get("coverage",{}).get("completedDocumentFields",{}).get(v["id"])}
    reprocess=set(runtime.historical.get("manifest",{}).get("coverage",{}).get("reprocessValueIds",[]))
    carried={node.name:adapt_value(values[node.id]["node"],node.model_dump(by_alias=True,exclude_none=True),values[node.id]["modelValue"]) for node in schema.document_nodes if node.id in values
        and values[node.id]["id"] not in reprocess and field_meaning(values[node.id]["node"])==field_meaning(node.model_dump(by_alias=True,exclude_none=True))}
    return schema.model_copy(update={"nodes":[node for node in schema.nodes if node.name not in carried]}),carried
