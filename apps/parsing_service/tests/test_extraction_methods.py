"""Experimental switches preserve source ownership and make uncertainty observable."""
import pytest

from kei_exp.kie.extract import assembly, run
from kei_exp.kie.extract.contexts import partition
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.grounding import verify
from tests.helpers import article_options
from tests.helpers.contracts import fixture
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import SCHEMA, evidence, passages


def test_context_primary_ownership_is_exhaustive_and_overlap_never_owns_or_cuts():
    source = passages(["one", "two", "table " * 100, "late"])
    contexts = partition(source, lambda group: sum(len(p.text) for p in group) <= 9, overlap=1)
    assert [p for context in contexts for p in context.primary] == source
    assert any(context.primary == (source[2],) for context in contexts)
    assert all(p in source for context in contexts for p in context.passages)
    assert contexts[-1].primary[0].text == "late"


@pytest.mark.parametrize("settings", [
    {"identity": "conservative"}, {"overlap_passages": 1}, {"context_tokens": 100},
    {"identity_fields": ["site", "site"]}, {"grounding": "guess"}, {"unknown": True},
])
def test_invalid_method_settings_are_rejected(settings):
    with pytest.raises(ValueError):
        ArticleOptions(**settings)


def test_options_validate_schema_identity_fields_and_change_fingerprint():
    with pytest.raises(ValueError, match="Extra inputs"):
        run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {"identity_fields": ["nope"]}})
    base = run.ExtractRequest(schema=SCHEMA, options=run.historical_options("article"))
    selected = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {"grounding": "off"}})
    assert base.options.dumped()["article"]["grounding_overflow"] == "windows"
    assert assembly.fingerprint({"generation": "g", "digest": "d"}, base, {}) != assembly.fingerprint(
        {"generation": "g", "digest": "d"}, selected, {})


def test_bounded_pipeline_reaches_late_evidence_and_never_claims_measured_recall(monkeypatch):
    source = passages(["Hill " + "context " * 3000, "methods " * 3000, "Late result: Hill 1827."])
    monkeypatch.setattr(run, "load", lambda _: evidence(source))
    def reason(system, user, schema):
        assert "starting materials" not in system
        return {"records": [{"label": "Hill", "identity": {"site": "Hill"},
                             "passages": [p.id for p in source if f"[{p.id}]" in user][:1]}]}
    def fields(system, user, schema):
        return {"year": 1827 if "Late result" in user else None}
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8192, "grounding": "off"}})
    result = run.extract(None, request, Router(CountingChat(fields), CountingChat(reason)),
                         counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["records"][0]["year"] == 1827 and len(result["contexts"]) >= 2
    assert not result["complete"] and result["completion"]["record_recall"] == "unmeasured"
    assert result["completion"]["grounding"] == "disabled" and not result["evidence"] and result["ungrounded"]
    assert all(c["counted_input_tokens"] + c["max_output_tokens"] <= 8192 for c in result["calls"])


@pytest.mark.parametrize("selection", ["@1", "@999", "truncated"])
def test_source_batch_selection_and_refusal_run_through_article(selection):
    from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
    from kei_exp.kie.extract.models import supports_source_batch

    class ScriptedInstruct(CountingChat, OpenAIChat):
        pass

    request = run.ExtractRequest(schema={"recordDescription": "One document", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"}]}, options={"strategy": "article",
            "article": {"grounding_overflow": "windows", "reading": "source_batch", "document_overflow": "batches"}})
    source = evidence(passages(["Printed title"]))
    def read(system, user, schema):
        from kei_exp.kie.extract.llm import Reply
        if "@1 [page" in user and selection == "truncated":
            return Reply('{"title":', 10, 4, "length", 0)
        return {"title": selection if "@1 [page" in user else "Printed title"}
    fields = ScriptedInstruct(read)
    reason = ScriptedInstruct(lambda system, user, schema: {claim: "E1" for claim in schema["properties"]})
    assert not supports_source_batch(request.options.article, fields, NuExtractChat())
    result = run.dispatch(None, source, request, Router(fields, reason),
        counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["records"] == [{"title": "Printed title"}]
    assert [link["segment"] for link in result["evidence"]] == ["p1_s0"]
    assert result["grounding"]["supported"] == 1
    if selection == "@1":
        assert result["source_batch_version"] == 1 and len(fields.calls) == 1 and not reason.calls
    else:
        assert "source_batch_version" not in result and len(fields.calls) == 2 and len(reason.calls) == 1
        assert "source_batch_fallback" in [issue["code"] for issue in result["issues"]]
        if selection == "truncated":
            assert result["calls"][0]["recovered"] and result["completion"]["processing"]


@pytest.mark.parametrize("quote,attribution,accepted", [("Hill 1827", True, True),
                                                      ("invented sentence", True, False),
                                                      ("Hill 1827", False, False)])
def test_quoted_verifier_requires_source_substring_and_attribution(quote, attribution, accepted):
    chat = CountingChat(lambda s, u, schema: {claim: {"label": "E1", "quote": quote, "attribution": attribution}
                                             for claim in schema["properties"]})
    links, _, issues = verify(passages(["Hill 1827"]), {"year": 1827}, SCHEMA, chat, record=0,
                              counter=WordCounter(), record_context="Hill", quoted=True)
    assert bool(links) is accepted
    assert bool(issues) is not accepted










def test_contract_cases_and_their_dumps_match_the_shared_fixture():
    shared = fixture("article-options")
    for case in shared["cases"]:
        assert article_options.accepted(case["input"]) is case["accepted"], case["id"]
        if case["accepted"]:
            assert ArticleOptions.model_validate(case["input"]).model_dump(mode="json") == case["canonical"], case["id"]
    assert len(shared["cases"]) == 35


def test_categorical_inventory_verdicts_match_the_shared_fixture():
    inventory = fixture("article-options")["inventory"]
    assert article_options.verdicts(inventory) == inventory["verdicts"]
    assert (inventory["accepted"], inventory["rejected"]) == (924, 1380)


def test_admitted_article_clears_row_blocks_alongside_reading_and_preserves_historical_selections():
    from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
    from kei_exp.kie.extract.method import REFERENCE
    from kei_exp.kie.extract.models import admitted_article
    from kei_exp.kie.extract.schema import Node

    instruct = OpenAIChat()
    nuextract = NuExtractChat()
    plain_nodes = [Node.model_validate({"id": "t", "name": "title", "type": "string"})]
    derived_nodes = [Node.model_validate({
        "id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived", "calculation": "difference",
    })]

    kept = admitted_article(REFERENCE, plain_nodes, instruct)
    assert kept.reading == "source_spans" and kept.row_blocks == "auto"

    cleared = admitted_article(REFERENCE, plain_nodes, nuextract)
    assert cleared.reading is None and cleared.row_blocks is None
    assert "reading" not in cleared.model_dump() and "row_blocks" not in cleared.model_dump()

    derived_kept = admitted_article(REFERENCE, derived_nodes, nuextract)
    assert derived_kept.reading == "source_spans" and derived_kept.row_blocks == "auto"

    bounded_with_row_blocks = ArticleOptions(context="bounded", row_blocks="auto")
    bounded_cleared = admitted_article(bounded_with_row_blocks, plain_nodes, instruct)
    assert bounded_cleared.reading is None and bounded_cleared.row_blocks is None

    historical_raw = {
        "context": "full",
        "context_tokens": 12288,
        "overlap_passages": 0,
        "grounding": "semantic",
        "grounding_overflow": "windows",
        "reading": "source_spans",
        "document_overflow": "batches",
        "batches_version": 2,
    }
    historical = ArticleOptions.model_validate(historical_raw)
    assert historical.row_blocks is None
    assert historical.model_dump(mode="json") == historical_raw
    assert "row_blocks" not in historical.model_dump(mode="json")

    hist_req = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": historical_raw})
    ref_req = run.ExtractRequest(schema=SCHEMA, options=run.historical_options("article"))
    assert assembly.fingerprint({"generation": "g", "digest": "d"}, hist_req, {}) != assembly.fingerprint(
        {"generation": "g", "digest": "d"}, ref_req, {})
