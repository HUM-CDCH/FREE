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


@pytest.mark.parametrize("date,material,tags", [("third", None, ["a", "b"]), ("first", "bronze", ["a", "b"]),
                                                ("first", None, ["b", "a", "c"])])
def test_one_confirmed_object_printing_is_merged_leaf_by_leaf_across_a_reread(date, material, tags):
    obj = {"id": "finds", "name": "finds", "type": "array", "children": [
        {"id": n, "name": n, **({"type": "array", "itemType": "string"} if n == "tags" else {"type": "string"})}
        for n in ("identifier", "date", "material", "tags")]}
    old = [{"identifier": "F1", "date": None, "material": None, "tags": ["a", "b"]}]
    new = [{"identifier": "F1", "date": date, "material": material, "tags": tags}]
    choices = [{"path": ["0", "date"], "alternatives": [{"value": v, "segments": ["p1_s0"]} for v in ("first", "other")]}]
    origin = {**link(0, 0, 2), "path": ["records", 0, "finds", 0, "identifier"]}
    result, saved, conflicts = retained.adopted(obj, old, choices, new, [], reread=True, occurrence_links=([origin], [origin]))
    assert result == [{"identifier": "F1", "date": None, "material": material,
                       "tags": ["a", "b", "c"] if len(tags) == 3 else ["a", "b"]}]
    assert saved == choices
    assert conflicts == ([{"path": ["0", "date"], "historical": None, "proposed": "third"}] if date == "third" else [])


def test_disjoint_reread_cannot_borrow_untagged_historical_evidence_from_a_disputed_place():
    value, _ = publish_reread([None], [dispute(0, "clay", "rim")],
                              [link(0, 0, 4), link(0, 10, 13)], ["clay"], [], [link(0, 30, 34)])
    assert value["modelValue"] == [None, "clay"]
    assert value["evidence"][-1]["producer"]["path"][-1] == 1
    assert "alternativeValue" not in value["evidence"][-1]["producer"]


@pytest.mark.parametrize("disputed", [False, True])
def test_legacy_evidence_deduplication_preserves_digests_and_keeps_intervals_at_disputed_places(disputed):
    first = link(0, 0, 4)
    other = link(0, 30, 34)
    old = {"node": NODE, "grounding": "provisional", "evidence": [
        {"anchorId": "a_p1_s0", "occurrenceIds": [], "producer": entry} for entry in (first, other)]}
    if disputed:
        old["disagreement"] = [{"path": ["0"], "alternatives": dispute(0, "clay", "rim")["alternatives"]}]
    result = retained._adopted_evidence(old, NODE, 0, [first], [], [((0,), (0,))])
    assert [entry["producer"] for entry in result] == ([first, other] if disputed else [first])


def test_trailing_unused_members_after_a_dispute_are_removed_from_both_array_shapes():
    tree = Schema.model_validate({"recordDescription": "List", "schemaNodes": [
        NODE, {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "label", "name": "label", "type": "string"}]}]})
    fields = {"tags": [None, "Roman", " ", None], "rows": [{"label": None}, " ", None]}
    assert conform(fields, tree.nodes, disputed={("tags", 0), ("rows", 0, "label")}) == {
        "tags": [None, "Roman"], "rows": [{"label": None}]}


def test_reordered_parent_and_nested_disputed_list_merge_at_the_saved_coordinates():
    node = {"id": "rows", "name": "rows", "type": "array", "children": [
        {"id": "id", "name": "id", "type": "string"}, NODE]}
    earlier = [{"id": "A", "tags": []}, {"id": "B", "tags": [None, "jar"]}]
    new = [{"id": "B", "tags": ["jar", "clay", "new"]}]
    held = [{"path": ["1", "tags", "0"], "alternatives": dispute(0, "clay", "rim")["alternatives"]}]
    def at(path, start, end, alt=None):
        return {**link(0, start, end, alt), "path": ["records", 0, "rows", *path]}
    old_links = [at([1, "id"], 0, 1), at([1, "tags", 0], 10, 14, "clay"), at([1, "tags", 0], 20, 23, "rim")]
    new_links = [at([0, "id"], 0, 1), at([0, "tags", 1], 10, 14)]
    matched, fresh = [], []
    actual, saved, proposals = retained.adopted(node, earlier, held, new, [], reread=True,
                                               occurrence_links=(old_links, new_links),
                                               matched_subtrees=matched, fresh_subtrees=fresh)
    assert actual == [earlier[0], {"id": "B", "tags": [None, "jar", "new"]}]
    assert saved == held and not proposals
    assert ((0, "tags", 1), (1, "tags", 0)) in matched
    assert fresh == [((0, "tags", 2), (1, "tags", 2))]


def test_reference_publication_records_one_changed_leaf_on_a_confirmed_provisional_pi_row():
    from kei_exp.kie.extract.pi_tools import ArticlePiTools
    from tests.test_extract_stages import evidence, passages
    from tests.test_pi_tools import schema

    node = {"id": "rows", "name": "rows", "type": "array", "children": [
        {"id": name, "name": name, "type": "string"} for name in ("identifier", "date", "material")]}
    lease = MemoryLease({"recordDescription":"Article", "recordScope":"document", "schemaNodes":[node]})
    p, = passages(["F1 first other clay bronze"])
    pi = ArticlePiTools(evidence([p]), schema(node))
    pi.execute("read", {"segment":p.id})
    for field, printed in [("identifier","F1"), ("date","first"), ("date","other"), ("material","clay")]:
        pi.execute("propose", {"items": [{"path": ["rows", 0, field], "value": printed, "anchor": {"first": p.id, "text": printed}}]})
    pi.execute("finish", {"outcome":"partial"})
    retained.publish_final(lease, pi.artifact())
    prior = list(lease.publications.values())[-1]
    old = prior["values"][0]
    assert old["grounding"] == "provisional" and old["disagreement"][0]["path"] == ["0","date"]
    lease.historical = {"snapshot": {**prior, "id": "old-snapshot"}, "manifest":{"coverage":{"reprocessValueIds":[]}}}
    # The next selection is ordinary Article, which emits scalar values and verified links.
    from uuid import uuid4
    lease.state["selection"]["id"] = str(uuid4())
    lease.state["generation"] = 2
    identifier = next(e["producer"] for e in old["evidence"] if e["producer"]["path"][-1] == "identifier")
    fields = {"rows":[{"identifier":"F1", "date":"first", "material":"bronze"}]}
    fresh = retained.publish_values(lease, fields, "document", links=[identifier], complete=True)
    value, = fresh["values"]
    assert value["modelValue"] == [{"identifier":"F1", "date":None, "material":"clay"}]
    assert value["disagreement"] == old["disagreement"]
    assert fresh["coverage"]["historicalProposals"][old["id"]]["conflicts"] == [
        {"path":["0","material"], "historical":"clay", "proposed":"bronze"}]


def test_undisputed_pi_intervals_share_the_existing_article_provisional_representation():
    from copy import deepcopy
    from tests.test_pi_occurrences import array, item, propose, select, session
    from tests.test_extract_stages import passages

    p, = passages(["clay clay"])
    domain = session([p], array("tags"))
    for offset in (0, 5):
        propose(domain, item("tags", 0, select(domain, p, text="clay", start=offset)))
    tree = {"recordDescription": "Article list", "recordScope": "document", "schemaNodes": [NODE]}
    pi, reference = MemoryLease(tree), MemoryLease(tree)
    reference.state = deepcopy(pi.state)
    retained.publish_final(pi, domain.artifact(final=False), final=False)
    first, = pi.publications.values()
    assert "finalizedAttempt" not in first["coverage"]
    old_links = [entry["producer"] for entry in first["values"][0]["evidence"]]
    assert [link["location"]["spans"][0]["start"] for link in old_links] == [0, 5]
    ref_snap = retained.publish_values(reference, {"tags": ["clay"]}, "document", links=old_links)
    assert first["values"] == ref_snap["values"]
    pi.historical = {"snapshot": {**first, "id": "pinned-cut"}}
    pi.state["selection"]["id"] = "reference-reread"
    new = retained.publish_values(pi, {"tags": ["clay"]}, "document", complete=True, links=old_links)
    assert [entry["producer"] for entry in new["values"][0]["evidence"]] == old_links[:1]
    assert len(first["values"][0]["evidence"]) == 2


def test_match_item_preserves_carried_value_disagreement_across_reread():
    earlier = [{"name": None, "code": "A-1"}, {"name": None, "code": "B-2"}]
    old_choices = {("items", 0, "name"): {"clay", "rim"}, ("items", 1, "name"): {"base", "foot"}}
    new_choices = {("items", 0, "name"): {"foot", "base"}}
    empty_info = retained._spans_map(())
    assert retained._match_item(
        earlier, {"name": None, "code": "B-2"}, ("items", 0), ("items",),
        dict.fromkeys(range(len(earlier))), old_choices, new_choices, empty_info, empty_info,
    ) == 1
    # Even without sibling witness fields, overlapping disagreement alternatives match the carried slot.
    assert retained._match_item(
        [None, None], None, ("tags", 0), ("tags",),
        {0: 0, 1: 1}, {("tags", 0): {"clay", "rim"}, ("tags", 1): {"base", "foot"}},
        {("tags", 0): {"foot", "base"}}, empty_info, empty_info,
    ) == 1


def test_reread_of_empty_dated_row_preserves_newly_discovered_date_disagreement():
    from kei_exp.kie.extract.pi_tools import ArticlePiTools
    from tests.test_extract_stages import evidence, passages
    from tests.test_pi_tools import schema

    node = {"id": "rows", "name": "rows", "type": "array", "children": [
        {"id": "identifier", "name": "identifier", "type": "string"},
        {"id": "date", "name": "date", "type": "date"},
    ]}
    lease = MemoryLease({"recordDescription": "Article", "recordScope": "document", "schemaNodes": [node]})
    p, = passages(["F1 03/08/2024"])
    anchor = {"first": p.id, "text": "F1"}
    prior = retained.publish_values(
        lease, {"rows": [{"identifier": "F1", "date": None}]}, "document",
        links=[{"path": ["records", "0", "rows", "0", "identifier"], "segment": p.id,
                "location": {"spans": [{"segment": p.id, "start": 0, "end": 2}]}}],
        complete=False,
    )
    lease.historical = {"snapshot": {**prior, "id": "old-snapshot"}, "manifest": {"coverage": {"reprocessValueIds": []}}}
    from uuid import uuid4
    lease.state["selection"]["id"] = str(uuid4())
    lease.state["generation"] = 2
    pi = ArticlePiTools(evidence([p]), schema(node))
    pi.execute("read", {"segment": p.id})
    pi.execute("propose", {"items": [
        {"path": ["rows", 0, "identifier"], "value": "F1", "anchor": anchor},
        {"path": ["rows", 0, "date"], "value": "2024-03-08", "anchor": {"first": p.id, "text": "03/08/2024"}},
        {"path": ["rows", 0, "date"], "value": "2024-08-03", "anchor": {"first": p.id, "text": "03/08/2024"}},
    ]})
    pi.execute("finish", {"completeLists": [["rows"]]})
    retained.publish_final(lease, pi.artifact(), final=True)
    fresh = list(lease.publications.values())[-1]
    value, = fresh["values"]
    assert value["modelValue"] == [{"identifier": "F1", "date": None}]
    assert len(value["disagreement"]) == 1
    assert value["disagreement"][0]["path"] == ["0", "date"]
    assert [a["value"] for a in value["disagreement"][0]["alternatives"]] == ["2024-03-08", "2024-08-03"]
