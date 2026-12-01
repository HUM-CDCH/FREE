"""The real method algorithms yield at every call and replay saved responses.

This tier uses an in-memory implementation of the coordination contract and
scripted providers. PostgreSQL fencing and process recovery have separate tiers.
"""
from copy import deepcopy
from dataclasses import asdict
from uuid import uuid4

import pytest

from kei_exp.kie.extract import calls, run, unified
from kei_exp.kie.extract.durable import Boundary, CapturePlanner, NeedsCall, digest
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.llm import Reply
from kei_exp.kie.extract import retained
from kei_exp.workflows import durable_extract as worker
from kei_exp.kie.extract.retained import publish_final, publish_values
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import SCHEMA, evidence, passages
from tests.test_unified_catalog import Model, evidence as unified_evidence, request as unified_request


class Counter(WordCounter):
    context_tokens = 40000


def test_saved_composite_retains_rule_spans_without_claiming_whole_value_grounded():
    tree={"recordDescription":"A work", "schemaNodes":[{"id":"work", "name":"work", "type":"object",
        "children":[{"id":"title", "name":"title", "type":"string"}, {"id":"selected", "name":"selected", "type":"boolean"}]}]}
    lease=MemoryLease(tree)
    link={"path":["records",0,"work","title"], "segment":"p1_s1", "page":1,
          "bbox_pt":None, "verbatim":True, "linked_by":"key", "spans":[{"segment":"p1_s1","start":7,"end":11}],
          "alternatives":[], "provenance":"token", "key_spans":[{"segment":"p1_s1","start":0,"end":5}],
          "heading":None, "precision":"segment", "raw":"Book", "normalized":None}
    fields = {"work": {"title": "Book", "selected": False}}
    primary = [{"segment": "p1_s1", "start": 7, "end": 11}]
    lease.state["selection"].update(id="selection", schemaRevisionId="schema")
    lease.state["source"]["sourceRevisionId"] = "source"
    running = publish_values(lease, fields, "document", links=[link], primary=primary)
    # The deployed publisher (961616f2) emitted this ID and coverage for the same live cut.
    assert list(lease.publications) == ["1bba41ee-2e65-58e0-9176-f0c181d473f4"]
    assert running["coverage"] == {
        "sourceGeneration": "g1", "primaryScope": "document", "recordScope": None, "processingComplete": False,
        "denominator": None, "incomplete": True,
        "completedScopes": {digest(primary): {"scope": "document", "primary": primary}},
        "historicalProposals": {}, "completedDocumentFields": {},
    }
    saved=publish_values(lease,fields,"document",links=[link],complete=True)
    value=saved["values"][0]
    assert value["modelValue"] == {"title":"Book","selected":False}
    assert value["grounding"] == "ungrounded"
    assert value["processing"] == "saved"
    assert value["evidence"] == [{"anchorId":"a_p1_s1","occurrenceIds":[],"producer":link}]


class MemoryLease:
    def __init__(self, tree):
        self.attempt = str(uuid4())
        self.state = {"selection":{"id":str(uuid4()),"schemaRevisionId":str(uuid4()),"schemaTree":tree},
                      "generation": 1,
                      "source":{"generation":"g1","sourceRevisionId":str(uuid4())},
                      "effective":{"models":{role:{"model":"fake/extractor"} for role in ("fields","reasoning")},
                                    "options":{}}}
        self.units, self.plans, self.publications = {}, {}, {}
        self.candidates, self.historical, self.intent = [], {}, "RUN"

    def call(self, name, *args):
        if name == "read_latest_snapshot":
            rows = {row["id"]: row for cut in self.publications.values() for row in cut["values"]}
            return {"values": deepcopy(list(rows.values()))}
        if name == "historical_coverage":
            return deepcopy(self.historical)
        if name == "publish_plan":
            _,stage,manifest=args
            if stage not in self.plans:
                if self.intent != "RUN":
                    return None
                self.plans[stage]={"digest":digest(manifest),"manifest":deepcopy(manifest)}
            assert self.plans[stage]["manifest"] == manifest
            return self.plans[stage]
        if name == "capture_unit":
            identity,key,descriptor=args
            if key not in self.units:
                if self.intent != "RUN":
                    return None
                self.units[key]={"id":identity,"descriptor":descriptor,"candidates":deepcopy(self.candidates),
                                 "input":None,"checkpoint":None,"failures":{}}
                if descriptor.get("derivedFrom"):
                    parent=next(u for u in self.units.values() if u["id"]==descriptor["derivedFrom"])
                    self.units[key]["candidates"]=deepcopy(parent["candidates"])
            unit=self.units[key]
            # A failed reply is attempt-local, except a whitespace failure that its bounded recovery continues.
            saved=unit["checkpoint"] or unit["failures"].get(self.attempt) or next(
                (failure for failure in unit["failures"].values() if failure.get("recovery")=="whitespace"),None)
            if self.intent != "RUN" and saved is None:
                return None
            return deepcopy({**unit,"checkpoint":saved})
        if name == "finalize_input":
            identity,request=args
            unit=next(u for u in self.units.values() if u["id"]==identity)
            if unit["input"] is None:
                unit["input"]={"digest":digest(request),"request":deepcopy(request)}
            assert unit["input"]["request"]==request
            return unit["input"]
        if name == "publish_snapshot":
            identity,selection,values,coverage=args
            saved={"values":deepcopy(values),"coverage":deepcopy(coverage)}
            assert selection==self.state["selection"]["id"]
            if identity in self.publications:
                assert self.publications[identity]==saved
            self.publications[identity]=saved
            return saved
        raise AssertionError(name)


def finish(lease, chat, extract):
    for _ in range(150):
        counter=Counter()
        planner=CapturePlanner(lease,{"fields":counter,"reasoning":counter})
        router=Router(chat,chat,planner)
        try:
            result=extract(router,counter)
        except NeedsCall:
            for unit in lease.units.values():
                if unit["id"] not in planner.pending:
                    continue
                body=dict(unit["input"]["request"]["body"])
                body.pop("max_whitespace")
                parsed,attempts=calls.complete(chat,**body,counter=counter)
                unit["checkpoint"]={"output":{"parsed":parsed,"calls":[asdict(call) for call in attempts]}}
        else:
            lease.state["recordScopes"]=planner.scopes
            publish_final(lease,result)
            return result
    raise AssertionError("method never completed")


def final_snapshot(lease):
    snapshot, = [saved for saved in lease.publications.values() if "finalizedAttempt" in saved["coverage"]]
    return snapshot


def test_article_retry_keeps_its_plan_and_reuses_completed_calls():
    from kei_exp.kie.extract.contexts import Context

    request = run.ExtractRequest.model_validate({"schema": {
        "recordDescription": "The whole document",
        "schemaNodes": [{"id": "title", "name": "title", "type": "string"}]},
        "options": {"strategy": "article", "article": {"grounding": "off"}}})
    source = evidence(passages(["Title: Target. " + "word " * 10] * 3))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    chat = CountingChat(lambda *_: {"title": "Target"})
    planner = CapturePlanner(lease)
    planner.plan_records("article-contexts", [Context(source.passages).dumped()])
    old_plan = deepcopy(lease.plans["article-contexts"])
    old_units = deepcopy(lease.units)
    lease.attempt = str(uuid4())
    def extract(router, counter):
        return run.dispatch(None, source, request, router, counter={"fields": counter, "reasoning": counter})
    result = finish(lease, chat, extract)
    assert result["records"] == [{"title": "Target"}]
    assert len(result["value_contexts"][0]) == 1
    assert not any(issue["code"] == "context_fallback" for issue in result["issues"])
    assert lease.plans["article-contexts"] == old_plan
    assert all(lease.units[key] == unit for key, unit in old_units.items())
    assert lease.state["generation"] == 1
    assert all(unit["input"]["request"]["budget"]["counted"] +
               unit["input"]["request"]["budget"]["reserve"] <=
               unit["input"]["request"]["budget"]["context"]
               for unit in lease.units.values() if unit["input"] is not None)
    count, units, plans = len(chat.calls), deepcopy(lease.units), deepcopy(lease.plans)
    lease.attempt = str(uuid4())
    assert finish(lease, chat, extract)["records"] == result["records"]
    assert len(chat.calls) == count
    assert lease.units == units and lease.plans == plans


@pytest.mark.parametrize("method",["article","unified"])
def test_each_method_uses_call_checkpoints_and_retains_validated_values(tmp_path,method):
    if method == "unified":
        source=unified_evidence("1. Hill. Material: gold. Gilded. Find: bead (2)","2. Valley. Material: flint.")
        request=unified_request()
        chat=CountingChat(Model(source))
        def extract(router, counter):
            return run.dispatch(None, source, request, router, counter=counter, chunks=2)
    else:
        source=evidence(passages(["1. Hill 1827.","2. Valley 1828."]))
        request=run.ExtractRequest(schema=SCHEMA,options={"strategy":"article" if method=="article" else "catalog"})
        def answer(system,user,schema):
            if "record boundaries" in system:
                return {"starts":["B1","B2"],"end":None}
            if "### Claims" in user:
                return {key:{"label":"NONE","attribution":False} for key in schema["properties"]}
            return {"site":"Hill","year":1827}
        chat=CountingChat(answer)
        def extract(router, counter):
            return run.dispatch(None, source, request, router, counter={"fields":counter,"reasoning":counter})
    chat.max_tokens=1024
    tree=request.schema_.model_dump(by_alias=True,exclude_none=True)
    lease=MemoryLease(tree)
    result=finish(lease,chat,extract)
    count=len(chat.calls)
    assert count>=2 and count==len(lease.units)
    assert lease.publications and all(u["input"] and u["checkpoint"] for u in lease.units.values())
    final=list(lease.publications.values())[-1]["coverage"]["finalizedAttempt"]
    assert final=={"attemptId":lease.attempt,"generation":1,"selectionId":lease.state["selection"]["id"],"complete":True}
    assert finish(lease,chat,extract)["records"]==result["records"]
    assert len(chat.calls)==count


@pytest.mark.parametrize("method", ["article", "unified"])
@pytest.mark.parametrize("boolean", [False, True])
def test_boolean_results_keep_their_typed_review_value_and_evidence_state(tmp_path, method, boolean):
    """#161: legacy grounding claims omit booleans; durable review still receives every saved boolean."""
    tree = {"recordDescription": "One source record", "schemaNodes": [
        {"id": "selected", "name": "selected", "type": "boolean"}]}
    claim = "Selected" if boolean else "Not selected"
    if method == "unified":
        source = unified_evidence(f"1. Hill. {claim}.", f"2. Valley. {claim}.")
        request = unified_request(tree)
        chat = CountingChat(Model(source, entry=lambda *_: {"selected": {"value": boolean, "quote": claim}}))
        def extract(router, counter):
            return run.dispatch(None, source, request, router, counter=counter)
    else:
        source = evidence(passages([f"1. Hill. {claim}.", f"2. Valley. {claim}."]))
        request = run.ExtractRequest.model_validate({"schema": tree, "options": {
            "strategy": "article" if method == "article" else "catalog"}})

        def answer(system, user, schema):
            if "record boundaries" in system:
                return {"starts": ["B1", "B2"], "end": None}
            if "### Claims" in user:
                return {key: {"label": "NONE", "attribution": False} for key in schema["properties"]}
            return {"selected": boolean}

        chat = CountingChat(answer)
        def extract(router, counter):
            return run.dispatch(None, source, request, router, counter={"fields": counter, "reasoning": counter})
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    result = finish(lease, chat, extract)
    final_values = final_snapshot(lease)["values"]
    assert final_values
    assert all(value["modelValue"] is boolean and value["processing"] == "saved" for value in final_values)
    assert all(value["grounding"] == ("grounded" if method == "unified" else "ungrounded")
               and bool(value["evidence"]) is (method == "unified") for value in final_values)
    if method != "unified":
        assert result["evidence"] == [] and result["ungrounded"] == []


def test_catalog_publishes_an_unmatched_reading_for_review():
    tree = {"recordDescription": "One entry", "schemaNodes": [
        {"id": "references", "name": "references", "type": "string"}]}
    quote = "Photographs (roll 1): 2-4, roll 2: 5-6"
    value = "roll 1: 2-4, roll 2: 5-6"
    source = unified_evidence(f"1. Hill. {quote}")
    request = unified_request(tree)
    chat = CountingChat(Model(source, entry=lambda *_: {"references": {"value": value, "quote": quote}}))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))

    finish(lease, chat, lambda router, counter: run.dispatch(None, source, request, router, counter=counter))

    saved, = final_snapshot(lease)["values"]
    assert (saved["modelValue"], saved["processing"], saved["grounding"], saved["evidence"]) == (
        value, "saved", "ungrounded", [])


def linked_while_running(lease):
    """Each value's Evidence as published before, and with, the final publication."""
    running = {value["id"]: value["evidence"] for publication in lease.publications.values()
               if publication["coverage"].get("processingComplete") is False
               for value in publication["values"] if value["evidence"]}
    final = {value["id"]: value["evidence"] for value in final_snapshot(lease)["values"] if value["evidence"]}
    return running, final


def test_unified_entry_publishes_its_final_evidence_before_the_run_finishes():
    source=unified_evidence("1. Hill. Material: gold. Gilded. Find: bead (2)","2. Valley. Material: flint.")
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    finish(lease,CountingChat(Model(source)),lambda router,counter: run.dispatch(None,source,request,router,counter=counter))
    running,final=linked_while_running(lease)
    assert running and running.items() <= final.items()
    # Shown, not yet settled: adopting revised inputs still re-reads a record the run had not finished (filter_evidence).
    assert {value["grounding"] for publication in lease.publications.values() if publication["coverage"].get("processingComplete") is False
            for value in publication["values"]} == {"provisional"}


def test_a_record_shown_before_the_run_finished_is_read_again_after_adoption():
    source=unified_evidence("first entry; second entry")
    lease=MemoryLease({"recordDescription":"entry","schemaNodes":[]})
    primary=[{"segment":"p1_s0","start":0,"end":12}]
    record=retained.record_identity(lease.state["source"]["sourceRevisionId"],primary)
    lease.historical={"manifest":{"coverage":{"reprocessValueIds":[]}},
        "snapshot":{"values":[{"id":"v","recordId":record,"grounding":"provisional","evidence":[{"anchorId":"a_p1_s0"}]}],
                    "coverage":{"completedScopes":{"unit":{"scope":primary,"primary":primary}}}}}
    assert CapturePlanner(lease).filter_evidence(source).passages[0].text==source.passages[0].text


def test_unified_planning_shows_discovery_progress_until_its_records_are_planned():
    source=unified_evidence("1. Hill. Material: gold.","2. Valley. Material: flint.")
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    chat=CountingChat(Model(source))
    def extract(router, counter):
        return run.dispatch(None, source, request, router, counter=counter)
    def plan():
        counter=Counter()
        planner=CapturePlanner(lease,{"fields":counter,"reasoning":counter})
        try:
            extract(Router(chat,chat,planner),counter)
        except NeedsCall:
            pass
        return planner
    waiting=plan()
    assert waiting.discovery["found"]==[]
    assert list(waiting.discovery["windows"].values())==[[{"segment":"p1_s0","start":0,"end":24},{"segment":"p2_s0","start":0,"end":27}]]
    assert set(waiting.discovery["windows"])==set(waiting.pending)
    finish(lease,chat,extract)
    assert plan().discovery is None




def test_a_durable_unified_run_keeps_its_execution_record_with_its_plans():
    """The discovery windows and overlap a run read with stay auditable in the database (`publish_plan`)."""
    source=unified_evidence("1. Hill. Material: gold.","2. Valley. Material: flint.")
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    result=finish(lease,CountingChat(Model(source)),lambda router,counter: run.dispatch(None,source,request,router,counter=counter))
    kept=[plan["manifest"] for stage,plan in lease.plans.items() if stage.startswith("unified-execution:")]
    assert kept==[lease.plans[f"unified-execution:{unified.digest(result['execution'])[:16]}"]["manifest"]]
    kept=kept[0]
    assert kept["units"]==[] and kept["execution"]==result["execution"]
    assert kept["execution"]["effective"]["overlap"]==3
    assert kept["execution"]["method"]=={"defaults":13}


_DEFAULTS_12_SHARED = (
    "Read the source independently for each marked record. A record is: {description}\n{notes}\n"
    "FIELD names one field to read again. For each record label return that field's value for THAT RECORD, or null "
    "if the source does not give it. Read every record on its own, and the field's meaning, not just a matching "
    "word. "
    "CONTEXT contains surrounding source, including other records: only an applicable shared heading or an "
    "explicitly shared table qualification may supply a value from outside a record's own text; another record's "
    "text never supplies it. Follow headings in source order: a later statement replaces an earlier value only "
    "when it changes the same field for the records that follow it; preserve compatible higher-level context. A "
    "group heading that follows a record does not apply to it. Attribute each value to the requested subject and "
    "relationship; do not transfer properties from related entities unless the source supports that attribution. "
    "Return only the requested JSON object. Do not infer missing values.")


@pytest.mark.parametrize("mixed", [False, True], ids=["singleton-checkpoint", "shared-checkpoint"])
def test_defaults_13_reuses_only_identical_catalog_checkpoints(monkeypatch, mixed):
    heading = "the ward at Northgate"
    lines = ["Index: " + heading, "1. First vessel."]
    if mixed:
        lines.extend(["2. Region West.", "3. Last vessel."])
    source = unified_evidence("\n".join(lines))
    request = unified_request({"recordDescription": "One numbered vessel", "schemaNodes": [
        {"id": "p", "name": "place", "type": "string"}]})
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))

    def entry(record, *_):
        value = "West" if "West" in record else heading
        return {"place": {"value": value, "quote": value}}

    model = Model(source, entry=entry, verdict=lambda *_: "Northgate")

    def answer(system, user, schema):
        if system.startswith("Read the source independently"):
            return dict.fromkeys(schema["properties"], "Northgate")
        return model(system, user, schema)

    def dispatch(router, counter):
        return run.dispatch(None, source, request, router, counter=counter)

    chat = CountingChat(answer)
    with monkeypatch.context() as legacy:
        legacy.setitem(unified.DEFAULTS, 12, unified.DEFAULTS[13])
        legacy.setattr(unified, "PROMPT_VERSION", 12)
        legacy.setattr(request.options, "unified", request.options.unified.model_copy(update={"defaults": 12}))
        legacy.setattr(unified, "VERIFY_RECORDS", _DEFAULTS_12_SHARED)
        legacy.setattr(unified._Run, "_inherited_paths_for", lambda self, member: self.scalars.keys())
        legacy.setattr(unified, "inherited_reading_agrees",
                       lambda a, b, node, **_: unified.exact_reading_agrees(a, b, node))
        old = finish(lease, chat, dispatch)

    # Captured by running this synthetic source with the released planner at 2777de5e.
    if mixed:
        historical_keys = {
            "4ed8e5491ba92b87da81b00c74d72688352dbf9631d52f14d7ef37898c8e3708",
            "a75ef77e57d78cbbd2b43bfed9a14d13231ed69ad0bf9f0485a3590ed2390f91",
            "e1f90d8046c6f02ce73dc72f8ae6c690ba7c727ae4d6fac1bb07207a111f2656",
            "3d61cc8b197659f255bf66628fee8338413011add4c37fa55a5abc54b01bf5a0",
            "823ced9b47339b25f041febee254a199248f5ea1111cac8fdfc658f0e09dfd84",
        }
    else:
        historical_keys = {
            "8df158bd8e9862d6ddcd0d4a382b2ff754a884791612a21fd7aee4f701cfcf9a",
            "74a170cb1baf2e14843bfe078a3c38732e61dd0a5edafc6c26f08afdf33b8d89",
            "71d10d730e1cfd3cee3726bfe6272d283dda6f1043e1834c63ca6bf649536a1d",
        }
    historical_keys.add("66ca72359b48ee77750fdad02a3601833c989ed2d403050e3a8e1285a13b4bc2")  # first entry
    assert lease.units.keys() == historical_keys
    assert {u["descriptor"]["stage"] for u in lease.units.values()} == {"discovery", "entry", "verification"}
    assert all(u["input"] and u["checkpoint"] for u in lease.units.values())
    assert old["records"][0] == {"place": None}
    old_units, old_plans = deepcopy(lease.units), deepcopy(lease.plans)
    lease.attempt = str(uuid4())
    chat.calls.clear()
    result = finish(lease, chat, dispatch)
    assert result["records"] == ([{"place": heading}, {"place": "West"}, {"place": heading}] if mixed
                                 else [{"place": heading}])
    assert result["evidence"][0]["linked_by"] == "verification"
    assert all(lease.units[key] == unit for key, unit in old_units.items())
    new_keys = lease.units.keys() - old_units.keys()
    assert len(new_keys) == len(chat.calls) == int(mixed)
    if mixed:
        old_body, = [u["input"]["request"]["body"] for u in old_units.values() if u["descriptor"]["stage"] == "verification"]
        new_body = lease.units[new_keys.pop()]["input"]["request"]["body"]
        assert old_body["schema"]["required"] == ["R1", "R2", "R3"]
        assert "### RECORD R2\n2. Region West." in old_body["user"]
        assert new_body["schema"]["required"] == ["R1", "R2"]
        assert "2. Region West.\n### END CONTEXT RECORD" in new_body["user"]
    executions = [k for k in lease.plans if k.startswith("unified-execution:")]
    assert len(executions) == 2 and executions[0] == "unified-execution:aa40d73e6f201410"
    for version, stage, execution in zip((12, 13), executions, (old["execution"], result["execution"]), strict=True):
        assert execution["method"]["defaults"] == execution["prompt_version"] == version
        assert stage == "unified-execution:" + digest(execution)[:16]
        assert lease.plans[stage]["manifest"]["execution"] == execution
    assert lease.plans[executions[0]] == old_plans[executions[0]]


def test_a_paused_unified_run_plans_on_without_its_execution_record():
    """The record is no gate: while the attempt does not run, planning goes on and the next running round keeps it."""
    source=unified_evidence("1. Hill. Material: gold.")
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    lease.intent="PAUSE"
    counter=Counter()
    planner=CapturePlanner(lease,{"fields":counter,"reasoning":counter})
    stages,call=[],lease.call
    lease.call=lambda name,*args:(stages.append(args[1]) if name=="publish_plan" else None,call(name,*args))[1]
    with pytest.raises(Boundary):
        run.dispatch(None,source,request,Router(CountingChat(Model(source)),CountingChat(Model(source)),planner),counter=counter)
    assert not any(stage.startswith("unified-execution") for stage in lease.plans)
    assert stages[0].startswith("unified-execution:") and stages[1].startswith("call:")  # on to discovery's first call


def test_a_changed_execution_record_adds_a_plan_instead_of_failing_the_attempt():
    """A round resumed after its record changed (here the served context, so every stage budget) plans on: both
    records stay, each under its own digest."""
    source=unified_evidence("1. Hill. Material: gold.")
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    class Smaller(Counter):
        context_tokens=32768
    for counter in (Counter(),Smaller()):
        planner=CapturePlanner(lease,{"fields":counter,"reasoning":counter})
        with pytest.raises(NeedsCall):
            run.dispatch(None,source,request,Router(CountingChat(Model(source)),CountingChat(Model(source)),planner),counter=counter)
    kept=[plan["manifest"]["execution"] for stage,plan in lease.plans.items() if stage.startswith("unified-execution:")]
    assert sorted(each["effective"]["stages"]["discovery"]["input_tokens"] for each in kept)==[32768-4096,40000-4096]


def test_article_grounding_batch_publishes_its_links_before_the_run_finishes():
    source=evidence(passages(["1. Hill 1827.","2. Valley 1828."]))
    request=run.ExtractRequest(schema=SCHEMA,options={"strategy":"article"})
    def answer(system,user,schema):
        if "### Claims" in user:
            return {claim:shape["enum"][0] for claim,shape in schema["properties"].items()}
        return {"site":"Hill","year":1827}
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    finish(lease,CountingChat(answer),lambda router,counter: run.dispatch(None,source,request,router,counter={"fields":counter,"reasoning":counter}))
    running,final=linked_while_running(lease)
    assert running and running.items() <= final.items()


@pytest.mark.parametrize("complete", [True, False])
def test_empty_final_publication_saves_completion_proof_without_inventing_values(complete):
    lease=MemoryLease({"recordDescription":"document","schemaNodes":[]})
    publish_final(lease,{"records":[],"completeness":{"processing":complete}})
    final, = lease.publications.values()
    assert final["values"]==[]
    assert final["coverage"]["finalizedAttempt"]["complete"] is complete
    assert final["coverage"]["diagnostics"] == {"completeness": {"processing": complete}}


def test_capture_freezes_guidance_before_provider_and_pause_refuses_new_units():
    from kei_exp.kie.extract.durable import field_meaning

    node = {"id": "field", "name": "details", "type": "object",
            "description": "Generated group note.", "descriptionSource": "suggested", "children": [
                {"id": "title", "name": "title", "type": "string", "description": "Researcher note."},
                {"id": "site", "name": "site", "type": "string",
                 "description": "Generated child note.", "descriptionSource": "suggested"},
            ]}
    lease=MemoryLease({"recordDescription":"document","schemaNodes":[node]})
    candidate={"id":"correction","fieldId":"field","meaning":field_meaning(node),
               "value":{"title":"corrected without Evidence","site":None},"grounded":False,"node":node}
    lease.candidates=[{"id":"revision","candidate":candidate}]
    chat=CountingChat(lambda *_:{"title":"target"})
    chat.max_tokens=10
    args=dict(stage="record",record=0,system="Read target only",user="source",schema={"type":"object"})
    with pytest.raises(NeedsCall):
        CapturePlanner(lease,{"fields":Counter()}).complete(chat,**args)
    unit=next(iter(lease.units.values()))
    captured=deepcopy(unit["input"])
    assert captured["request"]["examples"]==[candidate]
    system = captured["request"]["body"]["system"]
    assert "Researcher note." in system and "corrected without Evidence" in system
    assert "Generated group note." not in system and "Generated child note." not in system
    lease.candidates=[]
    with pytest.raises(NeedsCall):
        CapturePlanner(lease,{"fields":Counter()}).complete(chat,**args)
    assert unit["input"]==captured and not chat.calls
    lease.intent="PAUSE"
    with pytest.raises(Boundary):
        CapturePlanner(lease,{"fields":Counter()}).complete(chat,**{**args,"user":"new source"})


def test_field_corrections_do_not_enter_discovery_but_still_guide_record_values():
    from kei_exp.kie.extract.durable import field_meaning

    source = unified_evidence("1. Adorf. Material: Bronze.\n2. Bdorf. Material: Eisen.")
    request = unified_request()
    tree = request.schema_.model_dump(by_alias=True, exclude_none=True)
    node = next(node for node in tree["schemaNodes"] if node["id"] == "m")
    lease = MemoryLease(tree)
    candidate = {"id": "example", "fieldId": node["id"], "meaning": field_meaning(node),
                 "node": node, "value": "Gold", "grounded": False}
    lease.candidates = [{"id": "revision", "candidate": candidate}]

    class CorrectedModel(Model):
        def __call__(self, system, user, schema):
            # A schema-valid empty answer observed when field examples polluted
            # the boundary prompt; it must never become a successful empty run.
            if system.startswith("You find where records begin") and "Researcher correction examples" in system:
                return {"places": [], "begins_inside_record": True, "ends_inside_record": True}
            return super().__call__(system, user, schema)

    result = finish(lease, CountingChat(CorrectedModel(source)),
                    lambda router, counter: run.dispatch(None, source, request, router,
                                                         counter={"fields": counter, "reasoning": counter}))
    assert [record["material"] for record in result["records"]] == ["Bronze", "Eisen"]
    captured = [unit["input"]["request"] for unit in lease.units.values()]
    discovery = next(item for item in captured if item["body"]["stage"] == "discovery")
    assert discovery["examples"] == []
    assert discovery["omissions"] == [{"id": "revision", "reason": "stage"}]
    assert "Researcher correction examples" not in discovery["body"]["system"]
    entry = next(item for item in captured if item["body"]["stage"] == "entry")
    assert entry["examples"] == [candidate]
    assert "Researcher correction examples" in entry["body"]["system"]


def test_discovery_keeps_an_already_captured_guided_input_immutable():
    node = {"id": "field", "name": "title", "type": "string"}
    lease = MemoryLease({"recordDescription": "document", "schemaNodes": [node]})
    chat = CountingChat(lambda *_: {})
    args = dict(stage="discovery", record=None, system="Find record boundaries", user="source",
                schema={"type": "object"}, max_tokens=10)
    with pytest.raises(NeedsCall):
        CapturePlanner(lease, {"reasoning": Counter()}).complete(chat, **args)
    unit = next(iter(lease.units.values()))
    # Represent a finalized input captured by the previous composition rule. Retry
    # must invoke this saved body, even though new discovery inputs omit it.
    unit["input"]["request"]["body"]["system"] += "\nResearcher correction examples: saved old guidance"
    unit["input"]["digest"] = digest(unit["input"]["request"])
    captured = deepcopy(unit["input"])
    with pytest.raises(NeedsCall):
        CapturePlanner(lease, {"reasoning": Counter()}).complete(chat, **args)
    assert unit["input"] == captured
    assert not chat.calls


@pytest.mark.parametrize("oversized", [False, True])
def test_article_reply_allocation_protects_its_floor_and_selects_guidance(oversized):
    from kei_exp.kie.extract.durable import field_meaning
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.extract.stages import REPLY_TOKENS, extract_record
    node={"id":"title","name":"title","type":"string"}
    tree={"recordDescription":"The whole document","schemaNodes":[node]}
    lease=MemoryLease(tree)
    candidate={"id":"correction","fieldId":"title","meaning":field_meaning(node),"node":node,
               "value":"guidance "*(50000 if oversized else 1),"grounded":False}
    lease.candidates=[{"id":"correction","candidate":candidate}]
    counter=Counter()
    chat=CountingChat(lambda *_:{"title":"target source"})
    def plan():
        return extract_record(passages(["target source"]),Schema.model_validate(tree),
            Router(fields=chat,reasoning=chat,runtime=CapturePlanner(lease,{"fields":counter})),
            counter=counter)
    with pytest.raises(NeedsCall):
        plan()
    captured=deepcopy(next(iter(lease.units.values()))["input"])
    request=captured["request"]
    assert request["examples"]==([] if oversized else [candidate])
    assert request["omissions"]==([{"id":"correction","reason":"budget"}] if oversized else [])
    assert request["budget"]["reserve"]>=REPLY_TOKENS
    assert request["budget"]["counted"]+request["budget"]["reserve"]==counter.context_tokens
    assert request["body"]["max_tokens"]==request["budget"]["reserve"]
    assert "target source" in request["body"]["user"] and not chat.calls
    lease.candidates=[]
    with pytest.raises(NeedsCall):
        plan()
    assert next(iter(lease.units.values()))["input"]==captured


@pytest.mark.parametrize("bounded", [False, True])
def test_article_guidance_preserves_bounded_root_input_sized_reply_floor(bounded):
    from kei_exp.kie.extract.article import document_root
    from kei_exp.kie.extract.durable import field_meaning
    from kei_exp.kie.extract.method import ArticleOptions, LimitedCounter
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.extract.stages import REPLY_TOKENS
    node={"id":"title","name":"title","type":"string"}
    tree={"recordDescription":"The whole document","schemaNodes":[node]}
    lease=MemoryLease(tree)
    candidate={"id":"correction","fieldId":"title","meaning":field_meaning(node),"node":node,
               "value":"guidance "*3000,"grounded":False}
    lease.candidates=[{"id":"correction","candidate":candidate}]
    counter=LimitedCounter(Counter(),16000)
    chat=CountingChat(lambda *_:{"title":"target"})
    with pytest.raises(NeedsCall):
        document_root(passages(["source "*7000]),Schema.model_validate(tree),
            Router(fields=chat,reasoning=chat,runtime=CapturePlanner(lease,{"fields":counter})),
            counters={"fields":counter},
            method=ArticleOptions(context="bounded" if bounded else "full",context_tokens=16000))
    request=next(iter(lease.units.values()))["input"]["request"]
    assert request["examples"]==([] if bounded else [candidate])
    assert request["omissions"]==([{"id":"correction","reason":"budget"}] if bounded else [])
    assert request["budget"]["reserve"]>=REPLY_TOKENS
    assert (request["budget"]["reserve"]>=7000) is bounded
    assert request["budget"]["counted"]+request["budget"]["reserve"]==counter.context_tokens
    assert request["body"]["user"].split().count("source")==7000


def test_replanning_subtracts_only_fixed_primary_coverage_and_keeps_offsets():
    source=unified_evidence("first entry; second entry")
    lease=MemoryLease({"recordDescription":"entry","schemaNodes":[]})
    primary=[{"segment":"p1_s0","start":0,"end":12}]
    lease.historical={"manifest":{"coverage":{"reprocessValueIds":[]}},
                      "snapshot":{"values":[],"coverage":{"completedScopes":{"unit":{"scope":primary,"primary":primary}}}}}
    planner=CapturePlanner(lease)
    changed=planner.filter_evidence(source)
    assert changed.passages[0].text==" "*12+source.passages[0].text[12:]
    lease.historical["snapshot"]["coverage"]["completedScopes"]={}
    assert planner.filter_evidence(source)==changed  # replay uses the pinned copy


def test_format_fallback_is_a_separate_capture_with_the_original_input():
    from kei_exp.kie.extract.llm import OpenAIChat
    lease=MemoryLease({"recordDescription":"document","schemaNodes":[]})
    chat=OpenAIChat(model="fake/extractor",max_tokens=10)
    args=dict(stage="record",record=0,system="fixed instructions",user="fixed source",schema={"type":"object"})
    with pytest.raises(NeedsCall):
        CapturePlanner(lease,{"fields":Counter()}).complete(chat,**args)
    parent=next(iter(lease.units.values()))
    parent["checkpoint"]={"outputDigest":"refusal","output":{"formatRefused":True,"parsed":None,
      "calls":[asdict(calls.Call("record",0,None,None,0.0,None,False,"format refused",recovered=True))]}}
    lease.candidates=[{"id":"new correction that must not recompose the fallback"}]
    lease.state["effective"]["options"]={"start_page":1}
    planner=CapturePlanner(lease,{"fields":Counter()})
    with pytest.raises(NeedsCall):
        planner.complete(chat,**args,page=20)
    fallback=list(lease.units.values())[1]
    before=deepcopy(parent["input"]["request"])
    before["body"]["httpRequest"].pop("response_format")
    assert fallback["input"]["request"]==before
    assert fallback["descriptor"]["derivedFrom"]==parent["id"]
    assert planner.priorities=={fallback["id"]:2}  # the parent's page, 19 pages from the start


@pytest.mark.parametrize("start,page,priority", [(None, 5, 3), (None, None, 3), (10, None, 0), (10, 10, 0),
                                                 (10, 17, 0), (10, 2, 1), (10, 33, 2), (10, 34, 3), (10, 300, 3)])
def test_a_calls_priority_is_its_pages_distance_from_the_start_page_and_never_changes_what_it_saves(start, page,
                                                                                                    priority):
    from kei_exp.kie.extract.llm import OpenAIChat
    def planned(options, **where):
        lease=MemoryLease({"recordDescription":"document","schemaNodes":[]})
        lease.state["selection"]["id"],lease.state["effective"]["options"]="one selection",options
        planner=CapturePlanner(lease,{"fields":Counter()})
        with pytest.raises(NeedsCall):
            planner.complete(OpenAIChat(model="fake/extractor",max_tokens=10),stage="record",record=0,
                             system="fixed instructions",user="fixed source",schema={"type":"object"},**where)
        (unit,)=lease.units.items()
        return planner.priorities[unit[1]["id"]],(unit[0],unit[1]["descriptor"],unit[1]["input"])
    found,saved=planned({} if start is None else {"start_page":start},page=page)
    assert found==priority
    assert saved==planned({})[1]  # the same capture key, descriptor and finalized input as a call with no page


def test_an_article_record_call_is_planned_with_the_page_it_is_read_for():
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.extract.stages import extract_record
    tree={"recordDescription":"An article","recordScope":"document",
          "schemaNodes":[{"id":"year","name":"year","type":"integer"}]}
    lease=MemoryLease(tree)
    lease.state["effective"]["options"]={"start_page":1}
    planner=CapturePlanner(lease,{"fields":Counter()})
    chat=OpenAIChat(model="fake/extractor")
    with pytest.raises(NeedsCall):
        extract_record(passages(["Published in 2020."]),Schema.model_validate(tree),Router(chat,chat,planner),
                       record=0,counter=Counter(),page=12)
    assert list(planner.priorities.values())==[1]


@pytest.mark.parametrize("recovery_ok", [True, False])
@pytest.mark.parametrize("stage", ["record", "entry"])
def test_whitespace_loop_gets_one_captured_recovery_with_unchanged_inputs(monkeypatch, recovery_ok, stage):
    from kei_exp.kie.extract import captured_provider, llm
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.extract.stages import extract_record
    from tests.test_extract_llm import response

    tree = {"recordDescription": "An article", "recordScope": "document",
            "schemaNodes": [{"id": "year", "name": "year", "type": "integer"}]}
    lease = MemoryLease(tree)
    chat = llm.OpenAIChat(model="fake/extractor")
    counter = Counter()
    posted = []
    loop = '{"year":' + ' \r' * 64
    monkeypatch.setattr(llm, "bounded_grammar", lambda schema, limit: f"GRAMMAR {limit}")

    def plan(planner=None):
        planner = planner or CapturePlanner(lease, {"fields": counter})
        router = Router(chat, chat, planner)
        if stage == "record":
            return extract_record(passages(["Published in 2020."]), Schema.model_validate(tree),
                                  router, record=0, counter=counter)
        attempts, issues = [], []
        budget = unified._Budget(router, {"fields": counter}, {"entry": {"output_tokens": 4096}})
        answer = budget.ask("entry", 0, "Read a year", "Published in 2020.",
                            unified.candidates_schema(Schema.model_validate(tree).record_nodes), attempts, issues)
        return {"year": answer["year"]["value"] if answer else None}, attempts, issues

    def execute(unit, text, finish):
        request = unit["input"]["request"]
        def post(url, **kwargs):
            posted.append(deepcopy(kwargs["json"]))
            return response(200, {"choices": [{"message": {"content": text}, "finish_reason": finish}],
                                  "usage": {"prompt_tokens": request["budget"]["counted"], "completion_tokens": 130}})
        monkeypatch.setattr(captured_provider.requests, "post", post)
        body = dict(request["body"])
        body.pop("max_whitespace")
        transport = captured_provider.CapturedChat({"url": "http://model", "model": chat.model, "timeout": 1},
                                                   body.pop("httpRequest"))
        parsed, attempts = calls.complete(transport, **body, counter=worker.PinnedCounter(request["budget"]))
        output = {"parsed": parsed, "calls": [asdict(call) for call in attempts]}
        if all(call.ok for call in attempts):
            unit["checkpoint"] = {"outputDigest": digest(output), "output": output}
            return
        unit["failures"][lease.attempt] = {"outputDigest": digest(output), "output": output,
                                           "recoverable": request["body"]["max_whitespace"] is None,
                                           "recovery": "whitespace" if request["body"]["max_whitespace"] is None else None}

    with pytest.raises(NeedsCall):
        plan()
    parent = next(iter(lease.units.values()))
    execute(parent, loop, "length")
    assert not parent["failures"][lease.attempt]["output"]["calls"][0]["ok"]
    frozen = deepcopy(parent)
    lease.candidates = [{"id": "a correction made after the failed call"}]
    with pytest.raises(NeedsCall):
        plan()
    recovery = list(lease.units.values())[1]
    expected = deepcopy(parent["input"]["request"])
    expected["body"]["max_whitespace"] = 16
    expected["body"]["httpRequest"].pop("response_format")
    expected["body"]["httpRequest"]["structured_outputs"] = {"grammar": "GRAMMAR 16"}
    assert recovery["input"]["request"] == expected
    assert recovery["descriptor"]["derivedFrom"] == parent["id"]
    assert recovery["candidates"] == parent["candidates"]
    answer = '{"year":2020}' if stage == "record" else '{"year":{"value":2020,"quote":"2020"}}'
    execute(recovery, answer if recovery_ok else loop, "stop" if recovery_ok else "length")
    fields, attempts, issues = plan()
    assert fields == {"year": 2020 if recovery_ok else None}
    assert len(attempts) == len(posted) == len(lease.units) == 2
    assert attempts[0].recovered is recovery_ok
    assert attempts[1].ok is recovery_ok
    assert bool(issues) is not recovery_ok
    assert parent == frozen
    assert plan()[0] == fields
    assert len(posted) == len(lease.units) == 2

    # Retry/Resume: a new attempt continues the recovery and never repeats the unbounded original.
    plans = deepcopy(lease.plans)
    lease.attempt = str(uuid4())
    if recovery_ok:
        assert plan()[0] == fields
    else:
        planner = CapturePlanner(lease, {"fields": counter})
        with pytest.raises(NeedsCall):
            plan(planner)
        assert list(planner.pending) == [recovery["id"]]
        execute(recovery, answer, "stop")
        assert plan()[0] == {"year": 2020}
    assert len(posted) == (2 if recovery_ok else 3)
    assert len(lease.units) == 2 and lease.plans == plans and parent == frozen


def test_native_input_captures_schema_guidance_without_adding_source_facts(monkeypatch):
    from kei_exp.kie.extract.gliformer import GLiFormerFields, NativeCounter
    node={"id":"field","name":"title","type":"string"}
    lease=MemoryLease({"recordDescription":"document","schemaNodes":[node]})
    lease.candidates=[{"id":"revision","candidate":{"id":"example","fieldId":"field","meaning":digest({"type":"string"}),
      "value":"corrected pattern","grounded":False,"node":node}}]
    info={"identity":{"model":"native-v1"},"max_input_tokens":10000}
    backend=GLiFormerFields("http://unused",pinned_info=info)
    monkeypatch.setattr(NativeCounter,"request_tokens",lambda self,s,u,schema:len(u)+len(str(schema)))
    planner=CapturePlanner(lease)
    with pytest.raises(NeedsCall):
        planner.structure(backend,record=0,text="target source only",schema={"record":{"fields":["title"],"children":{},"description":"document"}},
                          identity=info["identity"],counted=100,context=10000)
    assert planner.priorities == dict.fromkeys(planner.pending, 0)
    request=next(iter(lease.units.values()))["input"]["request"]
    assert request["body"]["text"]=="target source only"
    assert request["examples"][0]["grounded"] is False
    assert "corrected pattern" in request["body"]["schema"]["record"]["description"]


def test_article_adoption_keeps_old_contributions_and_emits_explicit_lineage():
    from kei_exp.kie.extract.retained import publish_values
    tree={"recordDescription":"document","schemaNodes":[{"id":"title","name":"title","type":"string"},
      {"id":"authors","name":"authors","type":"array","itemType":"string"}]}
    lease=MemoryLease(tree)
    before=publish_values(lease,{"title":"Saved title","authors":["Alice"]},"document",complete=True)
    historical={"id":"snapshot-old","values":before["values"],"coverage":{}}
    lease.historical={"manifest":{"coverage":{"reprocessValueIds":[]}},"snapshot":historical}
    lease.state["selection"]["id"]=str(uuid4())
    after=publish_values(lease,{"title":None,"authors":["Bob"]},"document",complete=True)
    assert [v["fieldId"] for v in after["values"]]==["authors"]
    assert after["values"][0]["modelValue"]==["Alice","Bob"]
    assert after["values"][0]["lineage"]==["snapshot-old:"+historical["values"][1]["id"]]
    assert historical["values"][0]["modelValue"]=="Saved title"


@pytest.mark.parametrize("nested", [False, True], ids=["top-level", "inside-object"])
@pytest.mark.parametrize("history,earlier,later,expected,fresh", [
    ("provisional", ["Alice"], ["Alice", "Bob"], ["Alice", "Bob"], [(1, 1)]),
    ("provisional", ["Alice"], ["Alice", "Alice"], ["Alice", "Alice"], [(1, 1)]),
    ("provisional", ["Alice", "Bob"], ["Alice"], ["Alice", "Bob"], []),
    ("provisional", ["Alice", "Bob"], ["New", "Bob", "Tail"], ["Alice", "Bob", "New", "Tail"], [(0, 2), (2, 3)]),
    ("disjoint", ["Repeat"], ["Repeat"], ["Repeat", "Repeat"], [(0, 1)]),
    ("reprocess-sibling", ["Alice"], ["Bob", "Alice"], ["Alice", "Bob"], [(0, 1)]),
])
def test_article_adoption_stages_only_new_array_occurrences(nested, history, earlier, later, expected, fresh):
    from json import dumps
    from kei_exp.kie.extract.token_lineage import CapturedAnswer, capture_evidence, conformed_reading, reading_rows

    class Lease(MemoryLease):
        def call(self, name, *args):
            if name == "stage_review_tokens":
                self.staged = args[1]
                return True
            return super().call(name, *args)

    authors = {"id": "authors", "name": "authors", "type": "array", "itemType": "string"}
    node = {"id": "work", "name": "work", "type": "object", "children": [authors]} if nested else authors
    path = ["records", 0, *(["work"] if nested else []), "authors"]

    def fields(names):
        return {"work": {"authors": names}} if nested else {"authors": names}

    lease = Lease({"recordDescription": "An Article", "schemaNodes": [node, TITLE]})
    before = publish_values(lease, {**fields(earlier), "title": "Title"}, "document", complete=history != "provisional")
    old, title = before["values"]
    lease.historical = {"snapshot": {"id": "snapshot-old", "values": before["values"]},
                        "manifest": {"coverage": {"reprocessValueIds": [title["id"]] if history == "reprocess-sibling" else []}}}
    lease.state["selection"]["id"] = str(uuid4())

    raw = fields(later)
    text = dumps(raw)
    tokens = [{"bytes": [byte], "logprob": -index / 100} for index, byte in enumerate(text.encode(), start=1)]
    capture = CapturedAnswer(raw, str(uuid4()), capture_evidence(text, {"content": tokens}), "f" * 64)
    signals = reading_rows(conformed_reading(capture, raw), 0)
    publish_final(lease, {"strategy": "article", "records": [raw], "calls": [], "issues": [], "reviewTokenSignals": signals})

    published = list(lease.publications.values())[-1]
    updates = [value for value in published["values"] if value["id"] == old["id"]]
    value, = updates
    assert value["modelValue"] == fields(expected)[node["name"]]
    assert value["lineage"] == ["snapshot-old:" + old["id"]]
    assert value["grounding"] == "ungrounded"
    assert all(signal["score"] is not None for signal in signals)
    assert lease.staged == [{**signals[src], "valueId": old["id"], "path": [*path, dst]} for src, dst in fresh]


def test_reread_array_keys_preserve_json_types_and_compare_numbers_inside_objects():
    earlier = [True, False, "1", {"n": 2, "items": [3, True]}]
    later = [1, 0, {"items": [3.0, True], "n": 2.0}, {"items": [3, 1], "n": 2}]
    fresh = []
    merged = retained.merge_contribution({"type": "array"}, earlier, later, [], reread=True, fresh_subtrees=fresh)
    assert merged == [*earlier, 1, 0, later[3]]
    assert fresh == [((0,), (4,)), ((1,), (5,)), ((3,), (6,))]


def test_failed_primary_record_remains_eligible_for_adoption():
    from kei_exp.kie.extract.retained import publish_values
    lease=MemoryLease({"recordDescription":"entry","schemaNodes":[{"id":"name","name":"name","type":"string"}]})
    saved=publish_values(lease,{"name":"partial"},[{"segment":"p1_s0","start":0,"end":10}],primary=[])
    assert saved["values"][0]["processing"]=="saved"
    assert saved["coverage"]["completedScopes"]=={}


def test_completed_document_fields_are_carried_without_another_call():
    from kei_exp.kie.extract.retained import publish_values,document_inputs
    from kei_exp.kie.extract.schema import Schema
    node={"id":"doc","name":"title","type":"string","valueSource":"document"}
    lease=MemoryLease({"recordDescription":"entry","schemaNodes":[node,{"id":"item","name":"name","type":"string"}]})
    saved=publish_values(lease,{"title":"Document title"},"document-fields",complete=True,field_ids={"doc"})
    lease.historical={"manifest":{"coverage":{}},"snapshot":{"values":saved["values"],"coverage":saved["coverage"]}}
    router=Router(CountingChat(lambda *_:{}),CountingChat(lambda *_:{}),CapturePlanner(lease))
    remaining,carried=document_inputs(router,Schema.model_validate(lease.state["selection"]["schemaTree"]))
    assert not remaining.document_nodes
    assert carried=={"title":"Document title"}


def test_field_meaning_reads_a_suggested_note_as_no_note():
    from kei_exp.kie.extract.durable import field_meaning
    node={"id":"person","name":"person","type":"object","children":[{"id":"Z","name":"name","type":"string"},{"id":"a","name":"age","type":"integer"}]}
    suggested={**node,"description":"Generated.","descriptionSource":"suggested","children":[
        {**node["children"][0],"description":"Generated.","descriptionSource":"suggested"},node["children"][1]]}
    assert field_meaning(suggested)=="f9283904936a43435df32890e041320ea421d6b269ae281ca876ebc11e659626"
    assert field_meaning({**node,"description":"Generated."})!=field_meaning(node)


def test_field_meaning_and_guidance_node_ignore_record_identity():
    from kei_exp.kie.extract.durable import _guidance_node, field_meaning
    plain = {"id": "rid", "name": "record_id", "type": "verbatim-string", "description": "Unique identifier."}
    identified = {**plain, "recordIdentity": True}
    assert field_meaning(identified) == field_meaning(plain)
    assert _guidance_node(identified) == plain


def test_renamed_composites_carry_typed_children_and_keep_conflicting_proposals():
    from kei_exp.kie.extract.retained import publish_values
    from kei_exp.kie.extract.durable import field_meaning
    old_node={"id":"person","name":"person","type":"object","children":[{"id":"Z","name":"name","type":"string"},{"id":"a","name":"age","type":"integer"}]}
    lease=MemoryLease({"recordDescription":"entry","schemaNodes":[old_node]})
    before=publish_values(lease,{"person":{"name":"Alice","age":None}},"document",complete=True)
    renamed={**old_node,"children":[{**old_node["children"][1],"name":"years"},{**old_node["children"][0],"name":"full_name"}]}
    assert field_meaning(old_node)==field_meaning(renamed)
    assert field_meaning(old_node)=="f9283904936a43435df32890e041320ea421d6b269ae281ca876ebc11e659626"
    lease.state["selection"]["schemaTree"]["schemaNodes"]=[renamed]
    lease.historical={"manifest":{"coverage":{}},"snapshot":{"id":"earlier","values":before["values"]}}
    after=publish_values(lease,{"person":{"full_name":"Bob","years":30}},"document",complete=True)
    assert after["values"][0]["modelValue"]=={"full_name":"Alice","years":30}
    assert after["coverage"]["historicalProposals"][before["values"][0]["id"]]["conflicts"]==[{"path":["Z"],"historical":"Alice","proposed":"Bob"}]
    assert before["values"][0]["modelValue"]=={"name":"Alice","age":None}


def drive(lease, chat, extract, chunks, until=lambda answered: False):
    """The wait-first loop over the memory lease: each planned call starts while fewer than `chunks` of its role run,
    and one running call (the earliest started) is answered per round before the attempt is planned again. `until`
    stops it early, returning the calls still running."""
    running, rounds, answered = {}, [], []
    while not until(answered):
        counter=Counter()
        planner=CapturePlanner(lease,{"fields":counter,"reasoning":counter})
        try:
            result=extract(Router(chat,chat,planner),counter)
        except NeedsCall:
            stages={unit["id"]:unit["descriptor"]["stage"] for unit in lease.units.values()}
            for capture,role in planner.roles.items():
                if capture not in running and sum(each==role for each in running.values())<chunks:
                    running[capture]=role
            rounds.append({"planned":{capture:stages[capture] for capture in planner.pending},
                           "answered":list(answered),
                           "saved":{value["path"][1] for each in lease.publications.values() for value in each["values"]
                                    if value["modelValue"] is not None}})
            capture=next(iter(running))
            del running[capture]
            unit=next(u for u in lease.units.values() if u["id"]==capture)
            body=dict(unit["input"]["request"]["body"])
            body.pop("max_whitespace")
            parsed,attempts=calls.complete(chat,**body,counter=counter)
            unit["checkpoint"]={"output":{"parsed":parsed,"calls":[asdict(call) for call in attempts]}}
            answered.append(stages[capture])
            continue
        lease.state["recordScopes"]=planner.scopes
        publish_final(lease,result)
        return result,rounds,answered
    return running,rounds,answered




def test_entry_replies_may_use_the_context_their_counted_input_leaves():
    """The captured entry request asks for the served context its finalized input leaves, the reserve its floor."""
    source=unified_evidence(*(f"{n}. Site{n}. Material: m{n}." for n in range(1,5)))
    request=unified_request()
    lease=MemoryLease(request.schema_.model_dump(by_alias=True,exclude_none=True))
    def extract(router, counter):
        return run.dispatch(None, source, request, router, counter=counter, chunks=2)
    result,_,_=drive(lease,CountingChat(Model(source)),extract,2)
    entries=[unit["input"]["request"] for unit in lease.units.values() if unit["descriptor"]["stage"]=="entry"]
    assert entries and all(each["body"]["max_tokens"]==each["budget"]["context"]-each["budget"]["counted"]>4096
                           for each in entries)
    assert [record["material"] for record in result["records"]]==["m1","m2","m3","m4"]






def reading_disagreements(path, values):
    return [{"path": path, "names": [], "alternatives": [{"value": value, "segments": [f"p{index+1}_s0"]}
                                                         for index, value in enumerate(values)]}]


TITLE = {"id": "title", "name": "title", "type": "string"}
WORK = {"id": "work", "name": "work", "type": "object", "children": [
    {"id": "t", "name": "title", "type": "string"}, {"id": "y", "name": "year", "type": "integer"}]}


@pytest.mark.parametrize("node,path,old,carried,fresh,readings,published,proposed", [
    # A carried disagreement stays as it is; another reading of its place is proposed.
    (TITLE, [], None, ["A", "C"], None, ["A", "D"], None, [(None, "D")]),
    (TITLE, [], None, ["A", "C"], "D", None, None, [(None, "D")]),
    (TITLE, [], None, ["A", "C"], "A", None, None, []),
    (TITLE, [], None, ["A", "C"], None, ["C", "A"], None, []),
    (WORK, ["y"], {"title": "A", "year": None}, [1827, 1828], {"title": "A", "year": 1829}, None, None, [(None, 1829)]),
    (WORK, ["t"], {"title": None, "year": None}, ["A", "C"], {"title": None, "year": 1827}, None,
     ({"title": None, "year": 1827}, ["A", "C"]), []),
    # A fresh disagreement fills an empty place; a saved value keeps its place and the other readings are proposed.
    (TITLE, [], None, None, None, ["A", "C"], (None, ["A", "C"]), []),
    (WORK, ["y"], {"title": "A", "year": None}, None, {"title": "A", "year": None}, [1827, 1828],
     ({"title": "A", "year": None}, [1827, 1828]), []),
    (TITLE, [], "A", None, None, ["A", "C"], None, [("A", "C")]),
    (WORK, ["t"], {"title": "A", "year": None}, None, {"title": None, "year": 1827}, ["A", "C"],
     ({"title": "A", "year": 1827}, None), [("A", "C")]),
])
def test_adoption_keeps_a_carried_disagreement_and_proposes_other_readings(node, path, old, carried, fresh, readings,
                                                                           published, proposed):
    lease = MemoryLease({"recordDescription": "An Article", "schemaNodes": [node]})
    saved = publish_values(lease, {node["name"]: old}, "document", complete=True,
                           disagreements=reading_disagreements([node["id"], *path], carried) if carried else ())["values"][0]
    lease.historical = {"snapshot": {"id": "old-snapshot", "values": [saved]},
                        "manifest": {"coverage": {"reprocessValueIds": []}}}
    lease.state["selection"]["id"] = str(uuid4())
    result = publish_values(lease, {node["name"]: fresh}, "document", complete=True,
                            disagreements=reading_disagreements([node["id"], *path], readings) if readings else ())
    assert [(c["historical"], c["proposed"]) for c in result["coverage"]["historicalProposals"].get(saved["id"], {
        "conflicts": []})["conflicts"]] == proposed
    assert all(c["path"] == path for c in result["coverage"]["historicalProposals"].get(saved["id"], {"conflicts": []})["conflicts"])
    if published is None:
        assert result["values"] == []
    else:
        value = result["values"][0]
        assert value["lineage"] == [f"old-snapshot:{saved['id']}"]
        assert (value["modelValue"], [a["value"] for a in value["disagreement"][0]["alternatives"]]
                if "disagreement" in value else None) == published


def test_reprocessing_replaces_a_carried_disagreement():
    lease = MemoryLease({"recordDescription": "An Article", "schemaNodes": [TITLE]})
    saved = publish_values(lease, {"title": None}, "document", complete=True,
                           disagreements=reading_disagreements(["title"], ["A", "C"]))["values"][0]
    lease.historical = {"snapshot": {"id": "old-snapshot", "values": [saved]},
                        "manifest": {"coverage": {"reprocessValueIds": [saved["id"]]}}}
    lease.state["selection"]["id"] = str(uuid4())
    value = publish_values(lease, {"title": "D"}, "document", complete=True)["values"][0]
    assert value["modelValue"] == "D" and "disagreement" not in value


def test_a_null_read_never_erases_a_saved_value_after_its_field_changes_meaning():
    """Apply changes with an edited description, then a context reads nothing: the saved value stays."""
    node = {"id": "title", "name": "title", "type": "string"}
    lease = MemoryLease({"recordDescription": "An Article", "schemaNodes": [node]})
    old = publish_values(lease, {"title": "A"}, "document", complete=True)["values"][0]
    lease.historical = {"snapshot": {"id": "old-snapshot", "values": [old]}, "manifest": {"coverage": {"reprocessValueIds": []}}}
    lease.state["selection"] = {**lease.state["selection"], "id": str(uuid4()), "schemaTree": {
        "recordDescription": "An Article", "schemaNodes": [{**node, "description": "The article's own title"}]}}
    assert publish_values(lease, {"title": None}, "document", complete=True)["values"] == []
    assert publish_values(lease, {"title": "B"}, "document", complete=True)["values"][0]["modelValue"] == "B"


def test_article_disagreement_survives_every_publication_and_replay():
    from tests.test_record_scope import disagreement_article_input, disagreement_article_reply
    request, source = disagreement_article_input(grounding="quoted")
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    chat = CountingChat(disagreement_article_reply)
    def extract(router, counter):
        return run.dispatch(None, source, request, router, counter={"fields": counter, "reasoning": counter})
    result = finish(lease, chat, extract)
    assert len(result["value_contexts"][0]) == 3
    publications = list(lease.publications.values())
    finished = final_snapshot(lease)
    expected = {v["fieldId"]: v["disagreement"] for v in finished["values"] if "disagreement" in v}
    assert set(expected) == {"title-id", "year-id"}
    assert publications[-1]["coverage"]["finalizedAttempt"]["complete"] is True
    assert any(value["evidence"] for publication in publications for value in publication["values"])

    def carried():
        """Once a publication saves a disagreement, every later one that saves its field carries it. A publication
        repeated with the same identity is the same snapshot, so each counts once, where it was first saved."""
        seen = False
        for identity, publication in lease.publications.items():
            for value in publication["values"]:
                if value["fieldId"] in expected and "disagreement" in value:
                    seen = True
                    assert value["disagreement"] == expected[value["fieldId"]] and value["processing"] == "saved"
                elif seen and value["fieldId"] in expected:
                    pytest.fail(f"{identity} dropped a saved disagreement")
        return seen
    assert carried()
    count = len(chat.calls)
    finish(lease, chat, extract)
    assert len(chat.calls) == count  # a replay reads every reply from its checkpoint
    assert carried()


def test_a_disagreements_retained_values_do_not_depend_on_start_page():
    from tests.test_record_scope import disagreement_article_input, disagreement_article_reply
    request, _ = disagreement_article_input(grounding="quoted")
    baseline = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    finals = []
    for page in (None, 1, 3):
        request, source = disagreement_article_input(page, grounding="quoted")
        lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
        lease.state, lease.attempt = deepcopy(baseline.state), baseline.attempt
        chat = CountingChat(disagreement_article_reply)
        result = finish(lease, chat, lambda router, counter: run.dispatch(None, source, request, router,
            counter={"fields": counter, "reasoning": counter}))
        assert len(result["value_contexts"][0]) == 3
        finals.append(final_snapshot(lease)["values"])
    assert any("disagreement" in value for value in finals[0])
    assert all(each == finals[0] for each in finals)


@pytest.mark.parametrize("explicit", [False, True])
@pytest.mark.parametrize("unread", [False, True])
def test_final_publication_never_completes_unread_source(explicit, unread):
    lease = MemoryLease({"recordDescription": "document", "schemaNodes": []})
    result = {"records": [], "calls": [{"ok": True}],
              "issues": [{"code": "source_unread", "detail": "Unread segment"}] if unread else []}
    if explicit:
        result["completeness"] = {"processing": True}
    assert retained.processing_complete(result) is not unread
    publish_final(lease, result)
    final = next(iter(lease.publications.values()))
    assert final["coverage"]["finalizedAttempt"]["complete"] is not unread


@pytest.mark.parametrize("failed_second", [False, True])
def test_article_document_fields_wait_for_every_context(failed_second):
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8192, "grounding": "off"}})
    source = evidence(passages(["First part. " + "word " * 2300, "Second part. " + "word " * 2300]))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))

    def answer(system, user, schema):
        if "title" not in schema["properties"]:
            return {}
        if "Second part." in user:
            if failed_second:
                return Reply('{"title":"Refused title"}', 999, 6, "stop", 0)
            return {"title": "Second title"}
        return {"title": "First title"}

    result = finish(lease, CountingChat(answer), lambda router, counter: run.dispatch(
        None, source, request, router, counter={"fields": counter, "reasoning": counter}))

    assert [call["ok"] for call in result["calls"] if call["stage"] == "document"] == [True, not failed_second]
    expected_title = "First title" if failed_second else None
    assert result["records"][0]["title"] == expected_title
    assert result["records"][0]["filename"] == "bauer.pdf"
    snapshots = list(lease.publications.values())
    field_values = [(saved["coverage"], value) for saved in snapshots for value in saved["values"]
                    if value["node"].get("valueSource") in ("document", "source-filename")]
    titles = [(coverage, value) for coverage, value in field_values if value["fieldId"] == "title"]
    first_coverage, first = titles[0]
    assert first["modelValue"] == "First title"
    assert first["grounding"] == "provisional"
    assert first["id"] not in first_coverage["completedDocumentFields"]
    filenames = [value for _, value in field_values if value["fieldId"] == "file"]
    assert filenames
    assert all(value["modelValue"] == "bauer.pdf" and value["evidence"] == [] for value in filenames)
    last_coverage, last = titles[-1]
    assert last["modelValue"] == expected_title
    assert (last["id"] in last_coverage["completedDocumentFields"]) is not failed_second
    assert last["processing"] == ("saved" if failed_second else "absent")
    assert snapshots[-1]["coverage"]["finalizedAttempt"]["complete"] is not failed_second


def test_article_drain_does_not_replay_a_rejected_legacy_document_reply():
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {"grounding": "off"}})
    source = evidence(passages(["Title in source."]))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    chat = CountingChat(lambda *_: pytest.fail("the planner must use the saved reply"))
    counter = Counter()

    def plan():
        router = Router(chat, chat, CapturePlanner(lease))
        return run.dispatch(None, source, request, router, counter={"fields": counter, "reasoning": counter})

    with pytest.raises(NeedsCall):
        plan()
    (document,) = lease.units.values()
    document["failures"][lease.attempt] = {"output": {"parsed": {"title": "Refused title"},
        "calls": [asdict(calls.Call("document", None, 999, 6, 0, "stop", False, "prompt-count mismatch"))]}}
    lease.intent = "PAUSE"
    body = document["input"]["request"]["body"]
    parsed, attempts = CapturePlanner(lease).complete(chat, **{key: body[key] for key in
        ("stage", "record", "system", "user", "schema", "max_tokens")})
    assert parsed is None and not attempts[-1].ok
    with pytest.raises(Boundary):
        plan()

    assert all(value["modelValue"] != "Refused title"
               for snapshot in lease.publications.values() for value in snapshot["values"])


def test_article_keeps_the_producer_of_carried_document_fields():
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {"grounding": "off"}})
    source = evidence(passages(["Hill."]))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    saved = publish_values(lease, {"title": "Historical title", "filename": "bauer.pdf"},
                           "document-fields", complete=True, field_ids={"title", "file"})
    lease.publications.clear()
    lease.historical = {"snapshot": {"id": "historical", **deepcopy(saved)}, "manifest": {"coverage": {}}}
    lease.state["selection"]["id"] = str(uuid4())

    def answer(system, user, schema):
        assert set(schema["properties"]) == {"entry_no", "site", "year", "finds"}
        return {"site": "Hill"}

    result = finish(lease, CountingChat(answer), lambda router, counter: run.dispatch(
        None, source, request, router, counter={"fields": counter, "reasoning": counter}))

    assert result["records"][0]["title"] == "Historical title"
    assert result["records"][0]["filename"] == "bauer.pdf"
    assert lease.historical["snapshot"]["values"] == saved["values"]
    assert all(value["fieldId"] not in {"title", "file"}
               for snapshot in lease.publications.values() for value in snapshot["values"])
    assert list(lease.publications.values())[-1]["coverage"]["finalizedAttempt"]["complete"]


@pytest.mark.parametrize(("first_title", "reread_title", "expected_processing"), [
    pytest.param("First title", "First title", "saved", id="confirmed-title"),
    pytest.param(None, None, "absent", id="confirmed-absence"),
    pytest.param("First title", None, None, id="preserved-historical-title"),
])
def test_article_adoption_completes_a_confirmed_provisional_document_field(
    first_title, reread_title, expected_processing,
):
    schema = SCHEMA.model_copy(update={"nodes": [node for node in SCHEMA.nodes if node.value_source != "source-filename"]})
    request = run.ExtractRequest(schema=schema, options={"strategy": "article", "article": {
        "context": "bounded", "context_tokens": 8192, "grounding": "off"}})
    source = evidence(passages(["First part. " + "word " * 2300, "Second part. " + "word " * 2300]))
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))

    def extract(router, counter):
        return run.dispatch(None, router.runtime.filter_evidence(source), request, router,
                            counter={"fields": counter, "reasoning": counter})

    def model(title):
        def answer(system, user, schema):
            return {"title": title} if "title" in schema["properties"] else {"site": "Hill"}
        return CountingChat(answer)

    first_model = model(first_title)
    _, _, answered = drive(lease, first_model, extract, chunks=1, until=bool)
    assert answered == ["document"]
    lease.intent = "PAUSE"
    with pytest.raises(Boundary):
        extract(Router(first_model, first_model, CapturePlanner(lease)), Counter())

    snapshot_id, snapshot = next(reversed(lease.publications.items()))
    (provisional,) = snapshot["values"]
    assert provisional["modelValue"] == first_title
    assert provisional["processing"] == ("unprocessed" if first_title is None else "saved")
    assert provisional["grounding"] == "provisional"
    assert not snapshot["coverage"]["completedDocumentFields"]
    assert not snapshot["coverage"]["completedScopes"]

    # Apply changes pins this cut as the fixed history of the next generation.
    lease.historical = {"snapshot": {"id": snapshot_id, **deepcopy(snapshot)},
                        "manifest": {"coverage": {"snapshotId": snapshot_id, "reprocessValueIds": []}}}
    lease.state["selection"]["id"] = str(uuid4())
    lease.state["generation"] += 1
    lease.attempt = str(uuid4())
    lease.intent = "RUN"
    lease.plans.clear()

    new_model = model(reread_title)
    new_model.model = "fake/replacement"
    lease.state["effective"]["models"]["fields"] = {"model": new_model.model}
    result = finish(lease, new_model, extract)

    reads = [call["user"] for call in new_model.calls if "title" in call["schema"]["properties"]]
    assert len(reads) == 2 and all(f"{word} part." in read for word, read in zip(("First", "Second"), reads))
    assert result["records"][0]["title"] == reread_title
    confirmed = [(value, saved["coverage"]) for saved in lease.publications.values() for value in saved["values"]
                 if value["fieldId"] == "title" and value["selectionId"] == lease.state["selection"]["id"]]
    if expected_processing is None:
        assert not confirmed
        assert all(provisional["id"] not in saved["coverage"].get("completedDocumentFields", {})
                   for saved in lease.publications.values())
    else:
        assert confirmed
        for value, coverage in confirmed:
            assert value["id"] == provisional["id"]
            assert value["modelValue"] == reread_title
            assert value["grounding"] == "ungrounded" and value["processing"] == expected_processing
            assert value["lineage"] == [f"{snapshot_id}:{provisional['id']}"]
            assert coverage["completedDocumentFields"] == {value["id"]: True}
    assert lease.historical["snapshot"]["values"] == lease.publications[snapshot_id]["values"] == [provisional]
    assert list(lease.publications.values())[-1]["coverage"]["finalizedAttempt"]["complete"] is True


def test_catalog_completed_document_halves_replace_their_failed_parent_window():
    source = unified_evidence("Vorwort first Echo", "Index second Echo")
    tree = {"recordDescription": "A numbered entry", "schemaNodes": [
        {"id": "title", "name": "title", "type": "string", "valueSource": "document"}]}
    request = unified_request(tree, overlap=0)
    lease = MemoryLease(tree)

    def document(window):
        if "first" in window and "second" in window:
            return Reply("", 10, 0, "length", 0)
        return {"title": {"value": "Echo", "quote": "Echo"}}

    model = CountingChat(Model(source, document=document))
    result = finish(lease, model, lambda router, counter: run.dispatch(None, source, request, router, counter=counter))
    assert [call["ok"] for call in result["calls"] if call["stage"] == "document"] == [False, True, True]
    assert result["records"] == []
    assert result["processing"]["document"] == {"applicable": True, "windows": 2, "failed": 0}
    for cut in lease.publications.values():
        title, = cut["values"]
        assert title["modelValue"] == "Echo" and title["grounding"] == "ungrounded"
        assert cut["coverage"]["completedDocumentFields"] == {title["id"]: True}


def test_adopted_array_evidence_follows_occurrences_and_presentation_renames():
    title = {"id": "author", "name": "name", "type": "string"}
    authors = {"id": "people", "name": "authors", "type": "array", "children": [title]}
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [authors]})
    old_path = ["records", 0, "authors"]
    saved = publish_values(lease, {"authors": [{"name": n} for n in ("Alice", "Alice", "Eve")]}, "document",
                           links=[{"path": [*old_path, 0, "name"], "segment": "old", "cell": "t1"}])
    old, = saved["values"]
    old["evidence"][0]["occurrenceIds"] = ["occurrence"]
    lease.historical = {"snapshot": {"id": "cut", **saved}}
    history = deepcopy(lease.historical)
    lease.state["selection"]["id"] = str(uuid4())
    lease.state["selection"]["schemaTree"]["schemaNodes"] = [
        {**authors, "name": "people", "children": [{**title, "name": "by"}]}]
    path = ["records", 0, "people"]
    fields = {"people": [{"by": name} for name in ("Bob", "Alice", "Alice")]}
    links = [{"path": [*path, i, "by"], "segment": seg} for i, seg in ((0, "bob"), (1, "covered"), (2, "alice"))]
    links.append(deepcopy(links[0]))
    original_links = deepcopy(links)
    live = publish_values(lease, fields, "document", links=links, historical=lease.historical)
    publish_final(lease, {"strategy": "article", "records": [fields], "evidence": links})

    for snapshot, grounding in [(live, "provisional"), (final_snapshot(lease), "ungrounded")]:
        value, = snapshot["values"]
        assert value["modelValue"] == [{"by": n} for n in ("Alice", "Alice", "Eve", "Bob")]
        assert value["grounding"] == grounding
        assert value["lineage"] == ["cut:" + old["id"]]
        assert value["evidence"] == [
            {**old["evidence"][0], "producer": {"path": [*path, 0, "by"], "segment": "old", "cell": "t1"}},
            {"anchorId": "a_bob", "occurrenceIds": [], "producer": {**links[0], "path": [*path, 3, "by"]}},
            {"anchorId": "a_alice", "occurrenceIds": [], "producer": {**links[2], "path": [*path, 1, "by"]}},
        ]
    assert lease.historical == history and links == original_links


@pytest.mark.parametrize("provisional", [True, False])
def test_adopted_object_evidence_only_supports_kept_children(provisional):
    children = [{"id": n, "name": n, "type": "string"} for n in ("title", "author", "date")]
    node = {"id": "work", "name": "work", "type": "object", "children": children}
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [node]})
    def link(field, segment):
        return {"path": ["records", 0, "work", field], "segment": segment}
    old_title = link("title", "old")
    before = publish_values(lease, {"work": {"title": "Saved", "author": "Alice"}}, "document",
                            links=[old_title], complete=not provisional)
    lease.historical = {"snapshot": {"id": "cut", **before}}
    fields = {"work": {"title": "Rejected", "author": "Alice", "date": "1827"}}
    author, date = link("author", "confirmed"), link("date", "new")
    publish_final(lease, {"strategy": "article", "records": [fields], "evidence": [link("title", "wrong"), author, date]})
    final = final_snapshot(lease)
    value, = final["values"]
    assert value["modelValue"] == {"title": "Saved", "author": "Alice", "date": "1827"}
    assert [entry["producer"] for entry in value["evidence"]] == [old_title, date] + ([author] if provisional else [])
    assert final["coverage"]["historicalProposals"][value["id"]]["conflicts"] == [
        {"path": ["title"], "historical": "Saved", "proposed": "Rejected"}]


@pytest.mark.parametrize("earlier,later,old_link,expected_segment", [
    ("Saved", "Saved", False, "new"), ("Saved", "Saved", True, "old"),
    ("Saved", None, True, "old"), ("Saved", "Conflict", False, None), (None, None, False, None),
])
def test_final_article_settles_unread_and_confirmed_provisional_scalars(earlier, later, old_link, expected_segment):
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [TITLE]})
    path = ["records", 0, "title"]
    old = publish_values(lease, {"title": earlier}, "document",
                         links=[{"path": path, "segment": "old"}] if old_link else [])
    lease.historical = {"snapshot": {"id": "cut", **old}}
    links = [{"path": path, "segment": "new"}] if later else []
    publish_final(lease, {"strategy": "article", "records": [{"title": later} if later else {}], "evidence": links})
    value, = final_snapshot(lease)["values"]
    assert value["modelValue"] == earlier
    assert value["lineage"] == ["cut:" + old["values"][0]["id"]]
    assert value["processing"] == ("saved" if earlier else "absent")
    assert value["grounding"] == ("grounded" if expected_segment else "ungrounded")
    assert [entry["producer"]["segment"] for entry in value["evidence"]] == ([expected_segment] if expected_segment else [])


def test_unchanged_array_with_changed_meaning_keeps_its_existing_row():
    node = {"id": "items", "name": "items", "type": "array", "itemType": "string"}
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [node]})
    fields = {"items": ["bronze"]}
    old = publish_values(lease, fields, "document", complete=True)
    lease.historical = {"snapshot": {"id": "cut", **old}}
    lease.state["selection"]["schemaTree"]["schemaNodes"] = [{**node, "description": "Updated"}]
    publish_final(lease, {"strategy": "article", "records": [fields]})
    assert final_snapshot(lease)["values"] == []


@pytest.mark.parametrize("context,grounded,expected", [
    ("A", "B", ["bronze", "bronze"]), ("B", "A", ["bronze"]),
    ("B", None, ["bronze", "bronze"]), ("A", None, ["bronze"]), (None, None, ["bronze"]),
])
def test_reread_compares_grounded_segment_then_primary_context_with_completed_scopes(context, grounded, expected):
    node = {"id": "items", "name": "items", "type": "array", "itemType": "string"}
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [node]})
    fields = {"items": ["bronze"]}
    path = ["records", 0, "items", 0]
    old = publish_values(lease, fields, "document", primary=[{"segment": "A", "start": 0, "end": 6}])
    old["coverage"]["completedScopes"]["other"] = {"scope": "document-fields", "primary": [{"segment": "B"}]}
    lease.historical = {"snapshot": {"id": "cut", **old}}
    links = [{"path": path, "segment": grounded}] if grounded else []
    publish_final(lease, {"strategy": "article", "records": [fields], "evidence": links,
                          "articleItemSegments": [[path, [context]]] if context else []})
    final = final_snapshot(lease)
    value, = final["values"]
    assert value["modelValue"] == expected
    if links:
        assert value["evidence"][0]["producer"]["path"] == [*path[:-1], len(expected) - 1]
    assert "articleItemSegments" not in final["coverage"]["diagnostics"]


@pytest.mark.parametrize("multiple", [True, False])
def test_live_and_final_article_use_primary_passages_of_the_producing_context(monkeypatch, multiple):
    from kei_exp.kie.extract import article
    from kei_exp.kie.extract.contexts import Context

    tree = {"recordDescription": "Article", "schemaNodes": [
        {"id": "items", "name": "items", "type": "array", "itemType": "string"}]}
    request = run.ExtractRequest(schema=tree, options={"strategy": "article", "start_page": 2, "article": {
        "context": "bounded", "context_tokens": 8192, "grounding": "off"}})
    a, = passages(["First part"])
    b, = passages(["Second part"], page=2)
    groups = ([Context((a,))] if multiple else []) + [Context((b,), overlap=(a,))]
    monkeypatch.setattr(article, "source_contexts", lambda *_: groups)
    lease = MemoryLease(tree)
    old = publish_values(lease, {"items": ["bronze"]}, "document", primary=[{"segment": a.id, "start": 0, "end": 10}])
    lease.historical = {"snapshot": {"id": "cut", **old}, "manifest": {"coverage": {}}}
    def extract(router, counter):
        source = router.runtime.filter_evidence(evidence([a, b]))
        assert source.passages == (a, b)
        return run.dispatch(None, source, request, router, counter={"fields": counter, "reasoning": counter})
    model = CountingChat(lambda system, user, schema:
                         {"items": ["bronze"] if "Second part" in user else []} if "items" in schema["properties"] else {})
    result = finish(lease, model, extract)
    assert result["articleItemSegments"] == [[["records", 0, "items", 0], [b.id]]]
    live, = [snap for snap in lease.publications.values()
             if any(part["primary"][0]["segment"] == b.id for part in snap["coverage"].get("completedScopes", {}).values())]
    for snap in (live, final_snapshot(lease)):
        assert snap["values"][0]["modelValue"] == ["bronze", "bronze"]
        assert "articleItemSegments" not in snap["coverage"].get("diagnostics", {})


@pytest.mark.parametrize("stage", ["discovery", "entry"])
def test_catalog_splits_a_window_after_replaying_its_parsed_non_object_reply(stage):
    source = unified_evidence("1. Ort.\nFind: F1 (1).\nFind: F2 (2).\nFind: F3 (3).")
    request = unified_request(overlap=0)
    lease = MemoryLease(request.schema_.model_dump(by_alias=True, exclude_none=True))
    model = Model(source)
    prompt = {"discovery": "You find where records begin", "entry": "You extract structured data from one record"}
    first = True

    def answer(system, user, schema):
        nonlocal first
        if first and system.startswith(prompt[stage]):
            first = False
            return []
        return model(system, user, schema)

    result = finish(lease, CountingChat(answer),
                    lambda router, counter: run.dispatch(None, source, request, router, counter=counter))
    checkpoints = [unit["checkpoint"]["output"] for unit in lease.units.values()
                   if unit["descriptor"]["stage"] == stage]
    assert len(checkpoints) >= 3
    assert checkpoints[0]["parsed"] == [] and checkpoints[0]["calls"][-1]["ok"]
    assert all(isinstance(output["parsed"], dict) for output in checkpoints[1:])
    assert any(issue["code"] == "reply_malformed" for issue in result["issues"])
    assert result["processing"]["discovery" if stage == "discovery" else "entries"]["failed"] == 0
    assert result["records"][0]["site"] == "Ort"


def test_final_article_retracts_a_live_append_when_grounding_locates_the_historical_occurrence():
    node = {"id": "items", "name": "items", "type": "array", "itemType": "string"}
    lease = MemoryLease({"recordDescription": "Article", "schemaNodes": [node, TITLE]})
    path = ["records", 0, "items", 0]
    link = {"path": path, "segment": "A"}
    fields = {"items": ["bronze"]}
    old = publish_values(lease, fields, "document", primary=[{"segment": "A", "start": 0, "end": 6}],
                         links=[link], complete=True)
    items, title = old["values"]
    lease.historical = {"snapshot": {"id": "cut", **old}, "manifest": {"coverage": {"reprocessValueIds": [title["id"]]}}}
    lease.state["selection"]["id"] = str(uuid4())
    live = publish_values(lease, fields, "document", item_segments={tuple(path): {"B"}})
    assert live["values"][0]["modelValue"] == ["bronze", "bronze"]
    assert live["values"][0]["grounding"] == "provisional"
    result = {"strategy": "article", "records": [fields], "evidence": [link], "articleItemSegments": [[path, ["B"]]]}
    publish_final(lease, result)
    publish_final(lease, result)
    value = next(row for row in final_snapshot(lease)["values"] if row["id"] == items["id"])
    assert value["modelValue"] == ["bronze"] and value["grounding"] == "ungrounded"
    assert value["lineage"] == ["cut:" + items["id"]] and value["evidence"] == items["evidence"]
