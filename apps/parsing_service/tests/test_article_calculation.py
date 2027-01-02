"""Article calculations select numbers twice and compute them from their canonical printings."""
import json

import pytest
from pydantic import ValidationError

from kei_exp.kie.extract import calculation, run
from kei_exp.kie.extract.durable import field_meaning
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.source_tools import SourceTools
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class InstructionModel(CountingChat, OpenAIChat):
    pass


def operand(source, quote, number):
    return {"source": source, "quote": quote, "number": number}


def field(operation):
    return {"id": "d", "name": "delta", "type": "number", "description": "Closing balance minus opening balance.",
            "evidencePolicy": "derived", "calculation": operation}


@pytest.mark.parametrize(("check", "expected"), [
    ("same", 5), ("reversed", None), ("another printing", None), ("missing excerpt", None)])
def test_article_computes_the_declared_change_only_from_independently_selected_operands(check, expected):
    doc = evidence(passages(["Setup. Opening balance was 20.", "Closing balance was 25.", "An earlier balance was 20."]))
    opening, closing = operand(1, "Opening balance was 20.", "20"), operand(2, "Closing balance was 25.", "25")
    def propose(system, user, output):
        assert "Declared calculation: difference" in system and set(output["properties"]["delta"]["properties"]) == {
            "left", "right", "sources"}
        return {"delta": {"left": closing, "right": opening, "sources": [1, 2, 3]}}
    def verify(system, user, output):
        claim = json.loads(user)["claims"]["0"]
        assert claim["operation"] == "difference" and not {"left", "right", "proposed", "value"}.intersection(claim)
        assert set(output["properties"]["0"]["properties"]) == {"basis", "left", "right", "sources"}
        left, right = (opening, closing) if check == "reversed" else (closing, opening)
        if check == "another printing":
            right = operand(3, "An earlier balance was 20.", "20")
        return {"0": {"basis": "Closing less opening", "left": left, "right": right,
                      "sources": ["1.1", "2.1"] if check == "missing excerpt" else ["1.2", "2.1", "3.1"]}}
    schema = {"recordDescription": "A report", "schemaNodes": [field("difference")]}
    result = run.dispatch(None, doc, run.ExtractRequest(schema=schema, options=run.historical_options("article")),
                          Router(InstructionModel(propose), InstructionModel(verify)),
                          counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["records"] == [{"delta": expected}]
    assert result["premise_collection"] == {"version": 2, "mode": "full", "fields": [
        {"path": ["records", 0, "delta"], "windows": [{"index": 0, "state": "selected",
         "segments": [p.id for p in doc.passages]}]}]}
    if expected is None:
        assert not result["evidence"] and "derived_unsupported" in {i["code"] for i in result["issues"]}
    else:
        link, = result["evidence"]
        assert link["verbatim"] is False and "location" not in link
        texts = {passage.id: passage.text for passage in doc.passages}
        assert [(s["segment"], texts[s["segment"]][s["start"]:s["end"]])
                for s in link["context"][:2]] == [(doc.passages[1].id, "25"), (doc.passages[0].id, "20")]


@pytest.mark.parametrize(("operation", "left", "right", "expected"), [
    ("sum", "0.1", "0,2", 0.3), ("difference", "−3", "-5", 2),
    ("product", "1.5", "2", 3), ("ratio", "3", "2", 1.5),
    ("ratio", "1", "3", None), ("ratio", "2", "0", None),
    ("sum", "9007199254740991", "1", None)])
def test_exact_arithmetic_rejects_an_unrepresentable_result(operation, left, right, expected):
    tools = SourceTools(evidence(passages([left, right])))
    pair = calculation.select({"left": operand(1, left, left), "right": operand(2, right, right)}, [1, 2], tools)
    if expected is None:
        with pytest.raises(ValueError):
            calculation.evaluate(operation, pair, "number")
    else:
        assert calculation.evaluate(operation, pair, "number") == expected
        if not isinstance(expected, int):
            with pytest.raises(ValueError):
                calculation.evaluate(operation, pair, "integer")


@pytest.mark.parametrize(("text", "raw"), [("20 and 20", "20"), ("−20", "20"), ("120", "20"),
    ("20%", "20"), ("(20)", "20"), ("1.200", "1.200"), ("0,001", "0,001"), ("2.50", "2"), ("1/2", "2"), ("1 234", "234")])
def test_unanchored_or_ambiguous_operands_abstain(text, raw):
    tools = SourceTools(evidence(passages([text, "3"])))
    with pytest.raises(ValueError):
        calculation.select({"left": operand(1, text, raw), "right": operand(2, "3", "3")}, [1, 2], tools)


def test_one_printing_cannot_supply_both_operands():
    tools = SourceTools(evidence(passages(["20"])))
    with pytest.raises(ValueError, match="same printing"):
        calculation.select(dict.fromkeys(("left", "right"), operand(1, "20", "20")), [1], tools)


def test_repeated_equal_operands_need_distinct_printed_descriptions():
    tools = SourceTools(evidence(passages(["Opening balance 20", "Opening balance 20", "Closing balance 20"])))
    opening = operand(1, "Opening balance 20", "20")
    with pytest.raises(ValueError, match="distinct printed descriptions"):
        calculation.select({"left": opening, "right": operand(2, "Opening balance 20", "20")}, [1, 2], tools)
    pair = calculation.select({"left": opening, "right": operand(3, "Closing balance 20", "20")}, [1, 3], tools)
    assert calculation.evaluate("difference", pair, "integer") == 0


def test_schema_and_selection_require_calculations_to_run_through_the_checked_reader():
    node = field("sum")
    def request(nodes, options):
        return run.ExtractRequest(schema={"recordDescription": "A report", "schemaNodes": nodes}, options=options)
    for wrong in ({"calculation": "count"}, {"calculation": None}, {"type": "string"}, {"evidencePolicy": "quoted"},
                  {"valueSource": "document"}):
        with pytest.raises(ValidationError):
            request([{**node, **wrong}], {"strategy": "article"})
    for options in ({"strategy": "catalog"}, {"strategy": "article", "article": {"grounding": "off"}}):
        with pytest.raises(ValidationError, match="declared calculations require"):
            request([node], options)
    with pytest.raises(ValidationError, match="record fields"):
        request([{"id": "obj", "name": "metadata", "type": "object", "children": [node], "valueSource": "document"}],
                {"strategy": "article"})
    assert field_meaning(node) != field_meaning({**node, "calculation": "product"})
