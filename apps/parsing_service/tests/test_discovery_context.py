"""Heading context fits around primary source; every omitted excerpt keeps its canonical identity."""
from kei_exp.kie.extract import discovery
from kei_exp.kie.extract.windows import Unit


def plan(*args, **kwargs):
    return discovery.plan(*args, heading_context=True, **kwargs)


def split(*args, **kwargs):
    return discovery.split(*args, heading_context=True, **kwargs)


def rendered(window, texts):
    """An exact character-counted request, with every shown source role included in the budget."""
    return "\n".join(f"{name}\n{discovery.text_of(units, texts)}" for name, units in (
        ("PRIMARY", window.primary), ("BEFORE", window.before), ("AFTER", window.after), ("HEADING", window.heading))
        if units)


def whole(segment, texts):
    return Unit(segment, 0, len(texts[segment]))


def test_heading_selection_preserves_primary_and_overlap_when_the_whole_context_cannot_fit():
    texts = {"p1_s0": "H" * 200, "p1_s1": "new", "p1_s2": "lead", "p1_s7": "trail"}
    texts.update({f"p1_s{n}": f"record {n}: " + "x" * 8 for n in range(3, 7)})
    primary = [whole(f"p1_s{n}", texts) for n in range(3, 7)]
    headings = (whole("p1_s0", texts), whole("p1_s1", texts))

    def fits(window):
        return len(rendered(window, texts)) <= 100

    options = {"overlap": 1, "lead": [whole("p1_s2", texts)], "trail": [whole("p1_s7", texts)]}
    baseline = plan(primary, texts, fits, **options)
    selected = plan(primary, texts, fits, heading=headings, **options)

    assert len(baseline) > 1
    assert [(window.primary, window.before, window.after) for window in selected] == \
        [(window.primary, window.before, window.after) for window in baseline]
    assert [unit for window in selected for unit in window.primary] == primary
    for window in selected:
        assert fits(window)
        assert set(window.heading) | set(window.dropped("heading")) == set(headings)
        assert len(window.heading) + len(window.dropped("heading")) == len(headings)
        assert whole("p1_s0", texts) in window.dropped("heading")


def test_newest_first_selection_skips_an_oversized_excerpt_but_keeps_smaller_older_context():
    texts = {"p1_s0": "older small", "p2_s0": "not context " + "x" * 200 + " not context",
             "p3_s0": "new", "p4_s0": "record" * 8}
    old, new = whole("p1_s0", texts), whole("p3_s0", texts)
    oversized = Unit("p2_s0", len("not context "), len("not context ") + 200)
    primary = (whole("p4_s0", texts),)
    limit = len(rendered(discovery.Window(primary, heading=(old, new)), texts))

    def fits(window):
        return len(rendered(window, texts)) <= limit

    [selected] = plan(primary, texts, fits, overlap=0, heading=(old, oversized, new))

    assert selected.primary == primary and selected.heading == (old, new)
    assert selected.omitted == (("heading", oversized),)
    assert texts[oversized.segment][oversized.start:oversized.end] == "x" * 200
    assert len(rendered(selected, texts)) == limit


def test_when_only_one_excerpt_fits_the_latest_one_is_retained():
    texts = {"p2_s0": "old", "p10_s0": "new", "p11_s0": "record"}
    old, new, record = (whole(segment, texts) for segment in texts)
    limit = len(rendered(discovery.Window((record,), heading=(new,)), texts))
    [selected] = plan([record], texts, lambda window: len(rendered(window, texts)) <= limit,
                                overlap=0, heading=(old, new))
    assert selected.heading == (new,) and selected.omitted == (("heading", old),)
    assert selected.primary == (record,)


def test_equal_printed_headings_at_different_source_locations_remain_distinct():
    texts = {"p2_s0": "Heading", "p10_s0": "Heading", "p11_s0": "record"}
    old, new, record = (whole(segment, texts) for segment in texts)
    limit = len(rendered(discovery.Window((record,), heading=(old, new)), texts))
    [selected] = plan([record], texts, lambda window: len(rendered(window, texts)) <= limit,
                                overlap=0, heading=(old, new))
    assert selected.heading == (old, new) and not selected.omitted


def test_split_reconsiders_omitted_excerpts_in_canonical_passage_and_offset_order():
    texts = {"p2_s0": "old\nsmall", "p10_s0": "new", "p11_s0": "a" * 30, "p12_s0": "b" * 30}
    first, middle = Unit("p2_s0", 0, 3), Unit("p2_s0", 4, 9)
    last = whole("p10_s0", texts)
    primary = (whole("p11_s0", texts), whole("p12_s0", texts))
    limit = len(rendered(discovery.Window(primary, heading=(first, last)), texts))

    def fits(window):
        return len(rendered(window, texts)) <= limit

    [parent] = plan(primary, texts, fits, overlap=0, heading=(first, middle, last))
    assert parent.heading == (first, last) and parent.omitted == (("heading", middle),)

    children = split(parent, texts, fits, overlap=0)

    assert [window.primary for window in children] == [(primary[0],), (primary[1],)]
    for child in children:
        assert child.heading == (first, middle, last)  # source order, not lexical p10 before p2
        assert not child.omitted and fits(child)


def test_no_heading_plan_and_split_keep_the_existing_primary_and_overlap_windows():
    texts = {"p1_s0": "first", "p1_s1": "second", "p1_s2": "third"}
    first, second, third = (whole(segment, texts) for segment in texts)
    limit = len(rendered(discovery.Window((first, second), after=(third,)), texts))

    def fits(window):
        return len(window.primary) <= 2 and len(rendered(window, texts)) <= limit

    planned = plan([first, second, third], texts, fits, overlap=1)
    assert planned == [discovery.Window((first, second), after=(third,)),
                       discovery.Window((third,), before=(second,))]
    assert plan([first, second, third], texts, fits, overlap=1, heading=()) == planned
    assert split(planned[0], texts, lambda _: True, overlap=1) == [
        discovery.Window((first,), after=(second,)),
        discovery.Window((second,), before=(first,), after=(third,)),
    ]


def test_candidate_checks_are_bounded_by_the_ceiling_not_by_how_much_context_precedes():
    """Every budget-fit check renders and counts a request; a longer document must not multiply them."""
    def checks(units):
        texts = {f"c{n:03d}_s0": f"context {n:03d}" for n in range(units)}
        texts["r_s0"] = "record"
        heading = tuple(whole(f"c{n:03d}_s0", texts) for n in range(units))
        counted = []

        def fits(window):
            counted.append(window)
            return len(rendered(window, texts)) <= 60

        [selected] = plan([whole("r_s0", texts)], texts, fits, overlap=0, heading=heading)
        assert len(selected.heading) + len(selected.dropped("heading")) == units  # every candidate accounted for
        return len(counted)

    assert checks(4 * discovery.CANDIDATES) == checks(2 * discovery.CANDIDATES) <= discovery.CANDIDATES + 4


def _make_table_passage(pid: str, page: int, index: int, rows: list[list[str]], *, header_rows: int = 1):
    from kei_exp.kie.passages import Passage
    from kei_exp.pagefile import PageTable, TableCell

    lines, cells, offset = [], [], 0
    for r, vals in enumerate(rows):
        role = "column_header" if r < header_rows else "data"
        for c, val in enumerate(vals):
            cells.append(TableCell(
                cell_id=f"r{r}_c{c}", row=r, column=c, rowspan=1, colspan=1, role=role,
                text=val, start=offset, end=offset + len(val),
                bbox_pt=(10.0 + c * 80.0, 20.0 + r * 15.0, 80.0 + c * 80.0, 32.0 + r * 15.0),
            ))
            offset += len(val) + 1
        lines.append("\t".join(vals))
    return Passage(
        id=pid, page=page, index=index, text="\n".join(lines), label="Table",
        bbox_pt=(10.0, 20.0, 400.0, 200.0), extent="block",
        table=PageTable(rows=len(rows), columns=len(rows[0]), cells=cells, producer="docling"),
    )


def test_extract_regular_tables_detects_multipage_repeated_headers_and_builds_accounted_ledger():
    from kei_exp.kie.passages import Evidence, Passage

    meta = Passage(id="p1_s0", page=1, index=0, text="Organization: Acme Co", label="Text",
                   bbox_pt=(10.0, 10.0, 200.0, 18.0), extent="block")
    t1 = _make_table_passage("p1_s1", 1, 1, [
        ["Item ID", "Description", "Units"],
        ["A-1", "Widget Part-A", "5"],
    ])
    t2 = _make_table_passage("p2_s0", 2, 0, [
        ["Item ID", "Description", "Units"],
        ["", "Continued Part-B", ""],
        ["A-2", "Gadget", "12"],
    ])
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(meta, t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.headers == ("Item ID", "Description", "Units")
    assert len(analysis.raw_rows) == 3  # both repeated header rows stripped

    merged = discovery.merge_table_continuations(analysis.raw_rows, {1})
    assert len(merged) == 2
    assert len(merged[0].parts) == 2
    body = discovery.build_table_discovery(ev, merged)
    assert len(body["entries"]) == 2
    # Every nonblank character in every passage has exactly one ledger disposition.
    covered = {}
    for row in body["ledger"]:
        covered.setdefault(row["segment"], []).extend(range(row["start"], row["end"]))
    for p in ev.passages:
        pos = covered[p.id]
        assert len(pos) == len(set(pos))
        uncovered = [i for i in range(len(p.text)) if i not in set(pos)]
        assert all(p.text[i] in discovery.WHITE_SPACE for i in uncovered)


def test_discover_cooperative_should_stop_returns_clean_prefix():
    from kei_exp.kie.passages import Evidence, Passage

    ev = Evidence(
        run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=1,
        passages=tuple(
            Passage(id=f"p1_s{i}", page=1, index=i, text=f"{i + 1}. Entry {i + 1}. " + "word " * 40,
                    label="Text", bbox_pt=(0.0, 0.0, 100.0, 20.0), extent="block")
            for i in range(4)
        ),
    )
    calls = 0

    def ask(record, system, user, schema, call_list, issues):
        nonlocal calls
        calls += 1
        return {"places": [["L1", "record", "1.", None]], "begins_inside_record": False, "ends_inside_record": False}

    body = discovery.discover(
        ev, "One entry", lambda s, u, sc: len(u) < 400, ask,
        overlap=0, splits=2, frontier=True, should_stop=lambda: calls >= 1,
    )
    assert body is not None
    assert body["complete"] is False
    assert calls == 1


def test_extract_regular_tables_does_not_promote_shared_numeric_data_row_to_header():
    from kei_exp.kie.passages import Evidence

    # Headerless continuation tables that happen to start with the exact same data row ("A", "10")
    # must NOT promote row 0 to header.
    t1 = _make_table_passage("p1_s0", 1, 0, [["A", "10"], ["B", "20"]], header_rows=0)
    t2 = _make_table_passage("p2_s0", 2, 0, [["A", "10"], ["C", "30"]], header_rows=0)
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.has_explicit_headers is False
    assert analysis.headers == ("Column 1", "Column 2")
    assert len(analysis.raw_rows) == 4
    assert discovery.promote_row0_as_header(analysis) is analysis


def test_extract_regular_tables_does_not_merge_tables_with_differing_headers():
    from kei_exp.kie.passages import Evidence

    t1 = _make_table_passage("p1_s0", 1, 0, [["Item", "Qty"], ["X", "1"]])
    t2 = _make_table_passage("p2_s0", 2, 0, [["Account", "Balance"], ["ACC1", "50"], ["ACC2", "75"]])
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    # t2 (3 rows) is selected alone and NEVER merged with t1 (differing column headers).
    assert analysis.headers == ("Account", "Balance")
    assert tuple(p.id for p in analysis.table_passages) == ("p2_s0",)
    assert len(analysis.raw_rows) == 2


def test_extract_regular_tables_does_not_promote_duplicate_nonnumeric_data_rows_acme_roma():
    from kei_exp.kie.passages import Evidence

    # Two headerless pages that both start with the exact same non-numeric data row ("Acme", "Roma")
    # must NOT promote row 0 to header and drop either row!
    t1 = _make_table_passage("p1_s0", 1, 0, [["Acme", "Roma"], ["Beta", "Milan"]], header_rows=0)
    t2 = _make_table_passage("p2_s0", 2, 0, [["Acme", "Roma"], ["Gamma", "Turin"]], header_rows=0)
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.has_explicit_headers is False
    assert analysis.headers == ("Column 1", "Column 2")
    assert [[c.text for c in r.cells] for r in analysis.raw_rows] == [
        ["Acme", "Roma"],
        ["Beta", "Milan"],
        ["Acme", "Roma"],
        ["Gamma", "Turin"],
    ]
    assert discovery.promote_row0_as_header(analysis) is analysis


def test_extract_regular_tables_selects_schema_matching_table_over_longest_table():
    from kei_exp.kie.extract.schema import Node
    from kei_exp.kie.passages import Evidence

    t1 = _make_table_passage("p1_s0", 1, 0, [["Item", "Qty"], ["Bolt", "5"]])
    t2 = _make_table_passage("p1_s1", 1, 1, [
        ["Account", "Balance"],
        ["ACC1", "50"],
        ["ACC2", "75"],
        ["ACC3", "100"],
    ])
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=1, passages=(t1, t2))
    item_schema = [Node(id="i", name="item", type="string"), Node(id="q", name="qty", type="integer")]
    analysis = discovery.extract_regular_tables(ev, schema_nodes=item_schema)
    assert analysis is not None
    assert analysis.headers == ("Item", "Qty")
    assert tuple(p.id for p in analysis.table_passages) == ("p1_s0",)
    assert len(analysis.raw_rows) == 1


def test_extract_regular_tables_does_not_promote_duplicate_uppercase_rossi_mario():
    from kei_exp.kie.passages import Evidence

    t1 = _make_table_passage("p1_s0", 1, 0, [["ROSSI", "MARIO"], ["BIANCHI", "LUCA"]], header_rows=0)
    t2 = _make_table_passage("p2_s0", 2, 0, [["ROSSI", "MARIO"], ["VERDI", "PAOLO"]], header_rows=0)
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.has_explicit_headers is False
    assert analysis.headers == ("Column 1", "Column 2")
    assert [[c.text for c in r.cells] for r in analysis.raw_rows] == [
        ["ROSSI", "MARIO"],
        ["BIANCHI", "LUCA"],
        ["ROSSI", "MARIO"],
        ["VERDI", "PAOLO"],
    ]
    assert discovery.promote_row0_as_header(analysis) is analysis


def test_extract_regular_table_groups_selects_all_schema_compatible_tables():
    from kei_exp.kie.extract.schema import Node
    from kei_exp.kie.passages import Evidence

    t1 = _make_table_passage("p1_s0", 1, 0, [["ID", "Amount"], ["A1", "10"]])
    t2 = _make_table_passage("p1_s1", 1, 1, [["Tax", "Code"], ["5%", "X"]])
    t3 = _make_table_passage("p2_s0", 2, 0, [["ID", "Amount", "Note"], ["B1", "20", "ok"]])
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2, t3))
    nodes = [
        Node(id="id", name="id", type="string"),
        Node(id="amt", name="amount", type="number"),
        Node(id="nt", name="note", type="string"),
    ]
    groups = discovery.extract_regular_table_groups(ev, schema_nodes=nodes)
    assert len(groups) == 2
    assert [tuple(p.id for p in g.table_passages) for g in groups] == [("p1_s0",), ("p2_s0",)]
    assert groups[0].headers == ("ID", "Amount")
    assert groups[1].headers == ("ID", "Amount", "Note")


def test_extract_regular_tables_does_not_promote_acme_new_york_city():
    from kei_exp.kie.passages import Evidence

    t1 = _make_table_passage("p1_s0", 1, 0, [["Acme", "New York City"], ["Beta", "Milan"]], header_rows=0)
    t2 = _make_table_passage("p2_s0", 2, 0, [["Acme", "New York City"], ["Gamma", "Turin"]], header_rows=0)
    ev = Evidence(run_id="r1", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.has_explicit_headers is False
    assert analysis.headers == ("Column 1", "Column 2")
    assert [[c.text for c in r.cells] for r in analysis.raw_rows] == [
        ["Acme", "New York City"],
        ["Beta", "Milan"],
        ["Acme", "New York City"],
        ["Gamma", "Turin"],
    ]
    assert discovery.promote_row0_as_header(analysis) is analysis


def test_extract_regular_tables_does_not_stitch_across_dropped_text_and_detects_interruption():
    from kei_exp.kie.extract.schema import Node
    from kei_exp.kie.passages import Evidence, Passage

    schema = [
        Node(id="id", name="item_id", type="string"),
        Node(id="desc", name="description", type="string"),
        Node(id="u", name="units", type="integer"),
    ]
    t1 = _make_table_passage("p1_s9", 1, 9, [
        ["Item ID", "Description", "Units", "Net Value", "Tax %", "Batch"],
        ["RC-0014", "Component Spec 14", "12", "50.00", "10.0", "R-BATCH-2"],
    ])
    for dropped_label in ("Text", "PageFooter"):
        # Docling emitted bottom row RC-0015 on page 1 as separate non-table segments (sometimes mislabeled PageFooter)
        dropped = tuple(
            Passage(id=f"p1_s{10 + i}", page=1, index=10 + i, text=txt, label=dropped_label,
                    bbox_pt=(10.0, 230.0, 400.0, 245.0), extent="block")
            for i, txt in enumerate(("RC-0015", "Component Spec 15 Part-A", "24", "70.50", "10.0", "R-BATCH-2"))
        )
        t2 = _make_table_passage("p2_s0", 2, 0, [
            ["Item ID", "Description", "Units", "Net Value", "Tax %", "Batch"],
            ["", "Continued Part-B", "", "", "", ""],
            ["RC-0016", "Component Spec 16", "8", "30.00", "5.0", "R-BATCH-2"],
        ])
        ev_split = Evidence(
            run_id="r-split", generation="g1", digest="d1", source_name="f4.pdf", page_count=2,
            passages=(t1, *dropped, t2),
        )
        groups_schema = discovery.extract_regular_table_groups(ev_split, schema_nodes=schema)
        assert [tuple(p.id for p in g.table_passages) for g in groups_schema] == [("p1_s9",), ("p2_s0",)]
        groups_unscoped = discovery.extract_regular_table_groups(ev_split)
        assert [tuple(p.id for p in g.table_passages) for g in groups_unscoped] == [("p2_s0",)]
        assert discovery.has_interrupted_regular_tables(ev_split, groups_schema, schema_nodes=schema) is True
        assert discovery.has_interrupted_regular_tables(ev_split) is True

    # Furniture (repeated Confidential / Page X of Y), folios, and clean SectionHeaders must NOT trigger false decline!
    footer_p1 = Passage(id="p1_s10", page=1, index=10, text="Page 1 of 2", label="PageFooter",
                        bbox_pt=(10.0, 760.0, 200.0, 775.0), extent="block")
    rep_conf_p1 = Passage(id="p1_s11", page=1, index=11, text="Confidential", label="PageFooter",
                          bbox_pt=(10.0, 776.0, 200.0, 788.0), extent="block")
    rep_conf_p2 = Passage(id="p2_s2", page=2, index=2, text="Confidential", label="PageFooter",
                          bbox_pt=(10.0, 776.0, 200.0, 788.0), extent="block")
    t2_cont_with_rep_footer = _make_table_passage("p2_s0", 2, 0, [
        ["Item ID", "Description", "Units", "Net Value", "Tax %", "Batch"],
        ["", "Continued Part-B", "", "", "", ""],
        ["RC-0016", "Component Spec 16", "8", "30.00", "5.0", "R-BATCH-2"],
    ])
    ev_rep_footer = Evidence(
        run_id="r-rep", generation="g1", digest="d1", source_name="rep.pdf", page_count=2,
        passages=(t1, footer_p1, rep_conf_p1, t2_cont_with_rep_footer, rep_conf_p2),
    )
    rep_groups = discovery.extract_regular_table_groups(ev_rep_footer, schema_nodes=schema)
    assert [tuple(p.id for p in g.table_passages) for g in rep_groups] == [("p1_s9", "p2_s0")]
    assert discovery.has_interrupted_regular_tables(ev_rep_footer, rep_groups, schema_nodes=schema) is False

    heading = Passage(id="p2_s0", page=2, index=0, text="Part 2 Schedule", label="SectionHeader",
                      bbox_pt=(10.0, 30.0, 200.0, 45.0), extent="block")
    t2_clean = _make_table_passage("p2_s1", 2, 1, [
        ["Item ID", "Description", "Units", "Net Value", "Tax %", "Batch"],
        ["RC-0016", "Component Spec 16", "8", "30.00", "5.0", "R-BATCH-2"],
    ])
    ev_clean_heading = Evidence(
        run_id="r-hdr", generation="g1", digest="d1", source_name="clean.pdf", page_count=2,
        passages=(t1, footer_p1, heading, t2_clean),
    )
    clean_groups = discovery.extract_regular_table_groups(ev_clean_heading, schema_nodes=schema)
    assert [tuple(p.id for p in g.table_passages) for g in clean_groups] == [("p1_s9",), ("p2_s1",)]
    assert discovery.has_interrupted_regular_tables(ev_clean_heading, clean_groups, schema_nodes=schema) is False


def test_extract_regular_tables_does_not_promote_acme_active_single_vocab_match():
    from kei_exp.kie.passages import Evidence

    # Only 1 cell ("Active") matches _HEADER_VOCAB across 2 headerless pages -> must NOT promote "Acme | Active" to header!
    t1 = _make_table_passage("p1_s0", 1, 0, [["Acme", "Active"], ["Beta", "Inactive"]], header_rows=0)
    t2 = _make_table_passage("p2_s0", 2, 0, [["Acme", "Active"], ["Gamma", "Pending"]], header_rows=0)
    ev = Evidence(run_id="r-act", generation="g1", digest="d1", source_name="a.pdf", page_count=2, passages=(t1, t2))
    analysis = discovery.extract_regular_tables(ev)
    assert analysis is not None
    assert analysis.has_explicit_headers is False
    assert [[c.text for c in r.cells] for r in analysis.raw_rows] == [
        ["Acme", "Active"],
        ["Beta", "Inactive"],
        ["Acme", "Active"],
        ["Gamma", "Pending"],
    ]


def test_round6_headerless_all_text_continuation_page_merges_and_surfaces_excluded_tables():
    from kei_exp.kie.extract.schema import Node
    from kei_exp.kie.passages import Evidence

    # Page 1 has explicit column headers; Page 2 has NO header roles and row 0 is an all-text data row.
    # It MUST merge cleanly with Page 1 rather than splitting and dropping Page 2 rows!
    t1 = _make_table_passage("p1_s0", 1, 0, [
        ["Company", "Description", "Region"],
        ["Acme Ltd", "Custom stainless bracket", "North"],
    ], header_rows=1)
    t2 = _make_table_passage("p2_s0", 2, 0, [
        ["Beta Inc", "Heavy alloy mounting plate", "South"],
        ["Gamma Co", "Precision brass flange", "East"],
    ], header_rows=0)
    ev_cont = Evidence(run_id="r-alltxt", generation="g1", digest="d1", source_name="t.pdf", page_count=2, passages=(t1, t2))
    schema = [Node(id="c", name="company", type="string"), Node(id="d", name="description", type="string")]
    groups = discovery.extract_regular_table_groups(ev_cont, schema_nodes=schema)
    assert len(groups) == 1
    assert [tuple(p.id for p in g.table_passages) for g in groups] == [("p1_s0", "p2_s0")]
    assert len(groups[0].raw_rows) == 3

    # Excluded non-empty candidate table passages are surfaced via `excluded_tables` on RegularTableAnalysis
    t_other = _make_table_passage("p2_s1", 2, 1, [["Tax", "Code"], ["5%", "X"]], header_rows=1)
    ev_excl = Evidence(run_id="r-ex", generation="g1", digest="d1", source_name="ex.pdf", page_count=2,
                       passages=(t1, t2, t_other))
    groups_ex = discovery.extract_regular_table_groups(ev_excl, schema_nodes=schema)
    assert len(groups_ex) == 1
    assert groups_ex[0].excluded_tables == ("p2_s1",)
