"""Fixed-source comparisons of inherited readings and the effects actually retained by the Catalog."""
import gzip
import json
import sys

import pytest

from experiments.extraction import inherited_verification_eval as evaluation
from kei_exp.kie.extract import unified
from kei_exp.kie.extract.schema import Node
from tests.test_record_evidence import ALONE, SHARED, heading_group
from tests.test_unified_catalog import candidate

TEXT = Node(id="place", name="place", type="string")


@pytest.mark.parametrize("a,b", [
    ("the jail at Oakridge", "Oakridge"), ("Parish Jail of Oakridge", "Oakridge"), ("County of Kent", "Kent"),
    ("District Eldora", "Eldora"), ("Group North", "North"), ("Oakridge (North Region)", "Oakridge"),
    ("Élan–d’Or", "elan-d'or"), ("  ((Élan)) ", "[elan]."), ("GROUP   NORTH.", "group north"),
    ("Valen 12", "Ward of Valen 12")])
@pytest.mark.parametrize("kind", ["string", "verbatim-string"])
def test_symmetric_controlled_agreement(a, b, kind):
    node = TEXT.model_copy(update={"type": kind})
    for left, right in ((a, b), (b, a)):
        assert not unified.exact_reading_agrees(left, right, node)
        assert unified.inherited_reading_agrees(left, right, node)
        assert unified.inherited_reading_agrees(left, right, node, heading_text=f"{a} / {b}")


@pytest.mark.parametrize("a,b", [
    ("New York", "York"), ("East River", "River"), ("North Haven", "Haven"), ("Saint Veyra", "Veyra"),
    ("St-Veyra", "Veyra"), ("District Alpha", "District"), ("Oakridge, Pinewood", "Oakridge"),
    ("Pine, Oakridge", "Oakridge"), ("not Oakridge", "Oakridge"), ("formerly Oakridge", "Oakridge"),
    ("ci-devant Oakridge", "Oakridge"), ("non- Oakridge", "Oakridge"), ("ehem. Oakridge", "Oakridge"),
    ("Ward ou Oakridge", "Oakridge"), ("Pine & Oakridge", "Oakridge"), ("District Ab", "Ab"),
    ("this is the ward of Oakridge", "Oakridge"), ("Section 1", "Section"), ("Section 12", "Section 1"),
    ("Oakridge (Ward 2)", "Oakridge"), ("Oakridge (Outer (Ward))", "Oakridge"),
    ("Oakridge (Ward", "Oakridge"), ("Oakridge (Ward))", "Oakridge"), ("Oakridge ()", "Oakridge"),
    ("!!!", "???")])
def test_identity_changes_and_unsafe_qualifiers_fail_in_both_directions(a, b):
    for left, right in ((a, b), (b, a)):
        assert not unified.inherited_reading_agrees(left, right, TEXT, heading_text=f"{a} / {b}")


def test_qualifier_requires_a_bounded_occurrence_in_admitted_source():
    agrees = lambda heading: unified.inherited_reading_agrees("Oakridge", "District Oakridge", TEXT, heading_text=heading)
    assert not agrees("") and not agrees("Otherdistrict Oakridge") and not agrees("District Oakridgevale")
    assert agrees("District Oakridgevale / DISTRICT OÁKRIDGE.")
    assert not unified.inherited_reading_agrees("Oakridge", "Oakridge (Highland)", TEXT, heading_text="Oakridge")
    assert unified.inherited_reading_agrees("Oakridge", "Oakridge (Highland)", TEXT,
                                           heading_text="Oakridge (Highland), inventory")


@pytest.mark.parametrize("kind,a,b,expected", [
    ("number", "1.20", 1.2, True), ("integer", "17", 17, True), ("integer", 17, 18, False),
    ("boolean", True, 1, False), ("integer", 1, True, False), ("boolean", False, False, True),
    ("date", "2130-05-01", "2130-5-1", False), ("string", None, None, False),
    ("number", float("inf"), float("inf"), False)])
def test_typed_contracts(kind, a, b, expected):
    node = TEXT.model_copy(update={"type": kind})
    for agrees in (unified.exact_reading_agrees, unified.inherited_reading_agrees):
        assert agrees(a, b, node) is expected


def test_allowed_labels_stay_strict_even_if_both_labels_are_valid():
    node = Node(id="place", name="place", type="string", allowedValues=["District Eldora", "Eldora"])
    for agrees in (unified.exact_reading_agrees, unified.inherited_reading_agrees):
        assert not agrees("District Eldora", "Eldora", node)
        assert not agrees("eldora", "eldora", node)
        assert agrees("Eldora", "Eldora", node)


def test_mixed_group_renders_only_candidates_and_preserves_distinct_context_boundaries(monkeypatch):
    north = candidate("Group North", "Group North")
    text = "Group North\n1. First.\n2. Region West.\n3. Unassigned.\nGroup South\n4. Last.\n5. Trailing."
    calls = []
    def answer(system, user, schema):
        assert system.startswith(SHARED) and list(schema["properties"]) == ["R1", "R2"]
        blocks = ["### RECORD R1\n1.", "### CONTEXT RECORD", "2. Region West.\n### END CONTEXT RECORD",
                  "3. Unassigned.\n### END CONTEXT RECORD", "Group South", "### RECORD R2\n4."]
        assert [user.index(b) for b in blocks] == sorted(user.index(b) for b in blocks)
        assert user.count("### CONTEXT RECORD") == 2 and "5. Trailing" not in user
        calls.append(user)
        return {"R1": "North", "R2": "South"}
    run, entries = heading_group(monkeypatch, text, [north, candidate("West", "Region West"), None, north, None], answer)
    before = run.entry(0, entries[0], verify=False)
    assert before.found[0].reason == "verification_pending" and not calls
    works = [run.entry(i, entry) for i, entry in enumerate(entries)]
    assert len(calls) == 1
    assert [w.record["region"] for w in works] == ["Group North", "West", None, None, None]
    assert works[0].found[0].verified and not works[1].found[0].verified
    assert works[0].inherited_paths == frozenset({("region",)}) and not works[1].inherited_paths
    works[0].found[0].spans.clear()
    assert run.entry(0, entries[0]).found[0].spans


def test_lazy_preparation_preserves_capture_identity_and_entry_accounting(monkeypatch):
    north = candidate("North", "Group North")
    run, entries = heading_group(monkeypatch, "Group North\n1. First.\n2. Next.", [north, north],
                                 lambda *_: {"R1": "North", "R2": "North"})
    run.pages["p1_s0"] = 4
    for i, entry in enumerate(entries):
        entry["id"] = f"entry-{i}"
    seen = []
    read = run._read

    def counted(stage, number, units, system, schema, marker, heading, out, **kwargs):
        seen.append((number, out.unit, out.page))
        out.calls.append(unified.Call(stage, number, 80, 10, 0, "stop", True))
        out.windows += 1
        return read(stage, number, units, system, schema, marker, heading, out, **kwargs)
    monkeypatch.setattr(run, "_read", counted)
    first = run.entry(0, entries[0], verify=False)
    first.calls.clear()
    verified = [run.entry(i, entry) for i, entry in enumerate(entries)]
    assert seen == [(i, f"{entry['id']}#{unified.digest(entry['ranges'])[:16]}", 4)
                    for i, entry in enumerate(entries)]
    assert all(w.windows == 1 and len(w.calls) == 1 and w.calls[0].stage == "entry" for w in verified)
    assert all(w.found[0].verified and len(w.shared) == 1 for w in verified)


def test_single_target_sees_intervening_heading_but_only_admitted_heading_can_license_expansion(monkeypatch):
    def answer(system, user, schema):
        assert system.startswith(ALONE) and list(schema["properties"]) == ["C1"]
        assert "District Eldora" in user
        return {"C1": "District Eldora"}
    run, entries = heading_group(monkeypatch, "Eldora\n1. Local West.\nDistrict Eldora\n2. Next.",
                                 [candidate("West", "Local West"), candidate("Eldora", "Eldora")], answer)
    work = run.entry(1, entries[1])
    assert work.found[0].reason == "verification_rejected" and not work.shared


def test_durable_preparation_saves_independent_local_and_waits_for_missing_siblings(monkeypatch):
    from tests.test_durable_entry_reuse import Attempt, unified_request
    from tests.test_unified_catalog import evidence

    schema = {"recordDescription": "One numbered entry", "schemaNodes": [TEXT.model_dump(exclude_none=True)]}
    source = evidence("Kreis Velora\n1. Local West.\n2. Second.\n3. Third.")
    attempt = Attempt(monkeypatch, unified_request(schema=schema), source, chunks=1)
    original = attempt.chat.script
    original.entry_fields = lambda body, *_: {"place": candidate("West", "Local West") if "Local West" in body
                                               else candidate("Velora", "Kreis Velora")}
    def answer(system, user, schema):
        if system.startswith(SHARED):
            assert list(schema["properties"]) == ["R1", "R2"]
            assert "1. Local West.\n### END CONTEXT RECORD" in user
            return dict.fromkeys(schema["properties"], "Velora")
        return original(system, user, schema)
    attempt.chat.script = answer
    for _ in range(20):
        attempt.plan()
        if attempt.trace[-1]["pending"] and all(stage == "entry" for _, stage in attempt.trace[-1]["pending"]):
            break
        attempt.step()
    assert len(attempt.trace[-1]["pending"]) == 3
    attempt.step()
    attempt.plan()
    assert attempt.lease.publications and all(stage == "entry" for _, stage in attempt.trace[-1]["pending"])
    result = attempt.finish()
    assert result["records"] == [{"place": "West"}, {"place": "Velora"}, {"place": "Velora"}]
    assert [c["stage"] for c in result["calls"]].count("verification") == 1


def test_synthetic_rows_metrics_and_cli(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["eval", "--out-dir", str(tmp_path)])
    evaluation.main()
    printed = capsys.readouterr().out
    for dataset, expected in (("synthetic_regime_c", (12, 7, 0, 1, 2)),
                              ("synthetic_validation_5_catalogs", (5, 10, 10, 0, 0))):
        rows = [json.loads(line) for line in (tmp_path / f"{dataset}.jsonl").read_text().splitlines()]
        summary = json.loads((tmp_path / f"{dataset}_summary.json").read_text())
        assert summary == evaluation.summarize(rows)
        assert len({r["case_id"] for r in rows}) == len(rows) and dataset in printed
        assert all(set(r) == {"case_id", "dataset", "catalog_id", "original", "source", "verifier_decision",
                               "final_effect"} for r in rows)
        old, new = (summary[mode] for mode in evaluation.CONTRACTS)
        caught, lost, local, inherited, ignored = expected
        assert old["errori_intercettati"] == new["errori_intercettati"] == caught
        assert (old["valori_corretti_persi"], new["valori_corretti_persi"]) == (lost, 0)
        assert (old["verdetti_ignorati"], new["verdetti_ignorati"]) == (ignored, 0)
        assert old["errori_rimasti"] == new["errori_rimasti"]
        assert new["errori_rimasti"]["local_remaining"] == local
        assert new["errori_rimasti"]["inherited_remaining"] == inherited
        assert new["errori_rimasti"]["total_remaining"] == local + inherited
        if dataset == "synthetic_validation_5_catalogs":
            assert (summary["catalogs"], summary["local_fields"], summary["inherited_heading_changes"]) == (5, 100, 20)


def test_external_jsonl_scores_only_gold_and_preserves_the_original_reading(tmp_path, monkeypatch):
    path = tmp_path / "decisions.jsonl"
    base = dict(unified_defaults=12, extraction_id="run", capture_id="read", field_path="place", field_type="string",
                entry_quote="District Eldora", entry_value="District Eldora", verdict_raw="Eldora", record_text="Item.",
                call_mode="shared_inherited_value_only", context_text="District Eldora", verification_batch_size=3)
    records = [dict(observed=dict(base, record_index=i, decision_id=f"d{i}", verification_label_local=f"R{i+1}",
                                  final_effect="not_applied_already_lexical" if i == 1 else "rejected_field_empty"),
                    interpretation=dict(reviewed=i == 0, expected_value="District Eldora", evaluation_source="audit"))
               for i in range(3)]
    path.write_text("\n".join(json.dumps(r) for r in [*records, dict(observed={"unified_defaults": 11})]))
    monkeypatch.setattr(sys, "argv", ["eval", "--regime-c-jsonl", str(path), "--out-dir", str(tmp_path)])
    evaluation.main()
    rows = [json.loads(line) for line in (tmp_path / "regime_c_replay.jsonl").read_text().splitlines()]
    assert len(rows) == 3
    assert rows[2]["verifier_decision"]["proposed"]["label_asked"] == "R2"
    assert rows[1]["verifier_decision"]["current_exact"]["reading"] == "Eldora"
    assert rows[1]["verifier_decision"]["proposed"]["reading"] is None
    assert rows[0]["final_effect"]["proposed"]["final_value"] == "District Eldora"
    summary = evaluation.summarize(rows)
    assert summary == json.loads((tmp_path / "regime_c_summary.json").read_text())
    assert summary["unreviewed"] == 2 and summary["current_exact"]["valori_corretti_persi"] == 1


def test_live_sample_joins_selection_record_window_and_nested_scalar_and_excludes_retired_execution(tmp_path, monkeypatch):
    db = {k: [] for k in ("sourceDocuments", "extractions", "plans", "captures", "inputs", "checkpoints", "snapshots_latest")}
    for d, version in enumerate((12, 12, 11)):
        doc, eid = f"doc{d}", f"run{d}"
        db["sourceDocuments"].append(dict(id=doc, originalName=doc))
        db["extractions"].append(dict(id=eid, sourceDocumentId=doc, requestedSettings={"unified": {"defaults": 12}}))
        db["plans"].append(dict(extractionId=eid, manifest=dict(selectionId="sel", execution={"method": {"defaults": version}})))
        values = []
        for i in range(8):
            cid, value = f"{eid}-{i}", i+12
            root = ["records", i, "items"]
            node = dict(id="items", name="items", type="array", children=[dict(id="age", name="age", type="integer",
                                                                               description="Printed age")])
            values.append(dict(node=node, path=root, modelValue=[{"age": value}], evidence=[dict(producer=dict(
                linked_by="lexical", path=[*root, 0, "age"], raw=str(value)))]))
            db["captures"].append(dict(id=cid, selectionId="sel", extractionId=eid, descriptor={"stage": "entry"}))
            body = dict(record=i, user=f"### CONTEXT\nPrevious\n### RECORD\nItem {i}. Age {value}.\n### END RECORD")
            db["inputs"].append(dict(id=cid, request={"body": body}))
            db["checkpoints"].append(dict(id=cid, output={"parsed": {"items": [{"age": dict(value=value, quote=f"Age {value}")}]}}))
        db["snapshots_latest"].append(dict(extractionId=eid, values=values, selectionId="sel"))
    path = tmp_path / "db.gz"
    with gzip.open(path, "wt") as f:
        json.dump({"live": db, "backup": {}}, f)
    rows, summary = evaluation.sample_live_local(path, 6, 42)
    monkeypatch.setattr(sys, "argv", ["eval", "--live-db-gz", str(path), "--local-sample-size", "6",
                                     "--seed", "42", "--out-dir", str(tmp_path)])
    evaluation.main()
    assert rows == [json.loads(line) for line in (tmp_path / "live_local_sample_6.jsonl").read_text().splitlines()]
    assert summary == json.loads((tmp_path / "live_local_summary.json").read_text())
    assert rows != evaluation.sample_live_local(path, 6, 99)[0]
    assert summary["eligible_values"] == 16 and summary["by_document"] == {"doc0": 3, "doc1": 3}
    for r in rows:
        assert r["quote"] == f"Age {r['modelValue']}" and r["quote"] in r["record_text"]
        assert r["raw"] == str(r["modelValue"]) and r["field_description"] == "Printed age"


def test_cross_run_recoveries_preserve_reviews_and_count_record_slots(tmp_path):
    base = dict(unified_defaults=12, document_sha256="catalog", capture_id="one", field_path="place",
                field_type="string", entry_value="District Eldora", entry_quote="District Eldora",
                verdict_raw="Eldora", record_index=4, record_text="1. Vessel.", verification_label_local="C1")
    rows = []
    for case, key, reviewed, link in [
        ("direct", "key-a", True, None), ("linked", "key-b", False, "direct"), ("same-key", "key-a", False, None),
    ]:
        rows.append(dict(observed=dict(base, decision_id=case, extraction_id=case, cross_run_key=key,
                                       is_unique_cross_run=reviewed),
                         interpretation=dict(reviewed=reviewed, cross_run_reviewed_decision_id=link,
                                             audit_classification="valore_corretto_scartato_o_sospeso" if reviewed else None)))
    path = tmp_path / "synthetic.jsonl"
    path.write_text("\n".join(map(json.dumps, rows)))
    cases = evaluation.replay_regime_c(path)
    assert cases[1]["source"]["cross_run_key"] == "key-b"
    assert cases[1]["source"]["is_unique_cross_run"] is False
    assert cases[1]["source"]["cross_run_reviewed_decision_id"] == "direct"
    expected = dict(total_newly_accepted=3, directly_reviewed=1, cross_run_duplicates=2,
                    unjudged=0, distinct_cross_run_keys=2, distinct_record_slots=1)
    assert evaluation.summarize(cases)["reconciliation"] == expected
    # An unreviewed duplicate cannot provide a review of its own.
    cases[2]["source"].update(cross_run_key=None, record_index=5, cross_run_reviewed_decision_id="linked")
    assert evaluation.reconcile_flips(cases) == dict(expected, cross_run_duplicates=1, unjudged=1, distinct_record_slots=2)
