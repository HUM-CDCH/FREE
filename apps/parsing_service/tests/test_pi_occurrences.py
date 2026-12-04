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
