"""Independent PDF evidence for derived values, including durable role routing."""
from copy import deepcopy
import json

import pytest

from kei_exp.kie.extract import llm, run
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.vision import ModelReply, index_pdf, run_vision
from tests.test_vision_engine import _make_multipage_pdf


def schema(operation="difference"):
    return Schema(recordDescription="Annual survey", recordScope="document", schemaNodes=[
        {"id": "l", "name": "label", "type": "string"},
        {"id": "g", "name": "change", "type": "number", "evidencePolicy": "derived", "calculation": operation},
        {"id": "s", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ])


def answer():
    return {
        "label": "Earlier",
        "change": {
            "left": {"source": 2, "quote": "Later 125", "number": "125"},
            "right": {"source": 1, "quote": "Earlier 100", "number": "100"},
            "sources": [1, 2],
        },
        "trend": {"value": "Increasing", "sources": [1, 2]},
    }


def reply(data):
    return ModelReply(json.dumps({"data": data, "refs": [["label", 1, 1, 1], ["change", 1]],
                                  "more": False, "cursor": None}), finish="stop")


@pytest.fixture
def pdf():
    return _make_multipage_pdf([["Earlier 100"], ["Later 125"]])


def test_real_dispatch_sends_a_blind_check_to_the_other_role_and_retains_premises(tmp_path, pdf):
    path = tmp_path / "source.pdf"
    path.write_bytes(pdf)
    calls = []

    class Chat:
        def __init__(self, model):
            self.model = model

        def complete(self, *, system, user, schema, images, **kwargs):
            assert [mime for mime, data in images if data] == ["image/jpeg"] * 2
            assert "[S1] Earlier 100" in user and "[S2] Later 125" in user
            assert "Increasing" not in user + system
            assert ("INDEPENDENT CHECK" in system) == (self.model == "reasoning")
            change = schema["properties"]["data"]["properties"]["change"]
            assert set(change["properties"]) == {"sources", "left", "right"}
            calls.append(self.model)
            return llm.Reply(reply(answer()).text, 50, 25, "stop", 0.1)

    request = run.ExtractRequest(schema=schema(), options={"strategy": "article"})
    result = run.extract(path, request, Router(Chat("fields"), Chat("reasoning")))
    assert calls == ["fields", "reasoning"]
    assert result["method"]["verificationModel"] == "reasoning"
    assert result["records"] == [{"label": "Earlier", "change": 25, "trend": "Increasing"}]
    assert [c["stage"] for c in result["calls"]] == ["extract", "verification"]
    assert result["completeness"]["processing"]
    for field in ("change", "trend"):
        support = [item for item in result["evidence"] if item["path"][-1] == field]
        assert [x["page"] for x in support] == [1, 2]
        assert all(x["boxes_pt"] and x["support"] == "supporting" for x in support)


@pytest.mark.parametrize("reason", ["answer", "operands", "foreign", "repeat", "substring", "truncated", "failed"])
def test_unverified_values_always_abstain_without_losing_ordinary_fields(pdf, reason):
    draft, second = answer(), answer()
    second["trend"]["value"] = "Decreasing"
    if reason == "answer":
        draft["change"] = second["change"] = 25
    elif reason == "operands":
        c = second["change"]
        c["left"], c["right"] = c["right"], c["left"]
    elif reason == "foreign":
        for data in (draft, second):
            data["change"]["sources"] = [1, 3]
    elif reason == "repeat":
        for data in (draft, second):
            data["change"]["right"] = data["change"]["left"]
    elif reason == "substring":
        for data in (draft, second):
            data["change"]["left"]["number"] = "25"
    check = reply(second)
    if reason == "truncated":
        check = ModelReply(check.text, "length")
    if reason == "failed":
        check = ModelReply("", error="synthetic failure")
    replies = iter([reply(draft), check])
    result = run_vision(index_pdf(pdf), schema(), lambda spec: next(replies))
    assert result.records == [{"label": "Earlier", "change": None, "trend": None}]
    assert all(link["path"][-1] == "label" for link in result.links)
    assert result.completeness["processing"] == (reason not in ("failed", "truncated"))
    assert [issue["code"] for issue in result.issues] == ["derived_unverified", "derived_unverified"]


def test_a_null_reading_needs_no_verification_and_cannot_be_filled_from_a_number_elsewhere(pdf):
    result = run_vision(index_pdf(pdf), schema(), lambda spec: reply({"label": "Earlier", "trend": None, "change": None}))
    assert len(result.calls) == 1
    assert result.records[0]["change"] is None


@pytest.mark.parametrize("bottom", ["0", "3"])
def test_no_division_by_zero_or_silent_rounding(bottom):
    doc = index_pdf(_make_multipage_pdf([[f"Earlier {bottom}", "Later 125"]]))
    proposal = answer()
    proposal["change"]["right"].update(quote=f"Earlier {bottom}", number=bottom)
    result = run_vision(doc, schema("ratio"), lambda spec: reply(proposal))
    assert result.records[0]["change"] is None


def test_reordered_catalog_members_cannot_inherit_another_rows_derivation(pdf):
    tree = Schema(recordDescription="Surveys", recordScope="records", schemaNodes=[
        {"id": "name", "name": "name", "type": "string", "recordIdentity": True},
        {"id": "trend", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ])
    raw = {"records": [{"name": name, "trend": answer()["trend"]} for name in ("Earlier", "Later")]}
    other = deepcopy(raw)
    other["records"].reverse()
    replies = iter([reply(raw), reply(other)])
    done = run_vision(index_pdf(pdf), tree, lambda _: next(replies))
    assert done.records == [{"name": "Earlier", "trend": None}, {"name": "Later", "trend": None}]


@pytest.mark.parametrize("reason", ["ok", "missing", "foreign", "uncertain", "failed", "scope", "contradiction", "truncated"])
def test_split_document_requires_each_window_and_two_identical_local_selections(reason):
    # The other printed number must not become an ordinary box for the computed difference.
    doc = index_pdf(_make_multipage_pdf([["Earlier 100"], ["Other 25"], ["No data"], ["No data"], ["Later 125"]]))
    calls = []

    def complete(spec):
        calls.append((spec.stage, spec.pages))
        props = spec.response_schema["properties"]["data"]["properties"]
        if spec.pages == (1, 5):
            assert set(props) == {"change", "trend"}
            assert "Other 25" not in spec.user and "[S1] Earlier 100" in spec.user and "[S2] Later 125" in spec.user
            data = answer()
            data["label"] = "Out of scope"
            for name in ("change", "trend"):
                data[name]["scope"] = "local" if reason != "scope" else "global"
            if reason == "contradiction" and spec.stage == "verification":
                data["trend"]["value"] = "Decreasing"
                c = data["change"]
                c["left"], c["right"] = c["right"], c["left"]
            if reason == "truncated":
                return ModelReply(reply(data).text, "length")
            return reply(data)
        assert spec.stage == "extract"
        assert set(props["change"]["properties"]) == {"state", "sources"}
        report = {"state": "selected", "sources": [1]}
        if spec.pages == (5,):
            if reason == "missing":
                return reply({"label": None})
            if reason == "foreign":
                report["sources"] = [2]
            if reason == "uncertain":
                report = {"state": "uncertain", "sources": []}
            if reason == "failed":
                return ModelReply("", error="synthetic failure")
        return reply({"label": "Earlier" if 1 in spec.pages else None, "change": report, "trend": report})

    result = run_vision(doc, schema(), complete)
    assert calls[:2] == [("extract", (1, 2, 3, 4)), ("extract", (5,))]
    if reason in ("ok", "scope", "contradiction"):
        assert calls[2:] == [("extract", (1, 5)), ("verification", (1, 5))]
    if reason in ("missing", "foreign", "uncertain", "failed"):
        assert len(calls) == 2
    assert result.records[0]["label"] == "Earlier"
    assert result.records[0]["change"] == (25 if reason == "ok" else None)
    assert result.records[0]["trend"] == ("Increasing" if reason == "ok" else None)
    assert result.completeness["processing"] == (reason not in ("failed", "truncated"))
    links = [x for x in result.links if x["path"][-1] == "change"]
    assert [x["page"] for x in links] == ([1, 5] if reason == "ok" else [])


def test_too_many_selected_pages_cannot_be_silently_truncated():
    doc = index_pdf(_make_multipage_pdf([[f"Quantity {i}"] for i in range(5)]))

    def complete(spec):
        ids = list(range(1, len(spec.pages) + 1))
        return reply({"label": None, "change": {"state": "selected", "sources": ids},
                      "trend": {"state": "none", "sources": []}})

    result = run_vision(doc, schema(), complete)
    assert result.completeness["processing"] and len(result.calls) == 2
    assert result.records[0]["change"] is None
    assert {issue["code"] for issue in result.issues} == {"derived_premises_exceed_budget", "derived_without_premises"}


def test_no_unrelated_citations_on_an_otherwise_valid_calculation():
    doc = index_pdf(_make_multipage_pdf([["Earlier 100", "Later 125", "Unrelated 36"]]))
    data = answer()
    data["change"]["sources"].append(3)
    result = run_vision(doc, schema(), lambda spec: reply(data))
    assert result.records[0]["change"] is None
    assert result.records[0]["trend"] == "Increasing"


def test_anonymous_item_cannot_inherit_a_checked_answer_when_identity_was_required(pdf):
    tree = Schema(recordDescription="Surveys", recordScope="records", schemaNodes=[
        {"id": "name", "name": "name", "type": "string", "recordIdentity": True},
        {"id": "title", "name": "title", "type": "string"},
        {"id": "trend", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ])
    raw = {"records": [{"name": None, "title": "Earlier", "trend": answer()["trend"]}]}
    done = run_vision(index_pdf(pdf), tree, lambda _: reply(raw))
    assert done.records[0]["trend"] is None


@pytest.mark.parametrize("operation,expected", [("sum", 225), ("product", 12500), ("difference", None), ("ratio", None)])
def test_only_commutative_operations_accept_swapped_operand_locations(pdf, operation, expected):
    first, second = answer(), answer()
    c = second["change"]
    c["left"], c["right"] = c["right"], c["left"]
    second["trend"] = {"value": "INCREASING", "sources": [2]}
    messages = iter([reply(first), reply(second)])
    result = run_vision(index_pdf(pdf), schema(operation), lambda _: next(messages))
    assert result.records[0]["change"] == expected
    assert result.records[0]["trend"] == "Increasing"
    assert [link["page"] for link in result.links if link["path"][-1] == "trend"] == [2]


@pytest.mark.parametrize("sources", [([1], [2]), ([1, 2], [2, 3])])
def test_independent_syntheses_with_unrelated_citations_are_not_combined(sources):
    doc = index_pdf(_make_multipage_pdf([["Earlier 100", "Later 125", "Another city"]]))
    replies = iter(reply({**answer(), "trend": {"value": "Increasing", "sources": ids}}) for ids in sources)
    result = run_vision(doc, schema(), lambda _: next(replies))
    assert result.records[0]["trend"] is None and not [l for l in result.links if l["path"][-1] == "trend"]


@pytest.mark.parametrize("printed,value,accepted", [
    ("12 500", 12500, True), ("12,500", 12500, True), ("12%", 12, True), ("EUR500", 500, True),
    ("Participants were randomised", True, True), ("12%", 0.12, False), ("12 500", 500, False),
    ("-500", 500, False), ("500 cases", 1, False),
])
def test_local_premise_checks_the_whole_number_in_context(printed, value, accepted):
    doc = index_pdf(_make_multipage_pdf([[printed], ["Filler"], ["Filler"], ["Filler"], ["Filler"]]))
    tree = Schema(recordDescription="Study", recordScope="document", schemaNodes=[
        {"id": "n", "name": "item", "type": "boolean" if isinstance(value, bool) else "number",
         "evidencePolicy": "derived"},
    ])

    def send(spec):
        if spec.pages == (1,):
            return reply({"item": {"scope": "local", "value": value, "sources": [1]}})
        return reply({"item": {"state": "selected", "sources": [1]} if 1 in spec.pages
                      else {"state": "none", "sources": []}})

    result = run_vision(doc, tree, send)
    assert result.records[0]["item"] == (value if accepted else None)
    assert len(result.links) == int(accepted)
    if accepted:
        assert result.links[0]["page"] == 1 and result.links[0]["support"] == "supporting"


@pytest.mark.parametrize("with_id", [False, True])
@pytest.mark.parametrize("kind,second,accepted", [
    ("string", "annual  SURVEY", True),
    ("string", "Different title", False),
    ("verbatim-string", "annual  SURVEY", False),
    ("string", "Annual Survey", True),
])
def test_verification_matches_only_the_same_catalog_row(pdf, with_id, kind, second, accepted):
    schema_nodes = [
        {"id": "t", "name": "title", "type": kind},
        {"id": "d", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ]
    if with_id:
        schema_nodes.append({"id": "k", "name": "code", "type": "string", "recordIdentity": True})
    tree = Schema(recordDescription="Surveys", recordScope="records", schemaNodes=schema_nodes)
    row = {"title": "Annual Survey", "trend": answer()["trend"]}
    if with_id:
        row["code"] = "S-03"
    check = {**row, "title": second}
    if with_id:
        check["code"] = "s-03"
    answers = iter([reply({"records": [row]}), reply({"records": [check]})])
    done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
    assert done.records[0]["trend"] == ("Increasing" if accepted else None)
    assert done.records[0]["title"] == "Annual Survey"


def _source(value, *ids):
    return {"value": value, "sources": list(ids)}


@pytest.mark.parametrize("scope", ["records", "document"])
@pytest.mark.parametrize("kind,second,expected", [
    ("string", "annual  SURVEY", "Increasing"),
    ("string", "annual-survey", None),
    ("verbatim-string", "annual  SURVEY", None),
])
def test_nested_item_verification_uses_the_declared_text_semantics(pdf, scope, kind, second, expected):
    tree = Schema(recordDescription="Series", recordScope=scope, schemaNodes=[
        {"id": "a", "name": "entries", "type": "array", "children": [
            {"id": "b", "name": "labels", "type": "array", "itemType": kind},
            {"id": "c", "name": "trend", "type": "string", "evidencePolicy": "derived"},
        ]},
    ])

    def series(title):
        data = {"entries": [{"labels": [title], "trend": _source("Increasing", 2)}]}
        return reply({"records": [data]} if scope == "records" else data)

    answers = iter([series("Annual Survey"), series(second)])
    done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
    assert done.records == [{"entries": [{"labels": ["Annual Survey"], "trend": expected}]}]
    assert [link["page"] for link in done.links if link["path"][-1] == "trend"] == ([2] if expected else [])


@pytest.mark.parametrize("second,expected", [("s-03", "Increasing"), ("s03", None), (" ", None)])
def test_verification_matches_declared_ids_like_the_catalog_merge(pdf, second, expected):
    tree = Schema(recordDescription="Series", recordScope="records", schemaNodes=[
        {"id": "k", "name": "code", "type": "verbatim-string", "recordIdentity": True},
        {"id": "d", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ])
    answers = iter(reply({"records": [{"code": key, "trend": _source("Increasing", 2)}]})
                   for key in ("S-03", second))
    done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
    assert done.records == [{"code": "S-03", "trend": expected}]


def test_disputed_array_items_are_dropped_but_keep_the_other_items_premises(pdf):
    tree = Schema(recordDescription="Series", recordScope="document", schemaNodes=[
        {"id": "t", "name": "trends", "type": "array", "itemType": "string", "evidencePolicy": "derived"},
    ])
    for keep in (False, True):
        tail = [_source("Rising", 2)] if keep else []
        answers = iter([reply({"trends": [_source(x, 1), *tail]}) for x in ("Steady", "Falling")])
        done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
        assert done.completeness["processing"] and not done.incomplete_pages
        assert done.records == [{"trends": ["Rising"] if keep else None}]
        assert [x["code"] for x in done.issues] == ["derived_unverified"]
        assert [(link["path"], link["page"]) for link in done.links] == (
            [(["records", 0, "trends", 0], 2)] if keep else []
        )


def test_abstention_drops_a_derived_only_catalog_row_preserving_other_rows_and_refs(pdf):
    tree = Schema(recordDescription="Series", recordScope="records", schemaNodes=[
        {"id": "t", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ])
    for tail in ([], [{"trend": _source("Rising", 2)}]):
        answers = iter([reply({"records": [{"trend": _source(x, 1)}, *tail]}) for x in ("Steady", "Falling")])
        done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
        assert done.completeness["processing"] and not done.incomplete_pages
        assert done.records == ([{"trend": "Rising"}] if tail else [])
        assert [x["code"] for x in done.issues] == ["derived_unverified"]
        assert [(link["path"], link["page"]) for link in done.links] == (
            [(["records", 0, "trend"], 2)] if tail else []
        )
    empty = run_vision(index_pdf(pdf), tree, lambda _: reply({"records": [{"trend": None}]}))
    assert not empty.completeness["processing"] and empty.issues[0]["code"] == "empty_record"


def test_number_agreement_is_exact_across_json_forms_and_keeps_booleans_distinct(pdf):
    tree = Schema(recordDescription="Survey", recordScope="records", schemaNodes=[
        {"id": "k", "name": "item", "type": "number", "recordIdentity": True},
        {"id": "n", "name": "delta", "type": "number", "evidencePolicy": "derived"},
    ])
    for key, value, accepted in [(1.0, 1.0, True), (1, True, False), (1, 1.001, False), (True, 1, False)]:
        answers = iter([reply({"records": [{"item": k, "delta": _source(v, 1)}]}) for k, v in ((1, 1), (key, value))])
        done = run_vision(index_pdf(pdf), tree, lambda _: next(answers))
        assert done.records == [{"item": 1, "delta": 1 if accepted else None}]
        assert done.completeness["processing"]


def test_prompt_distinguishes_literal_dots_in_derived_collection_and_catalog_paths(pdf):
    from kei_exp.kie.vision.prompt import build_extract_prompt

    doc = index_pdf(pdf)
    nodes = [
        {"id": "t", "name": "a.b", "type": "string", "evidencePolicy": "derived"},
        {"id": "a", "name": "a", "type": "object", "children": [
            {"id": "b", "name": "b", "type": "string", "evidencePolicy": "derived"},
        ]},
    ]
    article = Schema(recordDescription="Survey", recordScope="document", schemaNodes=nodes)
    system, _ = build_extract_prompt(article, doc, [1, 2])
    assert 'DERIVED FIELDS: ["a.b"], a.b' in system
    system, _ = build_extract_prompt(article, doc, [1], collect=("a.b",))
    assert 'COLLECT ONLY for ["a.b"].' in system and "DERIVED FIELDS: a.b" in system
    key = {"id": "id", "name": "row.id", "type": "string", "recordIdentity": True}
    catalog = Schema(recordDescription="Series", recordScope="records", schemaNodes=[key, *nodes])
    system, _ = build_extract_prompt(catalog, doc, [1, 2])
    assert 'printed identity ["row.id"]' in system
    assert 'DERIVED FIELDS: records[0]["a.b"], records[0].a.b' in system


def test_independent_continuation_can_omit_read_metadata_but_must_finish_each_derived_item(pdf):
    from kei_exp.kie.vision.reply import checkpoint_text

    tree = Schema(recordDescription="Trends", recordScope="document", schemaNodes=[
        {"id": "t", "name": "trends", "type": "array", "itemType": "string", "evidencePolicy": "derived"},
        {"id": "l", "name": "label", "valueSource": "document", "type": "string"},
    ])
    stages = []

    def send(spec):
        stages.append(spec.stage)
        continuing = len(stages) > 2
        data = {"trends": [_source("Rising", 2)]} if continuing else {"trends": [_source("Steady", 1)], "label": "Earlier"}
        text = json.dumps({"data": data, "more": len(stages) == 1})

        def checked(raw, policy=spec.reply_policy):
            return checkpoint_text(raw, "stop", spec.stage, spec.response_schema, len(spec.pages), policy)

        if spec.stage == "verification" and continuing:
            assert checked(text, None) is None
            assert checked(text, {"synthesis": True}) is None
            assert checked(text, {**spec.reply_policy, "missing": [["label"]]}) is None
            assert checked('{"data":{"trends":[{"value":"Rising"}]}}') is None
            assert checked('{"data":{"trends":[]},"more":true}') is None
        assert checked(text) == text
        return ModelReply(text, finish="stop")

    done = run_vision(index_pdf(pdf), tree, send)
    assert stages == ["extract", "verification", "continue", "verification"]
    assert done.completeness["processing"] and not done.issues
    assert done.records == [{"trends": ["Steady", "Rising"], "label": "Earlier"}]
    assert done.document_values == {"label": "Earlier"}


def test_continuation_counts_read_members_even_when_all_prior_members_were_disputed(pdf):
    from kei_exp.kie.vision.reply import checkpoint_text

    tree = Schema(recordDescription="Series", recordScope="document", schemaNodes=[
        {"id": "t", "name": "trends", "type": "array", "itemType": "string", "evidencePolicy": "derived"},
    ])
    stages = []
    answers = iter([("Steady", 1, True), ("Falling", 1, False), ("Rising", 2, False), ("Rising", 2, False)])

    def send(spec):
        stages.append(spec.stage)
        if spec.stage == "continue":
            assert "Already extracted item count: 1" in spec.system
        value, source, more = next(answers)
        text = json.dumps({"data": {"trends": [_source(value, source)]}, "more": more})
        assert checkpoint_text(text, "stop", spec.stage, spec.response_schema, len(spec.pages), spec.reply_policy) == text
        return ModelReply(text, finish="stop")

    done = run_vision(index_pdf(pdf), tree, send)
    assert stages == ["extract", "verification", "continue", "verification"]
    assert done.completeness["processing"] and done.records == [{"trends": ["Rising"]}]
    assert [(link["path"], link["page"]) for link in done.links] == [(["records", 0, "trends", 0], 2)]
