"""A list occurrence identifies one printing or a row with verifiable independent evidence."""
import pytest

from kei_exp.kie.extract.pi_tools import ArticlePiTools, tool_failure
from tests.test_article_grounding_negative import grid
from tests.test_extract_stages import evidence, passages
from tests.test_pi_tools import schema


def string(field):
    return {"id": field, "name": field, "type": "string"}


def array(field, *children):
    return {"id": field, "name": field, "type": "array",
            **({"children": list(children)} if children else {"itemType": "string"})}


def session(source, *nodes):
    tools = ArticlePiTools(evidence(source), schema(*nodes))
    while cursor := tools.execute("status", {})["nextUnread"]:
        tools.execute("read", cursor)
    return tools


def select(tools, passage, **fields):
    return tools.execute("select_span", {"first": passage.id, **fields})["anchor"]


def propose(tools, *items):
    return tools.execute("propose", {"items": list(items)}, capture_id="identity")


def item(field, key, anchor, **fields):
    return {"field": field, "occurrence": key, "anchor": anchor, **fields}


def test_overlapping_keys_cannot_duplicate_a_printing_and_old_receipts_still_replay():
    p, extra = passages(["Ceramic", "unrelated text"])
    tools = session([p, extra], array("tags"))
    word = select(tools, p, text="Ceramic")
    left = select(tools, p, text="Cera")
    right = select(tools, p, text="ramic")
    saved = propose(tools, item("tags", left, word))
    for other in (right, select(tools, extra, text="unrelated")):
        with pytest.raises(ValueError, match="another occurrence"):
            propose(tools, item("tags", other, word))
    assert len(tools.candidates) == 1
    restored = session([p, extra], array("tags"))
    restored.restore("propose", {}, saved)
    restored.restore("propose", {}, saved)
    with pytest.raises(ValueError, match="another occurrence"):
        propose(restored, item("tags", 2, select(restored, p, text="Ceramic")))
    assert restored.occurrence_order == tools.occurrence_order


def test_context_margins_substrings_and_adjacent_or_overlapping_distinct_printings():
    p, = passages(["Ceramic / Ceramic ababa XX"])
    tools = session([p], array("tags"))
    one = select(tools, p, text="Ceramic", start=0)
    left = select(tools, p, text="Ceramic /")
    right = select(tools, p, text="/ Ceramic")
    with pytest.raises(ValueError, match="another occurrence") as failure:
        propose(tools, item("tags", 0, one), item("tags", 1, left, value="Ceramic"))
    assert tool_failure(failure.value)["failedItems"] == [1]
    assert not tools.candidates and not tools.occurrence_order
    saved = propose(tools, item("tags", 0, left, value="Ceramic"), item("tags", 1, right, value="Ceramic"))
    assert [c["value"] for c in saved["candidates"]] == ["Ceramic", "Ceramic"]
    # Two distinct start coordinates print the literal, even if the second starts before the first ends.
    for offset in (p.text.index("aba"), p.text.index("aba") + 2):
        propose(tools, item("tags", offset, select(tools, p, text="aba", start=offset)))
    for offset in (p.text.index("X"), p.text.rindex("X")):
        propose(tools, item("tags", offset, select(tools, p, text="X", start=offset)))
    # An independently selected substring has a different materialized value and canonical range.
    propose(tools, item("tags", "subword", select(tools, p, text="Cera", start=0)))
    assert [c["value"] for c in tools.candidates.values()] == ["Ceramic", "Ceramic", "aba", "aba", "X", "X", "Cera"]


@pytest.mark.parametrize("header_first", [False, True])
def test_shared_header_requires_two_independently_identified_rows_in_any_batch_order(header_first):
    p = grid([("header", ("group", "name")), ("data", ("north", "red")), ("data", ("south", "blue"))])
    tools = session([p], array("rows", string("name"), string("group")))
    head, a, b = [select(tools, p, cell=cell) for cell in ("r0_c0", "r1_c1", "r2_c1")]
    shared = [item("group", key, head) for key in ("first", "second")]
    names = [item("name", key, anchor) for key, anchor in (("first", a), ("second", b))]
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, *shared, names[1])
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, *shared, names[0], item("name", "second", select(tools, p, cell="r1_c0")))
    saved = propose(tools, *(shared + names if header_first else names + shared))
    assert len(saved["candidates"]) == 4
    tools.execute("finish", {"completeLists": [["rows"]]})
    assert tools.artifact()["records"] == [{"rows": [{"name": "red", "group": "group"},
                                                      {"name": "blue", "group": "group"}]}]


def test_shared_header_row_anchor_keys_require_different_rows_of_the_same_table():
    p = grid([("header", ("group", "name")), ("data", ("north", "red")), ("data", ("south", "blue"))])
    elsewhere = grid([("header", ("other",)), ("data", ("south",))], page=2)
    tools = session([p, elsewhere], array("tags"))
    head, a, same_row, b = [select(tools, p, cell=c) for c in ("r0_c0", "r1_c0", "r1_c1", "r2_c0")]
    for invalid in (same_row, head, select(tools, elsewhere, cell="r1_c0")):
        with pytest.raises(ValueError, match="another occurrence"):
            propose(tools, item("tags", a, head), item("tags", invalid, head))
    saved = propose(tools, item("tags", a, head), item("tags", b, head))
    assert len(saved["candidates"]) == 2


def test_sibling_proof_cannot_be_borrowed_from_a_different_parent_or_a_nested_list():
    p, = passages(["heading alpha beta gamma delta"])
    tools = session([p], array("parents", string("parent"), array("rows", string("label"), string("name"))))
    head, alpha, beta, gamma, delta = [select(tools, p, text=s) for s in p.text.split()]
    shared = [item("label", [parent, n], head) for parent, n in (("A", 0), ("A", 1))]
    a, b = item("name", ["A", 0], alpha), item("name", ["A", 1], beta)
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, *shared, a, item("name", ["B", 1], beta))
    propose(tools, *shared, a, b)
    # A descendant identifies its own row, not a second parent occurrence.
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("label", ["B", 0], head), item("name", ["B", 0], gamma))
    saved = propose(tools, item("label", ["B", 0], head), item("parent", "B", gamma), item("parent", "A", delta))
    assert len(saved["candidates"]) == 3


def test_two_fragments_of_a_prose_word_cannot_identify_two_rows():
    p, = passages(["Section North. Bowl."])
    tools = session([p], array("rows", string("name"), string("section")))
    section, stem, suffix = [select(tools, p, text=t) for t in ("North", "Bo", "wl")]
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("section", 0, section), item("section", 1, section),
                item("name", 0, stem), item("name", 1, suffix))
    assert not tools.candidates


@pytest.mark.parametrize("attached", [False, True])
def test_printed_sibling_identifiers_remain_usable_with_coarse_context_only_links(attached):
    from dataclasses import replace
    source = "Sector North has 12m and 13m." if attached else "Sector North contains Jar and Bowl."
    p = replace(passages([source])[0], extent="input")
    field = {**string("label"), "type": "integer"} if attached else string("label")
    tools = session([p], array("rows", field, string("sector")))
    head = select(tools, p, text="North")
    names = [item("label", i, select(tools, p, text=t), **({"value": int(t)} if attached else {}))
             for i, t in enumerate(("12", "13") if attached else ("Jar", "Bowl"))]
    result = propose(tools, item("sector", 0, head), item("sector", 1, head), *names)
    assert all(c["evidence"].get("context") and not c["evidence"].get("location") for c in result["candidates"])


def test_same_date_printing_with_wider_margins_and_conflicting_readings_cannot_create_two_rows():
    p, = passages(["at 03/08/2024 here"])
    tools = session([p], {"id": "dates", "name": "dates", "type": "array", "itemType": "string"})
    narrow = select(tools, p, text="03/08/2024")
    wide = select(tools, p, text=" 03/08/2024 ")
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("dates", 0, narrow, value="2024-03-08"), item("dates", 1, wide, value="2024-08-03"))
    propose(tools, item("dates", 0, narrow, value="2024-03-08"), item("dates", 0, wide, value="2024-08-03"))
    tools.execute("finish", {"completeLists":[["dates"]]})
    assert tools.artifact()["records"] == [{"dates": [None]}]


def test_another_printing_of_an_identical_prose_label_alone_cannot_identify_two_rows_sharing_a_value():
    p, = passages(["North. Site P. Site P."])
    tools = session([p], array("rows", string("name"), string("sector")))
    head = select(tools, p, text="North")
    a = select(tools, p, text="Site P", start=p.text.index("Site"))
    b = select(tools, p, text="Site P", start=p.text.rindex("Site"))
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("sector", 0, head), item("sector", 1, head), item("name", 0, a), item("name", 1, b))


@pytest.mark.parametrize("kind,text,values", [
    ("integer", "Counts 12 and 14.", [12, 14]),
    ("string", "Early, Middle and Late Bronze Age", ["Early Bronze Age", "Middle Bronze Age"]),
])
def test_distinct_values_may_share_the_same_broad_context(kind, text, values):
    p, = passages([text])
    tools = session([p], {"id": "values", "name": "values", "type": "array", "itemType": kind})
    anchor = select(tools, p, text=text)
    saved = propose(tools, *(item("values", i, anchor, value=v) for i, v in enumerate(values)))
    assert [c["value"] for c in saved["candidates"]] == values


def test_numeric_key_spelling_is_stable_and_explicit_reuse_groups_evidence_or_disagrees():
    p, = passages(["jar rim jar"])
    tools = session([p], array("tags"))
    jar = select(tools, p, text="jar", start=0)
    other_jar = select(tools, p, text="jar", start=p.text.rindex("jar"))
    rim = select(tools, p, text="rim")
    record = propose(tools, item("tags", "0", jar), item("tags", 0, other_jar))
    assert [c["occurrences"] for c in record["candidates"]] == [[0], [0]]
    assert [c["evidence"]["path"][-1] for c in record["candidates"]] == [0, 0]
    propose(tools, item("tags", 0, rim))
    tools.execute("finish", {"completeLists": [["tags"]]})
    assert tools.artifact()["records"] == [{"tags": [None]}]

    # A committed pre-alias receipt may already contain both spellings: never reinterpret its saved positions.
    from copy import deepcopy
    historical = deepcopy(record)
    historical["candidates"][0]["occurrences"] = ["0"]
    historical["candidates"][1]["evidence"]["path"][-1] = 1
    restored = session([p], array("tags"))
    restored.restore("propose", {}, historical)
    assert list(restored.occurrence_order.values()) == [{"0": 0, 0: 1}]
    receipt = propose(restored, item("tags", "0", select(restored, p, text="rim")))
    assert receipt["candidates"][0]["occurrences"] == ["0"]
    restored.execute("finish", {"completeLists": [["tags"]]})
    assert restored.artifact()["records"] == [{"tags": [None, "jar"]}]


def test_two_derived_readings_with_common_premises_keep_distinct_values():
    p, = passages(["Opening and closing statements."])
    tools = session([p], {**array("statements"), "evidencePolicy": "derived"})
    anchor = select(tools, p, text=p.text)
    result = propose(tools, *({"field": "statements", "occurrence": i, "value": v, "premises": [anchor]}
                              for i, v in enumerate(("Opening date unknown", "Closing date unknown"))))
    assert len(result["candidates"]) == 2


@pytest.mark.parametrize("layout", ["rowspan", "transposed"])
def test_distinct_grid_occurrences_with_merged_or_transposed_identity_cells(layout):
    from dataclasses import replace
    if layout == "transposed":
        p = grid([("data", ("section", "one", "two"))])
        cells = [c.model_copy(update={"role": "row_header"}) if c.column == 0 else c for c in p.table.cells]
        ids = ["r0_c0", "r0_c1", "r0_c2"]
    else:
        p = grid([("header", ("section",)), ("data", ("one",)), ("data", ("continuation",)), ("data", ("two",))])
        cells = [c.model_copy(update={"rowspan": 2}) if c.row == 1 else c for c in p.table.cells if c.row != 2]
        ids = ["r0_c0", "r1_c0", "r3_c0"]
    p = replace(p, table=p.table.model_copy(update={"cells": cells}))
    tools = session([p], array("tags"))
    head, a, b = [select(tools, p, cell=cell) for cell in ids]
    assert len(propose(tools, item("tags", a, head), item("tags", b, head))["candidates"]) == 2


def test_finish_accepts_both_key_spellings_only_at_occurrence_steps():
    p, = passages(["Example"])
    tools = session([p], array("rows", string("0"), string("name"), array("tags")))
    propose(tools, item("name", "0", select(tools, p, text="Example")))
    with pytest.raises(ValueError, match="absentFields"):
        tools.execute("finish", {"absentFields": [["rows", "0", 0]], "completeLists": [["rows"], ["rows", "0", "tags"]]})
    assert tools.execute("finish", {"absentFields": [["rows", "0", "0"]],
                                    "completeLists": [["rows"], ["rows", "0", "tags"]]})["finished"]
