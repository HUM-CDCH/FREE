"""U2 experiment. Exercise the production call seam with scripted fields and reasoning roles."""
import json
from dataclasses import replace

from experiments.article_candidates.reader import extract
from kei_exp.kie.extract.llm import NuExtractChat, Reply
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.run import ExtractRequest, historical_options
from kei_exp.kie.extract.schema import Schema
from kei_exp.pagefile import PageTable, TableCell
from tests.helpers.chat import FakeChat
from tests.test_extract_stages import FixedCounter, evidence, passages


def request(*fields):
    nodes = [dict(id=field["name"], **field) for field in fields]
    return ExtractRequest(schema=Schema(recordDescription="One document", recordScope="document", schemaNodes=nodes),
                          options=historical_options("article"))


def run(source, plan, read, resolve, counter=None):
    return extract(evidence(source), plan, Router(FakeChat(read), FakeChat(resolve)),
                   counter={"fields": counter or FixedCounter(), "reasoning": FixedCounter()})


def candidate(value, quote, origin="p1_s0"):
    return {"value": value, "quote": quote, "origin": origin}


def test_document_metadata_keeps_its_quote_and_filename_is_never_offered_to_the_model():
    plan = request({"name": "city", "type": "string", "valueSource": "document"},
                   {"name": "file", "type": "string", "valueSource": "source-filename"})
    def read(system, user, shape):
        assert list(shape["properties"]) == ["city"]
        return {"city": [candidate("Roma", "Roma")]}

    passages_read = passages(["Roma"])
    result = run(passages_read, plan, read, lambda *_: {"city": "C1"})
    assert result["records"] == [{"city": "Roma", "file": evidence(passages_read).source_name}]
    assert [p["path"] for p in result["quoted_support"]] == [["records", 0, "city"]]
    assert result["unverified"] == []


def test_read_and_resolve_typed_alternatives_keep_quote_and_cell():
    passage = passages(["Earlier year 1841\nFinal year 1842"])[0]
    cell = TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role=None, text="Final year 1842",
                     start=18, end=33, bbox_pt=(1., 2., 3., 4.))
    source = [replace(passage, table=PageTable(rows=1, columns=1, cells=[cell], producer="test"))]
    plan = request({"name": "year", "type": "integer"})

    def read(system, user, shape):
        assert "[p1_s0/r0_c0]\nFinal year 1842" in user
        # Both the counting and the live NuExtract path consume the actual production template.
        body = NuExtractChat().request_body(system=system, user=user, schema=shape)
        template = json.loads(body["chat_template_kwargs"]["template"])
        assert template["year"] == [{"value": "integer", "quote": "verbatim-string", "origin": "verbatim-string"}]
        return {"year": [candidate(1841, "Earlier year 1841"),
                         candidate(1842.0, "Final year 1842", "p1_s0/r0_c0"),
                         candidate(1842, "Earlier year 1841", "p1_s0/r0_c0"),
                         candidate(1842, "final year 1842"), candidate(1841, "1841", "p1_s9"),
                         candidate(True, "Final year 1842")]}

    def resolve(system, user, shape):
        assert [(c["value"], c["quote"], c["origin"]) for c in json.loads(user)] == [
            (1841, "Earlier year 1841", "p1_s0"), (1842, "Final year 1842", "p1_s0/r0_c0")]
        return {"year": "C2"}

    result = run(source, plan, read, resolve)
    assert result["records"] == [{"year": 1842}]
    assert [r["reason"] for r in result["rejected"]] == ["invalid_quote", "invalid_quote", "invalid_origin", "invalid_value"]
    [link] = result["evidence"]
    assert link["path"] == ["records", 0, "year"] and link["cell"] == "r0_c0" and link["precision"] == "cell"
    assert link["location"]["raw"] == "1842" and link["bbox_pt"] == [1., 2., 3., 4.]
    assert result["quoted_support"] == [{"path": link["path"], "segment": "p1_s0", "cell": "r0_c0",
                                         "quote": cell.text, "start": 18, "end": 33, "attribution": "model_attested"}]


def test_live_pilot_reply_shapes_bracketed_tag_and_bare_member_alternative():
    """AMENDMENT-03: the shapes NuExtract actually returned in the v1 pilot."""
    plan = request({"name": "ref", "type": "string"}, {"name": "themes", "type": "array", "itemType": "string"})

    def read(system, user, shape):
        assert "bracketed tag" in system and "printed origin label" not in system
        return {"ref": [candidate("SUR-1", "SUR-1", "[p1_s0]"), candidate("SUR-1", "SUR-1", "Document reference")],
                "themes": [candidate("trade", "trade", "[p1_s1]"), candidate("craft", "craft", "[p1_s1]")]}

    def resolve(system, user, shape):
        assert [(c["value"], c["origin"]) for c in json.loads(user)] == [
            ("SUR-1", "p1_s0"), ("trade", "p1_s1"), ("craft", "p1_s1")]
        # AMENDMENT-04: the v2 pilot's resolver wrote values; each scalar may now name only its field's offered IDs.
        assert shape["properties"]["ref"]["enum"] == ["C1", None]
        assert shape["properties"]["themes"]["items"]["enum"] == ["C2", "C3", None]
        return {"ref": "C1", "themes": ["C2", "C3"]}

    result = run(passages(["Document reference: SUR-1", "Theme: trade; craft"]), plan, read, resolve)
    assert result["records"] == [{"ref": "SUR-1", "themes": ["trade", "craft"]}]
    assert [(r["reason"], r["reading"]["origin"]) for r in result["rejected"]] == [
        ("invalid_origin", "Document reference")]


def test_bounded_read_rejects_neighbor_and_unresolved_keeps_every_valid_alternative():
    class Split(FixedCounter):
        def request_tokens(self, system, user, schema=None):
            return self.context_tokens if "[p1_s0]" in user and "[p1_s1]" in user else 10

    def read(system, user, shape):
        if "[p1_s0]" in user:
            return {"name": [candidate("One", "One"), candidate("Two", "Two", "p1_s1")]}
        return {"name": [candidate("Two", "Two", "p1_s1")]}

    result = run(passages(["One", "Two"]), request({"name": "name", "type": "string"}), read,
                 lambda *_: {"name": None}, Split())
    assert result["records"] == [{"name": None}] and result["evidence"] == []
    assert [call["stage"] for call in result["calls"]] == ["record", "record", "arbitration"]
    assert [r["reason"] for r in result["rejected"]] == ["invalid_origin"]
    [unresolved] = result["disagreements"]
    assert [(c["value"], c["origin"]) for c in unresolved["alternatives"]] == [("One", "p1_s0"), ("Two", "p1_s1")]


def test_arbitration_cannot_invent_values_splice_objects_or_reuse_a_reading():
    plan = request({"name": "items", "type": "array", "children": [
        {"id": "city", "name": "city", "type": "string"}, {"id": "year", "name": "year", "type": "integer"}]},
        {"name": "tags", "type": "array", "itemType": "string"})
    observed = {"items": [{"city": [candidate("Roma", "Roma")], "year": [candidate(1, "1")]},
                          {"city": [candidate("Pisa", "Pisa")], "year": [candidate(2, "2")]}],
                "tags": [[candidate("blue", "blue")], [candidate("blue", "blue")]]}
    chosen = {"items": [{"city": "C3", "year": "C2"}, {"city": "C1", "year": "C99"}],
              "tags": ["C1", "C5", "C5", "C6"]}
    result = run(passages(["Roma 1 Pisa 2 blue blue"]), plan, lambda *_: observed, lambda *_: chosen)
    assert result["records"] == [{"items": [{"city": "Pisa", "year": None}, {"city": "Roma", "year": None}],
                                  "tags": ["blue", "blue"]}]
    assert [link["path"] for link in result["evidence"]] == [
        ["records", 0, "items", 0, "city"], ["records", 0, "items", 1, "city"],
        ["records", 0, "tags", 0], ["records", 0, "tags", 1]]
    assert len(result["issues"]) == 4
    assert "location" not in result["evidence"][-1] and "start" not in result["quoted_support"][-1]


def test_truncation_retains_failed_call_and_loses_no_unresolved_readings():
    result = run(passages(["Sites A and B."]), request({"name": "site", "type": "string"}),
                 lambda *_: {"site": [candidate("A", "A"), candidate("B", "B")]},
                 lambda *_: Reply('{"site":"C1"', 10, 5, "length", 0.))
    assert result["records"] == [{"site": None}] and len(result["disagreements"][0]["alternatives"]) == 2
    assert result["calls"][-1]["ok"] is False and result["issues"][-1]["code"] == "call_failed"


def test_total_read_failure_preserves_attempt_and_no_document_root():
    result = run(passages(["Site A"]), request({"name": "site", "type": "string"}),
                 lambda *_: Reply("{}", 10, 5, "length", 0.), lambda *_: {"site": None})
    assert result["terminal_failure"] and result["records"] == [] and result["evidence"] == []
    [failed] = result["calls"]
    assert failed["stage"] == "record" and not failed["ok"] and result["issues"][0]["code"] == "call_failed"
