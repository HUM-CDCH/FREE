"""The stages over a scripted model: Article's document-root record call, model verification of every claim, and
the merge into one grounded artifact. Passages are built by hand; the parse-run projection has its own tests."""
import dataclasses
import json
from pathlib import Path

import pytest

from kei_exp.kie.extract.llm import Reply
from kei_exp.kie.extract.assembly import PROMPT_VERSION, fingerprint
from kei_exp.kie.extract.run import ExtractRequest, extract, historical_options
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.grounding import verify
from kei_exp.kie.extract.stages import Issue, contains, extract_document, extract_record, merge
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.result import write_result
from tests.helpers.chat import FakeChat
from tests.helpers.replay import Replay
from tests.helpers.synthetic import cases

TEXTS = ["Fund fra Hjortlund", "31. Hjortlund sogn. Gravhøj med spyd, 1827.", "Se også nr. 32.",
         "32. Vester Vedsted. Urne af ler.", "Litteratur: Bauer 1988."]


def passages(texts=TEXTS, page=1) -> list[Passage]:
    return [Passage(id=f"p{page}_s{i}", page=page, index=i, text=text, label="Text",
                    bbox_pt=(0, i * 10, 100, i * 10 + 9), extent="block") for i, text in enumerate(texts)]


def evidence(items=None) -> Evidence:
    return Evidence(run_id="run-x", generation="g1", digest="d1", source_name="bauer.pdf", page_count=1,
                    passages=tuple(items or passages()))


def hand_built_complete(digital_pdf: Path, tmp_path: Path) -> Replay:
    """The `hand-built` synthetic case written under `tmp_path/result` as a complete run.

    The case gives its errored block's record an incomplete reason, which makes the whole manifest incomplete and
    `evidence.load` refuse it; clearing just that reason keeps the block's own error status while letting the run
    finish as a whole (`tests/test_extract_evidence.py` does the same)."""
    run = cases()["hand-built"](digital_pdf, tmp_path)
    first, *rest = run.outcome.pages
    outcome = dataclasses.replace(run.outcome, pages=[dataclasses.replace(first, incomplete=None), *rest])
    write_result(outcome, run.execution, run.inventory, run.source, ingest_digest=run.ingest_digest,
                 directory=tmp_path / "result")
    return run


SCHEMA = Schema.model_validate({"recordDescription": "One numbered catalogue entry.", "schemaNodes": [
    {"id": "no", "name": "entry_no", "type": "verbatim-string", "description": "the printed number"},
    {"id": "site", "name": "site", "type": "string"},
    {"id": "year", "name": "year", "type": "integer"},
    {"id": "finds", "name": "finds", "type": "array", "itemType": "string"},
    {"id": "title", "name": "title", "type": "string", "valueSource": "document"},
    {"id": "file", "name": "filename", "type": "string", "valueSource": "source-filename"},
]})


class FixedCounter:
    context_tokens = 32_768

    def request_tokens(self, *args):
        return 10  # FakeChat's reported count


@pytest.fixture(autouse=True)
def article_counters(monkeypatch):
    monkeypatch.setattr("kei_exp.kie.extract.tokens.counter_for", lambda chat: FixedCounter())


def one_identity(reply_schema, identity="31. Hjortlund"):
    labels = reply_schema["properties"]["records"]["items"]["properties"]["passages"]["items"]["enum"]
    return {"records": [{"label": identity, "identity": {}, "passages": [labels[0]]}]}


def test_a_record_is_extracted_under_the_guardrail_with_the_schema_and_conformed():
    seen = {}

    def script(system, user, schema):
        seen.update(system=system, user=user, schema=schema)
        return {"entry_no": "31", "site": "Hjortlund sogn", "year": 1827, "finds": ["spyd"], "junk": True}
    fields, (call,), issues = extract_record(passages()[1:3], SCHEMA, FakeChat(script), counter=FixedCounter())
    assert fields == {"entry_no": "31", "site": "Hjortlund sogn", "year": 1827, "finds": ["spyd"]}
    assert "do not invent" in seen["system"] and "One numbered catalogue entry." in seen["system"]
    assert "- entry_no: the printed number" in seen["system"]
    assert "31. Hjortlund sogn" in seen["user"] and "title" not in seen["schema"]["properties"]
    assert call.stage == "record" and call.ok and call.input_tokens == 10 and not issues


def test_a_truncated_or_unreadable_answer_is_a_failed_call_with_null_fields():
    cut = FakeChat(lambda s, u, schema: Reply('{"entry_no": "3', 5, 8192, "length", 0.1))
    fields, (call,), issues = extract_record(passages()[1:3], SCHEMA, cut, counter=FixedCounter())
    assert fields == {"entry_no": None, "site": None, "year": None, "finds": None}
    assert not call.ok and "length" in (call.error or "") and issues[0].code == "call_failed"


@pytest.mark.parametrize("reply", [None, [], "text", 123, False])
def test_object_requests_fail_on_non_object_json_and_leave_the_article_unanswered(reply):
    from kei_exp.kie.extract.article import RootUnanswered
    from kei_exp.kie.extract.calls import complete

    chat = FakeChat(lambda *_: reply)
    answer, (call,) = complete(chat, stage="record", record=0, system="", user="", schema={"type": "object"},
                               require_object=True)
    assert answer is None and not call.ok
    assert call.error == f"the reply is not a JSON object ({type(reply).__name__})"
    for fields, (last,), issues in (
        extract_record(passages(), SCHEMA, chat, counter=FixedCounter(), record=0),
        extract_document(evidence(), SCHEMA, chat, counter=FixedCounter()),
    ):
        assert fields and all(value is None for value in fields.values())
        assert not last.ok and issues == [Issue("call_failed", call.error, last.record)]
    request = ExtractRequest(schema=SCHEMA, options=historical_options("article"))
    with pytest.raises(RootUnanswered, match="article_root_unanswered"):
        extract_over(evidence(), request, chat)


def test_non_object_json_reaches_the_catalog_reply_interpreter():
    from kei_exp.kie.extract.calls import complete

    answer, (call,) = complete(FakeChat(lambda *_: []), stage="discovery", record=None,
                               system="", user="", schema={"type": "object"})
    assert answer == [] and call.ok


def test_old_successful_non_object_checkpoints_fail_at_both_value_stages(monkeypatch):
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.token_lineage import Reading

    def checkpoint(_chat, *, stage, record, **_request):
        return [], [Call(stage, record, 10, 5, 0.1, "stop", True)]

    monkeypatch.setattr("kei_exp.kie.extract.stages.complete", checkpoint)
    for fields, (last,), issues in (
        extract_record(passages(), SCHEMA, None, counter=FixedCounter(), record=3),
        extract_document(evidence(), SCHEMA, None, counter=FixedCounter()),
    ):
        assert not isinstance(fields, Reading) and all(value is None for value in fields.values())
        assert not last.ok and last.error == f"the {last.stage} reply is not a JSON object"
        assert issues == [Issue("call_failed", last.error, last.record)]


def test_article_reports_invalid_containers_and_nested_items_at_original_reply_paths():
    nodes = [
        {"id": "items", "name": "items", "type": "array", "itemType": "string"},
        {"id": "dates", "name": "dates", "type": "array", "itemType": "integer"},
        {"id": "rows", "name": "rows", "type": "array", "children": [
            {"id": "author", "name": "author", "type": "string"},
            {"id": "page", "name": "page", "type": "integer"}]},
        {"id": "work", "name": "work", "type": "object", "children": []},
    ]
    request = ExtractRequest(schema={"recordDescription": "An article", "schemaNodes": nodes},
                             options=historical_options("article"))
    raw = {"items": [123, None, " ", {"a": 1}, "spear"], "dates": 5, "work": [],
           "rows": ["", 17, {"author": 123, "page": "bad"}, {}]}
    result = extract_over(evidence(), request, FakeChat(lambda *_: raw))
    assert result["records"] == [{"items": ["spear"], "dates": None, "work": None,
                                  "rows": [{"author": None, "page": None}, {"author": None, "page": None}]}]
    issues = [issue for issue in result["issues"] if issue["code"] == "invalid_value"]
    assert all(issue["record"] == 0 for issue in issues)
    assert [json.loads(issue["detail"]) for issue in issues] == [
        {"path": ["items", 0], "value": 123}, {"path": ["items", 3], "value": {"a": 1}},
        {"path": ["dates"], "value": 5}, {"path": ["rows", 1], "value": 17},
        {"path": ["rows", 2, "author"], "value": 123}, {"path": ["rows", 2, "page"], "value": "bad"},
        {"path": ["work"], "value": []}]


def test_a_reply_that_loops_on_whitespace_is_named_as_such():
    looping = FakeChat(lambda s, u, schema: Reply('{"entry_no": "3", "items": [' + "\r   " * 1000, 5, 8192, "length", 0.1))
    _, (call,), issues = extract_record(passages()[1:3], SCHEMA, looping, counter=FixedCounter())
    assert not call.ok and issues[0].code == "call_failed"
    assert "whitespace loop" in (call.error or "") and "finish_reason length" in (call.error or "")


def test_a_whitespace_loop_before_another_json_token_is_named_as_such():
    from kei_exp.kie.extract.calls import _cut_off
    text = '{"volume":{"value":' + " \r" * 100 + '"quote":'
    assert "whitespace loop" in _cut_off(text)


def test_whitespace_copied_inside_a_quoted_value_is_not_a_decoding_loop():
    from kei_exp.kie.extract.calls import _cut_off
    text = '{"quote":"escaped \\\"' + " " * 500 + '\\ntext","value":'
    assert "whitespace loop" not in _cut_off(text)


def test_verification_asks_the_model_for_every_claim_including_a_uniquely_found_value():
    seen = {}

    def script(system, user, schema):
        seen.update(user=user, schema=schema)
        return {"C1": "E1", "C2": "E1", "C3": "E1", "C4": "E1", "C5": "NONE"}
    chat = FakeChat(script)
    fields = {"entry_no": "31", "site": "Hjortlund parish", "year": 1827, "finds": ["spyd", "sword"]}
    links, calls, issues = verify(passages()[1:3], fields, SCHEMA, chat, record=0, counter=FixedCounter())
    by_path = {tuple(link.path): link for link in links}
    entry_no = by_path[("records", 0, "entry_no")]
    assert (entry_no.linked_by, entry_no.verbatim) == ("model", True)
    assert by_path[("records", 0, "year")].segment == "p1_s1" and by_path[("records", 0, "finds", 0)].segment == "p1_s1"
    assert seen["schema"]["properties"]["C1"]["enum"] == ["E1", "E2", "NONE"]
    assert "C1 (entry_no: the printed number): 31" in seen["user"] and "C2 (site): Hjortlund parish" in seen["user"]
    assert "C5 (finds): sword" in seen["user"] and "E1: 31. Hjortlund sogn" in seen["user"]
    site = by_path[("records", 0, "site")]
    assert site.linked_by == "model" and site.segment == "p1_s1" and site.verbatim is False
    assert ("records", 0, "finds", 1) not in by_path  # NONE: the model found no passage for the sword
    assert [call.stage for call in calls] == ["grounding"] and len(chat.calls) == 1 and not issues


def test_verification_reports_unknown_labels_and_missing_claims_and_leaves_them_ungrounded():
    chat = FakeChat(lambda s, u, schema: {"C1": "E7"})
    fields = {"entry_no": None, "site": "Hjortlund parish", "year": None, "finds": ["a sword nobody mentioned"]}
    links, _, issues = verify(passages()[1:3], fields, SCHEMA, chat, record=2, counter=FixedCounter())
    assert links == []
    assert {(issue.code, tuple(issue.path or ())) for issue in issues} == {
        ("unknown_label", ("records", 2, "site")), ("missing_claim", ("records", 2, "finds", 0))}


def test_merge_orders_fields_as_the_schema_does_and_adds_document_and_filename_values():
    merged = merge({"site": "Hjortlund", "entry_no": "31", "year": None, "finds": None}, {"title": "Bauer 1988"},
                   "bauer.pdf", SCHEMA)
    assert list(merged) == ["entry_no", "site", "year", "finds", "title", "filename"]
    assert merged["title"] == "Bauer 1988" and merged["filename"] == "bauer.pdf"


def test_extract_composes_the_stages_into_a_complete_grounded_artifact(digital_pdf, tmp_path):
    run = hand_built_complete(digital_pdf, tmp_path)
    request = ExtractRequest.model_validate({"schema": SCHEMA.model_dump(by_alias=True, exclude_none=True),
                                             "options": historical_options("article")})

    def script(system, user, schema):
        if "records" in schema["properties"]:
            return one_identity(schema, "1")
        if "title" in schema["properties"]:
            return {"title": "Grüße"}
        if "entry_no" in schema["properties"]:
            return {"entry_no": "1", "site": None, "year": None, "finds": None}
        return {label: "NONE" for label in schema["properties"]}
    chat = FakeChat(script)
    result = extract(tmp_path, request, chat)
    assert result["extraction_version"] == 1 and result["run_id"] == tmp_path.name
    assert result["generation"] and result["digest"] and result["strategy"] == "article"
    assert result["model"] == "fake/extractor" and result["prompt_version"] == PROMPT_VERSION
    assert result["models"] == {"fields": "fake/extractor", "reasoning": "fake/extractor"}  # one chat serves both
    assert result["schema"] == request.schema_.model_dump(by_alias=True, exclude_none=True)
    assert result["records"][0]["title"] == "Grüße" and result["records"][0]["filename"] == run.source.name
    assert result["records"][0]["entry_no"] == "1"
    assert isinstance(result["evidence"], list) and isinstance(result["issues"], list)
    assert result["tokens"] == {"input": 10 * len(chat.calls), "output": 5 * len(chat.calls)}
    assert result["seconds"] >= 0 and result["started"]
    assert result["fingerprint"] == fingerprint(result, request, {"fields": chat.model, "reasoning": chat.model})
    assert not (tmp_path / "extractions").exists()  # nothing is published beside the run


def test_an_article_whose_document_states_nothing_is_one_empty_root():
    """Document scope: the document is the object even when it gives none of the fields; nothing is 'not found'."""
    request = ExtractRequest.model_validate({"schema": SCHEMA.model_dump(by_alias=True, exclude_none=True),
                                             "options": historical_options("article")})
    chat = FakeChat(lambda s, u, schema: pytest.fail("no inventory") if "records" in schema["properties"] else {})
    result = extract_over(evidence(), request, chat)
    assert result["records"] == [{"entry_no": None, "site": None, "year": None, "finds": None, "title": None,
                                  "filename": "bauer.pdf"}]
    assert result["issues"] == [] and result["ungrounded"] == [] and result["complete"] is False


def test_document_fields_are_declared_unverified():
    """Document-level fields are extracted but not grounded in this slice; the artifact says which ones."""
    request = ExtractRequest.model_validate({"schema": SCHEMA.model_dump(by_alias=True, exclude_none=True),
                                             "options": historical_options("article")})
    def script(s, u, schema):
        if "records" in schema["properties"]:
            return one_identity(schema)
        if "entry_no" in schema["properties"]:
            return {"entry_no": "31"}
        return {"title": "Bauer 1988"} if "title" in schema["properties"] else {"C1": "E2"}
    chat = FakeChat(script)
    result = extract_over(evidence(), request, chat)
    assert result["unverified"] == ["title"] and result["complete"] is False
    record_only = {"recordDescription": "x",
                   "schemaNodes": [{"id": "no", "name": "entry_no", "type": "verbatim-string"}]}
    request = ExtractRequest.model_validate({"schema": record_only, "options": historical_options("article")})
    result = extract_over(evidence(), request, FakeChat(script))
    assert result["unverified"] == [] and result["complete"] is False


def test_an_integral_float_is_verified_as_its_integer_text():
    chat = FakeChat(lambda s, u, schema: {"C1": "E1"})
    links, calls, issues = verify(passages()[1:3], {"year": 1827.0}, SCHEMA, chat, record=0, counter=FixedCounter())
    assert [(link.segment, link.linked_by, link.verbatim) for link in links] == [("p1_s1", "model", True)]
    assert len(calls) == 1 and issues == []
    assert contains("Urne af ler, 18.5 cm", 18.5) and not contains("nr. 1827", 182.0)


def test_verification_without_passages_makes_no_call_and_reports_no_evidence():
    chat = FakeChat(lambda s, u, schema: {"C1": "NONE"})
    links, calls, issues = verify([], {"entry_no": "31"}, SCHEMA, chat, record=3, counter=FixedCounter())
    assert links == [] and calls == [] and chat.calls == []
    assert [(issue.code, issue.record) for issue in issues] == [("no_evidence", 3)]


def test_the_fingerprint_follows_generation_schema_options_model_and_prompt_version():
    base = {"generation": "g1", "digest": "d1"}
    request = ExtractRequest.model_validate({"schema": SCHEMA.model_dump(by_alias=True, exclude_none=True)})
    other = ExtractRequest.model_validate({"schema": SCHEMA.model_dump(by_alias=True, exclude_none=True),
                                           "options": historical_options("article")})
    assert fingerprint(base, request, "m") == fingerprint(base, request, "m")
    assert fingerprint(base, request, "m") != fingerprint({**base, "generation": "g2"}, request, "m")
    assert fingerprint(base, request, "m") != fingerprint(base, other, "m")
    assert fingerprint(base, request, "m") != fingerprint(base, request, "n")


def extract_over(found: Evidence, request: ExtractRequest, chat: FakeChat) -> dict:
    """`extract` over passages built by hand: the run-directory projection is monkeypatched away."""
    from kei_exp.kie.extract import run as run_module
    original = run_module.load
    run_module.load = lambda run_dir: found
    try:
        return extract(Path("/nonexistent/run-x"), request, chat)
    finally:
        run_module.load = original


@pytest.mark.parametrize("body, reason", [
    ({"schema": {"recordDescription": "x", "schemaNodes": []}}, "at least 1"),
    ({"schema": {"recordDescription": "x", "schemaNodes": [{"id": "a", "name": "a", "type": "string"}]},
      "options": {"strategy": "batch"}}, "strategy"),
    ({"options": {}}, "schema"),
])
def test_a_malformed_request_is_refused(body, reason):
    from pydantic import ValidationError
    with pytest.raises(ValidationError, match=reason):
        ExtractRequest.model_validate(body)


def test_a_refused_attempt_is_recorded_as_its_own_failed_call():
    reply = Reply(text='{"starts": ["B2"], "end": null}', input_tokens=10, output_tokens=5, finish="stop", seconds=0.1,
                  attempts=("HTTP 400: response_format is not supported",))
    chat = FakeChat(lambda s, u, schema: reply)
    _, calls, _ = extract_record(passages(), SCHEMA, chat, record=0, counter=FixedCounter())
    assert [(call.ok, call.error) for call in calls] == [
        (False, "HTTP 400: response_format is not supported"), (True, None)]


def test_expanded_reply_budget_raises_document_and_record_max_tokens_without_changing_llm_default():
    from kei_exp.kie.extract.llm import OpenAIChat

    assert OpenAIChat.max_tokens == 8192
    seen_max_tokens = []

    class RecordingChat(FakeChat):
        def complete(self, *, system, user, schema, max_tokens=None):
            seen_max_tokens.append(max_tokens)
            return super().complete(system=system, user=user, schema=schema, max_tokens=max_tokens)

    chat_default = RecordingChat(lambda *_: {"title": "Doc"})
    extract_document(evidence(), SCHEMA, chat_default, counter=FixedCounter())
    assert seen_max_tokens[-1] == 2048

    chat_expanded = RecordingChat(lambda *_: {"title": "Doc"})
    extract_document(evidence(), SCHEMA, chat_expanded, counter=FixedCounter(), expand_reply=True)
    assert seen_max_tokens[-1] == 16384

    chat_rec_expanded = RecordingChat(lambda *_: {"entry_no": "31"})
    extract_record(passages()[1:3], SCHEMA, chat_rec_expanded, counter=FixedCounter(), expand_reply=True)
    assert seen_max_tokens[-1] == 32768 - 10  # never shrinks extract_record below remaining

    # Clamp check (#16): bounded_document with expand_reply=True clamps minimum_reply_tokens <= max_tokens
    # and refuses cleanly when remaining < REPLY_TOKENS.
    class TightCounter:
        context_tokens = 9000

        def request_tokens(self, *args):
            return 4500  # remaining = 4500 (>= 4096), bounded_document counted=4500

    bounded_seen = []

    class SpyChat(FakeChat):
        def complete(self, *, system, user, schema, max_tokens=None):
            bounded_seen.append(max_tokens)
            return super().complete(system=system, user=user, schema=schema, max_tokens=max_tokens)

    _, calls_ok, _ = extract_record(
        passages()[1:3], SCHEMA, SpyChat(lambda *_: Reply('{"entry_no":"31"}', 4500, 5, "stop", 0)),
        counter=TightCounter(), bounded_document=True, expand_reply=True,
    )
    assert calls_ok[-1].ok and bounded_seen[-1] == 4500

    class TooFullCounter:
        context_tokens = 5000

        def request_tokens(self, *args):
            return 4000  # remaining = 1000 < REPLY_TOKENS (4096)

    refused_chat = SpyChat(lambda *_: {"entry_no": "31"})
    _, calls_refused, _ = extract_record(
        passages()[1:3], SCHEMA, refused_chat, counter=TooFullCounter(), expand_reply=True,
    )
    assert not refused_chat.calls and not calls_refused[0].ok
