"""Cold Article selections are attributed to their own source occurrences, including internal row boundaries."""
from dataclasses import replace

from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import read_source_batch
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages

SCHEMA = Schema.model_validate({"recordDescription": "A museum ledger", "schemaNodes": [
    {"id": "t", "name": "title", "type": "string"},
    {"id": "e", "name": "entries", "type": "array", "children": [
        {"id": "v", "name": "description", "type": "string"},
        {"id": "n", "name": "number", "type": "integer"}]}]})


def test_batch_reads_real_source_and_preserves_two_locations_within_one_printed_block():
    raw = passages(["Museum ledger", "Inventory", "Copper jug. Tin cup.", "Inscribed clay", "tablet. Glass bead.",
                    *[f"Stamped object {i}." for i in range(10)]])
    doc = evidence([replace(p, label=("Text" if i == 4 else "List-item") if i >= 2 else "SectionHeader")
                    for i, p in enumerate(raw)])
    doc = replace(doc, withheld=(replace(raw[-1], index=99, id="p1_s99", text="", label="Picture"),))
    def reply(system, user, schema):
        if "Fragment " in user:
            assert "Fragment 5_0: tablet." in user
            return {"3_0": "new", "3_12": "new", "5_0": "continuation", "5_8": "new"}
        if "THIS BATCH:" in user:
            assert "Copper jug. Tin cup." in user and "Inscribed clay" in user
            return {"array": "entries", "number": "absent", "joins": [], "cuts": [
                {"row": 3, "before": "Tin cup."}, {"row": 5, "before": "Glass bead."}]}
        assert "Museum ledger" in user
        return {"title": "@1", "entries": "@rows"}
    counter = WordCounter()
    root, links, sources, calls, issues = read_source_batch(doc, SCHEMA, CountingChat(reply),
                                                           {"fields": counter, "reasoning": counter})
    assert not issues and len(calls) == 3
    assert [row["description"] for row in root["entries"][:4]] == [
        "Copper jug.", "Tin cup.", "Inscribed clay tablet.", "Glass bead."]
    assert all(row["number"] is None for row in root["entries"])
    locations = {link.path: link.location["spans"] for link in links}
    assert locations["records", 0, "entries", 1, "description"] == [{"segment": raw[2].id, "start": 12, "end": 20}]
    assert sources["records", 0, "entries", 2] == {raw[3].id, raw[4].id}


def test_unoffered_address_refuses_the_whole_projection():
    doc = evidence(passages(["Printed ledger"]))
    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(doc, SCHEMA,
        CountingChat(lambda *_: {"title": "@17", "entries": None}), {"fields": counter, "reasoning": counter})
    assert root is None and not links and issues[0].code == "source_batch_fallback"
