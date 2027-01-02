"""One Article root from field groups over the same source, with real budget and verifier paths."""

from uuid import uuid4

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.article import RootUnanswered
from kei_exp.kie.extract.durable import Boundary
from kei_exp.kie.extract.llm import OpenAIChat, Reply
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.retained import processing_complete
from tests.helpers.extraction import CountingChat, WordCounter, keeps_every_reading, resolving
from tests.test_durable_extraction import MemoryLease, drive, final_snapshot, finish
from tests.test_extract_stages import evidence, passages


class Instruction(CountingChat, OpenAIChat):
    pass


def tree(count=8, length=1250):
    return {
        "recordScope": "document",
        "recordDescription": "One inventory",
        "schemaNodes": [
            {"id": f"id{i}", "name": f"code{i}", "type": "string", "description": "catalogue " * length}
            for i in range(count)
        ],
    }


def read(schema, answer, *, source=None, settings=None, client=Instruction, verify=None, context_tokens=8192):
    options = run.historical_options("article")
    if settings is not None:
        options["article"] = settings
    request = run.ExtractRequest(schema=schema, options=options)
    counter = WordCounter()
    counter.context_tokens = context_tokens
    fields = client(answer)
    reason = client(verify or support)
    result = run.dispatch(
        None,
        source or evidence(passages(["Atlante 1891 Silver 1,25"])),
        request,
        Router(fields, reason),
        counter=dict.fromkeys(("fields", "reasoning"), counter),
    )
    for call in result["calls"]:
        if call["ok"]:
            assert call["input_tokens"] + call["max_output_tokens"] <= counter.context_tokens
    return result, fields.calls, reason.calls


def support(system, user, output):
    if resolving(user):
        return keeps_every_reading(output)
    return {key: (["E1"] if key.startswith("G") else "E1") for key in output["properties"]}


def ordinary(system, user, output):
    assert "Atlante" in user
    return {key: "Atlante" for key in output["properties"]}


@pytest.mark.parametrize("client", [Instruction, CountingChat])
def test_wide_schema_keeps_a_single_verified_record(client):
    result, calls, checks = read(tree(), ordinary, client=client)
    names = [f"code{i}" for i in range(8)]
    assert len(calls) > 1 and len(calls) <= len(names)
    assert [name for call in calls for name in call["schema"]["properties"]] == names
    assert result["records"] == [dict.fromkeys(names, "Atlante")]
    assert checks and result["unverified"] == [] and processing_complete(result)
    assert len(result["contexts"]) == 1
    assert all(c["record"] == 0 for c in result["calls"] if c["stage"] == "record")
    assert {tuple(link["path"]) for link in result["evidence"]} == {("records", 0, name) for name in names}
    assert all(link["segment"] == "p1_s0" and link["location"]["raw"] == "Atlante" for link in result["evidence"])


def test_grouping_does_not_promote_unsupported_values():
    result, _, _ = read(tree(), ordinary, verify=lambda s, u, o: dict.fromkeys(o["properties"], "NONE"))
    assert not result["evidence"] and not result["unverified"]
    assert len(result["ungrounded"]) == 8
    assert result["completion"]["grounding"] == "partial"


def test_metadata_file_and_record_never_cross():
    schema = tree()
    schema["schemaNodes"].extend(
        [
            {
                "id": f"m{i}",
                "name": f"meta{i}",
                "type": "string",
                "description": "metadata " * 1350,
                "valueSource": "document",
            }
            for i in range(6)
        ]
    )
    schema["schemaNodes"].append({"id": "f", "name": "file", "type": "string", "valueSource": "source-filename"})
    result, calls, _ = read(schema, ordinary)
    assert result["records"][0]["file"] == "bauer.pdf"
    assert result["unverified"] == [f"meta{i}" for i in range(6)]
    assert all(len({key[:3] for key in c["schema"]["properties"]}) == 1 for c in calls)
    stages = [c["stage"] for c in result["calls"]]
    assert stages.count("document") > 1 and stages.count("record") > 1
    assert {link["path"][2] for link in result["evidence"]} == {f"code{i}" for i in range(8)}


def test_an_array_is_never_split_from_its_children():
    schema = tree()
    schema["schemaNodes"][3].update(
        type="array",
        children=[{"id": "child", "name": "what", "type": "string"}, {"id": "when", "name": "year", "type": "integer"}],
    )
    array = [{"what": "Silver", "year": 1891}, {"what": "Atlante", "year": 1891}]

    def answer(system, user, output):
        return {k: array if k == "code3" else None for k in output["properties"]}

    result, _, _ = read(schema, answer)
    assert result["records"][0]["code3"] == array
    assert {tuple(link["path"][2:]) for link in result["evidence"]} == {
        ("code3", i, k) for i in range(2) for k in ("what", "year")
    }


@pytest.mark.parametrize("bad", ["first", "last"])
def test_failed_sibling_is_partial_and_keeps_verified_group(bad):
    def answer(system, user, output):
        if ("code0" if bad == "first" else "code7") in output["properties"]:
            return []
        return ordinary(system, user, output)

    result, _, _ = read(tree(), answer, client=CountingChat)
    assert not processing_complete(result)
    assert result["completion"]["source_coverage"] == "partial"
    assert any(i["code"] == "call_failed" for i in result["issues"])
    good = "code7" if bad == "first" else "code0"
    assert result["records"][0][good] == "Atlante"
    assert any(v["path"] == ["records", 0, good] for v in result["evidence"])


def test_no_successful_call_still_fails():
    with pytest.raises(RootUnanswered):
        read(tree(), lambda *_: [], client=CountingChat)


def nested_schema(count=8, length=1250, *, metadata=False):
    schema = tree(count, length)
    schema["schemaNodes"] = [{
        "id": "outer", "name": "form", "type": "object",
        **({"valueSource": "document"} if metadata else {}),
        "children": [{"id": "inner", "name": "part", "type": "object", "children": schema["schemaNodes"]}],
    }]
    return schema


def nested_answer(_, user, output):
    fields = output["properties"]["form"]["properties"]["part"]["properties"]
    return {"form": {"part": dict.fromkeys(fields, "@1|Atlante" if "@1 [page" in user else "Atlante")}}


def test_large_object_batches_preserve_each_nested_path_and_inline_evidence():
    schema = nested_schema(1368, 8)
    for leaf in schema["schemaNodes"][0]["children"][0]["children"]:
        leaf["type"] = "verbatim-string"
    result, calls, checks = read(schema, nested_answer)
    assert len(calls) > 1 and not checks
    expected = [f"code{i}" for i in range(1368)]
    assert result["records"] == [{"form": {"part": dict.fromkeys(expected, "Atlante")}}]
    assert [link["path"] for link in result["evidence"]] == [["records", 0, "form", "part", name] for name in expected]
    assert result["grounding"]["supported"] == 1368
    with pytest.raises(RootUnanswered):
        read(schema, nested_answer, settings={"reading": "source_spans", "document_overflow": "batches", "batches_version": 2})


@pytest.mark.parametrize("metadata", [True, False])
@pytest.mark.parametrize("failed", [True, False])
def test_nested_projections_keep_populated_siblings_on_null_or_failure(metadata, failed):
    def answer(system, user, output):
        response = nested_answer(system, user, output)
        if "code0" in response["form"]["part"]:
            return [] if failed else {"form": None}
        return response

    result, calls, checks = read(nested_schema(metadata=metadata), answer)
    assert len(calls) > 1
    assert bool(checks) == (not metadata)
    part = result["records"][0]["form"]["part"]
    assert len(part) == 8 and part["code0"] is None and part["code7"] == "Atlante"
    assert result["completion"]["processing"] is not failed


@pytest.mark.parametrize("count", [4, 8])
def test_wide_schema_leaves_room_for_source_in_every_batch(count):
    # A nearly full schema used to leave room for only a few words per window.
    schema = tree(count, 960)
    source = evidence(passages(["Atlante " + "word " * 89 for _ in range(40)]))
    result, calls, _ = read(schema, ordinary, source=source)
    assert processing_complete(result)
    assert len(result["contexts"]) <= 3
    assert len(calls) <= 3 * count
    for name in result["records"][0]:
        assert sum(c["user"].count("Atlante") for c in calls if name in c["schema"]["properties"]) == 40


def test_large_context_uses_room_above_half_without_losing_source_or_grounding():
    source = evidence(passages([f"Atlante {i} " + "word " * 898 for i in range(40)]))
    result, calls, checks = read(tree(8, 3500), ordinary, source=source, context_tokens=32768)
    assert processing_complete(result)
    assert len(result["contexts"]) == 3 and len(calls) == 6
    # All eight descriptions plus a window exceed the verification budget. Check each claim once.
    assert len(result["evidence"]) == 8 and len(checks) == 2
    assert sum(len(c["schema"]["properties"]) for c in checks) == 8
    for name in result["records"][0]:
        assert sum(c["user"].count("Atlante") for c in calls if name in c["schema"]["properties"]) == 40
    record_calls = [c for c in result["calls"] if c["stage"] == "record"]
    assert all(16384 < c["input_tokens"] <= 32768 - 4096 for c in record_calls)


def test_saved_settings_without_field_overflow_remain_pinned():
    with pytest.raises(RootUnanswered):
        read(tree(), ordinary, settings={"grounding": "off"})


def test_small_schema_keeps_the_same_prompt_and_cost():
    current, fields, checks = read(tree(2, 2), ordinary)
    prior, original, original_checks = read(
        tree(2, 2), ordinary, settings={"reading": "source_spans", "grounding_overflow": "windows", "batches_version": 2}
    )
    assert len(fields) == 1 and fields == original and checks == original_checks
    for name in ["records", "calls", "evidence", "issues", "contexts", "tokens", "grounding", "completion"]:
        assert current[name] == prior[name]


def test_literal_field_groups_keep_the_original_prompts_and_review_tracer():
    from unittest.mock import patch

    from kei_exp.kie.extract import article

    schema = tree()
    with patch.object(article, "_typed_reading", wraps=article._typed_reading) as traced:
        current, calls, checks = read(schema, ordinary)
    assert traced.call_count == len(calls) > 1
    prior, original, original_checks = read(schema, ordinary, settings={
        "reading": "source_spans", "document_overflow": "batches", "batches_version": 2,
    })
    assert calls == original and checks == original_checks
    assert current["evidence"] == prior["evidence"]


def test_two_source_windows_do_not_create_more_records_or_duplicate_lists():
    schema = tree()
    schema["schemaNodes"][0].update(type="array", itemType="string")
    doc = evidence(passages(["Front Atlante " + "a " * 2220, "Back Silver " + "b " * 2220]))

    def answer(system, user, output):
        assert ("Front" in user) != ("Back" in user)
        return {
            k: (["Atlante" if "Front" in user else "Silver"] if k == "code0" else None) for k in output["properties"]
        }

    result, _, _ = read(schema, answer, source=doc, client=CountingChat)
    assert len(result["records"]) == 1 and result["records"][0]["code0"] == ["Atlante", "Silver"]
    assert len(result["contexts"]) == 2 and processing_complete(result)


@pytest.mark.parametrize("cut", ["code0", "code1"])
def test_split_only_the_truncated_field_group(cut):
    reads = []

    def answer(system, user, spec):
        (key,) = spec["properties"]
        full = "Atlante" in user and "Silver" in user
        reads.append((key, full))
        if key == cut and full:
            return Reply('{"broken":', 10, 3, "length", 0)
        return {key: "Atlante" if "Atlante" in user else None}

    result, _, _ = read(tree(2, 2500), answer, source=evidence(passages(["Atlante", "Silver"])), client=CountingChat)
    assert sorted(reads) == sorted([("code0", True), ("code1", True), (cut, False), (cut, False)])
    assert result["records"] == [{"code0": "Atlante", "code1": "Atlante"}]
    assert processing_complete(result)
    assert len(result["evidence"]) == 2 and all(e["segment"] == "p1_s0" for e in result["evidence"])
    assert all(c["recovered"] for c in result["calls"] if c.get("finish") == "length")


def test_all_pointer_groups_keep_addresses():
    schema = tree(6, 1400)
    for n in schema["schemaNodes"]:
        n.update(type="verbatim-string")
    source = evidence(passages(["Atlante", "Silver"]))

    def answer(system, user, spec):
        return {name: "@1" if name[-1] in "024" else "@2" for name in spec["properties"]}

    result, _, checks = read(schema, answer, source=source)
    assert not checks
    assert processing_complete(result)
    assert len(result["evidence"]) == 6 and result["grounding"]["supported"] == 6
    for link in result["evidence"]:
        raw, segment = ("Atlante", "p1_s0") if link["path"][-1][-1] in "024" else ("Silver", "p1_s1")
        assert link["location"]["raw"] == raw and link["segment"] == segment


def test_reconciliation_sees_only_sources_that_actually_read_the_field():
    schema = tree(6, 1230)
    doc = evidence(passages(["Front Atlante " + "a " * 2220, "Back Silver " + "b " * 2220]))

    def answer(system, user, spec):
        return {k: ("Atlante" if "Front" in user else "Silver") if k == "code0" else None for k in spec["properties"]}

    def refuse(system, user, spec):
        if resolving(user):
            return {k: "UNSURE" for k in spec["properties"]}
        return support(system, user, spec)

    result, _, _ = read(schema, answer, source=doc, client=CountingChat, verify=refuse)
    assert len(result["records"]) == 1
    assert result["records"][0]["code0"] is None
    (dispute,) = result["disagreements"]
    assert dispute["path"] == ["id0"]
    assert [(a["value"], a["segments"]) for a in dispute["alternatives"]] == [
        ("Atlante", ["p1_s0"]),
        ("Silver", ["p1_s1"]),
    ]
    assert not result["evidence"] and not result["unverified"]


def test_derived_and_verbatim_share_only_their_own_window_state():
    schema = tree()
    for i in [0, 6]:
        schema["schemaNodes"][i].update(evidencePolicy="derived")
    for i in [1, 5]:
        schema["schemaNodes"][i].update(type="verbatim-string")

    def reply(system, user, output):
        return {
            key: {"state": "none", "sources": []}
            if key in {"code0", "code6"}
            else "@1|Atlante"
            if key in {"code1", "code5"}
            else None
            for key in output["properties"]
        }

    result, _, _ = read(schema, reply)
    assert [r["windows"][0]["state"] for r in result["premise_collection"]["fields"]] == ["none", "none"]
    assert {e["path"][-1] for e in result["evidence"]} == {"code1", "code5"}
    assert not any(i["code"] == "invalid_premise_selection" for i in result["issues"])


@pytest.mark.parametrize("oversized", [True, False])
def test_pause_after_a_group_reuses_its_answer_on_retry(oversized):
    schema = tree(2, 2500)
    if oversized:
        schema["schemaNodes"][1]["description"] = "oversized " * 9300
    request = run.ExtractRequest(schema=schema, options=run.historical_options("article"))
    lease = MemoryLease(schema)
    chat = CountingChat(lambda s, u, o: support(s, u, o) if "### Claims" in u else ordinary(s, u, o))

    def extract(router, counter):
        counter.context_tokens = 8192
        return run.dispatch(
            None,
            evidence(passages(["Atlante"])),
            request,
            router,
            counter=dict.fromkeys(("fields", "reasoning"), counter),
        )

    drive(lease, chat, extract, chunks=1, until=bool)
    if not oversized:
        lease.intent = "PAUSE"
        with pytest.raises(Boundary):
            finish(lease, chat, extract)
        (partial,) = lease.publications.values()
        assert partial["coverage"]["completedScopes"] == {}
        assert [(v["fieldId"], v["modelValue"], v["processing"]) for v in partial["values"]] == [
            ("id0", "Atlante", "saved"),
            ("id1", None, "unprocessed"),
        ]
        lease.intent = "RUN"
        lease.attempt = str(uuid4())
    result = finish(lease, chat, extract)
    assert result["records"] == [{"code0": "Atlante", "code1": None if oversized else "Atlante"}]
    assert processing_complete(result) is not oversized
    assert len(chat.calls) == (2 if oversized else 3)
    snapshot = final_snapshot(lease)
    assert len({v["recordId"] for v in snapshot["values"]}) == 1
    assert sum(v["grounding"] == "grounded" for v in snapshot["values"]) == (1 if oversized else 2)


@pytest.mark.parametrize("metadata", [True, False])
def test_nested_projections_resume_without_finishing_or_repeating_the_first_fragment(metadata):
    schema = nested_schema(2, 3400, metadata=metadata)
    request = run.ExtractRequest(schema=schema, options=run.historical_options("article"))
    lease = MemoryLease(schema)
    chat = CountingChat(lambda s, u, o: support(s, u, o) if "### Claims" in u else nested_answer(s, u, o))

    def extract(router, counter):
        counter.context_tokens = 8192
        return run.dispatch(None, evidence(passages(["Atlante"])), request, router,
                            counter=dict.fromkeys(("fields", "reasoning"), counter))

    drive(lease, chat, extract, chunks=1, until=bool)
    lease.intent = "PAUSE"
    with pytest.raises(Boundary):
        finish(lease, chat, extract)
    partial = list(lease.publications.values())[-1]
    assert not partial["coverage"]["completedDocumentFields"]
    assert not partial["coverage"]["completedScopes"]
    assert partial["values"][0]["modelValue"] == {"part": {"code0": "Atlante", "code1": None}}
    lease.intent = "RUN"
    lease.attempt = str(uuid4())
    result = finish(lease, chat, extract)
    assert result["records"] == [{"form": {"part": {"code0": "Atlante", "code1": "Atlante"}}}]
    assert processing_complete(result)
    assert sum("### Claims" not in call["user"] for call in chat.calls) == 2


def test_legacy_selection_without_document_overflow_keeps_original_bounded_reserve():
    # A single indivisible passage exceeding half of the bounded context (counted ~4520 > remaining ~4280 >= 4096)
    # preserves the original minimum_reply_tokens=max(REPLY_TOKENS, counted) under legacy selections (no
    # document_overflow), while document_overflow="batches" clamps minimum_reply_tokens to remaining.
    schema = tree(1, 2)
    doc = evidence(passages(["Atlante " + "word " * 4400]))

    class SpyRuntime:
        def __init__(self):
            self.seen = []

        def plan_records(self, *args, **kwargs):
            pass

        def saved_record(self, *args, **kwargs):
            pass

        def complete(self, chat, **kwargs):
            self.seen.append(kwargs)
            raise Boundary()

    def capture(settings):
        from kei_exp.kie.extract.article import document_root
        request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": settings})
        counter = WordCounter()
        counter.context_tokens = 8800
        spy = SpyRuntime()
        router = Router(CountingChat(ordinary), CountingChat(support), runtime=spy)
        with pytest.raises(Boundary):
            document_root(doc.passages, request.schema_, router, counters=dict.fromkeys(("fields", "reasoning"), counter),
                          method=request.options.article)
        return spy.seen[0]

    legacy = capture({"context": "bounded", "context_tokens": 8800, "grounding": "off"})
    batched = capture({"context": "bounded", "context_tokens": 8800, "grounding": "off", "document_overflow": "batches"})
    assert legacy["minimum_reply_tokens"] > legacy["max_tokens"]
    assert batched["minimum_reply_tokens"] == batched["max_tokens"]
    assert batched["max_tokens"] >= 4096


def test_section_localization_reduces_calls_and_reports_honest_partial_coverage_while_falling_back_on_null():
    from dataclasses import replace

    schema = {
        "recordScope": "document",
        "recordDescription": "Corporate filing",
        "schemaNodes": [
            {"id": "t0", "name": "revenue_summary", "type": "string",
             "description": "revenue " * 900 + "annual sales"},
            {"id": "t1", "name": "revenue_tax", "type": "string",
             "description": "taxation " * 900 + "corporate tax"},
            {"id": "g0", "name": "governance_board", "type": "string",
             "description": "directors " * 900 + "board chairperson"},
            {"id": "g1", "name": "governance_audit", "type": "string",
             "description": "auditor " * 900 + "external audit"},
        ],
    }
    p_rev = replace(passages(["Financial Revenue & Tax\nAnnual sales 120M; corporate tax 18M. " + "pad " * 1500])[0],
                    label="SectionHeader", page=1, index=0, id="p1_s0")
    p_gov = replace(passages(["Governance & Board\nBoard chairperson Alice; external audit clean. " + "pad " * 1500])[0],
                    label="SectionHeader", page=2, index=0, id="p2_s0")
    p_misc = replace(passages(["Appendix Notes\nUnrelated glossary terms. " + "pad " * 1500])[0],
                     label="SectionHeader", page=3, index=0, id="p3_s0")
    doc = evidence([p_rev, p_gov, p_misc])

    def localized_answer(system, user, output):
        out = {}
        for k in output["properties"]:
            if k == "revenue_summary" and "Annual sales 120M" in user:
                out[k] = "120M"
            elif k == "revenue_tax" and "corporate tax 18M" in user:
                out[k] = "18M"
            elif k == "governance_board" and "Board chairperson Alice" in user:
                out[k] = "Alice"
            elif k == "governance_audit" and "external audit clean" in user:
                out[k] = "clean"
            else:
                out[k] = None
        return out

    # Without localization: 2 batches * 3 contexts = 6 record calls.
    res_full, calls_full, _ = read(
        schema, localized_answer, source=doc, client=Instruction,
        settings={"grounding": "off", "document_overflow": "batches", "batches_version": 2},
    )
    assert len(calls_full) == 6
    assert res_full["completion"]["source_coverage"] == "attempted"

    # Without allow_partial_localization: field_localization="sections" orders localized contexts first
    # while reading all contexts to preserve complete product source coverage.
    res_loc_full, calls_loc_full, _ = read(
        schema, localized_answer, source=doc, client=Instruction,
        settings={"grounding": "off", "document_overflow": "batches", "batches_version": 2,
                  "field_localization": "sections"},
    )
    assert len(calls_loc_full) == 6
    assert res_loc_full["records"] == res_full["records"]
    assert res_loc_full["completion"]["source_coverage"] == "attempted"
    assert res_loc_full["completion"]["processing"] is True
    assert processing_complete(res_loc_full)

    # With allow_partial_localization=True: each batch reads only its matching context (2 record calls),
    # and honestly marks source_coverage="partial", processing=False, processing_complete=False, and localized_source_coverage.
    res_loc, calls_loc, _ = read(
        schema, localized_answer, source=doc, client=Instruction,
        settings={"grounding": "off", "document_overflow": "batches", "batches_version": 2,
                  "field_localization": "sections", "allow_partial_localization": True},
    )
    assert len(calls_loc) == 2
    assert res_loc["records"] == res_full["records"]
    assert res_loc["completion"]["source_coverage"] == "partial"
    assert res_loc["completion"]["processing"] is False
    assert not processing_complete(res_loc)
    assert any(i["code"] == "localized_source_coverage" for i in res_loc["issues"])

    # Fallback check 1: when localized context returns all-null for a batch, fall back to remaining contexts!
    def hidden_in_appendix(system, user, output):
        out = {}
        for k in output["properties"]:
            if k == "governance_board" and "Board chairperson Alice" in user:
                out[k] = "Alice"
            elif k == "governance_audit" and "external audit clean" in user:
                out[k] = "clean"
            elif k == "revenue_summary" and "Unrelated glossary" in user:
                out[k] = "FoundInAppendix"
            else:
                out[k] = None
        return out

    res_fb, calls_fb, _ = read(
        schema, hidden_in_appendix, source=doc, client=Instruction,
        settings={"grounding": "off", "document_overflow": "batches", "batches_version": 2,
                  "field_localization": "sections", "allow_partial_localization": True},
    )
    assert res_fb["records"][0]["revenue_summary"] == "FoundInAppendix"
    assert res_fb["records"][0]["governance_board"] == "Alice"
    assert len(calls_fb) == 4  # 3 calls for revenue batch (1 localized + 2 fallback), 1 for governance batch

    # Fallback check 2 (#13): if even ONE scalar field in the batch remains None after localized Phase 1,
    # fall back to remaining contexts so partially-populated batches never drop late values.
    def split_revenue_fields(system, user, output):
        out = {}
        for k in output["properties"]:
            if k == "revenue_summary" and "Annual sales 120M" in user:
                out[k] = "120M"
            elif k == "revenue_tax" and "Unrelated glossary" in user:
                out[k] = "LateTax18M"
            elif k == "governance_board" and "Board chairperson Alice" in user:
                out[k] = "Alice"
            elif k == "governance_audit" and "external audit clean" in user:
                out[k] = "clean"
            else:
                out[k] = None
        return out

    res_partial_fb, calls_partial_fb, _ = read(
        schema, split_revenue_fields, source=doc, client=Instruction,
        settings={"grounding": "off", "document_overflow": "batches", "batches_version": 2,
                  "field_localization": "sections", "allow_partial_localization": True},
    )
    assert res_partial_fb["records"][0]["revenue_summary"] == "120M"
    assert res_partial_fb["records"][0]["revenue_tax"] == "LateTax18M"
    assert len(calls_partial_fb) == 4


def test_p3_document_root_runs_contexts_and_halves_concurrently_with_localization_barrier_and_linear_on_context(monkeypatch):
    import threading
    import time
    from kei_exp.kie.extract import article
    from kei_exp.kie.extract.llm import OpenAIChat, Reply
    from kei_exp.kie.extract.run import ExtractRequest, dispatch

    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    # 1) Multi-context concurrency + chunks=1 vs chunks=4 parity + O(N) assemble_document
    schema = {
        "recordDescription": "Expedition",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "site", "name": "site", "type": "string"},
            {"id": "year", "name": "year", "type": "integer"},
            {"id": "note", "name": "note", "type": "string"},
        ],
    }
    doc = evidence([
        *passages(["Site: Hill " + ("word " * 3500)], page=1),
        *passages(["Year: 1827 " + ("word " * 3500)], page=2),
        *passages(["Note: Copper " + ("word " * 3500)], page=3),
    ])
    req = ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"context": "bounded", "context_tokens": 8192, "grounding": "off"}},
    })
    lock = threading.Lock()
    active = 0
    peak = 0

    def make_reply(*, delayed: bool):
        def _reply(system, user, spec):
            nonlocal active, peak
            if "Resolve the relationships" in system:
                return {}
            if delayed:
                with lock:
                    active += 1
                    peak = max(peak, active)
                try:
                    time.sleep(0.05 if "Hill" in user else 0.01)
                finally:
                    with lock:
                        active -= 1
            if "Hill" in user:
                return {"site": "Hill", "year": None, "note": None}
            if "1827" in user:
                return {"site": None, "year": 1827, "note": None}
            return {"site": None, "year": None, "note": "Copper"}
        return _reply

    c1 = WordCounter()
    c1.context_tokens = 8192
    res1 = dispatch(None, doc, req, _InstrChat(make_reply(delayed=False)), counter={"fields": c1, "reasoning": c1}, chunks=1)

    c4 = WordCounter()
    c4.context_tokens = 8192
    assemble_calls = 0
    orig_assemble = article.assemble_document

    def counted_assemble(*a, **kw):
        nonlocal assemble_calls
        assemble_calls += 1
        return orig_assemble(*a, **kw)

    monkeypatch.setattr(article, "assemble_document", counted_assemble)
    res4 = dispatch(None, doc, req, _InstrChat(make_reply(delayed=True)), counter={"fields": c4, "reasoning": c4}, chunks=4)
    monkeypatch.setattr(article, "assemble_document", orig_assemble)

    assert peak >= 2
    assert res1["records"] == res4["records"] == [{"site": "Hill", "year": 1827, "note": "Copper"}]
    assert res1["fingerprint"] == res4["fingerprint"]
    assert res1["calls"] == res4["calls"]
    assert assemble_calls <= 6

    # 2) Concurrent halves() recovery when full context truncates
    halves_doc = evidence([*passages(["Site: Hill", "Year: 1827"], page=1)])
    halves_req = ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"grounding": "off"}},
    })
    half_active = 0
    half_peak = 0

    def halves_reply(system, user, spec):
        nonlocal half_active, half_peak
        if "Site: Hill" in user and "Year: 1827" in user:
            return Reply('{"site": "Hi', 20, 50, "length", 0.01)
        with lock:
            half_active += 1
            half_peak = max(half_peak, half_active)
        try:
            time.sleep(0.04)
        finally:
            with lock:
                half_active -= 1
        if "Site: Hill" in user:
            return {"site": "Hill", "year": None, "note": None}
        return {"site": None, "year": 1827, "note": None}

    res_halves = dispatch(
        None, halves_doc, halves_req, _InstrChat(halves_reply),
        counter={"fields": WordCounter(), "reasoning": WordCounter()}, chunks=2,
    )
    assert half_peak == 2
    assert res_halves["records"] == [{"site": "Hill", "year": 1827, "note": None}]

    # 3) Localization strong-hit barrier: extra indices must NOT run while strong indices are in-flight
    from dataclasses import replace as _replace
    p_rev = _replace(
        passages(["Financial Revenue\nAnnual sales 120M " + ("pad " * 1500)])[0],
        label="SectionHeader", page=1, index=0, id="p1_s0",
    )
    p_gov = _replace(
        passages(["Governance Board\nBoard chairperson Alice " + ("pad " * 1500)])[0],
        label="SectionHeader", page=2, index=0, id="p2_s0",
    )
    p_misc = _replace(
        passages(["Appendix Notes\nUnrelated glossary terms " + ("pad " * 1500)])[0],
        label="SectionHeader", page=3, index=0, id="p3_s0",
    )
    loc_doc = evidence([p_rev, p_gov, p_misc])
    loc_schema = {
        "recordDescription": "Financial summary",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "rev", "name": "revenue", "type": "string", "description": "revenue " * 1600 + "annual sales"},
            {"id": "gov", "name": "governance", "type": "string", "description": "governance " * 1600 + "board chairperson"},
        ],
    }
    loc_req = ExtractRequest.model_validate({
        "schema": loc_schema,
        "options": {"strategy": "article", "article": {
            "grounding": "off", "document_overflow": "batches", "batches_version": 2,
            "field_localization": "sections", "allow_partial_localization": True,
        }},
    })
    seen_appendix = False

    def loc_reply(system, user, spec):
        nonlocal seen_appendix
        if "Unrelated glossary" in user:
            seen_appendix = True
        out = {}
        for k in spec["properties"]:
            if k == "revenue" and "Annual sales 120M" in user:
                out[k] = "120M"
            elif k == "governance" and "Board chairperson Alice" in user:
                out[k] = "Alice"
            else:
                out[k] = None
        return out

    c_loc = WordCounter()
    c_loc.context_tokens = 8192
    res_loc = dispatch(None, loc_doc, loc_req, _InstrChat(loc_reply), counter={"fields": c_loc, "reasoning": c_loc}, chunks=4)
    assert res_loc["records"] == [{"revenue": "120M", "governance": "Alice"}]
    assert not seen_appendix
