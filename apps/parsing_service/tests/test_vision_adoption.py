"""A new PDF reading and the immutable cut brought forward from its predecessor."""

import pytest

from kei_exp.kie.extract import retained
from kei_exp.kie.extract.schema import Schema


CATALOG = {
    "recordDescription": "Parts",
    "recordScope": "records",
    "schemaNodes": [
        {"id": "code", "name": "code", "type": "string", "recordIdentity": True},
        {"id": "label", "name": "label", "type": "string"},
    ],
}
ARTICLE = {
    "recordDescription": "Parts list",
    "recordScope": "document",
    "schemaNodes": [{"id": "codes", "name": "codes", "type": "array", "itemType": "string"}],
}
IDENTITY = Schema.model_validate(CATALOG).identity_node


def anchor(line, row=0):
    return {"page": 1, "line": line, "row": row}


class Publication:
    """Same as the DBOS final step, with a new lease and no in-memory planning state."""
    attempt = "attempt"

    def __init__(self, schema, scopes, history=None, reprocess=()):
        self.state = {
            "selection": {"id": "new" if history else "old", "schemaTree": schema, "schemaRevisionId": "schema"},
            "source": {"sourceRevisionId": "source", "generation": "source-gen"},
            "generation": 2 if history else 1,
            "recordScopes": dict(enumerate(scopes)),
        }
        self.history = {"snapshot": history, "manifest": {"coverage": {"reprocessValueIds": list(reprocess)}}}

    def call(self, operation, *args):
        if operation == "historical_coverage":
            return self.history
        if operation == "read_latest_snapshot":
            return self.history["snapshot"]
        assert operation == "publish_snapshot"
        self.snapshot = {"id": args[0], "values": args[2], "coverage": args[3]}

    def publish(self, records, *, complete=True, links=(), disagreements=()):
        catalog = self.state["selection"]["schemaTree"]["recordScope"] == "records"
        retained.publish_final(self, {
            "strategy": "catalog" if catalog else "article", "records": records, "evidence": list(links),
            "disagreements": list(disagreements), "incomplete_pages": [] if complete else [2],
            "record_scopes": self.state["recordScopes"], "completeness": {"processing": complete},
        })
        return self.snapshot


@pytest.mark.parametrize("source", ["completed", "desktop", "diagnostics"])
def test_declared_identity_outranks_position_even_after_an_incomplete_read(source):
    old = [anchor(1), anchor(2)]
    cut = Publication(CATALOG, old).publish([{"code": "A-01"}, {"code": "B 02"}], complete=source == "completed")
    if source == "desktop":
        cut["recordScopes"] = {"0": old[0], "1": old[1]}
        cut["coverage"]["diagnostics"] = {}
    if source == "completed":
        assert len(cut["coverage"]["completedScopes"]) == 2
        cut["coverage"]["diagnostics"] = {}
    records = [{"code": "\uff42  02", "label": "blue"}, {"code": "a-01"}, {"code": "A01"}]
    scopes = retained.reconcile_pdf_scopes("source", records, [anchor(1), anchor(8), anchor(2)], cut, IDENTITY)
    assert scopes == [old[1], old[0], anchor(2, 1)]
    assert retained.allocate_catalog_ordinals("source", scopes, cut) == [1, 0, 2]
    assert [ordinal for ordinal, _, _ in retained.catalog_display_units("source", scopes, cut)] == [0, 1, 2]
    box = {"kind": "box", "path": ["records", 0, "label"], "page": 1, "boxes_pt": [[10, 10, 30, 20]]}
    snapshot = Publication(CATALOG, scopes, cut).publish(records, links=[box])
    assert snapshot["coverage"]["historicalProposals"] == {}
    value = next(v for v in snapshot["values"] if v["modelValue"] == "blue")
    assert value["recordId"] == retained.record_identity("source", old[1])
    assert value["path"] == value["evidence"][0]["producer"]["path"] == ["records", 1, "label"]


def test_reopened_identity_allows_correction_but_cannot_steal_a_known_or_anonymous_row():
    old = [anchor(1), anchor(1, 1)]
    cut = Publication(CATALOG, old).publish([{"code": "A"}, {"code": None, "label": "unlabelled"}])
    key = next(v["id"] for v in cut["values"] if v["modelValue"] == "A")

    def read(codes, scopes, reprocess=()):
        return retained.reconcile_pdf_scopes("source", [{"code": code} for code in codes], scopes, cut, IDENTITY,
                                             reprocess=reprocess)

    assert read(["X"], old[:1]) == [anchor(1, 2)]
    assert read(["X"], old[:1], {key}) == [old[0]]
    assert read(["X", None, "A"], [*old, anchor(8)], {key}) == [anchor(1, 2), old[1], old[0]]
    assert read(["X", None, None], [*old, anchor(1, 2)]) == [anchor(1, 3), old[1], anchor(1, 2)]
    assert retained.reconcile_pdf_scopes("source", [{}, {}], old, cut, None) == old


def test_pdf_reread_preserves_shared_list_multiplicity_and_only_adds_unseen_occurrences():
    old = Publication(ARTICLE, ["document"]).publish([{"codes": ["A", "A", "B"]}])
    reread = Publication(ARTICLE, ["document"], old).publish([{"codes": ["B", "A", "A", "A", "C"]}])
    assert reread["values"][0]["modelValue"] == ["A", "A", "B", "A", "C"]
    assert reread["values"][0]["lineage"] == [old["id"] + ":" + old["values"][0]["id"]]
    replaced = Publication(ARTICLE, ["document"], old, [old["values"][0]["id"]]).publish([{"codes": ["A"]}])
    assert replaced["values"][0]["modelValue"] == ["A"]


def test_changing_article_uniqueness_does_not_replace_adopted_occurrences_without_reprocessing():
    unique = {**ARTICLE, "schemaNodes": [dict(ARTICLE["schemaNodes"][0], uniqueItems=True)]}
    old = Publication(ARTICLE, ["document"]).publish([{"codes": ["A", "A"]}])
    reread = Publication(unique, ["document"], old).publish([{"codes": ["A"]}])
    assert not reread["values"]  # Keep the adopted row.
    replaced = Publication(unique, ["document"], old, [old["values"][0]["id"]]).publish([{"codes": ["A"]}])
    assert replaced["values"][0]["modelValue"] == ["A"]
    prefix = Publication(ARTICLE, ["document"]).publish([{"codes": None}], complete=False)
    assert prefix["values"][0]["processing"] == "unprocessed"
    complete = Publication(unique, ["document"], prefix).publish([{"codes": None}])
    assert complete["values"][0]["processing"] == "absent"


def test_article_uniqueness_never_changes_catalog_adoption():
    tree = {**CATALOG, "schemaNodes": [*CATALOG["schemaNodes"], *ARTICLE["schemaNodes"]]}
    unique = {**tree, "schemaNodes": [*CATALOG["schemaNodes"], dict(ARTICLE["schemaNodes"][0], uniqueItems=True)]}
    old = Publication(tree, [anchor(1)]).publish([{"code": "A", "codes": ["red", "red"]}])
    saved = next(v for v in old["values"] if v["fieldId"] == "codes")
    reread = Publication(unique, [anchor(1)], old).publish([{"code": "A", "codes": ["blue"]}])
    assert all(v["id"] != saved["id"] for v in reread["values"])
    assert saved["id"] in reread["coverage"]["historicalProposals"]


@pytest.mark.parametrize("metadata", [False, True])
def test_unique_article_reread_adds_the_other_printings_to_the_adopted_item(metadata):
    node = dict(ARTICLE["schemaNodes"][0], uniqueItems=True)
    if metadata:
        node["valueSource"] = "document"
    tree = {**ARTICLE, "schemaNodes": [node]}

    def box(i, page):
        link = _row_box(["codes", i], page)
        if metadata:
            link["path"] = ["document_values", "codes", i]
        return link

    prefix = Publication(tree, ["document"]).publish([{"codes": ["A"]}], complete=False, links=[box(0, 1)])
    final = Publication(tree, ["document"], prefix).publish(
        [{"codes": ["A", "B"]}], links=[box(0, 1), box(0, 9), box(1, 9)])
    value, = final["values"]
    assert value["modelValue"] == ["A", "B"]
    assert sorted((e["producer"]["path"][-1], e["producer"]["page"]) for e in value["evidence"]) == [
        (0, 1), (0, 9), (1, 9)]


def test_rereading_a_sibling_preserves_a_disagreement_until_explicit_reprocessing():
    scopes = [anchor(1)]
    conflict = {"record": 0, "path": ["label"], "alternatives": [
        {"value": "red", "pages": [1]}, {"value": "blue", "pages": [2]},
    ]}
    cut = Publication(CATALOG, scopes).publish([{"code": "A", "label": None}], disagreements=[conflict])
    label = next(v for v in cut["values"] if v["fieldId"] == "label")
    assert label["disagreement"]
    unchanged = Publication(CATALOG, scopes, cut).publish([{"code": "A", "label": "red"}])
    assert not any(v["id"] == label["id"] for v in unchanged["values"])
    resolved = Publication(CATALOG, scopes, cut, {label["id"]}).publish([{"code": "A", "label": "red"}])
    assert resolved["values"][0]["modelValue"] == "red"
    assert "disagreement" not in resolved["values"][0]


def test_adoption_waits_if_a_continuation_can_still_change_record_identity():
    cut = Publication(CATALOG, [anchor(1), anchor(4)]).publish([{"code": "A"}, {"code": "B"}])
    old_key = next(v["id"] for v in cut["values"] if v["modelValue"] == "A")

    def prefix(code, line, reprocess=()):
        return retained.reconcile_pdf_scopes(
            "source", [{"code": code}], [anchor(line)], cut, IDENTITY, interim=True, reprocess=reprocess,
        )

    assert prefix("a", 9) == [anchor(1)]
    assert prefix("new", 9) == [anchor(9)]
    assert prefix(None, 9) is None  # may acquire B on the next page
    assert prefix("new", 1) is None  # same-line row still reserved by a later chunk
    assert prefix("new", 1, [old_key]) is None  # may still see A
    full = retained.reconcile_pdf_scopes(
        "source", [{"code": "B"}, {"code": "new"}, {"code": "A"}],
        [anchor(9), anchor(1), anchor(12)], cut, IDENTITY, reprocess={old_key},
    )
    assert full == [anchor(4), anchor(1, 1), anchor(1)]


@pytest.mark.parametrize("cut", ["paused", "stopped", "waiting", "last", "out-of-order", "race"])
def test_a_draining_pdf_reader_saves_only_a_stable_prefix(tmp_path, cut):
    import json
    from types import SimpleNamespace

    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.durable import Boundary, CapturePlanner, NeedsCall
    from kei_exp.kie.extract.models import Router
    from kei_exp.kie.passages import Evidence
    from tests.test_vision_engine import _make_multipage_pdf

    class Lease(Publication):
        snapshot = None
        plans = 0

        def call(self, operation, *args):
            if operation == "read_vision_windows":
                return {}
            if operation == "publish_plan":
                if args[1] == "vision-index":
                    return {"digest": "already pinned"}
                self.plans += 1
                if cut == "race" and self.plans == 1:
                    self.state["intent"] = "PAUSE"
                return None if self.state["intent"] != "RUN" else {"digest": "plan"}
            return super().call(operation, *args)

    class Reader(CapturePlanner):
        def vision_fits_budget(self, *args, **kwargs):
            return True

        def complete_vision(self, chat, *, pages, **kwargs):
            if self.pending_page in pages:
                raise NeedsCall() if self.lease.state["intent"] == "RUN" else Boundary()
            code = "Alpha" if pages[0] == 1 else "Beta"
            return {"rawText": json.dumps({"data": {"records": [{"code": code, "label": None}]},
                                           "refs": [["records[0]", pages[0], 1, 1]]})}

    (tmp_path / "input.pdf").write_bytes(_make_multipage_pdf([["Alpha"], [], [], [], ["Beta"]]))
    req = run.ExtractRequest.model_validate({"schema": CATALOG, "options": {"strategy": "catalog"}})
    ev = Evidence(run_id="r", generation="source-gen", digest="d" * 64, source_name="test.pdf",
                  page_count=5, passages=())
    lease = Lease(CATALOG, [])
    lease.state["intent"] = {"waiting": "RUN", "out-of-order": "RUN", "stopped": "STOP", "race": "RUN"}.get(cut, "PAUSE")
    planner = Reader(lease)
    planner.pending_page = {"last": 0, "race": 0, "out-of-order": 1}.get(cut, 5)
    chat = SimpleNamespace(model="fake", complete=lambda **kw: pytest.fail("unexpected provider call"))
    with pytest.raises(NeedsCall if cut in ("waiting", "out-of-order") else Boundary):
        run.dispatch(tmp_path, ev, req, Router(chat, chat, planner), chunks=2)
    if cut == "out-of-order":
        assert lease.snapshot is None
        return
    assert lease.plans == 1
    assert "finalizedAttempt" not in lease.snapshot["coverage"]
    assert not lease.snapshot["coverage"]["processingComplete"]
    assert lease.snapshot["coverage"]["completedScopes"] == {}
    before = {v["id"]: v for v in lease.snapshot["values"]}
    assert [v["modelValue"] for v in before.values() if v["fieldId"] == "code"] == (
        ["Alpha", "Beta"] if cut in ("last", "race") else ["Alpha"]
    )
    assert all(v["processing"] == "unprocessed" for v in before.values() if v["fieldId"] == "label")
    assert all(v["evidence"][0]["producer"]["kind"] == "box" for v in before.values() if v["fieldId"] == "code")
    if cut == "stopped":
        return
    lease.state["intent"] = "RUN"
    planner.pending_page = 0
    full = run.dispatch(tmp_path, ev, req, Router(chat, chat, planner), chunks=2)
    lease.state["recordScopes"] = full["record_scopes"]
    retained.publish_final(lease, full)
    assert lease.snapshot["coverage"]["finalizedAttempt"]["complete"]
    assert before.keys() <= {v["id"] for v in lease.snapshot["values"]}
    assert [v["modelValue"] for v in lease.snapshot["values"] if v["fieldId"] == "code"] == ["Alpha", "Beta"]


def test_pdf_scope_diagnostics_keep_partial_rows_through_successive_adoptions():
    first = Publication(CATALOG, [anchor(1)]).publish([{"code": "A"}], complete=False)
    second = Publication(CATALOG, [anchor(7)], first).publish([{"code": "B"}], complete=False)
    # SQL merges values by ID but replaces the diagnostics object.
    second["values"].extend(first["values"])
    assert second["coverage"]["completedScopes"] == {}
    assert second["coverage"]["diagnostics"]["record_scopes"] == {"0": anchor(1), "1": anchor(7)}
    records = [{"code": "a"}, {"code": "B"}]
    scopes = retained.reconcile_pdf_scopes("source", records, [anchor(3), anchor(4)], second, IDENTITY)
    assert scopes == [anchor(1), anchor(7)]
    assert retained.allocate_catalog_ordinals("source", scopes, second) == [0, 1]


@pytest.mark.parametrize("old_value", ["A", None])
@pytest.mark.parametrize("complete", [True, False])
def test_unselected_pdf_document_field_retains_the_original_or_its_disagreement(old_value, complete):
    tree = {**CATALOG, "schemaNodes": [*CATALOG["schemaNodes"],
            {"id": "meta", "name": "meta", "type": "string", "valueSource": "document"}]}
    alternatives = [{"value": "A", "segments": ["p1"]}, {"value": "B", "segments": ["p2"]}]

    def publish(value, cut=None, reprocess=(), done=True):
        tx = Publication(tree, [], cut, reprocess)
        retained.publish_final(tx, {
            "strategy": "catalog", "records": [], "document_values": {"meta": value},
            "document_disagreements": [{"path": ["meta"], "alternatives": alternatives}] if value is None else [],
            "evidence": [{"kind": "box", "path": ["document_values", "meta"], "page": 1 if value == "A" else 2,
                          "boxes_pt": [[10, 10, 30, 20]]}] if value else [],
            "incomplete_pages": [] if done else [2], "completeness": {"processing": done},
        })
        return tx.snapshot

    cut = publish(old_value)
    old, = cut["values"]
    reread = publish("C", cut, done=complete)
    current = next((v for v in reread["values"] if v["id"] == old["id"]), old)
    assert current["modelValue"] == old_value
    assert current.get("disagreement") == old.get("disagreement")
    assert current["evidence"] == old["evidence"]
    proposal = reread["coverage"]["historicalProposals"][old["id"]]
    assert proposal["conflicts"] == [{"path": [], "historical": old_value, "proposed": "C"}]
    reopened = publish("C", cut, [old["id"]])
    fresh, = reopened["values"]
    assert fresh["modelValue"] == "C" and "disagreement" not in fresh
    assert fresh["evidence"][0]["producer"]["page"] == 2


@pytest.mark.parametrize("pending", [False, True])
def test_failed_window_blocks_later_catalog_rows_until_retry(pending):
    from kei_exp.kie.extract.durable import NeedsCall
    from kei_exp.kie.vision import ModelReply, VisionOptions, index_pdf, run_vision
    from tests.test_vision_engine import _make_multipage_pdf

    doc = index_pdf(_make_multipage_pdf([["A"], ["A"], ["B"]]), ocr_words=False)
    tree = Schema.model_validate(CATALOG)
    opts = VisionOptions(max_pages_per_window=1)

    def read(request, fail):
        if fail and request.pages == (1,):
            return ModelReply("", error="invalid vision reply")
        if fail and pending and request.pages == (3,):
            raise NeedsCall()
        return ModelReply('{"data":{"records":[{"code":"A","label":null}]}}')

    saved = []
    if pending:
        with pytest.raises(NeedsCall):
            run_vision(doc, tree, lambda call: read(call, True), opts, on_prefix=saved.append)
        assert not saved
    else:
        drained = run_vision(doc, tree, lambda call: read(call, True), opts, on_prefix=saved.append, start_page=2)
        assert drained.records == [] and not drained.completeness["processing"]
    retry = run_vision(doc, tree, lambda call: read(call, False), opts, on_prefix=saved.append, start_page=2)
    assert retry.record_scopes == {0: anchor(1)} and len(retry.records) == 1


def test_exhausted_catalog_page_does_not_hide_later_rows_but_an_unpaid_gap_still_does():
    from kei_exp.kie.extract.durable import NeedsCall
    from kei_exp.kie.vision import ModelReply, VisionOptions, index_pdf, run_vision
    from tests.test_vision_engine import _make_multipage_pdf

    doc = index_pdf(_make_multipage_pdf([[str(i)] for i in range(1, 7)]), ocr_words=False)
    options = VisionOptions(max_pages_per_window=1)
    saved = []
    calls = {}

    def read(request):
        if request.window_id not in calls:
            page = request.pages[0]
            if waiting and page == 4:
                raise NeedsCall()
            code = request.window_id
            more = "true" if page == 1 else "false"
            calls[code] = ModelReply('{"data":{"records":[{"code":"' + code + '","label":null}]},"more":' + more + '}')
        return calls[request.window_id]

    def read_all():
        return run_vision(doc, Schema.model_validate(CATALOG), read, options, start_page=6,
                          chunks=2, on_prefix=saved.append)

    waiting = True
    with pytest.raises(NeedsCall):
        read_all()
    assert [row["code"] for row in saved[0].records] == [
        "p1-1:0", "p1-1:1", "p1-1:2", "p1-1:3", "p2-2:0", "p3-3:0",
    ]
    assert saved[0].incomplete_pages == [1, 4, 5, 6]
    waiting = False
    done = read_all()
    assert len(calls) == 9
    assert done.records == saved[0].records + [
        {"code": f"p{i}-{i}:0", "label": None} for i in (4, 5, 6)
    ]
    assert done.incomplete_pages == [1] and not done.completeness["processing"]
    assert done.completeness["read_pages"] == list(range(1, 7))
    assert {"code": "continuation_limit", "pages": [1]} in done.issues
    assert read_all().record_scopes == done.record_scopes and len(calls) == 9


def _label_conflict():
    return {"record": 0, "path": ["label"], "alternatives": [
        {"value": "red", "segments": ["p1"]}, {"value": "blue", "segments": ["p5"]},
    ]}


def _row_box(path, page=1):
    return {"kind": "box", "path": ["records", 0, *path], "page": page, "boxes_pt": [[10, 10, 30, 20]]}


@pytest.mark.parametrize("partial", [False, True])
def test_an_adopted_pdf_prefix_can_develop_a_disagreement_but_a_finished_value_stays_owned(partial):
    scopes = [anchor(1)]
    cut = Publication(CATALOG, scopes).publish([{"code": "A", "label": "red"}], complete=not partial,
                                               links=[_row_box(["label"])])
    original = next(row for row in cut["values"] if row["fieldId"] == "label")
    assert original["grounding"] == ("provisional" if partial else "grounded")
    conflict = _label_conflict()
    later = Publication(CATALOG, scopes, cut).publish([{"code": "a", "label": None}], disagreements=[conflict])
    proposals = later["coverage"]["historicalProposals"]
    if partial:
        row = next(row for row in later["values"] if row["id"] == original["id"])
        assert row["modelValue"] is None and not row["evidence"] and row["processing"] == "saved"
        assert row["disagreement"] == [{"path": [], "alternatives": conflict["alternatives"]}]
        assert row["lineage"] == [cut["id"] + ":" + original["id"]] and not proposals
    else:
        assert not any(row["id"] == original["id"] for row in later["values"])
        assert proposals[original["id"]]["conflicts"] == [{"path": [], "historical": "red", "proposed": "blue"}]


@pytest.mark.parametrize("reread", [[], [{"code": "A", "label": None}]])
def test_an_unprocessed_pdf_field_is_absent_only_after_a_complete_reread(reread):
    scopes = [anchor(1)]
    cut = Publication(CATALOG, scopes).publish([{"code": "A", "label": None}], complete=False)
    old = next(row for row in cut["values"] if row["fieldId"] == "label")
    assert old["processing"] == "unprocessed" and old["grounding"] == "provisional"
    for complete in (False, True):
        new = Publication(CATALOG, scopes[:len(reread)], cut).publish(reread, complete=complete)
        values = {row["id"]: row for row in [*cut["values"], *new["values"]]}
        assert values[old["id"]]["processing"] == ("absent" if complete else "unprocessed")
        assert values[old["id"]]["grounding"] == ("ungrounded" if complete else "provisional")
        assert new["coverage"]["finalizedAttempt"]["complete"] is complete


def test_a_partial_catalog_list_adopts_the_missing_occurrences_and_their_boxes():
    tree = {**CATALOG, "schemaNodes": [*CATALOG["schemaNodes"], *ARTICLE["schemaNodes"]]}
    scopes = [anchor(1)]
    cut = Publication(tree, scopes).publish([{"code": "A", "codes": ["red"]}], complete=False,
                                             links=[_row_box(["codes", 0])])
    full = Publication(tree, scopes, cut).publish(
        [{"code": "a", "codes": ["red", "red", "blue"]}],
        links=[_row_box(["codes", i], 5) for i in range(3)],
    )
    row = next(row for row in full["values"] if row["fieldId"] == "codes")
    assert row["modelValue"] == ["red", "red", "blue"] and not full["coverage"]["historicalProposals"]
    assert row["grounding"] == "ungrounded" and row["processing"] == "saved"
    assert [(e["producer"]["path"][-1], e["producer"]["page"]) for e in row["evidence"]] == [(0, 1), (1, 5), (2, 5)]


@pytest.mark.parametrize("partial", [False, True])
def test_pdf_adoption_compares_free_text_like_window_merge_and_preserves_the_original(partial):
    tree = {**CATALOG, "schemaNodes": [
        *CATALOG["schemaNodes"], *ARTICLE["schemaNodes"],
        {"id": "copy", "name": "copy", "type": "verbatim-string"},
        {"id": "items", "name": "items", "type": "array", "children": [
            {"id": "tag", "name": "tag", "type": "string"},
            {"id": "level", "name": "level", "type": "string", "allowedValues": ["a", "A"]},
        ]},
    ]}
    scopes = [anchor(1)]
    old = {"code": "A", "label": "Red Blue", "copy": "Exact", "codes": ["Red", "Red"],
           "items": [{"tag": "Ice", "level": "a"}]}
    fresh = {"code": "a", "label": " RED   blue ", "copy": "exact", "codes": ["red", "RED"],
             "items": [{"tag": "ICE", "level": "a"}]}
    cut = Publication(tree, scopes).publish([old], complete=not partial, links=[_row_box(["label"])])
    rows = {r["fieldId"]: r for r in cut["values"]}
    full = Publication(tree, scopes, cut).publish([fresh])
    assert set(full["coverage"]["historicalProposals"]) == {rows["copy"]["id"]}
    current = {r["fieldId"]: r for r in [*cut["values"], *full["values"]]}
    assert {k: v["modelValue"] for k, v in current.items()} == old
    assert current["label"]["evidence"] == rows["label"]["evidence"]
    different = Publication(tree, scopes, cut).publish([{**fresh, "items": [{"tag": "Ice", "level": "A"}]}])
    if partial:
        row = next(r for r in different["values"] if r["fieldId"] == "items")
        assert [item["level"] for item in row["modelValue"]] == ["a", "A"]
    else:
        assert rows["items"]["id"] in different["coverage"]["historicalProposals"]


def test_nested_disagreement_reopens_only_provisional_leaf_and_keeps_sibling_box():
    tree = {**CATALOG, "schemaNodes": [CATALOG["schemaNodes"][0], {
        "id": "info", "name": "about", "type": "object", "children": [
            CATALOG["schemaNodes"][1], {"id": "size", "name": "size", "type": "integer"},
        ],
    }]}
    scopes = [anchor(1)]
    conflict = {**_label_conflict(), "path": ["info", "label"]}
    for partial in (True, False):
        cut = Publication(tree, scopes).publish(
            [{"code": "A", "about": {"label": "RED", "size": 42}}], complete=not partial,
            links=[_row_box(["about", name]) for name in ("label", "size")],
        )
        old = next(r for r in cut["values"] if r["fieldId"] == "info")
        full = Publication(tree, scopes, cut).publish(
            [{"code": "A", "about": {"label": None, "size": 42}}], disagreements=[conflict])
        if partial:
            row = next(r for r in full["values"] if r["fieldId"] == "info")
            assert row["modelValue"] == {"label": None, "size": 42}
            assert [e["producer"]["path"][-1] for e in row["evidence"]] == ["size"]
            assert row["disagreement"] == [{"path": ["label"], "alternatives": conflict["alternatives"]}]
            assert not full["coverage"]["historicalProposals"]
        else:
            assert full["coverage"]["historicalProposals"][old["id"]]["conflicts"] == [
                {"path": ["label"], "historical": "RED", "proposed": "blue"}]
