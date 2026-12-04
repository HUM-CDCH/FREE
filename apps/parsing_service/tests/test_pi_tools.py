import json
from dataclasses import replace

import pytest

from kei_exp.kie.extract.pi_tools import ArticlePiTools, proposal_values
from kei_exp.kie.extract.pi_values import assemble_proposals
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages


def schema(*nodes):
    return Schema.model_validate({"recordDescription": "One document", "recordScope": "document",
                                  "schemaNodes": list(nodes) or [{"id": "t", "name": "title", "type": "string"}]})


def test_commit_replay_keeps_one_candidate_its_producer_and_code_point_offsets():
    text = "🏺 e\u0301 repeats e\u0301"
    item, = passages([text])
    source = evidence([item])
    live = ArticlePiTools(source, schema())
    committed = []
    def call(name, args):
        result = live.execute(name, args, capture_id="capture-3")
        committed.append((name, args, json.loads(json.dumps(result))))
        return result

    call("read", {"segment": item.id})
    with pytest.raises(ValueError, match="ambiguous"):
        call("select_span", {"first": item.id, "text": "e\u0301"})
    at = text.rindex("e\u0301")
    anchor = call("select_span", {"first": item.id, "text": "e\u0301", "start": at})["anchor"]
    candidate = call("propose", {"field": "t", "anchor": anchor, "value": "e\u0301"})["candidate"]
    assert candidate["producingCapture"] == "capture-3"
    recovered = ArticlePiTools(source, schema())
    for name, args, result in committed:
        recovered.restore(name, args, result)
    duplicate = recovered.execute("propose", committed[-1][1], capture_id="replayed-call")
    assert duplicate["candidate"] == candidate
    recovered.execute("finish", {})
    result = recovered.artifact()
    assert result["records"] == [{"title": "e\u0301"}] and result["piCandidates"] == [candidate]
    assert result["evidence"][0]["location"] == {"raw": "e\u0301", "spans": [{"segment": item.id, "start": at, "end": at+2}]}
    with pytest.raises(ValueError, match="Source Representation"):
        ArticlePiTools(replace(source, digest="other"), schema()).restore(*committed[0])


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
    anchor = tools.execute("select_span", {"first": item.id, "text": raw})["anchor"]
    args = {"field": "f", "anchor": anchor}
    if proposed is not None:
        args["value"] = proposed
    candidate = tools.execute("propose", args, capture_id="reading")["candidate"]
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
    tools.execute("read", {"segment": first.id})
    anchor = tools.execute("select_span", {
        "first": first.id, "last": last.id, "prefix": "Cedar", "suffix": "Bay",
    })["anchor"]
    candidate = tools.execute("propose", {"field": "t", "anchor": anchor, "value": "Cedar Bay"},
                              capture_id="reading")["candidate"]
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
        tools.execute("select_span", {"first": item.id, "start": 4800, "end": 4810})
    with pytest.raises(ValueError, match="coverage"):
        tools.execute("finish", {"absentFields": ["t"]})
    tools.execute("read", {"segment": item.id, "offset": read["next"]["offset"]})
    with pytest.raises(ValueError, match="each field"):
        tools.execute("finish", {})
    assert tools.execute("finish", {"absentFields": ["t"]})["finished"]
    assert tools.artifact()["records"] == [{"title": None}]
    withheld = ArticlePiTools(replace(evidence([item]), withheld=(replace(item, status="error"),)), schema())
    for offset in (0, read["next"]["offset"]):
        withheld.execute("read", {"segment": item.id, "offset": offset})
    with pytest.raises(ValueError, match="coverage"):
        withheld.execute("finish", {"absentFields": ["t"]})


def test_ungrounded_typed_values_survive_and_alternatives_have_no_winner():
    source = evidence(passages(["1827"]))
    tools = ArticlePiTools(source, schema({"id": "year", "name": "year", "type": "integer"}))
    with pytest.raises(ValueError, match="read the source"):
        tools.execute("propose", {"field": "year", "value": 1827, "ungroundedReason": "ambiguous"}, capture_id="unread")
    assert tools.candidates == {}
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError):
        tools.execute("propose", {"field":"year", "value":True, "ungroundedReason":"unknown"}, capture_id="cap0")
    for value in (1827, 1828):
        tools.execute("propose", {"field": "year", "value": value, "ungroundedReason": "ambiguous"}, capture_id="cap1")
    tools.execute("finish", {})
    result = tools.artifact()
    assert result["records"] == [{"year": None}]
    assert result["disagreements"] == [{"path": ["year"], "names": ["year"], "alternatives": [
        {"value": 1827, "segments":["p1_s0"]}, {"value":1828, "segments":["p1_s0"]}]}]
    assert not result["evidence"] and len(result["piCandidates"]) == 2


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
    anchor = tools.execute("select_span", {"first": a.id, "last": b.id})["anchor"]
    value = tools.execute("propose", {"field": "word", "anchor": anchor, "value": "well-\nknown"}, capture_id="a")
    assert [s["segment"] for s in value["candidate"]["sourceRef"]["spans"]] == [a.id, b.id]
    first = proposal_values(assemble_proposals(tools.schema, tools.candidates.values()), scope="document")
    assert first["field_ids"] == {"word"} and first["complete"] is False
    anchor = tools.execute("select_span", {"first": table.id, "cell": "r2_c0", "text": "37"})["anchor"]
    value = tools.execute("propose", {"field": "n", "value": 37, "anchor": anchor}, capture_id="b")
    assert value["candidate"]["sourceRef"]["cell"] == "r2_c0"
    assert value["candidate"]["evidence"]["precision"] == "segment"


@pytest.mark.parametrize("with_grid, quote", [(False, "OCR caption"), (True, "in water")])
def test_noncell_table_text_publishes_segment_evidence(with_grid, quote):
    from kei_exp.kie.extract.source_batch import source_link
    from tests.test_extraction_rendering import table_passage

    passage = table_passage() if with_grid else replace(passages(["📝 OCR caption"])[0], label="Table")
    tools = ArticlePiTools(evidence([passage]), schema())
    tools.execute("read", {"segment": passage.id})
    with pytest.raises(ValueError, match="cell must belong|unknown or ambiguous cell"):
        tools.execute("select_span", {"first": passage.id, "cell": "invented", "text": quote})
    if with_grid:
        with pytest.raises(ValueError, match="name that cell"):
            tools.execute("select_span", {"first": passage.id, "text": "37"})

    selection = tools.source.extract(passage.id, text=quote)
    with pytest.raises(ValueError, match="cell-aware verifier"):
        source_link(("title",), selection, tools.source, raw=True)
    with pytest.raises(ValueError, match="canonical text"):
        source_link(("title",), {**selection, "raw": ["invented"]}, tools.source, raw=True, allow_table_fragment=True)
    anchor = tools.execute("select_span", {"first": passage.id, "text": quote})["anchor"]
    candidate = tools.execute("propose", {"field": "t", "anchor": anchor, "value": quote},
                              capture_id="caption")["candidate"]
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

def test_one_tool_call_reads_multiple_segments_and_status_resumes_after_replay():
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
        recovered.restore("read", cursor, json.loads(json.dumps(result)))
        cursor = result["next"]
        assert recovered.execute("status", {})["nextUnread"] == cursor
    assert 1 < calls <= 3
    assert seen == [p.id for p in source.passages]
    assert recovered.execute("finish", {"absentFields": ["t"]})["finished"]


def test_direct_string_proposal_requires_one_read_literal_and_uses_code_points():
    tools = ArticlePiTools(evidence(passages(["😀 alpha beta beta"])), schema())
    args = {"field": "t", "segment": "p1_s0", "value": "alpha"}
    with pytest.raises(ValueError):
        tools.execute("propose", args, capture_id="first")
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError):
        tools.execute("propose", {**args, "value": "beta"}, capture_id="second")
    result = tools.execute("propose", args, capture_id="third")["candidate"]
    assert result["sourceRef"]["spans"] == [{"segment": "p1_s0", "start": 2, "end": 7}]
    assert result["producingCapture"] == "third"

def test_provisional_and_final_snapshots_keep_the_pdf_value_mark_after_recovery(tmp_path):
    from tests.test_value_mark import assert_at, block, write_pdf

    lines = [(72, 100, "Amphora 4 of 12")]
    write_pdf(tmp_path / "input.pdf", [lines])
    passage = block(lines[0][2], lines)
    source = evidence([passage])
    live = ArticlePiTools(source, schema(), run_dir=tmp_path)
    recovered = ArticlePiTools(source, schema())
    for name, args in [("read", {"segment": passage.id}),
                       ("propose", {"field": "t", "segment": passage.id, "value": "Amphora"})]:
        receipt = live.execute(name, args, capture_id="capture")
        recovered.restore(name, args, json.loads(json.dumps(receipt)))
    (link,) = assemble_proposals(recovered.schema, recovered.candidates.values())["links"]
    (box,) = link["value_boxes_pt"]
    assert_at(box, 72, 100, 0, 7)
    recovered.execute("finish", {})
    assert recovered.artifact()["evidence"] == [link]

def test_incorrect_segment_offers_search_hint_and_saves_no_candidate():
    tools = ArticlePiTools(evidence(passages(["The title", "Body text"])), schema())
    tools.execute("read", {"segment": "p1_s0"})
    with pytest.raises(ValueError, match="Matching read segments: p1_s0"):
        tools.execute("propose", {"field": "t", "segment": "p1_s1", "value": "The title"}, capture_id="wrong")
    assert not tools.candidates

def test_incomplete_source_is_rejected_before_loading_pi_or_starting_inference(monkeypatch):
    from kei_exp.kie.extract import pi_bridge

    item, = passages(["One readable passage"])
    source = replace(evidence([item]), withheld=(replace(item, status="error"),))
    selection = {"method": {"pi": {"resources": {}}}, "schemaTree": schema().model_dump(by_alias=True, exclude_none=True)}
    monkeypatch.setattr(pi_bridge, "local_resources", lambda: {})
    monkeypatch.setattr(pi_bridge, "PiSession", lambda *args: pytest.fail("opened a Pi session"))
    with pytest.raises(ValueError, match="complete, readable source"):
        pi_bridge.plan_article(None, source, selection)


def test_oversize_selector_has_a_compact_validation_receipt():
    from kei_exp.kie.extract.pi_tools import tool_failure

    passage, = passages(["One readable passage"])
    domain = ArticlePiTools(evidence([passage]), schema())
    with pytest.raises(ValueError) as error:
        domain.execute("select_span", {"first": passage.id, "prefix": "x" * 428})
    failure = tool_failure(error.value)
    assert "96 characters" in failure["error"] and "cell ID" in failure["error"] and "xxxx" not in failure["error"]


@pytest.mark.slow
def test_select_span_repairs_a_literal_in_first_on_the_next_pi_wire(monkeypatch):
    from types import SimpleNamespace
    from kei_exp.kie.extract import pi_bridge

    literal = "Granite"
    passage, = passages(["🏺 " + literal + " vessel"])
    domain = ArticlePiTools(evidence([passage]), schema())
    read = domain.execute("read", {"segment": passage.id})["parts"][0]
    start = {"type": "start", "instructions": "Select the printed material.", "prompt": "Anchor the material.",
             "model": {"id": "fixture", "contextWindow": 32768, "maxTokens": 256},
             "tools": domain.definitions, "sessionId": "repair-span"}

    def prepare(lease, turn, request, *, purpose):
        if turn == 0:
            args = {"first": literal}
        elif turn == 1:
            correction = json.loads(request["messages"][-1]["content"])["error"]
            assert "read.parts[].segment" in correction and '"text":"<exact printed text>"' in correction
            assert 'propose({"items"' in correction and literal not in correction
            assert not domain.anchors
            args = {"first": read["segment"], "text": literal}
        else:
            assert turn == 2
            answer = json.loads(request["messages"][-1]["content"])
            retained = domain.anchors[answer["anchor"]]
            assert set(answer) == {"anchor"} and retained["raw"] == [literal]
            assert retained["spans"] == [{"segment": passage.id, "start": 2, "end": 9}]
            return {"capture": "verified", "response": None}
        call = {"id": f"span-{turn}", "type": "function",
                "function": {"name": "select_span", "arguments": json.dumps(args)}}
        response = {"created": 1, "model": "fixture",
                    "choices": [{"finish_reason": "tool_calls", "message": {"role": "assistant", "tool_calls": [call]}}],
                    "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}}
        return {"capture": f"call-{turn}", "response": response}

    journal = SimpleNamespace(apply_tool=lambda capture, name, call_id, args, execute: execute(),
                              checkpoint=lambda *args: None)
    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    result = pi_bridge.drive_session(None, domain, journal, start, {"entries": [], "turn": 0})
    assert result["pending"] == ["verified"]


@pytest.mark.parametrize("outcome", ["complete", "partial"])
def test_rejected_targets_are_diagnostic_without_creating_occurrences_or_overwriting_saved_values(outcome):
    item, = passages(["Observed and confirmed"])
    tree = schema({"id": "tags", "name": "tags", "type": "array", "itemType": "string"})
    tools = ArticlePiTools(evidence([item]), tree)
    read = {"segment": item.id}
    tools.execute("read", read)
    good = {"field": "tags", "occurrence": "one", "value": "Observed", **read}
    tools.execute("propose", good, capture_id="proposal")
    for occurrence in ("one", "row-typo"):
        args = {"field": "tags", "occurrence": occurrence, "anchor": "unknown"}
        with pytest.raises(ValueError) as failure:
            tools.execute("propose", args, capture_id="rejected")
        tools.observe_failure("propose", args, {"ok": False, "error": str(failure.value)})
    places = tools.execute("status", {"field": "tags"})["places"]
    assert {tuple(p["path"]): p["state"] for p in places} == {
        ("tags",): "failed", ("tags", "one"): "saved", ("tags", "row-typo"): "refused"}
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"completeLists": [["tags"]]})
    again = tools.execute("propose", good, capture_id="same-saved-item")
    assert again["candidate"]["producingCapture"] == "proposal" and len(tools.candidates) == 1
    if outcome == "complete":
        tools.execute("propose", {**good, "occurrence": "row-typo", "value": "confirmed"}, capture_id="repaired")
    else:
        with pytest.raises(ValueError, match="cannot declare"):
            tools.execute("finish", {"outcome": "partial", "completeLists": [["tags"]]})
    finish = {"outcome": outcome, **({"completeLists": [["tags"]]} if outcome == "complete" else {})}
    receipt = tools.execute("finish", finish)
    assert receipt["failedProposals"] == [["tags", "one"], ["tags", "row-typo"]]
    artifact = tools.artifact()
    if outcome == "partial":
        assert receipt["failedPlaces"] == [["tags"]]
    assert artifact["records"] == [{"tags": ["Observed", "confirmed"] if outcome == "complete" else ["Observed"]}]
    assert artifact["completeness"]["processing"] == (outcome == "complete")


def test_failed_proposals_do_not_confirm_absence_even_after_a_complete_read():
    item, = passages(["Printed title"])
    tools = ArticlePiTools(evidence([item]), schema())
    tools.observe_failure("propose", {"field": "t", "anchor": "unknown"}, {"ok": False, "error": "unknown anchor"})
    with pytest.raises(ValueError, match="use partial"):
        tools.execute("finish", {"outcome": "partial"})
    with pytest.raises(ValueError, match="cannot declare"):
        tools.execute("finish", {"outcome": "failed", "absentFields": ["t"]})
    tools.execute("read", {"segment": item.id})
    with pytest.raises(ValueError, match="unresolved failed proposals"):
        tools.execute("finish", {"absentFields": ["t"]})
    tools.execute("finish", {"outcome": "failed"})
    result = tools.artifact()
    assert result["records"] == [{}]
    assert result["completeness"] == {"processing": False, "outcome": "failed", "nextUnread": None,
                                     "failedProposals": [["t"]], "failedPlaces": [["t"]]}


@pytest.mark.slow
@pytest.mark.parametrize("crash", ["after_receipt", "after_checkpoint"])
def test_failed_finish_recovers_at_its_sdk_boundary_before_another_ordinal(monkeypatch, crash):
    from types import SimpleNamespace
    from kei_exp.kie.extract import pi_bridge

    source = evidence(passages(["Printed title"]))
    domain = ArticlePiTools(source, schema())
    lease = SimpleNamespace(attempt="first-attempt")
    saved = {"entries": [], "turn": 0}
    receipts, visits = [], []
    start = {"type": "start", "instructions": "Extract.", "prompt": "Begin.",
             "model": {"id": "test", "contextWindow": 32768, "maxTokens": 256},
             "tools": domain.definitions, "sessionId": "attempt-finish"}
    call = {"id": "finish", "type": "function", "function": {"name": "finish", "arguments": '{"outcome":"failed"}'}}
    response = {"created": 1, "model": "test", "choices": [{"finish_reason": "tool_calls",
                "message": {"role": "assistant", "tool_calls": [call]}}],
                "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}}
    fault = crash

    def prepare(_lease, turn, request, *, purpose):
        visits.append((turn, purpose))
        assert turn == 0
        return {"capture": "capture", "response": response}

    def apply(capture, name, call_id, args, execute):
        nonlocal fault
        if not receipts:
            receipts.append(execute())
            if fault == "after_receipt":
                fault = None
                raise InterruptedError
        return receipts[0]

    def checkpoint(entries, turn):
        nonlocal fault
        saved.update(entries=entries, turn=turn)
        if fault == "after_checkpoint" and entries[-1].get("message", {}).get("role") == "toolResult":
            fault = None
            raise InterruptedError

    monkeypatch.setattr(pi_bridge, "prepare_turn", prepare)
    journal = SimpleNamespace(apply_tool=apply, checkpoint=checkpoint)
    with pytest.raises(InterruptedError):
        pi_bridge.drive_session(lease, domain, journal, dict(start), saved)
    restored = ArticlePiTools(source, schema())
    restored.restore("finish", {"outcome": "failed"}, receipts[0]["value"])
    result = pi_bridge.drive_session(lease, restored, journal, dict(start), saved)
    assert result["result"]["completeness"]["outcome"] == "failed"
    assert saved["entries"][-1]["message"]["details"] == {"attemptId": lease.attempt, "finished": False}
    assert saved["turn"] == 1 and visits == [(0, "turn")] * (2 if crash == "after_receipt" else 1)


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
    tools.execute("propose", {"field": "name", "segment": item.id, "value": "Ostia"}, capture_id="saved")
    args = {**target, "anchor": "unknown"}
    with pytest.raises(ValueError) as failure:
        tools.execute("propose", args, capture_id="refused")
    tools.observe_failure("propose", args, {"ok": False, "error": str(failure.value)})
    field = target.get("field") or target["path"][0]
    expected = [{"path": [field], "state": "failed"}]
    if "occurrence" in target:
        expected.append({"path": [field, target["occurrence"]], "state": "refused"})
    assert tools.execute("status", {"field": field})["places"] == expected
    for finish in ({"completeLists": [["tags"], ["rows"]]}, {"absentFields": ["tags", "rows"]}):
        with pytest.raises(ValueError, match="unresolved failed"):
            tools.execute("finish", finish)
    tools.execute("finish", {"outcome": "partial"})
    result = tools.artifact()
    assert result["records"] == [{"name": "Ostia"}] and result["completeness"]["failedPlaces"] == [[field]]


def test_unaddressable_refusal_does_not_invent_a_failed_field_on_a_read_empty_article():
    item, = passages(["No title printed."])
    tools = ArticlePiTools(evidence([item]), schema())
    tools.execute("read", {"segment": item.id})
    tools.observe_failure("propose", {"field": "not-in-schema"}, {"ok": False, "error": "unknown field"})
    with pytest.raises(ValueError, match="each field"):
        tools.execute("finish", {})
    assert tools.execute("finish", {"absentFields": ["t"]})["finished"]


@pytest.mark.parametrize("owner,boundary,blocked", [(None, False, True), (None, True, False), ("old", False, False)])
def test_retry_reassesses_failed_fields_and_preserves_legacy_receipts(monkeypatch, owner, boundary, blocked):
    from types import SimpleNamespace
    from kei_exp.kie.extract import pi_bridge

    item, = passages(["No title printed."])
    source, tree = evidence([item]), schema()
    old = ArticlePiTools(source, tree)
    read = {"segment": item.id}
    bad = {"field": "t", "anchor": "unknown"}
    refusal = {"ok": False, "error": "unknown anchor", **({"attemptId": owner} if owner else {})}
    receipts = [{"name": "read", "args": read, "result": {"ok": True, "value": old.execute("read", read)}},
                {"name": "propose", "args": bad, "result": refusal}]
    if boundary:
        old.observe_failure("propose", bad, refusal)
        finish = {"outcome": "failed"}
        receipts.append({"name": "finish", "args": finish, "result": {"ok": True,
                         "value": {**old.execute("finish", finish), "attemptId": "old"}}})
    monkeypatch.setattr(pi_bridge, "PiSession", lambda _: SimpleNamespace(load=lambda: {"tools": receipts}))
    monkeypatch.setattr(pi_bridge, "local_resources", lambda: {})
    monkeypatch.setattr(pi_bridge, "drive_session", lambda _, domain, *args, **kwargs: domain)
    lease = SimpleNamespace(attempt="new", state={"effective": {"models": {"fields": {"model": "local", "maxTokens": 256}}}})
    selection = {"schemaTree": tree.model_dump(by_alias=True, exclude_none=True), "id": "pin",
                 "method": {"pi": {"resources": {}, "contextTokens": 32768, "tokenizer": pi_bridge.POLICY}}}
    recovered = pi_bridge.plan_article(lease, source, selection)
    assert recovered.execute("status", {"field": "t"})["places"][0]["state"] == ("failed" if blocked else "unprocessed")
    with pytest.raises(ValueError):
        recovered.execute("finish", {})
    if blocked:
        with pytest.raises(ValueError, match="unresolved failed"):
            recovered.execute("finish", {"absentFields": ["t"]})
    else:
        assert recovered.execute("finish", {"absentFields": ["t"]})["failedProposals"] == [["t"]]
