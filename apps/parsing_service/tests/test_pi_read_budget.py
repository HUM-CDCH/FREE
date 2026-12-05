"""Native SourceTools pages preserve text, cells and navigation across domain-state recovery."""
from dataclasses import replace
import json

import pytest

from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.source_tools import CELLS, READ_SIZE
from kei_exp.pagefile import PageTable, TableCell
from tests.test_extract_stages import evidence, passages
from tests.test_pi_tools import schema


def test_multibyte_reads_keep_every_canonical_code_point_across_recovery():
    text = "漢😀e\u0301\u2028\u2029" * 1200
    source = evidence(passages([text, text]))
    domain = ArticlePiTools(source, schema())
    seen = {p.id: {} for p in source.passages}
    cursor = {"segment": source.passages[0].id}
    while cursor is not None:
        result = domain.execute("read", cursor)
        for part in result["parts"]:
            assert len(part["text"]) <= READ_SIZE
            assert source.by_id(part["segment"]).text[part["start"]:part["end"]] == part["text"]
            seen[part["segment"]].update(zip(range(part["start"], part["end"]), part["text"]))
        state = json.loads(json.dumps(domain.dump_state()))
        domain = ArticlePiTools(source, schema())
        domain.restore_state(state)
        cursor = result["next"]
        assert domain.execute("status", {})["nextUnread"] == cursor
    assert {key: "".join(chars.values()) for key, chars in seen.items()} == {p.id: p.text for p in source.passages}
    assert domain.execute("finish", {"absentFields": [["t"]]})["finished"]


@pytest.mark.parametrize("count", [60, 64, 130])
def test_cell_pages_recover_without_skipping_coordinates_or_declaring_unread_text_complete(count):
    text = "漢😀" * count
    cells = [TableCell(cell_id=f"r0_c{i}", row=0, column=i, rowspan=1, colspan=1, role="column_header", bbox_pt=None,
                       text="漢😀", start=i * 2, end=i * 2 + 2) for i in range(count)]
    p, = passages([text])
    source = evidence([replace(p, table=PageTable(rows=1, columns=count, cells=cells, producer="fixture"))])
    domain = ArticlePiTools(source, schema())
    cursor, seen_cells, seen_text = {"segment": p.id}, [], {}
    while cursor is not None:
        result = domain.execute("read", cursor)
        for part in result["parts"]:
            assert len(part["cells"]) <= CELLS
            seen_text.update(zip(range(part["start"], part["end"]), part["text"]))
            seen_cells.extend((c["id"], c["start"], c["end"]) for c in part["cells"])
        cursor = result["next"]
        state = json.loads(json.dumps(domain.dump_state()))
        domain = ArticlePiTools(source, schema())
        domain.restore_state(state)
        assert domain.execute("status", {})["nextUnread"] == cursor
        if cursor is not None:
            with pytest.raises(ValueError, match="coverage"):
                domain.execute("finish", {"absentFields": [["t"]]})
    assert "".join(seen_text.values()) == text
    assert seen_cells == [(c.cell_id, c.start, c.end) for c in cells]
    assert domain.execute("finish", {"absentFields": [["t"]]})["finished"]


def test_navigation_and_status_page_all_rows_without_consuming_source():
    items = [replace(p, page=i + 1, label="Title")
             for i, p in enumerate(passages([f"needle text {i}" for i in range(32)]))]
    fields = [{"id": f"f{i}", "name": f"field {i}", "type": "string"} for i in range(24)]
    domain = ArticlePiTools(evidence(items), schema(*fields))
    cases = [("search", {"text": "needle"}, "matches"), ("outline", {}, "entries"), ("status", {}, "fields")]
    for name, args, key in cases:
        cursor, rows = 0, []
        while cursor is not None:
            page = domain.execute(name, {**args, "cursor": cursor})
            rows.extend(page[key])
            cursor = page.get("nextCursor")
            assert cursor is None or cursor == len(rows)
        if name == "search":
            assert [item["spans"][0]["segment"] for item in rows] == [p.id for p in items]
        elif name == "outline":
            assert [item["segment"] for item in rows] == [p.id for p in items]
        else:
            assert [item["id"] for item in rows] == [f["id"] for f in fields]
    assert domain.execute("status", {})["nextUnread"] == {"segment": items[0].id, "offset": 0}
