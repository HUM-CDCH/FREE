"""Retained values are produced from validated stage objects, never debug files."""
from __future__ import annotations

from collections import defaultdict, deque
from contextlib import nullcontext
from copy import deepcopy
from uuid import NAMESPACE_URL, UUID, uuid5

from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.schema import Schema, conform, identity_key, reading_key, typed


def record_identity(source_revision: str, scope) -> str:
    return digest(["record", source_revision, scope])


def saved_record(router, fields: dict, scope, *, record: int = 0, links=(), primary=(), disagreements=(),
                 item_segments=None, coverage_scopes=None, scope_index=None):
    if getattr(router,"runtime",None) is not None:
        router.runtime.saved_record(fields, scope, record=record, links=links, primary=primary,
                                    disagreements=disagreements, item_segments=item_segments,
                                    coverage_scopes=coverage_scopes, scope_index=scope_index)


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


def plan_records(router, stage, scopes, *, partial=False, display_units=None):
    if getattr(router,"runtime",None) is not None:
        router.runtime.plan_records(stage,scopes,partial=partial,display_units=display_units)


def _same_reading(node, a, b, pdf):
    return reading_key(a, node) == reading_key(b, node) if pdf else a == b


def merge_contribution(node, earlier, later, conflicts, held=None, path=(), *, reread: bool = False,
                       fresh_subtrees=None, matched_subtrees=None, historical_segments=frozenset(),
                       item_segments=None, names=(), pdf=False):
    """Merge one adopted Article value. On request, record (reading path, published path) for each
    fresh or confirmed subtree. Only fresh subtrees supply token signals. Conflict paths use schema IDs."""
    if held and path in held:  # a carried Value Disagreement keeps its place empty
        if later is not None and not any(_same_reading(node, later, v, pdf) for v in held[path]):
            conflicts.append({"path": list(path), "historical": None, "proposed": later})
        return None
    if later is None:
        return earlier
    if earlier is None:
        if fresh_subtrees is not None:
            fresh_subtrees.append((names, names))
        return later
    if node["type"] == "object":
        return {child["name"]: merge_contribution(child, earlier.get(child["name"]), later.get(child["name"]),
                    conflicts, held, (*path, child["id"]), reread=reread, pdf=pdf,
                    fresh_subtrees=fresh_subtrees, matched_subtrees=matched_subtrees, names=(*names, child["name"]),
                    historical_segments=historical_segments, item_segments=item_segments)
                for child in node.get("children", [])}
    if node["type"] == "array":
        # A reread can account for each historical occurrence once, in any order.
        remaining = defaultdict(deque)
        if reread:
            for index, item in enumerate(earlier):
                remaining[reading_key(item, node if pdf else None)].append(index)
        merged = list(earlier)
        for i, item in enumerate(later):
            source = (*names, i)
            segments = item_segments.get(source) if item_segments else None
            if reread and not (historical_segments and segments and segments.isdisjoint(historical_segments)):
                matches = remaining.get(reading_key(item, node if pdf else None))
                if matches:
                    index = matches.popleft()
                    # A different printing can confirm a value without proving its original spelling.
                    if matched_subtrees is not None and earlier[index] == item:
                        matched_subtrees.append((source, (*names, index)))
                    continue
            if fresh_subtrees is not None:
                fresh_subtrees.append((source, (*names, len(merged))))
            merged.append(item)
        return merged
    if _same_reading(node, earlier, later, pdf):
        if matched_subtrees is not None and earlier == later:
            matched_subtrees.append((names, names))
        return earlier
    conflicts.append({"path":list(path),"historical":earlier,"proposed":later})
    return earlier


def _at(node, value, path):
    """The value at a disagreeing place, by child IDs through objects."""
    for child_id in path:
        node = next(child for child in node["children"] if child["id"] == child_id)
        value = value.get(node["name"]) if isinstance(value, dict) else None
    return node, value


def adopted(node, earlier, carried, later, fresh, *, reread: bool = False, fresh_subtrees=None,
            matched_subtrees=None, historical_segments=frozenset(), item_segments=None, pdf=False):
    """An adopted document value, its disagreement and its historical proposals: a carried Value Disagreement stays as
    it is until reprocessed and a fresh one fills only an empty place; any other new reading is proposed, as for any
    value."""
    held = {tuple(entry["path"]): [a["value"] for a in entry["alternatives"]] for entry in carried}
    conflicts, kept = [], []
    for entry in fresh:
        place = tuple(entry["path"])
        part, previous = _at(node, earlier, place)
        if place in held:
            previous = None
        if place not in held and previous is None:
            kept.append(entry)
        else:
            conflicts += [{"path": entry["path"], "historical": previous, "proposed": a["value"]}
                          for a in entry["alternatives"]
                          if not any(_same_reading(part, a["value"], old, pdf) for old in held.get(place, [previous]))]
    value = merge_contribution(node, earlier, later, conflicts, held, reread=reread, pdf=pdf, fresh_subtrees=fresh_subtrees,
                               matched_subtrees=matched_subtrees, historical_segments=historical_segments,
                               item_segments=item_segments)
    return value, [*carried, *kept], conflicts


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


def _anchor_id(link: dict) -> str:
    """Match `packages/extraction/src/kei-evidence.ts:evidenceAnchorIdOf` for both segment and box links."""
    if link.get("kind") == "box":
        boxes = link.get("boxes_pt")
        if boxes:
            # Math.round rounds half-centipoints up. Include every line, since two values can start together.
            def centipoints(point):
                scaled = point * 100
                whole = int(scaled // 1)
                return str(whole + (scaled - whole >= 0.5))

            return f"b_p{link['page']}_" + "_".join(centipoints(point) for box in boxes for point in box)
        return f"p{link['page']}"
    return "a_" + link["segment"] + ("_" + link["cell"] if link.get("cell") else "")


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
                aid = _anchor_id(link)
                occ_ids = (
                    [f"{aid}_{i}" for i in range(len(link["boxes_pt"]))]
                    if link.get("kind") == "box" and link.get("boxes_pt")
                    else []
                )
                entries.append({"anchorId": aid,
                                "occurrenceIds": occ_ids, "producer": {**link, "path": [*root, *target, *suffix[depth:]]}})
                break
    return entries


def _under_unique_list(node, path):
    for step in path:
        if isinstance(step, int):
            if node.get("uniqueItems"):
                return True
        else:
            node = next(child for child in node["children"] if child["name"] == step)
    return False


def _adopted_evidence(old, node, record, links, fresh, matched, *, article=False):
    # A check of a partial Article root must see the adopted record attribution again.
    previous = [entry for entry in old.get("evidence", []) if not entry["producer"].get("partialRecord")]
    historical = _adapt_evidence(old["node"], node, previous, record)
    added = _remap_adopted_links(links, record, node["name"], fresh)
    if old["grounding"] == "provisional" and matched:
        # A combined Article item can have additional printings on later pages.
        # Keep distinct anchors on the same path and coalesce exact repeats below.
        covered = {tuple(path) for entry in historical if (path := entry["producer"]["path"])
                   and not (article and _under_unique_list(node, path[3:]))}
        added.extend(entry for entry in _remap_adopted_links(links, record, node["name"], matched)
                     if tuple(entry["producer"]["path"]) not in covered)
    unique = {}
    for entry in [*historical, *added]:
        producer = entry["producer"]
        key = (entry["anchorId"], tuple(producer["path"]), producer.get("segment"), producer.get("cell"))
        unique.setdefault(key, entry)
    return list(unique.values())


def _reading_segments(item_segments, links, record):
    """Index provenance by field name and relative item path. Verified links take precedence."""
    grounded = defaultdict(set)
    for link in links:
        if "segment" not in link:
            continue
        path = tuple(link.get("path", ()))
        for depth, step in enumerate(path[3:], start=3):
            if isinstance(step, int):
                grounded[path[:depth + 1]].add(link["segment"])
    fields = defaultdict(dict)
    for path, segments in ((item_segments or {}) | grounded).items():
        if path[:2] == ("records", record):
            fields[path[2]][path[3:]] = segments
    return fields


def _ranges_overlap(left, right) -> bool:
    for a in left or ():
        for b in right or ():
            if (a.get("segment") == b.get("segment")
                    and max(a.get("start", 0), b.get("start", 0)) < min(a.get("end", 0), b.get("end", 0))):
                return True
    return False


def _dedup_scopes(scopes) -> list:
    seen: set[str] = set()
    unique: list = []
    for each in scopes:
        key = digest(each)
        if key not in seen:
            seen.add(key)
            unique.append(each)
    return unique


def historical_catalog_ordinals(snapshot) -> dict[str, int]:
    """Map each historical Catalog recordId to its visible snapshot ordinal (`path[1]`)."""
    ordinals: dict[str, int] = {}
    if not snapshot:
        return ordinals
    for row in snapshot.get("values", []):
        path = row.get("path")
        if (isinstance(path, list) and len(path) >= 2 and isinstance(path[1], int)
                and not row.get("node", {}).get("valueSource")
                and row.get("lineage") != ["native-empty-reconciled"]):
            ordinals.setdefault(row["recordId"], path[1])
    return ordinals


def historical_catalog_scopes(source_revision: str, snapshot) -> dict[str, object]:
    """Recover canonical scopes for display, including partial PDF rows without completed coverage."""
    scopes: dict[str, object] = {}
    if not snapshot:
        return scopes
    for completed in snapshot.get("coverage", {}).get("completedScopes", {}).values():
        member_scopes = completed.get("scopes") or ([completed["scope"]] if "scope" in completed else [])
        for member_scope in member_scopes:
            scopes.setdefault(record_identity(source_revision, member_scope), member_scope)
    diagnostics = snapshot.get("coverage", {}).get("diagnostics") or {}
    for mapping in (snapshot.get("recordScopes"), diagnostics.get("record_scopes")):
        for scope in (mapping or {}).values():
            if isinstance(scope, dict) and "page" in scope:
                scopes.setdefault(record_identity(source_revision, scope), scope)
    return scopes


def reconcile_pdf_scopes(source_revision, records, scopes, snapshot, identity, *, reprocess=(), interim=False):
    """Keep the original recordId when reading order or first citation changes.

    A unique declared identity wins over position. A different ID at the same
    position belongs to a new row unless the old key itself was reopened.
    Never take a position needed by a later row, even an anonymous one.
    Return None for a prefix whose assignments can still change. Saved calls
    remain replayable, and the previous Snapshot stays visible until then.
    """
    if not snapshot or identity is None:
        return scopes
    prior = historical_catalog_scopes(source_revision, snapshot)
    by_key, historical_keys, reopened = defaultdict(set), {}, set()
    for value in snapshot.get("values", []):
        if value["fieldId"] != identity.id or not value.get("node", {}).get("recordIdentity"):
            continue
        key = identity_key(value.get("modelValue"))
        if key is not None:
            rid = value["recordId"]
            historical_keys[rid] = key
            by_key[key].add(rid)
            if value["id"] in reprocess:
                reopened.add(rid)

    keys = [identity_key(record.get(identity.name)) for record in records]
    if interim and (None in keys or reopened):
        # A continuation can supply an ID, or claim a reopened position by its original ID.
        return None
    owners = {key: next(iter(by_key[key])) for key in set(keys) if len(by_key.get(key, ())) == 1}
    natural = [record_identity(source_revision, scope) for scope in scopes]
    reserved = set(natural) | prior.keys() | historical_keys.keys()
    used, resolved = set(), []
    next_row = defaultdict(int)
    for key, scope, rid in zip(keys, scopes, natural, strict=True):
        owner = owners.get(key)
        if owner in prior and owner not in used:
            scope, rid = prior[owner], owner
        elif rid in used or (rid in historical_keys and historical_keys[rid] != key
                             and (rid not in reopened or historical_keys[rid] in owners)):
            if interim:
                # A subsequent chunk could still need the same natural row at this anchor.
                return None
            anchor = (scope["page"], scope["line"])
            row = max(next_row[anchor], scope["row"] + 1)
            while True:
                scope = {**scope, "row": row}
                rid = record_identity(source_revision, scope)
                if rid not in reserved:
                    break
                row += 1
            next_row[anchor] = row + 1
        used.add(rid)
        resolved.append(scope)
    return resolved


def allocate_catalog_ordinals(source_revision: str, scopes, snapshot) -> list[int]:
    """Preserve historical ordinals for matching recordIds and allocate non-colliding ordinals for new rows."""
    hist_ordinals = historical_catalog_ordinals(snapshot)
    used = set(hist_ordinals.values())
    allocated: list[int] = []
    next_available = 0
    for scope in scopes:
        rec_id = record_identity(source_revision, scope)
        if rec_id in hist_ordinals:
            target = hist_ordinals[rec_id]
        else:
            while next_available in used:
                next_available += 1
            target = next_available
            next_available += 1
        allocated.append(target)
    return allocated


def catalog_display_units(source_revision: str, scopes, snapshot, *,
                          include_entry_ordinal: bool = False) -> list[tuple[int, object, int | None]] | None:
    """Reconciled `(ordinal, scope, entry_ordinal)` display units combining retained historical records
    and current-attempt scopes."""
    if not snapshot:
        return None
    hist_ordinals = historical_catalog_ordinals(snapshot)
    hist_scopes = historical_catalog_scopes(source_revision, snapshot)
    targets = allocate_catalog_ordinals(source_revision, scopes, snapshot)
    by_rid: dict[str, tuple[int, object, int | None]] = {}
    for rid, ordinal in hist_ordinals.items():
        if rid in hist_scopes:
            by_rid[rid] = (ordinal, hist_scopes[rid], None)
    for idx, (target, scope) in enumerate(zip(targets, scopes, strict=True)):
        entry_ord = idx if (include_entry_ordinal and idx != target) else None
        by_rid[record_identity(source_revision, scope)] = (target, scope, entry_ord)
    return sorted(by_rid.values(), key=lambda item: item[0])


def _scope_primary_ranges(scope) -> list[dict]:
    if isinstance(scope, list):
        return scope
    if isinstance(scope, dict) and isinstance(scope.get("ranges"), list):
        return scope["ranges"]
    return []


def _scope_overlaps_primary(scope, primary) -> bool:
    return bool(primary) and _ranges_overlap(_scope_primary_ranges(scope), primary)


def _sorted_overlapping_members(primary_scope, candidates, primary) -> list:
    """Deterministic, order-independent member list restricted to scopes that own or spatially overlap `primary`."""
    by_key: dict[str, object] = {}
    lead_key: str | None = None
    if primary_scope is not None:
        lead_key = digest(primary_scope)
        by_key[lead_key] = primary_scope
    for candidate in candidates:
        if candidate is None:
            continue
        key = digest(candidate)
        if key == lead_key or _scope_overlaps_primary(candidate, primary):
            by_key.setdefault(key, candidate)
    ordered = [by_key[lead_key]] if lead_key is not None and lead_key in by_key else []
    ordered.extend(by_key[key] for key in sorted(by_key) if key != lead_key)
    return ordered


def remap_record_links(links, source_record: int, target_record: int) -> list[dict]:
    """Select links belonging to `source_record` and remap their record ordinal to `target_record`."""
    remapped: list[dict] = []
    for link in links:
        path = link.get("path")
        if not isinstance(path, (list, tuple)) or len(path) < 2 or path[0] != "records" or path[1] != source_record:
            continue
        if target_record == source_record:
            remapped.append(link)
        else:
            remapped.append({**link, "path": ["records", target_record, *path[2:]]})
    return remapped


def _remap_record_signals(signals, record_map: dict[int, int], record_field_names: set[str]) -> list[dict]:
    if not signals or all(src == dst for src, dst in record_map.items()):
        return signals
    remapped: list[dict] = []
    for row in signals:
        path = row.get("path")
        if (isinstance(path, (list, tuple)) and len(path) >= 3 and path[0] == "records"
                and isinstance(path[1], int) and path[1] in record_map and path[2] in record_field_names):
            target = record_map[path[1]]
            remapped.append({**row, "path": ("records", target, *path[2:])} if target != path[1] else row)
        else:
            remapped.append(row)
    return remapped


def _resolve_schema_path_names(nodes, path) -> tuple[str, ...] | None:
    """Resolve a schema path of node IDs (or legacy names) to field names step by step."""
    cur = nodes
    out: list[str] = []
    for step in path:
        if not isinstance(step, str):
            return None
        match = next((n for n in cur if n.get("id") == step), None) or next(
            (n for n in cur if n.get("name") == step), None
        )
        if match is None:
            return None
        out.append(match["name"])
        cur = match.get("children") or []
    return tuple(out)


def _restore_conflicted_document_value(node: dict, adapted_old, value, conflict_paths: set[tuple[str, ...]]):
    """Restore historical document values at conflicted paths while preserving updated non-conflicted siblings."""
    if () in conflict_paths:
        return adapted_old, True
    if node.get("type") == "object" and isinstance(value, dict) and isinstance(adapted_old, dict):
        merged = dict(value)
        restored_any = False
        for child in node.get("children", []):
            sub = {p[1:] for p in conflict_paths if p and p[0] == child["name"]}
            if not sub:
                continue
            merged[child["name"]], changed = _restore_conflicted_document_value(
                child, adapted_old.get(child["name"]), merged.get(child["name"]), sub
            )
            restored_any = restored_any or changed
        return merged, restored_any
    return value, False


def _live_publication_already_satisfied(latest_snap: dict, selection_id: str, values: list, proposals: dict,
                                        completed_scopes: dict) -> bool:
    """Whether `latest_snap` already contains every value, proposal, and completed-scope member of a live write."""
    if not latest_snap:
        return False
    by_id = {row["id"]: row for row in latest_snap.get("values", [])}
    for value in values:
        existing = by_id.get(value["id"])
        if existing is None or existing.get("selectionId") != selection_id:
            return False
        for key in ("modelValue", "grounding", "processing", "evidence", "lineage", "path"):
            if existing.get(key) != value.get(key):
                return False
        if existing.get("disagreement") != value.get("disagreement"):
            return False
    latest_props = latest_snap.get("coverage", {}).get("historicalProposals", {})
    for vid, prop in proposals.items():
        if latest_props.get(vid) != prop:
            return False
    latest_cs = latest_snap.get("coverage", {}).get("completedScopes", {})
    for key, entry in completed_scopes.items():
        existing_cs = latest_cs.get(key)
        if existing_cs is None or existing_cs.get("primary") != entry.get("primary"):
            return False
        want = {digest(s) for s in (entry.get("scopes") or ([entry["scope"]] if "scope" in entry else []))}
        have = {digest(s) for s in (existing_cs.get("scopes") or ([existing_cs["scope"]] if "scope" in existing_cs else []))}
        if not want.issubset(have):
            return False
    return True


def _reopen_pdf_disagreements(node, earlier, fresh):
    """A provisional value which becomes one alternative no longer has a winning box."""
    from copy import deepcopy

    cleared = set()
    for conflict in fresh:
        names = _resolve_schema_path_names(node.get("children", []), conflict["path"])
        if names is None:
            continue
        part, previous = _at(node, earlier, conflict["path"])
        if previous is None or not any(_same_reading(part, a["value"], previous, True) for a in conflict["alternatives"]):
            continue
        if not names:
            return None, {()}
        if not cleared:
            earlier = deepcopy(earlier)
        parent = earlier
        for name in names[:-1]:
            parent = parent[name]
        parent[names[-1]] = None
        cleared.add(names)
    return earlier, cleared


def _compile_values(state, fields: dict, scope, *, historical, record=0, links=(), complete=False, field_ids=None,
                    disagreements=(), item_segments=None, republished_ids=(), restored_ids=None,
                    conflicted_ids=None, document_conflicts=(), pdf=False):
    """Compile this scope against the generation's pinned cut, including the fresh subtrees for token staging."""
    selection = state["selection"]
    raw = selection["schemaTree"]
    schema = Schema.model_validate(raw)
    produced = set(fields)
    fields = conform(fields, schema.nodes)
    source_revision = state["source"]["sourceRevisionId"]
    record_id = record_identity(source_revision, scope)
    old_snapshot = historical.get("snapshot") or {}
    completed_document_fields = old_snapshot.get("coverage", {}).get("completedDocumentFields", {})
    prior = {v["fieldId"]: v for v in old_snapshot.get("values", []) if v["recordId"] == record_id}
    reprocess = set(historical.get("manifest", {}).get("coverage", {}).get("reprocessValueIds", []))
    # PDF windows reread the entire revision. Consume each saved list occurrence at most once.
    pdf_metadata = pdf and scope == "document-fields"
    pdf_record = pdf and scope not in ("document", "document-fields")
    reread = pdf or scope == "document" and any(
        v.get("grounding") == "provisional" or v["id"] in reprocess for v in prior.values()
    )
    completed_scopes = old_snapshot.get("coverage", {}).get("completedScopes", {})
    historical_segments = {span["segment"] for entry in completed_scopes.values() if entry.get("scope") == "document"
                           for span in entry.get("primary", [])} if reread else set()
    reading_segments = _reading_segments(item_segments, links, record) if historical_segments else {}
    doc_conflict_paths: dict[str, set[tuple[str, ...]]] = defaultdict(set)
    if scope == "document-fields" and document_conflicts:
        for conflict in document_conflicts:
            cpath = conflict.get("path") if isinstance(conflict, dict) else None
            if isinstance(cpath, (list, tuple)) and cpath and isinstance(cpath[0], str):
                resolved = _resolve_schema_path_names(raw["schemaNodes"], cpath)
                if resolved is not None:
                    doc_conflict_paths[resolved[0]].add(resolved[1:])
                else:
                    doc_conflict_paths[cpath[0]].add(tuple(step for step in cpath[1:] if isinstance(step, str)))
    values, proposals, adopted_subtrees = [], {}, {}
    for node in raw["schemaNodes"]:
        if field_ids is not None and node["id"] not in field_ids:
            continue
        value = fields.get(node["name"])
        disagreement = [
            {"path": entry["path"][1:], "alternatives": entry["alternatives"]}
            for entry in disagreements
            if entry["path"][0] == node["id"] and entry.get("record", record) == record
        ]
        node_conflicts = doc_conflict_paths.get(node["name"], set()) if scope == "document-fields" else set()
        value_id = digest([record_id, node["id"]])
        old = prior.get(node["id"])
        if scope == "document-fields" and disagreement and conflicted_ids is not None:
            conflicted_ids.add(value_id)
        if node_conflicts and old and old["id"] not in reprocess and conflicted_ids is not None:
            conflicted_ids.add(value_id)
        lineage = []
        evidence = None
        if old and old["id"] not in reprocess:
            from kei_exp.kie.extract.durable import field_meaning, adapt_value
            same_meaning = field_meaning(old["node"]) == field_meaning(node)
            adapted_old = adapt_value(old["node"], node, old["modelValue"]) if same_meaning else old["modelValue"]
            # An identical completed rereading still finishes an unconflicted provisional or unmarked document field.
            confirms_document = (
                complete and scope == "document-fields" and node.get("valueSource") == "document"
                and not node_conflicts
                and node["name"] in produced and value == adapted_old
                and (old["grounding"] == "provisional" or not completed_document_fields.get(old["id"]))
                and same_meaning
            )
            provisional = old["grounding"] == "provisional" or old.get("processing") == "unprocessed"
            merge_saved = same_meaning and (scope == "document" or pdf_metadata or pdf_record and provisional)
            confirms_reread = complete and merge_saved and (provisional or old["id"] in republished_ids)
            cleared = set()
            if pdf and merge_saved and provisional and disagreement:
                adapted_old, cleared = _reopen_pdf_disagreements(node, adapted_old, disagreement)
            # PDF and native readers can confirm provisional values on a full reread.
            is_native_catalog = (
                (state.get("effective") or {}).get("models", {}).get("fields", {}).get("adapter") == "gliformer"
            )
            confirms_catalog = (
                complete and is_native_catalog and scope not in ("document", "document-fields")
                and same_meaning and old["grounding"] == "provisional"
                and (
                    (value is not None and node["name"] in produced and value == adapted_old)
                    or (value is None and old.get("processing") in ("absent", "unprocessed") and adapted_old is None)
                )
            )
            confirms = confirms_document or confirms_reread or confirms_catalog
            # When a document-field reading has cross-window conflicts (scalar OR nested composite, even if a
            # sibling document batch failed) or resolves to None after an interim provisional publication in this
            # selection displaced the historical value, restore historical values at conflicted paths while
            # preserving updated siblings and keeping the affected field provisional and incomplete.
            if (not pdf and scope == "document-fields" and same_meaning
                    and (complete or bool(node_conflicts)) and not confirms_document):
                restored_val = value
                did_restore = False
                if node_conflicts:
                    restored_val, did_restore = _restore_conflicted_document_value(
                        node, adapted_old, value, node_conflicts,
                    )
                elif complete and value is None and old["id"] in republished_ids:
                    restored_val, did_restore = adapted_old, True
                reconcile_conflicted = bool(node_conflicts) and (
                    did_restore or old["id"] in republished_ids or old["grounding"] != "provisional"
                    or restored_val != adapted_old
                )
                if did_restore or reconcile_conflicted:
                    restored_evidence = _adapt_evidence(old["node"], node, old.get("evidence", []), record)
                    unchanged_from_old = restored_val == adapted_old
                    restored_grounding = (
                        "provisional" if node_conflicts
                        else (old["grounding"] if unchanged_from_old else "provisional")
                    )
                    def _null_disagreements(entries):
                        kept = []
                        for entry in entries or ():
                            sub_names = _resolve_schema_path_names(node.get("children") or [], entry["path"])
                            if sub_names is None:
                                continue
                            at = restored_val
                            reachable = True
                            for step in sub_names:
                                if not isinstance(at, dict) or step not in at:
                                    reachable = False
                                    break
                                at = at[step]
                            if reachable and at is None:
                                kept.append((sub_names, entry))
                        return kept

                    merged_disagreements: list[dict] = []
                    seen_paths: list[tuple[str, ...]] = []
                    # Prefer fresh disagreements over historical ones on overlapping paths; keep only places still null.
                    for sub_names, entry in [*_null_disagreements(disagreement), *_null_disagreements(old.get("disagreement"))]:
                        if any(
                            (len(sub_names) <= len(other) and other[:len(sub_names)] == sub_names)
                            or (len(other) <= len(sub_names) and sub_names[:len(other)] == other)
                            for other in seen_paths
                        ):
                            continue
                        seen_paths.append(sub_names)
                        merged_disagreements.append(entry)
                    kept_disagreement = merged_disagreements or None
                    processing_val = old["processing"] if unchanged_from_old else (
                        "saved" if (restored_val is not None or kept_disagreement) else "absent"
                    )
                    if kept_disagreement:
                        processing_val = "saved"
                    values.append({
                        "id": old["id"], "recordId": record_id, "fieldId": node["id"],
                        "path": ["records", record, node["name"]], "selectionId": selection["id"],
                        "schemaRevisionId": selection["schemaRevisionId"], "node": node, "modelValue": restored_val,
                        "evidence": restored_evidence,
                        "grounding": restored_grounding,
                        "processing": processing_val,
                        "lineage": [old_snapshot["id"] + ":" + old["id"]],
                        **({"disagreement": kept_disagreement} if kept_disagreement else {}),
                    })
                    if restored_ids is not None:
                        restored_ids.add(old["id"])
                    continue
                if node_conflicts:
                    continue
            # Preserve an already-completed, unselected saved Catalog contribution when another field or sibling
            # reopened the same coverage group (recording a conflicting reading as a historical proposal).
            if (scope not in ("document", "document-fields") and same_meaning
                    and old["grounding"] != "provisional" and old.get("processing") == "saved"):
                conflicts = []
                if pdf and (disagreement or old.get("disagreement")):
                    _, _, conflicts = adopted(node, adapted_old, old.get("disagreement", []), value, disagreement, reread=True, pdf=True)
                elif value is not None and not _same_reading(node, value, adapted_old, pdf):
                    conflicts = [{"path": [], "historical": adapted_old, "proposed": value}]
                if conflicts:
                    proposals[old["id"]] = {
                        "selectionId": selection["id"], "historicalSnapshotId": old_snapshot["id"], "conflicts": conflicts,
                    }
                continue
            # Empty remaining-source output never erases a saved contribution; a fresh disagreement is saved.
            # Even an identical Article object can contain new occurrences in a disjoint reading.
            merge_composite = merge_saved and isinstance(value, (list, dict))
            catalog_backfill_links = (
                _remap_adopted_links(links, record, node["name"], [((), ())])
                if (complete and scope not in ("document", "document-fields")
                    and same_meaning and old["grounding"] == "provisional" and not old.get("evidence"))
                else None
            )
            backfill_catalog = bool(catalog_backfill_links)
            if backfill_catalog:
                evidence = catalog_backfill_links
            backfill = (merge_saved and old["grounding"] == "provisional" and bool(links)) or backfill_catalog
            if not confirms and not backfill and not disagreement and (
                value is None or (value == old["modelValue"] and not merge_composite)
            ):
                continue
            if same_meaning:
                conflicts = []
                if merge_saved:
                    fresh, matched = [], []
                    adopted_subtrees[node["id"]] = fresh
                    value, disagreement, conflicts = adopted(
                        node, adapted_old, old.get("disagreement", []),
                        value, disagreement, reread=reread, pdf=pdf, fresh_subtrees=fresh, matched_subtrees=matched,
                        historical_segments=historical_segments, item_segments=reading_segments.get(node["name"]))
                    evidence = _adopted_evidence(old, node, record, links, fresh, matched,
                                                 article=pdf and schema.record_scope == "document")
                    if cleared:
                        evidence = [entry for entry in evidence if tuple(entry["producer"]["path"][3:]) not in cleared]
                if conflicts:
                    proposals[old["id"]] = {"selectionId":selection["id"],"historicalSnapshotId":old_snapshot["id"],"conflicts":conflicts}
                if (not confirms and value == old["modelValue"]
                        and disagreement == old.get("disagreement", [])
                        and (evidence is None or evidence == old.get("evidence", []))):
                    continue
                lineage = [old_snapshot["id"] + ":" + old["id"]]
        if evidence is None:
            evidence = _remap_adopted_links(links, record, node["name"], [((), ())])
        # Composite values need leaf-by-leaf accounting before being called
        # grounded. A value published before the run completes stays
        # provisional even with its Evidence shown: adoption re-reads its record.
        has_verifiable_evidence = any(
            entry["producer"].get("kind") != "box" or bool(entry["producer"].get("boxes_pt"))
            for entry in evidence
        )
        grounded = value is not None and has_verifiable_evidence and node["type"] not in ("object", "array")
        absent = complete or (not pdf and scope != "document-fields" and node["name"] in produced)
        values.append({"id": value_id, "recordId": record_id, "fieldId": node["id"],
                       "path": ["records", record, node["name"]], "selectionId": selection["id"],
                       "schemaRevisionId": selection["schemaRevisionId"], "node": node, "modelValue": value,
                       "evidence": evidence, "grounding": ("grounded" if grounded else "ungrounded") if complete else "provisional",
                       "processing": "saved" if value is not None or disagreement else "absent" if absent else "unprocessed", "lineage": lineage,
                       **({"disagreement": disagreement} if disagreement else {})})
    return values, proposals, adopted_subtrees


def publish_values(lease, fields: dict, scope, *, record=0, links=(), complete=False, primary=(), field_ids=None,
                   metadata=None, historical=None, disagreements=(), item_segments=None, coverage_scopes=None,
                   document_conflicts=()):
    selection = lease.state["selection"]
    if historical is None:
        historical = lease.call("historical_coverage")
    republished_doc_ids: set[str] = set()
    restored_doc_ids: set[str] = set()
    conflicted_doc_ids: set[str] = set()
    cut = historical.get("snapshot")
    if scope == "document-fields" and (complete or bool(document_conflicts)) and cut:
        latest_snap = lease.call("read_latest_snapshot") or {}
        doc_rid = record_identity(lease.state["source"]["sourceRevisionId"], "document-fields")
        republished_doc_ids = {
            row["id"] for row in latest_snap.get("values", [])
            if row.get("selectionId") == selection["id"]
            and row.get("recordId") == doc_rid
            and row.get("lineage") == [cut["id"] + ":" + row["id"]]
        }
    values, proposals, _ = _compile_values(
        lease.state, fields, scope, historical=historical, record=record, links=links, complete=complete,
        field_ids=field_ids, disagreements=disagreements, item_segments=item_segments,
        republished_ids=republished_doc_ids, restored_ids=restored_doc_ids,
        conflicted_ids=conflicted_doc_ids, document_conflicts=document_conflicts)
    # Exclude individually completed current-selection document fields BEFORE computing publication identity
    # and coverage so mixed provisional batches never overwrite an already-completed sibling.
    if scope == "document-fields" and not complete and values:
        latest_snap = lease.call("read_latest_snapshot") or {}
        latest_done = latest_snap.get("coverage", {}).get("completedDocumentFields", {})
        done_in_selection = {
            row["id"] for row in latest_snap.get("values", [])
            if row.get("selectionId") == selection["id"]
            and row.get("grounding") != "provisional"
            and latest_done.get(row["id"]) is True
        }
        if done_in_selection:
            values = [value for value in values if value["id"] not in done_in_selection]
            proposals = {vid: prop for vid, prop in proposals.items() if vid not in done_in_selection}
            if not values:
                return latest_snap
    publication_parts = [selection["id"], scope, values, complete, primary, metadata, proposals]
    if coverage_scopes is not None:
        publication_parts.append(list(coverage_scopes))
    completed_scopes: dict = {}
    latest_for_live_overlap = None
    if primary:
        # Union spatially overlapping historical coverage membership (and already-committed current-generation
        # sibling members on shared ancestor keys so live split publications stay order-independent before
        # finalization), keeping disjoint siblings out and skipping redundant replay writes.
        hist_cov = (cut or {}).get("coverage", {})
        existing_scopes = hist_cov.get("completedScopes", {})
        own_members = list(coverage_scopes) if coverage_scopes is not None else [scope]
        overlapping_entries: list[tuple[str, dict]] = sorted(
            (
                (old_key, old_entry)
                for old_key, old_entry in existing_scopes.items()
                if _ranges_overlap(old_entry.get("primary"), primary)
            ),
            key=lambda item: item[0],
        )
        primary_key = digest(primary)
        has_ancestor_overlap = any(old_key != primary_key for old_key, _ in overlapping_entries)
        candidate_pool = list(own_members)
        for _, old_entry in overlapping_entries:
            candidate_pool.extend(old_entry.get("scopes") or ([old_entry["scope"]] if "scope" in old_entry else []))
        if has_ancestor_overlap:
            latest_for_live_overlap = lease.call("read_latest_snapshot") or {}
            latest_cs = latest_for_live_overlap.get("coverage", {}).get("completedScopes", {})
            for old_key, _ in overlapping_entries:
                latest_entry = latest_cs.get(old_key)
                if latest_entry:
                    candidate_pool.extend(
                        latest_entry.get("scopes") or ([latest_entry["scope"]] if "scope" in latest_entry else [])
                    )
        deduped = _sorted_overlapping_members(scope, candidate_pool, primary)
        needs_group = (
            coverage_scopes is not None
            or has_ancestor_overlap
            or len(deduped) > 1
            or deduped != [scope]
        )
        if needs_group:
            completed_scopes[primary_key] = {"scope": scope, "scopes": deduped, "primary": list(primary)}
            for old_key, old_entry in overlapping_entries:
                if old_key != primary_key:
                    old_members = _sorted_overlapping_members(
                        old_entry.get("scope"), candidate_pool, old_entry.get("primary"),
                    )
                    completed_scopes[old_key] = {**old_entry, "scopes": old_members}
            publication_parts.append(completed_scopes)
        else:
            completed_scopes[primary_key] = {"scope": scope, "primary": list(primary)}
        if (latest_for_live_overlap is not None and scope != "document-fields"
                and _live_publication_already_satisfied(
                    latest_for_live_overlap, selection["id"], values, proposals, completed_scopes,
                )):
            return deepcopy(latest_for_live_overlap)
    completed_doc_fields: dict = {}
    if scope == "document-fields":
        hist_doc_done = (cut or {}).get("coverage", {}).get("completedDocumentFields", {})
        excluded_doc = restored_doc_ids | conflicted_doc_ids
        if complete:
            completed_doc_fields = {value["id"]: True for value in values if value["id"] not in excluded_doc}
            for vid in excluded_doc:
                if vid not in completed_doc_fields:
                    completed_doc_fields[vid] = False
        else:
            # Invalidate prior completion markers strictly against the immutable generation cut so replay
            # preserves identical snapshot UUIDs and PostgreSQL deduplication never rewinds a completed head;
            # also clear any historical conflicted IDs explicitly so stale markers cannot survive.
            completed_doc_fields = {value["id"]: False for value in values if hist_doc_done.get(value["id"])}
            for vid in excluded_doc:
                completed_doc_fields[vid] = False
        if any(done is False for done in completed_doc_fields.values()):
            publication_parts.append(completed_doc_fields)
    publication = digest(publication_parts)
    identity = str(UUID(publication[:32], version=5))
    coverage = {"sourceGeneration": lease.state["source"]["generation"], "primaryScope": scope,
                "recordScope": selection["schemaTree"].get("recordScope"), "processingComplete": complete,
                "denominator": None, "incomplete": not complete,
                "completedScopes": completed_scopes,
                "historicalProposals":proposals,
                "completedDocumentFields": completed_doc_fields}
    if metadata is not None:
        coverage["diagnostics"] = metadata
    return lease.call("publish_snapshot", identity, selection["id"], values, coverage)


def processing_complete(result):
    if any(
        issue.get("code") in ("source_unread", "localized_source_coverage", "deadline_partial")
        for issue in result.get("issues", [])
    ):
        return False
    return result.get("completeness", {}).get("processing",
        all(call.get("ok") or call.get("recovered") for call in result.get("calls", [])))


def document_conflicts(result) -> list[dict]:
    """Normalize document-level conflicts across Article (`conflicts.document`), Catalog (`document.conflicts`),
    and serialized `conflicting_document_values` issues at one shared boundary."""
    found: list[dict] = []
    seen: set[str] = set()

    def _add(entry) -> None:
        if not isinstance(entry, dict) or not entry.get("path"):
            return
        key = digest(entry)
        if key not in seen:
            seen.add(key)
            found.append(entry)

    for entry in (result.get("conflicts") or {}).get("document") or ():
        _add(entry)
    for entry in result.get("document_disagreements") or ():
        _add(entry)
    doc_section = result.get("document")
    if isinstance(doc_section, dict):
        for entry in doc_section.get("conflicts") or ():
            _add(entry)
    if not found:
        import json as _json
        for issue in result.get("issues", ()):
            if issue.get("code") == "conflicting_document_values" and isinstance(issue.get("detail"), str):
                try:
                    _add(_json.loads(issue["detail"]))
                except ValueError:
                    pass
    return found


def _recover_plan_primaries(spans_idx: list[tuple[int, int]], n: int, *,
                            overlap: int | None = None) -> list[tuple[int, int]] | None:
    """Invert `discovery.plan(..., overlap=O)` displayed unit spans back to exact primary slices.

    Returns the primary partition `[(s_0, e_0), ...]` ONLY when it is uniquely determined by the
    `discovery.plan()` invariants (before/after overlap either kept in full or dropped only on a
    1-unit window with `after` dropped before `before`). Returns None if ambiguous or inconsistent
    so persisted windows never acquire an invented primary slice.
    """
    m = len(spans_idx)
    if m == 0 or n < m:
        return None
    if m == n and all(ds <= k < de for k, (ds, de) in enumerate(spans_idx)):
        return [(k, k + 1) for k in range(m)]
    candidate_overlaps = [overlap] if overlap is not None else list(range(0, n))
    solutions: set[tuple[tuple[int, int], ...]] = set()
    for ov in candidate_overlaps:
        if ov < 0:
            continue
        def _solve(k: int, s: int, acc: list[tuple[int, int]]) -> None:
            if len(solutions) > 1:
                return
            if k == m:
                if s == n:
                    solutions.add(tuple(acc))
                return
            if s >= n or n - s < m - k:
                return
            ds, de = spans_idx[k]
            full_before = max(0, s - ov)
            # Determine candidate `e` values consistent with discovery.py:260-273:
            # 1) Both before & after dropped -> requires e == s + 1, ds == s, de == e
            # 2) Only after dropped -> requires e == s + 1, ds == full_before, de == e
            # 3) Neither dropped -> requires ds == full_before, min(n, e + ov) == de
            candidates: list[int] = []
            if ds == s and de == s + 1 and full_before < s:
                candidates.append(s + 1)
            if ds == full_before:
                if de == s + 1 and min(n, s + 1 + ov) > de:
                    candidates.append(s + 1)
                if de < n:
                    e = de - ov
                    if e > s and e not in candidates:
                        candidates.append(e)
                elif de == n:
                    lo = max(s + 1, n - ov)
                    hi = n - (m - 1 - k)
                    for e in range(lo, hi + 1):
                        if e not in candidates:
                            candidates.append(e)
            for e in candidates:
                if k == m - 1 and e != n:
                    continue
                acc.append((s, e))
                _solve(k + 1, e, acc)
                acc.pop()
                if len(solutions) > 1:
                    return
        _solve(0, 0, [])
        if len(solutions) > 1:
            return None
    if len(solutions) == 1:
        return list(next(iter(solutions)))
    return None


def _native_record_scopes(result: dict, record_count: int, *, overlap: int | None = None) -> list | None:
    """Derive exact, collision-free per-row canonical scopes from `result['native_fields']['windows']`.

    Normalizes persisted pre-upgrade `planExtractionCallsV1` native results at the publication boundary:
    - Single-window entries use `primary_ranges` or `ranges`.
    - Multi-window overlapping entries without `primary_ranges` invert `discovery.plan()` invariants
      deterministically when a unique primary partition exists (without inventing guessed slices on
      genuinely ambiguous persisted windows) and disambiguate any shared primary with canonical
      `{"ranges": primary, "row": r}` indices so persisted windows never silently overwrite in `values_by_id`.
    """
    native_fields = result.get("native_fields")
    if not isinstance(native_fields, dict):
        return None
    windows = native_fields.get("windows")
    if not isinstance(windows, list):
        return None
    entry_ranges_by_id = {
        entry["id"]: entry["ranges"]
        for entry in (result.get("discovery") or {}).get("entries", ())
        if isinstance(entry, dict) and "id" in entry and isinstance(entry.get("ranges"), list)
    }
    by_entry: dict[object, list[dict]] = defaultdict(list)
    for window in windows:
        if isinstance(window, dict):
            by_entry[window.get("entry")].append(window)
    recovered_primary: dict[int, list[dict]] = {}
    for entry_id, entry_windows in by_entry.items():
        if len(entry_windows) > 1 and all(not w.get("primary_ranges") for w in entry_windows):
            entry_units = entry_ranges_by_id.get(entry_id)
            if entry_units and len(entry_units) >= len(entry_windows):
                unit_pos = {digest(u): idx for idx, u in enumerate(entry_units)}
                spans_idx: list[tuple[int, int]] = []
                valid_spans = True
                for w in entry_windows:
                    w_ranges = w.get("ranges") or ()
                    idxs = [unit_pos[digest(u)] for u in w_ranges if digest(u) in unit_pos]
                    if len(idxs) != len(w_ranges) or not idxs:
                        valid_spans = False
                        break
                    lo_i, hi_i = min(idxs), max(idxs) + 1
                    if idxs != list(range(lo_i, hi_i)):
                        valid_spans = False
                        break
                    spans_idx.append((lo_i, hi_i))
                if valid_spans:
                    partition = _recover_plan_primaries(spans_idx, len(entry_units), overlap=overlap)
                    if partition is not None:
                        for w, (s_i, e_i) in zip(entry_windows, partition, strict=True):
                            recovered_primary[id(w)] = entry_units[s_i:e_i]
    by_index: dict[int, object] = {}
    next_row_for_primary: dict[str, int] = {}
    for window in windows:
        if not isinstance(window, dict):
            continue
        primary = window.get("primary_ranges") or recovered_primary.get(id(window)) or window.get("ranges")
        start = window.get("record_start")
        count = window.get("record_count")
        if not primary or type(start) is not int or type(count) is not int or count < 0:
            continue
        pkey = digest(primary)
        base_row = next_row_for_primary.get(pkey, 0)
        for offset in range(count):
            row_num = base_row + offset
            by_index[start + offset] = primary if row_num == 0 else {"ranges": primary, "row": row_num}
        next_row_for_primary[pkey] = base_row + count
    if len(by_index) != record_count or any(i not in by_index for i in range(record_count)):
        return None
    if len({digest(by_index[i]) for i in range(record_count)}) != record_count:
        return None
    return [by_index[i] for i in range(record_count)]


def document_complete(result):
    """Whether every document window succeeded and all source text was available to it."""
    processing = result.get("processing", {})
    if processing.get("source", {}).get("unread") or any(
        issue.get("code") == "source_unread" for issue in result.get("issues", [])
    ):
        return False
    if "incomplete_pages" in result:
        return bool((result.get("completeness") or {}).get("processing")) and not result["incomplete_pages"]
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


def _document_links(links):
    """Document metadata has its own scope with ordinal zero, even when discovery found no records."""
    return [{**link, "path": ["records", 0, *link["path"][1:]]}
            for link in links if link.get("path", [])[:1] == ["document_values"]]


def publish_final(lease, result, *, interim=False):
    """Compile one snapshot. Only the drained final publication proves completion of an attempt."""
    if interim and processing_complete(result):
        raise ValueError("a PDF prefix cannot establish complete processing")
    records = result["records"]
    strategy = result.get("strategy")
    metadata = {key: value for key, value in result.items()
                if key not in ("records", "document_values", "reviewTokenSignals", "articleItemSegments",
                               "completedDocumentFieldIds", "recordsMasked", "emptyNativeScopes",
                               "nativeScopesNormalized")}
    selection = lease.state["selection"]
    raw_nodes = selection["schemaTree"]["schemaNodes"]
    historical = lease.call("historical_coverage")
    signals = result.get("reviewTokenSignals")
    values_by_id, proposals, published_values = {}, {}, []
    doc_conflicts = document_conflicts(result)

    def compile_scope(fields, scope, *, complete=True, **kwargs):
        values, local_proposals, subtrees = _compile_values(lease.state, fields, scope, historical=historical,
                                                            complete=complete, pdf="incomplete_pages" in result,
                                                            **kwargs)
        # Sequential publications replaced a colliding ID with its last reading.
        values_by_id.update((value["id"], value) for value in values)
        proposals.update(local_proposals)
        if signals and complete:
            published_values.extend((value, subtrees.get(value["fieldId"], [((), ())])) for value in values)
        return values

    document_ids = {node["id"] for node in raw_nodes if node.get("valueSource") == "document"}
    filename_ids = {node["id"] for node in raw_nodes if node.get("valueSource") == "source-filename"}
    record_ids = {node["id"] for node in raw_nodes if node.get("valueSource") is None}
    completed_document_values = []
    provisional_document_values = []
    restored_doc_ids: set[str] = set()
    conflicted_doc_ids: set[str] = set()
    cut = historical.get("snapshot")
    latest_snapshot = None
    republished_doc_ids: set[str] = set()
    source_revision = lease.state["source"]["sourceRevisionId"]
    document_fields = (
        result["document_values"]
        if (strategy == "catalog" and result.get("document_values") is not None)
        else (records[0] if records else result.get("document_values"))
    )
    doc_disagreements = result.get("document_disagreements", ())
    if document_fields is not None:
        doc_links = _document_links(result.get("evidence", ())) if document_ids else []
        if cut and document_ids:
            latest_snapshot = lease.call("read_latest_snapshot") or {}
            doc_rid = record_identity(source_revision, "document-fields")
            republished_doc_ids = {
                row["id"] for row in latest_snapshot.get("values", [])
                if row.get("selectionId") == selection["id"]
                and row.get("recordId") == doc_rid
                and row.get("lineage") == [cut["id"] + ":" + row["id"]]
            }
        if document_ids:
            if document_complete(result):
                done_doc_ids = set(document_ids)
            elif "completedDocumentFieldIds" in result:
                done_doc_ids = set(result["completedDocumentFieldIds"]) & document_ids
            else:
                # Persisted pre-upgrade planner output lacks per-field completion metadata: preserve any
                # non-conflicted current-selection live completed field whose value matches the final result.
                if latest_snapshot is None:
                    latest_snapshot = lease.call("read_latest_snapshot") or {}
                doc_rid = record_identity(source_revision, "document-fields")
                latest_done = latest_snapshot.get("coverage", {}).get("completedDocumentFields", {})
                conflicted_roots: set[str] = set()
                for entry in doc_conflicts:
                    if isinstance(entry, dict) and entry.get("path"):
                        resolved = _resolve_schema_path_names(raw_nodes, entry["path"])
                        conflicted_roots.add(resolved[0] if resolved else entry["path"][0])
                done_doc_ids = {
                    row["fieldId"]
                    for row in latest_snapshot.get("values", [])
                    if row.get("selectionId") == selection["id"]
                    and row.get("recordId") == doc_rid
                    and row.get("fieldId") in document_ids
                    and row.get("grounding") != "provisional"
                    and latest_done.get(row["id"]) is True
                    and row.get("node", {}).get("name") not in conflicted_roots
                    and document_fields.get(row.get("node", {}).get("name")) == row.get("modelValue")
                }
            provisional_doc_ids = document_ids - done_doc_ids
            complete_ids = filename_ids | done_doc_ids
            if provisional_doc_ids:
                provisional_document_values = compile_scope(
                    document_fields, "document-fields", field_ids=provisional_doc_ids, complete=False, links=doc_links,
                    disagreements=doc_disagreements,
                    republished_ids=republished_doc_ids, restored_ids=restored_doc_ids,
                    conflicted_ids=conflicted_doc_ids, document_conflicts=doc_conflicts,
                )
        else:
            complete_ids = filename_ids
        if complete_ids:
            completed_document_values = compile_scope(
                document_fields, "document-fields", field_ids=complete_ids, links=doc_links,
                disagreements=doc_disagreements,
                republished_ids=republished_doc_ids, restored_ids=restored_doc_ids,
                conflicted_ids=conflicted_doc_ids, document_conflicts=doc_conflicts,
            )
    # Record scopes were captured at the producer boundary.
    scopes = lease.state.get("recordScopes", {})
    if records and strategy == "catalog":
        record_nodes = Schema.model_validate(selection["schemaTree"]).record_nodes
    republished_ids = set()
    if records and strategy == "article" and cut and not result.get("recordsMasked"):
        # A partial root may append an item that resolution drops or grounding later matches to history.
        # Even when the final merge equals the pinned cut, replace that live row. Its lineage also
        # identifies the row after final publication, so retry compiles exactly the same snapshot.
        if latest_snapshot is None:
            latest_snapshot = lease.call("read_latest_snapshot") or {}
        republished_ids = {row["id"] for row in latest_snapshot.get("values", []) if row["selectionId"] == selection["id"]
                           and row["lineage"] == [cut["id"] + ":" + row["id"]]}
    item_segments = {tuple(path): set(segments) for path, segments in result.get("articleItemSegments", ())}
    # During durable Catalog adoption, preserve historical record ordinals for matching recordIds and allocate
    # non-colliding ordinals for genuinely distinct records across both native and ordinary readers, remapping
    # Evidence links and review token signals consistently.
    # For a wholly masked Article (`recordsMasked`), no record source was read — skip record compilation so
    # newly added record fields are never fabricated as fillable `absent` values (ADR 0036).
    compiled_records = [] if (strategy == "article" and result.get("recordsMasked")) else records
    effective_overlap = ((lease.state.get("effective") or {}).get("options") or {}).get("unified", {}).get("overlap")
    native_derived = (
        _native_record_scopes(
            result, len(compiled_records),
            overlap=effective_overlap if type(effective_overlap) is int else None,
        )
        if (strategy == "catalog" and not result.get("nativeScopesNormalized"))
        else None
    )
    if native_derived is not None:
        record_scopes_list = native_derived
    else:
        record_scopes_list = []
        for index in range(len(compiled_records)):
            scope = "document" if strategy == "article" else scopes.get(str(index), scopes.get(index))
            if scope is None:
                raise ValueError("record has no canonical source scope")
            record_scopes_list.append(scope)
    target_ordinals = (
        allocate_catalog_ordinals(source_revision, record_scopes_list, cut)
        if cut and strategy == "catalog"
        else list(range(len(compiled_records)))
    )
    record_map: dict[int, int] = {}
    all_evidence = result.get("evidence", [])
    by_record = defaultdict(list)
    if strategy == "catalog":
        for link in all_evidence:
            path = link.get("path") or ()
            if len(path) >= 2 and path[0] == "records" and type(path[1]) is int:
                by_record[path[1]].append(link)
    records_complete = 'incomplete_pages' not in result or document_complete(result)
    for index, fields in enumerate(compiled_records):
        scope = record_scopes_list[index]
        if strategy == "catalog":
            fields = _reviewable_scalars(fields, record_nodes, result.get("proposed", []), index)
        target_record = target_ordinals[index]
        record_map[index] = target_record
        record_links = (
            remap_record_links(by_record[index], index, target_record)
            if strategy == "catalog"
            else all_evidence
        )
        record_disagreements = (
            [
                {**entry, "record": target_record}
                for entry in result.get("disagreements", ())
                if entry.get("record", index) == index
            ]
            if strategy == "catalog"
            else result.get("disagreements", ())
        )
        compile_scope(fields, scope, record=target_record, links=record_links, complete=records_complete,
                      field_ids=record_ids, disagreements=record_disagreements,
                      item_segments=item_segments, republished_ids=republished_ids)
    if strategy == "catalog" and cut and "incomplete_pages" in result and records_complete:
        # A complete read may not emit an adopted row at all. Close its pending
        # absences without replacing any of the historical saved contributions.
        pending = defaultdict(set)
        current = set(target_ordinals)
        for old in cut.get("values", []):
            if (old.get("processing") == "unprocessed" and old["fieldId"] in record_ids
                    and old["path"][1] not in current):
                pending[old["recordId"]].add(old["fieldId"])
        if pending:
            old_scopes = historical_catalog_scopes(source_revision, cut)
            ordinals = historical_catalog_ordinals(cut)
            for rid, ids in pending.items():
                compile_scope({}, old_scopes[rid], record=ordinals[rid], field_ids=ids)
    # Reconcile superseded pre-upgrade interrupted native discovery placeholders (published under the current
    # selection as provisional/unprocessed nulls keyed to a discovery entry whose full scope is absent from the
    # emitted row scopes — including 0-row entries, multi-window entries whose rows live under window primary
    # ranges, and persisted pre-upgrade planner results without `emptyNativeScopes`) to non-colliding absent
    # rows, never touching genuine historical contributions or failed entries.
    superseded_scopes_for_cov: list = []
    if strategy == "catalog" and (result.get("emptyNativeScopes") or isinstance(result.get("native_fields"), dict)):
        completed_entry_ids = {
            w["entry"] for w in (result.get("native_fields") or {}).get("windows", [])
            if isinstance(w, dict) and "entry" in w
        }
        superseded_scopes = list(result.get("emptyNativeScopes") or ())
        for disc_entry in (result.get("discovery") or {}).get("entries", ()):
            if isinstance(disc_entry, dict) and disc_entry.get("id") in completed_entry_ids and disc_entry.get("ranges"):
                superseded_scopes.append(disc_entry["ranges"])
        emitted_rids = {record_identity(source_revision, sc) for sc in record_scopes_list}
        superseded_scopes_for_cov = [
            sc for sc in superseded_scopes if record_identity(source_revision, sc) not in emitted_rids
        ]
        superseded_rids = {record_identity(source_revision, sc) for sc in superseded_scopes_for_cov}
        if superseded_rids:
            if latest_snapshot is None:
                latest_snapshot = lease.call("read_latest_snapshot") or {}
            cut_saved_ids = {row["id"] for row in (cut or {}).get("values", []) if row.get("processing") == "saved"}
            placeholders_by_rid: dict[str, list[dict]] = defaultdict(list)
            for row in latest_snapshot.get("values", []):
                if (row.get("selectionId") == selection["id"]
                        and row.get("recordId") in superseded_rids
                        and row["id"] not in values_by_id
                        and row["id"] not in cut_saved_ids
                        and (
                            (row.get("grounding") == "provisional"
                             and row.get("processing") == "unprocessed"
                             and row.get("modelValue") is None)
                            or row.get("lineage") == ["native-empty-reconciled"]
                        )):
                    placeholders_by_rid[row["recordId"]].append(row)
            if placeholders_by_rid:
                used_ords = set(historical_catalog_ordinals(cut).values()) | set(target_ordinals)
                for rid in sorted(placeholders_by_rid):
                    retired_ord = 0
                    while retired_ord in used_ords:
                        retired_ord += 1
                    used_ords.add(retired_ord)
                    for row in placeholders_by_rid[rid]:
                        path = list(row["path"])
                        if len(path) >= 2 and path[0] == "records":
                            path[1] = retired_ord
                        values_by_id[row["id"]] = {
                            **row, "path": path, "modelValue": None, "evidence": [],
                            "grounding": "ungrounded", "processing": "absent",
                            "lineage": ["native-empty-reconciled"],
                        }
    values = list(values_by_id.values())
    excluded_doc = restored_doc_ids | conflicted_doc_ids
    final_completed_doc = {value["id"]: True for value in completed_document_values if value["id"] not in excluded_doc}
    prev_doc_done = (cut or {}).get("coverage", {}).get("completedDocumentFields", {})
    for vid in {value["id"] for value in provisional_document_values}:
        if prev_doc_done.get(vid) and vid not in final_completed_doc:
            final_completed_doc[vid] = False
    # Always emit deterministic False markers for historical conflicted/restored document fields so stale
    # live `completedDocumentFields: true` markers from pre-upgrade workers cannot survive JSONB shallow merge.
    for vid in excluded_doc:
        if vid not in final_completed_doc:
            final_completed_doc[vid] = False
    final_completed_scopes: dict = {}
    is_native_result = isinstance(result.get("native_fields"), dict)
    if strategy == "catalog" and "incomplete_pages" in result:
        # Diagnostics are replaced on every publication. Carry forward even partial
        # rows that SQL retains by ID without claiming they are complete.
        visible = catalog_display_units(source_revision, record_scopes_list, cut)
        if visible is not None:
            metadata["record_scopes"] = {str(ordinal): scope for ordinal, scope, _ in visible}
        if processing_complete(result):
            # A PDF slot has no canonical text intervals. Persist its identity for later display and adoption.
            final_completed_scopes = {digest(scope): {"scope": scope, "primary": []} for scope in record_scopes_list}
    elif strategy == "catalog" and record_scopes_list and (cut or is_native_result):
        # Consolidate spatially overlapping historical coverage membership across ALL records produced in this
        # generation deterministically (independent of JSONB key iteration order) without importing disjoint siblings,
        # and establish canonical coverage for EVERY emitted native primary and all its sibling row scopes (including
        # first-generation persisted planner outputs, disjoint adopted entries, and superseded discovery placeholders).
        hist_completed_scopes = (cut or {}).get("coverage", {}).get("completedScopes", {})
        new_by_primary: dict[str, tuple[list[dict], list]] = {}
        for scope in record_scopes_list:
            prim = _scope_primary_ranges(scope)
            if not prim:
                continue
            pkey = digest(prim)
            _, members = new_by_primary.setdefault(pkey, (prim, []))
            members.append(scope)
        all_hist_scopes: list = []
        for old_key in sorted(hist_completed_scopes):
            old_entry = hist_completed_scopes[old_key]
            all_hist_scopes.extend(old_entry.get("scopes") or ([old_entry["scope"]] if "scope" in old_entry else []))
        all_scopes = [*all_hist_scopes, *record_scopes_list]
        for old_key in sorted(hist_completed_scopes):
            old_entry = hist_completed_scopes[old_key]
            old_prim = old_entry.get("primary") or []
            if any(_ranges_overlap(old_prim, prim) for prim, _ in new_by_primary.values()):
                final_completed_scopes[old_key] = {
                    **old_entry,
                    "scopes": _sorted_overlapping_members(old_entry.get("scope"), all_scopes, old_prim),
                }
        for pkey in sorted(new_by_primary):
            prim, members = new_by_primary[pkey]
            overlaps_hist = any(
                _ranges_overlap(old_entry.get("primary") or [], prim) for old_entry in hist_completed_scopes.values()
            )
            if overlaps_hist:
                final_completed_scopes[pkey] = {
                    "scope": members[0],
                    "scopes": _sorted_overlapping_members(members[0], all_scopes, prim),
                    "primary": list(prim),
                }
            elif is_native_result:
                dedup_members = _sorted_overlapping_members(members[0], members, prim)
                if len(dedup_members) > 1 or dedup_members != [prim]:
                    final_completed_scopes[pkey] = {
                        "scope": members[0],
                        "scopes": dedup_members,
                        "primary": list(prim),
                    }
                else:
                    final_completed_scopes[pkey] = {"scope": members[0], "primary": list(prim)}
        # Update any pre-upgrade superseded discovery placeholder coverage entry in `latest_snapshot` so
        # selecting any overlapping emitted child window/row for v13 reprocessing unmasks its source cleanly.
        if is_native_result and superseded_scopes_for_cov:
            if latest_snapshot is None:
                latest_snapshot = lease.call("read_latest_snapshot") or {}
            latest_cs = latest_snapshot.get("coverage", {}).get("completedScopes", {})
            for sc in superseded_scopes_for_cov:
                prim = _scope_primary_ranges(sc)
                if not prim:
                    continue
                skey = digest(prim)
                if skey in latest_cs and skey not in final_completed_scopes:
                    existing_entry = latest_cs[skey]
                    if any(_ranges_overlap(prim, em_prim) for em_prim, _ in new_by_primary.values()):
                        final_completed_scopes[skey] = {
                            **existing_entry,
                            "scopes": _sorted_overlapping_members(
                                existing_entry.get("scope", sc), [*all_scopes, sc], prim,
                            ),
                        }
    coverage = {"sourceGeneration": lease.state["source"]["generation"],
                "finalizedAttempt": {"attemptId": lease.attempt, "generation": lease.state["generation"],
                                     "selectionId": selection["id"], "complete": bool(processing_complete(result))},
                "completedScopes": final_completed_scopes, "historicalProposals": proposals,
                "completedDocumentFields": final_completed_doc,
                "diagnostics": metadata}
    if interim:
        del coverage["finalizedAttempt"]
        coverage["processingComplete"] = False
    identity = str(uuid5(NAMESPACE_URL, canonical(["final-snapshot", selection["id"], values, coverage])))
    if signals:
        record_field_names = {node["name"] for node in raw_nodes if node.get("valueSource") is None}
        remapped_signals = (
            _remap_record_signals(signals, record_map, record_field_names)
            if strategy == "catalog"
            else signals
        )
        lease.call("stage_review_tokens", identity, _published_token_rows(remapped_signals, published_values))
    lease.call("publish_snapshot", identity, selection["id"], values, coverage)


def saved_document(router, fields: dict, *, complete=False, conflicts=(), links=()):
    runtime = getattr(router, "runtime", None)
    if runtime is None or not fields:
        return
    ids = {node["id"] for node in runtime.selection["schemaTree"]["schemaNodes"]
           if node.get("valueSource") is not None and node["name"] in fields}
    if ids:
        publish_values(runtime.lease, fields, "document-fields", complete=complete, field_ids=ids,
                       links=_document_links(links),
                       document_conflicts=conflicts)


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
            and v.get("grounding") != "provisional"
            and historical.get("coverage",{}).get("completedDocumentFields",{}).get(v["id"])}
    reprocess=set(runtime.historical.get("manifest",{}).get("coverage",{}).get("reprocessValueIds",[]))
    carried={node.name:adapt_value(values[node.id]["node"],node.model_dump(by_alias=True,exclude_none=True),values[node.id]["modelValue"]) for node in schema.document_nodes if node.id in values
        and values[node.id]["id"] not in reprocess and field_meaning(values[node.id]["node"])==field_meaning(node.model_dump(by_alias=True,exclude_none=True))}
    return schema.model_copy(update={"nodes":[node for node in schema.nodes if node.name not in carried]}),carried


def has_outstanding_filename_nodes(router, schema, source_name: str | None) -> bool:
    """Whether any `source-filename` schema field is not yet saved with current meaning and filename."""
    runtime = getattr(router, "runtime", None)
    if runtime is None or not schema.filename_nodes:
        return False
    from kei_exp.kie.extract.durable import field_meaning
    source = runtime.lease.state["source"]["sourceRevisionId"]
    identity = record_identity(source, "document-fields")
    historical = runtime.historical.get("snapshot") or {}
    values = {
        v["fieldId"]: v for v in historical.get("values", [])
        if v["recordId"] == identity and v["processing"] in ("saved", "absent")
        and v.get("grounding") != "provisional"
    }
    reprocess = set(runtime.historical.get("manifest", {}).get("coverage", {}).get("reprocessValueIds", []))
    for node in schema.filename_nodes:
        old = values.get(node.id)
        if (old is None or old["id"] in reprocess
                or field_meaning(old["node"]) != field_meaning(node.model_dump(by_alias=True, exclude_none=True))
                or old["modelValue"] != source_name):
            return True
    return False
