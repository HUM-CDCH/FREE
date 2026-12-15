"""Normalized Article dates preserve their exact printed form in the independently selected evidence."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.pagefile import PageTable, TableCell
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class Instruction(CountingChat, OpenAIChat):
    pass


def article(items, *, date="2024-03-08", label="E1", reading="source_spans"):
    schema = {"recordDescription": "A report", "schemaNodes": [
        {"id": "d", "name": "day", "type": "date"}, {"id": "n", "name": "amount", "type": "number"}]}
    request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {"reading": reading}})
    fields = Instruction(lambda *_: {"day": date, "amount": 1.25})
    verify = Instruction(lambda s, u, spec: {
        claim: label if claim == "C1" else "E1" for claim in spec["properties"]})
    return run.dispatch(None, evidence(items), request, Router(fields, verify),
                        counter={role: WordCounter() for role in ("fields", "reasoning")})


@pytest.mark.parametrize("printed", ["08 Marzo 2024", "8 March 2024", "March 8, 2024", "2024-03-08"])
def test_normalized_values_keep_the_raw_source_and_offsets(printed):
    text = f"\U0001f33f Importo 1,25. Evento {printed}."
    result = article(passages([text]))
    assert result["records"] == [{"day": "2024-03-08", "amount": 1.25}]
    links = {e["path"][-1]: e for e in result["evidence"]}
    for name, raw in (("day", printed), ("amount", "1,25")):
        location = links[name]["location"]
        assert location == {"raw": raw, "spans": [{"segment": "p1_s0", "start": text.index(raw),
                                                   "end": text.index(raw) + len(raw)}]}
    assert links["day"]["verbatim"] is (printed == "2024-03-08")


@pytest.mark.parametrize(("printed", "value"), [
    ("03/08/2024", "2024-03-08"), ("8 marzo 24", "2024-03-08"), ("8 marzo 2025", "2024-03-08"),
    ("2024-02-31", "2024-02-31"),
    ("18 marzo 2024", "2024-03-08"), ("8 marzo 20240", "2024-03-08")])
def test_unprovable_iso_dates_stay_ungrounded_even_when_the_verifier_chose_the_passage(printed, value):
    result = article(passages([printed + ". Amount 1,25."]), date=value)
    assert result["records"][0]["day"] == value
    assert all(e["path"][-1] != "day" for e in result["evidence"])
    assert ["records", 0, "day"] in result["ungrounded"]
    assert any(i["code"] == "normalized_date_unlocated" and i["path"] == ["records", 0, "day"] for i in result["issues"])


def test_repeated_supported_dates_locate_all_occurrences():
    text = "8 marzo 2024; March 8, 2024. Amount 1,25."
    result = article(passages([text]), date="2024-03-08")
    link = next(e for e in result["evidence"] if e["path"][-1] == "day")
    assert link["location"] == {
        "spans": [{"segment": "p1_s0", "start": 0, "end": 12}],
        "alternatives": [[{"segment": "p1_s0", "start": text.index("March 8, 2024"), "end": text.index("March 8, 2024") + len("March 8, 2024")}]],
        "raw": "8 marzo 2024",
    }


def test_date_link_stays_in_the_verifiers_chosen_cell():
    raw = "8 marzo 2024"
    text = f"{raw}\t{raw}"
    cells = [TableCell(cell_id=f"r0_c{n}", row=0, column=n, rowspan=1, colspan=1, role="data", text=raw,
                       start=start, end=start + len(raw), bbox_pt=(n*20, 1, n*20 + 19, 9))
             for n, start in enumerate([0, len(raw) + 1])]
    table = replace(passages([text])[0], label="Table", table=PageTable(rows=1, columns=2, cells=cells, producer="docling"))
    link = next(e for e in article([table], label="E3")["evidence"] if e["path"][-1] == "day")
    assert link["cell"] == "r0_c1" and link["location"]["spans"][0]["start"] == len(raw) + 1


def test_an_old_reading_still_treats_a_normalized_day_as_passage_level_support():
    result = article(passages(["Importo 1,25. Data evento 8 marzo 2024."]), reading="source_batch")
    link = next(e for e in result["evidence"] if e["path"][-1] == "day")
    assert not link["verbatim"] and "location" not in link
