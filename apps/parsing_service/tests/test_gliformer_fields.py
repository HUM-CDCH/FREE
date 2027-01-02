"""Native fields through real Catalog discovery/planning/publication, with only model I/O scripted."""
from copy import deepcopy
import json
import os
from datetime import UTC, datetime
from types import SimpleNamespace
from pathlib import Path

import pytest
from pydantic import ValidationError

from kei_exp.kie.extract import gliformer, models, run, unified
from kei_exp.kie.extract.gliformer import GLiFormerFields, native_schema
from kei_exp.kie.extract.models import Router
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_unified_catalog import Model, evidence

SCHEMA = {"recordDescription": "Only numbered grave catalogue entries, excluding narrative summaries.",
          "recordScope": "records", "schemaNodes": [
              {"id": "id", "name": "grave_id", "type": "string"},
              {"id": "sex", "name": "sex", "type": "string"},
              {"id": "m", "name": "leather_mentions", "type": "array", "children": [
                  {"id": "d", "name": "description", "type": "verbatim-string",
                   "description": "Leather, skins, hides and fur."}]}]}


@pytest.fixture(autouse=True)
def served(monkeypatch):
    monkeypatch.setattr(models, "EXTRACT_MODELS", models.registry({"KEI_GLIFORMER_URL": "http://native.test"}))
    monkeypatch.setattr(models, "DEFAULTS", models.defaults(models.EXTRACT_MODELS))


def request(schema=SCHEMA, **settings):
    return run.ExtractRequest.model_validate({"schema": schema, "options": {
        "models": {"fields": "gliformer"}, "unified": {"defaults": 12, **settings}}})


class Counter(WordCounter):
    context_tokens = 8192
    info = {"identity": {"revision": "frozen", "threshold": "0.05"}}

    def request_tokens(self, system, user, schema=None):
        assert system == ""  # no heading or instruction text contaminates native input
        assert "record" in schema
        return len(user.split()) + len(json.dumps(schema).split())

    def identity(self):
        return {"source": "native-test", **self.info["identity"]}


class Native(GLiFormerFields):
    def __init__(self):
        super().__init__("http://native.test")
        self.inputs = []

    def structure(self, text, schema, identity):
        self.inputs.append(text)
        # Deliberate bad/missing/duplicate predictions: transport must not fix any of them.
        return {"identity": identity, "input_tokens": Counter().request_tokens("", text, schema),
                "output": {"record": [{"grave_id": "10", "sex": None},
                                      {"grave_id": "017", "leather_mentions": []}, {"grave_id": "017"}]},
                "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.123456}}


def test_optional_fields_only_and_no_default_change():
    assert models.DEFAULTS == {"fields": "instruct", "reasoning": "instruct"}
    both = models.registry({"KEI_GLIFORMER_URL": "http://native", "KEI_NUEXTRACT_URL": "http://nu"})
    assert models.defaults(both)["fields"] == "nuextract"
    assert isinstance(models.chats_for(request().options).fields, GLiFormerFields)
    with pytest.raises(ValidationError, match="reasoning role"):
        run.Options(models={"reasoning": "gliformer"})
    with pytest.raises(ValueError, match="native unified Catalog"):
        Router(Native(), None).for_stage("document")


@pytest.mark.parametrize("case", json.loads((Path(__file__).parent / "fixtures/contracts/gliformer-compatibility.json")
                                          .read_text())["cases"], ids=lambda case: case["id"])
def test_studio_admission_contract_matches_service(case, monkeypatch):
    registry = models.registry({"KEI_GLIFORMER_URL": "http://native.test", "KEI_NUEXTRACT_URL": "http://nu.test"})
    monkeypatch.setattr(models, "EXTRACT_MODELS", registry)
    monkeypatch.setattr(models, "DEFAULTS", models.defaults(registry))
    method = case["method"]
    slot, settings = next(iter(method["settings"].items()))
    options = {"strategy": "article" if slot == "article" else "catalog"}
    if method["models"]:
        options["models"] = method["models"]
    if settings is not None:
        options[slot] = settings
    body = {"schema": case["schema"], "options": options}
    if case["accepted"]:
        run.ExtractRequest.model_validate(body)
    else:
        with pytest.raises(ValidationError):
            run.ExtractRequest.model_validate(body)


@pytest.mark.parametrize("field", [
    {"type": "boolean"}, {"type": "integer"}, {"type": "number"}, {"type": "date"},
    {"type": "string", "allowedValues": ["male", "female"]},
    {"type": "string", "valueSource": "source-filename"},
    {"type": "string", "valueSource": "document"},
    {"type": "array", "itemType": "string"},
    {"type": "object", "children": []},
])
def test_unsupported_semantics_are_rejected_before_any_call(field):
    schema = {**SCHEMA, "schemaNodes": [{"id": "x", "name": "value", **field}]}
    with pytest.raises(ValidationError, match="GLiFormer"):
        request(schema)


def test_unsupported_methods_and_explicit_controls_are_not_ignored():
    for options in ({"strategy": "article"}, {"unified": {"defaults": 12, "headings": True}},
                    {"unified": {"defaults": 12, "verification": False}}):
        with pytest.raises(ValidationError):
            run.ExtractRequest.model_validate({"schema": {**SCHEMA, "recordScope": None},
                                               "options": {"models": {"fields": "gliformer"}, **options}})


def test_schema_keeps_material_guidance_without_synthesizing_a_boolean():
    shape = native_schema(request().schema_)
    assert shape["record"]["fields"] == ["grave_id", "sex"]
    assert "Leather, skins, hides and fur" in shape["record"]["children"]["leather_mentions"]["description"]

    schema = request().schema_
    group = next(node for node in schema.record_nodes if node.name == "leather_mentions")
    group.description = "Suggested group instruction."
    group.description_source = "suggested"
    group.children[0].description_source = "suggested"
    shape = native_schema(schema)
    assert "Suggested group instruction." not in str(shape)
    assert "Leather, skins, hides and fur" not in str(shape)
    assert shape["record"]["children"]["leather_mentions"]["description"].startswith("leather_mentions")


def test_entry_isolation_raw_values_and_scores(tmp_path):
    source = evidence("200. Male with goatskin.\n204. Adult male with twigs and matting.\nVorwort summary")
    native = Native()
    router = Router(native, CountingChat(Model(source)))
    counters = {"fields": Counter(), "reasoning": WordCounter()}
    result = run.dispatch(tmp_path, source, request(), router, counter=counters)
    assert native.inputs == ["200. Male with goatskin.", "204. Adult male with twigs and matting."]
    raw = result["native_fields"]["windows"]
    assert result["records"] == raw[0]["output"]["record"] + raw[1]["output"]["record"]
    assert len(result["records"]) == 6
    assert "sex" not in result["records"][2]
    assert result["records"][1]["leather_mentions"] == []
    assert raw[0]["diagnostics"]["raw_score"] is None
    assert raw[0]["diagnostics"]["effective_score"] == 1
    assert raw[1]["record_start"] == 3
    assert result["ungrounded"] == [["records", n, "grave_id"] for n in range(6)]
    assert result["evidence"] == [] and result["complete"] is False
    assert result["processing"]["verification"] == {"undecided": 0}
    assert result["execution"]["effective"]["stages"]["entry"]["output_tokens"] == 0
    assert {call["stage"] for call in result["calls"]} == {"entry", "discovery"}
    assert not (tmp_path / "extractions").exists()


def test_uncertain_end_is_not_sent_to_model():
    native = Native()
    budget = unified._Budget(Router(native, None), {"fields": Counter()}, {"entry": {"input_tokens": 1000}})
    reader = unified._Run(request().schema_, budget, {"p1_s0": "200. Male"}, {"overlap": 1, "headings": False})
    work = reader.entry(0, {"end": "unresolved", "ranges": []})
    assert native.inputs == [] and work.failed == 1 and work.native == []



def test_native_health_listing_does_not_probe_a_chat_api(monkeypatch):
    from fastapi.testclient import TestClient
    from kei_exp import api

    monkeypatch.setattr(api, "served_model", lambda _, **kw: (False, None, None))
    monkeypatch.setattr(GLiFormerFields, "info", lambda _: {"protocol": 1, "model": gliformer.MODEL})
    listing = TestClient(api.app).get("/api/extraction-models").json()
    native = next(row for row in listing["models"] if row["key"] == "gliformer")
    assert native["serving"] is True and native["roles"] == ["fields"]
    assert listing["defaults"]["fields"] == "instruct"


def test_long_entry_windows_keep_unicode_and_never_see_adjacent_entries():
    native = Native()
    text = "outside\n" + "αβ 🐐 goatskin.\n" * 180 + "neighbor"
    entry = {"ranges": [{"segment": "p1_s0", "start": 8, "end": len(text) - 8}]}
    windows, calls = gliformer.read_entry(native, Counter(), request().schema_, entry, {"p1_s0": text},
                                          ceiling=150, overlap=1, number=0)
    assert len(windows) > 1 and all(call.input_tokens <= 150 for call in calls)
    assert all("outside" not in part and "neighbor" not in part for part in native.inputs)
    covered = set()
    for window in windows:
        for span in window["ranges"]:
            covered.update(range(span["start"], span["end"]))
    assert all(index in covered for index in range(8, len(text) - 8) if not text[index].isspace())


def test_native_artifact_contract(tmp_path, monkeypatch):
    from kei_exp.kie.extract import calls
    from kei_exp.kie.passages import load
    from tests.helpers import catalogue
    from tests.helpers.contracts import FIXTURES

    case = {"transcriber": "native", "source_name": "catalogue.pdf", "pages": [{"page": 1, "units": [
        {"index": 0, "segments": ["200. Male with goatskin.", "204. Adult male. No objects."]}]}]}
    directory = catalogue.write(case, tmp_path / "source")
    source = load(directory)
    monkeypatch.setattr(unified, "datetime", SimpleNamespace(now=lambda tz=None: datetime(2026, 10, 3, tzinfo=UTC)))
    for module in (unified, calls):
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: 100.0))
    requested = request()
    produced = run.dispatch(directory, source, requested, Router(Native(), CountingChat(Model(source))),
                            counter={"fields": Counter(), "reasoning": WordCounter()})
    fixture = {"source": {"run_id": source.run_id, "generation": source.generation},
               "request": {"schema": SCHEMA, "options": {"strategy": "catalog", "models": {"fields": "gliformer"},
                                                         "unified": {"defaults": 12}}},
        "manifest": json.loads((directory / "result/result.json").read_text()),
        "pages": [json.loads((directory / "result/pages/1.json").read_text())], "artifact": produced}
    path = FIXTURES / "extract.gliformer.json"
    text = json.dumps(fixture, ensure_ascii=False, separators=(",", ":")) + "\n"
    if os.environ.get("FREE_UPDATE_GOLDEN") == "1":
        path.write_text(text)
    assert text == path.read_text()


@pytest.mark.parametrize(("counts", "expected_record"), [
    ((3, 3, 3), 6),
    ((1, 1, 1), 2),
    ((2, 2, 0), None),
])
def test_native_duplicate_label_diagnostic_maps_discovery_entry_to_output_record_index(tmp_path, counts, expected_record):
    source = evidence("1. Adorf.\n2. Bdorf.\n1. Cdorf.")

    class CountedNative(GLiFormerFields):
        def __init__(self):
            super().__init__("http://native.test")
            self.call_idx = 0

        def structure(self, text, schema, identity):
            n = counts[self.call_idx]
            self.call_idx += 1
            return {
                "identity": identity,
                "input_tokens": Counter().request_tokens("", text, schema),
                "output": {"record": [{"grave_id": f"row-{self.call_idx}-{k}"} for k in range(n)]},
                "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5},
            }

    router = Router(CountedNative(), CountingChat(Model(source)))
    result = run.dispatch(
        tmp_path, source, request(entry_version=13), router,
        counter={"fields": Counter(), "reasoning": WordCounter()},
    )
    disc_dups = [i for i in result["discovery"]["issues"] if i["code"] == "possible_duplicate_record_label"]
    top_dups = [i for i in result["issues"] if i["code"] == "possible_duplicate_record_label"]
    assert len(disc_dups) == 1 and disc_dups[0]["record"] == 2
    assert len(top_dups) == 1 and top_dups[0]["record"] == expected_record


def test_native_v13_isolates_entry_fragments_across_withheld_passages(tmp_path):
    from dataclasses import replace
    from kei_exp.kie.passages import Passage

    p1 = Passage(id="p1_s0", page=1, index=0, text="1. dark", label="Text",
                 bbox_pt=(0.0, 0.0, 100.0, 12.0), extent="block")
    p2_w = Passage(id="p2_s0", page=2, index=0, text="Withheld nonblank OCR text", label="Text",
                   bbox_pt=(0.0, 0.0, 100.0, 12.0), extent="block")
    p3 = Passage(id="p3_s0", page=3, index=0, text="bronze", label="Text",
                 bbox_pt=(0.0, 0.0, 100.0, 12.0), extent="block")
    source = replace(evidence(""), passages=(p1, p3), withheld=(p2_w,), page_count=3)

    def disc(user):
        return {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}

    native_v13 = Native()
    run.dispatch(
        tmp_path, source, request(entry_version=13),
        Router(native_v13, CountingChat(Model(source, discovery=disc))),
        counter={"fields": Counter(), "reasoning": WordCounter()},
    )
    assert native_v13.inputs == ["1. dark", "bronze"]

    native_v12 = Native()
    run.dispatch(
        tmp_path, source, request(entry_version=12),
        Router(native_v12, CountingChat(Model(source, discovery=disc))),
        counter={"fields": Counter(), "reasoning": WordCounter()},
    )
    assert native_v12.inputs == ["1. dark\nbronze"]


def test_durable_native_gliformer_publishes_fragmented_zero_row_and_identical_fragments(monkeypatch):
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.retained import publish_final, record_identity
    from tests.test_durable_extraction import MemoryLease

    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: Counter())

    def run_durable_native(source, discovery_fn, children_fn, row_fn, *, entry_version=13):
        asked = request(entry_version=entry_version)
        lease = MemoryLease(asked.schema_.model_dump(by_alias=True, exclude_none=True))
        lease.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }

        class DurableNative(GLiFormerFields):
            def __init__(self):
                super().__init__("http://native.test")
                self.calls_made = []

            def info(self):
                return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"],
                        "max_input_tokens": 8192}

            def structure(self, text, schema, identity):
                self.calls_made.append(text)
                rows = row_fn(text)
                return {
                    "identity": identity,
                    "input_tokens": Counter().request_tokens("", text, schema),
                    "output": {"record": rows},
                    "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5},
                }

        native_backend = DurableNative()
        reason_script = CountingChat(Model(source, discovery=discovery_fn, children=children_fn))
        native_captures = 0

        for _ in range(30):
            planner = CapturePlanner(lease)
            native_backend.runtime = planner
            router = Router(native_backend, CountingChat(lambda *_: {}), runtime=planner)
            try:
                result = run.dispatch(None, source, asked, router,
                                      counter={"fields": Counter(), "reasoning": WordCounter()})
                lease.state["recordScopes"] = planner.scopes
                publish_final(lease, result)
                return result, lease, native_captures
            except unified.NeedsCall:
                assert planner.pending
                from dataclasses import asdict
                from kei_exp.kie.extract.calls import Call
                for unit in lease.units.values():
                    if unit["id"] not in planner.pending:
                        continue
                    req = unit["input"]["request"]
                    body = req["body"]
                    if body.get("kind") == "native":
                        native_captures += 1
                        native_backend.runtime = None
                        parsed, call = gliformer.structure(
                            native_backend, record=body["record"], text=body["text"],
                            schema=body["schema"], identity=body["identity"],
                            counted=body["counted"], context=body["context"],
                        )
                        output = {"parsed": parsed, "calls": [asdict(call)]}
                    else:
                        reply = reason_script.complete(
                            system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"],
                        )
                        output = {
                            "parsed": json.loads(reply.text),
                            "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens,
                                                  reply.output_tokens, 0.0, reply.finish, True, None,
                                                  req["budget"]["counted"], req["budget"]["context"], body["max_tokens"]))],
                        }
                    unit["checkpoint"] = {"output": output}
        raise AssertionError("durable native loop did not finish")

    # 1) R3-04: Fragmented v13 parent + carved child -> 3 output rows > 2 discovery entries -> publish_final succeeds.
    frag_src = evidence("1. dark\n7. Knife.\nbronze")
    res_frag, lease_frag, _ = run_durable_native(
        frag_src,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": [["L2", "L2", "7."]]},
        lambda text: [{"grave_id": text.strip()}],
    )
    assert len(res_frag["records"]) == 3
    final_snap = next(s for s in lease_frag.publications.values() if "finalizedAttempt" in s["coverage"])
    assert len({v["recordId"] for v in final_snap["values"]}) == 3

    # 2) R3-04: Zero rows from first entry, one row from second -> row 0 binds to entry 1's scope, never entry 0's.
    zero_src = evidence("1. Empty.\n2. Present.")
    res_zero, lease_zero, _ = run_durable_native(
        zero_src,
        lambda u: {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                   "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
        lambda text: [] if "Empty" in text else [{"grave_id": "2"}],
    )
    assert len(res_zero["records"]) == 1
    assert lease_zero.state["recordScopes"][0] == res_zero["discovery"]["entries"][1]["ranges"]
    expected_rid = record_identity(lease_zero.state["source"]["sourceRevisionId"], lease_zero.state["recordScopes"][0])
    zero_snap = next(s for s in lease_zero.publications.values() if "finalizedAttempt" in s["coverage"])
    assert {v["recordId"] for v in zero_snap["values"]} == {expected_rid}

    # 3) R3-09: Identical text in two separate fragments produces distinct durable captures (no aliasing).
    dup_frag_src = evidence("1. dark\n7. Knife.\nbronze\n8. Stone.\nbronze")
    res_dup, _, captures = run_durable_native(
        dup_frag_src,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": [["L2", "L2", "7."], ["L4", "L4", "8."]]},
        lambda text: [{"grave_id": text.strip()}],
    )
    assert len(res_dup["records"]) == 5
    assert captures == 5


def test_r4_01_native_v13_splits_inline_masked_history_into_separate_windows(tmp_path):
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.retained import record_identity
    from tests.test_durable_extraction import MemoryLease

    raw = evidence("1. dark 7. Knife. bronze")
    scope = [{"segment": "p1_s0", "start": 8, "end": 17}]
    lease = MemoryLease(SCHEMA)
    rid = record_identity(lease.state["source"]["sourceRevisionId"], scope)
    lease.historical = {
        "manifest": {"coverage": {"reprocessValueIds": []}},
        "snapshot": {
            "coverage": {"completedScopes": {"k": {"scope": scope, "primary": scope}}},
            "values": [{"id": "v1", "recordId": rid, "grounding": "grounded"}],
        },
    }
    filtered = CapturePlanner(lease).filter_evidence(raw)
    disc = lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
    native_v13 = Native()
    run.dispatch(
        tmp_path, filtered, request(entry_version=13),
        Router(native_v13, CountingChat(Model(filtered, discovery=disc))),
        counter={"fields": Counter(), "reasoning": WordCounter()},
    )
    assert native_v13.inputs == ["1. dark", "bronze"]


def test_r4_02_r4_03_r4_09_native_historical_replay_reprocessing_and_live_ordinals(monkeypatch):
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, record_identity
    from tests.test_durable_extraction import MemoryLease

    from tests.helpers.durable_double import DurableLeaseDouble

    StrictPlanLease = DurableLeaseDouble

    def make_durable_native(row_fn, max_tokens=8192):
        class LocalCounter(Counter):
            context_tokens = max_tokens

            def __init__(self, *_):
                self.info = {**Counter.info, "max_input_tokens": max_tokens}

            def request_tokens(self, system, user, schema=None):
                return len(user.split()) + 5

        class DurableNative(GLiFormerFields):
            def __init__(self):
                super().__init__("http://native.test")

            def info(self):
                return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"],
                        "max_input_tokens": max_tokens}

            def structure(self, text, schema, identity):
                return {
                    "identity": identity,
                    "input_tokens": len(text.split()) + 5,
                    "output": {"record": row_fn(text)},
                    "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5},
                }

        return DurableNative(), LocalCounter()

    def run_native_loop(source, asked, lease, native_backend, native_counter, disc_fn, children_fn, *, on_round=None):
        reason_script = CountingChat(Model(source, discovery=disc_fn, children=children_fn))
        for _ in range(40):
            planner = CapturePlanner(lease)
            native_backend.runtime = planner
            router = Router(native_backend, CountingChat(lambda *_: {}), runtime=planner)
            try:
                result = run.dispatch(None, source, asked, router,
                                      counter={"fields": native_counter, "reasoning": WordCounter()})
                lease.state["recordScopes"] = planner.scopes
                publish_final(lease, result)
                return result
            except unified.NeedsCall:
                if on_round is not None:
                    on_round(lease, planner)
                assert planner.pending
                for unit in lease.units.values():
                    if unit["id"] not in planner.pending:
                        continue
                    req = unit["input"]["request"]
                    body = req["body"]
                    if body.get("kind") == "native":
                        native_backend.runtime = None
                        parsed, call = gliformer.structure(
                            native_backend, record=body["record"], text=body["text"],
                            schema=body["schema"], identity=body["identity"],
                            counted=body["counted"], context=body["context"],
                        )
                        output = {"parsed": parsed, "calls": [asdict(call)]}
                    else:
                        reply = reason_script.complete(
                            system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"],
                        )
                        output = {
                            "parsed": json.loads(reply.text),
                            "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens,
                                                  reply.output_tokens, 0.0, reply.finish, True, None,
                                                  req["budget"]["counted"], req["budget"]["context"], body["max_tokens"]))],
                        }
                    unit["checkpoint"] = {"output": output}
        raise AssertionError("durable native loop did not finish")

    # 1) R4-02: Historical pins (omitted, 10, 11, 12) replay cleanly against a pre-existing baseline `unified-records`
    #    plan with entry-range scopes without triggering 23505 plan publication conflict.
    hist_src = evidence("1. Adorf.")
    hist_entry_scope = [{"segment": "p1_s0", "start": 0, "end": 9}]
    for legacy_pin in (None, 10, 11, 12):
        asked_hist = request(entry_version=legacy_pin) if legacy_pin is not None else request()
        lease_hist = StrictPlanLease(asked_hist.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_hist.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_hist.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        # Pre-seed the exact baseline `unified-records` plan manifest from 74fcbd1a.
        baseline_manifest = {
            "plannerVersion": 1,
            "selectionId": lease_hist.state["selection"]["id"],
            "sourceGeneration": lease_hist.state["source"]["generation"],
            "units": [{"key": digest(hist_entry_scope), "scope": hist_entry_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hist_entry_scope], "historicalSnapshot": None},
        }
        lease_hist.plans["unified-records"] = {
            "id": "baseline-plan", "stage": "unified-records",
            "digest": digest(baseline_manifest), "manifest": baseline_manifest,
        }
        backend, ctr = make_durable_native(lambda text: [{"grave_id": "1"}])
        monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr)
        res_hist = run_native_loop(
            hist_src, asked_hist, lease_hist, backend, ctr,
            lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
            lambda u: {"children": []},
        )
        # Verify historical capture unit keys match baseline 74fcbd1a (no v13 :w0:... window identity suffix!).
        expected_entry_unit = f"p1_s0@0#{digest(hist_entry_scope)[:16]}"
        expected_native_key = digest([
            "native", expected_entry_unit, "1. Adorf.",
            gliformer.native_schema(asked_hist.schema_), Counter.info["identity"],
        ])
        assert expected_native_key in lease_hist.units
        assert res_hist["records"] == [{"grave_id": "1"}]
        expected_hist_rid = record_identity(lease_hist.state["source"]["sourceRevisionId"], hist_entry_scope)
        assert {v["recordId"] for v in lease_hist.latest_snapshot["values"]} == {expected_hist_rid}

    # 2) R4-03a & R4-09: One v13 native window emitting TWO rows publishes unambiguous live ordinals, keeps
    #    unified-prefix while calls are pending, and records BOTH member scopes in completedScopes so selecting
    #    either row for reprocessing unmasks the window cleanly.
    two_row_src = evidence("1. Twin finds.\n2. Second entry.")
    asked_v13 = request(entry_version=13)
    lease_two = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_two.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_two.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    saw_prefix_while_pending = []
    live_ordinals_per_snap = []

    def check_round(lease_obj, planner_obj):
        if any(stage.startswith("unified-prefix:") for stage in lease_obj.plans):
            saw_prefix_while_pending.append(True)
        latest = getattr(lease_obj, "latest_snapshot", None)
        if latest is not None:
            by_rec = {v["recordId"]: v["path"][1] for v in latest["values"]}
            if by_rec:
                live_ordinals_per_snap.append(sorted(by_rec.values()))

    # Execute only the first pending native call on the round where both native calls are pending so we also
    # inspect mid-run live publication of the 2-row entry while entry 1 is still pending!
    backend_two, ctr_two = make_durable_native(
        lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}] if "Twin" in text else [{"grave_id": "2"}],
    )
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_two)
    reason_two = CountingChat(Model(
        two_row_src,
        discovery=lambda u: {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                             "begins_inside_record": False, "ends_inside_record": False},
        children=lambda u: {"children": []},
    ))
    completed_one_native = False
    for _ in range(40):
        planner = CapturePlanner(lease_two)
        backend_two.runtime = planner
        router = Router(backend_two, CountingChat(lambda *_: {}), runtime=planner)
        try:
            res_two = run.dispatch(None, two_row_src, asked_v13, router,
                                   counter={"fields": ctr_two, "reasoning": WordCounter()})
            lease_two.state["recordScopes"] = planner.scopes
            publish_final(lease_two, res_two)
            break
        except unified.NeedsCall:
            check_round(lease_two, planner)
            pending_units = [u for u in lease_two.units.values() if u["id"] in planner.pending]
            native_pending = [u for u in pending_units if u["input"]["request"]["body"].get("kind") == "native"]
            # Complete just ONE native call first so we test live progress with sibling rows while entry 1 waits.
            to_run = [native_pending[0]] if (native_pending and not completed_one_native) else pending_units
            if native_pending and not completed_one_native:
                completed_one_native = True
            for unit in to_run:
                req = unit["input"]["request"]
                body = req["body"]
                if body.get("kind") == "native":
                    backend_two.runtime = None
                    parsed, call = gliformer.structure(
                        backend_two, record=body["record"], text=body["text"],
                        schema=body["schema"], identity=body["identity"],
                        counted=body["counted"], context=body["context"],
                    )
                    output = {"parsed": parsed, "calls": [asdict(call)]}
                else:
                    reply = reason_two.complete(
                        system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"],
                    )
                    output = {
                        "parsed": json.loads(reply.text),
                        "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens,
                                              reply.output_tokens, 0.0, reply.finish, True, None,
                                              req["budget"]["counted"], req["budget"]["context"], body["max_tokens"]))],
                    }
                unit["checkpoint"] = {"output": output}
    assert saw_prefix_while_pending, "native v13 must publish unified-prefix while native calls are pending"
    assert any(ords == [0, 2] for ords in live_ordinals_per_snap), (
        f"sibling live rows must have distinct ordinals leaving entry 1 at ordinal 1, saw {live_ordinals_per_snap}"
    )
    assert len(res_two["records"]) == 3
    # Verify both row 0 and row 1 of the 2-row window are distinct and reprocessing EITHER unmasks that window.
    snap_two = lease_two.latest_snapshot
    row_values = sorted([v for v in snap_two["values"] if v["path"][2] == "grave_id"], key=lambda v: v["path"][1])
    assert [v["modelValue"] for v in row_values] == ["1a", "1b", "2"]
    assert len({v["recordId"] for v in row_values}) == 3
    for reprocess_idx in (0, 1):
        re_lease = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
        re_lease.state["source"]["sourceRevisionId"] = lease_two.state["source"]["sourceRevisionId"]
        re_lease.historical = {
            "manifest": {"coverage": {"reprocessValueIds": [row_values[reprocess_idx]["id"]]}},
            "snapshot": snap_two,
        }
        filtered = CapturePlanner(re_lease).filter_evidence(two_row_src)
        assert filtered.passages and "Twin finds." in filtered.passages[0].text
        assert "Second entry." not in filtered.passages[0].text

    # 3) R4-03b & R5-03: Eight overlapping native windows record disjoint primary ranges (excluding overlap),
    #    and FULL end-to-end reprocessing of window 4 through rediscovery + publish_final + SECOND adoption keeps
    #    the EXACT same recordId, stays at 8 records (never 9!), keeps ordinal 4, and allows selecting it again!
    eight_lines = "\n".join(f"L{i} tok{i} alpha beta gamma delta" for i in range(8))
    eight_src = evidence(eight_lines)
    asked_ov = request(entry_version=13, overlap=1)
    lease_ov = StrictPlanLease(asked_ov.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_ov.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_ov.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 20,
    }
    backend_ov, ctr_ov = make_durable_native(
        lambda text: [{"grave_id": next(tok for tok in text.split() if tok.startswith("tok"))}],
        max_tokens=20,
    )
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_ov)
    res_ov = run_native_loop(
        eight_src, asked_ov, lease_ov, backend_ov, ctr_ov,
        lambda u: {"places": [["L1", "record", "L0"]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    assert len(res_ov["native_fields"]["windows"]) == 8
    snap_ov = lease_ov.latest_snapshot
    assert len(snap_ov["coverage"]["completedScopes"]) == 8
    ov_values = sorted([v for v in snap_ov["values"] if v["path"][2] == "grave_id"], key=lambda v: v["path"][1])
    assert len(ov_values) == 8
    # Full end-to-end reprocessing of window 4 with fixed sourceRevisionId and previous snapshot seeded.
    orig_w4 = ov_values[4]
    re_lease_w4 = StrictPlanLease(asked_ov.schema_.model_dump(by_alias=True, exclude_none=True))
    re_lease_w4.state["source"]["sourceRevisionId"] = lease_ov.state["source"]["sourceRevisionId"]
    re_lease_w4.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    re_lease_w4.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 20,
    }
    re_lease_w4.latest_snapshot = snap_ov
    re_lease_w4.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [orig_w4["id"]]}},
        "snapshot": snap_ov,
    }
    filtered_w4 = CapturePlanner(re_lease_w4).filter_evidence(eight_src)
    assert filtered_w4.passages and "tok4" in filtered_w4.passages[0].text
    backend_w4, ctr_w4 = make_durable_native(lambda text: [{"grave_id": "tok4_fixed"}], max_tokens=20)
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_w4)
    run_native_loop(
        filtered_w4, asked_ov, re_lease_w4, backend_w4, ctr_w4,
        lambda u: {"places": [["L1", "record", "L4"]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    snap_w4 = re_lease_w4.latest_snapshot
    w4_grave_vals = sorted([v for v in snap_w4["values"] if v["path"][2] == "grave_id"], key=lambda v: v["path"][1])
    assert len(w4_grave_vals) == 8, f"reprocessing must not duplicate record count: {len(w4_grave_vals)}"
    assert [v["path"][1] for v in w4_grave_vals] == list(range(8))
    assert w4_grave_vals[4]["recordId"] == orig_w4["recordId"]
    assert w4_grave_vals[4]["modelValue"] == "tok4_fixed"
    assert w4_grave_vals[4]["grounding"] == "ungrounded"
    # Second adoption selecting orig_w4["id"] AGAIN must still unmask window 4 cleanly!
    re_lease_w4_again = StrictPlanLease(asked_ov.schema_.model_dump(by_alias=True, exclude_none=True))
    re_lease_w4_again.state["source"]["sourceRevisionId"] = lease_ov.state["source"]["sourceRevisionId"]
    re_lease_w4_again.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [orig_w4["id"]]}},
        "snapshot": snap_w4,
    }
    filtered_w4_again = CapturePlanner(re_lease_w4_again).filter_evidence(eight_src)
    assert filtered_w4_again.passages and "tok4" in filtered_w4_again.passages[0].text

    # 4) R5-03 (provisional sibling reopening & confirmation, plus changed row count 2->1 preserving member scopes):
    #    (a) If row 1 is provisional while row 0 is settled, filter_evidence MUST reopen the window, and a completed
    #        unchanged reread MUST confirm row 1 from provisional to ungrounded.
    prov_snap = {
        **snap_two,
        "values": [
            {**v, "grounding": "provisional"} if v["recordId"] == row_values[1]["recordId"] else v
            for v in snap_two["values"]
        ],
    }
    lease_prov = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_prov.state["source"]["sourceRevisionId"] = lease_two.state["source"]["sourceRevisionId"]
    lease_prov.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_prov.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    lease_prov.latest_snapshot = prov_snap
    lease_prov.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": prov_snap}
    filtered_prov = CapturePlanner(lease_prov).filter_evidence(two_row_src)
    assert filtered_prov.passages and "Twin finds." in filtered_prov.passages[0].text
    backend_prov, ctr_prov = make_durable_native(lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_prov)
    run_native_loop(
        filtered_prov, asked_v13, lease_prov, backend_prov, ctr_prov,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    confirmed_r1 = [v for v in lease_prov.latest_snapshot["values"] if v["recordId"] == row_values[1]["recordId"]]
    assert confirmed_r1 and all(v["grounding"] == "ungrounded" for v in confirmed_r1)

    #    (b) Previously 2-row window returns ONLY 1 row on reprocessing -> selecting the missing historical sibling
    #        row 1 on the NEXT adoption must STILL unmask the window (never empty/historicalOnly)!
    lease_shrink = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_shrink.state["source"]["sourceRevisionId"] = lease_two.state["source"]["sourceRevisionId"]
    lease_shrink.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_shrink.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    lease_shrink.latest_snapshot = snap_two
    lease_shrink.historical = {"manifest": {"coverage": {"reprocessValueIds": [row_values[0]["id"]]}}, "snapshot": snap_two}
    filtered_shrink = CapturePlanner(lease_shrink).filter_evidence(two_row_src)
    backend_shrink, ctr_shrink = make_durable_native(lambda text: [{"grave_id": "1a_only"}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_shrink)
    run_native_loop(
        filtered_shrink, asked_v13, lease_shrink, backend_shrink, ctr_shrink,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    lease_pick_missing = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_pick_missing.state["source"]["sourceRevisionId"] = lease_two.state["source"]["sourceRevisionId"]
    lease_pick_missing.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [row_values[1]["id"]]}},
        "snapshot": lease_shrink.latest_snapshot,
    }
    filtered_missing = CapturePlanner(lease_pick_missing).filter_evidence(two_row_src)
    assert filtered_missing.passages and "Twin finds." in filtered_missing.passages[0].text

    # 5) R5-08: Reversed completion order (entry 1 finishes first, then entry 0 with 2 rows) must NEVER commit any
    #    intermediate snapshot with colliding ordinals, and publish_final must atomically produce ordinals [0, 1, 2].
    lease_rev = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_rev.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_rev.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    backend_rev, ctr_rev = make_durable_native(
        lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}] if "Twin" in text else [{"grave_id": "2"}],
    )
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_rev)
    reason_rev = CountingChat(Model(
        two_row_src,
        discovery=lambda u: {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                             "begins_inside_record": False, "ends_inside_record": False},
        children=lambda u: {"children": []},
    ))
    ran_second_first = False
    for _ in range(40):
        planner = CapturePlanner(lease_rev)
        backend_rev.runtime = planner
        router = Router(backend_rev, CountingChat(lambda *_: {}), runtime=planner)
        try:
            res_rev = run.dispatch(None, two_row_src, asked_v13, router,
                                   counter={"fields": ctr_rev, "reasoning": WordCounter()})
            lease_rev.state["recordScopes"] = planner.scopes
            publish_final(lease_rev, res_rev)
            break
        except unified.NeedsCall:
            pending_units = [u for u in lease_rev.units.values() if u["id"] in planner.pending]
            native_pending = [u for u in pending_units if u["input"]["request"]["body"].get("kind") == "native"]
            # Complete entry 1 ("Second entry.") FIRST!
            if native_pending and not ran_second_first:
                to_run = [next(u for u in native_pending if "Second" in u["input"]["request"]["body"]["text"])]
                ran_second_first = True
            else:
                to_run = pending_units
            for unit in to_run:
                req = unit["input"]["request"]
                body = req["body"]
                if body.get("kind") == "native":
                    backend_rev.runtime = None
                    parsed, call = gliformer.structure(
                        backend_rev, record=body["record"], text=body["text"],
                        schema=body["schema"], identity=body["identity"],
                        counted=body["counted"], context=body["context"],
                    )
                    output = {"parsed": parsed, "calls": [asdict(call)]}
                else:
                    reply = reason_rev.complete(
                        system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"],
                    )
                    output = {
                        "parsed": json.loads(reply.text),
                        "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens,
                                              reply.output_tokens, 0.0, reply.finish, True, None,
                                              req["budget"]["counted"], req["budget"]["context"], body["max_tokens"]))],
                    }
                unit["checkpoint"] = {"output": output}
    assert lease_rev.publications
    for snap in lease_rev.publications.values():
        rec_ords = {v["recordId"]: v["path"][1] for v in snap["values"]}
        assert len(rec_ords) == len(set(rec_ords.values())), (
            f"intermediate snapshot had colliding ordinals: {rec_ords}"
        )
    final_rev_vals = sorted(
        [v for v in lease_rev.latest_snapshot["values"] if v["path"][2] == "grave_id"],
        key=lambda v: v["path"][1],
    )
    assert [(v["modelValue"], v["path"][1]) for v in final_rev_vals] == [("1a", 0), ("1b", 1), ("2", 2)]

    # 6) R5-04: Pause and Stop MUST publish completed native rows before propagating Boundary, in both completion orders.
    from kei_exp.kie.extract.durable import Boundary
    for intent in ("PAUSE", "STOP"):
        for reverse_order in (False, True):
            lease_b = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
            lease_b.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
            lease_b.state["effective"]["models"]["fields"]["nativeInfo"] = {
                "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
            }
            backend_b, ctr_b = make_durable_native(
                lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}] if "Twin" in text else [{"grave_id": "2"}],
            )
            monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_b)
            reason_b = CountingChat(Model(
                two_row_src,
                discovery=lambda u: {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                                     "begins_inside_record": False, "ends_inside_record": False},
                children=lambda u: {"children": []},
            ))
            # Capture discovery + children + both native calls first.
            for _ in range(10):
                planner = CapturePlanner(lease_b)
                backend_b.runtime = planner
                router = Router(backend_b, CountingChat(lambda *_: {}), runtime=planner)
                try:
                    run.dispatch(None, two_row_src, asked_v13, router,
                                 counter={"fields": ctr_b, "reasoning": WordCounter()})
                except unified.NeedsCall:
                    pending = [u for u in lease_b.units.values() if u["id"] in planner.pending]
                    native_p = [u for u in pending if u["input"]["request"]["body"].get("kind") == "native"]
                    if native_p:
                        # Complete ONLY one native entry, leave the other unanswered, then set PAUSE/STOP!
                        chosen = next(u for u in native_p if ("Second" if reverse_order else "Twin") in u["input"]["request"]["body"]["text"])
                        req = chosen["input"]["request"]
                        body = req["body"]
                        backend_b.runtime = None
                        parsed, call = gliformer.structure(
                            backend_b, record=body["record"], text=body["text"],
                            schema=body["schema"], identity=body["identity"],
                            counted=body["counted"], context=body["context"],
                        )
                        chosen["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                        # Remove the unstarted sibling's plan/capture so replay under PAUSE/STOP hits Boundary directly
                        # (while keeping the completed entry's checkpoint!).
                        other = next(u for u in native_p if u is not chosen)
                        for uk, uv in list(lease_b.units.items()):
                            if uv is other:
                                del lease_b.units[uk]
                                lease_b.plans.pop("native:" + uk, None)
                        break
                    for unit in pending:
                        req = unit["input"]["request"]
                        body = req["body"]
                        reply = reason_b.complete(
                            system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"],
                        )
                        unit["checkpoint"] = {"output": {
                            "parsed": json.loads(reply.text),
                            "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens,
                                                  reply.output_tokens, 0.0, reply.finish, True, None,
                                                  req["budget"]["counted"], req["budget"]["context"], body["max_tokens"]))],
                        }}
            # Now flip intent to PAUSE/STOP: replay planning must publish the completed entry before raising Boundary!
            lease_b.state["intent"] = intent
            lease_b.publications.clear()
            lease_b.latest_snapshot = None
            planner_drain = CapturePlanner(lease_b)
            backend_b.runtime = planner_drain
            router_drain = Router(backend_b, CountingChat(lambda *_: {}), runtime=planner_drain)
            with pytest.raises(Boundary):
                run.dispatch(None, two_row_src, asked_v13, router_drain,
                             counter={"fields": ctr_b, "reasoning": WordCounter()})
            assert lease_b.latest_snapshot is not None
            saved_ids = sorted(v["modelValue"] for v in lease_b.latest_snapshot["values"] if v["path"][2] == "grave_id")
            assert saved_ids == (["2"] if reverse_order else ["1a", "1b"])

    # 7) R6-03, R6-04, R6-05, and seeded-history reversed multirow mutation killer:
    # 7a) R6-03: Completed Catalog rereads returning {} or {"grave_id": None} MUST NOT erase a saved provisional
    #     value "Hill", while explicit reprocessing DOES replace it with null/absent.
    r603_src = evidence("1. Hill")
    r603_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    for empty_reply in ({}, {"grave_id": None}):
        lease_r603 = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_r603.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_r603.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        rec_id_603 = record_identity(lease_r603.state["source"]["sourceRevisionId"], r603_scope)
        val_id_603 = digest([rec_id_603, "id"])
        prov_hist = {
            "id": "hist-prov-603",
            "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(r603_scope): {"scope": r603_scope, "scopes": [r603_scope], "primary": r603_scope}},
                         "completedDocumentFields": {}},
            "values": [{
                "id": val_id_603, "recordId": rec_id_603, "fieldId": "id",
                "path": ["records", 0, "grave_id"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
                "node": SCHEMA["schemaNodes"][0], "modelValue": "Hill", "evidence": [],
                "grounding": "provisional", "processing": "saved", "lineage": [],
            }],
        }
        lease_r603.latest_snapshot = deepcopy(prov_hist)
        lease_r603.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(prov_hist)}
        filtered_603 = CapturePlanner(lease_r603).filter_evidence(r603_src)
        b_603, c_603 = make_durable_native(lambda _text, r=empty_reply: [r])
        monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_603)
        run_native_loop(
            filtered_603, asked_v13, lease_r603, b_603, c_603,
            lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
            lambda u: {"children": []},
        )
        saved_603 = [v for v in lease_r603.latest_snapshot["values"] if v["fieldId"] == "id"]
        assert len(saved_603) == 1
        assert saved_603[0]["modelValue"] == "Hill" and saved_603[0]["processing"] == "saved"

    # Explicit reprocessing of the same provisional value returning {"grave_id": None} DOES replace it with absent.
    lease_r603_re = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_r603_re.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_r603_re.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    rec_id_603r = record_identity(lease_r603_re.state["source"]["sourceRevisionId"], r603_scope)
    val_id_603r = digest([rec_id_603r, "id"])
    prov_hist_r = {
        "id": "hist-prov-603r", "selectionId": "old-sel",
        "coverage": {"completedScopes": {digest(r603_scope): {"scope": r603_scope, "scopes": [r603_scope], "primary": r603_scope}},
                     "completedDocumentFields": {}},
        "values": [{
            "id": val_id_603r, "recordId": rec_id_603r, "fieldId": "id",
            "path": ["records", 0, "grave_id"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
            "node": SCHEMA["schemaNodes"][0], "modelValue": "Hill", "evidence": [],
            "grounding": "provisional", "processing": "saved", "lineage": [],
        }],
    }
    lease_r603_re.latest_snapshot = deepcopy(prov_hist_r)
    lease_r603_re.historical = {"manifest": {"coverage": {"reprocessValueIds": [val_id_603r]}}, "snapshot": deepcopy(prov_hist_r)}
    filtered_603r = CapturePlanner(lease_r603_re).filter_evidence(r603_src)
    b_603r, c_603r = make_durable_native(lambda _text: [{"grave_id": None}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_603r)
    run_native_loop(
        filtered_603r, asked_v13, lease_r603_re, b_603r, c_603r,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    saved_603r = [v for v in lease_r603_re.latest_snapshot["values"] if v["fieldId"] == "id"]
    assert len(saved_603r) == 1 and saved_603r[0]["modelValue"] is None and saved_603r[0]["processing"] == "absent"

    # 7b) R6-04: Reader transitions GLiFormer v13 <-> instruction model reconcile single-row record identities,
    #     preserve sibling reprocessing membership, allocate non-colliding ordinals for genuinely distinct scopes,
    #     and remap Evidence paths consistently!
    def run_instruct_loop(source, asked, lease, reply_fn):
        script = CountingChat(reply_fn)
        for _ in range(40):
            planner = CapturePlanner(lease)
            router = Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=planner)
            try:
                res = run.dispatch(None, source, asked, router,
                                   counter={"fields": WordCounter(), "reasoning": WordCounter()})
                lease.state["recordScopes"] = planner.scopes
                publish_final(lease, res)
                return res
            except unified.NeedsCall:
                assert planner.pending
                for unit in lease.units.values():
                    if unit["id"] not in planner.pending:
                        continue
                    req = unit["input"]["request"]
                    body = req["body"]
                    rep = script.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                    unit["checkpoint"] = {"output": {
                        "parsed": json.loads(rep.text),
                        "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                              rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                              body["max_tokens"]))],
                    }}
        raise AssertionError("instruct loop did not finish")

    site_schema = {
        "recordDescription": "One site entry.",
        "schemaNodes": [{"id": "s", "name": "site", "type": "string"}],
    }
    asked_site_v13 = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}})
    # Step 1: Pause GLiFormer v13 after publishing provisional site="Hill" on p1_s0[0,7).
    lease_g2i_1 = StrictPlanLease(site_schema)
    lease_g2i_1.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_g2i_1.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    g2i_src = evidence("1. Hill")
    b_g1, c_g1 = make_durable_native(lambda _text: [{"site": "Hill"}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_g1)
    # Run live publication via paused native run (simulate provisional publish by adopting live snapshot before final).
    run_native_loop(
        g2i_src, asked_site_v13, lease_g2i_1, b_g1, c_g1,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    live_g_snap = next(
        snap for snap in lease_g2i_1.publications.values()
        if any(v["grounding"] == "provisional" for v in snap["values"])
    )
    orig_native_val = live_g_snap["values"][0]
    # Step 2: Switch fields reader to instruction model and reread the same range.
    lease_g2i_2 = StrictPlanLease(site_schema)
    lease_g2i_2.state["source"]["sourceRevisionId"] = lease_g2i_1.state["source"]["sourceRevisionId"]
    lease_g2i_2.latest_snapshot = deepcopy(live_g_snap)
    lease_g2i_2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(live_g_snap)}
    filtered_g2i = CapturePlanner(lease_g2i_2).filter_evidence(g2i_src)
    assert filtered_g2i.passages
    run_instruct_loop(
        filtered_g2i, asked_site_v13, lease_g2i_2,
        lambda s, u, sp: (
            {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
            if s.startswith("You find where records begin")
            else ({"children": []} if s.startswith("You list the records printed inside")
                  else {"site": {"value": "Hill", "quote": "Hill"}})
        ),
    )
    g2i_vals = [v for v in lease_g2i_2.latest_snapshot["values"] if v["fieldId"] == "s"]
    assert len(g2i_vals) == 1, f"must reconcile to single recordId across reader switch, got {g2i_vals}"
    assert g2i_vals[0]["recordId"] == orig_native_val["recordId"]
    assert g2i_vals[0]["grounding"] == "grounded" and len(g2i_vals[0]["evidence"]) == 1
    # Step 3: Select the original native value ID for ANOTHER adoption -> must unmask p1_s0[0,7)!
    lease_g2i_3 = StrictPlanLease(site_schema)
    lease_g2i_3.state["source"]["sourceRevisionId"] = lease_g2i_1.state["source"]["sourceRevisionId"]
    lease_g2i_3.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [orig_native_val["id"]]}},
        "snapshot": deepcopy(lease_g2i_2.latest_snapshot),
    }
    assert CapturePlanner(lease_g2i_3).filter_evidence(g2i_src).passages

    # Reverse direction: Instruction model -> GLiFormer v13 produces the EXACT SAME recordId!
    lease_i2g = StrictPlanLease(site_schema)
    lease_i2g.state["source"]["sourceRevisionId"] = lease_g2i_1.state["source"]["sourceRevisionId"]
    lease_i2g.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_i2g.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    lease_i2g.latest_snapshot = deepcopy(lease_g2i_2.latest_snapshot)
    lease_i2g.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [g2i_vals[0]["id"]]}},
        "snapshot": deepcopy(lease_g2i_2.latest_snapshot),
    }
    filtered_i2g = CapturePlanner(lease_i2g).filter_evidence(g2i_src)
    b_i2g, c_i2g = make_durable_native(lambda _text: [{"site": "Hill Native"}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_i2g)
    run_native_loop(
        filtered_i2g, asked_site_v13, lease_i2g, b_i2g, c_i2g,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    i2g_vals = [v for v in lease_i2g.latest_snapshot["values"] if v["fieldId"] == "s"]
    assert len(i2g_vals) == 1 and i2g_vals[0]["recordId"] == orig_native_val["recordId"]
    assert i2g_vals[0]["modelValue"] == "Hill Native"

    # Multi-row native (2 rows) -> instruction model (1 record) preserves sibling row 1 reprocessing membership,
    # AND 2-window native (P0, P1) -> instruction model (P0+P1) allocates non-colliding ordinal 2 and remaps Evidence!
    lease_2r = StrictPlanLease(site_schema)
    lease_2r.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_2r.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    b_2r, c_2r = make_durable_native(lambda _text: [{"site": "Hill"}, {"site": "Valley"}])
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_2r)
    run_native_loop(
        g2i_src, asked_site_v13, lease_2r, b_2r, c_2r,
        lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        lambda u: {"children": []},
    )
    vals_2r = sorted([v for v in lease_2r.latest_snapshot["values"] if v["fieldId"] == "s"], key=lambda v: v["path"][1])
    assert len(vals_2r) == 2
    # Switch to instruction model reprocessing row 0: row 1 stays at ordinal 1 AND stays in completedScopes membership!
    lease_2r_inst = StrictPlanLease(site_schema)
    lease_2r_inst.state["source"]["sourceRevisionId"] = lease_2r.state["source"]["sourceRevisionId"]
    lease_2r_inst.latest_snapshot = deepcopy(lease_2r.latest_snapshot)
    lease_2r_inst.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [vals_2r[0]["id"]]}},
        "snapshot": deepcopy(lease_2r.latest_snapshot),
    }
    filtered_2r = CapturePlanner(lease_2r_inst).filter_evidence(g2i_src)
    run_instruct_loop(
        filtered_2r, asked_site_v13, lease_2r_inst,
        lambda s, u, sp: (
            {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
            if s.startswith("You find where records begin")
            else ({"children": []} if s.startswith("You list the records printed inside")
                  else {"site": {"value": "Hill", "quote": "Hill"}})
        ),
    )
    # Selecting row 1 on the NEXT adoption MUST still unmask g2i_src!
    lease_2r_next = StrictPlanLease(site_schema)
    lease_2r_next.state["source"]["sourceRevisionId"] = lease_2r.state["source"]["sourceRevisionId"]
    lease_2r_next.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [vals_2r[1]["id"]]}},
        "snapshot": deepcopy(lease_2r_inst.latest_snapshot),
    }
    assert CapturePlanner(lease_2r_next).filter_evidence(g2i_src).passages

    # Distinct merged scope (P0 + P1) after 2 historical native windows (P0 at ord 0, P1 at ord 1):
    # Instruction model must get non-colliding ordinal 2 AND remap Evidence path to ["records", 2, "site"]!
    two_seg_src = evidence("1. Hill\nDale")
    p0_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    p1_scope = [{"segment": "p1_s0", "start": 8, "end": 12}]
    lease_remap = StrictPlanLease(site_schema)
    sr_remap = lease_remap.state["source"]["sourceRevisionId"]
    r_p0, r_p1 = record_identity(sr_remap, p0_scope), record_identity(sr_remap, p1_scope)
    v_p0, v_p1 = digest([r_p0, "s"]), digest([r_p1, "s"])
    hist_2w = {
        "id": "hist-2w", "selectionId": "old-sel",
        "coverage": {
            "completedScopes": {
                digest(p0_scope): {"scope": p0_scope, "scopes": [p0_scope], "primary": p0_scope},
                digest(p1_scope): {"scope": p1_scope, "scopes": [p1_scope], "primary": p1_scope},
            },
            "completedDocumentFields": {},
        },
        "values": [
            {"id": v_p0, "recordId": r_p0, "fieldId": "s", "path": ["records", 0, "site"], "selectionId": "old-sel",
             "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0], "modelValue": "Hill",
             "evidence": [], "grounding": "ungrounded", "processing": "saved", "lineage": []},
            {"id": v_p1, "recordId": r_p1, "fieldId": "s", "path": ["records", 1, "site"], "selectionId": "old-sel",
             "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0], "modelValue": "Dale",
             "evidence": [], "grounding": "ungrounded", "processing": "saved", "lineage": []},
        ],
    }
    lease_remap.latest_snapshot = deepcopy(hist_2w)
    lease_remap.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [v_p0, v_p1]}},
        "snapshot": deepcopy(hist_2w),
    }
    filtered_remap = CapturePlanner(lease_remap).filter_evidence(two_seg_src)
    run_instruct_loop(
        filtered_remap, asked_site_v13, lease_remap,
        lambda s, u, sp: (
            {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
            if s.startswith("You find where records begin")
            else ({"children": []} if s.startswith("You list the records printed inside")
                  else {"site": {"value": "Hill", "quote": "Hill"}})
        ),
    )
    vals_remap = sorted(lease_remap.latest_snapshot["values"], key=lambda v: v["path"][1])
    assert [v["path"][1] for v in vals_remap] == [0, 1, 2]
    assert vals_remap[2]["grounding"] == "grounded"
    assert vals_remap[2]["evidence"][0]["producer"]["path"] == ["records", 2, "site"]
    # Check unified-records plan reconciles all 3 ordinals [0, 1, 2]!
    plan_ords = [u["ordinal"] for u in lease_remap.plans["unified-records"]["manifest"]["units"]]
    assert plan_ords == [0, 1, 2]
    # Selecting v_p0 on next adoption still unmasks the merged range!
    lease_remap_next = StrictPlanLease(site_schema)
    lease_remap_next.state["source"]["sourceRevisionId"] = sr_remap
    lease_remap_next.historical = {
        "manifest": {"coverage": {"reprocessValueIds": [v_p0]}},
        "snapshot": deepcopy(lease_remap.latest_snapshot),
    }
    assert CapturePlanner(lease_remap_next).filter_evidence(two_seg_src).passages

    # 7c) R6-05: Pause and Stop mid-entry between window 0 and window 1 of ONE fragmented native entry MUST publish
    #     completed window 0 rows (1a, 1b) before propagating Boundary, without admitting window 1.
    from dataclasses import replace as dc_replace
    from kei_exp.kie.passages import Passage
    frag_p1 = Passage(id="p1_s0", page=1, index=0, text="1. Frag one", label="Text",
                      bbox_pt=(0.0, 0.0, 200.0, 20.0), extent="block")
    frag_w = Passage(id="p1_s1", page=1, index=1, text="WITHHELD", label="Text",
                     bbox_pt=(0.0, 30.0, 200.0, 50.0), extent="block", status="withheld")
    frag_p2 = Passage(id="p1_s2", page=1, index=2, text="Frag two", label="Text",
                      bbox_pt=(0.0, 60.0, 200.0, 80.0), extent="block")
    frag_src = dc_replace(evidence(""), passages=(frag_p1, frag_p2), withheld=(frag_w,), page_count=1)
    for intent_mid in ("PAUSE", "STOP"):
        lease_mid = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
        lease_mid.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_mid.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        b_mid, c_mid = make_durable_native(
            lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}] if "Frag one" in text else [{"grave_id": "1c"}],
        )
        monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_mid)
        reason_mid = CountingChat(Model(
            frag_src,
            discovery=lambda u: {"places": [["L1", "record", "1."]],
                                 "begins_inside_record": False, "ends_inside_record": False},
            children=lambda u: {"children": []},
        ))
        for _ in range(10):
            planner = CapturePlanner(lease_mid)
            b_mid.runtime = planner
            router = Router(b_mid, CountingChat(lambda *_: {}), runtime=planner)
            try:
                run.dispatch(None, frag_src, asked_v13, router,
                             counter={"fields": c_mid, "reasoning": WordCounter()})
            except unified.NeedsCall:
                pending = [u for u in lease_mid.units.values() if u["id"] in planner.pending]
                native_p = [u for u in pending if u["input"]["request"]["body"].get("kind") == "native"]
                if native_p:
                    # Complete ONLY window 0 ("Frag one"); window 1 ("Frag two") has NOT even been captured yet!
                    w0 = native_p[0]
                    assert "Frag one" in w0["input"]["request"]["body"]["text"]
                    req = w0["input"]["request"]
                    body = req["body"]
                    b_mid.runtime = None
                    parsed, call = gliformer.structure(
                        b_mid, record=body["record"], text=body["text"], schema=body["schema"],
                        identity=body["identity"], counted=body["counted"], context=body["context"],
                    )
                    w0["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                    break
                for unit in pending:
                    req = unit["input"]["request"]
                    body = req["body"]
                    reply = reason_mid.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                    unit["checkpoint"] = {"output": {
                        "parsed": json.loads(reply.text),
                        "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens, reply.output_tokens,
                                              0.0, reply.finish, True, None, req["budget"]["counted"],
                                              req["budget"]["context"], body["max_tokens"]))],
                    }}
        units_before_boundary = len(lease_mid.units)
        lease_mid.state["intent"] = intent_mid
        lease_mid.publications.clear()
        lease_mid.latest_snapshot = None
        planner_mid = CapturePlanner(lease_mid)
        b_mid.runtime = planner_mid
        with pytest.raises(Boundary):
            run.dispatch(None, frag_src, asked_v13, Router(b_mid, CountingChat(lambda *_: {}), runtime=planner_mid),
                         counter={"fields": c_mid, "reasoning": WordCounter()})
        assert len(lease_mid.units) == units_before_boundary, "window 1 must NEVER be admitted after PAUSE/STOP"
        assert lease_mid.latest_snapshot is not None
        mid_vals = sorted(v["modelValue"] for v in lease_mid.latest_snapshot["values"] if v["path"][2] == "grave_id")
        assert mid_vals == ["1a", "1b"]

    # 7d) Mutation killer: seeded prior historical snapshot + two multirow entries completing in reverse order!
    two_multi_src = evidence("1. Twin alpha.\n2. Twin beta.\n3. Retained gamma.")
    lease_hist_seed = StrictPlanLease(asked_v13.schema_.model_dump(by_alias=True, exclude_none=True))
    lease_hist_seed.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_hist_seed.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    ret_scope = [{"segment": "p1_s0", "start": 29, "end": 47}]
    ret_rid = record_identity(lease_hist_seed.state["source"]["sourceRevisionId"], ret_scope)
    ret_vid = digest([ret_rid, "id"])
    seeded_hist_snap = {
        "id": "hist-seed-multi", "selectionId": "old-sel",
        "coverage": {"completedScopes": {digest(ret_scope): {"scope": ret_scope, "scopes": [ret_scope], "primary": ret_scope}},
                     "completedDocumentFields": {}},
        "values": [{
            "id": ret_vid, "recordId": ret_rid, "fieldId": "id", "path": ["records", 0, "grave_id"],
            "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": SCHEMA["schemaNodes"][0],
            "modelValue": "3", "evidence": [], "grounding": "ungrounded", "processing": "saved", "lineage": [],
        }],
    }
    lease_hist_seed.latest_snapshot = deepcopy(seeded_hist_snap)
    lease_hist_seed.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(seeded_hist_snap)}
    filtered_multi = CapturePlanner(lease_hist_seed).filter_evidence(two_multi_src)
    b_multi, c_multi = make_durable_native(
        lambda text: [{"grave_id": "1a"}, {"grave_id": "1b"}] if "alpha" in text else [{"grave_id": "2a"}, {"grave_id": "2b"}],
    )
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: c_multi)
    reason_multi = CountingChat(Model(
        filtered_multi,
        discovery=lambda u: {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                             "begins_inside_record": False, "ends_inside_record": False},
        children=lambda u: {"children": []},
    ))
    ran_beta_first = False
    for _ in range(40):
        planner = CapturePlanner(lease_hist_seed)
        b_multi.runtime = planner
        router = Router(b_multi, CountingChat(lambda *_: {}), runtime=planner)
        try:
            res_multi = run.dispatch(None, filtered_multi, asked_v13, router,
                                     counter={"fields": c_multi, "reasoning": WordCounter()})
            lease_hist_seed.state["recordScopes"] = planner.scopes
            publish_final(lease_hist_seed, res_multi)
            break
        except unified.NeedsCall:
            pending = [u for u in lease_hist_seed.units.values() if u["id"] in planner.pending]
            native_p = [u for u in pending if u["input"]["request"]["body"].get("kind") == "native"]
            if native_p and not ran_beta_first:
                to_run = [next(u for u in native_p if "beta" in u["input"]["request"]["body"]["text"])]
                ran_beta_first = True
            else:
                to_run = pending
            for unit in to_run:
                req = unit["input"]["request"]
                body = req["body"]
                if body.get("kind") == "native":
                    b_multi.runtime = None
                    parsed, call = gliformer.structure(
                        b_multi, record=body["record"], text=body["text"], schema=body["schema"],
                        identity=body["identity"], counted=body["counted"], context=body["context"],
                    )
                    unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                else:
                    reply = reason_multi.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                    unit["checkpoint"] = {"output": {
                        "parsed": json.loads(reply.text),
                        "calls": [asdict(Call(body["stage"], body["record"], reply.input_tokens, reply.output_tokens,
                                              0.0, reply.finish, True, None, req["budget"]["counted"],
                                              req["budget"]["context"], body["max_tokens"]))],
                    }}
    for snap in lease_hist_seed.publications.values():
        rec_ords = {v["recordId"]: v["path"][1] for v in snap["values"]}
        assert len(rec_ords) == len(set(rec_ords.values())), f"colliding ordinals in snapshot: {rec_ords}"
    final_multi = sorted([v for v in lease_hist_seed.latest_snapshot["values"] if v["fieldId"] == "id"], key=lambda v: v["path"][1])
    assert [(v["modelValue"], v["path"][1]) for v in final_multi] == [("3", 0), ("1a", 1), ("1b", 2), ("2a", 3), ("2b", 4)]


def _make_pg_lease(tree, *, entry_version: int | None = 13):
    from tests.helpers.durable_double import DurableLeaseDouble
    return DurableLeaseDouble(tree, strategy="catalog", entry_version=entry_version)


def _run_instruct_durable(source, asked, lease, reply_fn, *, reverse_entries=False):
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.retained import publish_final
    script = CountingChat(reply_fn)
    did_reverse = False
    for _ in range(40):
        planner = CapturePlanner(lease)
        router = Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}), runtime=planner)
        try:
            res = run.dispatch(None, source, asked, router,
                               counter={"fields": WordCounter(), "reasoning": WordCounter()})
            lease.state["recordScopes"] = planner.scopes
            publish_final(lease, res)
            return res
        except unified.NeedsCall:
            pending = [u for u in lease.units.values() if u["id"] in planner.pending]
            entry_pending = [u for u in pending if u["descriptor"]["stage"] == "entry"]
            if reverse_entries and len(entry_pending) >= 2 and not did_reverse:
                to_run = [entry_pending[-1]]
                did_reverse = True
            else:
                to_run = pending
            for unit in to_run:
                req = unit["input"]["request"]
                body = req["body"]
                rep = script.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                unit["checkpoint"] = {"output": {
                    "parsed": json.loads(rep.text),
                    "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                          rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                          body["max_tokens"]))],
                }}
    raise AssertionError("durable instruct loop did not finish")


def test_r7_01_ordinary_catalog_adoption_preserves_producer_scopes_and_final_ordinals():
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import record_identity

    site_schema = {
        "recordDescription": "One numbered site.",
        "schemaNodes": [{"id": "s", "name": "site", "type": "string"}],
    }
    asked = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}})
    src = evidence("0. Keep\n1. Hill\n2. Dale")
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]
    dale_scope = [{"segment": "p1_s0", "start": 16, "end": 23}]

    for reverse_entries in (False, True):
        lease = _make_pg_lease(site_schema)
        sr = lease.state["source"]["sourceRevisionId"]
        r_keep = record_identity(sr, keep_scope)
        hist = {
            "id": "hist-r701", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}},
                         "completedDocumentFields": {}},
            "values": [{
                "id": digest([r_keep, "s"]), "recordId": r_keep, "fieldId": "s",
                "path": ["records", 0, "site"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
                "node": site_schema["schemaNodes"][0], "modelValue": "Keep", "evidence": [],
                "grounding": "grounded", "processing": "saved", "lineage": [],
            }],
        }
        lease.latest_snapshot = deepcopy(hist)
        lease.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
        filtered = CapturePlanner(lease).filter_evidence(src)

        def answer(s, u, sp):
            if s.startswith("You find where records begin"):
                return {"places": [["L1", "record", "1."], ["L2", "record", "2."]],
                        "begins_inside_record": False, "ends_inside_record": False}
            if s.startswith("You list the records printed inside"):
                return {"children": []}
            if "Hill" in u:
                return {"site": {"value": "Hill", "quote": "Hill"}}
            return {"site": {"value": "Dale", "quote": "Dale"}}

        _run_instruct_durable(filtered, asked, lease, answer, reverse_entries=reverse_entries)
        final_vals = sorted(lease.latest_snapshot["values"], key=lambda v: v["path"][1])
        assert [(v["path"][1], v["modelValue"], v["recordId"], v["grounding"]) for v in final_vals] == [
            (0, "Keep", r_keep, "grounded"),
            (1, "Hill", record_identity(sr, hill_scope), "grounded"),
            (2, "Dale", record_identity(sr, dale_scope), "grounded"),
        ]
        assert final_vals[1]["evidence"][0]["producer"]["path"] == ["records", 1, "site"]
        assert final_vals[2]["evidence"][0]["producer"]["path"] == ["records", 2, "site"]
        # Verify v13 unified-records carries entryOrdinal on active discovery entries 0 and 1!
        plan_units = lease.plans["unified-records"]["manifest"]["units"]
        assert [(u["ordinal"], u.get("entryOrdinal")) for u in plan_units] == [(0, None), (1, 0), (2, 1)]


def test_r7_02_splitting_historical_coverage_preserves_all_members_across_orders_and_generations():
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    site_schema = {
        "recordDescription": "One site.",
        "schemaNodes": [{"id": "s", "name": "site", "type": "string"}],
    }
    src = evidence("Hill Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 9}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]

    for publish_order in (("B", "C"), ("C", "B")):
        for finalized in (False, True):
            lease1 = _make_pg_lease(site_schema)
            sr = lease1.state["source"]["sourceRevisionId"]
            publish_values(lease1, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
            snap1 = deepcopy(lease1.latest_snapshot)
            val_a = snap1["values"][0]

            lease2 = _make_pg_lease(site_schema)
            lease2.state["source"]["sourceRevisionId"] = sr
            lease2.latest_snapshot = deepcopy(snap1)
            lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": [val_a["id"]]}}, "snapshot": deepcopy(snap1)}
            specs = {
                "B": ({"site": "Hill"}, scope_b, 1),
                "C": ({"site": "Lake"}, scope_c, 2),
            }
            for tag in publish_order:
                fields, sc, ord_idx = specs[tag]
                publish_values(lease2, fields, sc, record=ord_idx, primary=sc, complete=True)
            if finalized:
                lease2.state["recordScopes"] = {0: scope_b, 1: scope_c}
                publish_final(lease2, {"strategy": "catalog", "records": [{"site": "Hill"}, {"site": "Lake"}], "calls": [], "issues": []})
            snap2 = deepcopy(lease2.latest_snapshot)
            by_val = {v["modelValue"]: v["id"] for v in snap2["values"]}

            # Selecting B alone MUST expose "Hill" (and keep "Lake" masked)!
            lease_b = _make_pg_lease(site_schema)
            lease_b.state["source"]["sourceRevisionId"] = sr
            lease_b.historical = {"manifest": {"coverage": {"reprocessValueIds": [by_val["Hill"]]}}, "snapshot": deepcopy(snap2)}
            filt_b = CapturePlanner(lease_b).filter_evidence(src)
            assert filt_b.passages and "Hill" in filt_b.passages[0].text and "Lake" not in filt_b.passages[0].text

            # Selecting C alone MUST expose "Lake" (and keep "Hill" masked)!
            lease_c = _make_pg_lease(site_schema)
            lease_c.state["source"]["sourceRevisionId"] = sr
            lease_c.historical = {"manifest": {"coverage": {"reprocessValueIds": [by_val["Lake"]]}}, "snapshot": deepcopy(snap2)}
            filt_c = CapturePlanner(lease_c).filter_evidence(src)
            assert filt_c.passages and "Lake" in filt_c.passages[0].text and "Hill" not in filt_c.passages[0].text

            # Selecting A alone MUST expose BOTH "Hill" and "Lake"!
            lease_a = _make_pg_lease(site_schema)
            lease_a.state["source"]["sourceRevisionId"] = sr
            lease_a.historical = {"manifest": {"coverage": {"reprocessValueIds": [val_a["id"]]}}, "snapshot": deepcopy(snap2)}
            filt_a = CapturePlanner(lease_a).filter_evidence(src)
            assert filt_a.passages and "Hill" in filt_a.passages[0].text and "Lake" in filt_a.passages[0].text


def test_r7_04_historical_adopted_plans_remain_immutable_across_pins(monkeypatch):
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, record_identity

    site_schema = {
        "recordDescription": "One numbered site.",
        "schemaNodes": [{"id": "s", "name": "site", "type": "verbatim-string"}],
    }
    src = evidence("0. Keep\n1. Hill")
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]

    for legacy_pin in (None, 10, 11, 12):
        opts = {"defaults": 12, **({"entry_version": legacy_pin} if legacy_pin is not None else {})}
        asked = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": opts})
        # 1) Instruction reader replay against baseline immutable unified-records manifest (remaining entry at ordinal 0):
        lease_i = _make_pg_lease(site_schema, entry_version=legacy_pin)
        sr_i = lease_i.state["source"]["sourceRevisionId"]
        r_keep_i = record_identity(sr_i, keep_scope)
        hist_i = {
            "id": "hist-704-i", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}},
                         "completedDocumentFields": {}},
            "values": [{
                "id": digest([r_keep_i, "s"]), "recordId": r_keep_i, "fieldId": "s",
                "path": ["records", 0, "site"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
                "node": site_schema["schemaNodes"][0], "modelValue": "Keep", "evidence": [],
                "grounding": "grounded", "processing": "saved", "lineage": [],
            }],
        }
        lease_i.latest_snapshot = deepcopy(hist_i)
        lease_i.historical = {"manifest": {"coverage": {"snapshotId": "hist-704-i", "reprocessValueIds": []}}, "snapshot": deepcopy(hist_i)}
        baseline_manifest_i = {
            "plannerVersion": 1, "selectionId": lease_i.state["selection"]["id"],
            "sourceGeneration": lease_i.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": "hist-704-i"},
        }
        lease_i.plans["unified-records"] = {
            "id": "base-i", "stage": "unified-records",
            "digest": digest(baseline_manifest_i), "manifest": baseline_manifest_i,
        }
        filtered_i = CapturePlanner(lease_i).filter_evidence(src)
        _run_instruct_durable(
            filtered_i, asked, lease_i,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin")
                else ({"children": []} if s.startswith("You list the records printed inside")
                      else {"site": {"value": "Hill", "quote": "Hill"}})
            ),
        )

        # 2) GLiFormer reader replay against the exact same baseline immutable unified-records manifest:
        lease_g = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_g.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_g.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        sr_g = lease_g.state["source"]["sourceRevisionId"]
        r_keep_g = record_identity(sr_g, keep_scope)
        hist_g = {
            "id": "hist-704-g", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}},
                         "completedDocumentFields": {}},
            "values": [{
                "id": digest([r_keep_g, "s"]), "recordId": r_keep_g, "fieldId": "s",
                "path": ["records", 0, "site"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
                "node": site_schema["schemaNodes"][0], "modelValue": "Keep", "evidence": [],
                "grounding": "ungrounded", "processing": "saved", "lineage": [],
            }],
        }
        lease_g.latest_snapshot = deepcopy(hist_g)
        lease_g.historical = {"manifest": {"coverage": {"snapshotId": "hist-704-g", "reprocessValueIds": []}}, "snapshot": deepcopy(hist_g)}
        baseline_manifest_g = {
            "plannerVersion": 1, "selectionId": lease_g.state["selection"]["id"],
            "sourceGeneration": lease_g.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": "hist-704-g"},
        }
        lease_g.plans["unified-records"] = {
            "id": "base-g", "stage": "unified-records",
            "digest": digest(baseline_manifest_g), "manifest": baseline_manifest_g,
        }
        filtered_g = CapturePlanner(lease_g).filter_evidence(src)

        class NativeCtr(Counter):
            def request_tokens(self, system, user, schema=None):
                return len(user.split()) + 5

        class NativeBack(GLiFormerFields):
            def __init__(self):
                super().__init__("http://native.test")

            def info(self):
                return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192}

            def structure(self, text, schema, identity):
                return {"identity": identity, "input_tokens": len(text.split()) + 5,
                        "output": {"record": [{"site": "Hill"}]}, "diagnostics": {"effective_score": 1}}

        ctr_g = NativeCtr()
        back_g = NativeBack()
        monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr_g)
        disc_g = CountingChat(Model(
            filtered_g,
            discovery=lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
            children=lambda u: {"children": []},
        ))
        for _ in range(20):
            planner = CapturePlanner(lease_g)
            back_g.runtime = planner
            try:
                res = run.dispatch(None, filtered_g, asked, Router(back_g, CountingChat(lambda *_: {}), runtime=planner),
                                   counter={"fields": ctr_g, "reasoning": WordCounter()})
                lease_g.state["recordScopes"] = planner.scopes
                publish_final(lease_g, res)
                break
            except unified.NeedsCall:
                for unit in lease_g.units.values():
                    if unit["id"] not in planner.pending:
                        continue
                    req = unit["input"]["request"]
                    body = req["body"]
                    if body.get("kind") == "native":
                        back_g.runtime = None
                        parsed, call = gliformer.structure(back_g, record=body["record"], text=body["text"],
                                                           schema=body["schema"], identity=body["identity"],
                                                           counted=body["counted"], context=body["context"])
                        unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                    else:
                        rep = disc_g.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                        unit["checkpoint"] = {"output": {
                            "parsed": json.loads(rep.text),
                            "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                                  rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                                  body["max_tokens"]))],
                        }}


def test_r7_05_unprocessed_provisional_native_field_resolves_and_preserves_completed_siblings():
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    two_field_schema = {
        "recordDescription": "Two native fields",
        "schemaNodes": [
            {"id": "s", "name": "site", "type": "string"},
            {"id": "e", "name": "extra", "type": "string"},
        ],
    }
    src = evidence("1. Hill")
    scope = [{"segment": "p1_s0", "start": 0, "end": 7}]

    # Gen 1 (paused): publish {"site": "Hill"} omitting "extra" -> extra is unprocessed/provisional.
    lease1 = _make_pg_lease(two_field_schema)
    lease1.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    sr = lease1.state["source"]["sourceRevisionId"]
    publish_values(lease1, {"site": "Hill"}, scope, record=0, primary=scope, coverage_scopes=[scope], complete=False)
    snap1 = deepcopy(lease1.latest_snapshot)
    by_f1 = {v["fieldId"]: v for v in snap1["values"]}
    assert by_f1["s"]["grounding"] == "provisional" and by_f1["s"]["processing"] == "saved"
    assert by_f1["e"]["grounding"] == "provisional" and by_f1["e"]["processing"] == "unprocessed"

    # Gen 2 (completed reread, no reprocessing): returns {"site": "Hill"} still omitting "extra" -> BOTH become ungrounded!
    lease2 = _make_pg_lease(two_field_schema)
    lease2.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(snap1)}
    assert CapturePlanner(lease2).filter_evidence(src).passages
    lease2.state["recordScopes"] = {0: scope}
    publish_final(lease2, {"strategy": "catalog", "records": [{"site": "Hill"}], "calls": [], "issues": []})
    snap2 = deepcopy(lease2.latest_snapshot)
    by_f2 = {v["fieldId"]: v for v in snap2["values"]}
    assert by_f2["s"]["grounding"] == "ungrounded" and by_f2["s"]["modelValue"] == "Hill"
    assert by_f2["e"]["grounding"] == "ungrounded" and by_f2["e"]["processing"] == "absent"

    # Gen 3 (adopt again with no reprocessing): record is FULLY completed -> filter_evidence masks 100%, site stays "Hill"!
    lease3 = _make_pg_lease(two_field_schema)
    lease3.state["source"]["sourceRevisionId"] = sr
    lease3.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(snap2)}
    assert CapturePlanner(lease3).filter_evidence(src).passages == ()

    # Preserve completed unselected sibling ("site": "Hill") when another sibling ("extra") IS reopened/reprocessed!
    lease_sib = _make_pg_lease(two_field_schema)
    lease_sib.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease_sib.state["source"]["sourceRevisionId"] = sr
    lease_sib.latest_snapshot = deepcopy(snap2)
    lease_sib.historical = {"manifest": {"coverage": {"reprocessValueIds": [by_f2["e"]["id"]]}}, "snapshot": deepcopy(snap2)}
    lease_sib.state["recordScopes"] = {0: scope}
    publish_final(lease_sib, {"strategy": "catalog", "records": [{"site": "Dale", "extra": "Note"}], "calls": [], "issues": []})
    by_fsib = {v["fieldId"]: v for v in lease_sib.latest_snapshot["values"]}
    assert by_fsib["s"]["modelValue"] == "Hill", "completed unselected sibling must NOT be overwritten"
    assert by_fsib["e"]["modelValue"] == "Note"
    assert by_f2["s"]["id"] in lease_sib.latest_snapshot["coverage"]["historicalProposals"]


def test_r7_08_final_review_token_remapping_preserves_document_signals_and_moves_record_signals():
    from kei_exp.kie.extract.durable import digest
    from kei_exp.kie.extract.retained import publish_final, record_identity

    mixed_cat_schema = {
        "recordDescription": "Catalog with document field",
        "schemaNodes": [
            {"id": "s", "name": "site", "type": "string"},
            {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
        ],
    }
    lease = _make_pg_lease(mixed_cat_schema)
    sr = lease.state["source"]["sourceRevisionId"]
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    new_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]
    r_keep = record_identity(sr, keep_scope)
    hist = {
        "id": "hist-708", "selectionId": "old-sel",
        "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}},
                     "completedDocumentFields": {}},
        "values": [{
            "id": digest([r_keep, "s"]), "recordId": r_keep, "fieldId": "s",
            "path": ["records", 0, "site"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
            "node": mixed_cat_schema["schemaNodes"][0], "modelValue": "Keep", "evidence": [],
            "grounding": "grounded", "processing": "saved", "lineage": [],
        }],
    }
    lease.latest_snapshot = deepcopy(hist)
    lease.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
    lease.state["recordScopes"] = {0: new_scope}
    lease.register_checkpoint("00000000-0000-4000-8000-000000000011", "a" * 64)
    lease.register_checkpoint("00000000-0000-4000-8000-000000000012", "b" * 64)
    signals = [
        {"path": ("records", 0, "site"), "modelValue": "Hill", "score": -0.1,
         "sources": [{"captureId": "00000000-0000-4000-8000-000000000011", "inputDigest": "a" * 64}]},
        {"path": ("records", 0, "title"), "modelValue": "Report", "score": -0.2,
         "sources": [{"captureId": "00000000-0000-4000-8000-000000000012", "inputDigest": "b" * 64}]},
    ]
    publish_final(lease, {
        "strategy": "catalog", "records": [{"site": "Hill", "title": "Report"}],
        "calls": [], "issues": [], "reviewTokenSignals": signals,
    })
    assert len(lease.staged_tokens) == 1
    staged = next(iter(lease.staged_tokens.values()))
    by_path = {tuple(row["path"]): row["valueId"] for row in staged}
    expected_site_vid = digest([record_identity(sr, new_scope), "s"])
    expected_title_vid = digest([record_identity(sr, "document-fields"), "t"])
    assert by_path == {
        ("records", 1, "site"): expected_site_vid,
        ("records", 0, "title"): expected_title_vid,
    }


def test_r7_10_plan_next_publishes_newly_added_filename_metadata_on_fully_masked_catalog(monkeypatch):
    import inspect
    from contextlib import nullcontext
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, record_identity
    from kei_exp.workflows import durable_extract as worker_mod

    fn_schema = {
        "recordDescription": "Catalog with newly added filename",
        "schemaNodes": [
            {"id": "s", "name": "site", "type": "string"},
            {"id": "fn", "name": "filename", "type": "string", "valueSource": "source-filename"},
        ],
    }
    asked = run.ExtractRequest(schema=fn_schema, options={"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}})
    src = evidence("1. Hill")
    src = src.__class__(**{**src.__dict__, "source_name": "Hill.pdf"})
    scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    lease = _make_pg_lease(fn_schema)
    sr = lease.state["source"]["sourceRevisionId"]
    rid = record_identity(sr, scope)
    hist = {
        "id": "hist-710", "selectionId": "old-sel",
        "coverage": {"completedScopes": {digest(scope): {"scope": scope, "primary": scope}},
                     "completedDocumentFields": {}},
        "values": [{
            "id": digest([rid, "s"]), "recordId": rid, "fieldId": "s",
            "path": ["records", 0, "site"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
            "node": fn_schema["schemaNodes"][0], "modelValue": "Hill", "evidence": [],
            "grounding": "grounded", "processing": "saved", "lineage": [],
        }],
    }
    lease.latest_snapshot = deepcopy(hist)
    lease.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
    raw_plan_next = inspect.unwrap(worker_mod.plan_next)
    monkeypatch.setattr(worker_mod, "coordinator", lambda: None)
    monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease))
    monkeypatch.setattr(worker_mod, "effective", lambda _l: (asked, Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}))))
    monkeypatch.setattr(worker_mod, "planned_source", lambda _l, planner: (None, planner.filter_evidence(src)))
    monkeypatch.setattr(worker_mod, "dispatch", lambda d, ev, req, rtr, chunks=None: run.dispatch(
        d, ev, req, rtr, counter={"fields": WordCounter(), "reasoning": WordCounter()}))

    out = raw_plan_next("ext-710", "att-710")
    assert out.get("historicalOnly") is not True
    assert "result" in out and out["result"]["document_values"] == {"filename": "Hill.pdf"}
    assert out["result"]["calls"] == [], "filename metadata must publish deterministically with zero model calls"
    lease.state["recordScopes"] = out["scopes"]
    publish_final(lease, out["result"])
    fn_vals = [v for v in lease.latest_snapshot["values"] if v["fieldId"] == "fn"]
    assert len(fn_vals) == 1 and fn_vals[0]["modelValue"] == "Hill.pdf"

    # Next adoption with filename already saved DOES take historicalOnly shortcut!
    lease2 = _make_pg_lease(fn_schema)
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(lease.latest_snapshot)
    lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(lease.latest_snapshot)}
    monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease2))
    assert raw_plan_next("ext-710", "att-710-done") == {"historicalOnly": True}


def test_r7_historical_native_ordinal_read_independent_of_latest_snapshot(monkeypatch):
    """Mutation killer: seed historical snapshot at ordinal 0 while leaving latest_snapshot=None so removing
    historical ordinal consultation fails even when latest_snapshot is empty."""
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import record_identity

    asked = request(entry_version=13)
    src = evidence("0. Keep\n1. Fresh")
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    lease = _make_pg_lease(asked.schema_.model_dump(by_alias=True, exclude_none=True))
    lease.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
    lease.state["effective"]["models"]["fields"]["nativeInfo"] = {
        "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
    }
    sr = lease.state["source"]["sourceRevisionId"]
    r_keep = record_identity(sr, keep_scope)
    hist_only = {
        "id": "hist-only-ord", "selectionId": "old-sel",
        "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "scopes": [keep_scope], "primary": keep_scope}},
                     "completedDocumentFields": {}},
        "values": [{
            "id": digest([r_keep, "id"]), "recordId": r_keep, "fieldId": "id",
            "path": ["records", 0, "grave_id"], "selectionId": "old-sel", "schemaRevisionId": "old-rev",
            "node": SCHEMA["schemaNodes"][0], "modelValue": "0", "evidence": [],
            "grounding": "ungrounded", "processing": "saved", "lineage": [],
        }],
    }
    # Deliberately leave lease.latest_snapshot = None while historical["snapshot"] holds ordinal 0!
    lease.latest_snapshot = None
    lease.historical = {"manifest": {"coverage": {"reprocessValueIds": []}}, "snapshot": deepcopy(hist_only)}
    filtered = CapturePlanner(lease).filter_evidence(src)

    class NativeCtr(Counter):
        def request_tokens(self, system, user, schema=None):
            return len(user.split()) + 5

    class NativeBack(GLiFormerFields):
        def __init__(self):
            super().__init__("http://native.test")

        def info(self):
            return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192}

        def structure(self, text, schema, identity):
            return {"identity": identity, "input_tokens": len(text.split()) + 5,
                    "output": {"record": [{"grave_id": "1"}]}, "diagnostics": {"effective_score": 1}}

    ctr, back = NativeCtr(), NativeBack()
    monkeypatch.setattr(gliformer, "NativeCounter", lambda *_: ctr)
    disc = CountingChat(Model(
        filtered,
        discovery=lambda u: {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False},
        children=lambda u: {"children": []},
    ))
    for _ in range(20):
        planner = CapturePlanner(lease)
        back.runtime = planner
        try:
            run.dispatch(None, filtered, asked, Router(back, CountingChat(lambda *_: {}), runtime=planner),
                         counter={"fields": ctr, "reasoning": WordCounter()})
            break
        except unified.NeedsCall:
            for unit in lease.units.values():
                if unit["id"] not in planner.pending:
                    continue
                req = unit["input"]["request"]
                body = req["body"]
                if body.get("kind") == "native":
                    back.runtime = None
                    parsed, call = gliformer.structure(back, record=body["record"], text=body["text"],
                                                       schema=body["schema"], identity=body["identity"],
                                                       counted=body["counted"], context=body["context"])
                    unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                else:
                    rep = disc.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                    unit["checkpoint"] = {"output": {
                        "parsed": json.loads(rep.text),
                        "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                              rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                              body["max_tokens"]))],
                    }}
    # Live publication MUST have placed "1" at ordinal 1 (NOT colliding with historical ordinal 0!).
    assert lease.raw_publications
    live_vals = [v for v in lease.raw_publications[0][1] if v["fieldId"] == "id"]
    assert len(live_vals) == 1 and live_vals[0]["path"][1] == 1


def _drive_native_durable(monkeypatch, source, asked, lease, disc_fn, row_fn, *, max_tokens: int = 8192):
    from dataclasses import asdict
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import CapturePlanner
    from kei_exp.kie.extract.retained import publish_final

    class LocalNative(GLiFormerFields):
        def __init__(self):
            super().__init__("http://native.test")
        def info(self):
            return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": max_tokens}
        def structure(self, text, schema, identity):
            return {
                "identity": identity,
                "input_tokens": len(text.split()) + 5,
                "output": {"record": row_fn(text)},
                "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5},
            }

    class LocalCounter(Counter):
        context_tokens = max_tokens
        def __init__(self, *_):
            self.info = {**Counter.info, "max_input_tokens": max_tokens}
        def request_tokens(self, system, user, schema=None):
            return len(user.split()) + 5

    monkeypatch.setattr(gliformer, "NativeCounter", LocalCounter)

    disc = CountingChat(disc_fn)
    back = LocalNative()
    ctr = LocalCounter()
    for _ in range(30):
        planner = CapturePlanner(lease)
        nf = LocalNative()
        nf.runtime = planner
        router = Router(nf, CountingChat(lambda *_: {}), runtime=planner)
        try:
            res = run.dispatch(None, source, asked, router, counter={"fields": ctr, "reasoning": WordCounter()})
            lease.state["recordScopes"] = dict(planner.scopes)
            publish_final(lease, res)
            return res
        except unified.NeedsCall:
            for unit in lease.units.values():
                if unit["id"] not in planner.pending:
                    continue
                req = unit["input"]["request"]
                body = req["body"]
                if body.get("kind") == "native":
                    back.runtime = None
                    parsed, call = gliformer.structure(back, record=body["record"], text=body["text"],
                                                       schema=body["schema"], identity=body["identity"],
                                                       counted=body["counted"], context=body["context"])
                    unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(call)]}}
                else:
                    rep = disc.complete(system=body["system"], user=body["user"], schema=body["schema"], max_tokens=body["max_tokens"])
                    unit["checkpoint"] = {"output": {
                        "parsed": json.loads(rep.text),
                        "calls": [asdict(Call(body["stage"], body["record"], rep.input_tokens, rep.output_tokens, 0.0,
                                              rep.finish, True, None, req["budget"]["counted"], req["budget"]["context"],
                                              body["max_tokens"]))],
                    }}
    raise AssertionError("durable native run did not converge")


def test_r8_01_four_generation_split_reprocessing_preserves_disjoint_siblings_and_order_independence():
    """R8-01 & R8-14: Across 4 generations (A -> split B,C -> reread B -> select C, and symmetric C -> B),
    both live and finalized Gen 3 publications keep disjoint sibling masked, raw final `completedScopes`
    consolidates exact overlapping membership, and consolidation is identical across all 6 key permutations."""
    from itertools import permutations
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src = evidence("Hill Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 9}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]
    key_a, key_b, key_c = digest(scope_a), digest(scope_b), digest(scope_c)

    # Gen 1: publish A as completed.
    lease1 = _make_pg_lease(site_schema, entry_version=13)
    sr = lease1.state["source"]["sourceRevisionId"]
    publish_values(lease1, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
    snap1 = deepcopy(lease1.latest_snapshot)
    val_a = snap1["values"][0]

    # Gen 2: adopt selecting A, split into B and C, finalize.
    lease2 = _make_pg_lease(site_schema, entry_version=13)
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": [val_a["id"]]}}, "snapshot": deepcopy(snap1)}
    publish_values(lease2, {"site": "Hill"}, scope_b, record=1, primary=scope_b, complete=True)
    publish_values(lease2, {"site": "Lake"}, scope_c, record=2, primary=scope_c, complete=True)
    lease2.state["recordScopes"] = {0: scope_b, 1: scope_c}
    publish_final(lease2, {"strategy": "catalog", "records": [{"site": "Hill"}, {"site": "Lake"}], "calls": [], "issues": []})
    # R8-14 mutation killer: assert RAW final publication payload consolidates complete overlapping membership.
    _, _, raw_final_cov = lease2.raw_publications[-1]
    raw_cs = raw_final_cov["completedScopes"]
    assert {digest(s) for s in raw_cs[key_a]["scopes"]} == {key_a, key_b, key_c}
    assert {digest(s) for s in raw_cs[key_b]["scopes"]} == {key_b, key_a}
    assert {digest(s) for s in raw_cs[key_c]["scopes"]} == {key_c, key_a}
    snap2 = deepcopy(lease2.latest_snapshot)
    by_val = {v["modelValue"]: v["id"] for v in snap2["values"]}

    canonical_final_cs = None
    for reread_tag, select_tag, expected_visible, expected_masked in (
        ("B", "C", "Lake", "Hill"),
        ("C", "B", "Hill", "Lake"),
    ):
        reread_scope = scope_b if reread_tag == "B" else scope_c
        reread_text = "Hill" if reread_tag == "B" else "Lake"
        reread_ord = 1 if reread_tag == "B" else 2
        for finalized_gen3 in (False, True):
            for key_order in permutations((key_a, key_b, key_c)):
                permuted_snap2 = deepcopy(snap2)
                orig_cs = permuted_snap2["coverage"]["completedScopes"]
                permuted_snap2["coverage"]["completedScopes"] = {k: orig_cs[k] for k in key_order}
                lease3 = _make_pg_lease(site_schema, entry_version=13)
                lease3.state["source"]["sourceRevisionId"] = sr
                lease3.latest_snapshot = deepcopy(permuted_snap2)
                lease3.historical = {
                    "manifest": {"coverage": {"reprocessValueIds": [by_val[reread_text]]}},
                    "snapshot": deepcopy(permuted_snap2),
                }
                publish_values(lease3, {"site": reread_text}, reread_scope, record=reread_ord, primary=reread_scope, complete=True)
                if finalized_gen3:
                    lease3.state["recordScopes"] = {0: reread_scope}
                    publish_final(lease3, {"strategy": "catalog", "records": [{"site": reread_text}], "calls": [], "issues": []})
                    if reread_tag == "B":
                        _, _, raw_g3_cov = lease3.raw_publications[-1]
                        if canonical_final_cs is None:
                            canonical_final_cs = raw_g3_cov["completedScopes"]
                        else:
                            assert raw_g3_cov["completedScopes"] == canonical_final_cs
                snap3 = deepcopy(lease3.latest_snapshot)
                reread_key = digest(reread_scope)
                disjoint_key = key_c if reread_tag == "B" else key_b
                assert disjoint_key not in {digest(s) for s in snap3["coverage"]["completedScopes"][reread_key]["scopes"]}

                # Gen 4: adopt selecting the OTHER sibling alone — ONLY that sibling is exposed!
                lease4 = _make_pg_lease(site_schema, entry_version=13)
                lease4.state["source"]["sourceRevisionId"] = sr
                lease4.historical = {
                    "manifest": {"coverage": {"reprocessValueIds": [by_val[expected_visible]]}},
                    "snapshot": deepcopy(snap3),
                }
                filt4 = CapturePlanner(lease4).filter_evidence(src)
                assert filt4.passages and expected_visible in filt4.passages[0].text
                assert expected_masked not in filt4.passages[0].text


def test_r8_02_legacy_overlapping_coverage_replay_avoids_23505_across_all_pins_and_readers(monkeypatch):
    """R8-02: Legacy Catalog selections (omitted/9, 10, 11, 12) preserve exact origin/dev per-entry filtering
    on overlapping legacy coverage entries so immutable historical `unified-records` plans never fail with 23505."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import record_identity

    site_schema = {"recordDescription": "One numbered site.", "schemaNodes": [{"id": "s", "name": "site", "type": "verbatim-string"}]}
    src = evidence("0. Keep\n1. Hill")
    whole_scope = [{"segment": "p1_s0", "start": 0, "end": 15}]
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]

    for legacy_pin in (None, 10, 11, 12):
        opts = {"defaults": 12, **({"entry_version": legacy_pin} if legacy_pin is not None else {})}
        asked = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": opts})

        def make_legacy_hist(sr):
            r_whole, r_keep = record_identity(sr, whole_scope), record_identity(sr, keep_scope)
            v_whole = digest([r_whole, "s"])
            hist = {
                "id": "hist-r802", "selectionId": "old-sel",
                "coverage": {
                    "completedScopes": {
                        digest(whole_scope): {"scope": whole_scope, "primary": whole_scope},
                        digest(keep_scope): {"scope": keep_scope, "primary": keep_scope},
                    },
                    "completedDocumentFields": {},
                },
                "values": [
                    {"id": v_whole, "recordId": r_whole, "fieldId": "s", "path": ["records", 0, "site"],
                     "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
                     "modelValue": "OldWhole", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
                    {"id": digest([r_keep, "s"]), "recordId": r_keep, "fieldId": "s", "path": ["records", 1, "site"],
                     "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
                     "modelValue": "Keep", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
                ],
            }
            return hist, v_whole

        # 1) Instruction reader:
        lease_i = _make_pg_lease(site_schema, entry_version=legacy_pin)
        hist_i, v_whole_i = make_legacy_hist(lease_i.state["source"]["sourceRevisionId"])
        lease_i.latest_snapshot = deepcopy(hist_i)
        lease_i.historical = {"manifest": {"coverage": {"snapshotId": "hist-r802", "reprocessValueIds": [v_whole_i]}}, "snapshot": deepcopy(hist_i)}
        base_manifest_i = {
            "plannerVersion": 1, "selectionId": lease_i.state["selection"]["id"],
            "sourceGeneration": lease_i.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": "hist-r802"},
        }
        lease_i.plans["unified-records"] = {"id": "base-i", "stage": "unified-records", "digest": digest(base_manifest_i), "manifest": base_manifest_i}
        filt_i = CapturePlanner(lease_i).filter_evidence(src)
        assert filt_i.passages[0].text == "       \n1. Hill"
        _run_instruct_durable(
            filt_i, asked, lease_i,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin")
                else ({"children": []} if s.startswith("You list the records printed inside")
                      else {"site": {"value": "Hill", "quote": "Hill"}})
            ),
        )

        # 2) GLiFormer reader:
        lease_g = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_g.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_g.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        hist_g, v_whole_g = make_legacy_hist(lease_g.state["source"]["sourceRevisionId"])
        lease_g.latest_snapshot = deepcopy(hist_g)
        lease_g.historical = {"manifest": {"coverage": {"snapshotId": "hist-r802", "reprocessValueIds": [v_whole_g]}}, "snapshot": deepcopy(hist_g)}
        base_manifest_g = {
            "plannerVersion": 1, "selectionId": lease_g.state["selection"]["id"],
            "sourceGeneration": lease_g.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": "hist-r802"},
        }
        lease_g.plans["unified-records"] = {"id": "base-g", "stage": "unified-records", "digest": digest(base_manifest_g), "manifest": base_manifest_g}
        filt_g = CapturePlanner(lease_g).filter_evidence(src)
        assert filt_g.passages[0].text == "       \n1. Hill"
        _drive_native_durable(
            monkeypatch, filt_g, asked, lease_g,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin") else {"children": []}
            ),
            lambda _t: [{"site": "Hill"}],
        )


def test_r8_06_legacy_native_variable_row_cardinality_preserves_attribution(monkeypatch):
    """R8-06: Historical native GLiFormer pins (omitted/9, 10, 11, 12) keep immutable `unified-records` manifests
    while deriving per-row scopes from actual returned native rows (both 0-row->1-row and 2-row-per-entry)."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src3 = evidence("0. Keep\n1. Hill\n2. Dale")
    src2 = evidence("0. Keep\n1. Hill")
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]
    dale_scope = [{"segment": "p1_s0", "start": 16, "end": 23}]

    for legacy_pin in (None, 10, 11, 12):
        opts = {"defaults": 12, **({"entry_version": legacy_pin} if legacy_pin is not None else {})}
        asked = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": opts})

        # Reproduction A: Hill returns 0 rows, Dale returns 1 row -> Dale gets dale_scope (never Hill's), zero provisional nulls!
        lease_a = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_a.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_a.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        sr_a = lease_a.state["source"]["sourceRevisionId"]
        r_keep_a = record_identity(sr_a, keep_scope)
        hist_a = {
            "id": "hist-r806a", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}}, "completedDocumentFields": {}},
            "values": [{"id": digest([r_keep_a, "s"]), "recordId": r_keep_a, "fieldId": "s", "path": ["records", 0, "site"],
                        "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
                        "modelValue": "Keep", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []}],
        }
        lease_a.latest_snapshot = deepcopy(hist_a)
        lease_a.historical = {"manifest": {"coverage": {"snapshotId": "hist-r806a", "reprocessValueIds": []}}, "snapshot": deepcopy(hist_a)}
        base_man_a = {
            "plannerVersion": 1, "selectionId": lease_a.state["selection"]["id"],
            "sourceGeneration": lease_a.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0},
                      {"key": digest(dale_scope), "scope": dale_scope, "ordinal": 1}],
            "coverage": {"primaryScopes": [hill_scope, dale_scope], "historicalSnapshot": "hist-r806a"},
        }
        lease_a.plans["unified-records"] = {"id": "base-a", "stage": "unified-records", "digest": digest(base_man_a), "manifest": base_man_a}
        filt_a = CapturePlanner(lease_a).filter_evidence(src3)
        _drive_native_durable(
            monkeypatch, filt_a, asked, lease_a,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."], ["L2", "record", "2."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin") else {"children": []}
            ),
            lambda t: [{"site": "Dale"}] if "Dale" in t else [],
        )
        vals_a = sorted(lease_a.latest_snapshot["values"], key=lambda v: v["path"][1])
        assert [(v["modelValue"], v["recordId"], v["path"][1], v["grounding"]) for v in vals_a] == [
            ("Keep", r_keep_a, 0, "grounded"),
            ("Dale", record_identity(sr_a, dale_scope), 1, "ungrounded"),
        ]

        # Reproduction B: Hill returns 2 rows -> row 0 gets hill_scope, row 1 gets {"ranges": hill_scope, "row": 1}, no ValueError!
        lease_b = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_b.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_b.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        sr_b = lease_b.state["source"]["sourceRevisionId"]
        r_keep_b = record_identity(sr_b, keep_scope)
        hist_b = {
            "id": "hist-r806b", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}}, "completedDocumentFields": {}},
            "values": [{"id": digest([r_keep_b, "s"]), "recordId": r_keep_b, "fieldId": "s", "path": ["records", 0, "site"],
                        "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
                        "modelValue": "Keep", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []}],
        }
        lease_b.latest_snapshot = deepcopy(hist_b)
        lease_b.historical = {"manifest": {"coverage": {"snapshotId": "hist-r806b", "reprocessValueIds": []}}, "snapshot": deepcopy(hist_b)}
        base_man_b = {
            "plannerVersion": 1, "selectionId": lease_b.state["selection"]["id"],
            "sourceGeneration": lease_b.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0}],
            "coverage": {"primaryScopes": [hill_scope], "historicalSnapshot": "hist-r806b"},
        }
        lease_b.plans["unified-records"] = {"id": "base-b", "stage": "unified-records", "digest": digest(base_man_b), "manifest": base_man_b}
        filt_b = CapturePlanner(lease_b).filter_evidence(src2)
        _drive_native_durable(
            monkeypatch, filt_b, asked, lease_b,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin") else {"children": []}
            ),
            lambda _t: [{"site": "R0"}, {"site": "R1"}],
        )
        vals_b = sorted(lease_b.latest_snapshot["values"], key=lambda v: v["path"][1])
        assert [(v["modelValue"], v["recordId"], v["path"][1]) for v in vals_b] == [
            ("Keep", r_keep_b, 0),
            ("R0", record_identity(sr_b, hill_scope), 1),
            ("R1", record_identity(sr_b, {"ranges": hill_scope, "row": 1}), 2),
        ]


def test_r8_13_catalog_double_rejects_invalid_values_proofs_and_empty_score_sources():
    """R8-13 & R9-13: Shared in-memory double enforces SQL 22023/23505/55000 validity checks."""
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    lease = _make_pg_lease(site_schema)
    sel = lease.state["selection"]["id"]
    base_val = {
        "id": "v1", "recordId": "r1", "fieldId": "s", "path": ["records", 0, "site"],
        "selectionId": sel, "schemaRevisionId": lease.state["selection"]["schemaRevisionId"],
        "node": site_schema["schemaNodes"][0], "modelValue": None, "evidence": [],
        "grounding": "ungrounded", "processing": "failed", "lineage": [],
    }
    # Valid `processing="failed"` accepted; missing modelValue/evidence/lineage rejected.
    lease.call("publish_snapshot", "snap-failed-ok", sel, [base_val], {})
    for missing in ("modelValue", "evidence", "lineage"):
        bad = {k: v for k, v in base_val.items() if k != missing}
        with pytest.raises(ValueError, match="22023"):
            lease.call("publish_snapshot", f"snap-miss-{missing}", sel, [bad], {})
    # Bad finalizedAttempt proofs (empty, wrong attempt, wrong generation, extra key) rejected.
    good_proof = {"attemptId": lease.attempt, "selectionId": sel, "generation": lease.state["generation"], "complete": True}
    for bad_proof in (
        {},
        {**good_proof, "attemptId": "other-attempt"},
        {**good_proof, "generation": 999},
        {**good_proof, "extra": 1},
    ):
        with pytest.raises(ValueError, match="22023"):
            lease.call("publish_snapshot", "snap-bad-proof", sel, [], {"finalizedAttempt": bad_proof})
    # Unknown checkpoint rejected BY DEFAULT even before any register_checkpoint call (R10-10)!
    with pytest.raises(ValueError, match="22023"):
        lease.call("stage_review_tokens", "snap-tok-default-unknown", [
            {"path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
             "sources": [{"captureId": "cap-unregistered", "inputDigest": "a" * 64}]},
        ])
    # All 10 SQL-parity negative checks on DurableLeaseDouble (R10-10):
    with pytest.raises(ValueError, match="22023"):
        lease.call("publish_plan", "p-empty", "unified-records", {})
    for bad_row in (
        {**base_val, "path": [-1]},
        {**base_val, "evidence": [{}]},
        {**base_val, "lineage": [1]},
        {**base_val, "modelValue": {"wrong": "type"}, "processing": "saved"},
        {**base_val, "schemaRevisionId": "wrong-rev"},
        {**base_val, "fieldId": "unknown-field"},
        {**base_val, "node": {"id": "s", "name": "site", "type": "integer"}},
        {**base_val, "processing": "saved", "disagreement": [{"bad": True}]},
    ):
        with pytest.raises(ValueError, match="22023"):
            lease.call("publish_snapshot", "snap-bad-row", sel, [bad_row], {})
    # Duplicate snapshot identity checked BEFORE retained-value validation (23505 on conflicting malformed payload).
    with pytest.raises(RuntimeError, match="23505"):
        lease.call("publish_snapshot", "snap-failed-ok", sel, [{"bad": True}], {})
    # Empty sources for numeric score rejected; unknown checkpoint origin rejected when registry active.
    with pytest.raises(ValueError, match="22023"):
        lease.call("stage_review_tokens", "snap-tok", [
            {"path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1, "sources": []},
        ])
    lease.register_checkpoint("cap-1", "a" * 64)
    with pytest.raises(ValueError, match="22023"):
        lease.call("stage_review_tokens", "snap-tok-unknown", [
            {"path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
             "sources": [{"captureId": "cap-unknown", "inputDigest": "a" * 64}]},
        ])
    good_rows = [{"path": ["records", 0, "site"], "valueId": "v1", "modelValue": "Hill", "score": -0.1,
                  "sources": [{"captureId": "cap-1", "inputDigest": "a" * 64}]}]
    # R11-08: JSONB numeric equality (1 == 1.0 rejected as duplicate disagreement alternative), generation-scoped
    # plan uniqueness (same stage permitted in generation 2 with new selection/manifest), and begin_call in-flight check.
    num_schema = {"recordDescription": "Num", "schemaNodes": [{"id": "n", "name": "n", "type": "number"}]}
    lease_num = _make_pg_lease(num_schema, entry_version=13)
    sel_num = lease_num.state["selection"]["id"]
    dup_num_row = {
        "id": "v-num", "recordId": "r-num", "fieldId": "n", "path": ["records", 0, "n"],
        "selectionId": sel_num, "schemaRevisionId": lease_num.state["selection"]["schemaRevisionId"],
        "node": num_schema["schemaNodes"][0], "modelValue": None, "evidence": [],
        "grounding": "ungrounded", "processing": "saved", "lineage": [],
        "disagreement": [{"path": [], "alternatives": [
            {"value": 1, "segments": ["p1_s0"]}, {"value": 1.0, "segments": ["p1_s0"]},
        ]}],
    }
    with pytest.raises(ValueError, match="22023"):
        lease_num.call("publish_snapshot", "snap-dup-num", sel_num, [dup_num_row], {})
    m1 = {"plannerVersion": 1, "selectionId": sel, "sourceGeneration": lease.state["source"]["generation"],
          "units": [{"key": "u1"}], "coverage": {}}
    lease.call("publish_plan", "p-g1", "unified-records", m1)
    with pytest.raises(RuntimeError, match="23505"):
        lease.call("publish_plan", "p-g1-conflict", "unified-records", {**m1, "units": [{"key": "u2"}]})
    lease.state["generation"] = 2
    lease.state["selection"]["id"] = "sel-gen-2"
    m2 = {"plannerVersion": 1, "selectionId": "sel-gen-2", "sourceGeneration": lease.state["source"]["generation"],
          "units": [{"key": "u2"}], "coverage": {}}
    assert lease.call("publish_plan", "p-g2", "unified-records", m2)["generation"] == 2
    lease.state["generation"] = 1
    lease.state["selection"]["id"] = sel
    lease.call("begin_call", "cap-in-flight")
    with pytest.raises(ValueError, match="22023"):
        lease.call("publish_snapshot", "snap-inflight", sel, [], {"finalizedAttempt": good_proof})
    lease.call("fail_call", "cap-in-flight")
    # Eligible already-published finalized snapshot acknowledges first stage without adding rows.
    lease.call("publish_snapshot", "snap-old-final", sel, [], {"finalizedAttempt": good_proof})
    assert lease.call("stage_review_tokens", "snap-old-final", good_rows) is True
    assert "snap-old-final" not in lease.staged_tokens
    # Modifying previously staged rows after publication raises 55000 (NOT 23505).
    assert lease.call("stage_review_tokens", "snap-staged-final", good_rows) is True
    lease.call("publish_snapshot", "snap-staged-final", sel, [], {"finalizedAttempt": good_proof})
    assert lease.call("stage_review_tokens", "snap-staged-final", good_rows) is True
    with pytest.raises(RuntimeError, match="55000"):
        lease.call("stage_review_tokens", "snap-staged-final", [{**good_rows[0], "modelValue": "Other"}])


def test_r9_01_historical_only_workflow_publishes_and_acknowledges_for_catalog_and_article(monkeypatch):
    """R9-01: Full unwrapped `extract_workflow()` -> `plan_next()` -> `publish_result()` -> `acknowledge()`
    completes cleanly without KeyError('strategy') for both Article and Catalog historical-only adoptions."""
    import inspect
    from contextlib import nullcontext
    from kei_exp.kie.extract.durable import digest
    from kei_exp.kie.extract.retained import record_identity
    from kei_exp.workflows import durable_extract as worker_mod

    src = evidence("Hill 42")
    mask_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    schema_tree = {
        "recordDescription": "Records",
        "schemaNodes": [
            {"id": "s", "name": "site", "type": "string"},
            {"id": "n", "name": "number", "type": "integer"},
        ],
    }

    for strategy, scope_val, options in (
        ("article", "document", {"strategy": "article", "article": {"context": "full", "grounding": "semantic", "reading": "source_spans", "batches_version": 2}}),
        ("catalog", mask_scope, {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 13}}),
    ):
        lease = _make_pg_lease(schema_tree, entry_version=13)
        lease.state["effective"]["options"] = options
        sr = lease.state["source"]["sourceRevisionId"]
        rid = record_identity(sr, scope_val)
        hist = {
            "id": f"hist-r901-{strategy}", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(mask_scope): {"scope": scope_val, "primary": mask_scope}}, "completedDocumentFields": {}},
            "values": [{
                "id": digest([rid, "s"]), "recordId": rid, "fieldId": "s", "path": ["records", 0, "site"],
                "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": schema_tree["schemaNodes"][0],
                "modelValue": "Hill", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": [],
            }],
        }
        lease.latest_snapshot = deepcopy(hist)
        lease.historical = {"manifest": {"coverage": {"snapshotId": hist["id"], "reprocessValueIds": []}}, "snapshot": deepcopy(hist)}
        req = run.ExtractRequest(schema=schema_tree, options=options)
        acked = []
        monkeypatch.setattr(worker_mod, "coordinator", lambda: None)
        monkeypatch.setattr(worker_mod, "Lease", lambda _c, _e, _a: nullcontext(lease))
        monkeypatch.setattr(worker_mod, "effective", lambda _l: (req, Router(CountingChat(lambda *_: {}), CountingChat(lambda *_: {}))))
        monkeypatch.setattr(worker_mod, "planned_source", lambda _l, planner: (None, planner.filter_evidence(src)))
        monkeypatch.setattr(worker_mod, "plan_next", inspect.unwrap(worker_mod.plan_next))
        monkeypatch.setattr(worker_mod, "publish_result", inspect.unwrap(worker_mod.publish_result))
        monkeypatch.setattr(worker_mod, "acknowledge", lambda e, a, complete, failure: (acked.append((complete, failure)), "COMPLETED")[1])

        out = inspect.unwrap(worker_mod.extract_workflow)(
            {"protocol": 1, "extraction_id": "ext-1", "attempt_id": lease.attempt}
        )
        assert out == {"status": "COMPLETED"}
        assert acked == [(True, None)]
        assert lease.latest_snapshot["coverage"]["finalizedAttempt"]["complete"] is True
        # No fabricated `number` absence row!
        assert [v["fieldId"] for v in lease.latest_snapshot["values"]] == ["s"]


def test_r9_05_interrupted_origin_dev_native_placeholders_reconcile_without_collision(monkeypatch):
    """R9-05: Pre-upgrade interrupted `origin/dev` empty native placeholders (provisional/unprocessed nulls
    written under the current selection for Hill/Dale) reconcile cleanly to non-colliding absent rows when
    Hill returns 0 rows and Dale returns 1 row (both with and without historical Keep, across all legacy pins)."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src3 = evidence("0. Keep\n1. Hill\n2. Dale")
    src2 = evidence("1. Hill\n2. Dale")
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 7}]
    hill_scope = [{"segment": "p1_s0", "start": 8, "end": 15}]
    dale_scope = [{"segment": "p1_s0", "start": 16, "end": 23}]
    hill_scope2 = [{"segment": "p1_s0", "start": 0, "end": 7}]
    dale_scope2 = [{"segment": "p1_s0", "start": 8, "end": 15}]

    for legacy_pin in (None, 10, 11, 12):
        opts = {"defaults": 12, **({"entry_version": legacy_pin} if legacy_pin is not None else {})}
        asked = run.ExtractRequest(schema=site_schema, options={"strategy": "catalog", "unified": opts})

        # 1) With historical Keep at ordinal 0 + pre-upgrade empty Hill(ord 0) & Dale(ord 1) placeholders:
        lease_h = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_h.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_h.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        sr_h = lease_h.state["source"]["sourceRevisionId"]
        r_keep = record_identity(sr_h, keep_scope)
        hist_h = {
            "id": "hist-r905", "selectionId": "old-sel",
            "coverage": {"completedScopes": {digest(keep_scope): {"scope": keep_scope, "primary": keep_scope}}, "completedDocumentFields": {}},
            "values": [{"id": digest([r_keep, "s"]), "recordId": r_keep, "fieldId": "s", "path": ["records", 0, "site"],
                        "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
                        "modelValue": "Keep", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []}],
        }
        lease_h.latest_snapshot = deepcopy(hist_h)
        lease_h.historical = {"manifest": {"coverage": {"snapshotId": "hist-r905", "reprocessValueIds": []}}, "snapshot": deepcopy(hist_h)}
        # Simulate pre-upgrade `origin/dev` empty native live publications under the current selection!
        for ord_i, sc in enumerate((hill_scope, dale_scope)):
            publish_values(lease_h, {}, sc, record=ord_i, links=[], primary=sc, field_ids={"s"}, historical=lease_h.historical)
        base_man_h = {
            "plannerVersion": 1, "selectionId": lease_h.state["selection"]["id"],
            "sourceGeneration": lease_h.state["source"]["generation"],
            "units": [{"key": digest(hill_scope), "scope": hill_scope, "ordinal": 0},
                      {"key": digest(dale_scope), "scope": dale_scope, "ordinal": 1}],
            "coverage": {"primaryScopes": [hill_scope, dale_scope], "historicalSnapshot": "hist-r905"},
        }
        lease_h.plans["unified-records"] = {"id": "base-h", "stage": "unified-records", "digest": digest(base_man_h), "manifest": base_man_h}
        filt_h = CapturePlanner(lease_h).filter_evidence(src3)
        res_h = _drive_native_durable(
            monkeypatch, filt_h, asked, lease_h,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."], ["L2", "record", "2."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin") else {"children": []}
            ),
            lambda t: [{"site": "Dale"}] if "Dale" in t else [],
        )
        # Replay publish_final idempotently — zero 23505!
        publish_final(lease_h, res_h)
        vals_h = sorted(lease_h.latest_snapshot["values"], key=lambda v: v["path"][1])
        assert [(v["modelValue"], v["path"][1], v["grounding"], v["processing"]) for v in vals_h] == [
            ("Keep", 0, "grounded", "saved"),
            ("Dale", 1, "ungrounded", "saved"),
            (None, 2, "ungrounded", "absent"),
        ]
        assert len({v["path"][1] for v in vals_h}) == 3

        # 2) Fresh non-adoption interrupted after pre-upgrade empty Hill(ord 0) placeholder:
        lease_f = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_f.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease_f.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        publish_values(lease_f, {}, hill_scope2, record=0, links=[], primary=hill_scope2, field_ids={"s"}, historical=lease_f.historical)
        base_man_f = {
            "plannerVersion": 1, "selectionId": lease_f.state["selection"]["id"],
            "sourceGeneration": lease_f.state["source"]["generation"],
            "units": [{"key": digest(hill_scope2), "scope": hill_scope2, "ordinal": 0},
                      {"key": digest(dale_scope2), "scope": dale_scope2, "ordinal": 1}],
            "coverage": {"primaryScopes": [hill_scope2, dale_scope2], "historicalSnapshot": None},
        }
        lease_f.plans["unified-records"] = {"id": "base-f", "stage": "unified-records", "digest": digest(base_man_f), "manifest": base_man_f}
        res_f = _drive_native_durable(
            monkeypatch, src2, asked, lease_f,
            lambda s, u, sp: (
                {"places": [["L1", "record", "1."], ["L2", "record", "2."]], "begins_inside_record": False, "ends_inside_record": False}
                if s.startswith("You find where records begin") else {"children": []}
            ),
            lambda t: [{"site": "Dale"}] if "Dale" in t else [],
        )
        publish_final(lease_f, res_f)
        vals_f = sorted(lease_f.latest_snapshot["values"], key=lambda v: v["path"][1])
        assert [(v["modelValue"], v["path"][1], v["grounding"], v["processing"]) for v in vals_f] == [
            ("Dale", 0, "ungrounded", "saved"),
            (None, 1, "ungrounded", "absent"),
        ]


def test_r9_06_live_split_coverage_preserves_ancestor_membership_in_both_orders_and_replay():
    """R9-06: Live `CapturePlanner.saved_record()` for split children B and C (WITHOUT finalizing)
    preserves complete ancestor membership `{A, B, C}` on the raw ancestor payload in BOTH publication
    orders (`B then C` and `C then B`), and replay produces zero 23505 and zero extra snapshot version."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_values

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 9}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]
    key_a, key_b, key_c = digest(scope_a), digest(scope_b), digest(scope_c)

    lease1 = _make_pg_lease(site_schema, entry_version=13)
    sr = lease1.state["source"]["sourceRevisionId"]
    publish_values(lease1, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
    snap1 = deepcopy(lease1.latest_snapshot)
    val_a = snap1["values"][0]

    for order in (("B", "C"), ("C", "B")):
        lease2 = _make_pg_lease(site_schema, entry_version=13)
        lease2.state["source"]["sourceRevisionId"] = sr
        lease2.latest_snapshot = deepcopy(snap1)
        lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": [val_a["id"]]}}, "snapshot": deepcopy(snap1)}
        planner = CapturePlanner(lease2)
        specs = {"B": ({"site": "Hill"}, scope_b, 1), "C": ({"site": "Lake"}, scope_c, 2)}
        for tag in order:
            fields, sc, ord_i = specs[tag]
            planner.saved_record(fields, sc, record=ord_i, primary=sc, links=[], scope_index=-1)
        # Assert RAW second live publication payload has complete `{A, B, C}` on ancestor key A!
        _, _, raw_second_cov = lease2.raw_publications[-1]
        assert {digest(s) for s in raw_second_cov["completedScopes"][key_a]["scopes"]} == {key_a, key_b, key_c}
        assert {digest(s) for s in lease2.latest_snapshot["coverage"]["completedScopes"][key_a]["scopes"]} == {key_a, key_b, key_c}
        # Replay BOTH live publications — MUST NOT conflict (23505) or advance snapshot version!
        ver_before = lease2.snapshot_version
        for tag in order:
            fields, sc, ord_i = specs[tag]
            planner.saved_record(fields, sc, record=ord_i, primary=sc, links=[], scope_index=-1)
        assert lease2.snapshot_version == ver_before


def test_r9_07_legacy_pins_preserve_exact_owner_scope_filtering_on_grouped_cuts():
    """R9-07: Legacy Catalog pins (omitted/9, 10, 11, 12) match exact `origin/dev` owner-only filtering
    even when given a grouped A/B/C coverage snapshot."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src = evidence("Hill Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 9}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]

    lease1 = _make_pg_lease(site_schema, entry_version=13)
    sr = lease1.state["source"]["sourceRevisionId"]
    publish_values(lease1, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
    snap1 = deepcopy(lease1.latest_snapshot)
    lease2 = _make_pg_lease(site_schema, entry_version=13)
    lease2.state["source"]["sourceRevisionId"] = sr
    lease2.latest_snapshot = deepcopy(snap1)
    lease2.historical = {"manifest": {"coverage": {"reprocessValueIds": [snap1["values"][0]["id"]]}}, "snapshot": deepcopy(snap1)}
    publish_values(lease2, {"site": "Hill"}, scope_b, record=1, primary=scope_b, complete=True)
    publish_values(lease2, {"site": "Lake"}, scope_c, record=2, primary=scope_c, complete=True)
    lease2.state["recordScopes"] = {0: scope_b, 1: scope_c}
    publish_final(lease2, {"strategy": "catalog", "records": [{"site": "Hill"}, {"site": "Lake"}], "calls": [], "issues": []})
    grouped_snap = deepcopy(lease2.latest_snapshot)
    by_val = {v["modelValue"]: v["id"] for v in grouped_snap["values"]}

    for legacy_pin in (None, 10, 11, 12):
        # Selecting Hill alone (B): owner A still masks [0,9) -> empty passages (exact origin/dev behavior).
        lease_b = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_b.state["source"]["sourceRevisionId"] = sr
        lease_b.historical = {"manifest": {"coverage": {"reprocessValueIds": [by_val["Hill"]]}}, "snapshot": deepcopy(grouped_snap)}
        assert CapturePlanner(lease_b).filter_evidence(src).passages == ()
        # Selecting Hill Lake alone (A): owners B & C still mask [0,4) and [5,9) -> empty passages (exact origin/dev).
        lease_a = _make_pg_lease(site_schema, entry_version=legacy_pin)
        lease_a.state["source"]["sourceRevisionId"] = sr
        lease_a.historical = {"manifest": {"coverage": {"reprocessValueIds": [by_val["Hill Lake"]]}}, "snapshot": deepcopy(grouped_snap)}
        assert CapturePlanner(lease_a).filter_evidence(src).passages == ()


def test_r9_14_contaminated_completed_scopes_filtered_by_spatial_relevance():
    """R9-14: Independently kills removing spatial `relevant_members` filtering in `durable.py:filter_evidence`:
    even if a contaminated snapshot lists disjoint sibling C inside B's `scopes`, selecting C alone keeps B masked."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src = evidence("Hill Lake")
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 4}]
    scope_c = [{"segment": "p1_s0", "start": 5, "end": 9}]
    lease = _make_pg_lease(site_schema, entry_version=13)
    sr = lease.state["source"]["sourceRevisionId"]
    rb, rc = record_identity(sr, scope_b), record_identity(sr, scope_c)
    vc = digest([rc, "s"])
    contaminated_snap = {
        "id": "hist-contam", "selectionId": "old-sel",
        "coverage": {
            "completedScopes": {
                digest(scope_b): {"scope": scope_b, "scopes": [scope_b, scope_c], "primary": scope_b},
                digest(scope_c): {"scope": scope_c, "scopes": [scope_c], "primary": scope_c},
            },
            "completedDocumentFields": {},
        },
        "values": [
            {"id": digest([rb, "s"]), "recordId": rb, "fieldId": "s", "path": ["records", 0, "site"],
             "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
             "modelValue": "Hill", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
            {"id": vc, "recordId": rc, "fieldId": "s", "path": ["records", 1, "site"],
             "selectionId": "old-sel", "schemaRevisionId": "old-rev", "node": site_schema["schemaNodes"][0],
             "modelValue": "Lake", "evidence": [], "grounding": "grounded", "processing": "saved", "lineage": []},
        ],
    }
    lease.historical = {"manifest": {"coverage": {"reprocessValueIds": [vc]}}, "snapshot": contaminated_snap}
    filt = CapturePlanner(lease).filter_evidence(src)
    assert filt.passages and "Lake" in filt.passages[0].text and "Hill" not in filt.passages[0].text


def test_r10_04_interrupted_multi_window_native_placeholders_reconcile_without_collision(monkeypatch):
    """R10-04: Pre-upgrade interrupted multi-window native entries (`entry_version=12, overlap=1`) whose live
    placeholder was keyed to the full 8-line discovery scope reconcile cleanly without ordinal collisions on both
    fresh and adopted runs while protecting genuine historical rows and preserving idempotent retry."""
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    eight_lines = "\n".join(f"L{i} tok{i} alpha beta gamma delta" for i in range(8))
    src = evidence(eight_lines)
    # Compute exact per-line full discovery scope matching `eight_lines`.
    full_scope = []
    pos = 0
    for line in eight_lines.splitlines():
        full_scope.append({"segment": "p1_s0", "start": pos, "end": pos + len(line)})
        pos += len(line) + 1
    asked = request(entry_version=12, overlap=1)
    schema_dict = asked.schema_.model_dump(by_alias=True, exclude_none=True)

    def _discover(_sys, _usr, _sp):
        return {"places": [["L1", "record", "L0"]], "begins_inside_record": False, "ends_inside_record": False}

    def _row_fn(text: str):
        tok = next(t for t in text.splitlines()[-1].split() if t.startswith("tok"))
        return [{"grave_id": tok}]

    for adopted in (False, True):
        lease = _make_pg_lease(schema_dict, entry_version=12)
        lease.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 20,
        }
        sr = lease.state["source"]["sourceRevisionId"]
        if adopted:
            hist_scope = [{"segment": "p0_s0", "start": 0, "end": 4}]
            publish_values(lease, {"grave_id": "Keep"}, hist_scope, record=0, primary=hist_scope, complete=True)
            hist_snap = deepcopy(lease.latest_snapshot)
            lease.state["selection"]["id"] = "sel-2"
            lease.state["generation"] = 2
            lease.attempt = "att-2"
            lease.historical = {"manifest": {"coverage": {"snapshotId": hist_snap["id"], "reprocessValueIds": []}},
                                "snapshot": deepcopy(hist_snap)}
        # Seed pre-upgrade worker's full-entry empty placeholder at ordinal 0 (or 1 when adopted).
        placeholder_ord = 1 if adopted else 0
        publish_values(lease, {}, full_scope, record=placeholder_ord, primary=full_scope)
        res = _drive_native_durable(monkeypatch, src, asked, lease, _discover, _row_fn, max_tokens=20)
        assert len(res["records"]) == 8
        publish_final(lease, res)  # idempotent retry

        vals_by_ord: dict[int, set[str]] = {}
        for row in lease.latest_snapshot["values"]:
            vals_by_ord.setdefault(row["path"][1], set()).add(row["recordId"])
        # Zero ordinal collisions across ALL records (saved + historical + reconciled placeholder)!
        assert all(len(rids) == 1 for rids in vals_by_ord.values()), vals_by_ord
        full_rid = record_identity(sr, full_scope)
        reconciled = [r for r in lease.latest_snapshot["values"] if r["recordId"] == full_rid]
        assert reconciled and all(
            r["grounding"] == "ungrounded" and r["processing"] == "absent" and r["lineage"] == ["native-empty-reconciled"]
            for r in reconciled
        )
        saved_rows = [r for r in lease.latest_snapshot["values"]
                      if r["fieldId"] == "id" and r["processing"] == "saved"]
        assert len(saved_rows) == (9 if adopted else 8)
        if adopted:
            assert any(r["modelValue"] == "Keep" for r in saved_rows)


def test_r10_05_persisted_pre_upgrade_native_planner_output_normalizes_scopes_at_publication():
    """R10-05: A persisted pre-upgrade `origin/dev` `planExtractionCallsV1` output (missing `emptyNativeScopes`,
    carrying positional discovery `scopes`, and returning 0 rows for entry 0 / 1 or 2 rows for entry 1) publishes
    every record under its exact canonical window/row scope at `publish_final()` across omitted/10/11/12 pins."""
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    keep_scope = [{"segment": "p1_s0", "start": 0, "end": 4}]
    hill_scope = [{"segment": "p1_s0", "start": 5, "end": 9}]
    dale_scope = [{"segment": "p1_s0", "start": 10, "end": 14}]

    for legacy_pin in (None, 10, 11, 12):
        lease = _make_pg_lease(site_schema, entry_version=legacy_pin)
        sr = lease.state["source"]["sourceRevisionId"]
        # Historical retained Keep at ordinal 0.
        publish_values(lease, {"site": "Keep"}, keep_scope, record=0, primary=keep_scope, complete=True)
        hist_snap = deepcopy(lease.latest_snapshot)
        lease.state["selection"]["id"] = "sel-2"
        lease.state["generation"] = 2
        lease.attempt = "att-2"
        lease.historical = {"manifest": {"coverage": {"snapshotId": hist_snap["id"], "reprocessValueIds": []}},
                            "snapshot": deepcopy(hist_snap)}
        # Pre-upgrade live placeholders for Hill (ordinal 0) and Dale (ordinal 1).
        publish_values(lease, {}, hill_scope, record=0, primary=hill_scope)
        publish_values(lease, {}, dale_scope, record=1, primary=dale_scope)
        # Exact persisted `origin/dev` planner output: Hill -> 0 rows, Dale -> 1 row, old positional scopes!
        lease.state["recordScopes"] = {0: hill_scope, 1: dale_scope}
        persisted_old_result = {
            "strategy": "catalog",
            "records": [{"site": "Dale"}],
            "discovery": {"entries": [{"id": 0, "ranges": hill_scope}, {"id": 1, "ranges": dale_scope}]},
            "native_fields": {"backend": "gliformer", "windows": [
                {"entry": 0, "ranges": hill_scope, "record_start": 0, "record_count": 0, "output": {"record": []}},
                {"entry": 1, "ranges": dale_scope, "record_start": 0, "record_count": 1, "output": {"record": [{"site": "Dale"}]}},
            ]},
            "calls": [], "issues": [], "completeness": {"processing": True},
        }
        publish_final(lease, persisted_old_result)
        publish_final(lease, persisted_old_result)  # idempotent retry

        vals = lease.latest_snapshot["values"]
        dale_row = next(v for v in vals if v["modelValue"] == "Dale")
        assert dale_row["recordId"] == record_identity(sr, dale_scope)
        assert dale_row["path"] == ["records", 1, "site"]
        hill_row = next(v for v in vals if v["recordId"] == record_identity(sr, hill_scope))
        assert hill_row["processing"] == "absent" and hill_row["lineage"] == ["native-empty-reconciled"]
        assert hill_row["path"][1] == 2
        assert len({v["path"][1] for v in vals}) == 3  # Keep=0, Dale=1, reconciled Hill=2 (zero collisions!)

    # Multi-row native output exceeding positional discovery scopes (2 rows from 1 entry) also succeeds without ValueError.
    lease_multi = _make_pg_lease(site_schema, entry_version=12)
    sr_m = lease_multi.state["source"]["sourceRevisionId"]
    lease_multi.state["recordScopes"] = {0: dale_scope}
    publish_final(lease_multi, {
        "strategy": "catalog",
        "records": [{"site": "Dale-A"}, {"site": "Dale-B"}],
        "discovery": {"entries": [{"id": 0, "ranges": dale_scope}]},
        "native_fields": {"backend": "gliformer", "windows": [
            {"entry": 0, "ranges": dale_scope, "record_start": 0, "record_count": 2,
             "output": {"record": [{"site": "Dale-A"}, {"site": "Dale-B"}]}},
        ]},
        "calls": [], "issues": [], "completeness": {"processing": True},
    })
    by_val = {v["modelValue"]: v for v in lease_multi.latest_snapshot["values"]}
    assert by_val["Dale-A"]["recordId"] == record_identity(sr_m, dale_scope)
    assert by_val["Dale-B"]["recordId"] == record_identity(sr_m, {"ranges": dale_scope, "row": 1})


def test_r10_07_native_split_live_publication_keeps_stable_ordinals_in_both_orders(monkeypatch):
    """R10-07: With retained ancestor A at ordinal 0 and native split entries B (0) and C (1), live native
    publication allocates B -> ordinal 1 and C -> ordinal 2 regardless of completion order, matching both
    Studio's partial projection and `publish_final()`."""
    from dataclasses import asdict
    from kei_exp.kie.extract import durable as durable_mod
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import NeedsCall
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src = evidence("1. Hill\n2. Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 15}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 7}]
    scope_c = [{"segment": "p1_s0", "start": 8, "end": 15}]
    asked = run.ExtractRequest(
        schema=site_schema,
        options={"strategy": "catalog", "models": {"fields": "gliformer"}, "unified": {"defaults": 12, "entry_version": 13}},
    )

    def _discover(_sys, _usr, _sp):
        return {"places": [["L1", "record", "1."], ["L2", "record", "2."]], "begins_inside_record": False, "ends_inside_record": False}

    class _TwoEntryNative(GLiFormerFields):
        def __init__(self):
            super().__init__("http://native.test")
        def info(self):
            return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192}
        def structure(self, text, schema, identity):
            return {
                "identity": identity,
                "input_tokens": len(text.split()) + 5,
                "output": {"record": [{"site": "Hill" if "Hill" in text else "Lake"}]},
                "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5},
            }

    class _LocalCounter(Counter):
        context_tokens = 8192
        def __init__(self, *_):
            self.info = {**Counter.info, "max_input_tokens": 8192}
        def request_tokens(self, system, user, schema=None):
            return len(user.split()) + 5

    monkeypatch.setattr(gliformer, "NativeCounter", _LocalCounter)

    for first_done in ("B", "C"):
        lease = _make_pg_lease(site_schema, entry_version=13)
        lease.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
        lease.state["effective"]["models"]["fields"]["nativeInfo"] = {
            "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
        }
        sr = lease.state["source"]["sourceRevisionId"]
        publish_values(lease, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
        hist_snap = deepcopy(lease.latest_snapshot)
        lease.state["selection"]["id"] = "sel-2"
        lease.state["generation"] = 2
        lease.attempt = "att-2"
        lease.historical = {"manifest": {"coverage": {"snapshotId": hist_snap["id"], "reprocessValueIds": [hist_snap["values"][0]["id"]]}},
                            "snapshot": deepcopy(hist_snap)}
        ctr = _LocalCounter()

        def _make_router():
            pl = durable_mod.CapturePlanner(lease)
            nat = _TwoEntryNative()
            nat.runtime = pl
            return pl, nat, Router(nat, CountingChat(_discover), pl)

        # Drive discovery / children rounds until BOTH native entries B and C are pending together.
        entry_units = {}
        for _ in range(10):
            planner, _, chat = _make_router()
            with pytest.raises(NeedsCall):
                run.dispatch(None, src, asked, chat, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
            pending = [u for u in lease.units.values() if u["id"] in planner.pending]
            native_pending = [u for u in pending if u["input"]["request"]["body"].get("kind") == "native"]
            if len(native_pending) == 2:
                for unit in native_pending:
                    body = unit["input"]["request"]["body"]
                    entry_units["B" if "Hill" in body["text"] else "C"] = unit
                break
            for unit in pending:
                body = unit["input"]["request"]["body"]
                if body.get("kind") == "native":
                    continue
                parsed = (
                    {"children": []} if body["stage"] == "children"
                    else _discover(body["system"], body["user"], body["schema"])
                )
                out = {"parsed": parsed, "calls": [asdict(Call(body["stage"], body["record"], 10, 10, 0.0, "stop", True, None, 10, 8192, body["max_tokens"]))]}
                lease.call("commit_output", unit["id"], unit["input"]["digest"], out)
        assert set(entry_units) == {"B", "C"}

        def _complete_native_unit(unit):
            body = unit["input"]["request"]["body"]
            back = _TwoEntryNative()
            parsed, call = gliformer.structure(
                back, record=body["record"], text=body["text"], schema=body["schema"],
                identity=body["identity"], counted=body["counted"], context=body["context"],
            )
            lease.call("commit_output", unit["id"], unit["input"]["digest"], {"parsed": parsed, "calls": [asdict(call)]})

        _complete_native_unit(entry_units[first_done])

        # Round 3: live-publishes `first_done` while sibling is still pending!
        planner, _, chat = _make_router()
        with pytest.raises(NeedsCall):
            run.dispatch(None, src, asked, chat, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
        saved_live = {v["modelValue"]: v["path"][1] for v in lease.latest_snapshot["values"]}
        assert saved_live["Hill Lake"] == 0
        if first_done == "B":
            assert saved_live["Hill"] == 1
        else:
            assert saved_live["Lake"] == 2

        # Round 4: complete remaining sibling -> final publication keeps exact same ordinals A=0, B=1, C=2!
        _complete_native_unit(entry_units["C" if first_done == "B" else "B"])
        planner, _, chat = _make_router()
        res = run.dispatch(None, src, asked, chat, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
        lease.state["recordScopes"] = dict(planner.scopes)
        publish_final(lease, res)
        final_ords = {v["modelValue"]: v["path"][1] for v in lease.latest_snapshot["values"]}
        assert final_ords == {"Hill Lake": 0, "Hill": 1, "Lake": 2}
        assert {v["recordId"] for v in lease.latest_snapshot["values"]} == {
            record_identity(sr, scope_a), record_identity(sr, scope_b), record_identity(sr, scope_c),
        }


def test_r11_04_r11_05_persisted_baseline_overlapping_and_multirow_native_preserve_cardinality_and_reprocessing():
    """R11-04 & R11-05: Persisted pre-upgrade `origin/dev` overlapping 8-window native outputs (where windows 0 & 1
    share identical displayed `ranges = [L0, L1]` without `primary_ranges`) preserve all 8 records with 8 unique
    canonical primary scopes and complete `completedScopes` coverage so EVERY emitted window or sibling row
    (including 2-row `Dale-A`/`Dale-B`) can be independently reprocessed under v13."""
    from kei_exp.kie.extract.durable import CapturePlanner, digest
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    # Part 1 (R11-04 + R11-05): Actual 8-line, 8-window baseline overlapping native result without `primary_ranges`.
    eight_lines = "\n".join(f"L{i} tok{i} alpha beta gamma delta" for i in range(8))
    src8 = evidence(eight_lines)
    units = []
    pos = 0
    for line in eight_lines.splitlines():
        units.append({"segment": "p1_s0", "start": pos, "end": pos + len(line)})
        pos += len(line) + 1
    schema8 = request(entry_version=12, overlap=1).schema_.model_dump(by_alias=True, exclude_none=True)
    # Windows 0 and 1 BOTH have displayed ranges [u0, u1] (exact baseline `origin/dev` overlap=1 behavior!).
    baseline_windows = [
        {"entry": 0, "ranges": [units[0], units[1]], "record_start": 0, "record_count": 1, "output": {"record": [{"grave_id": "tok0"}]}},
        {"entry": 0, "ranges": [units[0], units[1]], "record_start": 1, "record_count": 1, "output": {"record": [{"grave_id": "tok1"}]}},
        *[
            {"entry": 0, "ranges": [units[i - 1], units[i]], "record_start": i, "record_count": 1,
             "output": {"record": [{"grave_id": f"tok{i}"}]}}
            for i in range(2, 8)
        ],
    ]
    persisted_eight = {
        "strategy": "catalog",
        "records": [{"grave_id": f"tok{i}"} for i in range(8)],
        "discovery": {"entries": [{"id": 0, "ranges": units}]},
        "native_fields": {"backend": "gliformer", "windows": baseline_windows},
        "calls": [], "issues": [], "completeness": {"processing": True},
    }

    for adopted in (False, True):
        lease = _make_pg_lease(schema8, entry_version=12)
        sr = lease.state["source"]["sourceRevisionId"]
        if adopted:
            hist_scope = [{"segment": "p0_s0", "start": 0, "end": 4}]
            publish_values(lease, {"grave_id": "Keep"}, hist_scope, record=0, primary=hist_scope, complete=True)
            hist_snap = deepcopy(lease.latest_snapshot)
            lease.state["selection"]["id"] = "sel-2"
            lease.state["generation"] = 2
            lease.attempt = "att-2"
            lease.historical = {"manifest": {"coverage": {"snapshotId": hist_snap["id"], "reprocessValueIds": []}},
                                "snapshot": deepcopy(hist_snap)}
        # Pre-upgrade discovery placeholder keyed to all 8 lines (`units`).
        publish_values(lease, {}, units, record=1 if adopted else 0, primary=units)
        lease.state["recordScopes"] = {0: units}
        publish_final(lease, persisted_eight)
        publish_final(lease, persisted_eight)  # idempotent retry

        saved_rows = [v for v in lease.latest_snapshot["values"] if v["fieldId"] == "id" and v["processing"] == "saved"]
        expected_saved = 9 if adopted else 8
        assert len(saved_rows) == expected_saved
        assert {v["modelValue"] for v in saved_rows if v["modelValue"] != "Keep"} == {f"tok{i}" for i in range(8)}
        # Every single tok0..tok7 has its exact disjoint single-line canonical scope!
        by_tok = {v["modelValue"]: v for v in saved_rows}
        for i in range(8):
            assert by_tok[f"tok{i}"]["recordId"] == record_identity(sr, [units[i]])
        # Adopting into BOTH v13 and preserved v12 and selecting tok2 alone unmasks ONLY line 2!
        for re_ver in (13, 12):
            re_lease = _make_pg_lease(schema8, entry_version=re_ver)
            re_lease.state["source"]["sourceRevisionId"] = sr
            re_lease.historical = {
                "manifest": {"coverage": {"snapshotId": lease.latest_snapshot["id"], "reprocessValueIds": [by_tok["tok2"]["id"]]}},
                "snapshot": deepcopy(lease.latest_snapshot),
            }
            filt = CapturePlanner(re_lease).filter_evidence(src8)
            assert filt.passages and "tok2" in filt.passages[0].text
            assert "tok0" not in filt.passages[0].text and "tok3" not in filt.passages[0].text

    # Part 2 (R11-05): First-generation persisted 2-row native entry (`Dale-A`, `Dale-B`) with pre-upgrade placeholder
    # writes complete canonical coverage so selecting `Dale-B` for v13 reprocessing unmasks its source!
    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    dale_scope = [{"segment": "p1_s0", "start": 10, "end": 14}]
    lease_m = _make_pg_lease(site_schema, entry_version=12)
    sr_m = lease_m.state["source"]["sourceRevisionId"]
    publish_values(lease_m, {}, dale_scope, record=0, primary=dale_scope)
    lease_m.state["recordScopes"] = {0: dale_scope}
    persisted_two = {
        "strategy": "catalog",
        "records": [{"site": "Dale-A"}, {"site": "Dale-B"}],
        "discovery": {"entries": [{"id": 0, "ranges": dale_scope}]},
        "native_fields": {"backend": "gliformer", "windows": [
            {"entry": 0, "ranges": dale_scope, "record_start": 0, "record_count": 2,
             "output": {"record": [{"site": "Dale-A"}, {"site": "Dale-B"}]}},
        ]},
        "calls": [], "issues": [], "completeness": {"processing": True},
    }
    publish_final(lease_m, persisted_two)
    publish_final(lease_m, persisted_two)
    by_val = {v["modelValue"]: v for v in lease_m.latest_snapshot["values"]}
    cs_entry = lease_m.latest_snapshot["coverage"]["completedScopes"][digest(dale_scope)]
    assert {"ranges": dale_scope, "row": 1} in cs_entry["scopes"]
    # R12-03: Selecting EITHER Dale-A or Dale-B unmasks its source under BOTH v13 AND Studio's preserved v12!
    for re_ver in (13, 12):
        for label in ("Dale-A", "Dale-B"):
            re_m = _make_pg_lease(site_schema, entry_version=re_ver)
            re_m.state["source"]["sourceRevisionId"] = sr_m
            re_m.historical = {
                "manifest": {"coverage": {"snapshotId": lease_m.latest_snapshot["id"], "reprocessValueIds": [by_val[label]["id"]]}},
                "snapshot": deepcopy(lease_m.latest_snapshot),
            }
            filt_m = CapturePlanner(re_m).filter_evidence(evidence("          Dale"))
            assert filt_m.passages and "Dale" in filt_m.passages[0].text


def test_r11_06_variable_cardinality_native_splits_keep_non_colliding_live_and_compact_final_ordinals(monkeypatch):
    """R11-06: Variable-cardinality native splits (`0-row B` and `2-row B` alongside retained `A0` and sibling `C`)
    maintain non-colliding provisional live ordinals in both completion orders and compact cleanly into contiguous,
    non-interleaved source-ordered sibling groups at final publication while preserving canonical recordIds."""
    from dataclasses import asdict
    from kei_exp.kie.extract import durable as durable_mod
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.durable import NeedsCall
    from kei_exp.kie.extract.retained import publish_final, publish_values, record_identity

    site_schema = {"recordDescription": "Site", "schemaNodes": [{"id": "s", "name": "site", "type": "string"}]}
    src = evidence("1. Hill\n2. Lake")
    scope_a = [{"segment": "p1_s0", "start": 0, "end": 15}]
    scope_b = [{"segment": "p1_s0", "start": 0, "end": 7}]
    scope_c = [{"segment": "p1_s0", "start": 8, "end": 15}]
    asked = run.ExtractRequest(
        schema=site_schema,
        options={"strategy": "catalog", "models": {"fields": "gliformer"}, "unified": {"defaults": 12, "entry_version": 13}},
    )

    def _discover(_sys, _usr, _sp):
        return {"places": [["L1", "record", "1."], ["L2", "record", "2."]], "begins_inside_record": False, "ends_inside_record": False}

    class _LocalCounter(Counter):
        context_tokens = 8192
        def __init__(self, *_):
            self.info = {**Counter.info, "max_input_tokens": 8192}
        def request_tokens(self, system, user, schema=None):
            return len(user.split()) + 5

    monkeypatch.setattr(gliformer, "NativeCounter", _LocalCounter)

    for b_rows, expected_final in (
        ([], {"Hill Lake": 0, "Lake": 1}),
        ([{"site": "Hill-1"}, {"site": "Hill-2"}], {"Hill Lake": 0, "Hill-1": 1, "Hill-2": 2, "Lake": 3}),
    ):
        class _VarNative(GLiFormerFields):
            def __init__(self):
                super().__init__("http://native.test")
            def info(self):
                return {"protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192}
            def structure(self, text, schema, identity):
                rows = b_rows if "Hill" in text else [{"site": "Lake"}]
                return {"identity": identity, "input_tokens": len(text.split()) + 5, "output": {"record": rows},
                        "diagnostics": {"raw_score": None, "effective_score": 1, "span_score": 0.5}}

        for first_done in ("B", "C"):
            lease = _make_pg_lease(site_schema, entry_version=13)
            lease.state["effective"]["models"]["fields"]["adapter"] = "gliformer"
            lease.state["effective"]["models"]["fields"]["nativeInfo"] = {
                "protocol": 1, "model": gliformer.MODEL, "identity": Counter.info["identity"], "max_input_tokens": 8192,
            }
            sr = lease.state["source"]["sourceRevisionId"]
            publish_values(lease, {"site": "Hill Lake"}, scope_a, record=0, primary=scope_a, complete=True)
            hist_snap = deepcopy(lease.latest_snapshot)
            lease.state["selection"]["id"] = "sel-2"
            lease.state["generation"] = 2
            lease.attempt = "att-2"
            lease.historical = {"manifest": {"coverage": {"snapshotId": hist_snap["id"], "reprocessValueIds": [hist_snap["values"][0]["id"]]}},
                                "snapshot": deepcopy(hist_snap)}
            ctr = _LocalCounter()

            def _make_router():
                pl = durable_mod.CapturePlanner(lease)
                nat = _VarNative()
                nat.runtime = pl
                return pl, Router(nat, CountingChat(_discover), pl)

            entry_units = {}
            for _ in range(10):
                pl, ch = _make_router()
                with pytest.raises(NeedsCall):
                    run.dispatch(None, src, asked, ch, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
                pending = [u for u in lease.units.values() if u["id"] in pl.pending]
                native_p = [u for u in pending if u["input"]["request"]["body"].get("kind") == "native"]
                if len(native_p) == 2:
                    for u in native_p:
                        entry_units["B" if "Hill" in u["input"]["request"]["body"]["text"] else "C"] = u
                    break
                for u in pending:
                    body = u["input"]["request"]["body"]
                    if body.get("kind") == "native":
                        continue
                    parsed = {"children": []} if body["stage"] == "children" else _discover(body["system"], body["user"], body["schema"])
                    lease.call("commit_output", u["id"], u["input"]["digest"],
                               {"parsed": parsed, "calls": [asdict(Call(body["stage"], body["record"], 10, 10, 0.0, "stop", True, None, 10, 8192, body["max_tokens"]))]})

            def _finish_u(u):
                body = u["input"]["request"]["body"]
                parsed, call = gliformer.structure(_VarNative(), record=body["record"], text=body["text"],
                                                   schema=body["schema"], identity=body["identity"],
                                                   counted=body["counted"], context=body["context"])
                lease.call("commit_output", u["id"], u["input"]["digest"], {"parsed": parsed, "calls": [asdict(call)]})

            _finish_u(entry_units[first_done])
            pl, ch = _make_router()
            with pytest.raises(NeedsCall):
                run.dispatch(None, src, asked, ch, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
            # Zero live ordinal collisions!
            live_ords = [v["path"][1] for v in lease.latest_snapshot["values"]]
            assert len(live_ords) == len(set(live_ords))

            _finish_u(entry_units["C" if first_done == "B" else "B"])
            pl, ch = _make_router()
            res = run.dispatch(None, src, asked, ch, counter={"fields": ctr, "reasoning": ctr}, chunks=2)
            lease.state["recordScopes"] = dict(pl.scopes)
            publish_final(lease, res)
            final_ords = {v["modelValue"]: v["path"][1] for v in lease.latest_snapshot["values"]}
            assert final_ords == expected_final
            if b_rows:
                assert {v["recordId"] for v in lease.latest_snapshot["values"]} == {
                    record_identity(sr, scope_a), record_identity(sr, scope_b),
                    record_identity(sr, {"ranges": scope_b, "row": 1}), record_identity(sr, scope_c),
                }


def test_r12_02_persisted_native_scope_recovery_inverts_asymmetric_plan_and_refuses_ambiguous_guesses():
    """R12-02: Persisted pre-upgrade multi-window native results recover exact `discovery.plan()` primary ranges
    even when trailing overlap is dropped asymmetrically (`AA\nBB\nCC\nDD12345`), and refuse to invent guessed
    primary slices when persisted displayed ranges are genuinely ambiguous."""
    from kei_exp.kie.extract.discovery import Unit, plan, ranges_json
    from kei_exp.kie.extract.retained import _native_record_scopes

    text = "AA\nBB\nCC\nDD12345"
    units = [Unit("p1_s0", a, b) for a, b in [(0, 2), (3, 5), (6, 8), (9, 16)]]
    windows = plan(
        units, {"p1_s0": text},
        lambda w: len("\n".join(text[x.start:x.end] for x in (*w.before, *w.primary, *w.after))) <= 10,
        overlap=1,
    )
    assert windows is not None and len(windows) == 3
    persisted = {
        "discovery": {"entries": [{"id": 0, "ranges": ranges_json(units)}]},
        "native_fields": {"windows": [
            {"entry": 0, "ranges": ranges_json([*w.before, *w.primary, *w.after]), "record_start": i, "record_count": 1}
            for i, w in enumerate(windows)
        ]},
    }
    got = _native_record_scopes(persisted, len(windows))
    assert got == [ranges_json(w.primary) for w in windows]
    assert got[1] == [{"segment": "p1_s0", "start": 6, "end": 8}]

    # Genuinely ambiguous persisted windows (two windows displaying identical full ranges over 4 units) must NEVER
    # invent arbitrary slices; they keep full displayed ranges with canonical sibling row disambiguation.
    ambiguous = {
        "discovery": {"entries": [{"id": 0, "ranges": ranges_json(units)}]},
        "native_fields": {"windows": [
            {"entry": 0, "ranges": ranges_json(units), "record_start": 0, "record_count": 1},
            {"entry": 0, "ranges": ranges_json(units), "record_start": 1, "record_count": 1},
        ]},
    }
    got_amb = _native_record_scopes(ambiguous, 2)
    assert got_amb == [ranges_json(units), {"ranges": ranges_json(units), "row": 1}]
