import json
from dataclasses import replace

import pytest

from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages


def schema(*nodes):
    return Schema.model_validate({"recordDescription": "One document", "recordScope": "document",
                                  "schemaNodes": list(nodes) or [{"id": "t", "name": "title", "type": "string"}]})


def _read_all(tools):
    while cursor := tools.execute("status", {})["nextUnread"]:
        tools.execute("read", cursor)


def _proposal_args(tools, args):
    """Expand named fixture rows into the single numeric-path wire format."""
    positions = {key: dict(value) for key, value in getattr(tools, "fixture_rows", {}).items()}
    items = []
    for given in args.get("items", [args]):
        item = dict(given)
        if "segment" in item:
            item["anchor"] = {"first": item.pop("segment"), "text": item["value"]}
        field, explicit = item.pop("field", None), item.pop("occurrence", None)
        keys = list(explicit) if isinstance(explicit, list) else [] if explicit is None else [explicit]
        if field is not None:
            matches = [target for path, target in tools.index.by_id_path.items() if path[-1] == field]
            if len(matches) != 1:
                item["path"] = [field]
                items.append(item)
                continue
            target = matches[0]
            source_path = target.schema_path
        else:
            source_path, inline = [], []
            steps = iter(item["path"])
            for step in steps:
                source_path.append(step)
                node = tools.index.nodes.get(tuple(source_path))
                if node and node.type == "array" and explicit is None:
                    key = next(steps, None)
                    if key is not None:
                        inline.append(key)
            keys = keys or inline
        path, parents, references = [], [], []
        for depth, node_id in enumerate(source_path):
            path.append(node_id)
            node = tools.index.nodes.get(tuple(source_path[:depth + 1]))
            if node and node.type == "array" and keys:
                key = keys.pop(0)
                row_key = json.dumps(key, sort_keys=True) if isinstance(key, dict) else key
                rows = positions.setdefault((tuple(source_path[:depth + 1]), tuple(parents)), {})
                position = key if type(key) is int else rows.setdefault(row_key, max(rows.values(), default=-1) + 1)
                rows.setdefault(position, position)
                path.append(position)
                parents.append(position)
                if isinstance(key, dict):
                    references.append(key)
        item["path"] = path
        if references:
            item["occurrenceSources"] = references
        items.append(item)
    return {"items": items}, positions


def _propose(tools, args, *, capture_id="test"):
    arguments, positions = _proposal_args(tools, args)
    result = tools.execute("propose", arguments)
    tools.fixture_rows = positions
    return result


def _observe_failure(tools, name, args, failure, **kwargs):
    arguments, _ = _proposal_args(tools, args)
    tools.observe_failure(name, arguments, {"failedItems": list(range(len(arguments["items"]))), **failure}, **kwargs)


def test_commit_replay_keeps_one_candidate_its_producer_and_code_point_offsets():
    text = "🏺 e\u0301 repeats e\u0301"
    item, = passages([text])
    source = evidence([item])
    live = ArticlePiTools(source, schema())
    committed = []
    def call(name, args):
        result = _propose(live, args, capture_id="capture-3") if name == "propose" else live.execute(name, args)
        committed.append((name, args, json.loads(json.dumps(result))))
        return result

    call("read", {"segment": item.id})
    with pytest.raises(ValueError, match="ambiguous"):
        call("propose", {"field": "t", "anchor": {"first": item.id, "text": "e\u0301"}})
    at = text.rindex("e\u0301")
    anchor = {"first": item.id, "text": "e\u0301", "start": at}
    candidate = call("propose", {"field": "t", "anchor": anchor, "value": "e\u0301"})["candidates"][0]
    assert "producingAttempt" not in candidate and "generation" not in candidate
    recovered = ArticlePiTools(source, schema())
    recovered.restore_state(json.loads(json.dumps(live.dump_state())))
    duplicate = _propose(recovered, committed[-1][1], capture_id="replayed-call")
    assert duplicate["candidates"][0] == candidate
    recovered.execute("finish", {})
    result = recovered.artifact()
    assert result["records"] == [{"title": "e\u0301"}] and recovered.dump_state()["candidates"] == [candidate]
    assert result["evidence"][0]["location"] == {"raw": "e\u0301", "spans": [{"segment": item.id, "start": at, "end": at+2}]}
    with pytest.raises(ValueError, match="Source Representation"):
        ArticlePiTools(replace(source, digest="other"), schema()).restore_state(live.dump_state())


@pytest.mark.parametrize(("kind", "raw", "proposed", "expected", "location"), [
    ("number", "1.234", 1.234, 1.234, False),  # Both decimal and thousands readings are possible.
    ("number", "about eighteen", 18, 18, False),
    ("boolean", "TRUE", True, True, True),
    ("date", "8 marzo 2024", None, "2024-03-08", True),
    ("date", "03/08/2024", "2024-03-08", "2024-03-08", False),
    ("string", "Amphora", "storage jar", "storage jar", False),
])
def test_normalized_printings_and_contextual_readings_retain_the_selected_span(kind, raw, proposed, expected, location):
    item, = passages([f"Find: {raw}."])
    tools = ArticlePiTools(evidence([item]), schema({"id": "f", "name": "find", "type": kind}))
    tools.execute("read", {"segment": item.id})
    anchor = {"first": item.id, "text": raw}
    args = {"field": "f", "anchor": anchor}
    if proposed is not None:
        args["value"] = proposed
    candidate = _propose(tools, args, capture_id="reading")["candidates"][0]
    assert candidate["value"] == expected
    link = candidate["evidence"]
    assert not link["verbatim"] and link["linked_by"] == "model"
    spans = candidate["sourceRef"]["spans"]
    if location:
        assert link["location"] == {"raw": raw, "spans": spans}
    else:
        assert "location" not in link and link["context"] == spans


def test_normalized_multispan_string_preserves_context_in_canonical_order():
    first, last = passages(["Cedar", "Bay"])
    tools = ArticlePiTools(evidence([first, last]), schema())
    _read_all(tools)
    anchor = {
        "first": first.id, "last": last.id, "prefix": "Cedar", "suffix": "Bay",
    }
    candidate = _propose(tools, {"field": "t", "anchor": anchor, "value": "Cedar Bay"},
                              capture_id="reading")["candidates"][0]
    assert candidate["value"] == "Cedar Bay"
    link = candidate["evidence"]
    assert not link["verbatim"] and "location" not in link
    assert [s["segment"] for s in link["context"]] == [first.id, last.id]


def test_processing_requires_reading_all_windows_and_explicit_field_outcomes():
    item, = passages(["a" * 5600])
    tools = ArticlePiTools(evidence([item]), schema())
    with pytest.raises(ValueError, match="preceding interval"):
        tools.execute("read", {"segment": item.id, "offset": 1})
    read = tools.execute("read", {"segment": item.id})
    with pytest.raises(ValueError, match="read all"):
        _propose(tools, {"field": "t", "anchor": {"first": item.id, "start": 4800, "end": 4810}})
    with pytest.raises(ValueError, match="coverage"):
        tools.execute("finish", {"absentFields": [["t"]]})
    _read_all(tools)
    with pytest.raises(ValueError, match="each field"):
        tools.execute("finish", {})
    assert tools.execute("finish", {"absentFields": [["t"]]})["finished"]
    assert tools.artifact()["records"] == [{"title": None}]
    withheld = ArticlePiTools(replace(evidence([item]), withheld=(replace(item, status="error"),)), schema())
    _read_all(withheld)
    with pytest.raises(ValueError, match="coverage"):
        withheld.execute("finish", {"absentFields": [["t"]]})


def test_ungrounded_typed_values_survive_and_alternatives_have_no_winner():
    source = evidence(passages(["1827"]))
    tools = ArticlePiTools(source, schema({"id": "year", "name": "year", "type": "integer"}))
    with pytest.raises(ValueError, match="read the source"):
        _propose(tools, {"field": "year", "value": 1827, "ungroundedReason": "ambiguous"}, capture_id="unread")
    assert tools.candidates == {}
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError):
        _propose(tools, {"field":"year", "value":True, "ungroundedReason":"unknown"}, capture_id="cap0")
    for value in (1827, 1828):
        _propose(tools, {"field": "year", "value": value, "ungroundedReason": "ambiguous"}, capture_id="cap1")
    tools.execute("finish", {})
    result = tools.artifact()
    assert result["records"] == [{"year": None}]
    assert result["disagreements"] == [{"path": ["year"], "names": ["year"], "alternatives": [
        {"value": 1827, "segments":["p1_s0"]}, {"value":1828, "segments":["p1_s0"]}]}]
    assert not result["evidence"] and len(tools.dump_state()["candidates"]) == 2


def test_pilot_rejects_non_document_scope_and_duplicate_nested_ids():
    with pytest.raises(ValueError, match="document Record Scope"):
        ArticlePiTools(evidence(), Schema.model_validate({
            "recordDescription": "Catalog records",
            "recordScope": "records",
            "schemaNodes": [{"id": "t", "name": "title", "type": "string"}],
        }))
    with pytest.raises(ValueError, match="unique field IDs"):
        ArticlePiTools(evidence(), schema({
            "id": "outer",
            "name": "outer",
            "type": "object",
            "children": [
                {"id": "dup", "name": "a", "type": "string"},
                {"id": "dup", "name": "b", "type": "string"},
            ],
        }))


def test_cross_page_verbatim_and_cell_without_geometry_keep_canonical_spans():
    from tests.test_extraction_rendering import table_passage

    a, = passages(["well-"])
    b, table = passages(["known", "table"], page=2)
    original = table_passage()
    table = replace(table, text=original.text, table=original.table, label="Table")
    source = evidence([a, b, table])
    tools = ArticlePiTools(source, schema({"id": "word", "name": "word", "type": "verbatim-string"},
                                          {"id": "n", "name": "n", "type": "integer"}))
    for segment in (a, b, table):
        tools.execute("read", {"segment": segment.id})
    anchor = {"first": a.id, "last": b.id}
    value = _propose(tools, {"field": "word", "anchor": anchor, "value": "well-\nknown"}, capture_id="a")
    assert [s["segment"] for s in value["candidates"][0]["sourceRef"]["spans"]] == [a.id, b.id]
    mid_run = tools.artifact(final=False)
    assert mid_run["records"] == [{"word": "well-\nknown"}]
    assert mid_run["completeness"] == {"processing": False}
    anchor = {"first": table.id, "cell": "r2_c0", "text": "37"}
    value = _propose(tools, {"field": "n", "value": 37, "anchor": anchor}, capture_id="b")
    assert value["candidates"][0]["sourceRef"]["cell"] == "r2_c0"
    assert value["candidates"][0]["evidence"]["precision"] == "segment"


@pytest.mark.parametrize("with_grid, quote", [(False, "OCR caption"), (True, "in water")])
def test_noncell_table_text_publishes_segment_evidence(with_grid, quote):
    from kei_exp.kie.extract.source_batch import source_link
    from tests.test_extraction_rendering import table_passage

    passage = table_passage() if with_grid else replace(passages(["📝 OCR caption"])[0], label="Table")
    tools = ArticlePiTools(evidence([passage]), schema())
    tools.execute("read", {"segment": passage.id})
    with pytest.raises(ValueError, match="cell must belong|unknown or ambiguous cell"):
        _propose(tools, {"field": "t", "anchor": {"first": passage.id, "cell": "invented", "text": quote}})
    if with_grid:
        with pytest.raises(ValueError, match="name that cell"):
            _propose(tools, {"field": "t", "anchor": {"first": passage.id, "text": "37"}})

    selection = tools.source.extract(passage.id, text=quote)
    with pytest.raises(ValueError, match="cell-aware verifier"):
        source_link(("title",), selection, tools.source, raw=True)
    with pytest.raises(ValueError, match="canonical text"):
        source_link(("title",), {**selection, "raw": ["invented"]}, tools.source, raw=True, allow_table_fragment=True)
    anchor = {"first": passage.id, "text": quote}
    candidate = _propose(tools, {"field": "t", "anchor": anchor, "value": quote},
                              capture_id="caption")["candidates"][0]
    tools.execute("finish", {})
    artifact = tools.artifact()
    start = passage.text.index(quote)
    spans = [{"segment": passage.id, "start": start, "end": start + len(quote)}]
    assert artifact["records"] == [{"title": quote}]
    assert artifact["evidence"] == [candidate["evidence"]]
    link = candidate["evidence"]
    assert candidate["sourceRef"]["cell"] is None and link.get("cell") is None
    assert link["precision"] == "segment" and link["bbox_pt"] == list(passage.bbox_pt)
    assert link["location"] == {"raw": quote, "spans": spans}


def test_failed_legacy_batch_and_failed_fallback_remain_unanswered():
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.article import RootUnanswered
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router
    from tests.helpers.extraction import CountingChat, WordCounter

    class Instruction(CountingChat, OpenAIChat):
        pass
    attempts = []
    def invalid_reply(system, user, reply_schema):
        attempts.append(user)
        return []
    chat = Instruction(invalid_reply)
    with pytest.raises(RootUnanswered):
        run.dispatch(None, evidence(), run.ExtractRequest(schema=schema(), options={"strategy": "article"}),
                     Router(chat, chat), counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert len(attempts) >= 2 and attempts[0] != attempts[-1]

def test_native_read_pages_cover_all_segments_and_status_resumes_after_replay():
    source = evidence(passages([f"Paragraph {i}. " + "x" * 77 for i in range(72)]))
    tools = ArticlePiTools(source, schema())
    recovered = ArticlePiTools(source, schema())
    calls = 0
    cursor = {"segment": source.passages[0].id}
    seen = []
    while cursor is not None:
        result = tools.execute("read", cursor)
        calls += 1
        assert sum(len(part["text"]) for part in result["parts"]) <= 4200
        seen.extend(part["segment"] for part in result["parts"])
        recovered = ArticlePiTools(source, schema())
        recovered.restore_state(json.loads(json.dumps(tools.dump_state())))
        cursor = result["next"]
        assert recovered.execute("status", {})["nextUnread"] == cursor
    assert calls == len(source.passages)
    assert seen == [p.id for p in source.passages]
    assert recovered.execute("finish", {"absentFields": [["t"]]})["finished"]


def test_direct_string_proposal_requires_one_read_literal_and_uses_code_points():
    tools = ArticlePiTools(evidence(passages(["😀 alpha beta beta"])), schema())
    args = {"field": "t", "segment": "p1_s0", "value": "alpha"}
    with pytest.raises(ValueError):
        _propose(tools, args, capture_id="first")
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError):
        _propose(tools, {**args, "value": "beta"}, capture_id="second")
    result = _propose(tools, args, capture_id="third")["candidates"][0]
    assert result["sourceRef"]["spans"] == [{"segment": "p1_s0", "start": 2, "end": 7}]
    assert result["value"] == "alpha"

def test_provisional_and_final_snapshots_keep_the_pdf_value_mark_after_recovery(tmp_path):
    from kei_exp.kie.extract.pi_values import assemble_proposals
    from tests.test_value_mark import assert_at, block, write_pdf

    lines = [(72, 100, "Amphora 4 of 12")]
    write_pdf(tmp_path / "input.pdf", [lines])
    passage = block(lines[0][2], lines)
    source = evidence([passage])
    live = ArticlePiTools(source, schema(), run_dir=tmp_path)
    live.execute("read", {"segment": passage.id})
    _propose(live, {"field": "t", "segment": passage.id, "value": "Amphora"}, capture_id="capture")
    recovered = ArticlePiTools(source, schema())
    recovered.restore_state(json.loads(json.dumps(live.dump_state())))
    (link,) = assemble_proposals(recovered.schema, recovered.candidates.values())["links"]
    (box,) = link["value_boxes_pt"]
    assert_at(box, 72, 100, 0, 7)
    recovered.execute("finish", {})
    assert recovered.artifact()["evidence"] == [link]

def test_incorrect_segment_is_rejected_without_relocating_evidence():
    tools = ArticlePiTools(evidence(passages(["The title", "Body text"])), schema())
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError, match="absent or ambiguous"):
        _propose(tools, {"field": "t", "segment": "p1_s1", "value": "The title"}, capture_id="wrong")
    assert not tools.candidates



def test_oversize_selector_has_a_compact_validation_receipt():
    from kei_exp.kie.extract.pi_tools import tool_failure

    passage, = passages(["One readable passage"])
    domain = ArticlePiTools(evidence([passage]), schema())
    with pytest.raises(ValueError) as error:
        _propose(domain, {"field": "t", "anchor": {"first": passage.id, "prefix": "x" * 428}})
    failure = tool_failure(error.value)
    assert "96 characters" in failure["error"] and "cell ID" in failure["error"] and "xxxx" not in failure["error"]




@pytest.mark.parametrize("outcome", ["complete", "partial"])
def test_rejected_targets_are_diagnostic_without_creating_occurrences_or_overwriting_saved_values(outcome):
    item, = passages(["Observed and confirmed"])
    tree = schema({"id": "tags", "name": "tags", "type": "array", "itemType": "string"})
    tools = ArticlePiTools(evidence([item]), tree)
    read = {"segment": item.id}
    tools.execute("read", read)
    good = {"field": "tags", "occurrence": "one", "value": "Observed", **read}
    first = _propose(tools, good, capture_id="proposal")
    for occurrence in ("one", "row-typo"):
        args = {"field": "tags", "occurrence": occurrence, "anchor": "unknown"}
        with pytest.raises(ValueError) as failure:
            _propose(tools, args, capture_id="rejected")
        _observe_failure(tools, "propose", args, {"ok": False, "error": str(failure.value)})
    places = tools.execute("status", {"field": "tags"})["places"]
    assert {tuple(p["path"]): p["state"] for p in places} == {
        ("tags",): "failed", ("tags", 0): "saved", ("tags", 1): "refused"}
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"completeLists": [["tags"]]})
    if outcome == "complete":
        again = _propose(tools, good, capture_id="same-saved-item")
        assert again["candidates"][0]["id"] == first["candidates"][0]["id"] and len(tools.candidates) == 1
        _propose(tools, {**good, "occurrence": "row-typo", "value": "confirmed"}, capture_id="repaired")
    else:
        with pytest.raises(ValueError, match="incomplete finish requires matching candidate presence"):
            tools.execute("finish", {"outcome": "partial", "completeLists": [["tags"]]})
    finish = {"outcome": outcome, **({"completeLists": [["tags"]]} if outcome == "complete" else {})}
    receipt = tools.execute("finish", finish)
    assert receipt.get("failedProposals", []) == ([] if outcome == "complete" else [["tags", 0], ["tags", 1]])
    artifact = tools.artifact()
    if outcome == "partial":
        assert receipt["failedPlaces"] == [["tags"]]
    assert artifact["records"] == [{"tags": ["Observed", "confirmed"] if outcome == "complete" else ["Observed"]}]
    assert artifact["completeness"]["processing"] == (outcome == "complete")


def test_failed_proposals_do_not_confirm_absence_even_after_a_complete_read():
    item, = passages(["Printed title"])
    tools = ArticlePiTools(evidence([item]), schema())
    _observe_failure(tools, "propose", {"field": "t", "anchor": "unknown"}, {"ok": False, "error": "unknown anchor"})
    with pytest.raises(ValueError, match="incomplete finish requires matching candidate presence"):
        tools.execute("finish", {"outcome": "partial"})
    with pytest.raises(ValueError, match="incomplete finish requires matching candidate presence"):
        tools.execute("finish", {"outcome": "failed", "absentFields": [["t"]]})
    tools.execute("read", {"segment": item.id})
    with pytest.raises(ValueError, match="unresolved failed proposals"):
        tools.execute("finish", {"absentFields": [["t"]]})
    tools.execute("finish", {"outcome": "failed"})
    result = tools.artifact()
    assert result["records"] == [{}]
    assert result["completeness"] == {"processing": False, "outcome": "failed", "nextUnread": None,
                                     "failedProposals": [["t"]], "failedPlaces": [["t"]]}




@pytest.mark.parametrize("target", [
    {"field": "tags", "occurrence": "row-typo"},
    {"field": "tags"},
    {"path": ["rows"]},
])
def test_unanswered_empty_list_cannot_close_over_rejected_proposals(target):
    item, = passages(["Ostia"])
    tree = schema({"id": "name", "name": "name", "type": "string"},
                  {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
                  {"id": "rows", "name": "rows", "type": "array", "children": [
                      {"id": "title", "name": "title", "type": "string"}]})
    tools = ArticlePiTools(evidence([item]), tree)
    tools.execute("read", {"segment": item.id})
    _propose(tools, {"field": "name", "segment": item.id, "value": "Ostia"}, capture_id="saved")
    args = {**target, "anchor": "unknown"}
    with pytest.raises(ValueError) as failure:
        _propose(tools, args, capture_id="refused")
    _observe_failure(tools, "propose", args, {"ok": False, "error": str(failure.value)})
    field = target.get("field") or target["path"][0]
    expected = [{"path": [field], "state": "failed"}]
    if "occurrence" in target:
        expected.append({"path": [field, 0], "state": "refused"})
    assert tools.execute("status", {"field": field})["places"] == expected
    for finish in ({"completeLists": [["tags"], ["rows"]]}, {"absentFields": [["tags"], ["rows"]]}):
        with pytest.raises(ValueError, match="unresolved failed"):
            tools.execute("finish", finish)
    tools.execute("finish", {"outcome": "partial"})
    result = tools.artifact()
    assert result["records"] == [{"name": "Ostia"}] and result["completeness"]["failedPlaces"] == [[field]]


def test_unaddressable_refusal_does_not_invent_a_failed_field_on_a_read_empty_article():
    item, = passages(["No title printed."])
    tools = ArticlePiTools(evidence([item]), schema())
    tools.execute("read", {"segment": item.id})
    _observe_failure(tools, "propose", {"field": "not-in-schema"}, {"ok": False, "error": "unknown field"})
    with pytest.raises(ValueError, match="each field"):
        tools.execute("finish", {})
    assert tools.execute("finish", {"absentFields": [["t"]]})["finished"]


def test_domain_progress_restores_values_evidence_coverage_and_pending_refusals():
    source = evidence(passages(["A retained reading.", "More source."]))
    tree = schema({"id": "a", "name": "first", "type": "string"}, {"id": "b", "name": "second", "type": "string"})
    original = ArticlePiTools(source, tree)
    original.execute("read", {"segment": source.passages[0].id})
    args = {"items": [{"path": ["a"], "anchor": {"first": source.passages[0].id, "text": "retained"}}]}
    saved = original.execute("propose", args)
    invalid = {"items": [{"path": ["b"], "anchor": "unknown"}]}
    from kei_exp.kie.extract.pi_tools import tool_failure
    with pytest.raises(ValueError) as error:
        original.execute("propose", invalid)
    original.observe_failure("propose", invalid, tool_failure(error.value))
    original.execute("finish", {"outcome": "partial"})
    state = json.loads(json.dumps(original.dump_state()))
    restored = ArticlePiTools(source, tree)
    restored.restore_state(state)
    assert restored.artifact() == original.artifact()
    assert restored.dump_state() == state
    restored.finished, restored.assessment = False, {}
    repeated = restored.execute("propose", args)
    assert repeated["candidates"] == saved["candidates"]
    assert "producingAttempt" not in repeated["candidates"][0] and "generation" not in repeated["candidates"][0]
    _read_all(restored)
    with pytest.raises(ValueError, match="unresolved failed"):
        restored.execute("finish", {"absentFields": [["b"]]})
    with pytest.raises(ValueError, match="Source Representation"):
        ArticlePiTools(replace(source, digest="foreign"), tree).restore_state(state)
    with pytest.raises(ValueError, match="schema"):
        ArticlePiTools(source, schema()).restore_state(state)


@pytest.mark.parametrize("args", [
    {"path": ["t"], "value": "single item"},
    {"items": [{"field": "t", "value": "old field alias"}]},
    {"items": [{"path": ["t"], "occurrence": 0, "value": "old occurrence alias"}]},
])
def test_only_the_batched_canonical_path_protocol_is_admitted(args):
    tools = ArticlePiTools(evidence(), schema())
    with pytest.raises(ValueError):
        tools.execute("propose", args)
    assert not tools.candidates


def test_mid_run_propose_publishes_produced_fields_without_finalizing_or_marking_unproduced_absent():
    from tests.test_durable_extraction import MemoryLease

    p, = passages(["Amphora title"])
    tree = {
        "recordDescription": "Doc",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "string"},
            {"id": "u", "name": "unproduced", "type": "string"},
            {"id": "d", "name": "docNote", "type": "string", "valueSource": "document"},
        ],
    }
    tools = ArticlePiTools(evidence([p]), Schema.model_validate(tree))
    tools.execute("read", {"segment": p.id})
    tools.execute("propose", {"items": [{"path": ["t"], "anchor": {"first": p.id, "text": "Amphora"}}]})
    lease = MemoryLease(tree)
    lease.call = lambda name, *args: (
        [] if name == "stage_review_tokens" and pytest.fail("mid-run propose must not stage review tokens")
        else MemoryLease.call(lease, name, *args)
    )
    progress = {"runtime": "pi-native-session-v2", "attemptId": lease.attempt, "sourceName": "s", "state": tools.dump_state()}
    publish_final(lease, {**tools.artifact(final=False), "piProgress": progress}, final=False)
    snap, = lease.publications.values()
    assert "finalizedAttempt" not in snap["coverage"]
    assert snap["coverage"]["completedDocumentFields"] == {}
    assert snap["coverage"]["incomplete"] is True and snap["coverage"]["processingComplete"] is False
    assert snap["coverage"]["diagnostics"]["piProgress"] == progress
    saved, = snap["values"]
    assert saved["fieldId"] == "t" and saved["modelValue"] == "Amphora" and saved["processing"] == "saved"
    assert all(c["path"] and "producingAttempt" not in c and "generation" not in c
               for c in snap["coverage"]["diagnostics"]["piProgress"]["state"]["candidates"])


def test_phantom_list_index_refusal_clears_when_repairing_duplicate_onto_existing_index():
    p, = passages(["at 03/08/2024 here"])
    tools = ArticlePiTools(evidence([p]), schema({"id": "dates", "name": "dates", "type": "array", "itemType": "date"}))
    tools.execute("read", {"segment": p.id})
    narrow = {"first": p.id, "text": "03/08/2024"}
    wide = {"first": p.id, "text": " 03/08/2024 "}
    tools.execute("propose", {"items": [{"path": ["dates", 0], "anchor": narrow, "value": "2024-03-08"}]})
    bad = {"items": [{"path": ["dates", 1], "anchor": wide, "value": "2024-08-03"}]}
    from kei_exp.kie.extract.pi_tools import tool_failure
    with pytest.raises(ValueError) as err:
        tools.execute("propose", bad)
    tools.observe_failure("propose", bad, tool_failure(err.value))
    assert ("dates", 1) in tools.failed_paths
    tools.execute("propose", {"items": [{"path": ["dates", 0], "anchor": wide, "value": "2024-08-03"}]})
    assert not tools.failed_paths
    assert tools.execute("finish", {"completeLists": [["dates"]]})["finished"]
    result = tools.artifact()
    assert result["records"] == [{"dates": [None]}] and len(result["disagreements"]) == 1


def test_coarse_input_readings_preserve_typed_values_and_canonical_context_order():
    first, second = passages(["true 7 1,5", "river bank"])
    source = evidence([replace(first, extent="input"), second])
    nodes = [{"id": key, "name": key, "type": kind} for key, kind in
             [("flag", "boolean"), ("count", "integer"), ("ratio", "number"), ("label", "string")]]
    domain = ArticlePiTools(source, schema(*nodes))
    domain.execute("read", {"segment": first.id})
    domain.execute("read", {"segment": second.id})
    for key, literal, value in [("flag", "true", True), ("count", "7", 7), ("ratio", "1,5", 1.5),
                                ("label", "true 7 1,5\nriver bank", "true 7 1,5\nriver bank")]:
        anchor = {"first": first.id, "last": second.id} if key == "label" else {"first": first.id, "text": literal}
        candidate = domain.execute("propose", {"items": [{"path": [key], "anchor": anchor, "value": value}]})["candidates"][0]
        assert "location" not in candidate["evidence"] and candidate["evidence"]["precision"] == "input"
        assert candidate["value"] == value and candidate["evidence"]["context"] == candidate["sourceRef"]["spans"]


@pytest.mark.parametrize("fragment,value", [("1e", 100000), ("10/", 10), ("12-", 12)])
def test_unparseable_numeric_fragment_cannot_bypass_via_explicit_value(fragment, value):
    p, = passages(["sci 1e5, ratio 10/20, range 12-34"])
    domain = ArticlePiTools(evidence([p]), schema({"id": "n", "name": "n", "type": "number"}))
    domain.execute("read", {"segment": p.id})
    idx = p.text.index(fragment)
    with pytest.raises(ValueError, match="fragment of a printed value"):
        domain.execute("propose", {"items": [{"path": ["n"], "anchor": {"first": p.id, "start": idx, "end": idx + len(fragment)}, "value": value}]})


def test_batch_rollback_prevents_absent_fields_from_turning_valid_sibling_into_false_absence():
    p, = passages(["Amphora"])
    domain = ArticlePiTools(evidence([p]), schema(
        {"id": "a", "name": "a", "type": "string"},
        {"id": "b", "name": "b", "type": "string"},
    ))
    domain.execute("read", {"segment": p.id})
    bad_batch = {"items": [
        {"path": ["a"], "anchor": {"first": p.id, "text": "Amphora"}},
        {"path": ["b"], "anchor": {"first": p.id, "text": "missing"}},
    ]}
    from kei_exp.kie.extract.pi_tools import tool_failure
    with pytest.raises(ValueError):
        domain.execute("propose", bad_batch)
    domain.observe_failure("propose", bad_batch, tool_failure(ValueError("not found")))
    assert not domain.candidates
    assert ("a",) in domain.failed_paths and ("b",) in domain.failed_paths
    with pytest.raises(ValueError, match="unresolved failed"):
        domain.execute("finish", {"absentFields": [["a"], ["b"]]})
