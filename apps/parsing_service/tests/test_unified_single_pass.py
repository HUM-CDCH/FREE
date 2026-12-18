"""The entry call reads values for a Catalog record. Code links a located value as Evidence (`lexical`).

A typed reading with an unmatched value or quote stays a proposal: ungrounded, or linked to its located quote alone
where that quote does not print its value. The durable tests drive the real planner and `retained.publish_final` with
the in-memory lease.
"""
import json
import re

import pytest

from kei_exp.kie.extract import run, unified
from kei_exp.kie.extract.llm import OpenAIChat
from tests import test_unified_catalog as catalog
from tests.test_durable_extraction import MemoryLease, final_snapshot, finish, linked_while_running
from tests.helpers.extraction import CountingChat
from tests.test_unified_catalog import NOTES, START, Model, candidate, evidence, extract, fields, noted


def entry_system(chat) -> str:
    return next(call["system"] for call in chat.calls if call["system"].startswith("You extract structured data"))


def test_a_single_pass_links_values_located_in_their_record_without_asking_a_verifier():
    source = evidence("1. Hill. Material: gold. Gilded. Find: bead (2) Find: cup (1)", "2. Valley. Material: flint.")
    single, chat = extract(source)
    assert [record["material"] for record in single["records"]] == ["gold", "flint"]
    assert single["records"][0]["finds"] == [{"name": "bead", "count": 2}, {"name": "cup", "count": 1}]
    assert {link["linked_by"] for link in single["evidence"]} == {"lexical"}
    assert {call["stage"] for call in single["calls"]} == {"discovery", "entry", "document"}
    assert single["processing"]["verification"] == {"undecided": 0}
    assert entry_system(chat).endswith(unified.SINGLE_PASS + unified.COMPLETE_TEXT_V9)
    entry = next(call for call in chat.calls if call["system"] == entry_system(chat))
    sent = OpenAIChat().request_body(**entry)
    instructions, rendered = sent["messages"][0]["content"].split("\nReply JSON schema:\n")
    assert "Requested value structure" not in instructions
    assert json.loads(rendered) == sent["response_format"]["json_schema"]["schema"]
    assert single["execution"]["prompt_version"] == unified.PROMPT_VERSION


def test_catalog_entry_context_excludes_suggested_notes():
    schema = {**catalog.SCHEMA, "schemaNodes": [
        {**node, "description": "Generated material note.", "descriptionSource": "suggested"}
        if node["name"] == "material" else
        {**node, "description": "Researcher site note."} if node["name"] == "site" else node
        for node in catalog.SCHEMA["schemaNodes"]
    ]}
    _, chat = extract(evidence("1. Hill. Material: gold."), schema=schema)
    assert "Generated material note." not in repr(chat.calls)
    assert "- site: Researcher site note." in entry_system(chat)


def test_a_value_whose_quote_is_missing_or_found_nowhere_stays_in_the_record_without_evidence():
    """A scalar, or a leaf of an item code located by another value; an item with no located value stays a proposal."""
    source = evidence("1. Hill. Material: gold. Find: bead (2) Find: cup (1) Find: lid (3)")

    def entry(record, user, schema):
        answer = fields(record, user, schema)
        answer["site"] = candidate("Hill", "")                      # no quote
        answer["material"] = candidate("gold", "Material: golden")  # a quote found nowhere
        bead, cup, lid = answer["finds"]
        cup["count"] = candidate(1, "(one)")                        # one leaf of an item
        lid.update({"name": candidate("lid", "a lid"), "count": candidate(3, "three"), unified.ITEM: None})
        return answer
    result, _ = extract(source, Model(source, entry=entry))
    record = result["records"][0]
    assert (record["site"], record["material"]) == ("Hill", "gold")
    assert record["finds"] == [{"name": "bead", "count": 2}, {"name": "cup", "count": 1}]
    linked = sorted(tuple(link["path"][2:]) for link in result["evidence"])
    assert linked == [("finds", 0, "count"), ("finds", 0, "name"), ("finds", 1, "name"), ("label",)]
    assert sorted(((tuple(each["path"][2:]), each["reason"]) for each in result["proposed"]), key=str) == sorted([
        (("finds", 1, "count"), "quote_not_in_source"), (("finds", None, "count"), "quote_not_in_source"),
        (("finds", None, "name"), "quote_not_in_source"), (("material",), "quote_not_in_source"),
        (("site",), "no_quote")], key=str)
    assert not result["rejected"] and result["completeness"]["evidence"] is False


@pytest.mark.parametrize(("text", "answer"), [
    ("1. Adorf. Fund in Bdorf.", noted(None, site=candidate("Cdorf", "Fund in Cdorf"))),
    ("1. Adorf. 26 Stück.", noted(None, count=candidate(27, "27 Stück"))),
])
def test_a_misquoted_value_is_kept_for_review_never_repaired_or_linked(text, answer):
    """Code cannot tell a misread value from a misquoted one: it stays the record's, an ungrounded proposal."""
    source = evidence(text)
    result, _ = extract(source, Model(source, entry=answer), schema=NOTES)
    (proposal,) = result["proposed"]
    assert result["records"][0][proposal["path"][2]] == proposal["value"] and proposal["reason"] == "quote_not_in_source"
    assert not result["evidence"] and not [i for i in result["issues"] if i["code"] == "quote_repaired"]


def test_items_read_by_two_windows_are_published_once_and_in_order_even_with_unlocated_values():
    source = evidence("1. Adorf.\n" + "\n".join(f"Find: F{n} ({n}). " + "filler " * 60 for n in range(1, 7)))

    def entry(record, user, schema):
        answer = fields(record, user, schema)
        for item in answer["finds"] or []:
            item["count"]["quote"] = "nowhere"           # every count uncited, each item still located by its name
            if item["name"]["value"] == "F3":
                item["name"]["quote"] = "nowhere"        # F3: nothing of it located
        return answer
    result, _ = extract(source, Model(source, entry=entry), input_tokens=520, output_tokens=64, overlap=1)
    assert result["processing"]["entries"]["windows"] >= 2
    assert result["records"][0]["finds"] == [{"name": f"F{n}", "count": n} for n in (1, 2, 4, 5, 6)]
    assert {each["value"] for each in result["proposed"] if each["path"][3] is None} == {"F3", 3}


def test_a_whole_passage_quoted_by_part_of_it_is_located_whole():
    """A single pass reads a value once: a complete passage printed in the entry, quoted by its start, is its own."""
    source = evidence(f"1. Adorf. {catalog.PARAGRAPH}")
    result, _ = extract(source, Model(source, entry=noted(candidate(catalog.PARAGRAPH, catalog.PARAGRAPH[:60]))),
                        schema=NOTES)
    assert result["records"][0]["notes"] == catalog.PARAGRAPH
    (link,) = result["evidence"]
    assert (link["raw"], link["support"], link["linked_by"]) == (catalog.PARAGRAPH, "literal", "lexical")


def test_a_repaired_quote_does_not_rewrite_the_model_value():
    near = catalog.PARAGRAPH.replace("pale ", "")
    source = evidence(f"1. Adorf. {catalog.PARAGRAPH}")
    result, _ = extract(source, Model(source, entry=noted(candidate(near, near))), schema=NOTES)
    assert result["records"][0]["notes"] == near
    (link,) = result["evidence"]  # the repaired quote, as the source prints it: the model's value is not in it
    assert (link["raw"], link["support"], link["verbatim"]) == (catalog.PARAGRAPH, "supporting", False)
    (proposal,) = result["proposed"]
    assert (proposal["value"], proposal["quote"], proposal["reason"]) == (
        near, catalog.PARAGRAPH, "value_not_in_quote")
    assert [issue["code"] for issue in result["issues"]] == ["quote_repaired"]


def test_a_value_from_another_record_links_only_its_own_quote():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")
    result, _ = extract(source, Model(source, entry=lambda record, user, schema: {
        **fields(record, user, schema), "material": candidate("Stein", "Material: Holz") if "Adorf" in record
        else fields(record, user, schema)["material"]}))
    assert [record["material"] for record in result["records"]] == ["Stein", "Stein"]
    assert [(row["path"], row["reason"]) for row in result["proposed"]] == [
        (["records", 0, "material"], "value_not_in_quote")]
    assert [(link["path"][1], link["raw"], link["verbatim"]) for link in result["evidence"]
            if link["path"][2] == "material"] == [(0, "Material: Holz", False), (1, "Stein", True)]


@pytest.mark.parametrize("count", [2, 3])
def test_a_field_whose_policy_asks_no_quote_keeps_its_list_values(count):
    """Printed in its quote (2) or not (3), such a value is a proposal by its policy and takes no Evidence."""
    schema = {"recordDescription": "One entry.", "schemaNodes": [
        {"id": "f", "name": "finds", "type": "array", "children": [
            {"id": "fn", "name": "name", "type": "string"},
            {"id": "fc", "name": "count", "type": "integer", "evidencePolicy": "unverified"}]}]}
    source = evidence("1. Hill. Find: bead (2) Find: cup (1)")

    def entry(record, user, reply):
        answer = fields(record, user, reply)
        answer["finds"][0]["count"] = candidate(count, "(2)")
        return answer
    result, _ = extract(source, Model(source, entry=entry), schema=schema)
    assert result["records"][0]["finds"] == [{"name": "bead", "count": count}, {"name": "cup", "count": 1}]
    assert {tuple(link["path"][2:]) for link in result["evidence"]} == {("finds", 0, "name"), ("finds", 1, "name")}
    assert sorted((tuple(each["path"][2:]), each["reason"]) for each in result["proposed"]) == [
        (("finds", 0, "count"), "evidence_policy_unverified"), (("finds", 1, "count"), "evidence_policy_unverified")]


def test_disagreeing_located_readings_still_go_to_one_arbitration_that_names_them_located():
    lines = "1. Adorf. Material: Holz. " + " ".join(["Text"] * 700) + " Material: Stein."
    source = evidence(lines)

    def entry(record, user, schema):
        answer = fields(record, user, schema)
        if material := re.findall(r"Material: (\w+)", record):
            answer["material"] = candidate(material[-1], f"Material: {material[-1]}")
        return answer
    settings = {"input_tokens": 520, "output_tokens": 64}
    chosen, chat = extract(source, Model(source, entry=entry, choice="C2"), **settings)
    assert chosen["records"][0]["material"] == "Stein" and chosen["competitors"][0]["outcome"] == "arbitrated"
    (asked,) = [call["system"] for call in chat.calls if call["system"].startswith("Several ")]
    assert asked.startswith("Several candidate values, each located in the record's text") and "verified" not in asked
    undecided, _ = extract(source, Model(source, entry=entry, choice="NONE"), **settings)
    assert undecided["records"][0]["material"] is None and undecided["competitors"][0]["outcome"] == "unresolved"
    assert {each["reason"] for each in undecided["proposed"]} == {"competing_value"}
    assert [issue["detail"] for issue in undecided["issues"] if issue["code"] == "competitors_unresolved"] == \
        ["2 located values disagree"]


# Table rows, repeated values and list items are grounded by code: these scenarios of the unified Catalog's tests
# (written for a verifier that supported every located candidate) hold with no verification call.
SAME_AS_A_SUPPORTING_VERIFIER = [
    (catalog.test_a_dense_table_gives_one_entry_per_row_and_each_value_its_own_cell, {}),
    *[(catalog.test_list_items_locate_repeated_partial_quotes_in_their_own_table_rows, {"item_text": text})
      for text in (lambda number: number, lambda number: None, lambda number: "Bone fragments, probably tibia")],
    (catalog.test_an_item_whose_values_name_different_rows_is_no_row, {}),
    (catalog.test_a_value_also_printed_in_a_merged_cell_names_no_row, {}),
    *[(catalog.test_a_table_item_value_can_continue_verbatim_into_the_next_page, {"settings": settings})
      for settings in ({}, {"entry_version": 10})],
    (catalog.test_a_value_in_the_quoted_table_row_is_literal_in_its_own_cell, {}),
    (catalog.test_a_merged_cell_never_widens_the_quoted_row_to_the_rows_it_spans, {}),
    (catalog.test_the_row_rule_applies_only_to_a_quote_found_in_one_place, {}),
    (catalog.test_a_list_item_value_printed_in_several_items_is_its_own_items, {}),
    (catalog.test_an_item_whose_value_is_also_printed_at_a_window_cut_is_kept_whole, {}),
    (catalog.test_an_item_seen_whole_by_two_windows_under_overlap_is_one_item, {}),
    (catalog.test_without_overlap_an_item_at_a_cut_stays_a_partial_proposal, {}),
]


@pytest.mark.parametrize(("case", "arguments"), SAME_AS_A_SUPPORTING_VERIFIER,
                         ids=[f"{case.__name__}-{n}" for n, (case, _) in enumerate(SAME_AS_A_SUPPORTING_VERIFIER)])
def test_a_single_pass_grounds_rows_and_items_as_before(case, arguments, monkeypatch):
    extracted = catalog.extract

    def single(*args, **kwargs):
        result, chat = extracted(*args, **kwargs)
        assert result["execution"]["method"]["defaults"] == 12
        assert not [call for call in result["calls"] if call["stage"] == "verification"]
        return result, chat
    monkeypatch.setattr(catalog, "extract", single)
    case(**arguments)


# --- durable publication -------------------------------------------------------------------------------------------

NESTED = {"recordDescription": "One numbered catalogue entry.", "schemaNodes": [
    {"id": "label", "name": "label", "type": "string"},
    {"id": "finds", "name": "finds", "type": "array", "children": [
        {"id": "name", "name": "name", "type": "string"},
        {"id": "parts", "name": "parts", "type": "array", "children": [{"id": "part", "name": "part", "type": "string"}]}]},
    {"id": "tags", "name": "tags", "type": "array", "itemType": "string"}]}
NESTED_SOURCE = ("1. Hill. Find: bowl with rim, foot; Find: cup with handle; Tags: red, fine.",
                 "2. Valley. Find: pin with head; Tags: plain.")


def nested(record, user, schema):
    label = START.match(record)[1]
    finds = [{"name": candidate(m[1], m[1]), unified.ITEM: m[0],
              "parts": [{"part": candidate(part, part), unified.ITEM: None} for part in m[2].split(", ")]}
             for m in re.finditer(r"Find: (\w+) with ([\w, ]+);", record)]
    tags = [candidate(tag, tag) for tag in re.search(r"Tags: ([\w, ]+)\.", record)[1].split(", ")]
    return {"label": candidate(label.rstrip("."), label), "finds": finds, "tags": tags}


def published(**settings):
    """The durable run's values as its final publication saved them, by (record, field)."""
    source = evidence(*NESTED_SOURCE)
    request = catalog.request(NESTED, **settings)
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    chat = CountingChat(Model(source, entry=nested, verdict=lambda *_: pytest.fail("nothing verifies")))
    finish(lease, chat, lambda router, counter: run.dispatch(None, source, request, router, counter=counter))
    return {(value["path"][1], value["path"][2]): value for value in final_snapshot(lease)["values"]}, lease


def test_a_single_pass_publishes_nested_and_repeating_lists_whole():
    final, lease = published()
    assert final[(0, "finds")]["modelValue"] == [{"name": "bowl", "parts": [{"part": "rim"}, {"part": "foot"}]},
                                                 {"name": "cup", "parts": [{"part": "handle"}]}]
    assert final[(0, "tags")]["modelValue"] == ["red", "fine"] and final[(1, "tags")]["modelValue"] == ["plain"]
    assert final[(1, "finds")]["modelValue"] == [{"name": "pin", "parts": [{"part": "head"}]}]
    assert (final[(0, "label")]["modelValue"], final[(0, "label")]["grounding"]) == ("1", "grounded")
    producers = [each["producer"] for value in final.values() for each in value["evidence"]]
    assert producers and {producer["linked_by"] for producer in producers} == {"lexical"}
    assert {tuple(producer["path"][2:]) for producer in producers if producer["path"][1] == 0} >= {
        ("finds", 0, "parts", 1, "part"), ("finds", 1, "name"), ("tags", 1)}
    running, settled = linked_while_running(lease)
    assert running and running.items() <= settled.items()


def test_a_single_pass_shows_final_values_while_discovery_still_reads_later_windows():
    """Pipelined: an entry the windows already read is published with its Evidence before every record is planned."""
    source = evidence(*[f"{n}. Site{n}. " + "Description " * 100 + f" Material: M{n}." for n in range(1, 11)])
    request = catalog.request(catalog.SCHEMA, input_tokens=1000, output_tokens=256)
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    events, call = [], lease.call

    def logged(name, *args):
        if name == "publish_plan":
            events.append(("plan", args[1].split(":")[0]))
        if name == "publish_snapshot" and any(value["evidence"] for value in args[2]):
            events.append(("linked", "finalizedAttempt" in args[3]))
        return call(name, *args)
    lease.call = logged
    result = finish(lease, CountingChat(Model(source)), lambda router, counter: run.dispatch(
        None, source, request, router, counter=counter))
    assert [record["material"] for record in result["records"]] == [f"M{n}" for n in range(1, 11)]
    assert ("plan", "unified-prefix") in events
    assert events.index(("linked", False)) < events.index(("plan", "unified-records"))


def test_renumbering_large_nested_lists_preserves_raw_suffixes_without_rescanning_paths():
    class CountedPath(tuple):
        reads = 0

        def __getitem__(self, key):
            CountedPath.reads += 1
            return super().__getitem__(key)

    leaves, expected = [], []
    for row in reversed(range(160)):
        for part, dense_part in ((row + 5, 1), (0, None), (row + 2, 0)):
            for field in ("name", "count"):
                raw = CountedPath(("rows", row, "parts", part, field))
                keep_row = row % 2 == 1
                kind = "accepted" if keep_row and dense_part is not None else "rejected"
                leaves.append(unified._Found(raw, "Echo", None, 0, kind=kind))
                expected.append(("rows", row // 2, "parts", dense_part, field) if keep_row
                                else ("rows", None, "parts", part, field))

    unified._renumbered(leaves)
    assert [leaf.path for leaf in leaves] == expected
    # At fixed depth the number of path reads may grow with the leaves, independent of list length.
    assert CountedPath.reads < 20 * len(leaves)


def test_row_block_targeted_check_routes_only_ungrounded_row():
    from kei_exp.kie.passages import Evidence
    from tests.test_unified_catalog import _row_table_passage

    schema = {
        "recordDescription": "Inventory rows",
        "schemaNodes": [
            {"id": "k", "name": "item_id", "type": "string"},
            {"id": "v", "name": "label", "type": "string"},
        ],
    }
    tbl = _row_table_passage("p1_s0", 1, 0, [
        ["item_id", "label"],
        ["R-1", "Oak"],
        ["R-2", "Pine"],
        ["R-3", "Birch"],
    ])
    src = Evidence(run_id="r-targ", generation="g1", digest="d1", source_name="t.pdf", page_count=1, passages=(tbl,))
    targeted_records: list[str] = []

    def ask(system: str, user: str, out_schema: dict):
        if system.startswith("You extract structured records from consecutive rows"):
            return {"rows": [
                {"__row_idx__": 0, "item_id": "R-1", "label": "Oak"},
                {"__row_idx__": 1, "item_id": "R-2", "label": "Hallucinated"},  # ungrounded!
                {"__row_idx__": 2, "item_id": "R-3", "label": "Birch"},
            ]}
        if system.startswith("You extract structured data from one record"):
            targeted_records.append(user)
            assert "R-2" in user and "R-1" not in user and "R-3" not in user
            return {"item_id": candidate("R-2", "R-2"), "label": candidate("Pine", "Pine")}
        raise AssertionError(f"Unexpected call: {system[:80]}")

    result, chat = extract(src, ask, schema=schema, entry_version=13, row_blocks="auto")
    assert len(targeted_records) == 1  # ONLY the single ambiguous/ungrounded row was re-read!
    assert result["records"] == [
        {"item_id": "R-1", "label": "Oak"},
        {"item_id": "R-2", "label": "Pine"},
        {"item_id": "R-3", "label": "Birch"},
    ]
    assert result["complete"] is True
