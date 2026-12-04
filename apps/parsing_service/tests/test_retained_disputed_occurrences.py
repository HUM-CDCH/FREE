"""A reread can confirm a disputed Article list place or supply a genuinely different printing."""
import pytest

from kei_exp.kie.extract import retained
from kei_exp.kie.extract.schema import Schema, conform
from tests.test_durable_extraction import MemoryLease


NODE = {"id": "tags", "name": "tags", "type": "array", "itemType": "string"}


def dispute(index, *values):
    return {"path": ["tags", str(index)], "names": ["tags", index],
            "alternatives": [{"value": value, "segments": ["p1_s0"]} for value in values]}


def link(index, start, end, value=None, *, segment="p1_s0"):
    spans = [{"segment": segment, "start": start, "end": end}]
    return {"path": ["records", 0, "tags", index], "segment": segment, "cell": None,
            "location": {"raw": "test", "spans": spans}, **({"alternativeValue": value} if value is not None else {})}


def publish_reread(old, held, old_links, new, disputes, links):
    lease = MemoryLease({"recordDescription": "Article list", "schemaNodes": [NODE]})
    original = retained.publish_values(lease, {"tags": old}, "document", links=old_links, disagreements=held)
    lease.historical = {"snapshot": {**original, "id": "old-snapshot"}}
    actual = retained.publish_values(lease, {"tags": new}, "document", complete=True, links=links, disagreements=disputes)
    value, = actual["values"]
    return value, actual["coverage"]["historicalProposals"]


def test_concrete_rereading_of_an_alternative_retains_the_slot_and_its_attributed_evidence():
    value, proposals = publish_reread(
        [None, "Jar-1"], [dispute(0, "clay", "rim")],
        [link(0, 0, 4, "clay"), link(0, 10, 13, "rim")],
        ["clay", "Jar-1"], [], [link(0, 0, 4), link(1, 16, 21)],
    )
    assert value["modelValue"] == [None, "Jar-1"]
    assert value["disagreement"] == [{"path": ["0"], "alternatives": dispute(0, "clay", "rim")["alternatives"]}]
    assert not proposals
    assert [(e["producer"]["path"][-1], e["producer"].get("alternativeValue")) for e in value["evidence"]] == [
        (0, "clay"), (0, "rim"), (1, None)]


@pytest.mark.parametrize("concrete", [False, True])
def test_one_reread_of_two_null_slots_keeps_the_correct_alternatives_and_remapped_links(concrete):
    old_links = [link(0, 0, 4, "clay"), link(0, 10, 13, "rim"),
                 link(1, 20, 24, "clay"), link(1, 30, 34, "base")]
    other = [] if concrete else [dispute(0, "base", "clay")]
    fresh_links = [link(0, 20, 25)] if concrete else [link(0, 20, 25, "clay"), link(0, 30, 35, "base")]
    value, proposals = publish_reread([None, None], [dispute(0, "clay", "rim"), dispute(1, "clay", "base")],
                                      old_links, ["clay" if concrete else None], other, fresh_links)
    assert value["modelValue"] == [None, None]
    assert [entry["path"] for entry in value["disagreement"]] == [["0"], ["1"]]
    assert not proposals
    added = [e["producer"] for e in value["evidence"][len(old_links):]]
    assert [(p["path"][-1], p["alternativeValue"]) for p in added] == (
        [(1, "clay")] if concrete else [(1, "clay"), (1, "base")])


@pytest.mark.parametrize("segment,start", [("p1_s0", 40), ("p2_s0", 0)])
def test_disjoint_printing_of_an_equal_alternative_adds_a_real_occurrence(segment, start):
    value, proposals = publish_reread(
        [None, "Jar-1"], [dispute(0, "clay", "rim")],
        [link(0, 0, 4, "clay"), link(0, 10, 13, "rim")],
        ["clay", "Jar-1"], [], [link(0, start, start + 4, segment=segment)],
    )
    assert value["modelValue"] == [None, "Jar-1", "clay"]
    assert not proposals
    added = value["evidence"][-1]["producer"]
    assert added["path"][-1] == 2 and "alternativeValue" not in added


def test_new_dispute_matches_by_alternatives_without_span_metadata_and_leaves_existing_order():
    old = [dispute(0, "mouth", "neck"), dispute(1, "base", "foot")]
    new = [dispute(0, "foot", "base")]
    relative = lambda entry: {"path": entry["path"][1:], "alternatives": entry["alternatives"]}
    fresh, matched = [], []
    value, saved, conflicts = retained.adopted(NODE, [None, None], [relative(x) for x in old],
                                               [None], [relative(x) for x in new], reread=True,
                                               fresh_subtrees=fresh, matched_subtrees=matched)
    assert value == [None, None] and saved == [relative(x) for x in old] and not conflicts
    assert fresh == [] and matched == [((0,), (1,))]


def test_empty_members_before_nested_disputes_keep_coordinates_through_conform():
    tree = Schema.model_validate({"recordDescription": "List", "schemaNodes": [
        NODE, {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "label", "name": "label", "type": "string"}]}]})
    raw = {"tags": [" ", None, "Jar"], "rows": [None, {"label": None}]}
    assert conform(raw, tree.nodes, disputed={("tags", 1), ("rows", 1, "label")}) == {
        "tags": [None, None, "Jar"], "rows": [{"label": None}, {"label": None}]}
    assert conform(raw, tree.nodes) == {"tags": ["Jar"], "rows": [{"label": None}]}
