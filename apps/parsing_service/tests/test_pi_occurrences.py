"""A list occurrence identifies one printing or a row with verifiable independent evidence."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract.pi_tools import ArticlePiTools, tool_failure
from tests.test_article_grounding_negative import grid
from tests.test_extract_stages import evidence, passages
from tests.test_pi_tools import schema, _propose, _read_all, _observe_failure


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
    return {"first": passage.id, **fields}


def propose(tools, *items):
    return _propose(tools, {"items": list(items)}, capture_id="identity")


def item(field, key, anchor, **fields):
    return {"field": field, "occurrence": key, "anchor": anchor, **fields}


def test_overlapping_keys_cannot_duplicate_a_printing_and_state_restores():
    import json
    p, extra = passages(["Ceramic", "unrelated text"])
    tools = session([p, extra], array("tags"))
    word = select(tools, p, text="Ceramic")
    left = select(tools, p, text="Cera")
    right = select(tools, p, text="ramic")
    propose(tools, item("tags", left, word))
    for other in (right, select(tools, extra, text="unrelated")):
        with pytest.raises(ValueError, match="another occurrence"):
            propose(tools, item("tags", other, word))
    assert len(tools.candidates) == 1
    restored = session([p, extra], array("tags"))
    restored.restore_state(json.loads(json.dumps(tools.dump_state())))
    with pytest.raises(ValueError, match="another occurrence"):
        propose(restored, item("tags", 1, select(restored, p, text="Ceramic")))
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
    for position, offset in enumerate((p.text.index("aba"), p.text.index("aba") + 2), 2):
        propose(tools, item("tags", position, select(tools, p, text="aba", start=offset)))
    for position, offset in enumerate((p.text.index("X"), p.text.rindex("X")), 4):
        propose(tools, item("tags", position, select(tools, p, text="X", start=offset)))
    # An independently selected substring has a different materialized value and canonical range.
    propose(tools, item("tags", 6, select(tools, p, text="Cera", start=0)))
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
        propose(tools, *shared, a, item("name", ["B", 0], beta))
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


@pytest.mark.parametrize("kind,token,readings", [
    ("string", "03/08/2024", ("2024-03-08", "2024-08-03")),
    ("date", "03/08/24", ("2024-03-08", "2024-08-03")),
    ("number", "1,000", (1000, 1.0)),
])
def test_conflicting_readings_of_one_printed_token_stay_at_one_list_occurrence(kind, token, readings):
    p, = passages([f"at {token} here"])
    tools = session([p], {**array("values"), "itemType": kind})
    narrow = select(tools, p, text=token)
    wide = select(tools, p, text=token if kind == "number" else f" {token} ")
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("values", 0, narrow, value=readings[0]), item("values", 1, wide, value=readings[1]))
    propose(tools, item("values", 0, narrow, value=readings[0]), item("values", 0, wide, value=readings[1]))
    tools.execute("finish", {"completeLists": [["values"]]})
    assert tools.artifact()["records"] == [{"values": [None]}]


def test_distinct_printings_preserve_equal_rows_with_a_shared_contextual_year():
    heading, first, second = passages(["Year: 2024", "Roma", "Roma"])
    first, second = replace(first, label="ListItem"), replace(second, label="ListItem")
    tools = session([heading, first, second], array("rows", string("place"),
                    {"id": "year", "name": "year", "type": "integer"}))
    year = select(tools, heading, text="2024")
    a, b = select(tools, first, text="Roma"), select(tools, second, text="Roma")
    propose(tools, item("place", 0, a), item("year", 0, year, occurrenceSources=[a]),
            item("place", 1, b), item("year", 1, year, occurrenceSources=[b]))
    tools.execute("finish", {"completeLists": [["rows"]]})
    assert tools.artifact()["records"] == [{"rows": [{"place": "Roma", "year": 2024}, {"place": "Roma", "year": 2024}]}]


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


def test_explicit_positions_group_readings_and_state_restore_preserves_distinct_saved_rows():
    import json
    p, = passages(["jar rim jar"])
    tools = session([p], array("tags"))
    jar = select(tools, p, text="jar", start=0)
    other_jar = select(tools, p, text="jar", start=p.text.rindex("jar"))
    rim = select(tools, p, text="rim")
    record = propose(tools, item("tags", 0, jar), item("tags", 0, rim))
    assert [c["path"] for c in record["candidates"]] == [["tags", 0], ["tags", 0]]
    restored = session([p], array("tags"))
    restored.restore_state(json.loads(json.dumps(tools.dump_state())))
    assert list(restored.occurrence_order.values()) == [{0: 0}]
    propose(restored, item("tags", 1, other_jar))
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


@pytest.mark.parametrize("role,span,shared", [
    ("data", 2, True), ("data", 1, False), ("row_header", 2, True), ("row_header", 1, False),
])
def test_shared_attribute_in_transposed_table_needs_evidence_for_both_columns(role, span, shared):
    from dataclasses import replace
    marked = role == "row_header"
    p = grid([("data", ("Bronze",) if marked else ("Material", "Bronze")), ("data", ("ID", "F1", "F2"))])
    source = "r0_c0" if marked else "r0_c1"
    cells = [c.model_copy(update={"role": role, "rowspan" if marked else "colspan": span}) if c.cell_id == source else c
             for c in p.table.cells if not (marked and span == 2 and c.cell_id == "r1_c0")]
    p = replace(p, table=p.table.model_copy(update={"cells": cells}))
    tools = session([p], array("finds", string("id"), string("material")))
    head, a, b = [select(tools, p, cell=cell) for cell in (source, "r1_c1", "r1_c2")]
    items = [item("id", 0, a), item("id", 1, b), item("material", 0, head), item("material", 1, head)]
    if not shared:
        with pytest.raises(ValueError, match="another occurrence"):
            propose(tools, *items)
        return
    propose(tools, *items)
    tools.execute("finish", {"completeLists": [["finds"]]})
    assert tools.artifact()["records"] == [{"finds": [{"id": "F1", "material": "Bronze"},
                                                     {"id": "F2", "material": "Bronze"}]}]


def test_shared_transposed_value_can_be_assigned_to_both_of_its_printed_column_headers():
    from dataclasses import replace
    p = grid([("header", ("ID", "F1", "F2", "F3")), ("data", ("Material", "Bronze"))])
    cells = [c.model_copy(update={"colspan": 2}) if c.cell_id == "r1_c1" else c for c in p.table.cells]
    p = replace(p, table=p.table.model_copy(update={"cells": cells}))
    tools = session([p], array("finds", string("id"), string("material")))
    head = select(tools, p, cell="r1_c1")
    names = [item("id", i, select(tools, p, cell=f"r0_c{i+1}")) for i in range(3)]
    def shared(i):
        return item("material", i, head)
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, names[0], {**names[2], "occurrence": 1}, shared(0), shared(1))
    propose(tools, names[0], names[1], shared(0), shared(1))
    tools.execute("finish", {"completeLists": [["finds"]]})
    assert tools.artifact()["records"] == [{"finds": [{"id": "F1", "material": "Bronze"},
                                                     {"id": "F2", "material": "Bronze"}]}]


def test_finish_distinguishes_numeric_schema_ids_from_numeric_occurrence_positions():
    p, = passages(["Example"])
    tools = session([p], array("rows", string("0"), string("name"), array("tags")))
    propose(tools, item("name", 0, select(tools, p, text="Example")))
    with pytest.raises(ValueError, match="schema fields"):
        tools.execute("finish", {"absentFields": [["rows", 0, 0]], "completeLists": [["rows"], ["rows", 0, "tags"]]})
    assert tools.execute("finish", {"absentFields": [["rows", 0, "0"]],
                                    "completeLists": [["rows"], ["rows", 0, "tags"]]})["finished"]


@pytest.mark.parametrize("failure", ["missing-selector", "same-saved-printing", "other-reading-of-same-printing"])
def test_failed_new_occurrence_in_populated_list_survives_replay_without_inventing_a_row(failure):
    import json
    p, = passages(["North 03/08/2024 South"])
    tree = array("tags")
    tools = session([p], tree)
    shared = {"first": p.id, "text": "03/08/2024"}
    prior_args = item("tags", 0, shared, value="2024-03-08")
    propose(tools, prior_args)
    anchor = {"first": p.id, "text": "absent"} if failure == "missing-selector" else shared
    value = "2024-08-03" if failure == "other-reading-of-same-printing" else "2024-03-08"
    args = {"items": [item("tags", 1, anchor, value=value)]}
    with pytest.raises(ValueError) as err:
        _propose(tools, args, capture_id="refused")
    refusal = tool_failure(err.value)
    _observe_failure(tools, "propose", args, refusal)
    restored = ArticlePiTools(evidence([p]), schema(tree))
    restored.restore_state(json.loads(json.dumps(tools.dump_state())))
    for domain in (tools, restored):
        assert len(domain.candidates) == 1 and ("tags", 1) not in domain._places()
        assert domain._places()[("tags",)] == "failed"
        with pytest.raises(ValueError, match="unresolved failed"):
            domain.execute("finish", {"completeLists": [["tags"]]})
        if failure == "same-saved-printing":
            propose(domain, item("tags", 0, shared, value="2024-03-08"))
        elif failure == "other-reading-of-same-printing":
            propose(domain, item("tags", 0, shared, value="2024-08-03"))
        else:
            propose(domain, item("tags", 1, select(domain, p, text="South")))
        complete = domain.execute("finish", {"completeLists": [["tags"]]})
        assert "failedProposals" not in complete and complete["finished"]


def test_failure_addressed_to_an_empty_nested_object_list_keeps_its_parent_position():
    p, = passages(["one"])
    tree = array("rows", string("id"), array("samples", string("name")))
    tools = session([p], tree)
    propose(tools, item("id", 0, select(tools, p, text="one")))
    args = {"path":["rows", 0, "samples"], "value":"missing object"}
    with pytest.raises(ValueError) as err:
        _propose(tools, args, capture_id="nested-refusal")
    _observe_failure(tools, "propose", args, tool_failure(err.value))
    assert tools._places()[("rows", 0, "samples")] == "failed"
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"completeLists":[["rows"], ["rows", 0, "samples"]]})


def test_atomic_batch_cannot_claim_that_a_tentative_sibling_was_already_committed():
    p, = passages(["red blue"])
    tools = session([p], array("tags"))
    propose(tools, item("tags", 0, select(tools, p, text="red")))
    anchor = select(tools, p, text="blue")
    args = {"items": [item("tags", 1, anchor), item("tags", 2, anchor)]}
    with pytest.raises(ValueError) as err:
        _propose(tools, args, capture_id="tentative")
    refusal = tool_failure(err.value)
    _observe_failure(tools, "propose", args, refusal)
    assert len(tools.candidates) == 1 and tools._places()[("tags",)] == "failed"
    # The retry may select the same printing afresh with different margins.
    propose(tools, item("tags", 1, select(tools, p, text=" blue"), value="blue"))
    assert tools.execute("finish", {"completeLists": [["tags"]]})["finished"]
    assert tools.artifact()["records"] == [{"tags": ["red", "blue"]}]


def refuse(domain, args):
    with pytest.raises(ValueError) as error:
        _propose(domain, args, capture_id="refused")
    receipt = tool_failure(error.value)
    _observe_failure(domain, "propose", args, receipt)
    return receipt


def test_repairing_rejected_reading_at_its_original_key_completes_after_replay():
    import json
    p, = passages(["at 03/08/24 here, repeated as 2024-08-03"])
    tree = {**array("dates"), "itemType": "date"}
    tools = session([p], tree)
    narrow = {"first": p.id, "text": "03/08/24"}
    wide = {"first": p.id, "text": " 03/08/24 "}
    propose(tools, item("dates", 0, narrow, value="2024-03-08"))
    args = {"items": [item("dates", 1, wide, value="2024-08-03")]}
    refuse(tools, args)
    restored = ArticlePiTools(evidence([p]), schema(tree))
    restored.restore_state(json.loads(json.dumps(tools.dump_state())))
    for domain in (tools, restored):
        status = domain.execute("status", {"field": "dates"})
        assert {"path": ["dates", 1], "state": "refused"} in status["places"]
        with pytest.raises(ValueError, match="unresolved failed"):
            domain.execute("finish", {"completeLists": [["dates"]]})
        propose(domain, item("dates", 0, narrow, value="2024-08-03"))
        assert domain.execute("finish", {"completeLists": [["dates"]]})["finished"]
        result = domain.artifact()
        assert result["records"] == [{"dates": [None]}] and len(result["disagreements"]) == 1


def test_refused_shared_header_has_to_be_repaired_when_the_second_row_is_identified():
    p = grid([("header", ("group", "name")), ("data", ("north", "red")), ("data", ("south", "blue"))])
    tools = session([p], array("rows", string("name"), string("group")))
    head, red, blue = [select(tools, p, cell=c) for c in ("r0_c0", "r1_c1", "r2_c1")]
    propose(tools, item("name", "a", red), item("group", "a", head))
    sharing = item("group", "b", head)
    refuse(tools, {"items": [sharing]})
    assert tools._places()[("rows",)] == "failed"
    propose(tools, item("name", "b", blue))
    assert tools._places()[("rows", 1, "group")] == "failed"
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"absentFields": [["rows", 1, "group"]], "completeLists": [["rows"]]})
    propose(tools, sharing)
    assert tools.execute("finish", {"completeLists": [["rows"]]})["finished"]


def test_container_only_refusal_requires_a_later_valid_member_proposal_even_on_a_populated_list():
    p, = passages(["North"])
    tools = session([p], array("rows", string("name")))
    member = item("name", "a", select(tools, p, text="North"))
    propose(tools, member)
    refuse(tools, {"path": ["rows"], "value": "a whole row"})
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"completeLists": [["rows"]]})
    propose(tools, member)
    assert tools.execute("finish", {"completeLists": [["rows"]]})["finished"]
    assert tools.artifact()["records"] == [{"rows": [{"name": "North"}]}]


def test_refused_occurrences_are_inspectable_across_small_status_pages_without_creating_rows():
    p, = passages(["North"])
    tools = session([p], array("tags"))
    for i in range(22):
        refuse(tools, {"field": "tags", "occurrence": i, "anchor": "unknown"})
    cursor, rows = 0, []
    while True:
        page = tools.execute("status", {"field": "tags", "cursor": cursor})
        assert len(page["places"]) <= 16
        rows.extend(page["places"])
        if "nextCursor" not in page:
            break
        assert page["nextCursor"] > cursor
        cursor = page["nextCursor"]
    assert len(rows) == 23 and {tuple(r["path"]) for r in rows if r["state"] == "refused"} == {
        ("tags", i) for i in range(22)}
    assert tools._places() == {("tags",): "failed"} and not tools.candidates

@pytest.mark.parametrize("target", [{"path": ["rows", 0, "samples"]}])
def test_refused_nested_list_beneath_an_unknown_parent_is_addressable_only_if_in_schema(target):
    p, = passages(["North"])
    tools = session([p], array("rows", array("samples", string("name"))))
    bogus = {"path": ["rows", "one", "invented"], "value": "a whole row"}
    refuse(tools, bogus)
    assert tools._places() == {("rows",): "list"} and not tools.failed_paths
    refuse(tools, {**bogus, **target})
    assert tools._places() == {("rows",): "failed"}
    assert {"path": ["rows", 0, "samples"], "state": "refused"} in tools.execute("status", {"field": "rows"})["places"]
    propose(tools, item("name", [0, 0], select(tools, p, text="North")))
    assert tools.execute("finish", {"completeLists": [["rows"], ["rows", 0, "samples"]]})["finished"]


def test_non_duplicate_list_failure_is_not_cleared_by_sibling_or_earlier_row_proposal():
    p, = passages(["alpha gamma"])
    tools = session([p], array("rows", string("id"), string("k")))
    propose(tools, item("id", 0, select(tools, p, text="alpha")))
    refuse(tools, {"items": [item("id", 1, select(tools, p, text="absent"))]})
    assert ("rows", 1, "id") in tools.failed_paths
    propose(tools, item("k", 0, select(tools, p, text="gamma")))
    assert ("rows", 1, "id") in tools.failed_paths
    with pytest.raises(ValueError, match="unresolved failed"):
        tools.execute("finish", {"completeLists": [["rows"]]})


def test_overlapping_contextual_anchors_on_one_ambiguous_date_cannot_invent_two_rows():
    p, = passages(["at 03/08/24 here"])
    tools = session([p], {**array("dates"), "itemType": "date"})
    left = select(tools, p, text="at 03/08/24")
    right = select(tools, p, text="03/08/24 here")
    with pytest.raises(ValueError, match="another occurrence"):
        propose(tools, item("dates", 0, left, value="2024-03-08"), item("dates", 1, right, value="2024-08-03"))
    assert not tools.candidates and not tools.occurrence_order
