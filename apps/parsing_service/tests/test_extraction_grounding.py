"""Grounding is an interchangeable technique: `run.extract` calls whatever `grounding.technique` returns."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract import assembly, grounding, run
from kei_exp.kie.extract.contexts import Context
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.routing import value_origins
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.stages import Link
from kei_exp.kie.passages import Passage
from tests.helpers.chat import FakeChat
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import SCHEMA, FixedCounter, evidence, passages


@pytest.mark.parametrize("choice,expected", [(None, grounding.semantic), ("semantic", grounding.semantic),
                                             ("quoted", grounding.quoted), ("spans", grounding.spans), ("off", grounding.off)])
def test_every_article_grounding_choice_and_the_reference_name_a_technique(choice, expected):
    assert grounding.technique(choice) is expected


def recording(received):
    """A substitute technique: it records what it was given and links each record's year to its first passage."""
    def ground(passages, fields, schema, chat, *, record, counter, record_context, proofs, skip_paths, on_batch=None):
        received.append({"record": record, "passages": [p.id for p in passages], "counter": counter,
                         "record_context": record_context})
        first = passages[0]
        return [Link(("records", record, "year"), first.id, first.page, first.bbox_pt, False, "substitute")], [], []
    return ground


def test_a_substituted_technique_grounds_the_articles_one_root_where_its_value_is_without_run_changes(monkeypatch):
    source = passages(["Hill and Brook " + "context " * 3000, "methods " * 3000, "Results: Hill 1827. Brook 1828."])
    monkeypatch.setattr(run, "load", lambda _: evidence(source))
    chosen, received = [], []
    monkeypatch.setattr(grounding, "technique", lambda choice: chosen.append(choice) or recording(received))

    def reason(system, user, schema):
        raise AssertionError("no inventory, and the substitute replaces every grounding call")

    def fields(system, user, schema):
        return {"title": None} if "title" in schema["properties"] else {"year": 1827}
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8192, "grounding": "quoted"}})
    result = run.extract(None, request, Router(CountingChat(fields), CountingChat(reason)),
                         counter={role: WordCounter() for role in ("fields", "reasoning")})
    contexts = [[*context["overlap"], *context["primary"]] for context in result["contexts"]]
    assert chosen == ["quoted"] and len(contexts) >= 2 and len(result["records"]) == 1
    # Every context returned the year; it is checked first where the source prints it, and its support ends the search.
    assert [(item["record"], item["passages"]) for item in received] == [
        (0, next(group for group in contexts if "p1_s2" in group))]
    assert all(item["counter"] is not None and item["record_context"] for item in received)
    assert not any(call["stage"] == "grounding" for call in result["calls"])
    assert [(link["path"], link["linked_by"]) for link in result["evidence"]] == [
        (["records", 0, "year"], "substitute")]
    assert ["records", 0, "year"] not in result["ungrounded"]




# A unique text hit is a candidate location, not field evidence (overfitting audit O5): the reference technique sends
# every claim, uniquely found or not, to the model with its field and the record's fields.

BIOGRAPHY = Schema(recordDescription="One biography.", schemaNodes=[
    {"id": "n", "name": "name", "type": "string"}, {"id": "b", "name": "birth_year", "type": "integer"}])
ADA = Passage("p1_s0", 1, 0, "Ada was born in 1815. This catalogue was published in 1843.", "text",
              (0, 0, 100, 100), "block")


def test_a_number_found_once_under_the_wrong_field_is_verified_and_stays_unsupported():
    """The audit's probe: 1843 occurs once, but as the catalogue's publication year, not Ada's birth year."""
    chat = FakeChat(lambda system, user, schema: {"C1": "NONE", "C2": "NONE"})
    links, calls, issues = grounding.semantic([ADA], {"name": "Ada", "birth_year": 1843}, BIOGRAPHY, chat,
                                              record=0, counter=FixedCounter())
    assert links == [] and issues == []
    assert [call.stage for call in calls] == ["grounding"] and len(chat.calls) == 1
    user = chat.calls[0]["user"]
    assert "C2 (birth_year): 1843" in user
    assert 'Record fields (lists are shown per claim): {"name": "Ada", "birth_year": 1843}' in user
    assert chat.calls[0]["schema"]["properties"]["C2"]["enum"] == ["E1", "NONE"]


def test_a_number_found_once_in_another_records_text_is_verified_and_stays_unsupported():
    """Two entries share one passage; record 0 claims the year printed for entry 32."""
    shared = Passage("p1_s0", 1, 0, "31. Hjortlund sogn, 1827. 32. Vester Vedsted, 1830.", "text",
                     (0, 0, 100, 100), "block")
    chat = FakeChat(lambda system, user, schema: {"C1": "E1", "C2": "E1", "C3": "NONE"})
    links, calls, issues = grounding.semantic([shared], {"entry_no": "31", "site": "Hjortlund sogn", "year": 1830},
                                              SCHEMA, chat, record=0, counter=FixedCounter())
    assert [(link.path, link.linked_by) for link in links] == [
        (("records", 0, "entry_no"), "model"), (("records", 0, "site"), "model")]
    assert issues == [] and len(calls) == len(chat.calls) == 1
    user = chat.calls[0]["user"]
    assert "C3 (year): 1830" in user
    assert ('Record fields (lists are shown per claim): {"entry_no": "31", "site": "Hjortlund sogn", "year": 1830}'
            in user)


def test_a_correct_unique_claim_links_only_after_the_model_attests_it():
    chat = FakeChat(lambda system, user, schema: {"C1": "E1", "C2": "E1"})
    links, calls, issues = grounding.semantic([ADA], {"name": "Ada", "birth_year": 1815}, BIOGRAPHY, chat, record=0,
                                              counter=FixedCounter())
    assert len(chat.calls) == 1 and issues == [] and [call.stage for call in calls] == ["grounding"]
    birth = {link.path: link for link in links}[("records", 0, "birth_year")]
    assert (birth.segment, birth.linked_by, birth.verbatim) == ("p1_s0", "model", True)
    assert "lexical" not in {link.linked_by for link in links}

@pytest.mark.parametrize("footer_label", ["PageFooter", "Text", None])
def test_article_locates_each_complete_section_from_its_own_repeated_opening(footer_label):
    opening = "The modules follow:"
    first_body = "The reader stores the inputs. The printer writes the results."
    before_break, after_break = "The index records the number of items in", "each line. The editor removes duplicates."
    footer = replace(passages(["Journal Volume 15"], 1)[0], id="p1_s4", index=4, label=footer_label or "PageFooter")
    source = [
        *passages([opening, first_body, opening, before_break], 1),
        *([footer] if footer_label else []),
        *passages([after_break], 2),
    ]
    values = {"first": f"{opening} {first_body}", "second": f"{opening} {before_break} {after_break}"}
    schema = Schema(recordDescription="Two sections.", schemaNodes=[
        {"id": key, "name": key, "type": "string"} for key in values])
    batches = []
    result = assembly.ground_records([(source, values)], schema,
        CountingChat(lambda *_: {"C1": "E1", "C2": "E3"}), counter=WordCounter(), method=ArticleOptions(),
        identities=[{"label": "Document", "identity": {}}], contexts=[Context(tuple(source[:4]))],
        value_contexts=[[Context(tuple(source))]], origins=[value_origins([values], values)],
        withheld=[] if footer_label else [replace(footer, status="failed")], on_batch=batches.extend)

    assert not result.issues
    assert batches == result.links
    first, second = result.links
    assert first.segment == "p1_s0" and first.verbatim
    assert first.location == {
        "spans": [{"segment": segment, "start": 0, "end": len(text)}
                  for segment, text in [("p1_s0", opening), ("p1_s1", first_body)]],
        "raw": f"{opening}\n{first_body}",
    }
    assert second.segment == "p1_s2"
    if footer_label == "PageFooter":
        assert second.verbatim
        assert second.location == {
            "spans": [{"segment": segment, "start": 0, "end": len(text)}
                      for segment, text in [("p1_s2", opening), ("p1_s3", before_break), ("p2_s0", after_break)]],
            "raw": f"{opening}\n{before_break}\n{after_break}",
        }
    else:
        assert not second.verbatim and second.location is None


@pytest.mark.parametrize(("texts", "value", "anchors"), [
    (["A B", "A B A B", "A B", "A different section."], "A B A B A B", [1, 3]),
    (["Alpha", "Alpha" + " " * 34, "Alpha", "Alpha", "Stop"], "Alpha Alpha Alpha", [2]),
])
def test_article_continuation_does_not_replace_the_chosen_placement_or_resolve_ambiguity(texts, value, anchors):
    source = passages(texts)
    indexes = {passage.id: index for index, passage in enumerate(source)}
    for index in anchors:
        anchor = source[index]
        link = Link(("records", 0, "section"), anchor.id, anchor.page, anchor.bbox_pt, False, "model")
        assert grounding.locate_continued_links([link], {link.path: value}, source, indexes) == [link]


@pytest.mark.parametrize("method, label, quote, verbatim", [
    ("spans", "E1", None, False),
    ("spans", "E2", None, True),
    ("quoted", "E1", "Unrelated context.", False),
    ("quoted", "E1", "Exact opening", True),
    ("quoted", "E1", "Repeated notes.", False),
])
def test_article_continuation_respects_the_verifiers_selected_range(method, label, quote, verbatim):
    opening = "Unrelated context. " + "Repeated notes. " * 40 + "Exact opening"
    source = [*passages([opening]), *passages(["continued here."], 2)]
    fields = {"section": "Exact opening continued here."}
    schema = Schema(recordDescription="A section.", schemaNodes=[{"id": "s", "name": "section", "type": "string"}])
    reply = {"label": label, "attribution": True}
    if quote:
        reply["quote"] = quote
    context = Context(tuple(source))
    batches = []
    result = assembly.ground_records([(source, fields)], schema, CountingChat(lambda *_: {"C1": reply}),
        counter=WordCounter(), method=ArticleOptions(grounding=method), identities=[{"label": "Document", "identity": {}}],
        contexts=[context], value_contexts=[[context]], origins=[value_origins([fields], fields)], on_batch=batches.extend)

    assert not result.issues and batches == result.links
    [link] = result.links
    assert link.segment == "p1_s0" and link.verbatim is verbatim
    if verbatim:
        assert link.location["raw"] == "Exact opening\ncontinued here."
    else:
        assert link.location is None


def test_article_continuation_does_not_skip_a_page_with_only_furniture():
    header = replace(passages(["Journal"], 2)[0], label="PageHeader")
    source = [*passages(["Alpha"], 1), header, *passages(["Beta"], 3)]
    anchor = source[0]
    link = Link(("records", 0, "section"), anchor.id, anchor.page, anchor.bbox_pt, False, "model")
    positions = {passage.id: index for index, passage in enumerate(source)}
    assert grounding.locate_continued_links([link], {link.path: "Alpha Beta"}, source, positions) == [link]


@pytest.mark.parametrize("footer", [
    "running", "different", "body", "retained", "ambiguous", "numeric_issue", "already_labelled",
])
def test_article_continues_across_split_running_footer_like_the_footer_on_a_neighbour(footer):
    opening = "The inventory describes how the collection is stored."
    middle = "The index records every object in the archive."
    note = "1 Here an object can also be a fragment."
    ending = "The catalogue will be checked again next year."
    journal = "Archive Reports"
    issue_lines = ["Summer 1988", "Volume Eight", "Number Two"]
    if footer == "numeric_issue":
        issue_lines = ["1988", "/", "08"]
    issue = "\n".join(issue_lines)
    source = [
        replace(passages([opening], 2)[0], page_height_pt=800),
        Passage("p2_s1", 2, 1, middle, "Text", (55, 550, 290, 680), "block", page_height_pt=800),
        Passage("p2_s2", 2, 2, note, "Footnote", (55, 720, 210, 730), "block", page_height_pt=800),
    ]
    furniture = [
        (journal, "SectionHeader", (310, 724, 370, 762)),
        ("Spring 1988" if footer == "different" else issue_lines[0], "Text", (430, 727, 489, 732)),
        (issue_lines[1], "Text", (430, 738, 479, 743)),
        (issue_lines[2], "Text", (430, 749, 475, 754)),
    ]
    for index, (text, label, bbox) in enumerate(furniture, 3):
        if footer == "body":
            bbox = (bbox[0], bbox[1] - 100, bbox[2], bbox[3] - 100)
        source.append(Passage(f"p2_s{index}", 2, index, text, label, bbox, "block", page_height_pt=800))
    if footer in ("ambiguous", "already_labelled"):
        label = "PageFooter" if footer == "already_labelled" else "Text"
        source.append(Passage("p2_s7", 2, 7, journal, label, (311, 761, 369, 770), "block", page_height_pt=800))
    continuation = replace(passages([ending], 3)[0], page_height_pt=800)
    source.extend([
        continuation,
        Passage("p3_s1", 3, 1, journal, "PageFooter", (315, 735, 375, 774), "block", page_height_pt=800),
        Passage("p3_s2", 3, 2, issue, "PageFooter", (435, 738, 494, 765), "block", page_height_pt=800),
    ])
    included = [*source[:3], *(source[3:7] if footer == "retained" else []), continuation]
    values = {"section": " ".join(p.text for p in included)}
    schema = Schema(recordDescription="A section.", schemaNodes=[{"id": "s", "name": "section", "type": "string"}])
    context = Context(tuple(source))
    batches = []
    result = assembly.ground_records([(source, values)], schema,
        CountingChat(lambda *_: {"C1": "E1"}), counter=WordCounter(), method=ArticleOptions(),
        identities=[{"label": "Document", "identity": {}}], contexts=[context], value_contexts=[[context]],
        origins=[value_origins([values], values)], on_batch=batches.extend)

    assert not result.issues and batches == result.links
    [link] = result.links
    assert link.segment == "p2_s0"
    if footer in ("running", "retained", "numeric_issue"):
        assert link.verbatim
        assert link.location == {
            "spans": [{"segment": p.id, "start": 0, "end": len(p.text)} for p in included],
            "raw": "\n".join(p.text for p in included),
        }
    else:
        assert not link.verbatim and link.location is None


def test_article_does_not_combine_overlapping_copies_from_different_reference_footers():
    def margin(page, index, text, label, top, bottom):
        return Passage(f"p{page}_s{index}", page, index, text, label, (310, top, 400, bottom), "block",
                       page_height_pt=800)

    anchor = passages(["Alpha"], 2)[0]
    source = [
        margin(1, 0, "Archive Reports", "PageFooter", 720, 745),
        anchor,
        margin(2, 1, "Archive", "Text", 721, 729),
        margin(2, 2, "Reports", "Text", 733, 741),
        margin(2, 3, "Quarterly", "Text", 746, 754),
        *passages(["Beta"], 3),
        margin(3, 1, "Reports Quarterly", "PageFooter", 730, 755),
    ]
    positions = {p.id: index for index, p in enumerate(source)}
    link = Link(("records", 0, "section"), anchor.id, anchor.page, anchor.bbox_pt, False, "model")
    copies = grounding.running_footer_copies(source)
    assert grounding.locate_continued_links([link], {link.path: "Alpha Beta"}, source, positions,
                                            footer_copies=copies) == [link]


def test_article_continuation_locates_repeated_disjoint_continued_printings_and_repeated_quotes():
    source = passages(["Alpha", "Beta. Alpha", "Beta"], 1)
    anchor = source[1]
    link = Link(("records", 0, "section"), anchor.id, anchor.page, anchor.bbox_pt, False, "model")
    positions = {p.id: index for index, p in enumerate(source)}
    [refined] = grounding.locate_continued_links([link], {link.path: "Alpha Beta"}, source, positions)
    assert refined.verbatim is True
    assert refined.location == {
        "spans": [{"segment": "p1_s0", "start": 0, "end": 5}, {"segment": "p1_s1", "start": 0, "end": 4}],
        "alternatives": [[{"segment": "p1_s1", "start": 6, "end": 11}, {"segment": "p1_s2", "start": 0, "end": 4}]],
        "raw": "Alpha\nBeta",
    }
    # A repeated quote in `proofs` locates every matching occurrence in `_proof_range` rather than returning None.
    repeated_anchor = passages(["Note: Alpha", "Beta. Note: Alpha", "Beta"], 1)
    rep_pos = {p.id: index for index, p in enumerate(repeated_anchor)}
    rep_link = Link(("records", 0, "section"), repeated_anchor[1].id, repeated_anchor[1].page,
                    repeated_anchor[1].bbox_pt, False, "model")
    proofs = [{"path": ["records", 0, "section"], "segment": repeated_anchor[1].id, "quote": "Note:"}]
    assert len(grounding._proof_range(proofs[0], repeated_anchor[1])) == 1
    assert grounding._proof_range({"segment": "p1_s0", "quote": "X"}, passages(["X and X"], 1)[0]) == [(0, 1), (6, 7)]
    [rep_refined] = grounding.locate_continued_links(
        [rep_link], {rep_link.path: "Note: Alpha Beta"}, repeated_anchor, rep_pos, proofs=proofs)
    assert rep_refined.verbatim is True
    assert rep_refined.location == {
        "spans": [{"segment": "p1_s1", "start": 6, "end": 17}, {"segment": "p1_s2", "start": 0, "end": 4}],
        "raw": "Note: Alpha\nBeta",
    }
