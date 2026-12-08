"""The unified Catalog, end to end with a scripted model: discovery, source accounting, complete windows, evidence,
merging, document fields and the write-once execution and discovery records.

The model answers from the text in its own prompt, as a careful model would: records start at a printed number
(`12.`), a `第3号` label or a `◆` mark; `Kreis`, `Index` and `Vorwort` lines belong to no record. Discovery sees the
whole document only to answer honestly whether its window begins or ends inside a record. The counter counts words, so
budgets are easy to reason about; the chat reports the same count, as an honest server does.
"""
import json
import os
import re
import time
from dataclasses import replace
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
import requests
from pydantic import ValidationError

from kei_exp.kie.extract import discovery, run, unified
from kei_exp.kie.extract.llm import Reply
from kei_exp.kie.extract.models import as_router
from kei_exp.kie.extract.retained import processing_complete
from kei_exp.kie.passages import Evidence, Passage, load
from kei_exp.pagefile import PageTable, TableCell
from tests.helpers import catalogue
from tests.helpers.contracts import FIXTURES
from tests.helpers.extraction import CountingChat, WordCounter

SCHEMA = {"recordDescription": "One entry of a catalogue of finds.", "schemaNodes": [
    {"id": "l", "name": "label", "type": "string", "description": "the printed number or mark"},
    {"id": "s", "name": "site", "type": "string"},
    {"id": "m", "name": "material", "type": "string"},
    {"id": "g", "name": "gilded", "type": "boolean"},
    {"id": "f", "name": "finds", "type": "array", "children": [
        {"id": "fn", "name": "name", "type": "string"}, {"id": "fc", "name": "count", "type": "integer"}]},
    {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
]}
START = re.compile(r"(?<!\S)(\d+[a-z]?\.|第\d+号|◆)(?=\s)")
OTHER = re.compile(r"^(Kreis|Index|Vorwort)\b.*$", re.M)


def passage(pid: str, text: str, *, label: str = "Text", table: PageTable | None = None, status: str = "ok") -> Passage:
    page, index = (int(part) for part in pid[1:].split("_s"))
    return Passage(id=pid, page=page, index=index, text=text, label=label, bbox_pt=(0.0, 0.0, 1.0, 1.0),
                   extent="block", table=table, status=status)


def evidence(*texts: str, withheld: tuple[Passage, ...] = ()) -> Evidence:
    return Evidence(run_id="run-u", generation="g1", digest="d1", source_name="catalogue.pdf", page_count=len(texts),
                    passages=tuple(passage(f"p{n + 1}_s0", text) for n, text in enumerate(texts)), withheld=withheld)


def section(user: str, name: str) -> str:
    match = re.search(rf"### {re.escape(name)}\n(.*?)(?:\n### END {name}|\n\n### |\n\nReturn the JSON)", user, re.S)
    return match[1] if match else ""


def marks(text: str) -> list[tuple[int, str, str | None]]:
    """Record starts and record-free lines in `text`: (position, kind, printed label)."""
    return sorted([(m.start(), "record", m[1]) for m in START.finditer(text)]
                  + [(m.start(), "other", None) for m in OTHER.finditer(text)])


class Model:
    """A careful scripted model; each stage's answer can be replaced by a test."""

    def __init__(self, source: Evidence, *, discovery=None, entry=None, verdict=None, choice="C1", document=None,
                 children=None):
        self.full = "\n".join(each.text for each in source.passages)
        self.discovery, self.entry_fields, self.verdict, self.choice = discovery, entry, verdict, choice
        self.document_fields, self.children = document, children

    def __call__(self, system: str, user: str, schema: dict):
        if system.startswith("You find where records begin"):
            return (self.discovery or self.discover)(user)
        if system.startswith("You list the records printed inside"):
            return (self.children or (lambda _: {"children": []}))(user)
        if system.startswith("You extract structured data from one record"):
            return (self.entry_fields or fields)(section(user, "RECORD"), user, schema)
        if system.startswith("You check values"):
            candidates = re.findall(r"^(C\d+): (\S+) = (.*) \(quoted: (.*)\)$", user, re.M)
            answer = {label: (self.verdict or (lambda *_: "supported"))(
                path, json.loads(value), section(user, "RECORD")) for label, path, value, _ in candidates}
            for label, path in re.findall(r"^(C\d+): (\S+)$", user, re.M):
                record = section(user, "RECORD")
                answer[label] = (self.verdict(path, None, record) if self.verdict else
                                 (self.entry_fields or fields)(record, user, {"properties": {path: None}}).get(path))
            return answer
        if system.startswith("Several "):  # verified, or with a single pass located, candidates
            return {"choice": self.choice}
        if system.startswith("You extract fields that describe"):
            return (self.document_fields or title)(section(user, "SOURCE"))
        raise AssertionError(system)

    def discover(self, user: str) -> dict:
        lines = re.findall(r"^\[(L\d+)(?: heading| table row)?\] (.*)$", section(user, "WINDOW"), re.M)
        places = [[label, kind, printed, *([text[at:at + 12]] if at else [])]
                  for label, text in lines for at, kind, printed in marks(text)]
        first = self.full.find(lines[0][1])
        last = self.full.find(lines[-1][1]) + len(lines[-1][1])
        before = marks(self.full[:first])
        opens = bool(places) and places[0][0] == "L1" and len(places[0]) == 3
        inside_at_end = ([mark[1] for mark in marks(self.full[:last])] or ["other"])[-1] == "record"
        rest = self.full[last:].lstrip()
        return {"places": places,
                "begins_inside_record": not opens and bool(before) and before[-1][1] == "record",
                "ends_inside_record": inside_at_end and bool(rest) and not marks(rest[:40]) or
                (inside_at_end and bool(rest) and marks(rest[:40])[0][0] > 0)}


def candidate(value, quote):
    return {"value": value, "quote": quote}


def fields(record: str, user: str, schema: dict) -> dict:
    """Reads a record like a careful model: its mark, the site after it, `Material:`, `Gilded` and each `Find:`."""
    answer = dict.fromkeys(schema["properties"])
    if mark := START.match(record):
        answer["label"] = candidate(mark[1].rstrip("."), mark[1])
        if site := re.match(r"\S+\s+([^.]+)\.", record):
            answer["site"] = candidate(site[1], site[1])
    if material := re.search(r"Material: (\w+)", record):
        answer["material"] = candidate(material[1], material[0])
    if "Gilded" in record:
        answer["gilded"] = candidate(True, "Gilded")
    shown = "\n".join(section(user, name) for name in ("EARLIER TEXT", "RECORD", "LATER TEXT"))  # items crossing a cut
    finds = [{"name": candidate(m[1], m[1]), "count": candidate(int(m[2]), f"({m[2]})"), unified.ITEM: m[0]}
             for m in re.finditer(r"Find: (\w+) \((\d+)\)", shown)]
    answer["finds"] = finds or None
    return answer


def title(source: str) -> dict:
    found = re.search(r"Title: ([^.\n]+)", source)
    return {"title": candidate(found[1], found[0]) if found else None}


def request(schema=SCHEMA, start_page: int | None = None, **settings) -> run.ExtractRequest:
    return run.ExtractRequest.model_validate({"schema": schema, "options": {
        "strategy": "catalog", "unified": {"defaults": 12, **settings},
        **({"start_page": start_page} if start_page is not None else {})}})


def extract(source: Evidence, model=None, *, schema=SCHEMA, counter=None, run_dir=None,
            start_page: int | None = None, **settings):
    chat = CountingChat(model or Model(source))
    result = unified.extract(run_dir, source, request(schema, start_page, **settings), as_router(chat),
                             counter=counter or WordCounter())
    assert_links_resolve(result)
    return result, chat


def assert_links_resolve(result: dict) -> None:
    """Every evidence link names a populated value of the records, at exactly its path."""
    for link in result["evidence"]:
        value = {"records": result["records"]}
        for step in link["path"]:
            value = value[step] if isinstance(value, dict) or (isinstance(step, int) and step < len(value)) else None
            assert value is not None, link["path"]


def ranges(result: dict, disposition: str) -> list[tuple[str, int, int]]:
    return [(row["segment"], row["start"], row["end"]) for row in result["discovery"]["ledger"]
            if row["disposition"] == disposition]


def text(source: Evidence, row: dict) -> str:
    return next(each.text for each in (*source.passages, *source.withheld)
                if each.id == row["segment"])[row["start"]:row["end"]]


def assert_accounted(source: Evidence, result: dict) -> None:
    """Every nonblank character has exactly one ledger disposition; only White_Space lies outside the ledger."""
    owned: dict[str, list[int]] = {}
    for row in result["discovery"]["ledger"]:
        owned.setdefault(row["segment"], []).extend(range(row["start"], row["end"]))
    for each in (*source.passages, *source.withheld):
        positions = owned.get(each.id, [])
        assert len(positions) == len(set(positions)), each.id
        covered = set(positions)
        blank = [at for at, char in enumerate(each.text) if at not in covered]
        assert all(each.text[at] in discovery.WHITE_SPACE for at in blank), each.id


# --- discovery and accounting ------------------------------------------------------------------------------------

def test_records_sharing_one_line_and_segment_are_distinct_entries():
    source = evidence("Vorwort des Herausgebers.\n12. Adorf. Material: Bronze. 13. Bdorf. Material: Eisen.\n"
                      "14. Cdorf. Material: Gold. Gilded.")
    result, _ = extract(source)
    entries = result["discovery"]["entries"]
    assert [entry["label"] for entry in entries] == ["12.", "13.", "14."]
    assert [text(source, entry["ranges"][0]) for entry in entries] == [
        "12. Adorf. Material: Bronze.", "13. Bdorf. Material: Eisen.", "14. Cdorf. Material: Gold. Gilded."]
    assert [record["material"] for record in result["records"]] == ["Bronze", "Eisen", "Gold"]
    assert ranges(result, "other") == [("p1_s0", 0, 25)]
    assert result["complete"] is True and result["completeness"]["recall"] == "unmeasured"
    assert_accounted(source, result)


def test_unnumbered_and_non_latin_records_use_the_same_method():
    source = evidence("◆ Adorf. Material: Bronze.\n◆ Bdorf. Material: Eisen.", "第3号 北京出土 Material: Jade.")
    result, _ = extract(source)
    assert len(result["records"]) == 3
    assert [entry["label"] for entry in result["discovery"]["entries"]] == ["◆", "◆", "第3号"]
    assert [entry["id"] for entry in result["discovery"]["entries"]] == ["p1_s0@0", "p1_s0@27", "p2_s0@0"]
    assert result["records"][2]["material"] == "Jade"
    assert_accounted(source, result)


def test_the_evidence_of_a_value_in_an_unspaced_script_is_its_exact_span():
    source = evidence("第3号 北京出土的玉器。")

    def entry(record, user, schema):
        return {**dict.fromkeys(schema["properties"]), "site": candidate("北京", "北京出土的玉器")}
    result, _ = extract(source, Model(source, entry=entry))
    (link,) = result["evidence"]
    assert link["path"] == ["records", 0, "site"] and link["support"] == "literal"
    assert link["raw"] == "北京" and link["spans"] == [{"segment": "p1_s0", "start": 4, "end": 6}]


def test_a_record_continues_across_windows_only_on_both_sides_explicit_observations():
    records = [f"{n}. Ort{n}. " + " ".join(["Beschreibung"] * 60) + f" Material: M{n}." for n in range(1, 7)]
    source = evidence("\n".join(sum(([record[:300], record[300:]] for record in records), [])))
    for overlap in (0, 1):
        result, _ = extract(source, overlap=overlap, input_tokens=520, output_tokens=64)
        assert result["processing"]["discovery"]["windows"] > 1
        assert [record["material"] for record in result["records"]] == [f"M{n}" for n in range(1, 7)]
        assert result["completeness"]["boundaries"] is True
        assert_accounted(source, result)


CUT = [f"{n}. Ort{n}. " + " ".join(["Beschreibung"] * 60) + f" Material: M{n}." for n in range(1, 7)]


def test_a_record_cut_by_the_end_of_the_supplied_source_ends_at_the_source_end():
    """An excerpt whose last record continues past it: nothing was left unread, so the boundaries are settled."""
    source = evidence("\n".join(sum(([record[:300], record[300:]] for record in CUT), [])) + "\nund weiter")
    model = Model(source)

    def excerpt(user):
        answer = model.discover(user)
        return {**answer, "ends_inside_record": True} if "und weiter" in section(user, "WINDOW") else answer
    result, _ = extract(source, Model(source, discovery=excerpt), overlap=0, input_tokens=520, output_tokens=64)
    assert result["processing"]["discovery"]["windows"] > 1
    assert result["discovery"]["version"] == discovery.VERSION
    ends = [entry["end"] for entry in result["discovery"]["entries"]]
    assert ends == ["validated"] * 5 + ["source_end"]
    assert result["completeness"]["boundaries"] is True and result["complete"] is True
    assert result["records"][-1]["material"] == "M6"
    assert_accounted(source, result)


def excerpt_ending_inside_a_record(withheld: tuple[Passage, ...]) -> dict:
    source = replace(evidence("\n".join(sum(([record[:300], record[300:]] for record in CUT), []))),
                     withheld=withheld)
    model = Model(source)

    def excerpt(user):
        answer = model.discover(user)
        return {**answer, "ends_inside_record": True} if "Material: M6" in section(user, "WINDOW") else answer
    result, _ = extract(source, Model(source, discovery=excerpt), overlap=0, input_tokens=520, output_tokens=64)
    assert_accounted(source, result)
    return result


def test_a_record_continuing_into_withheld_text_is_unresolved_not_at_the_source_end():
    """Unread text follows the last record: it may continue there, so its end is not settled."""
    result = excerpt_ending_inside_a_record((passage("p1_s1", "unreadable scan", status="failed"),))
    assert [entry["end"] for entry in result["discovery"]["entries"]] == ["validated"] * 5 + ["unresolved"]
    assert result["completeness"]["boundaries"] is False and result["complete"] is False
    assert ranges(result, "withheld") == [("p1_s1", 0, 15)]


def test_only_nonblank_withheld_text_after_the_last_record_unsettles_its_end():
    """A skipped picture has no text to continue the record; withheld text before the last record is not after it."""
    result = excerpt_ending_inside_a_record((passage("p0_s5", "unreadable scan", status="failed"),
                                             passage("p1_s1", " \n", label="Picture", status="skipped")))
    assert [entry["end"] for entry in result["discovery"]["entries"]] == ["validated"] * 5 + ["source_end"]
    assert result["completeness"]["boundaries"] is True
    # Every boundary is settled, yet the scan before the last record was never read: the run is not complete.
    assert result["processing"]["source"]["unread"] == 1
    assert result["completeness"]["processing"] is False and result["complete"] is False


def test_a_middle_window_continuation_the_next_window_denies_stays_unresolved():
    source = evidence("\n".join(sum(([record[:300], record[300:]] for record in CUT), [])))
    model = Model(source)

    def denying(user):
        answer = model.discover(user)
        return {**answer, "begins_inside_record": False} if answer["begins_inside_record"] else answer
    result, _ = extract(source, Model(source, discovery=denying), overlap=0, input_tokens=543, output_tokens=64)
    ends = [entry["end"] for entry in result["discovery"]["entries"]]
    assert "unresolved" in ends and "source_end" not in ends and ends[-1] == "validated"
    assert result["completeness"]["boundaries"] is False and result["complete"] is False
    assert_accounted(source, result)


def test_silence_or_disagreement_at_a_window_boundary_leaves_the_head_unresolved():
    lines = [f"{n}. Ort{n}. " + " ".join(["Text"] * 100) for n in range(1, 4)] + ["more of three " * 33] * 2
    source = evidence("\n".join(lines))
    model = Model(source)

    def unsure(user):
        answer = model.discover(user)
        return {**answer, "begins_inside_record": None} if not answer["places"] else answer
    result, _ = extract(source, Model(source, discovery=unsure), overlap=0, input_tokens=520, output_tokens=64)
    unresolved = ranges(result, "unresolved")
    last = result["discovery"]["ledger"][-1]
    assert unresolved[-1] == (last["segment"], last["start"], last["end"]) and last["end"] == len(source.passages[0].text.rstrip())
    assert "more of three" in text(source, last)
    assert result["discovery"]["entries"][-1]["end"] == "unresolved"
    assert result["completeness"]["boundaries"] is False and result["complete"] is False
    assert_accounted(source, result)


def test_a_failed_discovery_window_never_extends_the_previous_record():
    lines = [f"{n}. Ort{n}. Material: M{n}. " + " ".join(["Text"] * 60) for n in range(1, 7)]
    source = evidence("\n".join(lines))
    model = Model(source)

    def failing(user):
        if "4. Ort4" in section(user, "WINDOW"):
            return Reply('{"places": [', 50, 4096, "length", 0.0)
        return model.discover(user)
    result, _ = extract(source, Model(source, discovery=failing), overlap=0, input_tokens=520, output_tokens=64)
    assert "4. Ort4" in "".join(text(source, row) for row in result["discovery"]["ledger"]
                                if row["disposition"] == "unresolved")
    assert all("Ort4" not in (record["site"] or "") for record in result["records"])
    before = next(entry for entry in result["discovery"]["entries"] if entry["label"] == "3.")
    assert before["end"] == "unresolved"
    assert [record["material"] for record in result["records"]] == ["M1", "M2", "M3", "M5", "M6"]
    assert result["processing"]["discovery"]["failed"] == 1 and result["completeness"]["processing"] is False
    assert result["complete"] is False
    assert_accounted(source, result)


def test_a_cut_off_discovery_reply_is_retried_on_halves():
    lines = [f"{n}. Ort{n}. Material: M{n}." for n in range(1, 9)]
    source = evidence("\n".join(lines))
    model = Model(source)

    def crowded(user):
        shown = re.findall(r"^\[L\d+", section(user, "WINDOW"), re.M)
        return Reply("{", 50, 4096, "length", 0.0) if len(shown) > 2 else model.discover(user)
    result, _ = extract(source, Model(source, discovery=crowded))
    assert [record["material"] for record in result["records"]] == [f"M{n}" for n in range(1, 9)]
    assert result["processing"]["discovery"]["failed"] == 0
    assert any(call["stage"] == "discovery" and not call["ok"] for call in result["calls"])


@pytest.mark.parametrize("by", ["budget", "page", "column"])
def test_a_record_continues_across_columns_and_page_furniture(by):
    source = replace(evidence(""), passages=(
        passage("p1_s0", "Index: running header", label="PageHeader"),
        replace(passage("p1_s1", "1. Ort. Body A had"), crop=1),
        replace(passage("p1_s2", "short hair and"), crop=2),
        passage("p1_s3", "Index: running footer", label="PageFooter"),
        passage("p2_s0", "38", label="PageHeader"),  # a page of furniture alone
        passage("p3_s0", "Index: running header", label="PageHeader"),
        passage("p3_s1", "Material: Stein."),
        passage("p3_s2", "Kreis Süd", label="SectionHeader"),
        passage("p3_s3", "2. Dorf. Material: Holz."),
    ))
    model = Model(replace(source, passages=tuple(each for each in source.passages
                                                 if each.label not in ("PageHeader", "PageFooter"))))

    def ask(record, system, user, schema, calls, issues):
        assert "running" not in user and "38" not in user
        return model.discover(user)
    result = discovery.discover(source, "entry", lambda *_: True, ask, overlap=3, splits=0, by=by)
    first, second = result["entries"]
    assert [row["segment"] for row in first["ranges"]] == ["p1_s1", "p1_s2", "p3_s1"] and first["end"] == "validated"
    assert [row["segment"] for row in second["context"]] == ["p3_s2"]
    assert {row["segment"] for row in result["ledger"] if row["disposition"] == "other"} == {
        "p1_s0", "p1_s3", "p2_s0", "p3_s0", "p3_s2"}
    assert_accounted(source, {"discovery": result})


def test_a_window_line_names_its_layout_kind_while_the_reply_names_its_plain_label():
    source = replace(evidence(""), passages=(
        passage("p1_s0", "Entry 7", label="SectionHeader"),
        passage("p1_s1", "Sheet: 2"),
        passage("p1_s2", "7-1\tCup\n7-2\tBowl", label="Table"),
    ))
    asked = []

    def ask(record, system, user, schema, calls, issues):
        asked.append((system, user, schema))
        return {"places": [["L1", "record", "7"]], "begins_inside_record": False, "ends_inside_record": False}
    result = discovery.discover(source, "one entry", lambda *_: True, ask, overlap=0, splits=0)
    [(system, user, schema)] = asked
    assert section(user, "WINDOW") == \
        "[L1 heading] Entry 7\n[L2] Sheet: 2\n[L3 table row] 7-1\tCup\n[L4 table row] 7-2\tBowl"
    assert "layout kind (heading or table row)" in system
    assert schema["properties"]["places"]["items"]["prefixItems"][0]["enum"] == ["L1", "L2", "L3", "L4"]
    [entry] = result["entries"]
    assert entry["label"] == "7" and {row["segment"] for row in entry["ranges"]} == {"p1_s0", "p1_s1", "p1_s2"}


@pytest.mark.parametrize("by", ["budget", "page", "column"])
@pytest.mark.parametrize(("place", "flags", "entries"), [
    (["L1", "other", None], {}, [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]]),
    (["L1", "record", None], {}, [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]]),
    (["L1", "record", "Stein"], {}, [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]]),
    (["L1", "other", None], {"begins_inside_record": False}, [["p1_s0", "p1_s1"], ["p2_s1"]]),
])
def test_both_edge_flags_outrank_an_unlabelled_place_at_the_page_top(by, place, flags, entries):
    source = replace(evidence(""), passages=(
        replace(passage("p1_s0", "1. Ort. Body A had"), crop=1),
        replace(passage("p1_s1", "short hair and"), crop=2),
        passage("p2_s0", "Material: Stein."),
        passage("p2_s1", "2. Dorf. Material: Holz."),
    ))
    model = Model(source)

    def ask(record, system, user, schema, calls, issues):
        answer = model.discover(user)
        if not section(user, "WINDOW").startswith("[L1] Material"):
            return answer
        assert answer["begins_inside_record"] is True
        return {**answer, "places": [place, *answer["places"]], **flags}

    def page_top(system, user, schema):  # every mode cuts a window at the page top
        return not ("hair" in section(user, "WINDOW") and "Stein" in section(user, "WINDOW"))
    result = discovery.discover(source, "entry", page_top, ask, overlap=3, splits=0, by=by)
    assert result["windows"][-1]["primary"][0]["segment"] == "p2_s0"
    assert [[row["segment"] for row in entry["ranges"]] for entry in result["entries"]] == entries
    assert_accounted(source, {"discovery": result})


@pytest.mark.parametrize("by", ["budget", "page", "column"])
@pytest.mark.parametrize(("opening", "top", "label", "begins", "entries", "ends"), [
    # both flags say the record continues and its own label is reprinted at the page top: one record
    ("Nr. 1", "Nr. 1 (continued). Material: Stein.", "Nr. 1", True,
     [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]], ["validated", "validated"]),
    ("Nr. 1", "NR.  1 (continued). Material: Stein.", "NR.  1", True,
     [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]], ["validated", "validated"]),
    # another printed label there begins a new record and ends the open one cleanly, a longer label included
    ("Nr. 1", "Nr. 7 Hof. Material: Stein.", "Nr. 7", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["validated", "validated", "validated"]),
    ("Nr. 1", "Nr. 11 Hof. Material: Stein.", "Nr. 11", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["validated", "validated", "validated"]),
    # A bare mark may introduce every record; both continuation flags do not give it an identity.
    ("◆", "◆ Hof. Material: Stein.", "◆", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["validated", "validated", "validated"]),
    ("•", "• Hof. Material: Stein.", "•", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["validated", "validated", "validated"]),
    ("—", "— Hof. Material: Stein.", "—", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["validated", "validated", "validated"]),
    # without both flags too, the open record's own label continues it: a record never directly follows itself
    ("Nr. 1", "Nr. 1 (continued). Material: Stein.", "Nr. 1", False,
     [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]], ["validated", "validated"]),
    ("Nr. 1", "Nr. 1 (continued). Material: Stein.", "Nr. 1", None,
     [["p1_s0", "p1_s1", "p2_s0"], ["p2_s1"]], ["validated", "validated"]),
    # without both flags another printed label, and without the open record's own label any, leave it unresolved
    ("Nr. 1", "Nr. 7 Hof. Material: Stein.", "Nr. 7", False,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["unresolved", "validated", "validated"]),
    (None, "Nr. 7 Hof. Material: Stein.", "Nr. 7", True,
     [["p1_s0", "p1_s1"], ["p2_s0"], ["p2_s1"]], ["unresolved", "validated", "validated"]),
])
def test_both_edge_flags_join_the_open_records_own_label_at_the_page_top_and_close_it_at_another(
        by, opening, top, label, begins, entries, ends):
    source = replace(evidence(""), passages=(
        replace(passage("p1_s0", f"{opening or 'Nr. 1'} Ort. Body A had"), crop=1),
        replace(passage("p1_s1", "short hair and"), crop=2),
        passage("p2_s0", top),
        passage("p2_s1", "Nr. 2 Dorf. Material: Holz."),
    ))

    def ask(record, system, user, schema, calls, issues):
        if section(user, "WINDOW").startswith(f"[L1] {opening or 'Nr. 1'} Ort."):
            return {"places": [["L1", "record", opening]], "begins_inside_record": False, "ends_inside_record": True}
        if section(user, "WINDOW").startswith("[L1] short hair"):  # the second column, its own window by column
            return {"places": [], "begins_inside_record": True, "ends_inside_record": True}
        return {"places": [["L1", "record", label], ["L2", "record", "Nr. 2"]], "begins_inside_record": begins,
                "ends_inside_record": False}

    def page_top(system, user, schema):  # every mode cuts a window at the page top
        return not ("hair" in section(user, "WINDOW") and "Stein" in section(user, "WINDOW"))
    result = discovery.discover(source, "entry", page_top, ask, overlap=3, splits=0, by=by)
    assert result["windows"][-1]["primary"][0]["segment"] == "p2_s0" and not result["issues"]
    assert [[row["segment"] for row in entry["ranges"]] for entry in result["entries"]] == entries
    assert [entry["end"] for entry in result["entries"]] == ends
    assert_accounted(source, {"discovery": result})


def labelled(source: Evidence, result: dict) -> list[tuple[str | None, list[str]]]:
    """Each discovered entry as its printed label and the text of its lines."""
    return [(entry["label"], [text(source, row) for row in entry["ranges"]]) for entry in result["entries"]]


def one_window(lines: list[str], places: list[list], *, nearby: bool = False) -> tuple[Evidence, dict]:
    """Discovery over one page read as one window whose reply names `places`."""
    source = evidence("\n".join(lines))

    def ask(record, system, user, schema, calls, issues):
        return {"places": places, "begins_inside_record": False, "ends_inside_record": False}
    result = discovery.discover(source, "entry", lambda *_: True, ask, overlap=0, splits=0,
                                nearby=nearby)
    assert len(result["windows"]) == 1 and all(entry["end"] == "validated" for entry in result["entries"])
    assert_accounted(source, {"discovery": result})
    return source, result


HEADED = ["Grav 4 ends here.", "Grav 5", "Grav 5 fremstod som en smal nedgravning."]


@pytest.mark.parametrize("spot", [
    # Hvissinge page 11 read without captions (6 of 8 identical requests): the heading tagged both at one spot
    [["L2", "other", None, "Grav 5"], ["L2", "record", "Grav 5", "Grav 5"]],
    [["L2", "record", "Grav 5"], ["L2", "other", None]],
    [["L2", "other", "Grav 5"], ["L2", "record", None]],  # the printed label kept from either
])
def test_a_record_and_an_other_place_at_one_spot_begin_a_record_keeping_its_printed_label(spot):
    source, result = one_window(HEADED, [["L1", "record", "Grav 4"], *spot])
    assert labelled(source, result) == [("Grav 4", ["Grav 4 ends here."]),
                                        ("Grav 5", ["Grav 5", "Grav 5 fremstod som en smal nedgravning."])]
    assert {row["disposition"] for row in result["ledger"]} == {"entry"}


def test_a_record_and_an_other_place_at_two_spots_of_one_line_stay_two_places():
    source, result = one_window(["Grav 4 ends here.", "Plan 2. Grav 5 fremstod som en smal nedgravning."],
                                [["L1", "record", "Grav 4"], ["L2", "other", None], ["L2", "record", "Grav 5", "Grav 5"]])
    assert labelled(source, result) == [("Grav 4", ["Grav 4 ends here."]),
                                        ("Grav 5", ["Grav 5 fremstod som en smal nedgravning."])]
    assert [text(source, row) for row in result["ledger"] if row["disposition"] == "other"] == ["Plan 2."]


RESTART = ["Grav 3", "The boat grave had a stone cover.", "Grav 3 består af mange elementer.", "Grav 4", "Small."]


@pytest.mark.parametrize(("label", "between", "entries"), [
    # Hvissinge page 9 in every run: a paragraph of grave 3 opens with its label ("Grav 3 består af")
    ("Grav 3", [], [("Grav 3", RESTART[:3]), ("Grav 4", RESTART[3:])]),
    ("GRAV  3", [], [("Grav 3", RESTART[:3]), ("Grav 4", RESTART[3:])]),
    # record-free text between them keeps its disposition, and the record goes on after it
    ("Grav 3", [["L2", "other", None]], [("Grav 3", [RESTART[0], RESTART[2]]), ("Grav 4", RESTART[3:])]),
])
def test_a_record_start_with_the_label_of_the_record_just_before_it_continues_that_record(label, between, entries):
    source, result = one_window(RESTART, [["L1", "record", "Grav 3"], *between, ["L3", "record", label, label],
                                          ["L4", "record", "Grav 4"]])
    assert labelled(source, result) == entries
    assert [text(source, row) for row in result["ledger"] if row["disposition"] == "other"] == \
        RESTART[1:2] * bool(between)


def test_unresolved_text_between_a_record_and_its_own_label_stays_unresolved():
    source = evidence("\n".join(RESTART))

    def ask(record, system, user, schema, calls, issues):
        return {"places": [["L1", "record", "Grav 3"], ["L2", "other", None, "not in the line"],
                           ["L3", "record", "Grav 3"], ["L4", "record", "Grav 4"]],
                "begins_inside_record": False, "ends_inside_record": False}
    result = discovery.discover(source, "entry", lambda *_: True, ask, overlap=0, splits=0)
    assert labelled(source, result) == [("Grav 3", [RESTART[0], RESTART[2]]), ("Grav 4", RESTART[3:])]
    assert [text(source, row) for row in result["ledger"] if row["disposition"] == "unresolved"] == RESTART[1:2]
    assert [entry["end"] for entry in result["entries"]] == ["validated", "validated"]
    assert_accounted(source, {"discovery": result})


@pytest.mark.parametrize(("lines", "places", "entries"), [
    # another printed label begins another record, a longer one that starts alike included
    (["Grav 3", "Body of three.", "Grav 4", "Body of four."], [["L1", "record", "Grav 3"], ["L3", "record", "Grav 4"]],
     [("Grav 3", ["Grav 3", "Body of three."]), ("Grav 4", ["Grav 4", "Body of four."])]),
    (["Grav 3 a", "Grav 31 b"], [["L1", "record", "Grav 3"], ["L2", "record", "Grav 31"]],
     [("Grav 3", ["Grav 3 a"]), ("Grav 31", ["Grav 31 b"])]),
    # a missing label never matches, on either side
    (RESTART, [["L1", "record", None], ["L3", "record", "Grav 3"], ["L4", "record", "Grav 4"]],
     [(None, RESTART[:2]), ("Grav 3", RESTART[2:3]), ("Grav 4", RESTART[3:])]),
    (RESTART, [["L1", "record", "Grav 3"], ["L3", "record", None], ["L4", "record", "Grav 4"]],
     [("Grav 3", RESTART[:2]), (None, RESTART[2:3]), ("Grav 4", RESTART[3:])]),
    (RESTART, [["L1", "record", None], ["L3", "record", None], ["L4", "record", "Grav 4"]],
     [(None, RESTART[:2]), (None, RESTART[2:3]), ("Grav 4", RESTART[3:])]),
    # nor does a bare mark, which every record may carry
    (["◆ Adorf.", "◆ Bdorf."], [["L1", "record", "◆"], ["L2", "record", "◆"]], [("◆", ["◆ Adorf."]), ("◆", ["◆ Bdorf."])]),
    # only the record just before it: one between them, unlabelled or with another label, keeps them apart
    (RESTART, [["L1", "record", "Grav 3"], ["L2", "record", None], ["L3", "record", "Grav 3"], ["L4", "record", "Grav 4"]],
     [("Grav 3", RESTART[:1]), (None, RESTART[1:2]), ("Grav 3", RESTART[2:3]), ("Grav 4", RESTART[3:])]),
    # numbering restarted after other records, with or without a heading between the series, stays apart
    (["Grav 1", "Grav 2", "Anden serie", "Grav 1", "Grav 2"],
     [["L1", "record", "Grav 1"], ["L2", "record", "Grav 2"], ["L3", "other", None], ["L4", "record", "Grav 1"],
      ["L5", "record", "Grav 2"]],
     [("Grav 1", ["Grav 1"]), ("Grav 2", ["Grav 2"]), ("Grav 1", ["Grav 1"]), ("Grav 2", ["Grav 2"])]),
    (["Grav 1", "Grav 2", "Grav 1", "Grav 2"],
     [["L1", "record", "Grav 1"], ["L2", "record", "Grav 2"], ["L3", "record", "Grav 1"], ["L4", "record", "Grav 2"]],
     [("Grav 1", ["Grav 1"]), ("Grav 2", ["Grav 2"]), ("Grav 1", ["Grav 1"]), ("Grav 2", ["Grav 2"])]),
])
def test_a_record_start_continues_no_record_but_the_one_just_before_it_with_its_own_named_label(lines, places, entries):
    source, result = one_window(lines, places)
    assert labelled(source, result) == entries


CONTINUED = ("Grav 3\nThe boat grave had", "a stone cover.\nGrav 3 består af mange elementer.\nGrav 4\nSmall.")


@pytest.mark.parametrize("by", ["budget", "page"])
@pytest.mark.parametrize(("top", "begins", "head"), [
    # both flags carry grave 3 onto the next page, so the page top is grave 3's text
    (None, True, "entry"), (["L1", "other", None], True, "entry"), (["L1", "record", None], True, "entry"),
    # the flags disagree or say nothing (Hvissinge pages 8 to 9 in four runs): the page top stays unresolved, and
    # grave 3 goes on at its own label after it
    (None, False, "unresolved"), (None, None, "unresolved"),
])
def test_a_record_continues_at_its_own_label_on_the_next_page_whatever_its_page_top(by, top, begins, head):
    """Hvissinge page 9: grave 3 runs on from page 8, then a paragraph opens with "Grav 3 består af"."""
    source = evidence(*CONTINUED)

    def ask(record, system, user, schema, calls, issues):
        if section(user, "WINDOW").startswith("[L1] Grav 3"):
            return {"places": [["L1", "record", "Grav 3"]], "begins_inside_record": False, "ends_inside_record": True}
        return {"places": [*([top] if top else []), ["L2", "record", "Grav 3"], ["L3", "record", "Grav 4"]],
                "begins_inside_record": begins, "ends_inside_record": False}

    def page_top(system, user, schema):  # every mode cuts a window at the page top
        return not ("had" in section(user, "WINDOW") and "stone" in section(user, "WINDOW"))
    result = discovery.discover(source, "entry", page_top, ask, overlap=3, splits=0, by=by)
    assert result["windows"][-1]["primary"][0]["segment"] == "p2_s0" and not result["issues"]
    top_text = ["a stone cover."] * (head == "entry")
    assert labelled(source, result) == [
        ("Grav 3", ["Grav 3", "The boat grave had", *top_text, "Grav 3 består af mange elementer."]),
        ("Grav 4", ["Grav 4", "Small."])]
    assert [text(source, row) for row in result["ledger"] if row["disposition"] == "unresolved"] == \
        ["a stone cover."] * (head == "unresolved")
    assert [entry["end"] for entry in result["entries"]] == ["validated", "validated"]
    assert_accounted(source, {"discovery": result})


def test_a_read_prefix_lists_a_labelled_entry_once_a_later_record_start_shows_it_is_not_continued():
    """A record closed by record-free text still goes on at a later start with its own label, so a read prefix holds
    it back until a later record start with another label is read: every entry it lists is final."""
    class Unanswered(BaseException):
        pass
    pages = ["Grav 3. The boat grave.", "Figures and plates.", "Grav 3 continued: the stones.", "Grav 4. Small.",
             "Grav 5. Last."]
    kinds = [("record", "Grav 3"), ("other", None), ("record", "Grav 3"), ("record", "Grav 4"), ("record", "Grav 5")]
    source = evidence(*pages)

    def read(answered: int) -> dict:
        def ask(record, system, user, schema, calls, issues):
            page = next(n for n, text in enumerate(pages) if text in section(user, "WINDOW"))
            if page >= answered:
                raise Unanswered()
            return {"places": [["L1", *kinds[page]]], "begins_inside_record": False, "ends_inside_record": False}
        return discovery.discover(source, "entry", lambda *_: True, ask, overlap=1, splits=0, by="page", workers=1,
                                  frontier=True, unanswered=(Unanswered,))
    whole = read(len(pages))
    assert whole["complete"] and labelled(source, whole) == [
        ("Grav 3", ["Grav 3. The boat grave.", "Grav 3 continued: the stones."]), ("Grav 4", ["Grav 4. Small."]),
        ("Grav 5", ["Grav 5. Last."])]
    assert [text(source, row) for row in whole["ledger"] if row["disposition"] == "other"] == ["Figures and plates."]
    for answered, final in ((1, 0), (2, 0), (3, 0), (4, 1)):
        body = read(answered)
        assert not body["complete"] and body["entries"] == whole["entries"][:final], answered


def test_discovery_windows_group_a_cut_by_its_columns_and_a_native_page_whole():
    passages = [replace(passage("p1_s0", "a"), crop=1), replace(passage("p1_s1", "b"), crop=1),
                replace(passage("p1_s2", "c"), crop=2), passage("p2_s0", "d"), passage("p2_s1", "e")]
    units = discovery.units_of(passages)

    def groups(by):
        return [[unit.segment for unit in group] for group in discovery.groups_of(units, passages, by)]
    assert groups("column") == [["p1_s0", "p1_s1"], ["p1_s2"], ["p2_s0", "p2_s1"]]
    assert groups("page") == [["p1_s0", "p1_s1", "p1_s2"], ["p2_s0", "p2_s1"]]
    assert groups("budget") == [["p1_s0", "p1_s1", "p1_s2", "p2_s0", "p2_s1"]]




def test_once_a_slice_of_discovery_windows_raises_no_later_window_is_asked_and_the_first_is_raised():
    """A durable planning round yields at most `workers` discovery calls, as the entry pool does."""
    class Yielded(BaseException):
        pass
    asked = []

    def ask(record, system, user, schema, calls, issues):
        asked.append(section(user, "WINDOW"))
        raise Yielded(section(user, "WINDOW"))
    with pytest.raises(Yielded) as raised:
        discovery.discover(evidence(*(f"{n}. Ort{n}." for n in range(1, 9))), "entry", lambda *_: True, ask,
                           overlap=0, splits=6, by="page", workers=2)
    assert sorted(asked) == ["[L1] 1. Ort1.", "[L1] 2. Ort2."]  # the first slice of `workers` windows, nothing after
    assert raised.value.args == ("[L1] 1. Ort1.",)


def test_a_read_prefix_of_windows_yields_its_final_entries_and_nothing_raised():
    """Read as a frontier, discovery holds the entries of the windows read so far from the start, each as the whole
    read will have it; the entry still open at the prefix's end, and a failed window whose halves are unanswered, wait.
    At most `workers` windows are unanswered at a time."""
    class Unanswered(BaseException):
        pass
    pages = ["1. Adorf. Material: Holz.\n2. Bdorf.", "Material: Stein.\n3. Cdorf. Material: Glas.", "Index Adorf.",
             "4. Ddorf.\nMaterial: Eisen.", "5. Edorf. Material: Gold."]
    source = evidence(*pages)
    model = Model(source)

    def read(answered: int, failed: str | None = None):
        unanswered = []

        def ask(record, system, user, schema, calls, issues):
            window = section(user, "WINDOW")
            page = next(n for n, text in enumerate(pages) if text.split("\n")[0] in window)
            if window.count("[L") > 1 and failed and failed in window:
                return None
            if page >= answered or failed and failed in window:
                unanswered.append(page)
                raise Unanswered()
            return model.discover(user)
        body = discovery.discover(source, "entry", lambda *_: True, ask, overlap=3, splits=6, by="page", workers=2,
                                  frontier=True, unanswered=(Unanswered,))
        assert len(unanswered) <= 2
        return body
    whole = read(len(pages))
    assert whole["complete"] and [entry["label"] for entry in whole["entries"]] == ["1.", "2.", "3.", "4.", "5."]
    # after page 3's index, entry 3 waits for the next record start, which could continue it with its own label
    for answered, final in ((0, 0), (1, 1), (2, 2), (3, 2), (4, 3)):
        body = read(answered)
        assert not body["complete"] and body["entries"] == whole["entries"][:final], answered
    assert read(3, failed="Material: Stein.")["entries"] == whole["entries"][:1]  # page 2's halves still unanswered


def test_discovery_asks_for_places_as_one_line_line_ids_and_reads_them():
    """A place is its line's id, kind and label on one line; start text is copied only for a place inside a line."""
    source = evidence("Kreis Nord\n1. Adorf. Material: Holz. 2. Bdorf. Material: Stein.")

    def compact(user):
        return {"places": [["L1", "other", None], ["L2", "record", "1."], ["L2", "record", "2.", "2. Bdorf"]],
                "begins_inside_record": False, "ends_inside_record": False}
    result, chat = extract(source, Model(source, discovery=compact))
    asked = next(call for call in chat.calls if call["system"].startswith("You find where records begin"))
    assert "on one line, without indentation" in asked["system"]
    place = asked["schema"]["properties"]["places"]["items"]
    assert [item.get("enum") for item in place["prefixItems"]] == [["L1", "L2"], ["record", "other", "context"], None, None]
    assert (place["minItems"], place["maxItems"]) == (3, 4)
    assert [(entry["label"], text(source, {**entry["ranges"][0]})) for entry in result["discovery"]["entries"]] == \
        [("1.", "1. Adorf. Material: Holz."), ("2.", "2. Bdorf. Material: Stein.")]
    assert result["prompt_version"] == unified.PROMPT_VERSION
    assert_accounted(source, result)


def test_a_printed_label_before_the_copied_start_is_rejected_without_moving_the_boundary():
    source, result = one_window(["1. Adorf. Material: Holz."], [["L1", "record", "1.", "Adorf."]])
    assert labelled(source, result) == [(None, ["Adorf. Material: Holz."])]
    assert [text(source, row) for row in result["ledger"] if row["disposition"] == "other"] == ["1."]
    assert [issue.code for issue in result["issues"]] == ["label_not_in_source"]




def test_a_boundary_text_that_is_not_unique_in_its_line_stays_unresolved():
    source = evidence("1. Ort. Teil A. 2. Ort. Teil B.")

    def repeated(user):
        return {"places": [["L1", "record", None, "Ort."]],
                "begins_inside_record": False, "ends_inside_record": False}
    result, _ = extract(source, Model(source, discovery=repeated))
    assert result["records"] == [] and ranges(result, "unresolved") == [("p1_s0", 0, 31)]
    assert any(issue["code"] == "boundary_unplaced" for issue in result["issues"])


@pytest.mark.parametrize("nearby", [False, True])
def test_defaults_8_places_a_start_named_one_line_off_where_it_occurs_once_nearby(nearby):
    source, result = one_window(["1. Alpha. Material: wood.", "2. Beta. Material: stone."],
                                [["L1", "record", "1."], ["L1", "record", "2.", "2. Beta"]], nearby=nearby)
    assert labelled(source, result) == ([("1.", ["1. Alpha. Material: wood."]), ("2.", ["2. Beta. Material: stone."])]
                                        if nearby else [])
    assert [issue.code for issue in result["issues"]] == ["boundary_relocated" if nearby else "boundary_unplaced"]


def test_a_start_copied_across_a_line_break_begins_in_its_named_line():
    source, result = one_window(["1. Alpha ends here. 2.", "Beta. Material: stone."],
                                [["L1", "record", "1."], ["L1", "record", "2.", "2. Beta"]], nearby=True)
    assert labelled(source, result) == [("1.", ["1. Alpha ends here."]), ("2.", ["2.", "Beta. Material: stone."])]


@pytest.mark.parametrize("lines", [["2. Beta one.", "Plan 1.", "2. Beta two."],
                                   ["2. Beta one.", "Plan 1. 2.", "Beta. Material: stone."]])
def test_a_start_found_more_than_once_nearby_stays_unresolved(lines):
    source, result = one_window(lines, [["L2", "record", "2.", "2. Beta"]], nearby=True)
    assert labelled(source, result) == [] and ranges({"discovery": result}, "unresolved") == [
        ("p1_s0", len(lines[0]) + 1, len("\n".join(lines)))]
    assert [issue.code for issue in result["issues"]] == ["boundary_unplaced"]


GRAVES = ["Grave 1. Inhumation.", "Finds:", "1. Bowl, red ware.", "2. Pin, bronze.", "Grave 2. Cremation."]


def graves(user):
    return {"places": [["L1", "record", "Grave 1"], ["L5", "record", "Grave 2"]], "begins_inside_record": False,
            "ends_inside_record": False}


def test_records_listed_inside_a_record_are_carved_out_and_name_it_as_their_parent():
    source, body = one_window(GRAVES, [["L1", "record", "Grave 1"], ["L5", "record", "Grave 2"]])
    asked = []

    def ask(record, system, user, schema, calls, issues):
        asked.append((system, user))
        return {"children": [["L3", "L3", "1."], ["L4", "L4", "2"], ["L1", "L1", None], ["L4", "L5", None],
                             ["L3", "L4", None]]}
    result = discovery.children(body, source, "One grave or find.", lambda *_: True, ask)
    assert "One grave or find." in asked[0][0] and len(asked) == 1
    assert "### RECORD 1 (printed label Grave 1)\n[L1] Grave 1. Inhumation." in asked[0][1]
    assert labelled(source, result) == [("Grave 1", ["Grave 1. Inhumation.", "Finds:"]), ("1.", ["1. Bowl, red ware."]),
                                        ("2", ["2. Pin, bronze."]), ("Grave 2", ["Grave 2. Cremation."])]
    grave, *found, _ = result["entries"]
    assert all(each["parent"] == grave["id"] and each["context"] == grave["ranges"] for each in found)
    assert [issue.code for issue in result["issues"]] == ["child_dropped"] * 3
    assert_accounted(source, {"discovery": result})
    assert {row["entry"] for row in result["ledger"]} == {entry["id"] for entry in result["entries"]}


def test_a_child_cut_from_a_range_that_spans_several_lines_leaves_its_parent_the_rest():
    source = evidence("\n".join(GRAVES))
    text = source.passages[0].text
    second = text.index("Grave 2")
    entries = [{"id": "p1_s0@0", "label": "Grave 1", "context": [], "end": "validated",
                "ranges": [{"segment": "p1_s0", "start": 0, "end": second - 1}]},
               {"id": f"p1_s0@{second}", "label": "Grave 2", "context": [], "end": "validated",
                "ranges": [{"segment": "p1_s0", "start": second, "end": len(text)}]}]
    body = {"entries": entries, "calls": [], "issues": [], "windows": [], "ledger": [
        {**entry["ranges"][0], "disposition": "entry", "entry": entry["id"]} for entry in entries]}

    def ask(record, system, user, schema, calls, issues):  # a window too small for the whole range shows its pieces
        return {"children": [[label, label, None] for label, line in re.findall(r"^\[(L\d+)\] (.*)$", user, re.M)
                             if "Bowl" in line]}
    result = discovery.children(body, source, "One grave or find.", lambda _s, user, _r: len(user) < 90, ask)
    grave, child, *_ = result["entries"]
    assert child["parent"] == grave["id"] and "Bowl" in text[child["ranges"][0]["start"]:child["ranges"][0]["end"]]
    assert [text[row["start"]:row["end"]] for row in grave["ranges"]] == [
        text[row["start"]:row["end"]] for row in result["ledger"] if row["entry"] == grave["id"]]
    assert_accounted(source, {"discovery": result})


def test_the_children_pass_over_1500_records_stays_fast():
    """Durable planning repeats discovery and the children pass every round, so they must scale with the records."""
    lines = [line for n in range(1, 1501) for line in (f"Grave {n}. Inhumation.", f"{n}a. Pot, red ware.")]
    source = evidence("\n".join(lines))
    units = discovery.units_of(source.passages)
    entries = [{"id": f"p1_s0@{units[2 * n].start}", "label": f"Grave {n + 1}", "context": [], "end": "validated",
                "ranges": discovery.ranges_json(units[2 * n:2 * n + 2])} for n in range(1500)]
    body = {"entries": entries, "calls": [], "issues": [], "windows": [], "ledger": [
        {"segment": unit.segment, "start": unit.start, "end": unit.end, "disposition": "entry",
         "entry": entries[n // 2]["id"]} for n, unit in enumerate(units)]}

    def ask(record, system, user, schema, calls, issues):
        labels = re.findall(r"^\[(L\d+)\] \d+a\. ", user, re.M)
        return {"children": [[label, label, None] for label in labels]}
    started = time.perf_counter()
    result = discovery.children(body, source, "One grave or find.", lambda _s, user, _r: user.count("\n") < 400, ask)
    assert time.perf_counter() - started < 3
    assert len(result["entries"]) == 3000 and sum("parent" in entry for entry in result["entries"]) == 1500
    assert_accounted(source, {"discovery": result})


def test_current_methods_read_a_child_record_beside_its_parents_text():
    source = evidence("\n".join(GRAVES[:4]) + "\nMaterial: Holz.\n" + GRAVES[4])
    model = Model(source, discovery=lambda user: {"places": [["L1", "record", "Grave 1"], ["L6", "record", "Grave 2"]],
                                                  "begins_inside_record": False, "ends_inside_record": False},
                  children=lambda user: {"children": [["L3", "L3", "1."], ["L4", "L4", "2."]]})
    result, chat = extract(source, model)
    assert (result["execution"]["discovery_version"], result["prompt_version"]) == (discovery.VERSION, unified.PROMPT_VERSION)
    reads = [call for call in chat.calls if call["system"].startswith("You extract structured data from one record")]
    child = [call for call in reads if "is printed inside another record" in call["system"]]
    assert len(reads) == 4 and len(child) == 2
    assert sorted(section(call["user"], "RECORD") for call in child) == ["1. Bowl, red ware.", "2. Pin, bronze."]
    assert all("### CONTEXT" in call["user"] and "Grave 1. Inhumation.\nFinds:" in call["user"]
               and "Material: Holz." in call["user"] for call in child)
    assert [record["label"] for record in result["records"]] == [None, "1", "2", None]
    assert [record["material"] for record in result["records"]] == ["Holz", None, None, None]
    assert_accounted(source, result)


def test_children_windows_follow_source_order_across_ten_and_more_pages():
    source = evidence(*(f"Grave {n}. Inhumation.\n{n}a. Pot, red ware." for n in range(1, 13)))
    units = discovery.units_of(source.passages)
    entries = [{"id": f"{units[2 * n].segment}@0", "label": f"Grave {n + 1}", "context": [], "end": "validated",
                "ranges": discovery.ranges_json(units[2 * n:2 * n + 2])} for n in range(12)]
    body = {"entries": entries, "calls": [], "issues": [], "windows": [], "ledger": [
        {"segment": unit.segment, "start": unit.start, "end": unit.end, "disposition": "entry",
         "entry": entries[n // 2]["id"]} for n, unit in enumerate(units)]}
    asked = []

    def ask(record, system, user, schema, calls, issues):
        asked.append(user)
        return {"children": []}
    discovery.children(body, source, "One grave or find.", lambda _s, user, _r: user.count("\n") < 8, ask)
    assert len(asked) > 1 and [int(n) for user in asked for n in re.findall(r"\] Grave (\d+)\.", user)] == \
        list(range(1, 13))


def test_a_child_repeating_its_records_printed_label_is_the_record_itself():
    source, body = one_window(["Grave 1", "Grave 1. Inhumation, north-south.", "1. Bowl, red ware."],
                              [["L1", "record", "Grave 1"]])

    def ask(record, system, user, schema, calls, issues):
        return {"children": [["L2", "L2", "Grave 1"], ["L3", "L3", "1."]]}
    result = discovery.children(body, source, "One grave or find.", lambda *_: True, ask)
    assert labelled(source, result) == [("Grave 1", ["Grave 1", "Grave 1. Inhumation, north-south."]),
                                        ("1.", ["1. Bowl, red ware."])]
    assert [issue.code for issue in result["issues"]] == ["child_dropped"]


def test_a_failed_children_reply_keeps_the_parents_and_leaves_processing_incomplete():
    source = evidence("\n".join(GRAVES))
    result, _ = extract(source, Model(source, discovery=graves, children=lambda user: {"rows": []}))
    assert len(result["records"]) == 2 and result["discovery"]["children"] == {"windows": 1, "failed": 1}
    assert not result["completeness"]["processing"]
    assert "children_window_failed" in [issue["code"] for issue in result["issues"]]


def test_restarted_labels_stay_distinct_and_an_entry_continues_across_pages():
    source = evidence("Kreis Nord\n1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein, und", "weiter Glas.\n"
                      "Kreis Süd\n1. Cdorf. Material: Gold.")
    result, _ = extract(source)
    entries = result["discovery"]["entries"]
    assert [entry["label"] for entry in entries] == ["1.", "2.", "1."] and len({entry["id"] for entry in entries}) == 3
    assert [row["segment"] for row in entries[1]["ranges"]] == ["p1_s0", "p2_s0"]  # the entry crosses the page
    assert text(source, entries[1]["ranges"][1]) == "weiter Glas." and entries[1]["end"] == "validated"
    assert_accounted(source, result)


def test_all_discovery_windows_failing_leaves_everything_unresolved_and_no_record():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")
    result, _ = extract(source, Model(source, discovery=lambda user: Reply("{", 5, 4096, "length", 0.0)))
    assert result["records"] == [] and ranges(result, "unresolved") == [("p1_s0", 0, len(source.passages[0].text))]
    assert result["processing"]["discovery"]["failed"] >= 1 and result["complete"] is False
    assert_accounted(source, result)


def test_withheld_source_and_reading_order_issues_stay_visible():
    source = replace(evidence("1. Ort. Material: Holz."),
                     withheld=(passage("p1_s1", "unreadable scan", status="failed"),),
                     order_issues=("p1_s2 follows p1_s1",))
    result, _ = extract(source)
    assert ranges(result, "withheld") == [("p1_s1", 0, 15)]
    assert any(issue["code"] == "reading_order" for issue in result["issues"])
    # Unread source is unread wherever it lies: a run that never saw it is incomplete, not complete-with-a-note.
    assert result["processing"]["source"]["unread"] == 1
    assert result["completeness"]["processing"] is False and result["complete"] is False
    assert processing_complete(result) is False  # what a durable Extraction publishes as its completion
    assert_accounted(source, result)


def test_a_fully_read_source_reports_nothing_unread():
    result, _ = extract(evidence("1. Ort. Material: Holz."))
    assert result["processing"]["source"]["unread"] == 0
    assert result["completeness"]["processing"] is True and result["complete"] is True


def test_no_records_is_an_honest_empty_result():
    source = evidence("Vorwort. Keine Einträge.")
    result, chat = extract(source)
    assert result["records"] == [] and ranges(result, "other") == [("p1_s0", 0, 24)]
    assert [call["stage"] for call in result["calls"]] == ["discovery", "document"]
    assert result["complete"] is True


# --- complete windows ----------------------------------------------------------------------------------------------

def test_a_value_only_past_24000_characters_is_read_and_located_exactly():
    body = " ".join(["Beschreibung"] * 2_200)
    source = evidence(f"1. Adorf. {body}\nMaterial: Bernstein.")
    result, chat = extract(source, input_tokens=900, output_tokens=64)
    assert len(source.passages[0].text) > 24_000
    assert result["records"][0]["material"] == "Bernstein"
    (link,) = [link for link in result["evidence"] if link["path"] == ["records", 0, "material"]]
    assert text(source, link["spans"][0]) == "Bernstein" and link["support"] == "literal"
    assert result["processing"]["entries"]["windows"] > 1 and result["complete"] is True


def test_an_oversized_single_line_is_cut_at_its_own_offsets():
    body = "x" * 12_000
    source = evidence(f"1. Adorf. Material: Blei. {body}")
    result, _ = extract(source, input_tokens=600, output_tokens=64)
    assert result["records"][0]["material"] == "Blei"
    assert_accounted(source, result)
    assert result["processing"]["discovery"]["failed"] == 0


def test_a_table_cell_value_keeps_its_cell_geometry():
    row = "1. Adorf | Material: Zinn"
    table = PageTable(rows=1, columns=2, producer="docling", cells=[
        TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role=None, text="1. Adorf", start=0, end=8,
                  bbox_pt=(0.0, 0.0, 1.0, 1.0)),
        TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, role=None, text="Material: Zinn", start=11,
                  end=25, bbox_pt=(1.0, 0.0, 2.0, 1.0))])
    source = replace(evidence(row), passages=(passage("p1_s0", row, label="Table", table=table),))
    result, _ = extract(source)
    (link,) = [link for link in result["evidence"] if link["path"] == ["records", 0, "material"]]
    assert link["cell"] == "r0_c1" and link["precision"] == "cell"


def test_a_cut_off_entry_reply_is_retried_on_halves_of_the_entry():
    source = evidence("1. Adorf.\n" + "\n".join(f"Find: F{n} ({n})." for n in range(1, 7)))
    model = Model(source)

    def crowded(system, user, schema):
        if system.startswith("You extract structured data") and section(user, "RECORD").count("Find:") > 3:
            return Reply('{"finds": [', 50, 4096, "length", 0.0)  # a list too long for its reply reserve
        return model(system, user, schema)
    result, _ = extract(source, crowded, overlap=0)
    assert any(call["stage"] == "entry" and not call["ok"] for call in result["calls"])
    assert result["processing"]["entries"]["failed"] == 0
    seen = {item["name"] for item in result["records"][0]["finds"] or []} | {
        item["value"] for item in result["proposed"] if item["path"][-1] == "name"}
    assert seen == {f"F{n}" for n in range(1, 7)}  # every item was read; none was dropped for the cut-off reply


def test_heading_context_that_does_not_fit_is_left_out_and_reported():
    heading = "Kreis " + " ".join(["Beschreibung"] * 500)
    source = evidence(f"{heading}\n1. Adorf. Material: Holz.")
    result, chat = extract(source, input_tokens=600, output_tokens=64)
    assert result["records"][0]["material"] == "Holz"
    omitted = [row for row in result["context_omitted"] if row["stage"] == "entry"]
    assert omitted and {row["kind"] for row in omitted} == {"heading"} and omitted[0]["record"] == 0
    assert not any("Beschreibung" in call["user"] for call in chat.calls if call["system"].startswith("You extract structured"))


def table_passage(rows: list[list[str]], separator: str = " | ") -> Passage:
    """A table whose rows are lines and whose cells are separated by " | ", every cell with its own box."""
    lines, cells, offset = [], [], 0
    for row, values in enumerate(rows):
        for column, value in enumerate(values):
            cells.append(TableCell(cell_id=f"r{row}_c{column}", row=row, column=column, rowspan=1, colspan=1, role=None,
                                   text=value, start=offset, end=offset + len(value),
                                   bbox_pt=(float(column), float(row), column + 1.0, row + 1.0)))
            offset += len(value) + len(separator)
        offset += 1 - len(separator)
        lines.append(separator.join(values))
    text = "\n".join(lines)
    table = PageTable(rows=len(rows), columns=max(map(len, rows)), producer="docling", cells=cells)
    return passage("p1_s0", text, label="Table", table=table)


def test_a_dense_table_gives_one_entry_per_row_and_each_value_its_own_cell():
    table = table_passage([[f"{n}. Ort{n}", f"Material: M{n}"] for n in range(1, 6)])
    source = replace(evidence(table.text), passages=(table,))
    result, _ = extract(source)
    assert [record["material"] for record in result["records"]] == [f"M{n}" for n in range(1, 6)]
    cells = [link["cell"] for link in result["evidence"] if link["path"][2] == "material"]
    assert cells == [f"r{n}_c1" for n in range(5)] and all(
        link["precision"] == "cell" for link in result["evidence"] if link["path"][2] == "material")
    assert_accounted(source, result)


PARTS = {"recordDescription": "One numbered entry.", "schemaNodes": [
    {"id": "parts", "name": "parts", "type": "array", "children": [
        {"id": "number", "name": "number", "type": "string"},
        {"id": "description", "name": "description", "type": "string"}]}]}


# Its own text, none, or text every row prints: without its own, an item is the row its number is printed in once.
@pytest.mark.parametrize("item_text", [lambda number: number, lambda number: None,
                                       lambda number: "Bone fragments, probably tibia"],
                         ids=["own", "none", "every_row"])
def test_list_items_locate_repeated_partial_quotes_in_their_own_table_rows(item_text):
    table = replace(table_passage([["A-1", "Bone fragments, probably tibia", ""],
                                  ["A-2", "Bone fragments, probably tibia", ""]]), id="p1_s1", index=1)
    source = replace(evidence("1. Remains A-1 and A-2."), passages=(
        passage("p1_s0", "1. Remains A-1 and A-2."), table))

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": item_text(number), "number": candidate(number, number),
                           "description": candidate("Bone fragments, probably tibia", "Bone fragments,")}
                          for number in ["A-1", "A-2"]]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS)
    assert result["records"][0]["parts"] == [
        {"number": "A-1", "description": "Bone fragments, probably tibia"},
        {"number": "A-2", "description": "Bone fragments, probably tibia"}]
    links = [link for link in result["evidence"] if link["path"][-1] == "description"]
    assert [link["cell"] for link in links] == ["r0_c1", "r1_c1"]
    assert all(link["precision"] == "cell" and not link["alternatives"] for link in links)
    numbers = [link for link in result["evidence"] if link["path"][-1] == "number"]
    assert [link["cell"] for link in numbers] == ["r0_c0", "r1_c0"]
    assert [link["item"] for link in links] == [link["spans"] for link in numbers]


@pytest.mark.parametrize("settings, version", [({}, 9), ({"entry_version": 10}, 10)])
def test_a_known_table_item_cannot_borrow_its_siblings_quote(settings, version):
    table = replace(table_passage([["A-1", "Skull"], ["A-2", "Tibia"]]), id="p1_s1", index=1)
    source = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), table))

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": candidate("Tibia", "Tibia")}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS, **settings)
    assert result["execution"]["entry_version"] == version
    assert result["records"][0]["parts"] == [{"number": "A-1", "description": "Tibia"}]
    links = {link["path"][-1]: link["cell"] for link in result["evidence"]}
    if version == 9:
        assert links == {"number": "r0_c0", "description": "r1_c1"}
    else:
        assert links == {"number": "r0_c0"}
        proposal, = result["proposed"]
        assert (proposal["reason"], proposal["spans"]) == ("quote_outside_item_row", [])


def test_an_item_whose_values_name_different_rows_is_no_row():
    table = replace(table_passage([["A-1", "Skull", ""], ["A-2", "Tibia", ""]]), id="p1_s1", index=1)
    source = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), table))

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": None, "number": candidate("A-1", "A-1"),
                           "description": candidate("Tibia", "Tibia")}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS)
    links = [link for link in result["evidence"] if link["path"][2] == "parts"]
    assert [link["cell"] for link in links] == ["r0_c0", "r1_c1"]
    assert all(link["item"] is None for link in links)


def test_a_value_also_printed_in_a_merged_cell_names_no_row():
    plain = table_passage([["A-1", "Tibia"], ["", "Tibia"], ["Note", "A-1"]])
    cells = [cell.model_copy(update={"rowspan": 2}) if cell.cell_id == "r0_c0" else cell
             for cell in plain.table.cells if cell.cell_id != "r1_c0"]
    table = replace(plain, id="p1_s1", index=1, table=plain.table.model_copy(update={"cells": cells}))
    source = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), table))

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": None, "number": candidate("A-1", "A-1"),
                           "description": candidate("Tibia", "Tibia")}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS)
    # "A-1" in the cell merged over two rows names none of them, so its other printing names no row either.
    assert all(link["item"] is None for link in result["evidence"] if link["path"][2] == "parts")


@pytest.mark.parametrize("settings", [{}, {"entry_version": 10}])
def test_a_table_item_value_can_continue_verbatim_into_the_next_page(settings):
    first = replace(table_passage([["A-1", "Bone fragments,", ""]], "\t"), id="p1_s1", index=1)
    second = replace(table_passage([["", "probably tibia", ""]], "\t"), id="p2_s0", page=2)
    source = replace(evidence("1. Remains A-1.", second.text), passages=(
        passage("p1_s0", "1. Remains A-1."), first, second))
    schema = {"recordDescription": "One numbered entry.", "schemaNodes": [
        {"id": "parts", "name": "parts", "type": "array", "children": [
            {"id": "number", "name": "number", "type": "string"},
            {"id": "description", "name": "description", "type": "string"}]}]}

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": candidate("Bone fragments, probably tibia", "Bone fragments,")}]}

    result, _ = extract(source, Model(source, entry=entry), schema=schema, **settings)
    assert result["records"][0]["parts"][0]["description"] == "Bone fragments, probably tibia"
    link = next(link for link in result["evidence"] if link["path"][-1] == "description")
    assert [span["segment"] for span in link["spans"]] == ["p1_s1", "p2_s0"]


@pytest.mark.parametrize("settings", [{}, {"entry_version": 10}])
@pytest.mark.parametrize("in_table_segment", [True, False])
def test_an_independent_paragraph_cannot_extend_a_table_item_quote(settings, in_table_segment):
    table = replace(table_passage([["A-1", "Remaining bones"]]), id="p1_s1", index=1)
    note = "A new context follows."
    body = (replace(table, text=table.text + "\n" + note),) if in_table_segment else (table, passage("p1_s2", note))
    source = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), *body))
    combined = "Remaining bones " + note

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": candidate(combined, combined)}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS, **settings)
    links = {link["path"][-1]: link for link in result["evidence"]}
    if settings:
        assert set(links) == {"number"}
        assert result["proposed"][0]["reason"] == "quote_outside_item_row"
    else:
        assert [span["segment"] for span in links["description"]["spans"]] == (
            ["p1_s1", "p1_s1"] if in_table_segment else ["p1_s1", "p1_s2"])


@pytest.mark.parametrize("delimiter", [" | ", "\t"])
def test_a_table_item_can_quote_its_whole_row_with_column_separators(delimiter):
    table = replace(table_passage([["A-1", "Skull"]], delimiter), id="p1_s1", index=1)
    source = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), table))

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": candidate("Skull", table.text)}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS, entry_version=10)
    assert {link["path"][-1]: link["cell"] for link in result["evidence"]} == {"number": "r0_c0", "description": "r0_c1"}


def test_a_printed_key_on_the_next_page_starts_another_table_item():
    first = replace(table_passage([["A-1", "Bone fragments,"]], "\t"), id="p1_s1", index=1)
    second = replace(table_passage([["A-2", "probably tibia"]], "\t"), id="p2_s0", page=2)
    source = replace(evidence("1. Remains.", second.text), passages=(passage("p1_s0", "1. Remains."), first, second))
    combined = "Bone fragments, A-2 probably tibia"

    def entry(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": candidate(combined, combined)}]}

    result, _ = extract(source, Model(source, entry=entry), schema=PARTS, entry_version=10)
    assert [link["path"][-1] for link in result["evidence"]] == ["number"]
    assert result["proposed"][0]["reason"] == "quote_outside_item_row"


def test_entry_input_preserves_empty_table_cells_across_a_page_break():
    """The entry reads the aligned table text: the tabs of empty cells at either end of a line, and a description
    continued in its own column on the next page."""
    first = replace(table_passage([["Number", "Description", "Notes"],
                                  ["A-1", "Tooth", ""], ["A-2", "Bone fragments,", ""]], "\t"),
                    id="p1_s1", index=1)
    second = replace(table_passage([["", "probably tibia", ""],
                                   ["A-3", "Bone fragments", "Recovered while cleaning"]], "\t"),
                     id="p2_s0", page=2)
    source = replace(evidence("1. Remains.", second.text), passages=(
        passage("p1_s0", "1. Remains."), first, second))
    _, chat = extract(source)
    shown = {stage: [section(call["user"], "RECORD") for call in chat.calls if call["system"].startswith(start)]
             for stage, start in (("entry", "You extract structured data"),)}
    for stage, records in shown.items():
        assert records, stage
        for record in records:
            assert first.text in record, stage
            assert second.text in record, stage
            assert "\nA-1\tTooth\t\n" in record, stage  # an empty last cell keeps its tab
            assert "\nA-2\tBone fragments,\t\n\tprobably tibia\t\nA-3\t" in record, stage  # page 2 continues A-2


def test_a_value_in_the_quoted_table_row_is_literal_in_its_own_cell():
    """A model quoting a row's key cell ("2.") for a value printed in another cell of that row: the value is located
    in its own cell of the same row. An unmatched value is kept as a proposal, linked to its quote and never
    verbatim."""
    table = table_passage([[f"{n}.", f"Ort{n}", f"Material: M{n}"] for n in range(1, 4)])
    source = replace(evidence(table.text), passages=(table,))

    def keyed(record: str, user: str, schema: dict) -> dict:
        answer = fields(record, user, schema)
        number = START.match(record)[1]
        site = re.search(r"Ort(\d)", record)
        answer["site"] = candidate(f"Ort{site[1]}", number)
        answer["material"] = candidate("M9" if number == "3." else f"M{site[1]}", number)
        return answer
    result, _ = extract(source, Model(source, entry=keyed))
    assert [record["site"] for record in result["records"]] == ["Ort1", "Ort2", "Ort3"]
    assert [record["material"] for record in result["records"]] == ["M1", "M2", "M9"]
    sites = [link for link in result["evidence"] if link["path"][2] == "site"]
    assert [link["cell"] for link in sites] == ["r0_c1", "r1_c1", "r2_c1"] and all(link["verbatim"] for link in sites)
    assert [row["reason"] for row in result["proposed"] if row["path"][2] == "material"] == ["value_not_in_quote"]
    (unmatched,) = [link for link in result["evidence"] if link["path"] == ["records", 2, "material"]]
    assert (unmatched["raw"], unmatched["support"], unmatched["verbatim"]) == ("3.", "supporting", False)


def printed_table(lines: list[list[tuple[str, int, int, int]]]) -> Passage:
    """A table printed line by line, cells separated by " | ": each cell (text, row, column, rowspan) where printed."""
    cells, texts, offset = [], [], 0
    for printed in lines:
        for text, row, column, rowspan in printed:
            cells.append(TableCell(cell_id=f"r{row}_c{column}", row=row, column=column, rowspan=rowspan, colspan=1,
                                   role=None, text=text, start=offset, end=offset + len(text),
                                   bbox_pt=(float(column), float(row), column + 1.0, row + rowspan + 0.0)))
            offset += len(text) + 3
        offset += 1 - 3
        texts.append(" | ".join(each[0] for each in printed))
    table = PageTable(rows=max(cell.row + cell.rowspan for cell in cells), columns=3, producer="docling", cells=cells)
    return passage("p1_s0", "\n".join(texts), label="Table", table=table)


def keyed_to(site: tuple[str, str], material: tuple[str, str]):
    def answer(record: str, user: str, schema: dict) -> dict:
        return {**fields(record, user, schema), "site": candidate(*site), "material": candidate(*material)}
    return answer


def test_a_merged_cell_never_widens_the_quoted_row_to_the_rows_it_spans():
    """Row 2's cells are the merged first cell and its own two: a value printed only in row 0 is not in row 2, even
    though the merged cell lies in row 0's line. The merged cell's own value is in every row it spans."""
    table = printed_table([[("1. Adorf", 0, 0, 3), ("Fund: A", 0, 1, 1), ("Material: Holz", 0, 2, 1)],
                           [("Fund: B", 1, 1, 1), ("Material: Stein", 1, 2, 1)],
                           [("Fund: C", 2, 1, 1), ("Material: Zinn", 2, 2, 1)]])
    source = replace(evidence(table.text), passages=(table,))
    result, _ = extract(source, Model(source, entry=keyed_to(("Adorf", "Fund: C"), ("Holz", "Fund: C"))))
    assert len(result["records"]) == 1 and result["records"][0]["material"] == "Holz"
    assert [row["reason"] for row in result["proposed"] if row["path"][2] == "material"] == ["value_not_in_quote"]
    (material,) = [link for link in result["evidence"] if link["path"][2] == "material"]
    assert (material["raw"], material["support"], material["verbatim"]) == ("Fund: C", "supporting", False)
    (site,) = [link for link in result["evidence"] if link["path"][2] == "site"]
    assert (result["records"][0]["site"], site["cell"], site["verbatim"]) == ("Adorf", "r0_c0", True)


def test_the_row_rule_applies_only_to_a_quote_found_in_one_place():
    """A quote printed in two rows names no one row, so a value printed in either is not literal through it. The
    proposal links the quote where it is printed first, the other printing its alternative."""
    table = printed_table([[("1. Adorf", 0, 0, 1), ("Typ A", 0, 1, 1), ("Material: Holz", 0, 2, 1)],
                           [("Teil", 1, 0, 1), ("Typ A", 1, 1, 1), ("Material: Stein", 1, 2, 1)]])
    source = replace(evidence(table.text), passages=(table,))
    result, _ = extract(source, Model(source, entry=keyed_to(("Adorf", "Adorf"), ("Holz", "Typ A"))))
    assert len(result["records"]) == 1 and result["records"][0]["material"] == "Holz"
    assert [row["reason"] for row in result["proposed"] if row["path"][2] == "material"] == ["value_not_in_quote"]
    (material,) = [link for link in result["evidence"] if link["path"][2] == "material"]
    first = table.text.index("Typ A")
    second = table.text.index("Typ A", first + 1)
    assert (material["raw"], material["verbatim"]) == ("Typ A", False)
    assert [(span["start"], span["end"]) for span in material["spans"]] == [(first, first + 5)]
    assert [[(span["start"], span["end"]) for span in spans] for spans in material["alternatives"]] == [
        [(second, second + 5)]]


def test_a_cell_larger_than_any_window_keeps_its_cell_after_the_cut():
    table = table_passage([["1. Adorf", "Beschreibung " * 900 + "Material: Zinn"]])
    source = replace(evidence(table.text), passages=(table,))
    result, _ = extract(source, input_tokens=600, output_tokens=64)
    assert result["processing"]["entries"]["windows"] > 1
    (link,) = [link for link in result["evidence"] if link["path"][2] == "material"]
    assert (link["cell"], link["precision"], link["raw"]) == ("r0_c1", "cell", "Zinn")
    assert_accounted(source, result)


def test_an_unfittable_minimum_request_is_refused():
    source = evidence("1. Adorf. Material: Blei.")
    with pytest.raises(unified.BudgetRefused, match="discovery"):
        extract(source, input_tokens=512, output_tokens=64, schema={**SCHEMA, "recordDescription": "x " * 499})


def test_an_entry_reply_may_use_the_context_its_input_leaves():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")
    result, chat = extract(source)
    entries = [call for call in chat.calls if call["system"].startswith("You extract structured")]
    assert entries and [call["max_tokens"] for call in entries] == [
        WordCounter.context_tokens - WordCounter().request_tokens(call["system"], call["user"], call["schema"])
        for call in entries]
    assert {call["max_tokens"] for call in chat.calls if call not in entries} <= {4096, 2048, 512}
    assert result["execution"]["effective"]["entry_reply"] == "context"
    assert [record["material"] for record in result["records"]] == ["Holz", "Stein"]


@pytest.mark.parametrize(("settings", "reply", "effective"), [
    ({"output_tokens": 1000}, 1000, "reserve")])
def test_an_explicit_reply_keeps_the_entry_reply_at_its_reserve(settings, reply, effective):
    result, chat = extract(evidence("1. Adorf. Material: Holz."), **settings)
    assert {call["max_tokens"] for call in chat.calls if call["system"].startswith("You extract structured")} == {reply}
    assert result["execution"]["effective"].get("entry_reply") == effective


def test_an_input_ceiling_beyond_the_served_context_is_refused_not_clamped():
    with pytest.raises(unified.BudgetRefused, match="exceed"):
        extract(evidence("1. Adorf."), input_tokens=16_384, output_tokens=64)


# --- evidence --------------------------------------------------------------------------------------------------------

def test_a_value_quoted_from_a_neighbouring_record_is_rejected():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")

    def neighbour(record, user, schema):
        answer = fields(record, user, schema)
        if record.startswith("2."):
            answer["material"] = candidate("Holz", "Material: Holz")
        return answer
    result, _ = extract(source, Model(source, entry=neighbour))
    assert result["records"][1]["material"] == "Holz"
    assert not [link for link in result["evidence"] if link["path"] == ["records", 1, "material"]]
    (rejected,) = [item for item in result["proposed"] if item["path"] == ["records", 1, "material"]]
    assert rejected["reason"] == "quote_not_in_source"


def test_boolean_support_stays_in_its_quoted_cell():
    table = table_passage([["1. Adorf", "Gilded", "Restored: true"]])
    result, _ = extract(replace(evidence(table.text), passages=(table,)))
    (link,) = [link for link in result["evidence"] if link["path"] == ["records", 0, "gilded"]]
    assert (link["cell"], link["raw"], link["support"], link["verbatim"]) == ("r0_c1", "Gilded", "supporting", False)


def test_boolean_support():
    source = evidence("1. Adorf. Material: Gold. Gilded.")
    result, _ = extract(source)
    (link,) = [link for link in result["evidence"] if link["path"] == ["records", 0, "gilded"]]
    assert link["support"] == "supporting" and link["verbatim"] is False and link["raw"] == "Gilded"


@pytest.mark.parametrize("value", [True, False])
def test_boolean_evidence(value):
    word = str(value).lower()
    source = evidence(f"1. Adorf. Gilded: {word}.")
    def printed_boolean(record, user, schema):
        return {**fields(record, user, schema), "gilded": candidate(value, f"Gilded: {word}")}
    model = Model(source, entry=printed_boolean)
    result, _ = extract(source, model)
    (link,) = [link for link in result["evidence"] if link["path"] == ["records", 0, "gilded"]]
    assert result["records"][0]["gilded"] is value
    assert link["support"] == "literal" and link["verbatim"] is True and link["raw"] == word


@pytest.mark.parametrize(('printed', 'value'), [('Alpha*', 'Alpha'), ('A*B', 'A*B')])
def test_a_text_value_is_located_without_editing_its_quote_or_stripping_punctuation(printed, value):
    source = evidence(f'1. Adorf. Site: {printed}.')
    result, _ = extract(source, Model(source, entry=noted(None, site=candidate(value, printed))),
                        schema=NOTES)
    assert result['records'][0]['site'] == value
    (link,) = [link for link in result['evidence'] if link['path'] == ['records', 0, 'site']]
    assert link['raw'] == value and link['support'] == 'literal'


def test_a_list_item_value_printed_in_several_items_is_its_own_items():
    """Both finds quote their count as "(2)": each count's evidence is in its own item, never the first one's."""
    source = evidence("1. Adorf. Find: Nadel (2). Find: Ring (2).")
    result, _ = extract(source)
    counts = {link["path"][3]: link["spans"][0]["start"] for link in result["evidence"] if link["path"][-1] == "count"}
    text = source.passages[0].text
    assert counts == {0: text.index("(2)") + 1, 1: text.rindex("(2)") + 1}


def test_an_item_whose_value_is_also_printed_at_a_window_cut_is_kept_whole():
    """An entry read in two windows: the second window's items quote "(2)", also printed in the rows shown before it.
    Their counts are their own rows', so no item is taken for one crossing the cut and left a partial proposal."""
    source = evidence("1. Adorf.\n" + "\n".join(f"Find: F{n} (2)." for n in range(1, 7)))
    model = Model(source)

    def crowded(system, user, schema):
        if system.startswith("You extract structured data") and section(user, "RECORD").count("Find:") > 3:
            return Reply('{"finds": [', 50, 4096, "length", 0.0)
        return model(system, user, schema)
    result, _ = extract(source, crowded)
    assert result["processing"]["entries"]["windows"] > 1
    assert [item["name"] for item in result["records"][0]["finds"]] == [f"F{n}" for n in range(1, 7)]
    assert not [item for item in result["proposed"] if item["reason"] == "partial_item"]


NOTES = {"recordDescription": "One entry.", "schemaNodes": [
    {"id": "n", "name": "notes", "type": "string"}, {"id": "s", "name": "site", "type": "string"},
    {"id": "c", "name": "count", "type": "integer"}]}
PARAGRAPH = ("The harbour master noted that the north quay had been repainted twice that spring, once in grey and once "
             "in a pale green that nobody liked; the fishing boats were moved to the outer basin while the paint dried, "
             "and the ferry kept to its winter timetable, as it did every year until the first week of May.")


def noted(notes, site=None, count=None):
    def answer(record, user, schema):
        return {"notes": notes, "site": site, "count": count}
    return answer


def test_a_repaired_quote_can_ground_the_unchanged_model_value():
    source = evidence(f"1. Adorf. {PARAGRAPH}")
    quote = PARAGRAPH.replace("pale ", "")
    result, _ = extract(source, Model(source, entry=noted(candidate(PARAGRAPH, quote))), schema=NOTES)
    assert result["records"][0]["notes"] == PARAGRAPH
    (link,) = [link for link in result["evidence"] if link["path"][2] == "notes"]
    assert link["verbatim"] and link["raw"] == PARAGRAPH
    assert [issue["path"] for issue in result["issues"] if issue["code"] == "quote_repaired"] == [
        ["records", 0, "notes"]]


@pytest.mark.parametrize(("value", "quote"), [
    ("roll 1: 2-4, roll 2: 5-6", "Photographs (roll 1): 2-4, roll 2: 5-6"),
    ("roll 1: 2-4, roll 2: 5-7", "Photographs (roll 1): 2-4, roll 2: 5-6"),
    (PARAGRAPH.replace("had been", "has been"), PARAGRAPH),
])
def test_a_value_with_a_matching_quote_preserves_its_model_text(value, quote):
    """Whatever the difference, a bracket dropped or a number changed: nothing compares the value with the quote. The
    value stays a proposal, and its quote is linked as where the model read it, never verbatim."""
    source = evidence(f"1. Adorf. {quote}")

    result, _ = extract(source, Model(source, entry=noted(candidate(value, quote))), schema=NOTES)

    assert result["records"][0]["notes"] == value
    (link,) = result["evidence"]
    assert (link["path"], link["raw"], link["support"], link["verbatim"], link["linked_by"]) == (
        ["records", 0, "notes"], quote, "supporting", False, "lexical")
    assert [(row["path"], row["value"], row["reason"]) for row in result["proposed"]] == [
        (["records", 0, "notes"], value, "value_not_in_quote")]
    assert not result["completeness"]["evidence"]


def test_an_unmatched_value_is_kept_in_its_located_item():
    source = evidence("1. Adorf. Find: Bone (2)")

    def entry(record, user, schema):
        answer = fields(record, user, schema)
        answer["finds"][0]["count"] = candidate(3, "(2)")
        return answer

    result, _ = extract(source, Model(source, entry=entry))

    assert result["records"][0]["finds"] == [{"name": "Bone", "count": 3}]
    path = ["records", 0, "finds", 0, "count"]
    assert [row["path"] for row in result["proposed"]] == [path]
    (link,) = [link for link in result["evidence"] if link["path"] == path]
    assert (link["raw"], link["support"], link["verbatim"]) == ("(2)", "supporting", False)


def test_only_a_proposal_its_record_keeps_links_its_quote():
    """The quote of a `value_not_in_quote` proposal is Evidence only where the record publishes that proposal: not
    beside an accepted value of the same text, not for a scalar its record left empty between competing proposals,
    not in an item no value of which was located, and not for a proposal of another reason. Equal proposals are one
    link, and a number is its record's whether a window wrote it `2` or `2.0`."""
    from kei_exp.kie.blocks import Span
    passages = {"p1_s0": passage("p1_s0", "1. Adorf. Material: Holz.")}
    spans = [Span(segment_id="p1_s0", start=10, end=24)]

    def found(path, value, kind="proposed", reason="value_not_in_quote", **more):
        return unified._Found(path, value, "Material: Holz", 0, spans=spans, kind=kind, reason=reason, **more)
    work = unified._Work(
        found=[found(("site",), "Adorf", "accepted", None, support="literal"), found(("site",), "Adorf"),
               found(("material",), "Stein"), found(("material",), "Stein"), found(("label",), "9"),
               found(("title",), "Holz", reason="no_quote"), found(("gilded",), 2.0),
               found(("finds", 0, "name"), "Bone", item=(("finds",), 0, 0))],
        record={"site": "Adorf", "material": "Stein", "label": None, "title": "Holz", "gilded": 2, "finds": []})

    links = unified._links(work, 0, passages, ())

    assert [(link["path"][2:], link["support"], link["verbatim"]) for link in links] == [
        (["site"], "literal", True), (["material"], "supporting", False), (["gilded"], "supporting", False)]


def test_an_unmatched_document_value_is_kept_unverified():
    source = evidence("Title: Excavation report.\n1. Adorf.")
    model = Model(source, document=lambda text: {"title": candidate("Dig report", "Title: Excavation report")})

    result, _ = extract(source, model)

    assert result["records"][0]["title"] == "Dig report"
    assert [(row["path"], row["reason"]) for row in result["document"]["candidates"]] == [
        (["title"], "value_not_in_quote")]
    assert "title" in result["unverified"]


@pytest.mark.parametrize(("text", "answer", "reason"), [
    ("1. Adorf. Fund in Bdorf.", noted(None, site=candidate("Cdorf", "Fund in Cdorf")), "quote_not_in_source"),
    ("1. Adorf. 26 Stück.", noted(None, count=candidate(27, "27 Stück")), "quote_not_in_source"),
    (f"1. Adorf. {PARAGRAPH} {PARAGRAPH.replace('pale ', '').replace('winter', 'wintry')}",
     noted(candidate(PARAGRAPH.replace("pale ", ""), PARAGRAPH.replace("pale ", ""))), "quote_not_in_source"),
])
def test_short_numeric_or_ambiguous_text_is_never_repaired(text, answer, reason):
    """A short value, a number one edit off, and a quote nearly printed in two places stay refused."""
    source = evidence(text)
    result, _ = extract(source, Model(source, entry=answer), schema=NOTES)
    assert [row["reason"] for row in result["rejected"] + result["proposed"]] == [reason]
    assert not [issue for issue in result["issues"] if issue["code"] == "quote_repaired"]


def test_a_document_field_is_never_repaired_since_nothing_verifies_it():
    source = evidence(f"{PARAGRAPH}\n1. Adorf. Material: Holz.")
    near = PARAGRAPH.replace("pale ", "")
    result, _ = extract(source, Model(source, document=lambda text: {"title": candidate(near, near)}))
    assert result["records"][0]["title"] is None
    assert not [issue for issue in result["issues"] if issue["code"] == "quote_repaired"]


def test_evidence_eligibility_does_not_depend_on_field_names():
    source = evidence("1. Adorf. Material: Holz.")
    renamed = {**SCHEMA, "schemaNodes": [{**node, "name": f"x_{node['name']}"} for node in SCHEMA["schemaNodes"]]}

    def entry(record, user, schema):
        return {f"x_{name}": value for name, value in fields(record, user, {"properties": {
            name.removeprefix("x_"): None for name in schema["properties"]}}).items()}
    original, _ = extract(source)
    result, _ = extract(source, Model(source, entry=entry, document=lambda s: {"x_title": None}), schema=renamed)
    assert [link["spans"] for link in result["evidence"]] == [link["spans"] for link in original["evidence"]]
    assert result["records"][0]["x_material"] == "Holz"


def test_disagreeing_values_are_arbitrated_or_left_unresolved():
    lines = "1. Adorf. Material: Holz. " + " ".join(["Text"] * 700) + " Material: Stein."
    source = evidence(lines)

    def entry(record, user, schema):
        answer = fields(record, user, schema)
        if material := re.findall(r"Material: (\w+)", record):
            answer["material"] = candidate(material[-1], f"Material: {material[-1]}")
        return answer
    chosen, _ = extract(source, Model(source, entry=entry, choice="C2"), input_tokens=520, output_tokens=64)
    assert chosen["records"][0]["material"] == "Stein" and chosen["competitors"][0]["outcome"] == "arbitrated"
    undecided, _ = extract(source, Model(source, entry=entry, choice="NONE"), input_tokens=520, output_tokens=64)
    assert undecided["records"][0]["material"] is None
    contest = undecided["competitors"][0]
    assert contest["outcome"] == "unresolved" and {c["value"] for c in contest["candidates"]} == {"Holz", "Stein"}
    assert undecided["complete"] is False


# --- lists ---------------------------------------------------------------------------------------------------------

def test_an_item_seen_whole_by_two_windows_under_overlap_is_one_item():
    source = evidence("1. Adorf.\n" + "\n".join(f"Find: F{n} ({n}). " + "filler " * 60 for n in range(1, 7)))
    result, _ = extract(source, input_tokens=520, output_tokens=64, overlap=1)
    assert result["processing"]["entries"]["windows"] >= 2
    assert result["records"][0]["finds"] == [{"name": f"F{n}", "count": n} for n in range(1, 7)]
    (counts,) = result["items"]
    assert counts["observed"] > counts["resolved"] == 6 and counts["partial"] == 0


def test_without_overlap_an_item_at_a_cut_stays_a_partial_proposal():
    source = evidence("1. Adorf.\n" + "\n".join(f"Find: F{n} ({n}). " + "filler " * 60 for n in range(1, 7)))
    result, _ = extract(source, input_tokens=520, output_tokens=64, overlap=0)
    (counts,) = result["items"]
    placed = [item["name"] for item in result["records"][0]["finds"]]
    partial = sorted({item["value"] for item in result["proposed"] if item["reason"] == "partial_item"
                      and item["path"][-1] == "name"})
    assert counts["observed"] == 6 and counts["partial"] == len(partial) > 0
    assert sorted(placed + partial) == [f"F{n}" for n in range(1, 7)]
    assert all(item["path"][3] is None and item["item"] is not None for item in result["proposed"]
               if item["reason"] == "partial_item")
    assert result["completeness"]["evidence"] is False


def _observation(window: int, index: int, anchor, *leaves) -> list:
    """One observed list item: its leaves (name, value, span) at `finds[index]` of `window`."""
    return [unified._Found(("finds", index, name), value, value, window,
                           spans=[unified.Span(segment_id="p1_s0", start=start, end=start + 4)], support="literal",
                           item=(("finds",), window, index), anchor=anchor) for name, value, start in leaves]


def merged(*observations, edges=None):
    issues = []
    view = unified._view([unified.Unit("p1_s0", 0, 400)], {"p1_s0": "x" * 400})
    found, counts = unified._merged([leaf for each in observations for leaf in each], view, edges or {}, issues, 0)
    return found, counts[0], issues


def test_equal_items_merge_only_with_one_located_occurrence_in_distinct_windows():
    anchor = (("p1_s0", 10, 30),)
    found, counts, issues = merged(_observation(0, 0, anchor, ("name", "Nadel", 10)),
                                   _observation(1, 0, anchor, ("name", "Nadel", 10)))
    assert (counts["observed"], counts["resolved"], counts["partial"]) == (2, 1, 0) and not issues
    assert [leaf.path for leaf in found] == [("finds", 0, "name")]
    found, counts, issues = merged(_observation(0, 0, None, ("name", "Nadel", 10)),
                                   _observation(1, 0, None, ("name", "Nadel", 10)))
    assert counts["resolved"] == 2 and issues[0].code == "item_identity_ambiguous"  # kept apart, and said so


def test_items_sharing_a_heading_or_first_leaf_span_stay_distinct():
    shared = ("name", "Nadel", 10)  # both items quote one inherited name
    found, counts, issues = merged(_observation(0, 0, (("p1_s0", 40, 50),), shared, ("count", 2, 60)),
                                   _observation(0, 1, (("p1_s0", 70, 80),), shared, ("count", 3, 90)))
    assert counts["resolved"] == 2 and not issues
    assert sorted(leaf.path for leaf in found) == [("finds", 0, "count"), ("finds", 0, "name"),
                                                   ("finds", 1, "count"), ("finds", 1, "name")]


def test_one_windows_identical_items_are_both_kept_and_flagged():
    anchor = (("p1_s0", 10, 30),)
    _, counts, issues = merged(_observation(0, 0, anchor, ("name", "Nadel", 10)),
                               _observation(0, 1, anchor, ("name", "Nadel", 10)))
    assert counts["resolved"] == 2 and [issue.code for issue in issues] == ["item_identity_ambiguous"]


def test_an_unlocated_item_preserves_its_readings_as_proposals_without_a_list_position():
    source = evidence("1. Adorf. Find: Nadel (2). Find: Fibel (1). Find: Perle (3).")

    def entry(record, user, schema):  # the first item's quotes print neither of its values
        answer = fields(record, user, schema)
        answer["finds"][0].update({"name": candidate("Nadeln", "Nadel"), "count": candidate(5, "(2)")})
        return answer
    result, _ = extract(source, Model(source, entry=entry))
    assert result["records"][0]["finds"] == [{"name": "Fibel", "count": 1}, {"name": "Perle", "count": 3}]
    assert sorted(link["path"][3] for link in result["evidence"] if link["path"][2] == "finds") == [0, 0, 1, 1]
    assert {(tuple(item["path"]), item["value"]) for item in result["proposed"]} == {
        (("records", 0, "finds", None, "name"), "Nadeln"), (("records", 0, "finds", None, "count"), 5)}


def test_complementary_halves_at_a_cut_are_never_joined():
    edges = {0: [unified.Unit("p1_s0", 100, 200)], 1: [unified.Unit("p1_s0", 100, 200)]}
    found, counts, _ = merged(_observation(0, 3, None, ("name", "Nadel", 150)),
                              _observation(1, 0, None, ("count", 2, 160)), edges=edges)
    assert (counts["observed"], counts["resolved"], counts["partial"]) == (2, 0, 2)
    assert {(leaf.path, leaf.kind, leaf.reason) for leaf in found} == {
        (("finds", None, "name"), "proposed", "partial_item"), (("finds", None, "count"), "proposed", "partial_item")}


# --- document fields -----------------------------------------------------------------------------------------------

def test_late_document_fields_are_read_from_their_own_windows_and_stay_unverified():
    source = evidence("Vorwort. " + " ".join(["Einleitung"] * 700), "1. Adorf. Material: Holz.",
                      "Index. Title: Fundkatalog Nord.")
    result, _ = extract(source, input_tokens=520, output_tokens=64)
    assert result["processing"]["document"]["windows"] > 1
    assert result["records"][0]["title"] == "Fundkatalog Nord"
    assert result["unverified"] == ["title"] and result["document"]["status"] == "unverified"
    (found,) = [item for item in result["document"]["candidates"] if item["path"] == ["title"]]
    assert found["reason"] == "document_unverified" and found["raw"] == "Fundkatalog Nord"


def test_conflicting_document_values_are_kept_and_not_chosen():
    source = evidence("Title: Erster.", " ".join(["Text"] * 700), "Title: Zweiter.")
    result, _ = extract(source, input_tokens=520, output_tokens=64)
    assert result["records"] == [] and result["document"]["conflicts"] == [
        {"path": ["title"], "candidates": ["Erster", "Zweiter"]}]


def test_a_failed_document_window_is_not_hidden_by_successful_entries():
    source = evidence("1. Adorf. Material: Holz.")
    model = Model(source)

    def failing(system, user, schema):
        if system.startswith("You extract fields that describe"):
            return Reply("{", 10, 2048, "length", 0.0)
        return model(system, user, schema)
    result, _ = extract(source, failing)
    assert result["records"][0]["material"] == "Holz"
    assert result["processing"]["document"]["failed"] == 1 and result["complete"] is False


# --- failed calls --------------------------------------------------------------------------------------------------

def server_error(status: int) -> requests.HTTPError:
    response = requests.Response()
    response.status_code = status
    return requests.HTTPError(f"{status} Server Error", response=response)


def test_a_server_error_on_one_entry_is_contained_in_that_entry():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Bericht.\nMaterial: Stein.\nFind: Nadel (2).\n"
                      "3. Cdorf. Material: Gold.")
    model = Model(source)

    def failing(system, user, schema):
        if system.startswith(("You extract structured data", "You check values")) and \
                re.search(r"Bdorf|Bericht|Stein|Nadel", section(user, "RECORD")):
            raise server_error(500)  # the server fails on this entry's requests, every half of them too
        return model(system, user, schema)
    result, _ = extract(source, failing)
    assert [record["material"] for record in result["records"]] == ["Holz", None, "Gold"]
    assert result["processing"]["entries"]["failed"] > 0 and result["complete"] is False
    failed = [call for call in result["calls"] if call["stage"] == "entry" and not call["ok"]]
    assert len(failed) > 1 and all(call["record"] == 1 and call["error"] == "HTTPError: HTTP 500" for call in failed)
    assert all(call["input_tokens"] is None and call["output_tokens"] is None for call in failed)
    codes = {(issue["code"], issue["record"]) for issue in result["issues"]}
    assert {("call_failed", 1), ("entry_window_failed", 1)} <= codes


def test_a_transient_backend_error_ends_the_extraction_for_the_step_retry():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")
    model = Model(source)

    def unreachable(system, user, schema):
        if system.startswith("You extract structured data") and "Bdorf" in section(user, "RECORD"):
            raise requests.ConnectionError("connection refused")
        return model(system, user, schema)
    with pytest.raises(requests.ConnectionError):
        extract(source, unreachable)
    for status in (429, 502, 503, 504):
        def not_ready(system, user, schema, status=status):
            if system.startswith("You extract structured data"):
                raise server_error(status)  # the server is not ready rather than refusing this request
            return model(system, user, schema)
        with pytest.raises(requests.HTTPError):
            extract(source, not_ready)


# --- options, records and recovery ---------------------------------------------------------------------------------


@pytest.mark.parametrize("recovery_ok", [True, False])
@pytest.mark.parametrize("internal", [True, False])
def test_looping_entry_gets_one_bounded_retry_and_keeps_both_calls(monkeypatch, recovery_ok, internal):
    from json import dumps
    from kei_exp.kie.extract import llm
    from tests.test_extract_llm import response

    class RenderedCounter(WordCounter):
        def request_tokens(self, system, user, schema=None):
            rendered = llm.OpenAIChat().tokenize_body(system=system, user=user, schema=schema)["messages"]
            return super().request_tokens(*(message["content"] for message in rendered))

    source = evidence("1. Hill.", "2. Valley.")
    schema = {"recordDescription": "One numbered place.", "schemaNodes": [
        {"id": "site", "name": "site", "type": "string"}]}
    def entry(record, *_):
        site = record.split()[1].rstrip(".")
        return {"site": candidate(site, site)}
    model = Model(source, entry=entry)
    counter, posted = RenderedCounter(), []
    loop = '{"site":{"value":' + " \r" * 100 + ('"quote":' if internal else "")
    schemas = {}
    monkeypatch.setattr(llm, "bounded_grammar", lambda schema, limit: f"GRAMMAR {limit}")

    def post(url, *, json, **kwargs):
        posted.append(json)
        system, user = [message["content"] for message in json["messages"]]
        bounded = "structured_outputs" in json
        if not bounded:
            schemas[system] = json["response_format"]["json_schema"]["schema"]
        is_loop = system.startswith("You extract structured data from one record") and "1. Hill." in section(user, "RECORD")
        failed = is_loop and (not bounded or not recovery_ok)
        text = loop if failed else dumps(model(system, user, schemas[system]))
        return response(200, {"choices": [{"message": {"content": text}, "finish_reason": "length" if failed else "stop"}],
            "usage": {"prompt_tokens": WordCounter().request_tokens(system, user),
                      "completion_tokens": json["max_tokens"] if failed else 20}})

    monkeypatch.setattr(llm.requests, "post", post)
    result = unified.extract(None, source, request(schema), as_router(llm.OpenAIChat(model="fake/extractor")), counter=counter)
    entry_calls = [call for call in result["calls"] if call["stage"] == "entry"]
    assert [(call["ok"], call["recovered"]) for call in entry_calls] == [
        (False, recovery_ok), (recovery_ok, False), (True, False)]
    assert result["completeness"]["processing"] is recovery_ok
    assert result["records"] == [{"site": "Hill" if recovery_ok else None}, {"site": "Valley"}]
    entry_requests = [body for body in posted if body["messages"][0]["content"].startswith("You extract structured data from one record")]
    assert len(entry_requests) == 3
    assert entry_requests[1]["structured_outputs"] == {"grammar": "GRAMMAR 16"}
    assert "response_format" not in entry_requests[1]
    assert entry_requests[1]["messages"] == entry_requests[0]["messages"]
    assert entry_requests[1]["max_tokens"] == entry_requests[0]["max_tokens"] > 4096
    assert "response_format" in entry_requests[2]


@pytest.mark.parametrize("stage, text", [
    ("entry", '{"site":"cut'),
    ("discovery", '{"places":' + " " * 100),
    ("document", '{"title":' + " " * 100),
])
def test_only_an_entry_whitespace_loop_gets_a_recovery(monkeypatch, stage, text):
    from kei_exp.kie.extract import llm
    from tests.test_extract_llm import response
    posted = []
    def post(url, **kwargs):
        posted.append(kwargs["json"])
        return response(200, {"choices": [{"message": {"content": text}, "finish_reason": "length"}],
                              "usage": {"prompt_tokens": 10, "completion_tokens": 4096}})
    monkeypatch.setattr(llm.requests, "post", post)
    budget = unified._Budget(as_router(llm.OpenAIChat()), dict.fromkeys(("fields", "reasoning"), WordCounter()),
                             {stage: {"output_tokens": 4096}})
    calls, issues = [], []
    assert budget.ask(stage, 0, "Read", "Source", {"type": "object"}, calls, issues) is None
    assert len(posted) == len(calls) == 1 and not calls[0].recovered


@pytest.mark.parametrize("status", [400, 503])
def test_recovery_refusal_preserves_the_first_call_or_propagates_a_transient_error(monkeypatch, status):
    from kei_exp.kie.extract import llm
    from tests.test_extract_llm import response
    posted = []
    def post(url, **kwargs):
        body = kwargs["json"]
        posted.append(body)
        if "structured_outputs" in body:
            refused = requests.Response()
            refused.status_code, refused._content = status, b'{"error":"grammar refused"}'
            return refused
        return response(200, {"choices": [{"message": {"content": '{"site":' + " " * 100},
                                           "finish_reason": "length"}],
                              "usage": {"prompt_tokens": 10, "completion_tokens": 4096}})
    monkeypatch.setattr(llm.requests, "post", post)
    monkeypatch.setattr(llm, "bounded_grammar", lambda *_: "GRAMMAR")
    budget = unified._Budget(as_router(llm.OpenAIChat()), {"fields": WordCounter()},
                             {"entry": {"output_tokens": 4096}})
    calls, issues = [], []
    if status == 503:
        with pytest.raises(requests.HTTPError):
            budget.ask("entry", 0, "Read", "Source", {"type": "object"}, calls, issues)
    else:
        assert budget.ask("entry", 0, "Read", "Source", {"type": "object"}, calls, issues) is None
        assert len(calls) == 2 and calls[1].error == "HTTPError: HTTP 400"
        assert all(not call.ok and not call.recovered for call in calls)
    assert len(posted) == 2


@pytest.mark.parametrize("mode", ["bounded", "prompt-only"])
def test_an_already_bounded_or_prompt_only_entry_is_not_recovered(monkeypatch, mode):
    from kei_exp.kie.extract import llm
    from tests.test_extract_llm import response
    posted = []
    def post(url, **kwargs):
        body = kwargs["json"]
        posted.append(body)
        if mode == "prompt-only" and "response_format" in body:
            return response(400, text="response_format json_schema is not supported")
        return response(200, {"choices": [{"message": {"content": '{"site":' + " " * 100},
                                           "finish_reason": "length"}],
                              "usage": {"prompt_tokens": 10, "completion_tokens": 4096}})
    monkeypatch.setattr(llm.requests, "post", post)
    monkeypatch.setattr(llm, "bounded_grammar", lambda *_: "GRAMMAR")
    chat = llm.OpenAIChat(max_whitespace=16 if mode == "bounded" else None)
    budget = unified._Budget(as_router(chat), {"fields": WordCounter()},
                             {"entry": {"output_tokens": 4096}})
    calls, issues = [], []
    assert budget.ask("entry", 0, "Read", "Source", {"type": "object"}, calls, issues) is None
    assert len(posted) == len(calls) == (1 if mode == "bounded" else 2)
    assert all(not call.recovered for call in calls)

def test_unified_options_refuse_legacy_limits_and_record_no_character_limits():
    with pytest.raises(ValueError, match="record_chars"):
        run.ExtractRequest.model_validate({"schema": SCHEMA, "options": {
            "strategy": "catalog", "record_chars": 24_000, "unified": {"defaults": 12}}})
    with pytest.raises(ValueError, match="recipe"):
        run.ExtractRequest.model_validate({"schema": SCHEMA, "options": {
            "strategy": "catalog", "catalog": {"recipe": "numbered-catalogue-de@1"}, "unified": {"defaults": 12}}})
    assert request(overlap=0).options.dumped() == {"strategy": "catalog", "models": None,
                                                   "unified": {"defaults": 12, "overlap": 0}}
    for retired in (5, 10):  # only the current version is admitted; earlier ones are refused, never run
        with pytest.raises(ValueError, match="defaults"):
            request(defaults=retired)
    with pytest.raises(ValueError, match="verification"):  # the retired Pro switch
        request(verification=True)


def test_a_start_page_is_a_strict_one_based_integer_that_the_artifact_never_records():
    """The start page orders the work (service README, start_page); the artifact and its fingerprint are those of the
    request without it."""
    with_page = run.Options.model_validate({"strategy": "catalog", "unified": {"defaults": 12}, "start_page": 6})
    assert with_page.start_page == 6
    assert "start_page" not in with_page.dumped()
    assert with_page.dumped() == run.Options.model_validate({"strategy": "catalog", "unified": {"defaults": 12}}).dumped()
    assert run.Options.model_validate({"strategy": "article", "start_page": 400}).start_page == 400  # beyond the document: an order from its end
    for refused in (0, -1, "6", 6.0, True):  # strict, as UnifiedOptions is: a page is an integer, never coerced
        with pytest.raises(ValidationError):
            run.Options.model_validate({"strategy": "article", "start_page": refused})


def untimed(result: dict) -> str:
    calls = [{key: value for key, value in call.items() if key != "seconds"} for call in result["calls"]]
    rest = {key: value for key, value in result.items() if key not in ("started", "seconds", "calls")}
    return json.dumps({**rest, "calls": calls}, ensure_ascii=False, indent=2)


def test_entries_are_read_nearest_the_start_page_first_and_assembled_in_source_order():
    source = evidence("1. Adorf. Material: Holz.", "2. Bdorf. Material: Stein.", "3. Cdorf. Material: Gold.")
    plain, _ = extract(source)
    ordered, chat = extract(source, start_page=3)
    asked = [section(call["user"], "RECORD")[:8] for call in chat.calls
             if call["system"].startswith("You extract structured data")]
    assert asked == ["3. Cdorf", "2. Bdorf", "1. Adorf"]  # distance from page 3, then source order
    assert [record["label"] for record in ordered["records"]] == ["1", "2", "3"]  # assembled in source order
    assert untimed(ordered) == untimed(plain)  # the same artifact, whatever the order of work
    assert unified.work_order([{"ranges": [{"segment": "p1_s0"}]}, {"ranges": [{"segment": "p3_s0"}]},
                               {"ranges": [{"segment": "p2_s0"}]}, {"ranges": []}],
                              {"p1_s0": 1, "p2_s0": 2, "p3_s0": 3}, 2) == [2, 0, 1, 3]  # unknown page last
    assert unified.work_order([{"ranges": [{"segment": "p3_s0"}]}, {"ranges": [{"segment": "p1_s0"}]}],
                              {"p1_s0": 1, "p3_s0": 3}, None) == [0, 1]  # no start page: source order


def test_a_persistent_server_error_ends_with_its_entry_failed_and_visible():
    source = evidence("1. Adorf. Material: Holz.\n2. Bdorf. Material: Stein.")
    model = Model(source)

    def refusing(system, user, schema):
        if system.startswith("You extract structured data") and "Bdorf" in section(user, "RECORD"):
            raise server_error(500)
        return model(system, user, schema)
    for _ in range(2):  # each execution returns; nothing loops waiting for the entry to succeed
        result, _ = extract(source, refusing)
        assert [record["material"] for record in result["records"]] == ["Holz", None]
        assert result["processing"]["entries"]["failed"] == 1 and result["complete"] is False
        assert ("entry_window_failed", 1) in {(issue["code"], issue["record"]) for issue in result["issues"]}


def test_entries_run_concurrently_assemble_in_source_order():
    source = evidence("\n".join(f"{n}. Ort{n}. Material: M{n}." for n in range(1, 9)))
    chat = CountingChat(Model(source))
    result = unified.extract(None, source, request(), as_router(chat), counter=WordCounter(), chunks=4)
    assert [record["material"] for record in result["records"]] == [f"M{n}" for n in range(1, 9)]


# --- the cross-language contract ------------------------------------------------------------------------------------

def test_the_version_3_contract_fixture_is_what_the_service_produces(tmp_path, monkeypatch):
    """A unified artifact over a written canonical result, with the manifest and page files it was read from, so
    digests over non-ASCII text and evidence anchors stay pinned. Set `FREE_UPDATE_GOLDEN=1` to rewrite it after a
    reviewed contract change."""
    case = {"transcriber": "native", "source_name": "katalog.pdf", "pages": [{"page": 1, "units": [{"index": 0, "segments": [
        "Vorwort: Funde aus Schäfers Grabung. Title: Fundkatalog Süd.", "12. Adorf. Material: Bronze. Find: Nadel (2).",
        "第3号 北京出土 Material: Jade. Gilded."]}]}]}
    run_dir = catalogue.write(case, tmp_path / "run-contract")
    monkeypatch.setattr(unified, "datetime", SimpleNamespace(now=lambda tz=None: datetime(2026, 9, 29, 12, tzinfo=UTC)))
    monkeypatch.setattr(unified, "time", SimpleNamespace(monotonic=lambda: 100.0))
    source = load(run_dir)
    scoped = {**SCHEMA, "recordScope": "records"}  # as Studio sends a revision's declared scope, echoed and digested
    produced = unified.extract(run_dir, source, request(scoped), as_router(CountingChat(Model(source))),
                               counter=WordCounter())
    assert produced["complete"] is True and len(produced["records"]) == 2
    assert "extraction_id" not in produced["execution"] and not (run_dir / "extractions").exists()
    fixture = {"source": {"run_id": source.run_id, "generation": source.generation},
               "request": {"schema": scoped, "options": {"strategy": "catalog", "unified": {"defaults": 12}}},
               "manifest": json.loads((run_dir / "result" / "result.json").read_text(encoding="utf-8")),
               "pages": [json.loads((run_dir / "result" / "pages" / "1.json").read_text(encoding="utf-8"))],
               "artifact": produced}
    text = json.dumps(fixture, ensure_ascii=False, indent=2) + "\n"
    path = FIXTURES / "extract.result.v3.json"
    if os.environ.get("FREE_UPDATE_GOLDEN") == "1":
        path.write_text(text, encoding="utf-8")
    assert text == path.read_text(encoding="utf-8")


def test_the_defaults_and_option_bounds_match_the_shared_fixture():
    shared = json.loads((FIXTURES / "unified-catalog-options.json").read_text(encoding="utf-8"))
    assert {int(version): defaults for version, defaults in shared["defaults"].items()} == unified.DEFAULTS
    for options in shared["valid"]:
        assert unified.UnifiedOptions.model_validate(options).dumped() == options
    for options in shared["invalid"]:
        with pytest.raises(ValueError):
            unified.UnifiedOptions.model_validate(options)




@pytest.mark.parametrize('inside_table', [False, True])
def test_table_qualifications_are_shared_context_not_record_text(inside_table):
    note = 'Units and reference-marker meanings apply to every entry above.'
    table = 'Entry\tMaterial\n1. Alpha.\twood\n2. Beta.\tstone'
    qualifications = note + '\nUnrelated continuation.'
    source = Evidence('run-u', 'g1', 'd1', 'table.pdf', 1, (
        passage('p1_s0', table + ('\n' + qualifications if inside_table else ''), label='Table'),
        *(() if inside_table else (passage('p1_s1', qualifications),)),
        passage('p1_s2', 'Another section', label='SectionHeader'),
        passage('p1_s3', 'Unrelated text after the next heading.')))
    def boundaries(user):
        return {'places': [['L1', 'other', None], ['L2', 'record', '1.'], ['L3', 'record', '2.'],
                           ['L4', 'context', None], ['L5', 'other', None]],
                'begins_inside_record': False, 'ends_inside_record': False}
    result, chat = extract(source, Model(source, discovery=boundaries))
    reads = [c for c in chat.calls if c['system'].startswith('You extract structured')]
    assert len(reads) == 2
    for call in reads:
        assert note in section(call['user'], 'CONTEXT (not part of the record)')
        assert note not in section(call['user'], 'RECORD')
        assert 'Another section' not in section(call['user'], 'CONTEXT (not part of the record)')
        assert 'Unrelated continuation.' not in section(call['user'], 'CONTEXT (not part of the record)')
    assert all(r['segment'] != 'p1_s1' for e in result['discovery']['entries'] for r in e['ranges'])
    assert_accounted(source, result)


@pytest.mark.parametrize('lines', [1, 2, 4])  # 4: more than the CONTEXT_UNITS lines an entry keeps before it
def test_a_table_qualification_between_entries_is_shared_once(lines):
    notes = [f'Note {i} applies to every entry.' for i in range(lines)]
    source = Evidence('run-u', 'g1', 'd1', 'table.pdf', 1, (
        passage('p1_s0', '\n'.join(['Entry\tMaterial', '1. Alpha.\twood', *notes, '2. Beta.\tstone']), label='Table'),))
    def boundaries(user):
        return {'places': [['L1', 'other', None], ['L2', 'record', '1.'], ['L3', 'context', None],
                           [f'L{3 + lines}', 'record', '2.']],
                'begins_inside_record': False, 'ends_inside_record': False}
    result, chat = extract(source, Model(source, discovery=boundaries))
    reads = [c for c in chat.calls if c['system'].startswith('You extract structured')]
    assert len(reads) == 2
    for call in reads:
        context = section(call['user'], 'CONTEXT (not part of the record)')
        assert [context.count(note) for note in notes] == [1] * lines
    assert_accounted(source, result)


@pytest.mark.parametrize('ordinary_first', [False, True])
def test_ordinary_text_ends_table_qualifications_at_its_exact_range(ordinary_first):
    note, later_note = 'Units apply to the preceding entries.', 'Later shared qualifications.'
    paragraph = '\n'.join(['Ordinary narrative.', note] if ordinary_first else [note, 'Ordinary narrative.'])
    source = Evidence('run-u', 'g1', 'd1', 'table.pdf', 1, (
        passage('p1_s0', 'Entry\tMaterial\n1. Alpha.\twood\n2. Beta.\tstone', label='Table'),
        passage('p1_s1', paragraph), passage('p1_s2', later_note),
        passage('p1_s3', 'Another section', label='SectionHeader')))
    def boundaries(user):
        return {'places': [['L1', 'other', None], ['L2', 'record', '1.'], ['L3', 'record', '2.'],
                           ['L4', 'other' if ordinary_first else 'context', None],
                           ['L5', 'context' if ordinary_first else 'other', None],
                           ['L6', 'context', None], ['L7', 'other', None]],
                'begins_inside_record': False, 'ends_inside_record': False}
    result, chat = extract(source, Model(source, discovery=boundaries))
    for call in (c for c in chat.calls if c['system'].startswith('You extract structured')):
        context = section(call['user'], 'CONTEXT (not part of the record)')
        assert (note in context) == (not ordinary_first)
        assert later_note not in context and 'Ordinary narrative.' not in context
    assert_accounted(source, result)


def test_a_prefix_holds_back_the_entries_of_a_table_whose_following_notes_are_not_all_read():
    """Defaults 10 reads an entry before discovery ends only once its context is final (`table_notes`)."""
    source = Evidence('run-u', 'g1', 'd1', 'table.pdf', 2, (
        passage('p1_s0', '1. Alpha.\twood\n2. Beta.\tstone', label='Table'), passage('p1_s1', 'Units are cm.'),
        passage('p1_s2', 'Ordinary narrative.'), passage('p2_s0', '3. Gamma.\tclay', label='Table'),
        passage('p2_s1', 'Later units.')))

    def row(segment, start, end, entry=None, shared=False):
        return {'segment': segment, 'start': start, 'end': end, 'disposition': 'entry' if entry else 'other',
                'entry': entry} | ({'shared_context': True} if shared else {})
    rows = [row('p1_s0', 0, 14, 'one'), row('p1_s0', 15, 30, 'two'), row('p1_s1', 0, 13, shared=True),
            row('p1_s2', 0, 19), row('p2_s0', 0, 14, 'three'), row('p2_s1', 0, 12, shared=True)]
    entries = [{'id': name, 'label': None, 'context': [], 'ranges': [{k: each[k] for k in ('segment', 'start', 'end')}]}
               for name, each in (('one', rows[0]), ('two', rows[1]), ('three', rows[4]))]

    def read(count, complete=False):
        body = discovery.table_notes({'entries': entries, 'ledger': rows[:count]}, source, complete)
        return [(entry['id'], [each['segment'] for each in entry['context']]) for entry in body['entries']]
    # The segment read last may be read in part: more notes may follow in it, so the table's entries wait.
    assert read(3) == []
    # Ordinary text ends the notes wherever it is read, so the first table's entries are final with their note.
    assert read(4) == read(5) == [('one', ['p1_s1']), ('two', ['p1_s1'])]
    assert read(6) == [('one', ['p1_s1']), ('two', ['p1_s1'])]  # the second table's note may go on
    assert read(6, complete=True) == [('one', ['p1_s1']), ('two', ['p1_s1']), ('three', ['p2_s1'])]


def grave_lines(count=4):
    return [line for n in range(1, count + 1)
            for line in (f"Grave {n}. Inhumation.", "Finds:", f"1. Bowl {n}.", f"2. Pin {n}.")]


def numbered_children(user):
    return {"children": [[label, label, text.split()[0]] for label, text in re.findall(r"^\[(L\d+)\] (.*)$", user, re.M)
                         if re.match(r"\d+\. ", text)]}


def test_children_windows_never_cross_a_cut_so_a_prefix_carves_what_the_whole_body_does():
    """Defaults 10: `cuts` are the entries each discovery window settles. No children window crosses one, so the
    windows of the entries a prefix holds are the complete body's, whatever is found later."""
    source, body = one_window(grave_lines(), [[f"L{4 * n + 1}", "record", f"Grave {n + 1}"] for n in range(4)])
    asked, unanswered = [], ()

    class Pending(BaseException):
        pass

    def ask(record, system, user, schema, calls, issues):
        asked.append(user)
        if user in unanswered:
            raise Pending()
        return numbered_children(user)

    def carve(held=4, complete=True, **options):  # six lines a window: a grave and a half
        asked.clear()
        return discovery.children({**body, "entries": body["entries"][:held], "complete": complete}, source,
                                  "One grave or find.", lambda _s, user, _r: user.count("[L") <= 6, ask, **options)
    legacy = carve()
    assert len(asked) == 3 and len(legacy["entries"]) == 12 and legacy["complete"] is True
    # One discovery window settles nothing before the source ends: its cut is none, and the body is carved as before.
    asked_before = list(asked)
    assert carve(cuts=[3]) == legacy and asked == asked_before
    # Cut after grave 1 and after grave 3 (the last window's own cut, 4 here, is none): grave 1 alone, graves 2 and 3
    # in two windows, grave 4 alone.
    whole = carve(cuts=[1, 3, 4])
    windows = list(asked)
    assert len(windows) == 4 and whole["entries"] == legacy["entries"] and whole["complete"] is True
    # A prefix holding grave 1 asks its window alone; one holding graves 1 to 3 the first three windows. Grave 4,
    # after the last cut of a body that is not complete, waits.
    part = carve(1, False, cuts=[1])
    assert asked == windows[:1] and part["complete"] is False and part["entries"] == whole["entries"][:3]
    part = carve(4, False, cuts=[1, 3])
    assert asked == windows[:3] and part["complete"] is False and part["entries"] == whole["entries"][:9]
    # A cut beyond the entries held is not reached yet: a table's entries wait for its notes (`table_notes`).
    part = carve(2, False, cuts=[1, 3])
    assert asked == windows[:1] and part["entries"] == whole["entries"][:3]
    # A window not answered yet is no error: the others are asked, and only the entries before its first line's are
    # carved. Grave 2 begins in the second window.
    unanswered = (windows[1],)
    part = carve(cuts=[1, 3, 4], unanswered=(Pending,))
    assert asked == windows and part["complete"] is False and part["entries"] == whole["entries"][:3]
    unanswered = ()
    assert carve(cuts=[1, 3, 4], unanswered=(Pending,)) == whole


def test_a_line_that_fits_no_children_request_undoes_nothing_an_earlier_prefix_carved():
    """Found by review: a record found later (a label too long for any request) must not change the records a durable
    run of defaults 10 has already listed and saved. Its own batch asks no window; defaults 8 and 9 then ask none."""
    source, body = one_window(grave_lines(), [[f"L{4 * n + 1}", "record", f"Grave {n + 1}"] for n in range(4)])

    def ask(record, system, user, schema, calls, issues):
        return numbered_children(user)

    def carve(held, complete=True, **options):  # nothing of record 4 fits a request
        return discovery.children({**body, "entries": body["entries"][:held], "complete": complete}, source,
                                  "One grave or find.", lambda _s, user, _r: "RECORD 4" not in user, ask, **options)
    early = carve(2, False, cuts=[1, 2])
    late = carve(4, False, cuts=[1, 2, 3])
    final = carve(4, cuts=[1, 2, 3, 3])
    assert len(early["entries"]) == 6 and early["entries"] == final["entries"][:6]
    assert len(late["entries"]) == 9 and late["entries"] == final["entries"][:9]
    assert [entry["label"] for entry in final["entries"]][9:] == ["Grave 4"]
    assert final["children"] == {"windows": 3, "failed": 1} and [issue.code for issue in final["issues"]] == [
        "children_window_failed"]
    legacy = carve(4)
    assert legacy["children"] == {"windows": 0, "failed": 1} and len(legacy["entries"]) == 4

    def middle(held, complete=True, **options):  # nothing of record 2 fits: the batches around it are carved
        return discovery.children({**body, "entries": body["entries"][:held], "complete": complete}, source,
                                  "One grave or find.", lambda _s, user, _r: "RECORD 2" not in user, ask, **options)
    final = middle(4, cuts=[1, 2, 3, 3])
    assert [entry["label"] for entry in final["entries"]] == ["Grave 1", "1.", "2.", "Grave 2", "Grave 3", "1.", "2.",
                                                              "Grave 4", "1.", "2."]
    assert final["children"] == {"windows": 3, "failed": 1}
    assert middle(2, False, cuts=[1, 2])["entries"] == final["entries"][:4]


@pytest.mark.parametrize("variant", ["plain", "failed", "continued", "halved"])
def test_the_cuts_of_a_prefix_are_those_of_the_whole_discovery(variant):
    """`_assemble`: the entries each window settles do not depend on the windows read after it, also when a window
    fails, when a page reprints the open record's label and goes on with it, and when a window is read in halves."""
    pages = ["\n".join(grave_lines(8)[first:first + 8]) for first in range(0, 32, 8)]
    if variant == "continued":
        pages[2] = "Grave 4. Further finds.\n3. Cup 4.\n" + pages[2]
    source = evidence(*pages)

    def ask(record, system, user, schema, calls, issues):
        lines = re.findall(r"^\[(L\d+)\] (.*)$", section(user, "WINDOW"), re.M)
        if variant == "failed" and any(text.startswith("Grave 3.") for _, text in lines):
            return None
        if variant == "halved" and sum(text.startswith("Grave") for _, text in lines) == 2 and "Grave 5." in user:
            return None  # the third page is read again in halves
        after = section(user, "CONTEXT AFTER")
        return {"places": [[label, "record", text.split(".")[0]] for label, text in lines if text.startswith("Grave")],
                "begins_inside_record": not lines[0][1].startswith("Grave"),
                "ends_inside_record": bool(after) and not after.startswith("Grave")}

    class Pending(BaseException):
        pass

    def read(windows):
        def some(record, system, user, *rest):
            if f"Grave {2 * windows + 1}." in section(user, "WINDOW"):
                raise Pending()
            return ask(record, system, user, *rest)
        return discovery.discover(source, "grave", lambda *_: True, some, overlap=1, by="page", workers=1,
                                  splits=1 if variant == "halved" else 0, frontier=True, unanswered=(Pending,))
    whole = read(4)
    assert whole["complete"] and whole["cuts"] == sorted(whole["cuts"])
    if variant == "plain":  # each page holds two graves; the last one read may go on, so it waits
        assert whole["cuts"] == [1, 3, 5, 7] and len(whole["entries"]) == 8
    for windows in (1, 2, 3):
        part = read(windows)
        assert not part["complete"] and part["cuts"] == whole["cuts"][:len(part["cuts"])]
        assert part["entries"] == whole["entries"][:part["cuts"][-1]]


def test_record_starts_name_the_segment_and_label_of_each_record_a_read_window_found():
    from kei_exp.kie.extract.discovery import Window, _Seen, record_starts
    from kei_exp.kie.extract.windows import Unit
    window = Window((Unit("p1_s0", 0, 10), Unit("p1_s1", 0, 8)))
    seen = [_Seen(window, True, [(0, 0, "record", "1"), (1, 3, "other", None), (1, 4, "record", None)]),
            _Seen(window, False, [])]
    # Each with the text up to its window's next place, one segment's lines joined: a preview of its block.
    assert record_starts(seen) == [
        {"segment": "p1_s0", "label": "1", "ranges": [{"segment": "p1_s0", "start": 0, "end": 10},
                                                      {"segment": "p1_s1", "start": 0, "end": 3}]},
        {"segment": "p1_s1", "label": None, "ranges": [{"segment": "p1_s1", "start": 4, "end": 8}]}]


def test_a_continued_record_with_gaps_keeps_values_and_source_links_in_its_own_ranges():
    source = evidence("1. Adorf. Material: Bronze.\nIndex Adorf.\n1. Adorf. Gilded.\n"
                      "2. Bdorf. Material: Eisen.")
    result, _ = extract(source)
    assert len(result["records"]) == 2
    assert result["records"][0]["material"] == "Bronze"
    assert result["records"][0]["gilded"] is True
    owned = result["discovery"]["entries"][0]["ranges"]
    assert len(owned) == 2 and {row["segment"] for row in owned} == {"p1_s0"}
    assert [text(source, row) for row in owned] == ["1. Adorf. Material: Bronze.", "1. Adorf. Gilded."]
    assert_accounted(source, result)
    for field, raw in (("material", "Bronze"), ("gilded", "Gilded")):
        links = [link for link in result["evidence"] if link["path"] == ["records", 0, field]]
        assert len(links) == 1
        assert links[0]["raw"] == raw
        start = source.passages[0].text.index(raw)
        assert links[0]["spans"] == [{"segment": "p1_s0", "start": start, "end": start + len(raw)}]


@pytest.mark.parametrize("by_page", [False, True])
def test_discovery_unique_labels_reconciles_non_adjacent_repeats_and_defers_prefix(by_page):
    source = evidence(
        "Intro heading\nOBJ-001 Primary description.",
        "OBJ-002 Second object.",
        "Repeated heading\nOBJ-001 Repeat notice pointing back.",
    )

    def ask(record, system, user, schema, calls, issues):
        lines = re.findall(r"^\[(L\d+)\] (.*)$", section(user, "WINDOW"), re.M)
        places = []
        for label, text_line in lines:
            if text_line.startswith(("OBJ-001", "OBJ-002")):
                places.append([label, "record", text_line.split()[0]])
            elif text_line.endswith("heading"):
                places.append([label, "other", None])
        return {"places": places, "begins_inside_record": False, "ends_inside_record": False}

    kept_plain = discovery.discover(
        source, "Object", lambda *_: True, ask, overlap=0, splits=0,
        by="page" if by_page else "budget", unique_labels=False,
    )
    assert [e["id"] for e in kept_plain["entries"]] == ["p1_s0@14", "p2_s0@0", "p3_s0@17"]

    reconciled = discovery.discover(
        source, "Object", lambda *_: True, ask, overlap=0, splits=0,
        by="page" if by_page else "budget", unique_labels=True,
    )
    entries = reconciled["entries"]
    assert [e["label"] for e in entries] == ["OBJ-001", "OBJ-002"]
    assert entries[0]["id"] == "p1_s0@14"
    assert [r["segment"] for r in entries[0]["context"]] == ["p1_s0"]
    assert [text(source, r) for r in entries[0]["ranges"]] == [
        "OBJ-001 Primary description.", "OBJ-001 Repeat notice pointing back.",
    ]

    class Pending(BaseException):
        pass

    def partial_ask(record, system, user, *rest):
        if "OBJ-002" in section(user, "WINDOW"):
            raise Pending()
        return ask(record, system, user, *rest)

    if by_page:
        prefix = discovery.discover(
            source, "Object", lambda *_: True, partial_ask, overlap=0, splits=0,
            by="page", frontier=True, unanswered=(Pending,), unique_labels=True,
        )
        assert not prefix["complete"]
        assert prefix["entries"] == []


def test_discovery_unique_labels_preserves_unresolved_end_and_drops_cross_gap_children():
    source = evidence("OBJ-001 Start.", "OBJ-002 Middle.", "OBJ-001 Repeat.")

    def ask_unresolved(record, system, user, schema, calls, issues):
        win = section(user, "WINDOW")
        if "OBJ-001 Start." in win:
            return {"places": [["L1", "record", "OBJ-001"]], "begins_inside_record": False, "ends_inside_record": True}
        if "OBJ-002 Middle." in win:
            return {"places": [["L1", "record", "OBJ-002"]], "begins_inside_record": False, "ends_inside_record": False}
        return {"places": [["L1", "record", "OBJ-001"]], "begins_inside_record": False, "ends_inside_record": False}

    body = discovery.discover(source, "Object", lambda *_: True, ask_unresolved, overlap=0, splits=0,
                              by="page", unique_labels=True)
    assert body["entries"][0]["end"] == "unresolved"

    # A child spanning across the non-contiguous fragment gap of OBJ-001 is rejected.
    clean = discovery.discover(
        evidence("OBJ-001 Start.\nChild inside start.", "OBJ-002 Middle.", "OBJ-001 Repeat."),
        "Object", lambda *_: True,
        lambda r, s, u, sc, c, i: {
            "places": [[re.findall(r"^\[(L\d+)\]", line)[0], "record", line.split()[1]]
                       for line in section(u, "WINDOW").splitlines() if "OBJ-" in line],
            "begins_inside_record": False, "ends_inside_record": False,
        },
        overlap=0, splits=0, by="page", unique_labels=True,
    )
    carved = discovery.children(
        clean, evidence("OBJ-001 Start.\nChild inside start.", "OBJ-002 Middle.", "OBJ-001 Repeat."),
        "Object", lambda *_: True,
        lambda r, s, u, sc, c, i: {"children": [["L2", "L3", None]]},
    )
    assert [issue.code for issue in carved["issues"]] == ["child_dropped"]
    assert len(carved["entries"]) == 2


def test_unified_extract_reconciles_record_identity_and_isolates_repeated_fragments():
    identity_schema = {
        "recordDescription": "An archival object entry.",
        "schemaNodes": [
            {"id": "rid", "name": "record_id", "type": "verbatim-string", "recordIdentity": True,
             "description": "Catalog ID like OBJ-001"},
            {"id": "title", "name": "title", "type": "string"},
            {"id": "obs", "name": "observations", "type": "array", "children": [
                {"id": "sid", "name": "sample_id", "type": "string"},
                {"id": "cnt", "name": "count", "type": "integer"},
            ]},
        ],
    }
    table_text = "S1 42"
    table1 = PageTable(rows=1, columns=2, producer="docling", cells=[
        TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, start=0, end=2, text="S1", role=None, bbox_pt=(0.0, 0.0, 1.0, 1.0)),
        TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, start=3, end=5, text="42", role=None, bbox_pt=(1.0, 0.0, 2.0, 1.0)),
    ])
    table2 = PageTable(rows=1, columns=2, producer="docling", cells=[
        TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, start=0, end=2, text="S1", role=None, bbox_pt=(0.0, 0.0, 1.0, 1.0)),
        TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, start=3, end=5, text="42", role=None, bbox_pt=(1.0, 0.0, 2.0, 1.0)),
    ])
    source = Evidence(
        run_id="run-id", generation="g1", digest="d1", source_name="catalog.pdf", page_count=3,
        passages=(
            passage("p1_s0", "OBJ-001. Primary Bowl."),
            passage("p1_s1", table_text, label="Table", table=table1),
            passage("p2_s0", "OBJ-002. Jar."),
            passage("p3_s0", "Repeat of OBJ-001. Primary Bowl."),
            passage("p3_s1", table_text, label="Table", table=table2),
        ),
    )

    discovery_prompts = []
    entry_prompts = []

    def ask_model(system, user, schema):
        if system.startswith("You find where records begin"):
            discovery_prompts.append(system)
            lines = re.findall(r"^\[(L\d+)(?: heading| table row)?\] (.*)$", section(user, "WINDOW"), re.M)
            places = []
            for label, line_text in lines:
                if match := re.search(r"(OBJ-\d{3})", line_text):
                    places.append([label, "record", match[1]])
            return {
                "places": places,
                "begins_inside_record": bool(lines) and lines[0][1].startswith(("Detail", "S1")),
                "ends_inside_record": bool(lines) and (
                    "Primary Bowl." in lines[-1][1] and "Repeat" not in lines[-1][1]
                    or lines[-1][1].startswith("Detail")
                ),
            }
        if system.startswith("You list the records printed inside"):
            return {"children": []}
        if system.startswith("You extract structured data from one record"):
            rec = section(user, "RECORD")
            entry_prompts.append((user, rec))
            if "OBJ-002" in rec:
                return {
                    "record_id": candidate("OBJ-002", "OBJ-002"),
                    "title": candidate("Jar", "Jar"),
                    "observations": None,
                }
            return {
                "record_id": candidate("OBJ-001", "OBJ-001"),
                "title": candidate("Primary Bowl", "Primary Bowl"),
                "observations": [{
                    "sample_id": candidate("S1", "S1"),
                    "count": candidate(42, "42"),
                    unified.ITEM: "S1 42",
                }],
            }
        raise AssertionError(system)

    # First run in single window: prompt shows [...] between the two OBJ-001 fragments and grounds table cell to p1_s1.
    result, _ = extract(source, ask_model, schema=identity_schema)
    assert "uniquely identified by its record_id" in discovery_prompts[0]
    assert "Catalog ID like OBJ-001" in discovery_prompts[0]
    assert [record["record_id"] for record in result["records"]] == ["OBJ-001", "OBJ-002"]
    assert any("[...]" in rec for _, rec in entry_prompts)
    obs_links = [link for link in result["evidence"] if link["path"][:3] == ["records", 0, "observations"]]
    assert {span["segment"] for link in obs_links for span in link["spans"]} == {"p1_s1"}

    # Second run with tight input_tokens forcing separate windows on OBJ-001: no window's overlap crosses fragments.
    entry_prompts.clear()
    multi_source = Evidence(
        run_id="run-id2", generation="g1", digest="d2", source_name="catalog.pdf", page_count=3,
        passages=(
            passage("p1_s0", "OBJ-001. Primary Bowl.\n" + "\n".join(f"Detail line {i}. " + " ".join(["item"] * 15) for i in range(30))),
            passage("p1_s1", table_text, label="Table", table=table1),
            passage("p2_s0", "OBJ-002. Jar."),
            passage("p3_s0", "Repeat of OBJ-001. Primary Bowl."),
        ),
    )
    multi_result, _ = extract(multi_source, ask_model, schema=identity_schema, input_tokens=520, output_tokens=64, overlap=2)
    assert [record["record_id"] for record in multi_result["records"]] == ["OBJ-001", "OBJ-002"]
    obj1_prompts = [full for full, rec in entry_prompts if "OBJ-002" not in rec]
    assert len(obj1_prompts) >= 3
    assert all("[...]" not in rec for _, rec in entry_prompts)
    # Earlier text / later text must never leak across the fragment break between p1 and p3.
    for full_user in obj1_prompts:
        if "Repeat of OBJ-001" in section(full_user, "RECORD"):
            assert "S1 42" not in section(full_user, "EARLIER TEXT")
            assert "Detail" not in section(full_user, "EARLIER TEXT")
        else:
            assert "Repeat of OBJ-001" not in section(full_user, "LATER TEXT")


# --- entry_version 12: cross-page table row continuation & unique-key fallback -------------------------------------

def _crosspage_photo88_fixture(*, midword: bool = False, furniture: tuple[Passage, ...] = (),
                               withheld: tuple[Passage, ...] = (),
                               header_rows_p2: list[tuple[list[str], str]] = (),
                               p2_rowspan: int = 1, p2_colspan: int | None = None,
                               p2_extra_col: bool = False, p2_key: str = ""):
    if midword:
        desc1, desc2 = "Oversigtsbillede af felt 111 mod vest.", ""
        # Mid-word split: "vest" + "ligt" -> "vestligt"
        p1_desc = "Oversigtsbillede af udgravningsfeltet fra nord"
        p2_desc = "vest, A42"
        dup_desc = "Oversigtsbillede af udgravningsfeltet fra nordvest, A42"
    else:
        p1_desc = "Oversigtsbillede af feltet set fra"
        p2_desc = "nordøst, A42"
        dup_desc = "Oversigtsbillede af feltet set fra nordøst, A42"
    first = replace(
        table_passage([
            ["87", dup_desc, "N", "1/5", "2020"],
            ["88", p1_desc, "NV", "2/5", "2020"],
        ], "\t"),
        id="p1_s1", index=1, page=1,
    )
    p2_rows: list[list[str]] = []
    p2_roles: list[str | None] = []
    for row_vals, role in header_rows_p2:
        p2_rows.append(row_vals)
        p2_roles.append(role)
    cont_row = [p2_key, p2_desc, "", "", ""] + ([""] if p2_extra_col else [])
    p2_rows.append(cont_row)
    p2_roles.append("data")
    p2_rows.append(["89", "Nærbillede af profil mod øst.", "Ø", "3/5", "2020"] + ([""] if p2_extra_col else []))
    p2_roles.append("data")
    second_raw = table_passage(p2_rows, "\t")
    updated_cells = []
    cont_idx = len(header_rows_p2)
    for c in second_raw.table.cells:
        role = p2_roles[c.row]
        upd: dict[str, Any] = {"role": role}
        if c.row == cont_idx and c.column == 1:
            if p2_rowspan != 1:
                upd["rowspan"] = p2_rowspan
            if p2_colspan is not None:
                upd["colspan"] = p2_colspan
        updated_cells.append(c.model_copy(update=upd))
    second = replace(
        second_raw, id="p2_s0", index=0, page=2,
        table=second_raw.table.model_copy(update={"cells": updated_cells}),
    )
    passages_list = [passage("p1_s0", "1. Utterslev Mose."), first, *furniture, second]
    source = Evidence(
        run_id="run-v12", generation="g1", digest="d-v12", source_name="kbm4412.pdf",
        page_count=2, passages=tuple(passages_list), withheld=withheld,
    )
    return source, p1_desc, p2_desc, dup_desc


@pytest.mark.parametrize("mode", ["full_quote", "first_quote", "tail_quote", "single_continuation_cell", "no_join_space"])
def test_v12_recovers_crosspage_split_with_nonempty_trailing_cols_and_duplicate_prev_row(mode):
    midword = mode == "no_join_space"
    source, p1_desc, p2_desc, dup_desc = _crosspage_photo88_fixture(midword=midword)
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    def entry(record, user, reply_schema):
        if mode == "full_quote":
            val, quo = dup_desc, f"{p1_desc} {p2_desc}"
        elif mode == "first_quote":
            val, quo = dup_desc, p1_desc
        elif mode == "tail_quote":
            val, quo = dup_desc, p2_desc
        elif mode == "single_continuation_cell":
            val, quo = p2_desc, p2_desc
        else:
            val, quo = dup_desc, dup_desc
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(val, quo)}]}

    result, _ = extract(source, Model(source, entry=entry), schema=schema, entry_version=12)
    link = next(l for l in result["evidence"] if l["path"][-1] == "description")
    assert link["support"] == "literal"
    if mode == "single_continuation_cell":
        assert [(s["segment"], s["start"], s["end"]) for s in link["spans"]] == [
            ("p2_s0", source.passages[2].table.cells[1].start, source.passages[2].table.cells[1].end)
        ]
    else:
        assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]
    # Never anchor to row 0 (photo 87) on page 1.
    r0_c1 = source.passages[1].table.cells[1]
    assert not any(s["segment"] == "p1_s1" and s["start"] < r0_c1.end for s in link["spans"])

    if mode == "full_quote":
        # v10 baseline fails with quote_outside_item_row on the exact same fixture.
        res10, _ = extract(source, Model(source, entry=entry), schema=schema, entry_version=10)
        assert not [l for l in res10["evidence"] if l["path"][-1] == "description"]
        assert res10["proposed"][0]["reason"] == "quote_outside_item_row"


def test_v12_skips_furniture_and_folio_but_blocks_intervening_prose_withheld_and_mismatch():
    # Allowed: PageFooter + unlabelled folio "18".
    folio = Passage(id="p1_s2", page=1, index=2, text="18", label="Text",
                    bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    footer = Passage(id="p1_s3", page=1, index=3, text="KBM 4412", label="PageFooter",
                     bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    source_ok, p1_desc, p2_desc, dup_desc = _crosspage_photo88_fixture(furniture=(folio, footer))
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    def entry(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, f"{p1_desc} {p2_desc}")}]}

    res_ok, _ = extract(source_ok, Model(source_ok, entry=entry), schema=schema, entry_version=12)
    link = next(l for l in res_ok["evidence"] if l["path"][-1] == "description")
    assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]

    # Blocked: intervening prose, withheld passage, column mismatch, rowspan > 1, colspan mismatch, non-blank key.
    prose = Passage(id="p1_s2", page=1, index=2, text="Bemærkninger til fotoplanen.", label="Text",
                    bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    wh = Passage(id="p1_s2", page=1, index=2, text="Withheld note", label="Text",
                 bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block", status="withheld")
    blocked_cases = [
        _crosspage_photo88_fixture(furniture=(prose,))[0],
        _crosspage_photo88_fixture(withheld=(wh,))[0],
        _crosspage_photo88_fixture(p2_extra_col=True)[0],
        _crosspage_photo88_fixture(p2_rowspan=2)[0],
        _crosspage_photo88_fixture(p2_colspan=2)[0],
        _crosspage_photo88_fixture(p2_key="88b")[0],
    ]
    for blocked_src in blocked_cases:
        res_bad, _ = extract(blocked_src, Model(blocked_src, entry=entry), schema=schema, entry_version=12)
        assert not [l for l in res_bad["evidence"] if l["path"][-1] == "description"]
        assert res_bad["proposed"][0]["reason"] == "quote_outside_item_row"


def test_v12_handles_repeated_header_rows_and_preserves_headerless_row0():
    # Case 1: repeated header on p2 tagged column_header -> skipped, continuation at row 1.
    header_p1 = table_passage([
        ["Foto", "Beskrivelse", "Retning", "Dato", "År"],
        ["87", "Oversigtsbillede af feltet set fra nordøst, A42", "N", "1/5", "2020"],
        ["88", "Oversigtsbillede af feltet set fra", "NV", "2/5", "2020"],
    ], "\t")
    p1_cells = [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                for c in header_p1.table.cells]
    p1 = replace(header_p1, id="p1_s1", index=1, page=1, table=header_p1.table.model_copy(update={"cells": p1_cells}))
    header_p2 = table_passage([
        ["Foto", "Beskrivelse", "Retning", "Dato", "År"],
        ["", "nordøst, A42", "", "", ""],
        ["89", "Nærbillede af profil.", "Ø", "3/5", "2020"],
    ], "\t")
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    def entry(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate("Oversigtsbillede af feltet set fra nordøst, A42",
                                                   "Oversigtsbillede af feltet set fra nordøst, A42")}]}

    for p2_row0_role in ("column_header", "data"):
        p2_cells = [c.model_copy(update={"role": p2_row0_role if c.row == 0 else "data"})
                    for c in header_p2.table.cells]
        p2 = replace(header_p2, id="p2_s0", index=0, page=2, table=header_p2.table.model_copy(update={"cells": p2_cells}))
        src = Evidence(run_id="r", generation="g", digest="d", source_name="h.pdf", page_count=2,
                       passages=(passage("p1_s0", "1. Utterslev Mose."), p1, p2))
        res, _ = extract(src, Model(src, entry=entry), schema=schema, entry_version=12)
        link = next(l for l in res["evidence"] if l["path"][-1] == "description")
        assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]

    # Case 2: headerless p1 whose row 0 accidentally equals p2's row 0 (both data) must NOT be skipped as header.
    p1_no_hdr = replace(p1, table=p1.table.model_copy(update={
        "cells": [c.model_copy(update={"role": "data"}) for c in p1.table.cells]
    }))
    p2_no_hdr = replace(header_p2, id="p2_s0", index=0, page=2, table=header_p2.table.model_copy(update={
        "cells": [c.model_copy(update={"role": "data"}) for c in header_p2.table.cells]
    }))
    src_no_hdr = Evidence(run_id="r", generation="g", digest="d", source_name="nh.pdf", page_count=2,
                          passages=(passage("p1_s0", "1. Utterslev Mose."), p1_no_hdr, p2_no_hdr))
    res_no_hdr, _ = extract(src_no_hdr, Model(src_no_hdr, entry=entry), schema=schema, entry_version=12)
    assert not [l for l in res_no_hdr["evidence"] if l["path"][-1] == "description"]
    assert res_no_hdr["proposed"][0]["reason"] == "quote_outside_item_row"


def test_v12_repairs_near_crosspage_quote_without_sibling_leakage():
    source, p1_desc, p2_desc, dup_desc = _crosspage_photo88_fixture()
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}
    # Two-character typo in long cross-page quote (>= NEAR=40 normalised chars).
    typo_quote = f"{p1_desc} {p2_desc}".replace("Oversigtsbillede", "Oversigtsbilede").replace("nordøst", "nordost")

    def entry(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, typo_quote)}]}

    result, _ = extract(source, Model(source, entry=entry), schema=schema, entry_version=12)
    link = next(l for l in result["evidence"] if l["path"][-1] == "description")
    assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]
    assert any(issue["code"] == "quote_repaired" for issue in result["issues"])


def test_v12_unique_key_fallback_on_missing_or_multicell_item_text():
    source, p1_desc, p2_desc, dup_desc = _crosspage_photo88_fixture()
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    # 1. Missing _item_text or multi-cell _item_text still anchors to photo 88 via unique col-0 key and links cross-page.
    for item_text in (None, f"88\t{p1_desc}"):
        def entry_ok(record, user, reply_schema, item_text=item_text):
            return {"rows": [{"_item_text": item_text, "row_number": candidate("88", "88"),
                              "description": candidate(dup_desc, f"{p1_desc} {p2_desc}")}]}

        res, _ = extract(source, Model(source, entry=entry_ok), schema=schema, entry_version=12)
        link = next(l for l in res["evidence"] if l["path"][-1] == "description")
        assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]

    # 2. Stolen sibling quote (photo 89) with _item_text=None is still rejected as quote_outside_item_row.
    def entry_stolen(record, user, reply_schema):
        return {"rows": [{"_item_text": None, "row_number": candidate("88", "88"),
                          "description": candidate("Nærbillede af profil mod øst.", "Nærbillede af profil mod øst.")}]}

    res_stolen, _ = extract(source, Model(source, entry=entry_stolen), schema=schema, entry_version=12)
    assert not [l for l in res_stolen["evidence"] if l["path"][-1] == "description"]
    assert res_stolen["proposed"][0]["reason"] == "quote_outside_item_row"

    # 3. Non-col-0 key (col 1) with active cross-page continuation on last row resolves via continuation disambiguation.
    t1 = replace(table_passage([
        ["x", "87", dup_desc, "N"],
        ["y", "88", p1_desc, "NV"],
    ], "\t"), id="p1_s1", index=1, page=1)
    t2 = replace(table_passage([
        ["", "", p2_desc, ""],
        ["z", "89", "Nærbillede.", "Ø"],
    ], "\t"), id="p2_s0", index=0, page=2)
    src_col1 = Evidence(run_id="r", generation="g", digest="d", source_name="c1.pdf", page_count=2,
                        passages=(passage("p1_s0", "1. Utterslev Mose."), t1, t2))

    def entry_col1(record, user, reply_schema):
        return {"rows": [{"_item_text": None, "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, f"{p1_desc} {p2_desc}")}]}

    res_col1, _ = extract(src_col1, Model(src_col1, entry=entry_col1), schema=schema, entry_version=12)
    link_col1 = next(l for l in res_col1["evidence"] if l["path"][-1] == "description")
    assert [s["segment"] for s in link_col1["spans"]] == ["p1_s1", "p2_s0"]

    # 4. Non-key conflicting columns (col 1 vs col 2) without col-0 key or continuation remain unanchored.
    t_nonkey = replace(table_passage([["x", "Skull", "Alpha"], ["y", "Tibia", "Beta"]], "\t"),
                       id="p1_s1", index=1, page=1)
    src_nonkey = replace(evidence("1. Remains."), passages=(passage("p1_s0", "1. Remains."), t_nonkey))
    schema_nk = {"recordDescription": "One entry.", "schemaNodes": [
        {"id": "parts", "name": "parts", "type": "array", "children": [
            {"id": "a", "name": "a", "type": "string"},
            {"id": "b", "name": "b", "type": "string"}]}]}

    def entry_nk(record, user, reply_schema):
        return {"parts": [{"_item_text": None, "a": candidate("Skull", "Skull"),
                           "b": candidate("Beta", "Beta")}]}

    res_nk, _ = extract(src_nonkey, Model(src_nonkey, entry=entry_nk), schema=schema_nk, entry_version=12)
    links_nk = [l for l in res_nk["evidence"] if l["path"][2] == "parts"]
    assert [l["cell"] for l in links_nk] == ["r0_c1", "r1_c2"]
    assert all(l["item"] is None for l in links_nk)


def test_v12_prompt_clause_applies_only_to_v12_with_object_arrays_and_crosspage_continuation():
    prose_source = evidence("1. Utterslev Mose. Foto 88.")
    xpage_source, _, _, _ = _crosspage_photo88_fixture()
    array_schema = {"recordDescription": "One register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"}]}]}
    flat_schema = {"recordDescription": "One site.", "schemaNodes": [
        {"id": "site", "name": "site", "type": "string"}]}

    def entry_system(src, ver, schema):
        settings = {"entry_version": ver} if ver is not None else {}
        _, chat = extract(src, schema=schema, **settings)
        entry_calls = [c for c in chat.calls if c["system"].startswith("You extract structured data")]
        assert entry_calls
        return entry_calls[0]["system"]

    # 1. Single-page / prose-only entry stays byte-identical to v10 even under v12 + object array.
    assert unified.CROSS_PAGE_TABLE_ROW_V12.strip() not in entry_system(prose_source, 12, array_schema)
    assert entry_system(prose_source, 12, array_schema) == entry_system(prose_source, 10, array_schema)

    # 2. Genuine blank-key cross-page continuation injects the clause only for v12 + object array.
    for ver, schema, expected in (
        (12, array_schema, True),
        (12, flat_schema, False),
        (10, array_schema, False),
        (11, array_schema, False),
        (None, array_schema, False),
    ):
        has_clause = unified.CROSS_PAGE_TABLE_ROW_V12.strip() in entry_system(xpage_source, ver, schema)
        assert has_clause is expected

    # 3. Non-blank row on page 2 or intervening prose must NOT inject the clause.
    prose_blocker = Passage(id="p1_s2", page=1, index=2, text="Bemærkninger.", label="Text",
                            bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    for blocked_src in (
        _crosspage_photo88_fixture(p2_key="89")[0],
        _crosspage_photo88_fixture(furniture=(prose_blocker,))[0],
    ):
        assert unified.CROSS_PAGE_TABLE_ROW_V12.strip() not in entry_system(blocked_src, 12, array_schema)

    # 4. Folio + PageFooter furniture and repeated header + blank-key continuation still inject the clause.
    folio = Passage(id="p1_s2", page=1, index=2, text="18", label="Text",
                    bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    footer = Passage(id="p1_s3", page=1, index=3, text="KBM 4412", label="PageFooter",
                     bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    folio_src, _, _, _ = _crosspage_photo88_fixture(furniture=(folio, footer))
    assert unified.CROSS_PAGE_TABLE_ROW_V12.strip() in entry_system(folio_src, 12, array_schema)

    p1_raw = table_passage([
        ["Foto", "Beskrivelse", "Retning"],
        ["88", "Oversigtsbillede af feltet set fra", "NV"],
    ], "\t")
    p1_hdr = replace(
        p1_raw, id="p1_s1", index=1, page=1,
        table=p1_raw.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in p1_raw.table.cells]
        }),
    )
    p2_raw = table_passage([
        ["Foto", "Beskrivelse", "Retning"],
        ["", "nordøst, A42", ""],
    ], "\t")
    p2_hdr = replace(
        p2_raw, id="p2_s0", index=0, page=2,
        table=p2_raw.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in p2_raw.table.cells]
        }),
    )
    repeated_hdr_src = Evidence(
        run_id="r-hdr", generation="g1", digest="d-hdr", source_name="hdr.pdf", page_count=2,
        passages=(passage("p1_s0", "1. Utterslev Mose."), p1_hdr, p2_hdr),
    )
    assert unified.CROSS_PAGE_TABLE_ROW_V12.strip() in entry_system(repeated_hdr_src, 12, array_schema)


def test_v12_mislabeled_column_header_on_blank_key_continuation():
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    # 1. Docling labels p2 row 0 continuation cell as column_header while key cell r0_c0 is blank:
    #    since it does NOT match p1's column_header row 0, it must still be linked as row 88's continuation.
    p1_raw = table_passage([
        ["Foto", "Beskrivelse", "Retning"],
        ["87", "Oversigtsbillede af feltet set fra nordøst, A42", "N"],
        ["88", "Oversigtsbillede af feltet set fra", "NV"],
    ], "\t")
    p1 = replace(
        p1_raw, id="p1_s1", index=1, page=1,
        table=p1_raw.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in p1_raw.table.cells]
        }),
    )
    p2_raw = table_passage([
        ["", "nordøst, A42", ""],
        ["89", "Nærbillede af profil.", "Ø"],
    ], "\t")
    p2 = replace(
        p2_raw, id="p2_s0", index=0, page=2,
        table=p2_raw.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if (c.row == 0 and c.column == 1) else "data"})
                      for c in p2_raw.table.cells]
        }),
    )
    src = Evidence(run_id="r", generation="g", digest="d", source_name="mislabeled.pdf", page_count=2,
                   passages=(passage("p1_s0", "1. Utterslev Mose."), p1, p2))

    def entry_ok(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate("Oversigtsbillede af feltet set fra nordøst, A42",
                                                   "Oversigtsbillede af feltet set fra nordøst, A42")}]}

    res, _ = extract(src, Model(src, entry=entry_ok), schema=schema, entry_version=12)
    link = next(l for l in res["evidence"] if l["path"][-1] == "description")
    assert [s["segment"] for s in link["spans"]] == ["p1_s1", "p2_s0"]

    # 2. Docling mislabels a non-matching NEW row on p2 row 0 ("89") as column_header, followed by row 1
    #    with a blank key ("part B of 89"): must NOT skip row 0 as header and must reject merging row 1 into 88.
    p2_new_raw = table_passage([
        ["89", "New item part A", "Ø"],
        ["", "part B of 89", ""],
    ], "\t")
    p2_new = replace(
        p2_new_raw, id="p2_s0", index=0, page=2,
        table=p2_new_raw.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in p2_new_raw.table.cells]
        }),
    )
    src_new = Evidence(run_id="r2", generation="g", digest="d", source_name="newrow.pdf", page_count=2,
                       passages=(passage("p1_s0", "1. Utterslev Mose."), p1, p2_new))

    def entry_bad(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate("Oversigtsbillede af feltet set fra part B of 89",
                                                   "part B of 89")}]}

    res_bad, _ = extract(src_new, Model(src_new, entry=entry_bad), schema=schema, entry_version=12)
    assert not [l for l in res_bad["evidence"] if l["path"][-1] == "description"]
    assert res_bad["proposed"][0]["reason"] == "quote_outside_item_row"


def test_v12_accepts_whole_row_plus_continuation_quote_and_anchors_aligned_cells():
    first = replace(table_passage([["A-1", "Skull", ""], ["A-2", "Bone fragments,", ""]], "\t"), id="p1_s1", index=1, page=1)
    second = replace(table_passage([["", "probably tibia", ""], ["A-3", "Iron nail", ""]], "\t"), id="p2_s0", index=0, page=2)
    source = Evidence(run_id="r", generation="g", digest="d", source_name="whole_row.pdf", page_count=2,
                      passages=(passage("p1_s0", "1. Remains."), first, second))
    schema = {"recordDescription": "One entry.", "schemaNodes": [
        {"id": "parts", "name": "parts", "type": "array", "children": [
            {"id": "number", "name": "number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    # Whole row + continuation quote ("A-2\tBone fragments,\n\tprobably tibia") must anchor description strictly to r1_c1 + r0_c1.
    def entry_whole_row(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-2", "number": candidate("A-2", "A-2"),
                           "description": candidate("Bone fragments, probably tibia", "A-2\tBone fragments,\n\tprobably tibia")}]}

    res, _ = extract(source, Model(source, entry=entry_whole_row), schema=schema, entry_version=12)
    link = next(l for l in res["evidence"] if l["path"][-1] == "description")
    r1_c1 = first.table.cells[4]
    r0_c1 = second.table.cells[1]
    assert [(s["segment"], s["start"], s["end"]) for s in link["spans"]] == [
        ("p1_s1", r1_c1.start, r1_c1.end),
        ("p2_s0", r0_c1.start, r0_c1.end),
    ]

    # Touching a sibling row (A-1) in the local segment or two distinct continuation columns is still rejected.
    def entry_sibling(record, user, reply_schema):
        return {"parts": [{"_item_text": "A-2", "number": candidate("A-2", "A-2"),
                           "description": candidate("Skull\nA-2\tBone fragments,\n\tprobably tibia",
                                                    "Skull\nA-2\tBone fragments,\n\tprobably tibia")}]}

    res_sib, _ = extract(source, Model(source, entry=entry_sibling), schema=schema, entry_version=12)
    assert not [l for l in res_sib["evidence"] if l["path"][-1] == "description"]
    assert res_sib["proposed"][0]["reason"] == "quote_outside_item_row"


def test_v12_verbatim_crosspage_quote_spanning_trailing_cols_folio_and_repeated_header():
    schema = {"recordDescription": "One numbered photo register.", "schemaNodes": [
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "row_number", "name": "row_number", "type": "string"},
            {"id": "description", "name": "description", "type": "verbatim-string"}]}]}

    # 1. Verbatim cross-page quote spans trailing columns + folio ("18") + PageFooter + blank-key continuation cell.
    folio = Passage(id="p1_s2", page=1, index=2, text="18", label="Text",
                    bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    footer = Passage(id="p1_s3", page=1, index=3, text="KBM 4412", label="PageFooter",
                     bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    src_folio, p1_desc, p2_desc, dup_desc = _crosspage_photo88_fixture(furniture=(folio, footer))

    def entry_folio(record, user, reply_schema):
        quote = f"{p1_desc}\tNV\t2/5\t2020\n18\n\t{p2_desc}"
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, quote)}]}

    res_folio, _ = extract(src_folio, Model(src_folio, entry=entry_folio), schema=schema, entry_version=12)
    link_folio = next(l for l in res_folio["evidence"] if l["path"][-1] == "description")
    p1_r1_c1 = src_folio.passages[1].table.cells[6]
    p2_r0_c1 = src_folio.passages[4].table.cells[1]
    assert [(s["segment"], s["start"], s["end"]) for s in link_folio["spans"]] == [
        ("p1_s1", p1_r1_c1.start, p1_r1_c1.end),
        ("p2_s0", p2_r0_c1.start, p2_r0_c1.end),
    ]

    # 2. Verbatim cross-page quote spans trailing columns + repeated column_header row 0 + row 1 continuation cell.
    header_p1 = table_passage([
        ["Foto", "Beskrivelse", "Retning"],
        ["88", p1_desc, "NV"],
    ], "\t")
    p1_hdr = replace(
        header_p1, id="p1_s1", index=1, page=1,
        table=header_p1.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in header_p1.table.cells]
        }),
    )
    header_p2 = table_passage([
        ["Foto", "Beskrivelse", "Retning"],
        ["", p2_desc, ""],
        ["89", "Nærbillede.", "Ø"],
    ], "\t")
    p2_hdr = replace(
        header_p2, id="p2_s0", index=0, page=2,
        table=header_p2.table.model_copy(update={
            "cells": [c.model_copy(update={"role": "column_header" if c.row == 0 else "data"})
                      for c in header_p2.table.cells]
        }),
    )
    src_hdr = Evidence(run_id="rh", generation="g1", digest="dh", source_name="hdr_q.pdf", page_count=2,
                       passages=(passage("p1_s0", "1. Utterslev Mose."), p1_hdr, p2_hdr))

    def entry_hdr(record, user, reply_schema):
        quote = f"{p1_desc}\tNV\nFoto\tBeskrivelse\tRetning\n\t{p2_desc}"
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, quote)}]}

    res_hdr, _ = extract(src_hdr, Model(src_hdr, entry=entry_hdr), schema=schema, entry_version=12)
    link_hdr = next(l for l in res_hdr["evidence"] if l["path"][-1] == "description")
    assert [(s["segment"], s["start"], s["end"]) for s in link_hdr["spans"]] == [
        ("p1_s1", p1_hdr.table.cells[4].start, p1_hdr.table.cells[4].end),
        ("p2_s0", p2_hdr.table.cells[4].start, p2_hdr.table.cells[4].end),
    ]

    # 3. Negative checks: local-only quote including trailing folio, intervening prose, or touching sibling row 89.
    def entry_local_folio(record, user, reply_schema):
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(p1_desc, f"{p1_desc}\tNV\t2/5\t2020\n18")}]}

    res_local_folio, _ = extract(src_folio, Model(src_folio, entry=entry_local_folio), schema=schema, entry_version=12)
    assert not [l for l in res_local_folio["evidence"] if l["path"][-1] == "description"]
    assert res_local_folio["proposed"][0]["reason"] == "quote_outside_item_row"

    prose = Passage(id="p1_s2", page=1, index=2, text="Bemærkninger.", label="Text",
                    bbox_pt=(0.0, 0.0, 1.0, 1.0), extent="block")
    src_prose, _, _, _ = _crosspage_photo88_fixture(furniture=(prose,))

    def entry_prose(record, user, reply_schema):
        quote = f"{p1_desc}\tNV\t2/5\t2020\nBemærkninger.\n\t{p2_desc}"
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, quote)}]}

    res_prose, _ = extract(src_prose, Model(src_prose, entry=entry_prose), schema=schema, entry_version=12)
    assert not [l for l in res_prose["evidence"] if l["path"][-1] == "description"]
    assert res_prose["proposed"][0]["reason"] == "quote_outside_item_row"

    def entry_sib89(record, user, reply_schema):
        quote = f"{p1_desc}\tNV\t2/5\t2020\n18\n\t{p2_desc}\t\t\t\n89\tNærbillede af profil mod øst."
        return {"rows": [{"_item_text": "88", "row_number": candidate("88", "88"),
                          "description": candidate(dup_desc, quote)}]}

    res_sib89, _ = extract(src_folio, Model(src_folio, entry=entry_sib89), schema=schema, entry_version=12)
    assert not [l for l in res_sib89["evidence"] if l["path"][-1] == "description"]
    assert res_sib89["proposed"][0]["reason"] == "quote_outside_item_row"


def test_cell_precision_is_kept_when_repeated_occurrences_populate_alternatives():
    table = printed_table([[("1. Adorf", 0, 0, 1), ("Material: Bronze", 0, 1, 1)],
                           [("Note", 1, 0, 1), ("Material: Bronze", 1, 1, 1)]])
    source = replace(evidence(table.text), passages=(table,))
    result, _ = extract(source, Model(source, entry=keyed_to(("Adorf", "Adorf"), ("Bronze", "Material: Bronze"))))
    (material,) = [link for link in result["evidence"] if link["path"][2] == "material"]
    assert material["precision"] == "cell"
    assert material["cell"] == "r0_c1"
    assert material["alternatives"] == [[{"segment": "p1_s0", "start": table.text.rindex("Bronze"),
                                          "end": table.text.rindex("Bronze") + len("Bronze"), "cell": "r1_c1"}]]



