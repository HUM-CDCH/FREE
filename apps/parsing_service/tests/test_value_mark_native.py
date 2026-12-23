"""Placement preserves PDF order and reads what a block prints once, ahead of a possible scan too."""
from math import inf, nan, nextafter
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from kei_exp.kie.extract import scan_mark, value_mark
from tests.test_value_mark import assert_at, block, located, write_pdf


@pytest.mark.parametrize("reader_ready", [False, True])
def test_repeated_values_share_their_own_anchor_on_each_page(tmp_path, monkeypatch, reader_ready):
    lines = [[(60, 60 + 24 * i, f"Sample {i:02} on {page}") for i in range(12)] for page in [1, 2]]
    pdf = write_pdf(tmp_path / "input.pdf", lines)
    blocks = [block(line[2], [line], pid=f"p{page}_s{i}") for page, page_lines in enumerate(lines, 1)
              for i, line in enumerate(page_lines)]
    links = [located(p, value) for value in ("Sample", "on") for p in blocks]
    under_box = value_mark._under_box
    visits = []

    def observe(characters, anchor, xs, ys):
        selected = under_box(characters, anchor, xs, ys)
        assert selected == value_mark._under(characters, [anchor])
        visits.append((anchor, len(selected)))
        return selected

    monkeypatch.setattr(value_mark, "_under_box", observe)
    available = Mock(return_value=reader_ready)
    clock = Mock(return_value=10.0)
    monkeypatch.setattr(scan_mark, "available", available)
    monkeypatch.setattr(value_mark, "time", SimpleNamespace(monotonic=clock))
    assert value_mark.place_links(links, blocks, pdf) == {"spans": 48, "placed": 48}
    available.assert_called_once_with()
    assert clock.call_count == int(reader_ready)
    assert [anchor for anchor, _ in visits] == [p.bbox_pt for p in blocks]
    assert sum(n for _, n in visits) < 2 * sum(len(p.text) for p in blocks)
    for link in links:
        page, index = link["page"], int(link["segment"].split("_s")[1])
        x, y, _ = lines[page - 1][index]
        span, = link["location"]["spans"]
        box, = link["value_boxes_pt"]
        assert_at(box, x, y, span["start"], span["end"])


def test_native_matches_the_linear_filter_in_pdf_order(tmp_path, monkeypatch):
    # PDF order can run up the page. Points exactly one pt outside belong, the next float does not.
    ys = [21., 10., nextafter(9., -inf), 9., 17., nextafter(21., inf), nan, -2., 12.]
    characters = [(str(i), (2., y, 4., y)) for i, y in enumerate(ys)]
    pdf = write_pdf(tmp_path / "input.pdf", [[]])
    monkeypatch.setattr(scan_mark, "available", lambda: False)
    monkeypatch.setattr(value_mark, "page_characters", lambda *args, **kwargs: (characters, None))
    upper, lower = (0., -3., 6., 12.), (0., 10., 6., 20.)
    segments = [block(text, [], pid=f"p1_s{i}", boxes=boxes) for i, (text, boxes) in enumerate([
        ("01348", (lower,)), ("wrong", (lower,)), ("0123478", (upper, lower)), ("12378", (upper,)),
    ])]
    links = [located(p, p.text) for p in segments]
    assert value_mark.place_links(links, segments, pdf) == {"spans": 4, "placed": 3, "not printed": 1}
    assert "value_boxes_pt" not in links[1]
    assert [box[1] for box in links[0]["value_boxes_pt"]] == [21., 10., 9., 17., 12.]


@pytest.mark.parametrize("positions", [
    [], [(3., 11.)],
    [(2., 0.), (7., 11.), (nextafter(7., inf), 11.), (-1., 11.), (nextafter(-1., -inf), 11.),
     (3., 11.), (nan, 11.), (inf, 11.), (-inf, 11.), (-3., 11.)],
])
def test_native_columns_select_exactly_the_printed_centres_in_order(tmp_path, monkeypatch, positions):
    # Both columns cover the same heights, excluding the heading at y=0.
    characters = [(str(i), (x, y, x, y)) for i, (x, y) in enumerate(positions)]
    boxes = [(0., 9., 6., 13.), (-5., 9., -2., 13.), (8., 9., 14., 13.)]
    blocks = [block("text", [], pid=f"p1_s{i}", boxes=(box,)) for i, box in enumerate(boxes)]
    pdf = write_pdf(tmp_path / "input.pdf", [[]])
    groups = Mock(wraps=value_mark._place_group)
    monkeypatch.setattr(value_mark, "_place_group", groups)
    monkeypatch.setattr(value_mark, "page_characters", lambda *args, **kwargs: (characters, None))
    monkeypatch.setattr(scan_mark, "available", lambda: False)
    links = [located(p, p.text) for p in blocks]
    assert value_mark.place_links(links, blocks, pdf) == {"spans": 3, "placed": 0, "not printed": 3}
    assert [call.args[1] for call in groups.call_args_list] == [
        value_mark._under(characters, [box]) for box in boxes]


def test_sparse_pages_skip_the_index_even_with_many_links_in_the_call(tmp_path, monkeypatch):
    line = (72, 100, "West coast")
    pdf = write_pdf(tmp_path / "input.pdf", [[line], [line]])
    blocks = [block(line[2], [line], pid=f"p{page}_s0") for page in [1, 2]]
    links = [located(p, word) for p in blocks for word in ("West", "coast")]
    monkeypatch.setattr(scan_mark, "available", lambda: False)
    monkeypatch.setattr(value_mark, "_place_native_page", Mock(side_effect=AssertionError))
    assert value_mark.place_links(links, blocks, pdf) == {"spans": 4, "placed": 4}


@pytest.mark.parametrize("desktop, split, ready", [
    (False, False, False), (False, False, True), (True, False, True), (True, True, True),
])
def test_columns_before_a_scan_place_every_span_in_order_and_read_each_block_once(tmp_path, monkeypatch, desktop,
                                                                                  split, ready):
    # A later scan shares the budget even when both preceding columns are native: the less they use, the more it has.
    lines = [(72, 100, "West coast"), (320, 100, "East coast")]
    pdf = write_pdf(tmp_path / "input.pdf", [lines, []])
    west, east = [block(line[2], [line], pid=f"p1_s{i}") for i, line in enumerate(lines)]
    scan = block("South", [(72, 100, "South")], pid="p2_s0", ocr=True)
    links = [located(west, "West"), located(east, "East"), located(east, "coast"), located(scan, "South")]
    links[0]["location"]["spans"] += located(west, "coast")["location"]["spans"]
    available = Mock(return_value=ready)
    clock = Mock(return_value=10.0)
    search, printing = Mock(wraps=value_mark._match), Mock(wraps=value_mark._printing)
    monkeypatch.setattr(scan_mark, "available", available)
    monkeypatch.setattr(scan_mark.Page, "place", lambda *args: "out of time")
    monkeypatch.setattr(value_mark, "time", SimpleNamespace(monotonic=clock))
    monkeypatch.setattr(value_mark, "_match", search)
    monkeypatch.setattr(value_mark, "_printing", printing)
    deadline = 15.0 if desktop else None
    if split:
        # The first Desktop call has no OCR parts of its own, but the next call shares its deadline.
        assert value_mark.place_links(links[:3], [west, east], pdf, desktop_deadline=deadline) == {
            "spans": 3, "placed": 3}
    to_place = links[3:] if split else links
    counts = value_mark.place_links(to_place, [west, east, scan], pdf, desktop_deadline=deadline)
    refusal = "scan: out of time" if ready else "not printed"
    assert counts == {"spans": len(to_place), "placed": len(to_place) - 1, refusal: 1}
    assert [(call.args[0], *call.args[-2:]) for call in search.call_args_list] == [
        ("Westcoast", 0, 4), ("Westcoast", 5, 10), ("Eastcoast", 0, 4), ("Eastcoast", 5, 10), ("South", 0, 5)]
    assert [call.args[0] for call in printing.call_args_list] == ["West coast", "East coast", "South"]
    assert clock.call_count == int(ready and not desktop)
    available.assert_called_once_with(**({"desktop": True} if desktop else {}))
