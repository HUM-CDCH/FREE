"""Retained values are produced from validated stage objects, never debug files."""
from __future__ import annotations

from contextlib import nullcontext
from uuid import UUID

from kei_exp.kie.extract.durable import digest
from kei_exp.kie.extract.schema import Schema, conform, typed


def record_identity(source_revision: str, scope) -> str:
    return digest(["record", source_revision, scope])


def saved_record(router, fields: dict, scope, *, record: int = 0, links=(), primary=(), disagreements=()):
    if getattr(router,"runtime",None) is not None:
        router.runtime.saved_record(fields, scope, record=record, links=links, primary=primary, disagreements=disagreements)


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


def merge_contribution(node, earlier, later, conflicts, held=None, path=(), *, fresh_subtrees=None, names=()):
    """Merge one adopted Article value. On request, record (reading path, published path) for each
    complete subtree actually taken from the new reading. Conflict paths use schema IDs; reading paths use names."""
    if held and path in held:  # a carried Value Disagreement keeps its place empty
        if later is not None and later not in held[path]:
            conflicts.append({"path": list(path), "historical": None, "proposed": later})
        return None
    if later is None or later == earlier:
        return earlier
    if earlier is None:
        if fresh_subtrees is not None:
            fresh_subtrees.append((names, names))
        return later
    if node["type"] == "object":
        return {child["name"]: merge_contribution(child, earlier.get(child["name"]), later.get(child["name"]),
                    conflicts, held, (*path, child["id"]), fresh_subtrees=fresh_subtrees, names=(*names, child["name"]))
                for child in node.get("children", [])}
    if node["type"] == "array":
        if fresh_subtrees is not None:
            fresh_subtrees.extend(((*names, i), (*names, len(earlier) + i)) for i in range(len(later)))
        return [*earlier, *later]
    conflicts.append({"path":list(path),"historical":earlier,"proposed":later})
    return earlier


def _at(node, value, path):
    """The value at a disagreeing place, by child IDs through objects."""
    for child_id in path:
        node = next(child for child in node["children"] if child["id"] == child_id)
        value = value.get(node["name"]) if isinstance(value, dict) else None
    return value


def adopted(node, earlier, carried, later, fresh, *, fresh_subtrees=None):
    """An adopted document value, its disagreement and its historical proposals: a carried Value Disagreement stays as
    it is until reprocessed and a fresh one fills only an empty place; any other new reading is proposed, as for any
    value."""
    held = {tuple(entry["path"]): [a["value"] for a in entry["alternatives"]] for entry in carried}
    conflicts, kept = [], []
    for entry in fresh:
        place = tuple(entry["path"])
        previous = None if place in held else _at(node, earlier, entry["path"])
        if place not in held and previous is None:
            kept.append(entry)
        else:
            conflicts += [{"path": entry["path"], "historical": previous, "proposed": a["value"]}
                          for a in entry["alternatives"] if a["value"] not in held.get(place, [previous])]
    return merge_contribution(node, earlier, later, conflicts, held, fresh_subtrees=fresh_subtrees), [*carried, *kept], conflicts


def publish_values(lease, fields: dict, scope, *, record=0, links=(), complete=False, primary=(), field_ids=None, metadata=None,
                   historical=None, disagreements=(), published_values=None):
    selection = lease.state["selection"]
    raw = selection["schemaTree"]
    schema = Schema.model_validate(raw)
    produced = set(fields)
    fields = conform(fields, schema.nodes)
    source_revision = lease.state["source"]["sourceRevisionId"]
    record_id = record_identity(source_revision, scope)
    historical = historical if historical is not None else lease.call("historical_coverage")  # fixed per generation
    old_snapshot = historical.get("snapshot") or {}
    completed_document_fields = old_snapshot.get("coverage", {}).get("completedDocumentFields", {})
    prior = {v["fieldId"]: v for v in old_snapshot.get("values", []) if v["recordId"] == record_id}
    reprocess = set(historical.get("manifest", {}).get("coverage", {}).get("reprocessValueIds", []))
    values, proposals, adopted_subtrees = [], {}, {}
    for node in raw["schemaNodes"]:
        if field_ids is not None and node["id"] not in field_ids:
            continue
        value = fields.get(node["name"])
        disagreement = [{"path": entry["path"][1:], "alternatives": entry["alternatives"]} for entry in disagreements
                        if entry["path"][0] == node["id"]]
        old = prior.get(node["id"])
        lineage = []
        if old and old["id"] not in reprocess:
            from kei_exp.kie.extract.durable import field_meaning, adapt_value
            # An identical completed rereading still finishes a provisional document field.
            confirms_document = (
                complete and scope == "document-fields" and node.get("valueSource") == "document"
                and node["name"] in produced and value == old["modelValue"]
                and old["grounding"] == "provisional" and not completed_document_fields.get(old["id"])
                and field_meaning(old["node"]) == field_meaning(node)
            )
            # Empty remaining-source output never erases a saved contribution; a fresh disagreement is saved.
            # Identical carried values retain their original selection too.
            if not confirms_document and not disagreement and (
                value is None or (value == old["modelValue"] and not (isinstance(value, list) and scope == "document"))
            ):
                continue
            if confirms_document or field_meaning(old["node"]) == field_meaning(node):
                conflicts = []
                if scope == "document":
                    if published_values is not None:
                        adopted_subtrees[node["id"]] = []
                    value, disagreement, conflicts = adopted(
                        node, adapt_value(old["node"], node, old["modelValue"]), old.get("disagreement", []),
                        value, disagreement, fresh_subtrees=adopted_subtrees.get(node["id"]))
                if conflicts:
                    proposals[old["id"]] = {"selectionId":selection["id"],"historicalSnapshotId":old_snapshot["id"],"conflicts":conflicts}
                if not confirms_document and value == old["modelValue"] and disagreement == old.get("disagreement", []):
                    continue
                lineage = [old_snapshot["id"] + ":" + old["id"]]
        evidence = []
        for link in links:
            path = link.get("path", [])
            if path[:3] == ["records", record, node["name"]]:
                evidence.append({"anchorId": "a_" + link["segment"] + ("_" + link["cell"] if link.get("cell") else ""),
                                 "occurrenceIds": [], "producer": link})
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
    publication = digest([selection["id"], scope, values, complete, primary, metadata, proposals])
    identity = str(UUID(publication[:32], version=5))
    coverage = {"sourceGeneration": lease.state["source"]["generation"], "primaryScope": scope,
                "recordScope": raw.get("recordScope"), "processingComplete": complete,
                "denominator": None, "incomplete": not complete,
                "completedScopes": {digest(primary): {"scope": scope, "primary": list(primary)}} if primary else {},
                "historicalProposals":proposals,
                "completedDocumentFields":{value["id"]:True for value in values} if complete and scope == "document-fields" else {}}
    if metadata is not None:
        coverage["diagnostics"] = metadata
    snapshot = lease.call("publish_snapshot", identity, selection["id"], values, coverage)
    if published_values is not None:
        # The SQL snapshot includes carried values. Only this local delta was selected for publication.
        published_values.extend((value, adopted_subtrees.get(value["fieldId"], [((), ())])) for value in values)
    return snapshot


def processing_complete(result):
    if any(issue.get("code") == "source_unread" for issue in result.get("issues", [])):
        return False
    return result.get("completeness", {}).get("processing",
        all(call.get("ok") or call.get("recovered") for call in result.get("calls", [])))


def publish_completion(lease, complete, issues=(), *, token_rows=None):
    # Only the final compiler publishes this proof, after all result writes.
    # It also represents successful empty results and carried historical work.
    # The review reads this last snapshot, so it names the run's issues too (never carried to a later snapshot).
    selection = lease.state["selection"]["id"]
    coverage = {"sourceGeneration": lease.state["source"]["generation"],
        "finalizedAttempt": {"attemptId": lease.attempt, "generation": lease.state["generation"],
            "selectionId": selection, "complete": bool(complete)}}
    if issues:
        coverage["diagnostics"] = {"issues": list(issues)}
    identity = str(UUID(digest(["finalized-attempt", coverage])[:32], version=5))
    if token_rows is not None:
        lease.call("stage_review_tokens", identity, token_rows)
    return lease.call("publish_snapshot", identity, selection, [], coverage)


def _reviewable_scalars(fields, nodes, proposals, record):
    """The durable review keeps a single doubtful scalar, without promoting its proposed spans to Evidence.
    The accepted-only artifact stays unchanged. Lists keep their existing occurrence identities; competing
    proposals stay in diagnostics rather than choosing a reading on the researcher's behalf."""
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


def publish_final(lease, result):
    records = result["records"]
    metadata = {key: value for key, value in result.items() if key not in ("records", "reviewTokenSignals")}
    raw_nodes = lease.state["selection"]["schemaTree"]["schemaNodes"]
    signals = result.get("reviewTokenSignals")
    published_values = [] if signals else None
    document_sources = ("document", "source-filename")
    if result.get("strategy") == "article" and (
        any(call["stage"] == "document" and not (call["ok"] or call.get("recovered")) for call in result["calls"])
        or any(issue["code"] == "source_unread" for issue in result["issues"])
    ):
        # Assembly has already saved the partial document readings.
        document_sources = ("source-filename",)
    document_ids = {node["id"] for node in raw_nodes if node.get("valueSource") in document_sources}
    record_ids = {node["id"] for node in raw_nodes if node.get("valueSource") is None}
    if records and document_ids:
        publish_values(lease, records[0], "document-fields", complete=True, field_ids=document_ids, metadata=metadata,
                       published_values=published_values)
    # Record scopes were captured at the producer boundary.
    scopes = lease.state.get("recordScopes", {})
    for index, fields in enumerate(records):
        scope = scopes.get(str(index), scopes.get(index))
        if result["strategy"] == "article":
            scope = "document"
        if scope is None:
            raise ValueError("record has no canonical source scope")
        if result["strategy"] == "catalog":
            fields = _reviewable_scalars(fields, Schema.model_validate(lease.state["selection"]["schemaTree"]).record_nodes,
                                        result.get("proposed", []), index)
        publish_values(lease, fields, scope, record=index, links=result.get("evidence", []), complete=True,
                       field_ids=record_ids, metadata=metadata, disagreements=result.get("disagreements", ()),
                       published_values=published_values)
    token_rows = _published_token_rows(signals, published_values) if signals else None
    publish_completion(lease, processing_complete(result), result.get("issues", ()), token_rows=token_rows)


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
