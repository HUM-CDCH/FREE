"""Independent checks for the Catalog benchmark. No sockets, model, database or external PDFs."""

import copy
import json
import socket
import sys
from dataclasses import replace
from unittest.mock import patch

import pytest

from experiments.catalog_quality import cases, run
from experiments.catalog_quality.__main__ import main
from experiments.catalog_quality.score import identity, report, score
from kei_exp.kie.vision.reply import checkpoint_text


def test_replay_drives_reader_offline_and_keeps_stress_groups_separate(monkeypatch, capsys):
    def offline(*args, **kwargs):
        pytest.fail("unexpected network activity")

    monkeypatch.setattr(socket, "create_connection", offline)
    monkeypatch.setattr(socket.socket, "connect", offline)
    monkeypatch.setattr(sys, "argv", ["catalog_quality"])
    main()
    output = capsys.readouterr()
    assert output.err == ""
    data = json.loads(output.out)
    assert data["mode"] == "scripted_replay"
    assert "ocr" not in data
    assert all(type(count) is int for group in data.values() if isinstance(group, dict)
               for count in group["counts"].values())
    core = data["core"]["counts"]
    assert core["documents"] == core["coverage_correct"] == 5
    assert core["empty"] == core["empty_correct"] == 1
    assert core["paired"] == core["expected_records"] == 8
    assert core["correct_conflicts"] == core["predicted_conflicts"] == 2
    assert core["matched_document_cells"] == 1
    assert core["matched"] == core["expected_cells"] == core["predicted_cells"] == 28
    assert core["grounded"] == 28 and core["duplicate_records"] == 0
    fragments = data["fragments"]["counts"]
    assert fragments["exact_records"] == fragments["paired"] == fragments["predicted_records"] == 3
    assert fragments["page"] == fragments["matched"] == fragments["expected_cells"] == 8

    dense = data["dense"]["counts"]
    assert dense["calls"] == 4 and dense["continuations"] == 3
    assert dense["paired"] == dense["exact_records"] == 128
    assert dense["grounded"] == dense["expected_cells"] == dense["predicted_cells"] == 384
    numeric = data["numeric"]["counts"]
    assert numeric["exact_records"] == 128 and numeric["continuations"] == 3
    assert numeric["grounded"] == numeric["expected_cells"] == 384 and not numeric["wrong_box"]
    partial = data["partial"]["counts"]
    assert partial["coverage_correct"] == partial["incomplete_pages"] == partial["read_pages"] == 1
    assert partial["missing_records"] == 2 and partial["missing_cells"] == 6
    legacy = data["legacy_export"]
    assert "grounded_f1" not in legacy
    assert legacy["counts"]["duplicate_records"] == 1
    assert legacy["counts"]["duplicate_cells"] == 11
    reference = data["reference"]["counts"]
    assert legacy["counts"]["expected_cells"] == reference["matched"] == 71
    assert legacy["counts"]["expected_records"] == reference["paired"] == 6
    assert reference["coverage_correct"] == 2


def test_dense_repeated_cells_keep_their_own_row_across_page_only_continuations():
    rows = [cases.row(f"K{i:03}", "Blue agate", 1904) for i in range(128)]
    case = cases.table(rows, [list(enumerate(rows))], dense=True)
    cited = run.extract(case)
    for i, (pages, stage, reply) in enumerate(case.replies):
        envelope = json.loads(reply.text)
        envelope["refs"] = [ref[:2] for ref in envelope["refs"]]
        case.replies[i] = (pages, stage, replace(reply, text=json.dumps(envelope)))
    result = run.extract(case)
    counts = score(case, result.records, {}, result)
    assert counts["grounded"] == counts["expected_cells"] == 384
    assert result.records == rows and result.links == cited.links
    # Equal highlights do not overwrite the original citations used for durable identity.
    assert result.record_scopes == {i: {"page": 1, "line": 1, "row": i} for i in range(len(rows))}
    assert cited.record_scopes == {i: {"page": 1, "line": i + 2, "row": 0} for i in range(len(rows))}


def test_one_to_one_pairing_preserves_the_best_whole_copy():
    case = next(cases.core())
    first, second, third, fourth = case.records
    rows = [dict(first, title=None), dict(first, year=None), second, fourth, cases.row("X8", "Opal", 2010)]
    counts = score(case, rows, {})
    assert counts["paired"] == 3 and counts["exact_records"] == 2
    assert counts["duplicate_records"] == counts["spurious_records"] == counts["missing_records"] == 1
    assert counts["matched"] == 6 and counts["missing_cells"] == 4
    assert counts["spurious_cells"] == 3 and counts["duplicate_cells"] == 2
    assert report(counts)["record_f1"] == round(6 / 9, 6)
    assert score(case, [*rows, first], {})["exact_records"] == 3
    assert score(case, list(reversed(case.records)), {})["matched"] == 10
    swapped = [dict(first, year=third["year"]), second, dict(third, year=first["year"]), fourth]
    assert score(case, swapped, {})["misassigned_cells"] == 2
    assert identity(first) != identity(second)
    assert identity({"record_id": "Ａ-01"}) == identity({"record_id": " a-01 "})
    assert identity({"record_id": "A-01"}) != identity({"record_id": "A01"})


def test_unnumbered_pairing_normalizes_titles_without_relaxing_value_scores():
    rows = [cases.row(None, "Straße A-01", 1910)]
    case = cases.Case(b"", None, rows, 1)
    alternate = cases.row(None, "  ＳＴＲＡＳＳＥ   a-01 ", 1910)
    counts = score(case, [alternate], {})
    assert counts["paired"] == 1 and counts["matched"] == 1 and not counts["exact_records"]
    assert identity({"title": "   "}) is None
    assert identity({"title": "Strasse A01"}) != identity(rows[0])
    assert identity({"record_id": "Strasse A-01"}) != identity(rows[0])
    with pytest.raises(ValueError, match="ambiguous gold identity"):
        score(replace(case, records=[*rows, alternate]), [], {})


def test_nonblank_symbol_ids_remain_distinct():
    rows = [cases.row(key, "Amber", 1910) for key in ("#", "*")]
    case = cases.table(rows, [list(enumerate(rows))])
    assert score(case, rows[::-1], {})["exact_records"] == 2
    assert identity({"record_id": "  "}) is None
    assert identity({"record_id": "＃"}) == identity(rows[0])


@pytest.mark.parametrize("same_page", [True, False])
def test_same_sample_twice_has_two_independent_reference_positions(same_page):
    sample = ("S1", [12, 12])
    first = cases.row("K1", "Jade", 1904, sample)
    pages = [[(0, first), (0, first)]] if same_page else [[(0, first)], [(0, first)]]
    case = cases.table([cases.row("K1", "Jade", 1904, sample, sample)], pages)
    positions = [case.locations[0, "observations", i, "sample_id"] for i in range(2)]
    assert len(positions[0]) == len(positions[1]) == 1 and positions[0] != positions[1]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["expected_cells"] == 9


def test_nested_members_preserve_owner_type_multiplicity_and_evidence_path():
    case = list(cases.core())[2]
    done = run.extract(case)
    before = score(case, done.records, {}, done)
    assert before["matched"] == 9
    observations = done.records[0]["observations"]
    observations.reverse()
    counts = score(case, done.records, {}, done)
    assert counts["matched"] == 9 and counts["wrong_page"] > 0
    observations[0]["counts"].append(14)
    assert score(case, done.records, {})["duplicate_cells"] == 1
    observations[0]["counts"] = [12, 16]
    assert score(case, done.records, {})["misassigned_cells"] == 1
    observations[0]["counts"] = ["14", 16]
    assert score(case, done.records, {})["spurious_cells"] == 1


def test_duplicate_text_on_the_right_page_but_wrong_row_never_grounds_a_cell():
    case = next(cases.core())
    done = run.extract(case)
    assert score(case, done.records, {}, done)["grounded"] == 10
    first = next(link for link in done.links if link["path"] == ["records", 0, "title"])
    other = next(link for link in done.links if link["path"] == ["records", 1, "title"])
    assert first["text"] == other["text"] and first["page"] == other["page"]
    first["boxes_pt"] = other["boxes_pt"]
    counts = score(case, done.records, {}, done)
    assert counts["matched"] == counts["page"] == 10
    assert counts["wrong_box"] == 1 and counts["grounded"] == 9
    first["page"] = 2
    assert score(case, done.records, {}, done)["wrong_page"] == 1
    first["page"] = 1
    first.pop("boxes_pt")
    first.update(text="", support="supporting")
    assert score(case, done.records, {}, done)["page_only"] == 1
    done.links.append(dict(other, path=first["path"]))
    for _ in range(2):
        counts = score(case, done.records, {}, done)
        assert counts["grounded"] == 9 and counts["wrong_box"] == 1 and counts["page_only"] == 0
        done.links.reverse()


def test_disagreement_requires_null_correct_typed_readings_and_their_pages():
    case = list(cases.core())[3]
    done = run.extract(case)
    assert score(case, done.records, {}, done)["correct_conflicts"] == 1
    for changes in ({"segments": ["p2"]}, {"value": "1901"}):
        altered = copy.deepcopy(done)
        altered.disagreements[0]["alternatives"][0].update(changes)
        assert score(case, altered.records, {}, altered)["correct_conflicts"] == 0
    done.records[0]["year"] = 1901
    assert score(case, done.records, {}, done)["correct_conflicts"] == 0
    partial = next(cases.partial())
    done = run.extract(partial)
    assert done.records[0]["year"] is None
    done.completeness["processing"] = True
    assert score(partial, done.records, {}, done)["coverage_correct"] == 0


@pytest.mark.parametrize("port", [None, 0, 65536, "host", True])
def test_local_destination_needs_an_explicit_numeric_port(port):
    with pytest.raises(ValueError):
        run.LocalServer(port, "test")


@pytest.mark.parametrize("single_page", [False, True])
def test_mocked_loopback_uses_reader_messages_and_images_and_never_follows_redirects(monkeypatch, capsys, single_page):
    monkeypatch.setenv("KEI_NO_DOTENV", "1")
    case = next(cases.core())
    server = run.LocalServer(8123, "test", single_page=single_page)
    replies = [reply for _, _, reply in case.replies] if single_page else [cases.envelope(case.records, [])]
    with patch.object(run, "HTTPConnection") as connection:
        conn = connection.return_value
        response = conn.getresponse.return_value
        response.status = 200
        response.read.side_effect = [
            json.dumps({"choices": [{"message": {"content": reply.text}, "finish_reason": "stop"}]})
            for reply in replies
        ]
        done = run.extract(case, server)
        assert len(done.records) == len(case.records)
        connection.assert_called_with("127.0.0.1", 8123, timeout=1200)
        method, path, body, headers = conn.request.call_args.args
        assert (method, path, headers) == ("POST", "/v1/chat/completions", {"Content-Type": "application/json"})
        payload = json.loads(body)
        assert payload["messages"][1]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
        assert len(payload["messages"][1]["content"]) == (2 if single_page else 3)
        assert payload["response_format"]["type"] == "json_schema"
        response.status = 302
        monkeypatch.setattr(sys, "argv", ["catalog_quality", "--port", "8123", "--model", "secret-marker",
                                          "--suite", "core", "--prompt-only"])
        with pytest.raises(SystemExit) as exc:
            main()
        assert exc.value.code != 0 and conn.request.call_count == len(replies) + 1
        assert "response_format" not in json.loads(conn.request.call_args.args[2])
        result = capsys.readouterr()
        assert result.out == "" and json.loads(result.err) == {"error": "benchmark failed"}


def test_loopback_rejects_changed_image_dimensions_before_connecting():
    case = next(iter(cases.core()))
    doc = run.index_pdf(case.pdf, ocr_words=False)
    server = run.LocalServer(8123, "test")

    def tamper(spec):
        image, *others = spec.image_refs
        changed = replace(image, width_px=image.width_px + 1)
        return server.complete(doc, replace(spec, image_refs=(changed, *others)))

    with patch.object(run, "HTTPConnection", side_effect=AssertionError("unexpected connection")):
        with pytest.raises(ValueError, match="digest mismatch"):
            run.run_vision(doc, case.schema, tamper)


def test_single_page_is_live_only_and_must_be_named_in_the_report(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["catalog_quality", "--single-page"])
    with pytest.raises(SystemExit) as exc:
        main()
    assert exc.value.code != 0 and not capsys.readouterr().out
    with patch.object(run.cases, "core", return_value=[]):
        for single, size in ((True, 1), (False, run.VisionOptions().max_pages_per_window)):
            output = run.benchmark("core", run.LocalServer(8123, "test", single_page=single))
            assert output["max_pages_per_window"] == size
            assert output["prompt_only"] is False


def test_live_scores_exclude_rejected_checkpoints_even_when_some_cells_are_correct():
    case = next(cases.dense())
    # The first row is exact, but a second row omits a required key.
    missing = dict(case.records[1])
    del missing["year"]
    for row in (missing, dict(case.records[1], title="data:image/jpeg;base64,AAAA")):
        text = cases.envelope([case.records[0], row], []).text
        with patch.object(run, "HTTPConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = json.dumps({"choices": [{"message": {"content": text}, "finish_reason": "stop"}]})
            done = run.extract(case, run.LocalServer(8123, "test"))
        counts = score(case, done.records, {}, done)
        assert not done.records and counts["failed_calls"] == counts["incomplete_pages"] == 1
        assert counts["missing_cells"] == counts["expected_cells"] == 384


def test_a_continuation_needs_a_complete_adjacent_page_and_no_conflicting_identity():
    case = next(cases.fragments())
    first, second, third = case.replies
    done = run.extract(case)
    assert done.records == case.records
    assert [s["page"] for s in done.record_scopes.values()] == [1, 2, 3]
    assert [link["page"] for link in done.links if link["path"] == ["records", 0, "year"]] == [2]
    # The model claims a continuation despite an intervening empty page.
    case.replies = [first, ((2,), "extract", cases.envelope([], [])),
                    ((3,), "extract", cases.envelope([case.records[2]], [["records[0]", 3]], continues=True))]
    assert len(run.extract(case).records) == 2
    case.replies = [first, ((2,), "extract", cases.envelope([case.records[1]], [["records[0]", 2]], continues=True)), third]
    assert len(run.extract(case).records) == 3
    case.replies = [((1,), "extract", cases.envelope([{}, case.records[0]], [["records[1]", 1]])), second, third]
    partial = run.extract(case)
    assert partial.incomplete_pages == [1] and len(partial.records) == 4
    assert partial.records[0]["record_id"] == "P1"
    assert partial.records[1]["record_id"] is None


@pytest.mark.parametrize("precise", [True, False])
@pytest.mark.parametrize("swapped", [True, False])
def test_catalog_does_not_take_a_cell_from_a_different_printed_id(precise, swapped):
    rows = [cases.row("J-1", "Agate", 1811), cases.row("J1", "Topaz", 1837)]
    case = cases.table(rows, [list(enumerate(rows))])
    refs = [[f"records[{i}]", 1, i + 2, i + 2] if precise else [f"records[{i}]", 1] for i in range(2)]
    predictions = [dict(rows[0], year=1837), dict(rows[1], year=1811 if swapped else 1837)]
    case.replies = [((1,), "extract", cases.envelope(predictions, refs))]
    done = run.extract(case)
    years = {link["path"][1]: link for link in done.links if link["path"][-1] == "year"}
    assert done.records == predictions
    for i in range(2 if swapped else 1):
        assert years[i]["page"] == 1
        assert not years[i].get("boxes_pt") and years[i]["support"] == "supporting"
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["matched"] == (4 if swapped else 5)
    assert counts["misassigned_cells"] == (2 if swapped else 1)
    assert counts["misassigned_with_box"] == 0
    years[0]["boxes_pt"] = [[10, 10, 15, 15]]
    assert score(case, done.records, {}, done)["misassigned_with_box"] == 1


def test_catalog_printed_ids_outrank_wrong_line_numbers_even_for_identical_values():
    rows = [cases.row(f"K{i}", "Jade", 1904) for i in range(6)]
    case = cases.table(rows, [list(enumerate(rows))])
    # The first returned item belongs to the last row, outside the local search around line 2.
    refs = [[f"records[{i}]", 1, i + 2, i + 2] for i in range(len(rows))]
    case.replies = [((1,), "extract", cases.envelope(rows[::-1], refs))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["matched"] == 18 and counts["wrong_box"] == 0


@pytest.mark.parametrize("kind", ["numeric", "text", "headers"])
def test_catalog_identifiers_are_cells_in_their_own_column(kind):
    rows = {
        "numeric": [cases.row(1826, "Agate", 1813), cases.row(1813, "Jade", 1826)],
        "text": [cases.row("J1", "J2", 1813), cases.row("J2", "J1", 1826)],
        "headers": [cases.row("Record ID", "Title", 1813), cases.row("Title", "Year", 1826)],
    }[kind]
    case = cases.table(rows, [list(enumerate(rows))])
    if kind == "numeric":
        case.schema.identity_node.type = "integer"
    # Cite the header and the other record. The column and the ID still identify each cell.
    case.replies = [
        ((1,), "extract", cases.envelope(rows[1:], [["records[0]", 1, 1, 1]], cursor="more")),
        ((1,), "continue", cases.envelope(rows[:1], [["records[0]", 1, 3, 3]])),
    ]
    done = run.extract(case)
    assert score(case, done.records, {}, done)["grounded"] == 6
    field = "year" if kind == "numeric" else "title"
    case.replies = [((1,), "extract", cases.envelope([dict(rows[0], **{field: rows[1][field]})], []))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["misassigned_cells"] == 1 and counts["misassigned_with_box"] == 0
    assert counts["grounded"] == 2


@pytest.mark.parametrize("numbered", [True, False])
def test_an_omitted_row_cannot_supply_a_value_to_the_only_returned_record(numbered):
    rows = [cases.row("K1" if numbered else None, "Blue agate", 1811),
            cases.row("K2" if numbered else None, "Red opal", 1837)]
    case = cases.table(rows, [list(enumerate(rows))])
    prediction = dict(rows[0], year=1837)
    case.replies = [((1,), "extract", cases.envelope([prediction], [["records[0]", 1, 3, 3]]))]
    done = run.extract(case)
    assert done.records == [prediction]
    counts = score(case, done.records, {}, done)
    assert counts["missing_records"] == 1 and counts["grounded"] == 1 + numbered
    assert counts["misassigned_cells"] == 1 and counts["misassigned_with_box"] == 0


def test_a_numbered_record_cannot_take_a_label_from_an_omitted_unnumbered_row():
    rows = [cases.row("A1", "Jasper", 1810), cases.row(None, "Agate", 1810), cases.row(None, "Jade", 1810)]
    case = cases.table(rows, [list(enumerate(rows))])
    predicted = [dict(rows[0], title="Agate"), rows[2]]
    case.replies = [((1,), "extract", cases.envelope(predicted, [["records[0]", 1, 3, 3]]))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["matched"] == 4
    assert counts["misassigned_cells"] == 1 and counts["misassigned_with_box"] == 0


def test_ambiguous_identifier_columns_need_a_header_and_follow_its_position():
    rows = [cases.row(1826, "Agate", 1813), cases.row(1813, "Jade", 1826)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.schema.identity_node.type = "integer"
    case.replies = [((1,), "extract", cases.envelope(rows, [["records[0]", 1], ["records[1]", 1]]))]
    lines = ["1813         1826         Agate", "1826         1813         Jade"]
    case.pdf = cases._pdf([lines], 11)
    done = run.extract(case)
    assert done.records == rows and len(done.links) == 6
    assert all(link["page"] == 1 and not link.get("boxes_pt") for link in done.links)
    case.pdf = cases._pdf([["Anno         ID           Titolo", *lines]], 11)
    done = run.extract(case)
    assert len(done.links) == 6
    for link in done.links:
        _, owner, field = link["path"]
        x, y = link["boxes_pt"][0][:2]
        assert x == pytest.approx(16 + {"year": 0, "record_id": 13, "title": 26}[field] * 6.6, abs=2)
        assert y == pytest.approx(14 * (owner + 3) - 11, abs=4)


@pytest.mark.parametrize("ambiguous", [False, True])
def test_unlabelled_numeric_identifiers_never_fall_back_to_a_footer(ambiguous):
    titles = ["Hex bolt", "Washer", "Gasket", "Cover"]
    amounts = [2, 1, 4, 3] if ambiguous else [2, 2, 1, 1]
    rows = [cases.row(i + 1, title, amounts[i]) for i, title in enumerate(titles)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.schema.identity_node.type = "integer"
    lines = ["Pos.         Description        Qty"]
    lines.extend(f"{i + 1:<13}{title:<19}{amounts[i]}" for i, title in enumerate(titles))
    case.pdf = cases._pdf([[*lines, "Gasket supplied loose, see sheet 4"]], 11)
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert done.records == rows and len(done.links) == 12
    assert not counts["wrong_box"] and counts["grounded"] == (0 if ambiguous else 12)
    assert all(link["page"] == 1 for link in done.links)


@pytest.mark.parametrize("refs", [[], [["records[0]", 1, 5], ["records[1]", 1, 5]]])
def test_printed_id_beats_an_omitted_row_even_without_a_matching_id_heading(refs):
    rows = [cases.row(1, "Agate", 1904), cases.row(2, "Opal", 1911),
            cases.row(3, "Quartz", 1904), cases.row(4, "Agate", 1904)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Title              Year")
    case.schema.identity_node.type = "integer"
    case.replies = [((1,), "extract", cases.envelope(rows[:2], refs))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == 6 and not counts["wrong_box"]


@pytest.mark.parametrize("refs", [
    [],
    [["records[0]", 2, 2], ["records[1]", 1, 2]],
    [[f"records[{i}].{field}", 2 - i, 2] for i in range(2) for field in ("title", "year", "record_id")],
])
def test_unique_printed_id_recovers_missing_or_swapped_pages_within_a_window(refs):
    rows = [cases.row("A1", "Jade", 1904), cases.row("B1", "Jade", 1904)]
    case = cases.table(rows, [[(0, rows[0])], [(1, rows[1])]])
    case.window_size = 2
    case.replies = [((1, 2), "extract", cases.envelope(rows, refs))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == 6 and not counts["wrong_page"] and not counts["wrong_box"]
    assert done.record_scopes[0]["page"] == (2 if refs else 1)


def test_missing_citation_does_not_choose_between_repeated_ids_on_different_pages():
    row = cases.row("A1", "Jade", 1904)
    case = cases.table([row], [[(0, row)], [(0, row)]])
    case.window_size = 2
    case.replies = [((1, 2), "extract", cases.envelope([row], []))]
    assert not run.extract(case).links


def test_missing_label_cannot_veto_a_unique_name_in_another_column():
    rows = [cases.row("K1", "Quartz", 1900), cases.row("K2", "Quartz", 1910),
            cases.row("K3", "Agate", 1920), cases.row("K4", "Jade", 1910)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.schema.identity_node.record_identity = None
    predicted = [rows[0], dict(rows[1], record_id=None), rows[2], dict(rows[3], record_id=None)]
    case.replies = [((1,), "extract", cases.envelope(predicted, []))]
    done = run.extract(case)
    for link in done.links:
        _, i, field = link["path"]
        if link.get("boxes_pt"):
            _, y0, _, y1 = case.locations[i, field][0][1]
            assert y0 < sum(link["boxes_pt"][0][1::2]) / 2 < y1
    assert any(link["text"] == "Jade" for link in done.links)


def test_anonymous_row_with_a_quantity_equal_to_an_id_does_not_borrow_omitted_values():
    rows = [cases.row("1", "Plate", 4), cases.row("2", "Spring", 10), cases.row("3", "Washer", 4),
            cases.row("4", "Clamp", 12), cases.row("5", "Plate", 4)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Description        Qty")
    predicted = [*rows[:2], dict(rows[2], record_id=None), rows[3]]
    case.replies = [((1,), "extract", cases.envelope(predicted, []))]
    done = run.extract(case)
    year = next(link for link in done.links if link["path"] == ["records", 2, "year"])
    assert done.records == predicted
    _, y0, _, y1 = case.locations[2, "year"][0][1]
    assert y0 < sum(year["boxes_pt"][0][1::2]) / 2 < y1


def test_repeated_anonymous_labels_require_corroborating_cells_on_the_same_row():
    rows = [cases.row("A", "Amber", 1904), cases.row("B", "Opal", 1905),
            cases.row("C", "Agate", 1906), cases.row("D", "Agate", 1907)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Description        Qty")
    predicted = [*rows[:2], dict(rows[2], record_id=None), dict(rows[3], record_id=None)]
    case.replies = [((1,), "extract", cases.envelope(predicted, [["records[2]", 1, 5], ["records[3]", 1, 4]]))]
    done = run.extract(case)
    assert done.records == predicted and len(done.links) == 10
    for link in done.links:
        _, i, field = link["path"]
        _, y0, _, y1 = case.locations[i, field][0][1]
        assert y0 < sum(link["boxes_pt"][0][1::2]) / 2 < y1


def test_an_omitted_row_with_one_matching_quantity_cannot_resolve_competing_id_columns():
    rows = [cases.row("1", "Bolt", 4), cases.row("2", "Nut", 3), cases.row("3", "Seal", 1)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Description        Qty")
    predicted = [rows[0], rows[2]]
    refs = [["records[0]", 1, 2, 2], ["records[1]", 1, 4, 4]]
    case.replies = [((1,), "extract", cases.envelope(predicted, refs))]
    done = run.extract(case)
    assert done.records == predicted and len(done.links) == 6
    assert all(link["page"] == 1 and not link.get("boxes_pt") for link in done.links)


def test_missing_references_do_not_turn_an_unrelated_row_into_a_numeric_id_match():
    rows = [cases.row(1, "Amber", 3), cases.row(2, "Quartz", 6), cases.row(3, "Jade", 1),
            cases.row(4, "Quartz", 5), cases.row(5, "Agate", 2), cases.row(6, "Agate", 4)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Description        Qty")
    case.schema.identity_node.type = "integer"
    predicted = [rows[i] for i in (2, 3, 5)]
    case.replies = [((1,), "extract", cases.envelope(predicted, []))]
    done = run.extract(case)
    assert done.records == predicted and len(done.links) == 9
    # Both numeric columns contain 3, 4 and 6. The uncited Agate at 5 is not a fallback.
    assert all(not link.get("boxes_pt") for link in done.links)


def test_anonymous_reply_can_be_corroborated_by_three_distinct_cells_without_headings():
    rows = [cases.row("A", "Jade", 1904), cases.row("B", "Opal", 1904), cases.row("C", "Agate", 1904)]
    case = cases.table(rows, [list(enumerate(rows))], header="Pos.         Description        Qty")
    case.schema.identity_node.record_identity = None
    case.replies = [((1,), "extract", cases.envelope([rows[2]], [["records[0]", 1, 2]]))]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == 3 and not counts["wrong_box"]


@pytest.mark.parametrize("kind", ["object", "array"])
@pytest.mark.parametrize("value", [42, 1892])
def test_nested_record_values_stay_in_the_column_of_their_parent(kind, value):
    year = {"n": value} if kind == "object" else [value]
    rows = [{"record_id": "A01", "year": year, "amount": None}]
    shape = {"children": [{"id": "n", "name": "n", "type": "integer"}]} if kind == "object" else {"itemType": "integer"}
    schema = cases.Schema(recordScope="records", recordDescription="One item per row", schemaNodes=[
        {"id": "key", "name": "record_id", "type": "string", "recordIdentity": True},
        {"id": "year", "name": "year", "type": kind, **shape},
        {"id": "amount", "name": "amount", "type": "integer"},
    ])
    pdf = cases._pdf([["ID       Year       Amount", "A01      1892       42"]], 11)
    case = cases.Case(pdf, schema, rows, 1)
    case.replies = [((1,), "extract", cases.envelope(rows, [["records[0]", 1, 2, 2]]))]
    done = run.extract(case)
    assert done.records == rows
    link = next(link for link in done.links if link["path"][2] == "year")
    assert link["page"] == 1 and bool(link.get("boxes_pt")) == (value == 1892)


def test_repeated_card_labels_are_not_a_table_header():
    rows = [cases.row("K1", "Jasper", 1810), cases.row("K2", "Agate", 1810)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.pdf = cases._pdf([["ID:      K1             ID:      K2",
                            "Title:   Jasper         Title:   Agate",
                            "Year:    1810           Year:    1810"]], 11)
    case.replies = [((1,), "extract", cases.envelope(rows[::-1], []))]
    done = run.extract(case)
    assert len(done.links) == 6
    for link in done.links:
        assert (link["boxes_pt"][0][0] < 160) == (link["path"][1] == 1)


@pytest.mark.parametrize("repeated", [
    [["records[0].title", 1, 2], ["records[0]", 1, 2], ["records[0].title", 1, 2]],
    [["records[0]", 1, 2, 2], ["records[0].title", 1, 2, 2]],
    [{"path": "records[0]", "page": 1, "lines": [2, 2]}, ["records[0].title", 1, 2], ["?", 0]],
    [['["records"][0]', 1, 2], ['records[0]["title"]', 1, 2]],
    [["records[00]", 1, 2], ["records[00].title", 1, 2]],
    [["records[0]", 1, 2]],
    [["records[0]", 1, 2], ["records[0].year", 1, 2]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[9].title", 1, 3]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[0].other", 1, 3]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[0].title.other", 1, 3]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[0].year", 2, 3]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[0].year", 1, 999]],
    [["records[0]", 1, 2], ["records[0].title", 1, 2], ["records[0].year", 1]],
])
def test_equivalent_refs_do_not_duplicate_a_paid_catalog_observation(repeated):
    first = cases.row("K1", "Jade", 1904, ("S1", [12, 12]))
    second = cases.row("K1", "Jade", 1904, ("S2", [14, 16]))
    record = dict(first, observations=first["observations"] + second["observations"])
    case = cases.table([record], [[(0, first), (0, second)]])
    doc = run.index_pdf(case.pdf, ocr_words=False)
    refs = [["records[0]", 1, 2], ["records[0].title", 1, 2]]
    start = cases.envelope([first], refs, cursor="one")
    stalled = cases.envelope([first], repeated, cursor="two")
    finish = cases.envelope([second], [["records[0]", 1, 3]])
    replies = iter([start, stalled, finish])
    saved = {}

    def send(spec):
        if spec.window_id not in saved:
            answer = next(replies)
            text = checkpoint_text(answer.text, answer.finish, spec.stage, spec.response_schema, 1, spec.reply_policy)
            if text is None:
                return run.ModelReply("", error="invalid continuation")
            saved[spec.window_id] = answer
        return saved[spec.window_id]

    partial = run.run_vision(doc, case.schema, send)
    assert partial.records == [first] and partial.incomplete_pages == [1]
    assert list(saved.values()) == [start]
    retried = run.run_vision(doc, case.schema, send)
    assert retried.records == [record] and retried.completeness["processing"]
    assert list(saved.values()) == [start, finish]
    assert score(case, retried.records, {}, retried)["duplicate_cells"] == 0


@pytest.mark.parametrize("metadata", [{}, {"document": None}])
def test_omitting_document_fields_does_not_make_another_copy_of_a_catalog_row(metadata):
    row = cases.row(None, "Agate", 1850)
    case = cases.table([row, row], [[(0, row), (1, row)]], editions=[2026])
    doc = run.index_pdf(case.pdf, ocr_words=False)
    first = cases.envelope([row], [["records[0]", 1, 3], ["document.edition", 1, 1]],
                           {"collection": "Minerals", "edition": 2026}, cursor="one")
    for line in (3, 4):
        second = run.ModelReply(json.dumps({
            "data": {"records": [row], **metadata}, "refs": [["records[0].title", 1, line, line],
                                                              ["records[0].year", 1, line]],
            "cursor": "two", "more": True,
        }))
        replies = iter([first, second, cases.envelope([], [])])

        def send(spec):
            answer = next(replies)
            saved = checkpoint_text(answer.text, answer.finish, spec.stage, spec.response_schema, 1, spec.reply_policy)
            assert (saved is None) == (answer is second and line == 3)
            return answer

        result = run.run_vision(doc, case.schema, send)
        assert result.records == ([row] if line == 3 else [row, row])
        assert result.completeness["processing"] == (line == 4)
        assert result.document_values["edition"] == 2026


@pytest.mark.parametrize("identified", [0, 1, 2])
@pytest.mark.parametrize("swap", [False, True])
def test_anonymous_rows_use_unique_aligned_labels_across_calls_without_joining(identified, swap):
    rows = [cases.row(None, "Blue agate", 1811), cases.row("K1" if identified else None, "Red opal", 1837),
            cases.row("K2" if identified == 2 else None, "Jade", 1811)]
    case = cases.table(rows, [list(enumerate(rows))])
    if not identified:
        case.schema.identity_node.record_identity = None
    predicted = [dict(row) for row in rows]
    if swap:
        predicted[0]["year"], predicted[1]["year"] = predicted[1]["year"], predicted[0]["year"]
    # Both replies cite the wrong lines. The two identical years still have separate owners.
    case.replies = [
        ((1,), "extract", cases.envelope(predicted[2:], [["records[0]", 1, 2, 2]], cursor="more")),
        ((1,), "continue", cases.envelope(predicted[:2], [["records[0]", 1, 4, 4], ["records[1]", 1, 2, 2]])),
    ]
    done = run.extract(case)
    assert done.records == [predicted[2], *predicted[:2]]
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["matched"] == 6 + identified - (2 if swap else 0)
    assert counts["misassigned_cells"] == (2 if swap else 0)
    assert counts["misassigned_with_box"] == counts["wrong_box"] == 0


@pytest.mark.parametrize("layout", ["different_columns", "repeated_cell", "repeated_label", "unverified"])
def test_unreliable_labels_cannot_exclude_a_printed_cell(layout):
    rows = [cases.row(None, "Jasper", 1811), cases.row(None, "Agate", 1837)]
    case = cases.table(rows, [list(enumerate(rows))])
    # These are cards, with each year across from the other card's name.
    lines = ["Jasper       1837", "Agate        1811"]
    if layout == "different_columns":
        lines[1] = "1811         Agate"
    elif layout == "repeated_cell":
        lines.append("Jasper       Item")
    elif layout == "repeated_label":
        rows[1]["title"] = "Jasper"
    else:
        case.schema.record_nodes[1].evidence_policy = "unverified"
    case.pdf = cases._pdf([lines], 11)
    case.replies = [((1,), "extract", cases.envelope(rows, [["records[0].year", 1, 2, 2],
                                                          ["records[1].year", 1, 1, 1]]))]
    done = run.extract(case)
    assert len(done.records) == 2
    assert [link["text"] for link in done.links if link["path"][-1] == "year"] == ["1811", "1837"]


@pytest.mark.parametrize("kind,keys", [("integer", (0, 1)), ("number", (1.25, 1.5)), ("string", ("J 1", "J-1"))])
def test_catalog_row_ownership_includes_a_later_continuation_in_reverse_order(kind, keys):
    rows = [cases.row(keys[0], "Blue agate", 1811), cases.row(keys[1], "Red topaz", 1837)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.schema.identity_node.type = kind
    wrong = dict(rows[1], title=rows[0]["title"])
    case.replies = [
        ((1,), "extract", cases.envelope([wrong], [["records[0]", 1]], cursor="more")),
        ((1,), "continue", cases.envelope([rows[0]], [["records[0]", 1]])),
    ]
    done = run.extract(case)
    counts = score(case, done.records, {}, done)
    assert counts["grounded"] == counts["matched"] == 5
    assert counts["misassigned_cells"] == 1 and counts["misassigned_with_box"] == 0


def test_catalog_filters_every_line_of_a_phrase_but_allows_unlabelled_wraps_and_parallel_cards():
    rows = [cases.row("J1", "Blue agate", 1811), cases.row("J2", "Red topaz", 1837)]
    case = cases.table(rows, [list(enumerate(rows))])
    case.pdf = cases._pdf([["j1           Blue            1811",
                             "             agate",
                             "j2           Red topaz       1837",
                             "J1           J2              Shared"]], 11)

    def title(value):
        case.replies = [((1,), "extract", cases.envelope([dict(rows[0], title=value), rows[1]], []))]
        done = run.extract(case)
        return next(link for link in done.links if link["path"] == ["records", 0, "title"])

    assert len(title("Blue agate")["boxes_pt"]) == 2
    assert not title("agate Red topaz").get("boxes_pt")
    assert title("Shared")["support"] == "literal"


def test_a_repeated_number_cannot_migrate_to_another_record_or_page():
    from kei_exp.kie.vision import ground_document, index_pdf

    doc = index_pdf(cases._pdf([["Count 123"], ["Count 456"]], 11), ocr_words=False)
    links = ground_document(doc, {"records": [{"count": 123}] * 3},
                            [["records[0]", 1], ["records[1]", 1], ["records[2]", 2]], window_pages=[1, 2])
    assert links[0].boxes_pt and links[0].support == "literal"
    assert [link.page for link in links] == [1, 1, 2]
    assert all(not link.boxes_pt and link.support == "supporting" for link in links[1:])


def test_catalog_cells_are_exclusive_across_continuations_but_article_headings_can_be_shared():
    from kei_exp.kie.vision import ground_document, index_pdf
    from kei_exp.kie.vision.ground import BoxGrounder

    doc = index_pdf(cases._pdf([["Year 1886", "One", "Two"]], 11), ocr_words=False)
    data = {"records": [{"year": 1886}]}
    reader = BoxGrounder(doc, catalog=True)
    first, = reader.ground(data, {}, window_pages=[1])
    other, = reader.ground(data, {}, window_pages=[1])
    assert first.boxes_pt and first.support == "literal"
    assert not other.boxes_pt and other.abstention_reason == "already_claimed"
    # A field named "records" in an Article has no special meaning.
    article = BoxGrounder(doc).ground({"records": data["records"] * 2}, {}, window_pages=[1])
    assert [link.boxes_pt for link in article] == [first.boxes_pt] * 2
    shared = ground_document(doc, {"observations": [{"year": 1886}] * 2}, window_pages=[1])
    assert [link.boxes_pt for link in shared] == [first.boxes_pt] * 2


def test_ocr_is_an_opt_in_flag_without_an_engine_argument(monkeypatch, capsys):
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    args = ["catalog_quality", "--suite", "fragments", "--ocr"]
    monkeypatch.setattr(sys, "argv", args)
    with patch.object(run, "index_pdf", wraps=run.index_pdf) as index:
        main()
    assert index.call_args.kwargs == {"ocr_words": True}
    assert json.loads(capsys.readouterr().out)["ocr"] == "rapidocr"

    monkeypatch.setattr(sys, "argv", [*args, "rapidocr"])
    with pytest.raises(SystemExit) as exc:
        main()
    assert exc.value.code == 2
    assert json.loads(capsys.readouterr().err) == {"error": "invalid arguments"}
    with pytest.raises(ValueError, match="boolean"):
        run.benchmark("fragments", ocr="rapidocr")


def test_requested_ocr_never_runs_with_scan_marks_disabled_or_in_desktop(monkeypatch):
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.setenv("FREE_SCAN_MARKS", "0")
    with pytest.raises(ValueError, match="unavailable"):
        run.benchmark("reference", ocr=True)
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    monkeypatch.setenv("FREE_DESKTOP", "1")
    with pytest.raises(ValueError, match="unavailable"):
        run.benchmark("reference", ocr=True)


@pytest.mark.parametrize(("words", "message"), [((), "no OCR words"), (None, "OCR failed")])
def test_requested_ocr_rejects_empty_or_failed_scan_indexes(words, message):
    case, _, _ = list(cases.reference())[1]
    with patch("kei_exp.kie.vision.page_index.read_page_words", return_value=words) as read:
        with pytest.raises(ValueError, match=message):
            run.extract(case, ocr=True)
    assert read.call_count == case.pages


def test_catalog_list_uses_printed_order_only_inside_one_matching_header_and_one_cited_row():
    from kei_exp.kie.vision import ground_document, index_pdf

    def read(header, values, n, *, cite=True):
        doc = index_pdf(cases._pdf([[header, "A     " + values]], 11), ocr_words=False)
        return ground_document(doc, {"records": [{"counts": [2] * n}]},
                               [["records[0]", 1, 2, 2] if cite else ["records[0]", 1]], window_pages=[1])

    for count, values in ((2, "2   2"), (3, "2 2 2")):
        links = read("ID    Counts", values, count)
        assert len(links) == count and all(link.support == "literal" and link.boxes_pt for link in links)
        x = [link.boxes_pt[0][0] for link in links]
        assert x == sorted(set(x))
    for links in (read("ID    Totals", "2   2", 2),
                  read("ID    Counts", "2   2", 2, cite=False),
                  read("ID    Counts", "2   2", 1),
                  read("ID    Counts", "2 2 2", 2),
                  read("ID    Counts    Other", "2       2", 2)):
        assert all(not link.boxes_pt for link in links)

    nested = list(cases.core())[2]
    done = run.extract(nested)
    counts = score(nested, done.records, {}, done)
    assert counts["grounded"] == counts["expected_cells"] == 9
    assert not counts["wrong_box"] and not counts["wrong_page"]


def test_repeated_numeric_columns_keep_their_header_only_across_contiguous_aligned_rows():
    from kei_exp.kie.vision import ground_document, index_pdf

    def read(between):
        lines = ["ID    Counts", "A     1   3", between, "C     2   2"]
        doc = index_pdf(cases._pdf([lines], 11), ocr_words=False)
        return ground_document(doc, {"records": [{"counts": [2, 2]}]}, [["records[0]", 1, 4]],
                               window_pages=[1])

    links = read("B     9   9")
    assert len(links) == 2 and all(link.line_span == (4, 4) and link.boxes_pt for link in links)
    assert links[0].boxes_pt[0][0] < links[1].boxes_pt[0][0]
    for boundary in ("ID    Totals", "X     Red Blue", "B     9 9 9", "B     9       9", "Section"):
        assert all(not link.boxes_pt for link in read(boundary))


def test_catalog_multi_page_instructions_follow_local_list_indices_and_unlabelled_continuations():
    from kei_exp.kie.vision import build_extract_prompt, build_continue_prompt, index_pdf

    for case, instruction in ((list(cases.core())[2], "Do not copy cells between pages"),
                              (next(cases.fragments()), "cite the new cells on their actual page")):
        doc = index_pdf(case.pdf, ocr_words=False)
        first, _ = build_extract_prompt(case.schema, doc, (1, 2))
        again, _ = build_continue_prompt(case.schema, doc, (1, 2), cursor="next",
                                         target_path="records", existing_count=1)
        single, _ = build_extract_prompt(case.schema, doc, (1,))
        assert instruction in first and instruction in again and instruction not in single
