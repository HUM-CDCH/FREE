"""Article reads one document root with complete input and served-token admission."""
import dataclasses

import pytest

from kei_exp.kie.extract import run
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.retained import processing_complete
from kei_exp.kie.extract.llm import Reply
from kei_exp.kie.extract.article import DOCUMENT_LABEL, RootUnanswered
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.grounding import verify
from kei_exp.kie.extract.stages import DOCUMENT, extract_record, record_request
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.tokens import BudgetUnavailable
from kei_exp.kie.passages import text_of
from tests.helpers.extraction import CountingChat, WordCounter, keeps_every_reading, resolving
from tests.test_extract_stages import SCHEMA, evidence, passages


def test_article_reads_the_complete_source_as_one_document_root_without_an_identity_inventory(monkeypatch):
    """Document scope: the late results and the uncited methods are both read, every field (identity-like ones too)
    is asked of the whole document, and its repeated array items are the model's to keep."""
    source = passages(["31. Hill; 32. Brook.", "Methods: aqueous solution. " + "x" * 25_000,
                       "Results: Hill 1827. Brook 1828."])
    monkeypatch.setattr(run, "load", lambda _: evidence(source))
    systems = []

    def reason(system, user, schema):
        assert "records" not in schema["properties"], "no identity inventory"
        assert schema.get("x-free-hidden"), "grounding states its reply's shape: its schema constrains, unshown"
        assert f"### Record identity\n{DOCUMENT_LABEL}" in user and "Results: Hill 1827" in user
        return {claim: "NONE" for claim in schema["properties"]}

    def fields(system, user, schema):
        assert "Results: Hill 1827. Brook 1828." in user
        assert "Methods: aqueous solution." in user
        if "title" in schema["properties"]:
            return {"title": "Sites"}
        systems.append(system)
        assert "site" in schema["properties"]  # nothing is bound before the value call
        return {"entry_no": "31", "site": "Hill", "year": 1827, "finds": ["spear", "spear"]}
    result = run.extract(None, run.ExtractRequest(schema=SCHEMA, options={"strategy": "article"}),
                         Router(CountingChat(fields), CountingChat(reason)),
                         counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert len(systems) == 1 and DOCUMENT in systems[0] and "Extract ONLY the record" not in systems[0]
    assert result["records"] == [{"entry_no": "31", "site": "Hill", "year": 1827, "finds": ["spear", "spear"],
                                  "title": "Sites", "filename": "bauer.pdf"}]
    assert "inventory" not in result
    assert not result["issues"] and result["article_version"] == 23
    assert [call["stage"] for call in result["calls"]] == ["document", "record", "grounding"]
    assert all(call["counted_input_tokens"] + call["max_output_tokens"] <= call["context_tokens"]
               for call in result["calls"])
    assert not result["complete"] and result["ungrounded"]  # a model's NONE remains explicit


@pytest.mark.parametrize(("note", "expected"), [
    ({"description": "Generated note.", "descriptionSource": "suggested"}, None),
    ({"description": "Researcher note."}, "Researcher note."),
    ({}, None),
])
def test_article_model_context_uses_only_saved_instruction_notes(note, expected):
    schema = Schema.model_validate({"recordDescription": "One find.", "schemaNodes": [
        {"id": "details", "name": "details", "type": "object",
         "description": "Generated group note.", "descriptionSource": "suggested", "children": [
            {"id": "site", "name": "site", "type": "string", **note},
         ]},
    ]})
    seen = []

    def fields(system, user, output):
        seen.append((system, user, output))
        return {"details": {"site": "Hill"}}

    extract_record(passages(["Find at Hill."]), schema, CountingChat(fields), counter=WordCounter())
    assert len(seen) == 1
    system, user, output = seen[0]
    assert [line for line in system.splitlines() if line.startswith("- details.site:")] == (
        [f"- details.site: {expected}"] if expected else [])
    assert "Generated" not in repr((system, user, output))


def test_article_names_the_source_the_engine_never_read(monkeypatch):
    """A segment the engine failed to read was extracted from by no value context: the run names it, never silently
    reporting the same completeness as a run that read the whole source."""
    source = passages(["31. Hill. Results: Hill 1827."])
    unread = dataclasses.replace(passages(["unreadable scan"], page=9)[0], status="failed")

    def extracted(withheld, **method):
        monkeypatch.setattr(run, "load", lambda _: dataclasses.replace(evidence(source), withheld=withheld))
        return run.extract(None, run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", **method}),
                           Router(CountingChat(lambda system, user, schema: {"site": "Hill"}),
                                  CountingChat(lambda system, user, schema:
                                               {claim: "NONE" for claim in schema["properties"]})),
                           counter={role: WordCounter() for role in ("fields", "reasoning")})

    def named(result):
        return [issue["detail"] for issue in result["issues"] if issue["code"] == "source_unread"]
    assert named(extracted(())) == []
    assert processing_complete(extracted(()))
    assert processing_complete(extracted((dataclasses.replace(unread, text='   '),)))
    result = extracted((unread,))
    assert not processing_complete(result)
    assert named(result) == ["1 segment(s) the engine did not read: p9_s0"]
    method = {"article": {"context": "bounded", "grounding": "semantic"}}
    assert extracted((), **method)["completion"]["source_coverage"] == "attempted"
    assert extracted((unread,), **method)["completion"]["source_coverage"] == "partial"
    assert not processing_complete(extracted((unread,), **method))


def test_article_grounding_does_not_lexically_accept_another_samples_unique_measurement():
    source = passages(["Hill: temperature 18.5. Brook: not measured."])
    fields = {"site": "Brook", "year": 18.5}
    seen = []
    chat = CountingChat(lambda system, user, schema: seen.append(user) or {k: "NONE" for k in schema["properties"]})
    links, calls, issues = verify(source, fields, SCHEMA, chat, record=0,
        counter=WordCounter(), record_context="Brook")
    assert not links and len(calls) == 1 and not issues
    assert '"site": "Brook"' in seen[0] and "18.5" in seen[0]


def test_grounding_splits_claims_while_retaining_all_evidence_and_stops_at_oversized_singletons():
    class Counter(WordCounter):
        context_tokens = 2100
        def request_tokens(self, system, user, schema=None):
            return 30 * len(schema["properties"])
    class Chat(CountingChat):
        def complete(self, **kwargs):
            return dataclasses.replace(super().complete(**kwargs),
                input_tokens=30 * len(kwargs["schema"]["properties"]))
    seen = []
    chat = Chat(lambda s, u, schema: seen.append(u) or {k: "NONE" for k in schema["properties"]})
    _, calls, issues = verify(passages(["Hill 1827", "Brook 1828"]), {"site": "Hill", "year": 1827},
        SCHEMA, chat, record=0, counter=Counter(), record_context="Hill")
    assert len(calls) == 2 and not issues
    assert all("Hill 1827" in text and "Brook 1828" in text for text in seen)
    counter = Counter()
    counter.context_tokens = 2070
    links, calls, issues = verify(passages(), {"site": "Hill"}, SCHEMA, chat, record=0,
        counter=counter, record_context="Hill")
    assert not links and not calls and issues[0].code == "grounding_exceeds_budget"


def test_article_refuses_unknown_context_and_reports_incorrect_server_counts(monkeypatch):
    counter = WordCounter()
    counter.context_tokens = None
    monkeypatch.setattr(run, "load", lambda _: evidence())
    chat = CountingChat(lambda *_: {})
    with pytest.raises(BudgetUnavailable, match="context size"):
        run.extract(None, run.ExtractRequest(schema=SCHEMA, options={"strategy": "article"}), chat,
            counter={role: counter for role in ("fields", "reasoning")})
    assert not chat.calls
    chat = CountingChat(lambda *_: Reply('{}', 999, 1, 'stop', 0))
    parsed, calls = complete(chat, stage="record", record=0, system="S", user="U", schema={"type": "object"},
                       max_tokens=100, counter=WordCounter())
    assert not calls[-1].ok and "server reported 999" in calls[-1].error
    assert parsed is None


def test_a_refused_document_reply_cannot_supply_a_value_to_the_article_artifact():
    def answer(system, user, schema):
        if "title" in schema["properties"]:
            return Reply('{"title":"Refused title"}', 999, 6, "stop", 0)
        return {"site": "Hill"}

    result = run.dispatch(None, evidence(passages(["Hill"])), finds_request(), CountingChat(answer),
                          counter=counters())

    assert result["records"] == [{"entry_no": None, "site": "Hill", "year": None, "finds": None,
                                  "title": None, "filename": "bauer.pdf"}]
    assert result["unverified"] == ["title"]
    assert result["completion"]["processing"] is False
    assert processing_complete(result) is False
    assert result["calls"][0]["error"].endswith("server reported 999")


# A document-scope list: each find the reply lists costs `PER_FIND` reply tokens, so 2,000 do not fit 4,096.
FINDS = [f"sherd {n}" for n in range(3000)]
PER_FIND = 4


class Lister(CountingChat):
    """Answers the root with every find its context lists, cut off when its reply allowance is under `PER_FIND` tokens
    per find (or whenever `cut` says so); the document field and any grounding answer at once."""
    def __init__(self, cut=lambda user: False):
        def script(system, user, schema):
            if resolving(user):
                return keeps_every_reading(schema)
            if "finds" in schema["properties"]:
                return {"entry_no": None, "site": "Hill", "year": None,
                        "finds": [find for find in FINDS if f"{find}," in user]}
            return {"title": "Finds"} if "title" in schema["properties"] else {k: "NONE" for k in schema["properties"]}
        super().__init__(script)
        self.cut = cut

    def complete(self, *, system, user, schema, max_tokens=None):
        reply = super().complete(system=system, user=user, schema=schema, max_tokens=max_tokens)
        if "finds" in schema["properties"] and (self.cut(user) or max_tokens < PER_FIND * reply.text.count("sherd")):
            return dataclasses.replace(reply, text='{"finds": [', finish="length")
        return reply


def finds_request(**article):
    return run.ExtractRequest.model_validate({"schema": {**SCHEMA.model_dump(by_alias=True, exclude_none=True),
        "recordScope": "document"}, "options": {"strategy": "article", "article": {"grounding": "off", **article}}})


def finds_source(count, parts=1):
    """`count` finds in `parts` passages of about `2 * count / parts` words each."""
    size = count // parts
    return evidence(passages([f"Part {part}. Finds: " + " ".join(f"{find}," for find in FINDS[part * size:(part + 1) * size])
                              for part in range(parts)]))


def counters():
    return {role: WordCounter() for role in ("fields", "reasoning")}


def test_a_long_list_root_may_reply_with_the_served_context_its_input_leaves():
    """The measured failure: a 4,096-token reply cut a long list off, and its null answer became an all-null root
    under a successful run. The root's call now gets the context its counted input leaves; other calls keep theirs."""
    result = run.dispatch(None, finds_source(2000), finds_request(), Lister(), counter=counters())
    (root,) = [call for call in result["calls"] if call["stage"] == "record"]
    assert root["ok"] and root["max_output_tokens"] == WordCounter.context_tokens - root["counted_input_tokens"]
    assert root["max_output_tokens"] >= PER_FIND * 2000 > 4096
    assert result["records"][0]["finds"] == FINDS[:2000] and not result["issues"]
    (document,) = [call for call in result["calls"] if call["stage"] == "document"]
    assert document["max_output_tokens"] == 2048


def test_a_context_too_full_for_a_4096_token_reply_is_refused_before_it_is_sent():
    source = finds_source(2000)
    system, user, reply_schema = record_request(text_of(source.passages), SCHEMA)
    counter = WordCounter()
    counter.context_tokens = WordCounter().request_tokens(system, user, reply_schema) + 4000
    chat = Lister()
    with pytest.raises(RootUnanswered, match="4096 output tokens exceed the served context"):
        run.dispatch(None, source, finds_request(), chat, counter={"fields": counter, "reasoning": counter})
    assert not [call for call in chat.calls if "finds" in call["schema"]["properties"]]


def test_a_document_too_long_for_one_root_call_is_read_in_bounded_parts_and_resolved():
    """The measured failure: a long article failed under the full default. It is now read in parts of the served
    context and assembled as a bounded Article is."""
    source = finds_source(2000, 2)
    system, user, reply_schema = record_request(text_of(source.passages), SCHEMA)
    counter = WordCounter()
    counter.context_tokens = WordCounter().request_tokens(system, user, reply_schema) + 4000

    def script(system, user, schema):
        if resolving(user):
            return {key: spec["items"]["enum"] if "items" in spec else "NONE"
                    for key, spec in schema["properties"].items()}
        if "finds" in schema["properties"]:
            return {"entry_no": None, "site": "Hill", "year": 1999 if "Part 1." in user else None,
                    "finds": [find for find in FINDS if f"{find}," in user]}
        return {"title": "Finds"}
    result = run.dispatch(None, source, finds_request(), CountingChat(script),
                          counter={"fields": counter, "reasoning": counter})
    assert len(result["value_contexts"][0]) == 2
    assert result["records"][0]["finds"] == FINDS[:2000]
    assert (result["records"][0]["site"], result["records"][0]["year"]) == ("Hill", None)
    # This script returns NONE for the list instead of labelling its items: keep it and report the rejected reply.
    assert [issue["code"] for issue in result["issues"]] == ["context_fallback", "resolved_value", "resolution_not_applied"]


@pytest.mark.parametrize("pinned", [False, True])
def test_wide_document_fields_keep_the_root_context_and_the_historical_reader(pinned):
    nodes = [{"id": "title", "name": "title", "type": "string"}] + [
        {"id": f"m{i}", "name": f"m{i}", "type": "string", "description": "printed metadata " * 15,
         "valueSource": "document"} for i in range(110)]
    options = {"strategy": "article", **({"article": {"grounding": "off"}} if pinned else {})}
    request = run.ExtractRequest(schema={"recordDescription": "One report", "schemaNodes": nodes}, options=options)
    source = evidence(passages(["Opening " + "word " * 1750, "Closing " + "word " * 1750]))
    def read(system, user, output):
        assert "Opening" in user and "Closing" in user
        return {key: ("Opening" if key == "m0" else None) for key in output["properties"]}
    counter = WordCounter()
    counter.context_tokens = 8192
    result = run.dispatch(None, source, request, CountingChat(read), counter={"fields": counter, "reasoning": counter})
    documents = [c for c in result["calls"] if c["stage"] == "document"]
    assert len(result["value_contexts"][0]) == 1
    assert result["records"][0]["m0"] == (None if pinned else "Opening")
    assert result["completion"]["processing"] is not pinned
    if pinned:
        assert len(documents) == 1 and not documents[0]["ok"]
        assert "exceed the served context" in documents[0]["error"]
    else:
        assert len(documents) == 2 and all(c["ok"] for c in documents)
        assert any(i["code"] == "document_fields_partitioned" for i in result["issues"])


def test_long_source_is_windowed_once_for_all_metadata_fields():
    from kei_exp.kie.extract.assembly import document_values
    from kei_exp.kie.extract.contexts import Context
    from kei_exp.kie.extract.method import REFERENCE

    nodes = [{"id": f"m{i}", "name": f"m{i}", "type": "string", "valueSource": "document"} for i in range(110)]
    schema = Schema.model_validate({"recordDescription": "One report", "schemaNodes": nodes})
    source = evidence(passages(["Start " + "word " * 3300, "End " + "word " * 3300]))
    counter = WordCounter()
    counter.context_tokens = 8192
    def read(system, user, output):
        assert len(output["properties"]) == 110 and ("Start" in user) != ("End" in user)
        return {key: ("End" if key == "m0" and "End" in user else None) for key in output["properties"]}
    fields, _, calls, _ = document_values(source, [Context(source.passages)], schema, CountingChat(read),
                                          counter=counter, method=REFERENCE)
    assert fields["m0"] == "End" and len(calls) == 2 and all(call.ok for call in calls)


@pytest.mark.parametrize("reverse", [False, True])
def test_unreadable_metadata_passage_does_not_hide_values_from_other_passages(reverse, monkeypatch):
    from kei_exp.kie.extract.assembly import document_values
    from kei_exp.kie.extract.contexts import Context
    from kei_exp.kie.extract.method import REFERENCE
    from kei_exp.kie.extract import retained

    nodes = [{"id": f"m{i}", "name": f"m{i}", "type": "string", "valueSource": "document",
              "description": "printed metadata " * 15} for i in range(110)]
    schema = Schema.model_validate({"recordDescription": "One report", "schemaNodes": nodes})
    texts = ["Oversized " + "word " * 6600, "Opening " + "word " * 3450]
    source = evidence(passages(texts[::-1] if reverse else texts))
    giant = source.passages[1 if reverse else 0]
    counter = WordCounter()
    counter.context_tokens = 8192
    saved = []
    monkeypatch.setattr(retained, "saved_document",
                        lambda chat, fields, complete: saved.append(complete) if fields else None)
    def read(system, user, output):
        assert "Oversized" not in user and "Opening" in user
        return {key: ("Opening" if key == "m0" else None) for key in output["properties"]}
    model = CountingChat(read)
    fields, _, calls, issues = document_values(source, [Context(source.passages)], schema, model,
                                               counter=counter, method=REFERENCE)
    assert fields["m0"] == "Opening" and len(fields) == 110 and len(model.calls) == 2
    assert len(calls) == 3 and sum(call.ok for call in calls) == 2
    assert [issue.code for issue in issues].count("call_failed") == 1
    assert giant.id in next(call.error for call in calls if not call.ok)
    assert saved == [False, False]


def test_one_large_document_field_reads_its_source_in_parts_and_keeps_source_order():
    schema = {"recordDescription": "One report", "schemaNodes": [
        {"name": "title", "id": "title", "type": "string"},
        {"name": "notices", "id": "notices", "type": "array", "valueSource": "document",
         "description": "printed notices " * 1550, "children": [{"name": "note", "id": "n", "type": "string"}]},
        {"name": "archive", "id": "archive", "type": "string", "valueSource": "document"}]}
    request = run.ExtractRequest(schema=schema, options={"strategy": "article"})
    source = evidence(passages(["First " + "word " * 1750, "Last " + "word " * 1750]))
    counter = WordCounter()
    counter.context_tokens = 8192
    def read(system, user, output):
        if "notices" in output["properties"]:
            assert len(output["properties"]) == 1 and ("First" in user) != ("Last" in user)
            return {"notices": [{"note": "First" if "First" in user else "Last"}]}
        assert "First" in user and "Last" in user
        return {key: "Last" if key == "archive" else None for key in output["properties"]}
    result = run.dispatch(None, source, request, CountingChat(read), counter={"fields": counter, "reasoning": counter})
    assert result["records"] == [{"title": None, "notices": [{"note": "First"}, {"note": "Last"}], "archive": "Last"}]
    assert len(result["value_contexts"][0]) == 1 and result["completion"]["processing"]
    assert sum(c["stage"] == "document" for c in result["calls"]) == 3


def test_truncated_root_is_replaced_by_complete_passage_readings_in_source_order():
    result = run.dispatch(None, finds_source(8, 4), finds_request(),
                          Lister(cut=lambda user: "Part 0." in user and "Part 1." in user), counter=counters())
    assert result["records"][0]["finds"] == FINDS[:8]
    calls = [call for call in result["calls"] if call["stage"] == "record"]
    assert [call["recovered"] for call in calls] == [True, True, False, False, False]
    assert [len(group["primary"]) for group in result["value_contexts"][0]] == [1, 1, 2]
    assert result["completion"]["processing"] and result["completion"]["source_coverage"] == "attempted"


def test_an_article_no_context_answered_fails_instead_of_publishing_an_all_null_root():
    """Every root call cut off: no root, so no result. One bounded context answering keeps a partial root with the
    other's `call_failed`, never complete."""
    with pytest.raises(RootUnanswered, match=r"^article_root_unanswered: none of the 1 value context\(s\) .*cut off"):
        run.dispatch(None, finds_source(2000), finds_request(), Lister(cut=lambda user: True), counter=counters())
    bounded = finds_request(context="bounded", context_tokens=8192)
    with pytest.raises(RootUnanswered, match="none of the 2 value context"):
        run.dispatch(None, finds_source(2000, 2), bounded, Lister(cut=lambda user: True), counter=counters())
    result = run.dispatch(None, finds_source(2000, 2), bounded, Lister(cut=lambda user: "Part 1." in user),
                          counter=counters())
    assert result["records"][0]["finds"] == FINDS[:1000] and result["complete"] is False
    assert [issue["code"] for issue in result["issues"]] == ["call_failed", "resolved_value"]


def test_a_bounded_root_context_keeps_as_many_reply_tokens_as_its_request_counts():
    """Two parts of about 3,100 tokens each fit one 11,264-token request beside a 4,096-token reply, but not beside a
    reply as large as that request: each part is its own context, and its reply may use all the rest."""
    result = run.dispatch(None, finds_source(3000, 2), finds_request(context="bounded", context_tokens=11264),
                          Lister(), counter=counters())
    roots = [call for call in result["calls"] if call["stage"] == "record"]
    assert len(result["value_contexts"][0]) == len(roots) == 2
    assert sum(call["counted_input_tokens"] for call in roots) + 4096 <= 11264  # one context under a fixed reserve
    assert all(call["ok"] and call["max_output_tokens"] == 11264 - call["counted_input_tokens"]
               >= call["counted_input_tokens"] for call in roots)
    assert result["records"][0]["finds"] == FINDS


def test_bounded_contexts_are_sized_against_the_document_value_request():
    from kei_exp.kie.extract.article import source_contexts
    from kei_exp.kie.extract.method import ArticleOptions
    source = passages(["first context", "second context"])
    measured = []
    class Counter(WordCounter):
        context_tokens = 8192
        def request_tokens(self, system, user, schema=None):
            measured.append((system, user, schema))
            assert system.startswith(DOCUMENT)
            assert schema == record_request('', SCHEMA)[2]
            return 5000 if all(p.text in user for p in source) else 1000
    groups = source_contexts(source, SCHEMA, ArticleOptions(context="bounded"), Counter())
    assert [list(group.primary) for group in groups] == [[source[0]], [source[1]]]
    assert measured
