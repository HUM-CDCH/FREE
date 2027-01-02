"""Archival Article fields retain canonical characters and their own occurrence on retries."""
from copy import deepcopy
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_fields, source_preview
from kei_exp.kie.extract.contexts import Context
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class Instruct(CountingChat, OpenAIChat):
    pass


def request():
    return run.ExtractRequest(schema={"recordDescription": "Archive", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"}]},
        options=run.historical_options("article"))


def test_archive_dispatch_and_preview_preserve_every_selected_character():
    doc = evidence(passages(["  A\u00a0ligature \ufb01-", "\tline  ", "End"]))
    asked = request()
    fields = Instruct(lambda system, user, spec: {"title": "@1..2", "items": ["@3"]})
    reason = Instruct(lambda *_: {})
    result = run.dispatch(None, doc, asked, Router(fields, reason),
                          counter={k: WordCounter() for k in ("fields", "reasoning")})
    expected = doc.passages[0].text + "\n" + doc.passages[1].text
    assert result["records"] == [{"title": expected, "items": ["End"]}]
    assert len(fields.calls) == 1 and not reason.calls
    assert result["source_batch_version"] == 2
    link = next(link for link in result["evidence"] if link["path"][-1] == "title")
    assert link["location"]["raw"] == expected
    assert [(s["start"], s["end"]) for s in link["location"]["spans"]] == [(0, len(doc.passages[0].text)), (0, len(doc.passages[1].text))]
    nodes = asked.schema_.record_nodes
    preview = source_preview(nodes, lambda: doc, archive=archive_fields(nodes))
    values = {"title": "@1..2", "items": ["guess"]}
    assert preview({"values": values, "open": []})["values"] == {"title": expected, "items": [None]}
    assert preview({"values": values, "open": [["title"]]})["values"]["title"] is None


def test_window_abstains_on_unread_or_copied_values_and_keeps_moved_list_origins():
    doc = evidence(passages(["First", "Second", "Second"]))
    asked = request()
    nodes = asked.schema_.record_nodes
    windows = ArchiveWindows(doc, asked.schema_, archive_fields(nodes))
    group = Context(tuple(doc.passages[1:]))
    values, issues = windows.materialize({"title": "@1", "items": ["copy", "@3"]}, group)
    assert values == {"title": None, "items": ["Second"]}
    assert len(issues) == 2 and all(i.code == "invalid_source_selection" for i in issues)
    origins = [{"path": ["items", 4], "sources": [{"unit": 0, "path": ["items", 0]}]}]
    link, = windows.links(origins, [group])
    assert link.segment == doc.passages[2].id and link.path == ("records", 0, "items", 4)


def test_oversized_source_reads_addresses_in_the_offered_windows():
    doc = evidence(passages(["padding " * 2100, "  Archive\tentry  ", "more " * 2500]))
    fields = Instruct(lambda system, user, spec: {"title": "@2" if "@2 [page" in user else None,
                                                  "items": None})
    counter = WordCounter()
    counter.context_tokens = 8192
    reason = Instruct(lambda *_: {})
    result = run.dispatch(None, doc, request(), Router(fields, reason),
                          counter={k: counter for k in ("fields", "reasoning")})
    assert result["records"] == [{"title": doc.passages[1].text, "items": None}]
    assert len(result["contexts"]) > 1 and len(fields.calls) > 1
    link, = result["evidence"]
    assert link["segment"] == doc.passages[1].id and link["location"]["raw"] == doc.passages[1].text


def test_archival_table_cell_uses_measured_geometry_and_canonical_offsets():
    from dataclasses import replace
    from tests.test_extraction_rendering import table_passage

    passage = table_passage()
    cell = passage.table.cells[0].model_copy(update={"bbox_pt": (1, 2, 30, 40)})
    table = passage.table.model_copy(update={"cells": [cell, *passage.table.cells[1:]]})
    doc = evidence([replace(passage, table=table)])
    def reply(system, user, spec):
        assert f"{cell.cell_id}[{cell.start}:{cell.end}]" in user
        return {"title": f"@1/{cell.cell_id}", "items": None}
    result = run.dispatch(None, doc, request(), Router(Instruct(reply), Instruct(lambda *_: {})),
                          counter={k: WordCounter() for k in ("fields", "reasoning")})
    link, = result["evidence"]
    assert result["records"][0]["title"] == cell.text
    assert (link["cell"], link["precision"], link["bbox_pt"]) == (cell.cell_id, "cell", list(cell.bbox_pt))
    assert link["location"]["spans"] == [{"segment": passage.id, "start": cell.start, "end": cell.end}]


def test_a_mixed_ocr_range_keeps_both_printings_without_fine_geometry_for_an_entire_page():
    from dataclasses import replace
    asked = request()
    nodes = asked.schema_.record_nodes
    for first_extent in ("block", "input"):
        first = replace(passages(["Original  first "], page=1)[0], extent=first_extent, ocr=True)
        last = replace(passages(["  second page"], page=2)[0], extent="input", ocr=True)
        doc = evidence([first, last])
        coarse = first if first_extent == "input" else last
        expected_spans = [{"segment": p.id, "start": 0, "end": len(p.text)} for p in (first, last)]
        answer = {"title": "@1..2", "items": None}
        result = run.dispatch(None, doc, asked, Router(Instruct(lambda *_: answer), Instruct(lambda *_: {})),
                              counter={k: WordCounter() for k in ("fields", "reasoning")})
        assert result["records"] == [{"title": first.text + "\n" + last.text, "items": None}]
        link, = result["evidence"]
        assert (link["segment"], link["page"], link["bbox_pt"]) == (coarse.id, coarse.page, list(coarse.bbox_pt))
        assert link["precision"] == "input" and link.get("location") is None
        assert link["context"] == expected_spans
        windows = ArchiveWindows(doc, asked.schema_, archive_fields(nodes))
        value, issues = windows.materialize(answer, Context(doc.passages))
        assert not issues and value == result["records"][0]


def test_nested_invalid_selection_names_its_original_input_index_after_both_lists_compact():
    from kei_exp.kie.extract.schema import Schema
    schema = Schema.model_validate({"recordDescription": "Archive", "schemaNodes": [
        {"id": "g", "name": "groups", "type": "array", "children": [
            {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"}]}]})
    doc = evidence(passages(["A", "B"]))
    group = Context(doc.passages)
    windows = ArchiveWindows(doc, schema, archive_fields(schema.record_nodes))
    value, issues = windows.materialize({"groups": [None, {"items": [None, "copied", "@2"]}]}, group)
    assert value == {"groups": [{"items": ["B"]}]}
    issue, = issues
    assert (issue.code, issue.path) == ("invalid_source_selection", ("records", 0, "groups", 1, "items", 1))
    path = ["groups", 0, "items", 0]
    link, = windows.links([{"path": path, "sources": [{"unit": 0, "path": path}]}], [group])
    assert link.segment == doc.passages[1].id and link.path == ("records", 0, *path)


def test_multipage_source_spans_triggers_bounded_recall_sweep_while_two_page_stays_single_call():
    from kei_exp.kie.extract.assembly import ARTICLE_VERSION
    from tests.test_extract_stages import passages as make_passages

    # 1) 2-page compact document stays single-call (`source_batch_version == 2`).
    two_page = evidence([*make_passages(["Alpha archive"], page=1), *make_passages(["Beta item"], page=2)])
    fields_two = Instruct(lambda *_: {"title": "@1", "items": ["@2"]})
    reason_two = Instruct(lambda *_: {})
    counter_two = WordCounter()
    counter_two.context_tokens = 32_768
    res_two = run.dispatch(None, two_page, request(), Router(fields_two, reason_two),
                           counter={"fields": counter_two, "reasoning": counter_two})
    assert res_two["source_batch_version"] == 2
    assert len(fields_two.calls) == 1 and res_two["records"] == [{"title": "Alpha archive", "items": ["Beta item"]}]

    # 2) 4-page multi-page document > 6144 tokens triggers bounded ArchiveWindows sweep with replay-compatible versions.
    p1 = make_passages(["Report title", "filler " * 1700], page=1)
    p2 = make_passages(["Item one " + "text " * 1700], page=2)
    p3 = make_passages(["Item two " + "text " * 1700], page=3)
    p4 = make_passages(["Item three " + "text " * 1700], page=4)
    multi = evidence([*p1, *p2, *p3, *p4])

    def fields_reply(system, user, spec):
        title = "@1" if "@1 [page 1" in user else None
        items = []
        if "@3 [page 2" in user:
            items.append("@3|Item one")
        if "@4 [page 3" in user:
            items.append("@4|Item two")
        if "@5 [page 4" in user:
            items.append("@5|Item three")
        return {"title": title, "items": items or None}

    def reason_reply(system, user, spec):
        if "Places" in user:
            out = {}
            for k, prop in spec["properties"].items():
                if "enum" in prop:
                    out[k] = prop["enum"][0]
                elif "properties" in prop:
                    out[k] = {ik: {"of": "", "label": "OWN"} for ik in prop["properties"]}
            return out
        return {}

    fields_multi = Instruct(fields_reply)
    reason_multi = Instruct(reason_reply)
    counter_multi = WordCounter()
    counter_multi.context_tokens = 32_768
    res_multi = run.dispatch(None, multi, request(), Router(fields_multi, reason_multi),
                             counter={"fields": counter_multi, "reasoning": counter_multi})
    assert res_multi["article_version"] == ARTICLE_VERSION == 23
    assert res_multi["method_version"] == 1
    assert len(res_multi["contexts"]) > 1 and len(fields_multi.calls) > 1
    assert any(issue["code"] == "context_fallback" for issue in res_multi["issues"])
    assert res_multi["records"] == [{"title": "Report title", "items": ["Item one", "Item two", "Item three"]}]
    by_path = {tuple(link["path"]): link for link in res_multi["evidence"]}
    assert set(by_path) == {
        ("records", 0, "title"),
        ("records", 0, "items", 0),
        ("records", 0, "items", 1),
        ("records", 0, "items", 2),
    }
    assert all(link["verbatim"] for link in by_path.values())
    assert by_path[("records", 0, "title")]["segment"] == "p1_s0"

    # 3) Legacy/in-flight selections (batches_version omitted/None or 1) keep the single-context plan (`article-contexts`)
    #    while durable_extract.effective() keeps "planner": 1 (satisfies protocol.sql without DB migration).
    from kei_exp.kie.extract import article
    from kei_exp.workflows import durable_extract

    for legacy_batches_version in (None, 1):
        fields_v1 = Instruct(lambda *_: {"title": "@1", "items": ["@3|Item one", "@4|Item two", "@5|Item three"]})
        reason_v1 = Instruct(reason_reply)
        counter_v1 = WordCounter()
        counter_v1.context_tokens = 32_768
        legacy_article = {"grounding_overflow": "windows", "reading": "source_spans", "document_overflow": "batches"}
        if legacy_batches_version is not None:
            legacy_article["batches_version"] = legacy_batches_version
        legacy_req = run.ExtractRequest(schema=request().schema_, options={"strategy": "article", "article": legacy_article})
        res_v1 = article.extract(None, multi, legacy_req, Router(fields_v1, reason_v1),
                                 counter={"fields": counter_v1, "reasoning": counter_v1})
        assert len(res_v1["contexts"]) == 1
        assert not any(issue["code"] == "context_fallback" for issue in res_v1["issues"])

    # 4) The historical reference method pins batches_version=2, and durable_extract.effective emits planner=1.
    from kei_exp.kie.extract import models as extraction_models

    class DummyLease:
        def __init__(self):
            self.saved = None
            self.state = {
                "selection": {
                    "id": "sel-1",
                    "schemaTree": request().schema_.model_dump(by_alias=True, exclude_none=True),
                    "resolved": {"options": {"strategy": "article", "article": request().options.article.model_dump()}},
                }
            }

        def call(self, name, payload):
            if name == "resolve_selection":
                if payload is None:
                    return None
                self.saved = payload
                return {"configuration": payload}
            raise AssertionError(name)

    fake_model = extraction_models.ExtractModel("instruct", "fake/instruct", "http://127.0.0.1:9999/v1/chat/completions", "instruct", frozenset(("fields", "reasoning")))
    orig_models, orig_defaults = dict(extraction_models.EXTRACT_MODELS), dict(extraction_models.DEFAULTS)
    try:
        extraction_models.EXTRACT_MODELS.clear()
        extraction_models.EXTRACT_MODELS["instruct"] = fake_model
        extraction_models.DEFAULTS.update({"fields": "instruct", "reasoning": "instruct"})
        lease = DummyLease()
        req, _ = durable_extract.effective(lease)
        assert lease.saved["planner"] == 1
        assert req.options.article.batches_version == 2
    finally:
        extraction_models.EXTRACT_MODELS.clear()
        extraction_models.EXTRACT_MODELS.update(orig_models)
        extraction_models.DEFAULTS.clear()
        extraction_models.DEFAULTS.update(orig_defaults)


def test_batches_v2_bounded_recall_does_not_carry_stale_headings_and_uses_v2_prompts():
    from dataclasses import replace
    from tests.test_extract_stages import passages as make_passages

    p1 = [replace(make_passages(["Survey object / OBJ-1"], page=1)[0], label="SectionHeader"),
          replace(make_passages(["Details one " + "filler " * 1800], page=1)[0], index=1, id="p1_s1")]
    p2 = make_passages(["Background prose " + "text " * 1800], page=2)
    p3 = make_passages(["More prose " + "text " * 1800], page=3)
    p4 = make_passages(["Final note " + "text " * 1800], page=4)
    doc = evidence([p1[0], p1[1], *p2, *p3, *p4])

    seen_users = []
    seen_systems = []

    def fields_reply(system, user, spec):
        seen_systems.append(system)
        seen_users.append(user)
        return {"title": "@1" if "@1 [page 1" in user else None, "items": ["@1"] if "@1 [page 1" in user else None}

    resolution_systems = []

    def reason_reply(system, user, spec):
        if "Places" in user:
            resolution_systems.append(system)
            return {k: (prop["enum"][0] if "enum" in prop
                        else {ik: {"of": "", "label": "OWN"} for ik in prop["properties"]})
                    for k, prop in spec["properties"].items()}
        return {}

    counter = WordCounter()
    counter.context_tokens = 32_768
    res = run.dispatch(None, doc, request(), Router(Instruct(fields_reply), Instruct(reason_reply)),
                       counter={"fields": counter, "reasoning": counter})
    assert len(res["contexts"]) > 1
    assert all("heading" not in ctx for ctx in res["contexts"])
    assert "grouping_version" not in res
    assert all("OBJ-1" not in user for user in seen_users[1:])
    assert all("Never include a printed label" in system for system in seen_systems)
    assert resolution_systems and "repeated or reprinted entry for the same item" in resolution_systems[0]


def test_batches_v2_preserves_bulk_rows_and_full_context_derived_fields():
    from dataclasses import replace
    from tests.test_extract_stages import passages as make_passages

    # 1) Bulk list (@rows) stays on read_source_batch even above MULTIPAGE_RECALL_TOKENS.
    schema_rows = {"recordDescription": "A ledger", "schemaNodes": [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "e", "name": "entries", "type": "array", "itemType": "string"}]}
    body_pages = [
        *make_passages(["Ledger title", "Context " + "word " * 2200], page=1),
        *make_passages(["Background " + "word " * 2200], page=2),
        *make_passages(["Notes " + "word " * 2200], page=3),
    ]
    list_rows = [replace(p, label="List-item") for p in make_passages([f"{i}. Entry {i}" for i in range(1, 15)], page=4)]
    doc_rows = evidence([*body_pages, *list_rows])

    def rows_reply(system, user, spec):
        if "THIS BATCH:" in user:
            return {"array": "entries", "number": "absent", "joins": [], "cuts": []}
        return {"title": "@1", "entries": "@rows"}

    counter = WordCounter()
    counter.context_tokens = 32_768
    res_rows = run.dispatch(
        None, doc_rows,
        run.ExtractRequest(schema=schema_rows, options=run.historical_options("article")),
        Router(Instruct(rows_reply), Instruct(rows_reply)),
        counter={"fields": counter, "reasoning": counter},
    )
    assert res_rows.get("source_batch_version") == 1
    assert len(res_rows["records"][0]["entries"]) == 14

    # 2) Full-context derived fields stay on single-pass read_source_batch when whole document fits.
    schema_derived = {"recordDescription": "Report", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "d", "name": "summary", "type": "string", "evidencePolicy": "derived"}]}
    doc_derived = evidence([
        *make_passages(["Annual Report", "Data " + "word " * 2200], page=1),
        *make_passages(["More " + "word " * 2200], page=2),
        *make_passages(["Conclusion: increased by 5." + " word" * 2200], page=3),
    ])

    def derived_fields_reply(system, user, spec):
        return {"title": "@1", "summary": {"value": "Increased by 5", "sources": [4]}}

    def derived_reason_reply(system, user, spec):
        if "Compare two independently written answers" in system:
            return {k: True for k in spec["properties"]}
        if "Answer each field question independently" in system:
            return {"0": {"basis": "Conclusion states +5", "value": "Increased by 5", "sources": ["4.1"]}}
        return {}

    res_derived = run.dispatch(
        None, doc_derived,
        run.ExtractRequest(schema=schema_derived, options=run.historical_options("article")),
        Router(Instruct(derived_fields_reply), Instruct(derived_reason_reply)),
        counter={"fields": counter, "reasoning": counter},
    )
    assert res_derived.get("source_batch_version") == 2
    assert res_derived["premise_collection"]["mode"] == "full"
    assert res_derived["records"] == [{"title": "Annual Report", "summary": "Increased by 5"}]


def test_batches_v2_overflow_keeps_natural_served_context_windows():
    from tests.test_extract_stages import passages as make_passages

    doc = evidence([
        *make_passages(["Title", "page1 " * 4500], page=1),
        *make_passages(["page2 " * 4500], page=2),
        *make_passages(["page3 " * 4500], page=3),
        *make_passages(["page4 " * 4500], page=4),
        *make_passages(["Item final " + "page5 " * 4500], page=5),
    ])
    counter = WordCounter()
    counter.context_tokens = 20_000  # Distinct from BOUNDED_RECALL_WINDOW_TOKENS (12288): genuine overflow keeps 20000.
    fields = Instruct(lambda system, user, spec: {"title": "@1" if "@1 [page 1" in user else None, "items": None})
    reason = Instruct(lambda system, user, spec: (
        {k: prop["enum"][0] for k, prop in spec["properties"].items()} if "Places" in user else {}))
    res = run.dispatch(None, doc, request(), Router(fields, reason),
                       counter={"fields": counter, "reasoning": counter})
    assert len(res["contexts"]) >= 2
    assert all("heading" not in ctx for ctx in res["contexts"])
    assert any("20000 tokens" in i["detail"] for i in res["issues"] if i["code"] == "context_fallback")


def test_batches_v2_preflight_keeps_feasible_full_source_when_indivisible_passage_exceeds_bounded_reserve(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner
    from tests.test_durable_extraction import MemoryLease, finish
    from tests.test_extract_stages import passages as make_passages

    # One indivisible 18,000-word passage + two small pages fits 32,768 full-source batch (reserve 4096),
    # but would fail CapturePlanner's bounded reply reserve (18k + 18k > 32768). Preflight must retain full-source batch.
    doc = evidence([
        *make_passages(["Archival heading " + "word " * 18_000], page=1),
        *make_passages(["Second page note"], page=2),
        *make_passages(["Third page note"], page=3),
    ])
    asked = request()
    lease = MemoryLease(asked.schema_.model_dump(by_alias=True, exclude_none=True))
    monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat) and not isinstance(client, NuExtractChat))
    scripted = CountingChat(lambda system, user, spec: {"title": "@1|Archival heading", "items": ["@2"]})

    def dispatch(router, counter):
        counter.context_tokens = 32_768
        return run.dispatch(None, doc, asked, router, counter={"fields": counter, "reasoning": counter})

    result = finish(lease, scripted, dispatch)
    assert result["source_batch_version"] == 2
    assert result["records"] == [{"title": "Archival heading", "items": ["Second page note"]}]
    assert len(result["contexts"]) == 1
    assert len(scripted.calls) == 1


def test_batches_v2_asymmetric_contexts_metadata_only_and_recall_ceilings(monkeypatch):
    import re
    from dataclasses import replace
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.premise_windows import PremiseWindows
    from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import MemoryLease, finish
    from tests.test_extract_stages import passages as make_passages
    from tests.test_extraction_rendering import table_passage

    # 1) R2-03: Asymmetric role budgets (fields=32768, reasoning=12288) keep fitting document metadata whole
    #    both WITH document_overflow="batches" and WITHOUT document_overflow (including durable CapturePlanner).
    mixed_schema = {"recordDescription": "Survey", "schemaNodes": [
        {"id": "d", "name": "doc_title", "type": "string", "valueSource": "document"},
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"}]}
    four_page_doc = evidence([
        *make_passages(["Main Report Title " + "filler " * 3500], page=1),
        *make_passages(["Item A " + "filler " * 3500], page=2),
        *make_passages(["Item B " + "filler " * 3500], page=3),
        *make_passages(["Cited Other Title " + "filler " * 3500], page=4),
    ])
    fields_32k = WordCounter()
    fields_32k.context_tokens = 32_768
    reason_12k = WordCounter()
    reason_12k.context_tokens = 12_288

    for article_opts in (
        {"context": "full", "grounding": "semantic", "grounding_overflow": "windows",
         "reading": "source_spans", "document_overflow": "batches", "batches_version": 2},
        {"context": "full", "grounding": "semantic", "grounding_overflow": "windows",
         "reading": "source_spans", "batches_version": 2},
    ):
        doc_calls = []

        def asym_fields(system, user, spec):
            if "doc_title" in spec["properties"]:
                doc_calls.append(user)
                return {"doc_title": "Main Report Title"}
            return {
                "title": "@1|Main Report Title" if "Main Report Title" in user else None,
                "items": ["@2|Item A"] if "Item A" in user else [],
            }

        def asym_reason(system, user, spec):
            if "Places" in user:
                return {k: (prop["enum"][0] if "enum" in prop
                            else {ik: {"of": "", "label": "OWN"} for ik in prop["properties"]})
                        for k, prop in spec["properties"].items()}
            return {}

        asked = run.ExtractRequest(schema=mixed_schema, options={"strategy": "article", "article": article_opts})
        res = run.dispatch(
            None, four_page_doc, asked, Router(Instruct(asym_fields), Instruct(asym_reason)),
            counter={"fields": fields_32k, "reasoning": reason_12k},
        )
        assert len(doc_calls) == 1
        assert res["records"][0]["doc_title"] == "Main Report Title"
        assert res["conflicts"]["document"] == []

        # Also verify through durable MemoryLease + CapturePlanner (reproduces durable.py:225 if regressed).
        lease = MemoryLease(asked.schema_.model_dump(by_alias=True, exclude_none=True))
        monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat) and not isinstance(client, NuExtractChat))
        scripted = CountingChat(lambda s, u, sp: asym_reason(s, u, sp) if "Places" in u else asym_fields(s, u, sp))

        def durable_dispatch(router, _counter):
            return run.dispatch(None, four_page_doc, asked, router,
                                counter={"fields": fields_32k, "reasoning": reason_12k})

        durable_res = finish(lease, scripted, durable_dispatch)
        assert durable_res["records"][0]["doc_title"] == "Main Report Title"

    # 2) R2-05: Metadata-only v2 Article skips nonexistent record-request overflow planning when document reply fits.
    meta_only = {"recordDescription": "Survey", "schemaNodes": [
        {"id": "d", "name": "doc_title", "type": "string", "valueSource": "document"}]}
    counter_17k = WordCounter()
    counter_17k.context_tokens = 17_000
    meta_calls_v2 = []
    res_meta_v2 = run.dispatch(
        None, four_page_doc, run.ExtractRequest(schema=meta_only, options=run.historical_options("article")),
        Router(Instruct(lambda s, u, sp: (meta_calls_v2.append(u), {"doc_title": "Main Report Title"})[1]),
               Instruct(lambda *_: {})),
        counter={"fields": counter_17k, "reasoning": counter_17k},
    )
    assert len(meta_calls_v2) == 1
    assert res_meta_v2["records"][0]["doc_title"] == "Main Report Title"
    assert not any(i["code"] == "context_fallback" for i in res_meta_v2["issues"])
    # Legacy pin (batches_version=1) keeps its historical split behavior.
    meta_calls_v1 = []
    run.dispatch(
        None, four_page_doc,
        run.ExtractRequest(schema=meta_only, options={"strategy": "article", "article": {
            "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
            "reading": "source_spans", "document_overflow": "batches", "batches_version": 1}}),
        Router(Instruct(lambda s, u, sp: (meta_calls_v1.append(u), {"doc_title": "Main Report Title"})[1]),
               Instruct(lambda *_: {})),
        counter={"fields": counter_17k, "reasoning": counter_17k},
    )
    assert len(meta_calls_v1) >= 2

    # 3) R2-06: Indivisible 13,000-word passage exceeds advertised 12,288 ceiling -> stays on full-source batch;
    #    structural group > 12,288 that splits cleanly at plain boundaries falls back to plain boundaries.
    big_single_doc = evidence([
        *make_passages(["Lead " + "word " * 13_000], page=1),
        *make_passages(["Second " + "word " * 100], page=2),
        *make_passages(["Third " + "word " * 100], page=3),
    ])
    big_fields = Instruct(lambda *_: {"title": "@1|Lead", "items": ["@2|Second"]})
    res_big = run.dispatch(
        None, big_single_doc, request(), Router(big_fields, Instruct(lambda *_: {})),
        counter={"fields": fields_32k, "reasoning": fields_32k},
    )
    assert res_big["source_batch_version"] == 2
    assert len(res_big["contexts"]) == 1 and len(big_fields.calls) == 1

    # Structural Caption+Table group (~7,200 input -> 14,400 > 12,288) becomes feasible after plain-boundary split.
    struct_doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="Cap " + "word " * 3500, label="Caption",
                bbox_pt=(0.0, 0.0, 100.0, 12.0), extent="block"),
        Passage(id="p1_s1", page=1, index=1, text="Tbl " + "word " * 3500, label="Table",
                bbox_pt=(0.0, 12.0, 100.0, 24.0), extent="block"),
        *make_passages(["Page two " + "word " * 500], page=2),
        *make_passages(["Page three " + "word " * 500], page=3),
    ])
    struct_inputs = []

    def struct_fields(system, user, spec):
        struct_inputs.append(fields_32k.request_tokens(system, user, spec))
        return {"title": "@1|Cap" if "@1 [page 1" in user else None, "items": ["@3|Page two"] if "@3 [page 2" in user else []}

    res_struct = run.dispatch(
        None, struct_doc, request(), Router(Instruct(struct_fields), Instruct(lambda s, u, sp: (
            {k: (p["enum"][0] if "enum" in p else {ik: {"of": "", "label": "OWN"} for ik in p["properties"]})
             for k, p in sp["properties"].items()} if "Places" in u else {}))),
        counter={"fields": fields_32k, "reasoning": fields_32k},
    )
    assert len(res_struct["contexts"]) >= 2
    assert all(tok + max(4096, tok) <= 12_288 for tok in struct_inputs)

    # 4) R2-07: Small reasoning context (< 2 * REPLY_TOKENS) skips recall partitioning instead of N-call amplification.
    reason_tiny = WordCounter()
    reason_tiny.context_tokens = 4_303
    many_small = evidence([
        *make_passages([f"Line {i} " + "word " * 12 for i in range(150)], page=1),
        *make_passages([f"Line {i} " + "word " * 12 for i in range(150, 300)], page=2),
        *make_passages([f"Line {i} " + "word " * 12 for i in range(300, 450)], page=3),
    ])
    tiny_fields = Instruct(lambda *_: {"title": "@1|Line 0", "items": ["@2|Line 1"]})
    res_tiny_r = run.dispatch(
        None, many_small, request(), Router(tiny_fields, Instruct(lambda *_: {})),
        counter={"fields": fields_32k, "reasoning": reason_tiny},
    )
    assert len(tiny_fields.calls) == 1
    assert res_tiny_r["source_batch_version"] == 2

    # 5) R2-08: PremiseWindows preserves canonical table-cell grammar in v2 and keeps legacy request bytes unchanged.
    tbl = table_passage()
    long_cell = "Detailed archival table cell " + ("token " * 18)
    assert len(long_cell) > ANCHOR_LIMIT
    c0 = tbl.table.cells[0]
    new_text = tbl.text.replace(c0.text, long_cell, 1)
    delta = len(long_cell) - len(c0.text)
    new_cells = [c0.model_copy(update={"text": long_cell, "end": c0.start + len(long_cell)})] + [
        c.model_copy(update={"start": c.start + delta, "end": c.end + delta}) for c in tbl.table.cells[1:]
    ]
    tbl_doc = evidence([replace(tbl, text=new_text, table=tbl.table.model_copy(update={"cells": new_cells}))])
    derived_schema = run.ExtractRequest(schema={"recordDescription": "Survey", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "s", "name": "summary", "type": "string", "evidencePolicy": "derived"},
    ]}, options=run.historical_options("article")).schema_
    arch = archive_fields(derived_schema.record_nodes)
    derived_nodes = {("summary",): derived_schema.record_nodes[1]}
    pw_v2 = PremiseWindows(tbl_doc, derived_schema, arch, derived_nodes, value_only_prompt=True, allow_long_literal=True)
    _, _, spec_v2 = pw_v2.request(tbl_doc.passages)
    pattern_v2 = spec_v2["properties"]["title"]["pattern"]
    cell_pointer = f"@1/{c0.cell_id}|{long_cell}"
    assert re.fullmatch(pattern_v2, cell_pointer)
    from kei_exp.kie.extract.contexts import Context
    from kei_exp.kie.extract.routing import value_origins
    root_v2, issues_v2 = pw_v2.materialize({"title": cell_pointer, "summary": {"state": "none", "sources": []}}, Context(tbl_doc.passages))
    assert not issues_v2 and root_v2["title"] == long_cell
    links_v2 = pw_v2.links(value_origins([root_v2], root_v2), [Context(tbl_doc.passages)])
    assert len(links_v2) == 1
    assert links_v2[0].location["spans"] == [{"segment": tbl_doc.passages[0].id, "start": c0.start, "end": c0.start + len(long_cell)}]
    pw_v1 = PremiseWindows(tbl_doc, derived_schema, arch, derived_nodes, value_only_prompt=False, allow_long_literal=False)
    _, _, spec_v1 = pw_v1.request(tbl_doc.passages)
    pattern_v1 = spec_v1["properties"]["title"]["pattern"]
    assert not re.fullmatch(pattern_v1, cell_pointer)

    # 6) R3-05 & R3-13: Metadata-only v2 overflow without document_overflow partitions over document_request
    #    (both direct and durable), refuses indivisible passages before capture, raises RootUnanswered when all fail,
    #    and marks source_coverage="partial" when some passages are refused.
    import pytest
    from kei_exp.kie.extract.article import RootUnanswered

    meta_no_batch = run.ExtractRequest(schema=meta_only, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2}})
    meta_overflow_calls = []
    res_meta_ov = run.dispatch(
        None, four_page_doc, meta_no_batch,
        Router(Instruct(lambda s, u, sp: (meta_overflow_calls.append(u), {"doc_title": "Main Report Title"})[1]),
               Instruct(lambda *_: {})),
        counter={"fields": reason_12k, "reasoning": reason_12k},
    )
    assert len(meta_overflow_calls) >= 2
    assert res_meta_ov["records"][0]["doc_title"] == "Main Report Title"

    lease_meta = MemoryLease(meta_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat) and not isinstance(client, NuExtractChat))
    durable_meta = finish(
        lease_meta,
        CountingChat(lambda *_: {"doc_title": "Main Report Title"}),
        lambda router, _c: run.dispatch(None, four_page_doc, meta_no_batch, router,
                                        counter={"fields": reason_12k, "reasoning": reason_12k}),
    )
    assert durable_meta["records"][0]["doc_title"] == "Main Report Title"

    giant_meta_doc = evidence(make_passages(["Giant " + "word " * 14_000], page=1))
    for meta_req in (run.ExtractRequest(schema=meta_only, options=run.historical_options("article")), meta_no_batch):
        with pytest.raises(RootUnanswered, match="article_root_unanswered"):
            run.dispatch(None, giant_meta_doc, meta_req, Router(Instruct(lambda *_: {}), Instruct(lambda *_: {})),
                         counter={"fields": reason_12k, "reasoning": reason_12k})

    partial_meta_doc = evidence([
        *make_passages(["Giant " + "word " * 14_000], page=1),
        *make_passages(["Readable Report Title"], page=2),
    ])
    for meta_req in (run.ExtractRequest(schema=meta_only, options=run.historical_options("article")), meta_no_batch):
        res_partial_meta = run.dispatch(
            None, partial_meta_doc, meta_req,
            Router(Instruct(lambda *_: {"doc_title": "Readable Report Title"}), Instruct(lambda *_: {})),
            counter={"fields": reason_12k, "reasoning": reason_12k},
        )
        assert res_partial_meta["records"][0]["doc_title"] == "Readable Report Title"
        assert res_partial_meta["completion"]["processing"] is False
        assert res_partial_meta["completion"]["source_coverage"] == "partial"

    # 7) R3-11: Independently discriminating recall-eligibility guard tests (210 short passages across 3 pages).
    guard_doc = evidence([
        *make_passages([f"Line {i} " + "word " * 32 for i in range(70)], page=1),
        *make_passages([f"Line {i} " + "word " * 32 for i in range(70, 140)], page=2),
        *make_passages([f"Line {i} " + "word " * 32 for i in range(140, 210)], page=3),
    ])
    guard_reason_ok = lambda s, u, sp: (
        {k: (p["enum"][0] if "enum" in p else {ik: {"of": "", "label": "OWN"} for ik in p["properties"]})
         for k, p in sp["properties"].items()} if "Places" in u else {})

    # 7a) Context floor: 8,191 skips optional recall partitioning (1 call); 8,192 enables it (>= 2 calls).
    c_8191 = WordCounter()
    c_8191.context_tokens = 8_191
    f_8191 = Instruct(lambda *_: {"title": "@1|Line 0", "items": ["@2|Line 1"]})
    res_8191 = run.dispatch(None, guard_doc, request(), Router(f_8191, Instruct(guard_reason_ok)),
                            counter={"fields": fields_32k, "reasoning": c_8191})
    assert len(f_8191.calls) == 1 and res_8191["source_batch_version"] == 2

    c_8192 = WordCounter()
    c_8192.context_tokens = 8_192
    f_8192 = Instruct(lambda s, u, sp: {"title": "@1|Line 0" if "@1 [page 1" in u else None,
                                        "items": ["@2|Line 1"] if "@2 [page 1" in u else []})
    res_8192 = run.dispatch(None, guard_doc, request(), Router(f_8192, Instruct(guard_reason_ok)),
                            counter={"fields": fields_32k, "reasoning": c_8192})
    assert len(f_8192.calls) >= 2 and len(res_8192["contexts"]) >= 2

    # 7b) Overhead ceiling: real wide schema (~3,150 empty overhead tokens > 3,072 half input capacity) skips partitioning.
    heavy_nodes = [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"},
        *[{"id": f"x{i}", "name": f"extra_{i}", "type": "string", "description": "guidance " * 150} for i in range(22)],
    ]
    heavy_schema_req = run.ExtractRequest(
        schema={"recordDescription": "Archive", "schemaNodes": heavy_nodes},
        options=run.historical_options("article"),
    )
    f_ovh = Instruct(lambda *_: {"title": "@1|Line 0", "items": ["@2|Line 1"], **{f"extra_{i}": None for i in range(22)}})
    res_ovh = run.dispatch(None, guard_doc, heavy_schema_req, Router(f_ovh, Instruct(guard_reason_ok)),
                           counter={"fields": fields_32k, "reasoning": fields_32k})
    assert len(f_ovh.calls) == 1 and res_ovh["source_batch_version"] == 2

    # 7c) Upper-bound exclusion: upper_bound=True with ZERO extra framing tokens independently blocks partitioning.
    class PureUpperBoundCounter(WordCounter):
        upper_bound = True
        context_tokens = 32_768

    f_ub = Instruct(lambda *_: {"title": "@1|Line 0", "items": ["@2|Line 1"]})
    res_ub = run.dispatch(None, guard_doc, request(), Router(f_ub, Instruct(guard_reason_ok)),
                          counter={"fields": PureUpperBoundCounter(), "reasoning": PureUpperBoundCounter()})
    assert len(f_ub.calls) == 1 and res_ub["source_batch_version"] == 2


def test_streamed_preview_recognizes_body_prompt_v2_and_long_literals_through_invoke_capture(monkeypatch):
    import inspect
    import json
    from copy import deepcopy
    from kei_exp.kie.extract import captured_provider
    from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT, BODY_PROMPT, BODY_PROMPT_V2
    from kei_exp.workflows import durable_extract as worker
    from tests.test_durable_calls import Streamed

    long_title = "Archival verbatim heading " + ("word " * 25)
    assert len(long_title) > ANCHOR_LIMIT
    doc = evidence(passages([f"Title: {long_title} end"]))
    reply_json = json.dumps({"title": f"@1|{long_title}", "items": []})

    def run_capture(system_prompt: str):
        shown = []
        monkeypatch.setattr(captured_provider.requests, "post", lambda *_, **__: Streamed(reply_json))
        monkeypatch.setattr(worker, "show", lambda key, value: shown.append((key, deepcopy(value))))
        monkeypatch.setattr(worker, "planned_source", lambda _lease, _planner: (None, doc))

        schema_tree = request().schema_.model_dump(by_alias=True, exclude_none=True)

        class Lease:
            state = {"selection": {
                "schemaTree": schema_tree,
                "resolved": {"fieldPreviewVersion": 1, "options": {
                    "strategy": "article", "article": {"reading": "source_spans", "batches_version": 2},
                }},
            }}

            def __init__(self, *_):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_):
                pass

            def call(self, routine, *args):
                if routine == "read_call":
                    return {"checkpoint": None, "intent": "RUN", "input": {"digest": "fixed", "request": {
                        "composer": 1,
                        "provider": {"url": "http://model/v1/chat/completions", "timeout": 5, "model": "fixture/model",
                                     "adapter": "instruct", "adapterVersion": 1, "maxTokens": 4096},
                        "budget": {"context": 32768, "counted": 120, "reserve": 4096},
                        "body": {"stage": "record", "record": 0, "system": system_prompt, "user": "@1", "schema": {},
                                 "max_tokens": 4096, "max_whitespace": None, "httpRequest": {"model": "fixture/model", "messages": []}},
                    }}}
                if routine == "begin_call":
                    return True
                if routine == "commit_output":
                    return {"output": args[2]}

        monkeypatch.setattr(worker, "Lease", Lease)
        monkeypatch.setattr(worker, "coordinator", lambda: None)
        res = inspect.unwrap(worker.invoke_capture)("extraction", "attempt", "capture")
        assert res == {"ok": True, "capture": "capture"}
        return [payload for key, payload in shown if key == "fields"][-1]

    v1_shown = run_capture(BODY_PROMPT + "\nRecord: Survey")
    v2_shown = run_capture(BODY_PROMPT_V2 + "\nRecord: Survey")
    assert v1_shown["values"]["title"] is None
    assert v2_shown["values"]["title"] == long_title


def test_r4_04_r4_05_r4_06_r4_08_metadata_preflight_carried_nuextract_and_mixed(monkeypatch):
    import pytest
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.article import RootUnanswered
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
    from kei_exp.kie.extract.retained import publish_final, record_identity
    from kei_exp.kie.extract.stages import DOCUMENT_REPLY_TOKENS
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import MemoryLease, finish

    from tests.helpers.durable_double import DurableLeaseDouble

    MergingLease = DurableLeaseDouble

    class Instruct(CountingChat, OpenAIChat):
        def __init__(self, fn):
            CountingChat.__init__(self, fn)

    def make_passages(texts, *, page):
        return [Passage(id=f"p{page}_s{i}", page=page, index=i, text=text, label="Text",
                        bbox_pt=(0.0, float(i * 15), 200.0, float(i * 15 + 12)), extent="block")
                for i, text in enumerate(texts)]

    ctr_12k = WordCounter()
    ctr_12k.context_tokens = 12_288
    ctr_8k = WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_32k = WordCounter()
    ctr_32k.context_tokens = 32_768

    meta_schema = {
        "recordDescription": "Metadata only",
        "schemaNodes": [{"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"}],
    }
    meta_v2_no_batch = run.ExtractRequest(schema=meta_schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})

    # 1) R3-05 mutation guards:
    #    (a) Reply reserve guard: total document input (~10,600) fits 12,288 alone, overflows with + DOCUMENT_REPLY_TOKENS.
    reserve_doc = evidence([
        *make_passages(["Alpha " + "word " * 5_300], page=1),
        *make_passages(["Beta " + "word " * 5_300], page=2),
    ])
    reserve_calls = []
    res_reserve = run.dispatch(
        None, reserve_doc, meta_v2_no_batch,
        Router(Instruct(lambda s, u, sp: (reserve_calls.append(u), {"doc_title": "Reserve OK"})[1]),
               Instruct(lambda *_: {})),
        counter={"fields": ctr_12k, "reasoning": ctr_12k},
    )
    assert len(reserve_calls) == 2 and res_reserve["records"][0]["doc_title"] == "Reserve OK"

    #    (b) Indivisible oversized passage guard: durable run refuses BEFORE capture (0 captures, raises RootUnanswered).
    giant_doc = evidence(make_passages(["Giant " + "word " * 14_000], page=1))
    lease_giant = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    monkeypatch.setattr(models, "instruction_chat", lambda client: isinstance(client, CountingChat) and not isinstance(client, NuExtractChat))
    with pytest.raises(RootUnanswered, match="article_root_unanswered"):
        finish(
            lease_giant,
            CountingChat(lambda *_: {"doc_title": "Should never run"}),
            lambda router, _c: run.dispatch(None, giant_doc, meta_v2_no_batch, router,
                                            counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )
    assert len(lease_giant.units) == 0, "indivisible oversized passage must be refused before any durable capture"

    # 2) R4-04: Partial metadata (one 14,000-word refused passage + one readable title passage) MUST stay provisional
    #    and absent from completedDocumentFields in BOTH live and final snapshots, so later adoption with a larger
    #    budget re-reads it cleanly.
    partial_doc = evidence([
        *make_passages(["Giant " + "word " * 14_000], page=1),
        *make_passages(["Readable Report Title"], page=2),
    ])
    lease_partial = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    res_partial = finish(
        lease_partial,
        CountingChat(lambda *_: {"doc_title": "Readable Report Title"}),
        lambda router, _c: run.dispatch(None, partial_doc, meta_v2_no_batch, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert res_partial["records"][0]["doc_title"] == "Readable Report Title"
    assert res_partial["completion"]["processing"] is False
    for snap in lease_partial.publications.values():
        assert snap["coverage"]["completedDocumentFields"] == {}, (
            f"partial metadata must never poison completedDocumentFields: {snap['coverage']}"
        )
    final_partial = lease_partial.latest_snapshot
    assert final_partial["values"][0]["grounding"] == "provisional"

    # Adopt that partial snapshot under a larger 32,768 budget WITH preserved sourceRevisionId, seeded latest_snapshot,
    # and real CapturePlanner.filter_evidence(): doc_title MUST be re-read and then marked complete.
    lease_adopt = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_adopt.state["source"]["sourceRevisionId"] = lease_partial.state["source"]["sourceRevisionId"]
    lease_adopt.latest_snapshot = final_partial
    lease_adopt.historical = {
        "manifest": {"coverage": {"reprocessValueIds": []}},
        "snapshot": final_partial,
    }
    filtered_adopt = CapturePlanner(lease_adopt).filter_evidence(partial_doc)
    reread_calls = []
    res_adopt = finish(
        lease_adopt,
        CountingChat(lambda s, u, sp: (reread_calls.append(u), {"doc_title": "Full 32k Title"})[1]),
        lambda router, _c: run.dispatch(None, filtered_adopt, meta_v2_no_batch, router,
                                        counter={"fields": ctr_32k, "reasoning": ctr_32k}),
    )
    assert len(reread_calls) == 1 and res_adopt["records"][0]["doc_title"] == "Full 32k Title"
    gen1_snap = lease_adopt.latest_snapshot
    gen1_val = gen1_snap["values"][0]
    assert gen1_snap["coverage"]["completedDocumentFields"].get(gen1_val["id"]) is True
    assert gen1_val["grounding"] == "ungrounded"

    # 2b) R5-05 (3-generation sequence): Explicitly reprocess Gen 1 at 12,288 (partial refusal) -> MUST invalidate
    #     completedDocumentFields[vid] to False so Gen 3 adoption at 32,768 re-reads and confirms it to ungrounded!
    lease_gen2 = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_gen2.state["source"]["sourceRevisionId"] = lease_partial.state["source"]["sourceRevisionId"]
    lease_gen2.latest_snapshot = gen1_snap
    lease_gen2.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [gen1_val["id"]]}},
        "snapshot": gen1_snap,
    }
    filtered_gen2 = CapturePlanner(lease_gen2).filter_evidence(partial_doc)
    finish(
        lease_gen2,
        CountingChat(lambda *_: {"doc_title": "Full 32k Title"}),
        lambda router, _c: run.dispatch(None, filtered_gen2, meta_v2_no_batch, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    gen2_snap = lease_gen2.latest_snapshot
    assert gen2_snap["values"][0]["grounding"] == "provisional"
    assert gen2_snap["coverage"]["completedDocumentFields"].get(gen1_val["id"]) is False
    # Mutation killer: inspect BOTH live provisional publication AND RAW final provisional publication independently!
    assert len(lease_gen2.raw_publications) >= 2
    assert lease_gen2.raw_publications[0][2]["completedDocumentFields"].get(gen1_val["id"]) is False, "live provisional must invalidate"
    assert lease_gen2.raw_publications[-1][2]["completedDocumentFields"].get(gen1_val["id"]) is False, "raw final provisional payload must invalidate"
    # Mutation killer: seed a genuinely provisional document value with a poisoned `true` marker -> document_inputs()
    # MUST NOT carry it, and a completed identical reread MUST confirm it!
    poisoned_snap = {
        **gen1_snap,
        "coverage": {**gen1_snap["coverage"], "completedDocumentFields": {gen1_val["id"]: True}},
        "values": [{**gen1_val, "grounding": "provisional"}],
    }
    lease_poison = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_poison.state["source"]["sourceRevisionId"] = lease_partial.state["source"]["sourceRevisionId"]
    lease_poison.latest_snapshot = deepcopy(poisoned_snap)
    lease_poison.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(poisoned_snap)}
    from kei_exp.kie.extract.retained import document_inputs
    out_poison, carried_poison = document_inputs(
        Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=CapturePlanner(lease_poison)),
        meta_v2_no_batch.schema_,
    )
    assert carried_poison == {} and len(out_poison.document_nodes) == 1
    finish(
        lease_poison,
        CountingChat(lambda *_: {"doc_title": "Full 32k Title"}),
        lambda router, _c: run.dispatch(None, partial_doc, meta_v2_no_batch, router,
                                        counter={"fields": ctr_32k, "reasoning": ctr_32k}),
    )
    assert lease_poison.latest_snapshot["values"][0]["grounding"] == "ungrounded"

    lease_gen3 = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_gen3.state["source"]["sourceRevisionId"] = lease_partial.state["source"]["sourceRevisionId"]
    lease_gen3.latest_snapshot = gen2_snap
    lease_gen3.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": gen2_snap}
    filtered_gen3 = CapturePlanner(lease_gen3).filter_evidence(partial_doc)
    gen3_calls = []
    finish(
        lease_gen3,
        CountingChat(lambda s, u, sp: (gen3_calls.append(u), {"doc_title": "Full 32k Title"})[1]),
        lambda router, _c: run.dispatch(None, filtered_gen3, meta_v2_no_batch, router,
                                        counter={"fields": ctr_32k, "reasoning": ctr_32k}),
    )
    assert len(gen3_calls) == 1
    assert lease_gen3.latest_snapshot["values"][0]["grounding"] == "ungrounded"
    assert lease_gen3.latest_snapshot["coverage"]["completedDocumentFields"].get(gen1_val["id"]) is True

    # Mutation killer: ungrounded document value WITHOUT completedDocumentFields marker MUST NOT be carried.
    unmarked_snap = {
        **gen1_snap,
        "coverage": {**gen1_snap["coverage"], "completedDocumentFields": {}},
    }
    lease_unmarked = MergingLease(meta_v2_no_batch.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_unmarked.state["source"]["sourceRevisionId"] = lease_partial.state["source"]["sourceRevisionId"]
    lease_unmarked.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": unmarked_snap}
    from kei_exp.kie.extract.retained import document_inputs
    out_unmarked, carried_unmarked = document_inputs(
        Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=CapturePlanner(lease_unmarked)),
        meta_v2_no_batch.schema_,
    )
    assert carried_unmarked == {} and len(out_unmarked.document_nodes) == 1

    # 3) R4-05: Carried document field with a 4,500-word schema description must NOT inflate preflight for a newly
    #    added document field over a 7,000-word indivisible source at 12,288 tokens.
    carried_and_new = {
        "recordDescription": "Metadata with carried title",
        "schemaNodes": [
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document",
             "description": "verbose " * 4_500},
            {"id": "pub", "name": "publisher", "type": "string", "valueSource": "document"},
        ],
    }
    req_r4_05 = run.ExtractRequest(schema=carried_and_new, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})
    lease_r4_05 = MergingLease(req_r4_05.schema_.model_dump(by_alias=True, exclude_none=True))
    doc_rid = record_identity(lease_r4_05.state["source"]["sourceRevisionId"], "document-fields")
    carried_val_id = f"{doc_rid}:dt"
    lease_r4_05.historical = {
        "manifest": {"coverage": {"reprocessValueIds": []}},
        "snapshot": {
            "id": "hist-snap-1",
            "coverage": {"completedDocumentFields": {carried_val_id: True}},
            "values": [{
                "id": carried_val_id, "recordId": doc_rid, "fieldId": "dt",
                "path": ["records", 0, "doc_title"], "processing": "saved", "grounding": "ungrounded",
                "modelValue": "Historical Title",
                "node": carried_and_new["schemaNodes"][0],
            }],
        },
    }
    doc_7k = evidence(make_passages(["Source text " + "word " * 7_000], page=1))
    r4_05_calls = []
    res_r4_05 = finish(
        lease_r4_05,
        CountingChat(lambda s, u, sp: (r4_05_calls.append(sp), {"publisher": "Oxford Press"})[1]),
        lambda router, _c: run.dispatch(None, doc_7k, req_r4_05, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert len(r4_05_calls) == 1
    assert set(r4_05_calls[0]["properties"]) == {"publisher"}
    assert res_r4_05["records"][0] == {"doc_title": "Historical Title", "publisher": "Oxford Press"}
    assert res_r4_05["completion"]["processing"] is True

    # 4) R4-06: NuExtract default admission (admitted_article clears reading=None, keeps batches_version=2) succeeds
    #    in 1 call on an 8,800-word metadata-only document when fields=12,288 and reasoning=8,192.
    class FakeNuExtract(CountingChat, NuExtractChat):
        def __init__(self, fn):
            CountingChat.__init__(self, fn)

    default_article_req = run.ExtractRequest(schema=meta_schema, options=run.historical_options("article"))
    nu_chat = FakeNuExtract(lambda *_: {"doc_title": "NuExtract Metadata Title"})
    inst_reason = Instruct(lambda *_: {})
    admitted_opts = models.admitted_article(
        default_article_req.options.article, default_article_req.schema_.record_nodes, nu_chat, inst_reason,
    )
    assert admitted_opts.reading is None and admitted_opts.batches_version == 2
    nu_req = default_article_req.model_copy(update={
        "options": default_article_req.options.model_copy(update={"article": admitted_opts}),
    })
    doc_8800 = evidence(make_passages(["Report " + "word " * 8_800], page=1))
    res_nu = run.dispatch(
        None, doc_8800, nu_req, Router(nu_chat, inst_reason),
        counter={"fields": ctr_12k, "reasoning": ctr_8k},
    )
    assert len(nu_chat.calls) == 1 and res_nu["records"][0]["doc_title"] == "NuExtract Metadata Title"

    # Also verify NuExtract metadata-only without document_overflow fits in 1 call on 8,800 words.
    nu_chat_nobatch = FakeNuExtract(lambda *_: {"doc_title": "NuExtract NoBatch Title"})
    nu_req_nobatch = nu_req.model_copy(update={
        "options": nu_req.options.model_copy(update={
            "article": admitted_opts.model_copy(update={"document_overflow": None}),
        }),
    })
    res_nu_nb = run.dispatch(
        None, doc_8800, nu_req_nobatch, Router(nu_chat_nobatch, inst_reason),
        counter={"fields": ctr_12k, "reasoning": ctr_8k},
    )
    assert len(nu_chat_nobatch.calls) == 1 and res_nu_nb["records"][0]["doc_title"] == "NuExtract NoBatch Title"

    # 5) R4-08: Mixed v2 Article (verbatim record field + document field with 3,500-word description + two 3,500-word
    #    passages at 12,288 tokens, document_overflow=None) independently partitions document windows durably without
    #    hitting durable.py ValueError.
    mixed_schema = {
        "recordDescription": "Mixed verbatim record and verbose document metadata",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "verbatim-string"},
            {"id": "doc_n", "name": "doc_note", "type": "string", "valueSource": "document",
             "description": "verbose " * 3_500},
        ],
    }
    mixed_req = run.ExtractRequest(schema=mixed_schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})
    mixed_doc = evidence([
        *make_passages(["Record Alpha " + "word " * 3_500], page=1),
        *make_passages(["Record Beta " + "word " * 3_500], page=2),
    ])
    lease_mixed = MergingLease(mixed_req.schema_.model_dump(by_alias=True, exclude_none=True))

    def answer_mixed(system, user, reply_schema):
        if "doc_note" in reply_schema.get("properties", {}):
            return {"doc_note": "Note Alpha" if "Record Alpha" in user else None}
        if "record_title" in reply_schema.get("properties", {}):
            return {"record_title": "@1|Record Alpha"}
        return {}

    res_mixed = finish(
        lease_mixed,
        CountingChat(answer_mixed),
        lambda router, _c: run.dispatch(None, mixed_doc, mixed_req, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert res_mixed["records"][0] == {"record_title": "Record Alpha", "doc_note": "Note Alpha"}
    doc_calls_mixed = [c for c in res_mixed["calls"] if c["stage"] == "document"]
    assert len(doc_calls_mixed) == 2 and all(c["ok"] for c in doc_calls_mixed)
    assert res_mixed["completion"]["processing"] is True
    assert DOCUMENT_REPLY_TOKENS == 2048

    # 6) R5-06: Mixed v2 Article where record field completes on the whole single 7,000-word passage while metadata
    #    (3,500-word desc) is refused at 12,288 -> adopting at 32,768 masks 100% of record passages, must NOT hit
    #    historicalOnly, must read doc_note over the complete canonical passage, and must preserve record_title!
    r506_schema = {
        "recordDescription": "Mixed single-passage record and verbose metadata",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string"},
            {"id": "doc_n", "name": "doc_note", "type": "string", "valueSource": "document",
             "description": "verbose " * 3_500},
        ],
    }
    r506_req = run.ExtractRequest(schema=r506_schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})
    r506_doc = evidence(make_passages(["Record Alpha " + "word " * 7_000], page=1))
    lease_r506_1 = MergingLease(r506_req.schema_.model_dump(by_alias=True, exclude_none=True))
    res_r506_1 = finish(
        lease_r506_1,
        CountingChat(lambda s, u, sp: (
            {"record_title": "Record Alpha"} if "record_title" in sp.get("properties", {})
            else ({k: "E1" for k in sp["properties"]} if "C1" in sp.get("properties", {}) else {})
        )),
        lambda router, _c: run.dispatch(None, r506_doc, r506_req, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert res_r506_1["records"][0]["record_title"] == "Record Alpha"
    assert res_r506_1["records"][0]["doc_note"] is None
    snap_r506_1 = lease_r506_1.latest_snapshot
    # Now adopt at 32,768 through real filter_evidence(): evidence.passages is empty, canonical_passages is preserved!
    lease_r506_2 = MergingLease(r506_req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_r506_2.state["source"]["sourceRevisionId"] = lease_r506_1.state["source"]["sourceRevisionId"]
    lease_r506_2.state["intent"] = "RUN"
    lease_r506_2.latest_snapshot = snap_r506_1
    lease_r506_2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": snap_r506_1}
    planner_r506_2 = CapturePlanner(lease_r506_2)
    filtered_r506_2 = planner_r506_2.filter_evidence(r506_doc)
    assert filtered_r506_2.passages == () and len(filtered_r506_2.canonical_passages) == 1
    # Verify real worker.plan_next() (not just document_inputs()) does NOT take the historicalOnly shortcut while
    # doc_note is outstanding, and DOES return historicalOnly once doc_note is completed!
    import inspect
    from contextlib import nullcontext
    from kei_exp.workflows import durable_extract as worker_mod
    raw_plan_next = inspect.unwrap(worker_mod.plan_next)
    monkeypatch.setattr(worker_mod, "coordinator", lambda: None)
    monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease_r506_2))
    monkeypatch.setattr(worker_mod, "effective", lambda _l: (r506_req, Router(Instruct(lambda *_: {}), Instruct(lambda *_: {}))))
    monkeypatch.setattr(worker_mod, "planned_source", lambda _l, planner: (None, planner.filter_evidence(r506_doc)))
    monkeypatch.setattr(worker_mod, "dispatch", lambda d, ev, req, rtr, chunks=None: run.dispatch(
        d, ev, req, rtr, counter={"fields": ctr_32k, "reasoning": ctr_32k}))
    plan_step_out = raw_plan_next("ext-r506", "att-r506")
    assert plan_step_out.get("historicalOnly") is not True and plan_step_out.get("pending")
    lease_r506_2.units.clear()
    lease_r506_2.plans.clear()
    r506_2_calls = []
    res_r506_2 = finish(
        lease_r506_2,
        CountingChat(lambda s, u, sp: (r506_2_calls.append((sp, u)), {"doc_note": "Full Canonical Note"})[1]),
        lambda router, _c: run.dispatch(None, filtered_r506_2, r506_req, router,
                                        counter={"fields": ctr_32k, "reasoning": ctr_32k}),
    )
    assert len(r506_2_calls) == 1 and "Record Alpha" in r506_2_calls[0][1]
    assert res_r506_2["completion"]["processing"] is True
    by_fid = {v["fieldId"]: v for v in lease_r506_2.latest_snapshot["values"]}
    assert by_fid["rec_t"]["modelValue"] == "Record Alpha"
    assert by_fid["doc_n"]["modelValue"] == "Full Canonical Note"
    assert by_fid["doc_n"]["grounding"] == "ungrounded"
    # Now with both record AND metadata completed, plan_next() DOES return historicalOnly!
    lease_r506_3 = MergingLease(r506_req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_r506_3.state["source"]["sourceRevisionId"] = lease_r506_1.state["source"]["sourceRevisionId"]
    lease_r506_3.state["intent"] = "RUN"
    lease_r506_3.latest_snapshot = deepcopy(lease_r506_2.latest_snapshot)
    lease_r506_3.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(lease_r506_2.latest_snapshot)}
    monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease_r506_3))
    assert raw_plan_next("ext-r506", "att-r506-done") == {"historicalOnly": True}

    # 7) R5-07: Historical source_spans Article with omitted OR explicit batches_version=1 and a carried 4,500-word
    #    document field over a 7,000-word source MUST keep the baseline literal record reader (NOT source_batch).
    r507_schema = {
        "recordDescription": "Historical replay test",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document",
             "description": "verbose " * 4_500},
        ],
    }
    for hist_bv in (None, 1):
        art_opts = {"context": "full", "grounding": "semantic", "grounding_overflow": "windows", "reading": "source_spans"}
        if hist_bv is not None:
            art_opts["batches_version"] = hist_bv
        r507_req = run.ExtractRequest(schema=r507_schema, options={"strategy": "article", "article": art_opts})
        lease_r507 = MergingLease(r507_req.schema_.model_dump(by_alias=True, exclude_none=True))
        doc_rid_507 = record_identity(lease_r507.state["source"]["sourceRevisionId"], "document-fields")
        carried_507_id = f"{doc_rid_507}:dt"
        lease_r507.historical = {
            "manifest": {"coverage": {"reprocessValueIds": []}},
            "snapshot": {
                "id": "hist-507",
                "coverage": {"completedDocumentFields": {carried_507_id: True}},
                "values": [{
                    "id": carried_507_id, "recordId": doc_rid_507, "fieldId": "dt",
                    "path": ["records", 0, "doc_title"], "processing": "saved", "grounding": "ungrounded",
                    "modelValue": "Historical Title", "node": r507_schema["schemaNodes"][1],
                }],
            },
        }
        r507_record_prompts = []
        finish(
            lease_r507,
            CountingChat(lambda s, u, sp: (
                (r507_record_prompts.append(u), {"record_title": "Record Alpha"})[1]
                if "record_title" in sp.get("properties", {})
                else {k: "E1" for k in sp["properties"]}
            )),
            lambda router, _c: run.dispatch(None, doc_7k, r507_req, router,
                                            counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )
        assert r507_record_prompts and "### Source document" in r507_record_prompts[0]
        assert "@1 [page 1" not in r507_record_prompts[0]

    # 8) R5-09 & R5-10: Explicit bounded v2 (12,288) over two 3,600-word passages:
    #    - R5-09: metadata-only with document_overflow="batches" uses 1 call and MUST NOT invoke source_contexts().
    #    - R5-10: mixed with document_overflow=None partitions records into 2 calls, keeps fitting metadata in 1 call.
    from kei_exp.kie.extract import article as article_mod
    two_3600_doc = evidence([
        *make_passages(["Part One " + "word " * 3_600], page=1),
        *make_passages(["Part Two " + "word " * 3_600], page=2),
    ])
    r509_req = run.ExtractRequest(schema=meta_schema, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 12_288, "overlap_passages": 0,
        "grounding": "semantic", "grounding_overflow": "windows",
        "document_overflow": "batches", "batches_version": 2,
    }})
    r509_calls = []
    orig_source_contexts = article_mod.source_contexts
    monkeypatch.setattr(article_mod, "source_contexts", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("source_contexts must not run for metadata-only")))
    try:
        res_r509 = run.dispatch(
            None, two_3600_doc, r509_req,
            Router(Instruct(lambda s, u, sp: (r509_calls.append(u), {"doc_title": "Single Bounded Call"})[1]),
                   Instruct(lambda *_: {})),
            counter={"fields": ctr_32k, "reasoning": ctr_32k},
        )
    finally:
        monkeypatch.setattr(article_mod, "source_contexts", orig_source_contexts)
    assert len(r509_calls) == 1 and res_r509["records"][0]["doc_title"] == "Single Bounded Call"

    r510_schema = {
        "recordDescription": "Mixed bounded test",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"},
        ],
    }
    r510_req = run.ExtractRequest(schema=r510_schema, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 12_288, "overlap_passages": 0,
        "grounding": "semantic", "grounding_overflow": "windows", "batches_version": 2,
    }})
    r510_doc_calls = []
    r510_rec_calls = []

    def answer_r510(s, u, sp):
        if "doc_title" in sp.get("properties", {}):
            r510_doc_calls.append(u)
            return {"doc_title": "Whole Metadata"}
        if "record_title" in sp.get("properties", {}):
            r510_rec_calls.append(u)
            return {"record_title": "Part One" if "Part One" in u else None}
        return {k: "E1" for k in sp["properties"]}

    res_r510 = run.dispatch(
        None, two_3600_doc, r510_req,
        Router(Instruct(answer_r510), Instruct(answer_r510)),
        counter={"fields": ctr_32k, "reasoning": ctr_32k},
    )
    assert len(r510_rec_calls) == 2 and len(r510_doc_calls) == 1
    assert res_r510["records"][0]["doc_title"] == "Whole Metadata"

    # 9) R5-11: Carried null absence MUST NOT bypass RootUnanswered, while carried False and 0 MUST be preserved.
    r511_schema = {
        "recordDescription": "Carried absence vs falsy values",
        "schemaNodes": [
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "fl", "name": "reviewed_flag", "type": "boolean", "valueSource": "document"},
            {"id": "ct", "name": "page_total", "type": "integer", "valueSource": "document"},
            {"id": "pub", "name": "publisher", "type": "string", "valueSource": "document"},
        ],
    }
    r511_req = run.ExtractRequest(schema=r511_schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})
    lease_null = MergingLease(r511_req.schema_.model_dump(by_alias=True, exclude_none=True))
    rid_null = record_identity(lease_null.state["source"]["sourceRevisionId"], "document-fields")
    null_vid = f"{rid_null}:dt"
    lease_null.historical = {
        "manifest": {"coverage": {"reprocessValueIds": []}},
        "snapshot": {
            "id": "hist-null",
            "coverage": {"completedDocumentFields": {null_vid: True}},
            "values": [{
                "id": null_vid, "recordId": rid_null, "fieldId": "dt",
                "path": ["records", 0, "doc_title"], "processing": "absent", "grounding": "ungrounded",
                "modelValue": None, "node": r511_schema["schemaNodes"][0],
            }],
        },
    }
    with pytest.raises(RootUnanswered, match="article_root_unanswered"):
        finish(
            lease_null,
            CountingChat(lambda *_: {}),
            lambda router, _c: run.dispatch(None, giant_doc, r511_req, router,
                                            counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )

    for field_idx, carried_val in ((1, False), (2, 0)):
        node_def = r511_schema["schemaNodes"][field_idx]
        lease_falsy = MergingLease(r511_req.schema_.model_dump(by_alias=True, exclude_none=True))
        rid_falsy = record_identity(lease_falsy.state["source"]["sourceRevisionId"], "document-fields")
        falsy_vid = f"{rid_falsy}:{node_def['id']}"
        lease_falsy.historical = {
            "manifest": {"coverage": {"reprocessValueIds": []}},
            "snapshot": {
                "id": f"hist-{node_def['id']}",
                "coverage": {"completedDocumentFields": {falsy_vid: True}},
                "values": [{
                    "id": falsy_vid, "recordId": rid_falsy, "fieldId": node_def["id"],
                    "path": ["records", 0, node_def["name"]], "processing": "saved", "grounding": "ungrounded",
                    "modelValue": carried_val, "node": node_def,
                }],
            },
        }
        res_falsy = finish(
            lease_falsy,
            CountingChat(lambda *_: {}),
            lambda router, _c: run.dispatch(None, giant_doc, r511_req, router,
                                            counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )
        assert res_falsy["records"][0][node_def["name"]] is carried_val or res_falsy["records"][0][node_def["name"]] == carried_val
        assert res_falsy["completion"]["processing"] is False

    # 10) R6-06: PostgreSQL-faithful partial -> complete -> replay -> Stop MUST NOT overwrite completed "Report"
    #     with provisional null/false!
    import json as _json
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import Boundary, NeedsCall

    r606_schema = {
        "recordDescription": "Bounded metadata replay test",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"},
        ],
    }
    r606_req = run.ExtractRequest(schema=r606_schema, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8_192, "overlap_passages": 0,
        "grounding": "semantic", "grounding_overflow": "windows", "batches_version": 2,
    }})
    three_3000_doc = evidence([
        *make_passages(["First Part " + "word " * 3_000], page=1),
        *make_passages(["Second Part " + "word " * 3_000], page=2),
        *make_passages(["Third Part " + "word " * 3_000], page=3),
    ])
    lease_r606 = MergingLease(r606_req.schema_.model_dump(by_alias=True, exclude_none=True))
    doc_script = CountingChat(lambda s, u, sp: (
        {"doc_title": "Report" if "Third Part" in u else None}
        if "doc_title" in sp.get("properties", {}) else {"record_title": "Record"}
    ))
    # Run until document windows finish (completing doc_title="Report" with True), then stop on record stage!
    for _ in range(10):
        planner = CapturePlanner(lease_r606)
        router = Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=planner)
        try:
            run.dispatch(None, three_3000_doc, r606_req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k})
            break
        except NeedsCall:
            pending = [u for u in lease_r606.units.values() if u["id"] in planner.pending]
            if any(u["descriptor"]["stage"] == "record" for u in pending):
                # Document stage completed; now flip intent=STOP, remove unstarted record units, and replay!
                for uk, uv in list(lease_r606.units.items()):
                    if uv["descriptor"]["stage"] == "record":
                        del lease_r606.units[uk]
                        lease_r606.plans.pop("call:" + uk, None)
                break
            for unit in pending:
                req = unit["input"]["request"]
                body = req["body"]
                rep = doc_script.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                unit["checkpoint"] = {"output": {
                    "parsed": _json.loads(rep.text),
                    "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                          rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                          body["max_tokens"]))],
                }}
    doc_vid_606 = next(v["id"] for v in lease_r606.latest_snapshot["values"] if v["fieldId"] == "dt")
    assert lease_r606.latest_snapshot["values"][0]["modelValue"] == "Report"
    assert lease_r606.latest_snapshot["coverage"]["completedDocumentFields"][doc_vid_606] is True
    # Replay under STOP: replaying window 1 (null) + window 2 (Report) before hitting Boundary on record stage
    # MUST keep head at "Report" with completedDocumentFields[doc_vid_606] == True!
    lease_r606.intent = "STOP"
    lease_r606.state["intent"] = "STOP"
    planner_stop = CapturePlanner(lease_r606)
    with pytest.raises(Boundary):
        run.dispatch(None, three_3000_doc, r606_req,
                     Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=planner_stop),
                     counter={"fields": ctr_8k, "reasoning": ctr_8k})
    final_606_val = next(v for v in lease_r606.latest_snapshot["values"] if v["fieldId"] == "dt")
    assert final_606_val["modelValue"] == "Report"
    assert final_606_val["grounding"] == "ungrounded"
    assert lease_r606.latest_snapshot["coverage"]["completedDocumentFields"][doc_vid_606] is True

    # 11) R6-08: Legacy (batches_version omitted OR 1) all-records-masked bounded 8,192 Article with no
    #     document_overflow and 9,113-token canonical metadata MUST preflight and split cleanly (zero capture overflow),
    #     and all-records-masked derived schema MUST NOT emit false derived_unavailable!
    r608_schema = {
        "recordDescription": "Legacy all-masked metadata",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string", "evidencePolicy": "derived"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document",
             "description": "verbose " * 1_000},
        ],
    }
    two_3000_doc = evidence([
        *make_passages(["Part A " + "word " * 3_000], page=1),
        *make_passages(["Part B " + "word " * 3_000], page=2),
    ])
    for legacy_bv in (None, 1):
        art_608 = {"context": "bounded", "context_tokens": 8_192, "overlap_passages": 0,
                   "grounding": "semantic", "grounding_overflow": "windows"}
        if legacy_bv is not None:
            art_608["batches_version"] = legacy_bv
        req_608 = run.ExtractRequest(schema=r608_schema, options={"strategy": "article", "article": art_608})
        lease_608 = MergingLease(req_608.schema_.model_dump(by_alias=True, exclude_none=True))
        rec_rid_608 = record_identity(lease_608.state["source"]["sourceRevisionId"], "document")
        full_mask_608 = [
            {"segment": p.id, "start": 0, "end": len(p.text)} for p in two_3000_doc.passages
        ]
        lease_608.historical = {
            "manifest": {"coverage": {"reprocessValueIds": []}},
            "snapshot": {
                "id": "hist-608",
                "coverage": {
                    "completedScopes": {"k": {"scope": "document", "primary": full_mask_608}},
                    "completedDocumentFields": {},
                },
                "values": [{
                    "id": f"{rec_rid_608}:rec_t", "recordId": rec_rid_608, "fieldId": "rec_t",
                    "path": ["records", 0, "record_title"], "processing": "saved", "grounding": "ungrounded",
                    "modelValue": "Historical Derived", "node": r608_schema["schemaNodes"][0],
                }],
            },
        }
        filtered_608 = CapturePlanner(lease_608).filter_evidence(two_3000_doc)
        assert filtered_608.passages == () and len(filtered_608.canonical_passages) == 2
        doc_calls_608 = []
        res_608 = finish(
            lease_608,
            CountingChat(lambda s, u, sp: (doc_calls_608.append(u), {"doc_title": "Split OK"})[1]),
            lambda router, _c: run.dispatch(None, filtered_608, req_608, router,
                                            counter={"fields": ctr_8k, "reasoning": ctr_8k}),
        )
        assert len(doc_calls_608) == 2 and res_608["records"][0]["doc_title"] == "Split OK"
        assert not any(issue["code"] == "derived_unavailable" for issue in res_608["issues"])

    # 12) R6-09: Automatic full-context v2 record fallback (fields=12,288, reasoning=8,192, record > 12,288,
    #     metadata ~11,111 <= 12,288) MUST preserve original fields 12,288 budget for fitting metadata (1 call)
    #     under BOTH document_overflow=None and "batches", while explicit context="bounded" (8,192) still splits!
    r609_schema = {
        "recordDescription": "Auto fallback metadata budget test",
        "schemaNodes": [
            {"id": "rec_t", "name": "record_title", "type": "string"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"},
        ],
    }
    for overflow_opt in (None, "batches"):
        art_609 = {"context": "full", "grounding": "semantic", "grounding_overflow": "windows",
                   "reading": "source_spans", "batches_version": 2}
        if overflow_opt is not None:
            art_609["document_overflow"] = overflow_opt
        req_609 = run.ExtractRequest(schema=r609_schema, options={"strategy": "article", "article": art_609})
        doc_calls_609, rec_calls_609 = [], []

        def ans_609(s, u, sp):
            if "doc_title" in sp.get("properties", {}):
                doc_calls_609.append(u)
                return {"doc_title": "Single 12k Metadata"}
            if "record_title" in sp.get("properties", {}):
                rec_calls_609.append(u)
                return {"record_title": "First Part" if "First Part" in u else None}
            return {k: "E1" for k in sp["properties"]}

        res_609 = run.dispatch(
            None, three_3000_doc, req_609,
            Router(Instruct(ans_609), Instruct(ans_609)),
            counter={"fields": ctr_12k, "reasoning": ctr_8k},
        )
        assert len(rec_calls_609) >= 2
        assert len(doc_calls_609) == 1, f"expected 1 metadata call under overflow={overflow_opt}, got {len(doc_calls_609)}"
        assert res_609["records"][0]["doc_title"] == "Single 12k Metadata"

    # Explicit bounded 8,192 ceiling STILL splits 9,000-word metadata into multiple calls.
    req_609_explicit = run.ExtractRequest(schema=r609_schema, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8_192, "overlap_passages": 0,
        "grounding": "semantic", "grounding_overflow": "windows", "batches_version": 2,
    }})
    explicit_doc_calls = []
    run.dispatch(
        None, three_3000_doc, req_609_explicit,
        Router(
            Instruct(lambda s, u, sp: (
                (explicit_doc_calls.append(u), {"doc_title": "Bounded Split"})[1]
                if "doc_title" in sp.get("properties", {}) else {"record_title": "First"}
            )),
            Instruct(lambda s, u, sp: {k: "E1" for k in sp["properties"]}),
        ),
        counter={"fields": ctr_12k, "reasoning": ctr_8k},
    )
    assert len(explicit_doc_calls) >= 2


def _make_article_pg_lease(tree):
    from tests.helpers.durable_double import DurableLeaseDouble
    return DurableLeaseDouble(tree)


def test_r7_06_failed_metadata_batch_preserves_completed_sibling_batch(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    ctr_8k, ctr_12k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_12k.context_tokens = 12_288
    schema = {
        "recordDescription": "Two metadata batches",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
            {"id": "a", "name": "abstract", "type": "string", "valueSource": "document",
             "description": "verbose " * 3_400},
        ],
    }
    req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "document_overflow": "batches", "batches_version": 2,
    }})
    doc = evidence([Passage(id="p1_s0", page=1, index=0, text="The title " + "word " * 3_500, label="Text",
                            bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block")])
    lease1 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    res1 = finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": "The title"} if "title" in sp.get("properties", {}) else {}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    assert res1["records"][0]["title"] == "The title"
    snap1 = lease1.latest_snapshot
    by_f1 = {v["fieldId"]: v for v in snap1["values"]}
    assert by_f1["t"]["grounding"] == "ungrounded"
    assert snap1["coverage"]["completedDocumentFields"].get(by_f1["t"]["id"]) is True
    assert by_f1["a"]["grounding"] == "provisional"
    assert not snap1["coverage"]["completedDocumentFields"].get(by_f1["a"]["id"])

    # Subsequent adoption at 12,288 MUST carry `title` and request ONLY `abstract`!
    lease2 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease2.state["source"]["sourceRevisionId"] = lease1.state["source"]["sourceRevisionId"]
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(snap1)}
    asked_props = []
    res2 = finish(
        lease2,
        CountingChat(lambda s, u, sp: (asked_props.append(set(sp.get("properties", {}))), {"abstract": "Summary"})[1]),
        lambda router, _c: run.dispatch(None, CapturePlanner(lease2).filter_evidence(doc), req, router,
                                        counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert asked_props == [{"abstract"}], f"completed sibling `title` must be carried, got {asked_props}"
    assert res2["records"][0] == {"title": "The title", "abstract": "Summary"}


def test_r7_07_legacy_all_masked_schema_replacement_preflights_metadata(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import record_identity
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    ctr_8k = WordCounter()
    ctr_8k.context_tokens = 8_192
    old_rec_node = {"id": "rec_t", "name": "record_title", "type": "string"}
    meta_only_after_replace = {
        "recordDescription": "Schema after removing last record field",
        "schemaNodes": [
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document",
             "description": "verbose " * 1_000},
        ],
    }
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="Part A " + "word " * 3_000, label="Text", bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Part B " + "word " * 3_000, label="Text", bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    full_mask = [{"segment": p.id, "start": 0, "end": len(p.text)} for p in doc.passages]
    for bv in (None, 1, 2):
        opts = {"context": "bounded", "context_tokens": 8_192, "overlap_passages": 0,
                "grounding": "semantic", "grounding_overflow": "windows"}
        if bv is not None:
            opts["batches_version"] = bv
        req = run.ExtractRequest(schema=meta_only_after_replace, options={"strategy": "article", "article": opts})
        lease = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        rec_rid = record_identity(lease.state["source"]["sourceRevisionId"], "document")
        lease.historical = {
            "manifest": {"coverage": {"reprocessValueIds": []}},
            "snapshot": {
                "id": "hist-707",
                "coverage": {"completedScopes": {"k": {"scope": "document", "primary": full_mask}},
                             "completedDocumentFields": {}},
                "values": [{
                    "id": f"{rec_rid}:rec_t", "recordId": rec_rid, "fieldId": "rec_t",
                    "path": ["records", 0, "record_title"], "processing": "saved", "grounding": "ungrounded",
                    "modelValue": "Removed Record", "node": old_rec_node,
                }],
            },
        }
        filtered = CapturePlanner(lease).filter_evidence(doc)
        assert filtered.passages == () and len(filtered.canonical_passages) == 2
        calls_made = []
        res = finish(
            lease,
            CountingChat(lambda s, u, sp: (calls_made.append(u), {"doc_title": "Replaced Schema OK"})[1]),
            lambda router, _c: run.dispatch(None, filtered, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
        )
        assert len(calls_made) == 2 and res["records"][0]["doc_title"] == "Replaced Schema OK"


def test_r7_09_unmarked_nonprovisional_metadata_reread_restores_completion(monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import record_identity
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    ctr_12k = WordCounter()
    ctr_12k.context_tokens = 12_288
    schema = {
        "recordDescription": "Unmarked metadata restore",
        "schemaNodes": [{"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"}],
    }
    doc = evidence([Passage(id="p1_s0", page=1, index=0, text="Annual Report", label="Text",
                            bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block")])
    for bv in (None, 1, 2):
        opts = {"context": "full", "grounding": "semantic", "grounding_overflow": "windows",
                **({"batches_version": bv} if bv is not None else {})}
        req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": opts})
        lease = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        sr = lease.state["source"]["sourceRevisionId"]
        doc_rid = record_identity(sr, "document-fields")
        vid = digest([doc_rid, "dt"])
        unmarked = {
            "id": "hist-unmarked", "selectionId": "old-sel",
            "coverage": {"completedScopes": {}, "completedDocumentFields": {}},
            "values": [{
                "id": vid, "recordId": doc_rid, "fieldId": "dt", "path": ["records", 0, "doc_title"],
                "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": schema["schemaNodes"][0],
                "modelValue": "Annual Report", "evidence": [], "grounding": "ungrounded",
                "processing": "saved", "lineage": [],
            }],
        }
        lease.latest_snapshot = deepcopy(unmarked)
        lease.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(unmarked)}
        rereads = []
        finish(
            lease,
            CountingChat(lambda s, u, sp: (rereads.append(u), {"doc_title": "Annual Report"})[1]),
            lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )
        assert len(rereads) == 1
        assert lease.latest_snapshot["coverage"]["completedDocumentFields"].get(vid) is True

        # Next adoption MUST carry it with ZERO calls!
        lease2 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        lease2.state["source"]["sourceRevisionId"] = sr
        lease2.latest_snapshot = deepcopy(lease.latest_snapshot)
        lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(lease.latest_snapshot)}
        next_calls = []
        res2 = finish(
            lease2,
            CountingChat(lambda s, u, sp: (next_calls.append(u), {"doc_title": "Should not run"})[1]),
            lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_12k, "reasoning": ctr_12k}),
        )
        assert next_calls == [] and res2["records"][0]["doc_title"] == "Annual Report"


def test_r7_article_mutation_guards(monkeypatch):
    """Independently kills: (1) current-selection provisional overwrite with a DIFFERENT UUID after completion,
    (2) full source_spans masked-derived `derived_unavailable` guard, and (3) duplicate-UUID 23505 double check."""
    import pytest
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_values, record_identity
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    # 1) Current-selection provisional protection against a brand-new provisional UUID after completion:
    doc_schema = {"recordDescription": "Doc", "schemaNodes": [{"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"}]}
    lease_p = _make_article_pg_lease(doc_schema)
    done_snap = publish_values(lease_p, {"doc_title": "Report"}, "document-fields", complete=True)
    vid = done_snap["values"][0]["id"]
    assert lease_p.latest_snapshot["coverage"]["completedDocumentFields"][vid] is True
    # Now attempt a provisional publication with DIFFERENT payload -> different UUID -> MUST NOT overwrite "Report"!
    publish_values(lease_p, {"doc_title": None}, "document-fields", complete=False, metadata={"reason": "late-provisional"})
    assert lease_p.latest_snapshot["values"][0]["modelValue"] == "Report"
    assert lease_p.latest_snapshot["values"][0]["grounding"] == "ungrounded"
    assert lease_p.latest_snapshot["coverage"]["completedDocumentFields"][vid] is True

    # 2) Verify PostgreSQL double raises 23505 on conflicting payload for an existing snapshot UUID:
    with pytest.raises(RuntimeError, match="23505"):
        lease_p.call("publish_snapshot", done_snap["id"], lease_p.state["selection"]["id"], [], {"conflicting": True})

    # 3) Full source_spans derived schema wholly masked -> `generated` is non-empty -> NO false derived_unavailable!
    derived_full_schema = {
        "recordDescription": "Full source_spans derived record",
        "schemaNodes": [
            {"id": "tot", "name": "total", "type": "string", "evidencePolicy": "derived"},
            {"id": "dt", "name": "doc_title", "type": "string", "valueSource": "document"},
        ],
    }
    req_df = run.ExtractRequest(schema=derived_full_schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "grounding_overflow": "windows",
        "reading": "source_spans", "batches_version": 2,
    }})
    doc_df = evidence([Passage(id="p1_s0", page=1, index=0, text="Derived Report", label="Text",
                               bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block")])
    lease_df = _make_article_pg_lease(req_df.schema_.model_dump(by_alias=True, exclude_none=True))
    rec_rid_df = record_identity(lease_df.state["source"]["sourceRevisionId"], "document")
    mask_df = [{"segment": "p1_s0", "start": 0, "end": len("Derived Report")}]
    lease_df.historical = {
        "manifest": {"coverage": {"reprocessValueIds": []}},
        "snapshot": {
            "id": "hist-df",
            "coverage": {"completedScopes": {"k": {"scope": "document", "primary": mask_df}}, "completedDocumentFields": {}},
            "values": [{
                "id": f"{rec_rid_df}:tot", "recordId": rec_rid_df, "fieldId": "tot",
                "path": ["records", 0, "total"], "processing": "saved", "grounding": "ungrounded",
                "modelValue": "42", "node": derived_full_schema["schemaNodes"][0],
            }],
        },
    }
    ctr_12k = WordCounter()
    ctr_12k.context_tokens = 12_288
    filtered_df = CapturePlanner(lease_df).filter_evidence(doc_df)
    res_df = finish(
        lease_df,
        CountingChat(lambda *_: {"doc_title": "Derived Report"}),
        lambda router, _c: run.dispatch(None, filtered_df, req_df, router, counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert res_df["records"][0]["doc_title"] == "Derived Report"
    assert not any(issue["code"] == "derived_unavailable" for issue in res_df["issues"])


def test_r8_04_completed_metadata_conflict_restores_displaced_historical_value(monkeypatch):
    """R8-04: When window 1 publishes a provisional reading that displaces a historical document value and
    window 2 conflicts with it (final assembled value None), completion MUST restore the historical value
    rather than leaving window 1's disputed provisional reading on the head, while keeping the conflict observable."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_final
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    schema = {
        "recordDescription": "Metadata only",
        "schemaNodes": [{"id": "dt", "name": "title", "type": "string", "valueSource": "document"}],
    }
    req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])

    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000

    # Gen 1 (8,192): window 1 returns "Annual Report", window 2 is refused -> head has provisional "Annual Report".
    lease1 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": "Annual Report"}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    assert snap1["values"][0]["modelValue"] == "Annual Report"
    assert snap1["values"][0]["grounding"] == "provisional"

    # Gen 2 & Gen 3 (10,000): window 1 returns "First", window 2 returns "Second" -> conflict (title=None).
    prev_snap = snap1
    for _gen in (2, 3):
        lease_g = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_g.state["source"]["sourceRevisionId"] = sr
        lease_g.latest_snapshot = deepcopy(prev_snap)
        lease_g.historical = {"manifest": {"coverage": {"snapshotId": prev_snap["id"], "reprocessValueIds": []}}, "snapshot": deepcopy(prev_snap)}
        res_g = finish(
            lease_g,
            CountingChat(lambda s, u, sp: {"title": "First" if "First" in u else "Second"}),
            lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
        )
        assert res_g["records"] == [{"title": None}]
        assert any(issue["code"] == "conflicting_document_values" for issue in res_g["issues"])
        # Replay publish_final idempotently — MUST NOT raise 23505 or change head!
        publish_final(lease_g, res_g)
        head_row = lease_g.latest_snapshot["values"][0]
        assert head_row["modelValue"] == "Annual Report"
        assert head_row["grounding"] == "provisional"
        assert not lease_g.latest_snapshot["coverage"]["completedDocumentFields"].get(head_row["id"])
        prev_snap = deepcopy(lease_g.latest_snapshot)


def test_r8_05_fully_masked_article_metadata_adoption_never_fabricates_absent_record_fields(monkeypatch):
    """R8-05: Fully masked Article adoption adding a new record field MUST NEVER fabricate `processing='absent'`
    rows for unread record fields whether adopted alone, with filename metadata, or with document metadata."""
    import inspect
    from contextlib import nullcontext
    from dataclasses import replace
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import record_identity
    from kei_exp.kie.passages import Passage
    from kei_exp.workflows import durable_extract as worker_mod
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    src = replace(
        evidence([Passage(id="p1_s0", page=1, index=0, text="Hill 42", label="Text",
                          bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block")]),
        source_name="Hill.pdf",
    )
    mask_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    base_node = {"id": "s", "name": "site", "type": "string"}
    num_node = {"id": "n", "name": "number", "type": "integer"}
    fn_node = {"id": "fn", "name": "filename", "type": "string", "valueSource": "source-filename"}
    title_node = {"id": "dt", "name": "title", "type": "string", "valueSource": "document"}

    def make_masked_lease(nodes):
        schema_tree = {"recordDescription": "Article", "schemaNodes": nodes}
        lease = _make_article_pg_lease(schema_tree)
        sr = lease.state["source"]["sourceRevisionId"]
        rid = record_identity(sr, "document")
        hist = {
            "id": "hist-r805", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(mask_scope): {"scope": "document", "primary": mask_scope}}, "completedDocumentFields": {}},
            "values": [{
                "id": digest([rid, "s"]), "recordId": rid, "fieldId": "s", "path": ["records", 0, "site"],
                "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": base_node,
                "modelValue": "Hill", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": [],
            }],
        }
        lease.latest_snapshot = deepcopy(hist)
        lease.historical = {"manifest": {"coverage": {"snapshotId": "hist-r805", "reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
        return lease, schema_tree

    # 1) Added record field `number` alone -> worker returns historicalOnly.
    lease_only, tree_only = make_masked_lease([base_node, num_node])
    req_only = run.ExtractRequest(schema=tree_only, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    monkeypatch.setattr(worker_mod, "coordinator", lambda: None)
    monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease_only))
    monkeypatch.setattr(worker_mod, "effective", lambda _l: (req_only, Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}))))
    monkeypatch.setattr(worker_mod, "planned_source", lambda _l, planner: (None, planner.filter_evidence(src)))
    assert inspect.unwrap(worker_mod.plan_next)("e", "a") == {"historicalOnly": True}

    ctr_12k = WordCounter()
    ctr_12k.context_tokens = 12_288

    # 2) Added `number` + `filename` -> 0 model calls, `filename` saved, NO row for `number`!
    lease_fn, tree_fn = make_masked_lease([base_node, num_node, fn_node])
    req_fn = run.ExtractRequest(schema=tree_fn, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    filt_fn = CapturePlanner(lease_fn).filter_evidence(src)
    fn_calls = []
    finish(
        lease_fn,
        CountingChat(lambda s, u, sp: (fn_calls.append(u), {})[1]),
        lambda router, _c: run.dispatch(None, filt_fn, req_fn, router, counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    assert fn_calls == []
    by_fid_fn = {v["fieldId"]: v for v in lease_fn.latest_snapshot["values"]}
    assert by_fid_fn["s"]["modelValue"] == "Hill"
    assert by_fid_fn["fn"]["modelValue"] == "Hill.pdf"
    assert "n" not in by_fid_fn

    # 3) Added `number` + `title` -> 1 document call, `title` saved, NO fabricated `absent` row for `number`!
    lease_doc, tree_doc = make_masked_lease([base_node, num_node, title_node])
    req_doc = run.ExtractRequest(schema=tree_doc, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    filt_doc = CapturePlanner(lease_doc).filter_evidence(src)
    finish(
        lease_doc,
        CountingChat(lambda s, u, sp: {"title": "Report"}),
        lambda router, _c: run.dispatch(None, filt_doc, req_doc, router, counter={"fields": ctr_12k, "reasoning": ctr_12k}),
    )
    by_fid_doc = {v["fieldId"]: v for v in lease_doc.latest_snapshot["values"]}
    assert by_fid_doc["s"]["modelValue"] == "Hill"
    assert by_fid_doc["dt"]["modelValue"] == "Report"
    assert "n" not in by_fid_doc


def test_r8_10_mixed_provisional_document_publication_preserves_completed_sibling():
    """R8-10: A mixed provisional document publication containing one already-completed current-selection field
    and one outstanding field MUST exclude the completed field while still publishing the outstanding sibling."""
    from kei_exp.kie.extract.retained import publish_values

    schema = {
        "recordDescription": "Two doc fields",
        "schemaNodes": [
            {"id": "dt", "name": "title", "type": "string", "valueSource": "document"},
            {"id": "da", "name": "abstract", "type": "string", "valueSource": "document"},
        ],
    }
    lease = _make_article_pg_lease(schema)
    done_snap = publish_values(lease, {"title": "Report"}, "document-fields", complete=True, field_ids={"dt"})
    dt_vid = done_snap["values"][0]["id"]
    publish_values(lease, {"title": None, "abstract": "A"}, "document-fields", complete=False, field_ids={"dt", "da"})
    by_fid = {v["fieldId"]: v for v in lease.latest_snapshot["values"]}
    assert by_fid["dt"]["modelValue"] == "Report"
    assert by_fid["dt"]["grounding"] == "ungrounded"
    assert lease.latest_snapshot["coverage"]["completedDocumentFields"][dt_vid] is True
    assert by_fid["da"]["modelValue"] == "A"
    assert by_fid["da"]["grounding"] == "provisional"
    # Verify raw mixed publication omitted `dt` entirely!
    _, raw_vals, _ = lease.raw_publications[-1]
    assert [v["fieldId"] for v in raw_vals] == ["da"]


def test_r8_11_all_null_carried_composite_does_not_bypass_root_unanswered(monkeypatch):
    """R8-11: On metadata-only v2 Articles, a carried composite containing only null leaves MUST still raise
    `RootUnanswered` when all outstanding document calls fail, while legitimate 0 and False scalars count as populated."""
    import pytest
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.article import RootUnanswered
    from kei_exp.kie.extract.durable import digest
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import record_identity
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    ctr_8k = WordCounter()
    ctr_8k.context_tokens = 8_192
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="P1 " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="P2 " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])

    def run_carried(meta_node, carried_val):
        schema = {
            "recordDescription": "Metadata only",
            "schemaNodes": [
                meta_node,
                {"id": "da", "name": "abstract", "type": "string", "valueSource": "document"},
            ],
        }
        req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
            "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
        }})
        lease = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        rid = record_identity(lease.state["source"]["sourceRevisionId"], "document-fields")
        vid = digest([rid, meta_node["id"]])
        hist = {
            "id": "hist-r811", "selectionId": "old-sel",
            "coverage": {"completedScopes": {}, "completedDocumentFields": {vid: True}},
            "values": [{
                "id": vid, "recordId": rid, "fieldId": meta_node["id"], "path": ["records", 0, meta_node["name"]],
                "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": meta_node,
                "modelValue": carried_val, "evidence": [], "grounding": "ungrounded", "processing": "saved", "lineage": [],
            }],
        }
        lease.latest_snapshot = deepcopy(hist)
        lease.historical = {"manifest": {"coverage": {"snapshotId": "hist-r811", "reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
        return finish(
            lease,
            CountingChat(lambda *_: {"abstract": "Unused"}),
            lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
        )

    # All-null object composite -> MUST raise RootUnanswered!
    obj_str_node = {
        "id": "m", "name": "meta", "type": "object", "valueSource": "document",
        "children": [{"id": "mt", "name": "title", "type": "string"}],
    }
    with pytest.raises(RootUnanswered):
        run_carried(obj_str_node, {"title": None})

    # Legitimate 0 integer and False boolean inside composite -> populated, does NOT raise RootUnanswered!
    obj_int_node = {
        "id": "m", "name": "meta", "type": "object", "valueSource": "document",
        "children": [{"id": "mc", "name": "count", "type": "integer"}],
    }
    res_zero = run_carried(obj_int_node, {"count": 0})
    assert res_zero["records"][0]["meta"] == {"count": 0}

    obj_bool_node = {
        "id": "m", "name": "meta", "type": "object", "valueSource": "document",
        "children": [{"id": "mf", "name": "flag", "type": "boolean"}],
    }
    res_false = run_carried(obj_bool_node, {"flag": False})
    assert res_false["records"][0]["meta"] == {"flag": False}


def test_r8_13_article_double_rejects_invalid_values_proofs_and_tokens():
    """R8-13: Article in-memory double enforces SQL 22023/55000 validity checks including review-token staging."""
    import pytest
    schema = {"recordDescription": "Doc", "schemaNodes": [{"id": "dt", "name": "title", "type": "string", "valueSource": "document"}]}
    lease = _make_article_pg_lease(schema)
    with pytest.raises(ValueError, match="22023"):
        lease.call("publish_snapshot", "bad-val", lease.state["selection"]["id"], [{"id": "x"}], {})
    with pytest.raises(ValueError, match="22023"):
        lease.call("publish_snapshot", "bad-proof", lease.state["selection"]["id"], [], {"finalizedAttempt": {}})
    with pytest.raises(ValueError, match="22023"):
        lease.call("stage_review_tokens", "bad-tok", [
            {"path": ["records", 0, "title"], "valueId": "v1", "modelValue": "A", "score": -0.5, "sources": []},
        ])
    lease.register_checkpoint("00000000-0000-4000-8000-000000000011", "a" * 64)
    lease.call("publish_snapshot", "done-snap", lease.state["selection"]["id"], [], {})
    with pytest.raises(RuntimeError, match="55000"):
        lease.call("stage_review_tokens", "done-snap", [
            {"path": ["records", 0, "title"], "valueId": "v1", "modelValue": "A", "score": -0.5,
             "sources": [{"captureId": "00000000-0000-4000-8000-000000000011", "inputDigest": "a" * 64}]},
        ])


def test_r9_04_completed_composite_metadata_conflict_restores_conflicted_leaf_and_keeps_siblings(monkeypatch):
    """R9-04: A conflicted nested leaf inside a document object restores its historical value while preserving
    updated non-conflicted siblings, keeps the document field provisional/incomplete, and stays observable across
    live publication, final publication, idempotent retry, and subsequent adoption."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_final
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    schema = {
        "recordDescription": "Composite metadata only",
        "schemaNodes": [{
            "id": "dt", "name": "title", "type": "object", "valueSource": "document",
            "children": [
                {"id": "sub", "name": "caption", "type": "string"},
                {"id": "vol", "name": "subtitle", "type": "string"},
            ],
        }],
    }
    req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000

    # Gen 1 (8,192): window 1 returns caption="Annual Report", subtitle=None; window 2 refused -> provisional.
    lease1 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": {"caption": "Annual Report", "subtitle": None}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    assert snap1["values"][0]["modelValue"] == {"caption": "Annual Report", "subtitle": None}
    assert snap1["values"][0]["grounding"] == "provisional"

    # Gen 2 & Gen 3 (10,000): caption conflicts ("First" vs "Second") while sibling subtitle updates to "Vol 2".
    prev_snap = snap1
    for _gen in (2, 3):
        lease_g = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_g.state["source"]["sourceRevisionId"] = sr
        lease_g.latest_snapshot = deepcopy(prev_snap)
        lease_g.historical = {"manifest": {"coverage": {"snapshotId": prev_snap["id"], "reprocessValueIds": []}}, "snapshot": deepcopy(prev_snap)}
        calls_g = []
        res_g = finish(
            lease_g,
            CountingChat(lambda s, u, sp: (
                calls_g.append(u),
                {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}},
            )[1]),
            lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
        )
        assert len(calls_g) == 2
        assert any(issue["code"] == "conflicting_document_values" for issue in res_g["issues"])
        # Replay publish_final idempotently — MUST NOT raise 23505 or alter head!
        publish_final(lease_g, res_g)
        head_row = lease_g.latest_snapshot["values"][0]
        assert head_row["modelValue"] == {"caption": "Annual Report", "subtitle": "Vol 2"}
        assert head_row["grounding"] == "provisional"
        assert not lease_g.latest_snapshot["coverage"]["completedDocumentFields"].get(head_row["id"])
        prev_snap = deepcopy(lease_g.latest_snapshot)


def test_r10_02_failed_sibling_metadata_batch_preserves_restored_historical_leaf(monkeypatch):
    """R10-02: Adding an oversized sibling document batch that fails budget must NOT erase the live-restored
    historical conflicted leaf on final publication, idempotent retry, or subsequent adoption."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_final
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    base_schema = {
        "recordDescription": "Composite metadata only",
        "schemaNodes": [{
            "id": "dt", "name": "title", "type": "object", "valueSource": "document",
            "children": [
                {"id": "sub", "name": "caption", "type": "string"},
                {"id": "vol", "name": "subtitle", "type": "string"},
            ],
        }],
    }
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000
    opts = {"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans",
        "document_overflow": "batches", "batches_version": 2,
    }}

    req1 = run.ExtractRequest(schema=base_schema, options=opts)
    lease1 = _make_article_pg_lease(req1.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": {"caption": "Annual Report", "subtitle": None}}),
        lambda router, _c: run.dispatch(None, doc, req1, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    assert snap1["values"][0]["modelValue"] == {"caption": "Annual Report", "subtitle": None}

    # Gen 2 & Gen 3: add an oversized sibling document field whose batch fails budget while `title` conflicts.
    schema2 = deepcopy(base_schema)
    schema2["schemaNodes"].append({
        "id": "da", "name": "added", "valueSource": "document", "type": "string",
        "description": "extra " * 2000,
    })
    req2 = run.ExtractRequest(schema=schema2, options=opts)
    prev_snap = snap1
    for _gen in (2, 3):
        lease_g = _make_article_pg_lease(req2.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_g.state["source"]["sourceRevisionId"] = sr
        lease_g.latest_snapshot = deepcopy(prev_snap)
        lease_g.historical = {"manifest": {"coverage": {"snapshotId": prev_snap["id"], "reprocessValueIds": []}}, "snapshot": deepcopy(prev_snap)}
        res_g = finish(
            lease_g,
            CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}}),
            lambda router, _c: run.dispatch(None, doc, req2, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
        )
        assert any(issue["code"] == "conflicting_document_values" for issue in res_g["issues"])
        assert any(issue["code"] == "call_failed" for issue in res_g["issues"])
        # Both live publication AND final publication AND idempotent retry preserve caption="Annual Report"!
        publish_final(lease_g, res_g)
        title_row = next(v for v in lease_g.latest_snapshot["values"] if v["fieldId"] == "dt")
        assert title_row["modelValue"] == {"caption": "Annual Report", "subtitle": "Vol 2"}
        assert title_row["grounding"] == "provisional"
        assert not lease_g.latest_snapshot["coverage"]["completedDocumentFields"].get(title_row["id"])
        prev_snap = deepcopy(lease_g.latest_snapshot)


def test_r10_06_conflicted_document_field_stays_incomplete_when_unchanged_or_fresh(monkeypatch):
    """R10-06: Historical conflicted document fields MUST remain provisional and excluded from `completedDocumentFields`
    even when the final value equals a prior null-leaf historical object so Gen 3 stays eligible to reread them,
    while fresh non-historical document conflicts with all windows succeeding preserve baseline durable settlement
    (`test_article_document_fields_wait_for_every_context`)."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    schema = {
        "recordDescription": "Composite metadata only",
        "schemaNodes": [{
            "id": "dt", "name": "title", "type": "object", "valueSource": "document",
            "children": [
                {"id": "sub", "name": "caption", "type": "string"},
                {"id": "vol", "name": "subtitle", "type": "string"},
            ],
        }],
    }
    req = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2,
    }})
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000

    # Case A: Gen 1 had provisional {"caption": None, "subtitle": "Vol 2"}; Gen 2 conflicts on caption -> stays provisional & incomplete!
    lease1 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": {"caption": None, "subtitle": "Vol 2"}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    lease2 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"snapshotId": snap1["id"], "reprocessValueIds": []}}, "snapshot": deepcopy(snap1)}
    finish(
        lease2,
        CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
    )
    row2 = lease2.latest_snapshot["values"][0]
    assert row2["modelValue"] == {"caption": None, "subtitle": "Vol 2"}
    assert row2["grounding"] == "provisional"
    assert not lease2.latest_snapshot["coverage"]["completedDocumentFields"].get(row2["id"])

    # Gen 3 adopts Gen 2 and MUST still reread `title` (now agreeing on "Resolved").
    lease3 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease3.state["source"]["sourceRevisionId"] = sr
    lease3.latest_snapshot = deepcopy(lease2.latest_snapshot)
    lease3.historical = {"manifest": {"coverage": {"snapshotId": lease2.latest_snapshot["id"], "reprocessValueIds": []}},
                         "snapshot": deepcopy(lease2.latest_snapshot)}
    calls3 = []
    finish(
        lease3,
        CountingChat(lambda s, u, sp: (calls3.append(u), {"title": {"caption": "Resolved", "subtitle": "Vol 2"}})[1]),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
    )
    assert len(calls3) == 2
    row3 = lease3.latest_snapshot["values"][0]
    assert row3["modelValue"] == {"caption": "Resolved", "subtitle": "Vol 2"}
    assert row3["grounding"] == "ungrounded"
    assert lease3.latest_snapshot["coverage"]["completedDocumentFields"].get(row3["id"]) is True

    # Case B: Fresh run with NO historical value and a conflict keeps baseline durable contract
    # (`test_article_document_fields_wait_for_every_context`): settled with conflicting_document_values diagnostic!
    lease_fresh = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    res_f = finish(
        lease_fresh,
        CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
    )
    assert any(issue["code"] == "conflicting_document_values" for issue in res_f["issues"])
    row_f = lease_fresh.latest_snapshot["values"][0]
    assert row_f["modelValue"] == {"caption": None, "subtitle": "Vol 2"}
    assert lease_fresh.latest_snapshot["coverage"]["completedDocumentFields"].get(row_f["id"]) is True


def test_r11_03_interrupted_three_window_metadata_conflict_preserves_historical_caption_through_adoption(monkeypatch):
    """R11-03: Interrupting a three-window document batch after its first two windows conflict MUST preserve the
    historical caption on the paused snapshot AND through subsequent adoption and retry."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.durable import Boundary, CapturePlanner, NeedsCall
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_final
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    schema = {
        "recordDescription": "Composite metadata only",
        "schemaNodes": [{
            "id": "dt", "name": "title", "type": "object", "valueSource": "document",
            "children": [
                {"id": "sub", "name": "caption", "type": "string"},
                {"id": "vol", "name": "subtitle", "type": "string"},
            ],
        }],
    }
    opts = {"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans",
        "document_overflow": "batches", "batches_version": 2,
    }}
    req = run.ExtractRequest(schema=schema, options=opts)
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p3_s0", page=3, index=0, text="Third " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000

    # Gen 1: provisional {"caption": "Annual Report", "subtitle": None}.
    lease1 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": {"caption": "Annual Report", "subtitle": None}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    assert snap1["values"][0]["modelValue"] == {"caption": "Annual Report", "subtitle": None}

    # Gen 2: allow windows 1 & 2 to complete with conflicting captions + subtitle="Vol 2", then PAUSE before window 3!
    lease2 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"snapshotId": snap1["id"], "reprocessValueIds": []}},
                         "snapshot": deepcopy(snap1)}
    chat2 = CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}})
    completed_windows = 0
    for _ in range(10):
        planner = CapturePlanner(lease2)
        router = Router(chat2, chat2, planner)
        try:
            run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k})
            raise AssertionError("Gen 2 should pause at Boundary before completing window 3")
        except Boundary:
            break
        except NeedsCall:
            for unit in lease2.units.values():
                if unit["id"] not in planner.pending:
                    continue
                body = unit["input"]["request"]["body"]
                out = chat2.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                import json as _json
                from dataclasses import asdict
                from kei_exp.kie.extract.calls import Call
                lease2.call("commit_output", unit["id"], unit["input"]["digest"], {
                    "parsed": _json.loads(out.text),
                    "calls": [asdict(Call(body["stage"], body["record"], 10, 10, 0.0, "stop", True, None, 10, 10_000, body["max_tokens"]))],
                })
                completed_windows += 1
            if completed_windows >= 2:
                lease2.set_intent("PAUSE")
    paused_snap = deepcopy(lease2.latest_snapshot)
    paused_row = paused_snap["values"][0]
    assert paused_row["modelValue"] == {"caption": "Annual Report", "subtitle": "Vol 2"}
    assert paused_row["grounding"] == "provisional"
    assert not paused_snap["coverage"]["completedDocumentFields"].get(paused_row["id"])

    # Gen 3 adopts the paused snapshot and finishes normally (and retries) without losing "Annual Report"!
    lease3 = _make_article_pg_lease(req.schema_.model_dump(by_alias=True, exclude_none=True))
    lease3.state["source"]["sourceRevisionId"] = sr
    lease3.latest_snapshot = deepcopy(paused_snap)
    lease3.historical = {"manifest": {"coverage": {"snapshotId": paused_snap["id"], "reprocessValueIds": []}},
                         "snapshot": deepcopy(paused_snap)}
    res3 = finish(
        lease3,
        CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else ("Second" if "Second" in u else "Third"), "subtitle": "Vol 2"}}),
        lambda router, _c: run.dispatch(None, doc, req, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
    )
    publish_final(lease3, res3)
    row3 = lease3.latest_snapshot["values"][0]
    assert row3["modelValue"] == {"caption": "Annual Report", "subtitle": "Vol 2"}
    assert row3["grounding"] == "provisional"
    assert not lease3.latest_snapshot["coverage"]["completedDocumentFields"].get(row3["id"])


def test_r11_07_stale_live_completed_marker_cleared_and_sibling_field_preserved_in_conflicted_batch(monkeypatch):
    """R11-07 + Section 6 mutation killers:
    1) A stale `completedDocumentFields[vid] = True` injected on `latest_snapshot` (e.g. by a pre-upgrade worker's
       live write) is deterministically overwritten with `False` on `publish_final()` even when `cut` had no marker
       and even when the historical conflicted value is unchanged (kills disabling `conflicted_ids`).
    2) When a batch contains BOTH a conflicted field (`title`) and an unconflicted sibling (`author`) alongside a
       failed second batch (`added`), `author` stays completed (`True`) while `title` stays incomplete (`False`)
       (kills excluding disputed batches from `completed_fields` in `assembly.py`)."""
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.llm import NuExtractChat
    from kei_exp.kie.extract.retained import publish_final
    from kei_exp.kie.passages import Passage
    from tests.test_durable_extraction import finish

    monkeypatch.setattr(models, "instruction_chat", lambda c: isinstance(c, CountingChat) and not isinstance(c, NuExtractChat))
    base_schema = {
        "recordDescription": "Mixed batch with conflicted + unconflicted siblings",
        "schemaNodes": [
            {"id": "dt", "name": "title", "type": "object", "valueSource": "document", "children": [
                {"id": "sub", "name": "caption", "type": "string"},
                {"id": "vol", "name": "subtitle", "type": "string"},
            ]},
            {"id": "au", "name": "author", "type": "string", "valueSource": "document"},
        ],
    }
    opts = {"strategy": "article", "article": {
        "context": "full", "grounding": "semantic", "reading": "source_spans",
        "document_overflow": "batches", "batches_version": 2,
    }}
    doc = evidence([
        Passage(id="p1_s0", page=1, index=0, text="First " + "word " * 3500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Second " + "word " * 6500, label="Text",
                bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block"),
    ])
    ctr_8k, ctr_10k = WordCounter(), WordCounter()
    ctr_8k.context_tokens = 8_192
    ctr_10k.context_tokens = 10_000

    req1 = run.ExtractRequest(schema=base_schema, options=opts)
    lease1 = _make_article_pg_lease(req1.schema_.model_dump(by_alias=True, exclude_none=True))
    sr = lease1.state["source"]["sourceRevisionId"]
    finish(
        lease1,
        CountingChat(lambda s, u, sp: {"title": {"caption": None, "subtitle": "Vol 2"}, "author": "Ada"}),
        lambda router, _c: run.dispatch(None, doc, req1, router, counter={"fields": ctr_8k, "reasoning": ctr_8k}),
    )
    snap1 = deepcopy(lease1.latest_snapshot)
    title_vid = next(v["id"] for v in snap1["values"] if v["fieldId"] == "dt")
    assert not snap1["coverage"]["completedDocumentFields"].get(title_vid)

    # Gen 2 adds oversized sibling batch `added`; batch 1 has conflicted `title` AND unconflicted `author`!
    schema2 = deepcopy(base_schema)
    schema2["schemaNodes"].append({
        "id": "da", "name": "added", "valueSource": "document", "type": "string",
        "description": "extra " * 2000,
    })
    req2 = run.ExtractRequest(schema=schema2, options=opts)
    lease2 = _make_article_pg_lease(req2.schema_.model_dump(by_alias=True, exclude_none=True))
    lease2.state["source"]["sourceRevisionId"] = sr
    # Simulate a stale live `completedDocumentFields[title_vid] = True` written after `snap1` by a pre-upgrade worker!
    stale_live = deepcopy(snap1)
    stale_live["coverage"]["completedDocumentFields"][title_vid] = True
    lease2.latest_snapshot = stale_live
    lease2.historical = {"manifest": {"coverage": {"snapshotId": snap1["id"], "reprocessValueIds": []}},
                         "snapshot": deepcopy(snap1)}
    res2 = finish(
        lease2,
        CountingChat(lambda s, u, sp: {"title": {"caption": "First" if "First" in u else "Second", "subtitle": "Vol 2"}, "author": "Ada"}),
        lambda router, _c: run.dispatch(None, doc, req2, router, counter={"fields": ctr_10k, "reasoning": ctr_10k}),
    )
    publish_final(lease2, res2)
    by_fid = {v["fieldId"]: v for v in lease2.latest_snapshot["values"]}
    done_map = lease2.latest_snapshot["coverage"]["completedDocumentFields"]
    # Stale True marker for unchanged conflicted `title` is deterministically cleared to False!
    assert by_fid["dt"]["grounding"] == "provisional"
    assert done_map.get(by_fid["dt"]["id"]) is False
    # Unconflicted sibling `author` in the same succeeded batch IS marked completed (`True`)!
    assert by_fid["au"]["modelValue"] == "Ada"
    assert done_map.get(by_fid["au"]["id"]) is True


def test_r12_05_pre_upgrade_article_result_without_completed_list_preserves_completed_live_sibling():
    """R12-05: A persisted pre-upgrade Article planner result missing `completedDocumentFieldIds` with a failed
    sibling batch preserves any non-conflicted live-completed document field (and remains retry-idempotent) so
    subsequent adoption carries it without requesting a reread."""
    from kei_exp.kie.extract.retained import document_inputs, publish_final, publish_values

    schema = {
        "recordDescription": "Metadata",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
            {"id": "a", "name": "abstract", "type": "string", "valueSource": "document"},
        ],
    }
    lease = _make_article_pg_lease(schema)
    # Pre-upgrade live publication completed `title` while sibling batch `abstract` failed.
    publish_values(lease, {"title": "Annual Report"}, "document-fields", complete=True, field_ids={"t"})
    pre_upgrade_result = {
        "strategy": "article",
        "records": [{"title": "Annual Report", "abstract": None}],
        "calls": [{"stage": "document", "ok": True}, {"stage": "document", "ok": False}],
        "issues": [{"code": "call_failed", "detail": "sibling batch failed"}],
    }
    publish_final(lease, pre_upgrade_result)
    first_id = lease.latest_snapshot["id"]
    publish_final(lease, pre_upgrade_result)
    assert lease.latest_snapshot["id"] == first_id

    by_fid = {v["fieldId"]: v for v in lease.latest_snapshot["values"]}
    done = lease.latest_snapshot["coverage"]["completedDocumentFields"]
    assert by_fid["t"]["grounding"] == "ungrounded" and done.get(by_fid["t"]["id"]) is True
    assert by_fid["a"]["grounding"] == "provisional" and not done.get(by_fid["a"]["id"])

    # Subsequent adoption carries `title` and leaves only `abstract` outstanding!
    from types import SimpleNamespace
    from kei_exp.kie.extract.schema import Schema
    router = SimpleNamespace(runtime=SimpleNamespace(
        lease=lease,
        historical={"snapshot": lease.latest_snapshot, "manifest": {"coverage": {"reprocessValueIds": []}}},
    ))
    rem, carried = document_inputs(router, Schema.model_validate(schema))
    assert carried == {"title": "Annual Report"}
    assert [n.name for n in rem.document_nodes] == ["abstract"]
