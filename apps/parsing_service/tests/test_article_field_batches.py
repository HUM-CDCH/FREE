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


def read(schema, answer, *, source=None, settings=None, client=Instruction, verify=None):
    options = {"strategy": "article"}
    if settings is not None:
        options["article"] = settings
    request = run.ExtractRequest(schema=schema, options=options)
    counter = WordCounter()
    counter.context_tokens = 8192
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
    request = run.ExtractRequest(schema=schema, options={"strategy": "article"})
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
