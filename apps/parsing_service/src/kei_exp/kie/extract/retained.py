"""Retained values are produced from validated stage objects, never debug files."""
from __future__ import annotations

from collections import Counter
from contextlib import nullcontext
from uuid import NAMESPACE_URL, UUID, uuid5

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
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


def _item_key(value):
    """Compare JSON objects independent of key order and numbers by their stored decimal value."""
    if isinstance(value, dict):
        return frozenset((name, _item_key(item)) for name, item in value.items())
    if isinstance(value, list):
        return tuple(_item_key(item) for item in value)
    return scalar_key(value)


def merge_contribution(node, earlier, later, conflicts, held=None, path=(), *, reread: bool = False,
                       fresh_subtrees=None, names=()):
    """Merge one adopted Article value. On request, record (reading path, published path) for each
    complete subtree actually taken from the new reading. Conflict paths use schema IDs; reading paths use names."""
    if held and path in held:  # a carried Value Disagreement keeps its place empty
        if later is not None and later not in held[path]:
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
                    conflicts, held, (*path, child["id"]), reread=reread,
                    fresh_subtrees=fresh_subtrees, names=(*names, child["name"]))
                for child in node.get("children", [])}
    if node["type"] == "array":
        # A reread can account for each historical occurrence once, in any order.
        remaining = Counter(map(_item_key, earlier)) if reread else None
        merged = list(earlier)
        for i, item in enumerate(later):
            if remaining is not None:
                key = _item_key(item)
                if remaining[key] > 0:
                    remaining[key] -= 1
                    continue
            if fresh_subtrees is not None:
                fresh_subtrees.append(((*names, i), (*names, len(merged))))
            merged.append(item)
        return merged
    if later == earlier:
        return earlier
    conflicts.append({"path":list(path),"historical":earlier,"proposed":later})
    return earlier


def _at(node, value, path):
    """The value at a disagreeing place, by child IDs through objects."""
    for child_id in path:
        node = next(child for child in node["children"] if child["id"] == child_id)
        value = value.get(node["name"]) if isinstance(value, dict) else None
    return value


def adopted(node, earlier, carried, later, fresh, *, reread: bool = False, fresh_subtrees=None):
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
    value = merge_contribution(node, earlier, later, conflicts, held, reread=reread, fresh_subtrees=fresh_subtrees)
    return value, [*carried, *kept], conflicts


def _compile_values(state, fields: dict, scope, *, historical, record=0, links=(), complete=False, field_ids=None,
                    disagreements=()):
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
    reread = scope == "document" and any(
        v.get("grounding") == "provisional" or v["id"] in reprocess for v in prior.values()
    )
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
            same_meaning = field_meaning(old["node"]) == field_meaning(node)
            # An identical completed rereading still finishes a provisional document field.
            confirms_document = (
                complete and scope == "document-fields" and node.get("valueSource") == "document"
                and node["name"] in produced and value == old["modelValue"]
                and old["grounding"] == "provisional" and not completed_document_fields.get(old["id"])
                and same_meaning
            )
            # Empty remaining-source output never erases a saved contribution; a fresh disagreement is saved.
            # Even an identical Article object can contain new occurrences in a disjoint reading.
            merge_composite = scope == "document" and (isinstance(value, list) or (same_meaning and isinstance(value, dict)))
            if not confirms_document and not disagreement and (
                value is None or (value == old["modelValue"] and not merge_composite)
            ):
                continue
            if same_meaning:
                conflicts = []
                if scope == "document":
                    adopted_subtrees[node["id"]] = []
                    value, disagreement, conflicts = adopted(
                        node, adapt_value(old["node"], node, old["modelValue"]), old.get("disagreement", []),
                        value, disagreement, reread=reread, fresh_subtrees=adopted_subtrees[node["id"]])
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
    return values, proposals, adopted_subtrees


def publish_values(lease, fields: dict, scope, *, record=0, links=(), complete=False, primary=(), field_ids=None,
                   metadata=None, historical=None, disagreements=()):
    selection = lease.state["selection"]
    if historical is None:
        historical = lease.call("historical_coverage")
    values, proposals, _ = _compile_values(
        lease.state, fields, scope, historical=historical, record=record, links=links, complete=complete,
        field_ids=field_ids, disagreements=disagreements)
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
    """Unified fills an empty field in its Catalog record with a single schema-valid scalar proposal.
    The proposal and its spans stay in `proposed`. Only accepted links enter `evidence`.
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


def publish_final(lease, result):
    """Publish all final readings, run diagnostics and attempt proof on one cut."""
    records = result["records"]
    metadata = {key: value for key, value in result.items()
                if key not in ("records", "document_values", "reviewTokenSignals")}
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
    completed_document_values = []
    document_fields = records[0] if records else result.get("document_values")
    if document_fields is not None:
        complete_ids = filename_ids
        if document_ids and not document_complete(result):
            compile_scope(document_fields, "document-fields", field_ids=document_ids, complete=False)
        else:
            complete_ids = filename_ids | document_ids
        if complete_ids:
            completed_document_values = compile_scope(document_fields, "document-fields", field_ids=complete_ids)
    # Record scopes were captured at the producer boundary.
    scopes = lease.state.get("recordScopes", {})
    if records and result["strategy"] == "catalog":
        record_nodes = Schema.model_validate(selection["schemaTree"]).record_nodes
    for index, fields in enumerate(records):
        scope = scopes.get(str(index), scopes.get(index))
        if result["strategy"] == "article":
            scope = "document"
        if scope is None:
            raise ValueError("record has no canonical source scope")
        if result["strategy"] == "catalog":
            fields = _reviewable_scalars(fields, record_nodes, result.get("proposed", []), index)
        compile_scope(fields, scope, record=index, links=result.get("evidence", []),
                      field_ids=record_ids, disagreements=result.get("disagreements", ()))
    values = list(values_by_id.values())
    coverage = {"sourceGeneration": lease.state["source"]["generation"],
                "finalizedAttempt": {"attemptId": lease.attempt, "generation": lease.state["generation"],
                                     "selectionId": selection["id"], "complete": bool(processing_complete(result))},
                "completedScopes": {}, "historicalProposals": proposals,
                "completedDocumentFields": {value["id"]: True for value in completed_document_values},
                "diagnostics": metadata}
    identity = str(uuid5(NAMESPACE_URL, canonical(["final-snapshot", selection["id"], values, coverage])))
    if signals:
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
