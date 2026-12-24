"""Synthetic tests for the separate, blind required-field recovery pass."""

import copy
import io
import json

import pytest

import recover_required as repair


def obj(**properties):
    return {"type": "object", "properties": properties, "required": list(properties)}


def prediction(**data):
    return {"extracted_data": data, "field_citations": []}


def answer(**fields):
    return lambda *_: {name: {"line": line, "quote": value} for name, (line, value) in fields.items()}


def test_only_required_nulls_change_and_source_pages_survive_empty_pages():
    schema = obj(
        items={"type": "array"}, summary=obj(total={"type": "integer"}, label={"type": "string"}),
        optional={"type": ["string", "null"]}, paid={"type": "boolean"}, count={"type": "integer"},
    )
    base = prediction(items=[{"product": "A"}], summary={"total": None, "label": "old"},
                      optional=None, paid=False, count=0)
    base["field_citations"].append({"field_path": "items[0].product", "page": 1, "bbox": [0, 0, 1, 1]})
    snapshot = copy.deepcopy(base)

    def ask(messages, shape):
        assert shape["required"] == ["summary.total"]
        assert "old" not in messages[1]["content"]
        return {"summary.total": {"quote": "12,345", "line": 2}}

    result = repair.recover(schema, base, ["A", "", "  Total    $12,345"], ask)
    assert base == snapshot
    snapshot["extracted_data"]["summary"]["total"] = 12345
    snapshot["field_citations"].append({"field_path": "summary.total", "page": 3, "bbox": None})
    assert result == snapshot


def test_rebuild_missing_required_object_only_with_printed_children():
    schema = obj(details=obj(name={"type": ["string", "null"]}, amount={"type": "number"}))
    base = prediction(details=None)
    pages = ["Name: Sample Group\nAmount -8,432.10"]
    ask = answer(**{"details.name": (1, "Sample Group"), "details.amount": (2, "-8,432.10")})
    result = repair.recover(schema, base, pages, ask)
    assert result["extracted_data"] == {"details": {"name": "Sample Group", "amount": -8432.1}}
    assert [c["field_path"] for c in result["field_citations"]] == ["details.name", "details.amount"]
    unsupported = answer(**{"details.name": (0, ""), "details.amount": (2, "-8,432.10")})
    assert repair.recover(schema, base, pages, unsupported) is base


@pytest.mark.parametrize("line,quote", [
    ("Total 14,421", "421"), ("Total 14,421", "14"), ("Total 23.50", "23"), ("Total -30", "30"),
    ("Total (30)", "30"), ("Total 7%", "7"), ("Total 30", "20"), ("Total 2,00", "2,00"),
    ("Total 12", ""), ("Total 123", "12"), ("Total 5−", "5"),
    ("Total -$30", "30"), ("Total - 30", "30"), ("Total − € 30", "30"),
    ("Total ( $30 )", "30"), ("Total 30 %", "30"), ("Total 30 -", "30"),
])
def test_numeric_fragments_are_not_evidence(line, quote):
    assert repair._read("number", quote, line) is None


@pytest.mark.parametrize("reply", [
    None, {}, {"name": {"line": True, "quote": "Bank"}}, {"name": {"line": 2, "quote": "Bank"}},
    {"name": {"line": 1, "quote": "Ban"}}, {"name": {"line": 1, "quote": "Example"}},
    {"name": {"line": 1, "quote": "Bank"}, "other": {"line": 1, "quote": "Bank"}},
])
def test_malformed_wrong_line_or_invented_answer_is_ignored(reply):
    base = prediction(name=None)
    assert repair.recover(obj(name={"type": "string"}), base, ["Bank", "Other"], lambda *_: reply) is base


def test_public_schema_constraints_still_apply_to_entire_prediction():
    base = prediction(name=None, amount=None)
    schema = obj(name={"type": "string"}, amount={"type": "integer", "minimum": 4})
    assert repair.recover(schema, base, ["Bank 3"], answer(name=(1, "Bank"), amount=(1, "3"))) is base


def test_no_call_for_valid_predictions_or_unsupported_targets():
    def unexpected(*_):
        pytest.fail("No recovery needed or supported")

    for node, value in [({"type": "integer"}, 0), ({"type": "array"}, None),
                        ({"type": "string"}, 4), ({"type": ["string", "null"]}, None)]:
        base = prediction(field=value)
        assert repair.recover(obj(field=node), base, ["1"], unexpected) is base


def test_find_middle_page_with_matching_label():
    pages = ["Filler"] * 300
    pages[90] = "Amount net\n12,345"
    rows = repair._excerpts(pages, [(("amount_net",), "integer", "")])
    assert (91, "12,345") in rows
    assert (1, "Filler") in rows and (300, "Filler") in rows
    assert len(rows) < 300


@pytest.mark.parametrize("finish", ["stop", "length"])
def test_endpoint_request_binding_and_truncation(monkeypatch, finish):
    calls = []

    def send(request, timeout):
        body = json.loads(request.data) if request.data else {}
        calls.append(body)
        if request.full_url.endswith("/v1/models"):
            response = {"data": [{"id": "test", "max_model_len": 4096}]}
        elif request.full_url.endswith("/tokenize"):
            response = {"count": 100}
        else:
            assert body["messages"] == calls[1]["messages"]
            assert body["response_format"]["json_schema"]["strict"]
            content = json.dumps({"name": {"line": 1, "quote": "Bank"}})
            response = {"model": "test", "usage": {"prompt_tokens": 100},
                        "choices": [{"finish_reason": finish, "message": {"content": content}}]}
        return io.BytesIO(json.dumps(response).encode())

    monkeypatch.setattr(repair, "urlopen", send)
    bundle = {"schema": obj(name={"type": "string"}), "prediction": prediction(name=None), "pages": ["Bank"]}
    result = repair.run(bundle, "https://example.invalid", "test")
    assert result["accepted"] == (finish == "stop")
    assert result["trace"]["counted"] == 100
    assert len(calls) == 3


def test_a_frequent_label_does_not_hide_another_required_field():
    pages = ["Annual income after deductions 100"] * 400 + ["Other assets 22"] + ["Footer"] * 20
    rows = repair._excerpts(pages, [
        (("income",), "integer", "Annual income after deductions"),
        (("other_assets",), "integer", ""),
    ])
    assert (401, "Other assets 22") in rows
