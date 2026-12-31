from types import SimpleNamespace
import pytest
from kei_exp.workflows import boot
from kei_exp.workflows.durable_extract import delete_quiescent_history

GRAPH={"attempts":[{"id":"old","workflowId":"root-old"},{"id":"new","workflowId":"root-new"}],"captures":[{"id":"capture"}]}
IDS=["root-old","root-new","kei-call:old:capture","kei-call:new:capture"]

@pytest.mark.parametrize("state,updated,expected",[("PENDING",None,False),("ENQUEUED",None,False),("CANCELLED",100,False),("CANCELLED",99,True),("MAX_RECOVERY_ATTEMPTS_EXCEEDED",100,False),("SUCCESS",None,True),("ERROR",None,True)])
def test_native_history_waits_for_all_linked_calls_and_the_worker_boot_boundary(state,updated,expected):
    deleted=[]
    def statuses(ids):
        assert ids==IDS
        return [SimpleNamespace(workflow_id=id,status=state if id==IDS[2] else "SUCCESS",updated_at=updated) for id in ids]
    boundary = boot.Boundary(100, frozenset({(IDS[2], state, updated)}))
    assert delete_quiescent_history(GRAPH,boundary,statuses,deleted.extend) is expected
    assert deleted==(IDS if expected else [])


@pytest.mark.parametrize("reason", boot.STOPPED)
def test_a_backdated_call_stop_preserves_the_graph_until_the_next_worker(reason):
    deleted = []

    def statuses(ids):
        return [SimpleNamespace(workflow_id=IDS[2], status=reason, updated_at=99)]

    assert not delete_quiescent_history(GRAPH, boot.Boundary(100), statuses, deleted.extend)
    assert deleted == []
    following = boot.Boundary(101, frozenset({(IDS[2], reason, 99)}))
    assert delete_quiescent_history(GRAPH, following, statuses, deleted.extend)
    assert deleted == IDS


def test_failed_status_read_deletes_no_history():
    deleted=[]
    def failed(ids):
        raise OSError("database unavailable")
    with pytest.raises(OSError):
        delete_quiescent_history(GRAPH,boot.Boundary(100),failed,deleted.extend)
    assert deleted==[]


class _RecordingRuntime:
    def __init__(self):
        self.saved_records = []
        self.planned = []

    def complete(self, chat, **kwargs):
        return chat.complete_call(**kwargs)

    def plan_records(self, stage, scopes, *, partial=False, display_units=None):
        self.planned.append((stage, scopes, partial))

    def saved_record(self, fields, scope, *, record=0, links=(), primary=(), disagreements=(),
                     item_segments=None, coverage_scopes=None, scope_index=None):
        self.saved_records.append({
            "fields": fields,
            "scope": scope,
            "record": record,
            "links": list(links),
            "primary": list(primary),
            "disagreements": list(disagreements),
        })


class _StubChat:
    def __init__(self, router_fn):
        from kei_exp.kie.extract.llm import OpenAIChat
        self.model = "stub-model"
        self._fn = router_fn

    def complete(self, *, system="", user="", schema=None, max_tokens=None):
        from kei_exp.kie.extract.llm import Reply
        return self._fn(system=system, user=user, schema=schema, max_tokens=max_tokens)


class _InstructionRuntimeChat:
    """Satisfies models.instruction_chat while allowing runtime capture of saved_record."""


def test_durable_batch_partial_clears_primary_ranges_and_preserves_succeeded_single_batch_ranges(monkeypatch):
    from kei_exp.kie.extract import article, run
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router
    from kei_exp.kie.extract.stages import Issue, Link
    from tests.helpers.extraction import WordCounter
    from tests.test_extract_stages import evidence, passages

    class _FakeOpenAIChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://localhost:0/v1/chat/completions", model="stub")

        def complete(self, system, user, *, schema=None, max_tokens=None):
            raise AssertionError("not called directly")

    class _FakeRuntime(_RecordingRuntime):
        def complete(self, chat, **kwargs):
            return {"summary": "ok"}, [Call(kwargs["stage"], kwargs["record"], 5, 2, 0.01, "stop", True)]

    monkeypatch.setattr("kei_exp.kie.extract.retained.document_inputs", lambda _chat, sch: (sch, {}))
    src = evidence(passages(["Alpha row one", "Beta row two"]))
    req_rows = run.ExtractRequest(
        schema={
            "recordScope": "document",
            "recordDescription": "Doc",
            "schemaNodes": [
                {
                    "id": "rows",
                    "name": "rows",
                    "type": "array",
                    "children": [{"id": "col", "name": "col", "type": "string"}],
                }
            ],
        },
        options={"strategy": "article", "article": {"reading": "source_spans", "batches_version": 2, "grounding": "semantic"}},
    )
    runtime_a = _FakeRuntime()
    monkeypatch.setattr(
        "kei_exp.kie.extract.source_batch.read_source_batch",
        lambda *_a, **_kw: (
            {"rows": [{"col": "Alpha"}]},
            [Link(("records", 0, "rows", 0, "col"), src.passages[0].id, 1, (0.0, 0.0, 10.0, 10.0), True, "quoted")],
            {},
            [Call("record", 0, 10, 4, 0.01, "stop", True)],
            [Issue("deadline_partial", "stopped after window 1", 0)],
        ),
    )
    c = WordCounter()
    c.context_tokens = 8192
    res_a = article.extract(
        None,
        src,
        req_rows,
        Router(_FakeOpenAIChat(), _FakeOpenAIChat(), runtime=runtime_a),
        counter={"fields": c, "reasoning": c},
    )
    assert any(i["code"] == "deadline_partial" for i in res_a["issues"])
    assert runtime_a.saved_records
    assert all(rec["primary"] == [] for rec in runtime_a.saved_records)
    assert any(all(lk.get("partialRecord") is True for lk in rec["links"]) for rec in runtime_a.saved_records if rec["links"])

    # #10: When len(batches) == 1 across multiple value windows and window 2 fails,
    # preserve window 1's succeeded primary ranges instead of wiping primary = []!
    monkeypatch.setattr(
        "kei_exp.kie.extract.source_batch.read_source_batch",
        lambda *_a, **_kw: (None, [], {}, [], []),
    )
    calls_seen = []

    class _WindowRuntime(_RecordingRuntime):
        def complete(self, chat, **kwargs):
            calls_seen.append(kwargs["stage"])
            if len(calls_seen) == 1:
                return {"title": "FirstWindow"}, [Call(kwargs["stage"], kwargs["record"], 8, 3, 0.01, "stop", True)]
            return None, [Call(kwargs["stage"], kwargs["record"], 8, 0, 0.01, "error", False, error="simulated failure")]

    req_single = run.ExtractRequest(
        schema={
            "recordScope": "document",
            "recordDescription": "Doc",
            "schemaNodes": [{"id": "title", "name": "title", "type": "string"}],
        },
        options={
            "strategy": "article",
            "article": {"context": "bounded", "context_tokens": 8192, "reading": "source_spans", "batches_version": 2, "grounding": "semantic"},
        },
    )
    long_src = evidence(passages(["Alpha " * 3000, "Beta " * 3000]))
    runtime_b = _WindowRuntime()
    c_b = WordCounter()
    c_b.context_tokens = 16384
    article.extract(
        None,
        long_src,
        req_single,
        Router(_FakeOpenAIChat(), _FakeOpenAIChat(), runtime=runtime_b),
        counter={"fields": c_b, "reasoning": c_b},
    )
    assert len(runtime_b.saved_records) >= 1
    assert any(rec["primary"] for rec in runtime_b.saved_records)


def test_article_grounding_stops_cooperatively_on_deadline_and_keeps_completed_links(monkeypatch):
    from kei_exp.kie.extract import article, run
    from kei_exp.kie.extract.assembly import GroundingResult
    from kei_exp.kie.extract.llm import OpenAIChat, Reply
    from kei_exp.kie.extract.models import Router
    from kei_exp.kie.extract.stages import Link
    from tests.helpers.extraction import WordCounter
    from tests.test_extract_stages import evidence, passages

    grounding_prompts = []
    stop_flag = False

    class _SeqOpenAIChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://localhost:0/v1/chat/completions", model="stub")

        def complete(self, system, user, *, schema=None, max_tokens=None):
            grounding_prompts.append(user)
            if len(grounding_prompts) == 1:
                toks = len(system.split()) + len(user.split()) + WordCounter.template_tokens
                return Reply('{"a": "Alpha", "b": "Beta"}', toks, 5, "stop", 0.01)
            raise AssertionError("Should not execute LLM call after should_stop() fires")

    def _fake_ground_records(slices, schema, chat, **kwargs):
        nonlocal stop_flag
        on_batch = kwargs["on_batch"]
        lnk1 = Link(("records", 0, "a"), "p1_s0", 1, (0.0, 0.0, 10.0, 10.0), True, "quoted")
        on_batch([lnk1])
        stop_flag = True
        chat.for_stage("grounding").complete("sys", "usr")
        return GroundingResult()

    monkeypatch.setattr(article, "ground_records", _fake_ground_records)
    req = run.ExtractRequest(
        schema={
            "recordScope": "document",
            "recordDescription": "Doc",
            "schemaNodes": [
                {"id": "a", "name": "a", "type": "string"},
                {"id": "b", "name": "b", "type": "string"},
            ],
        },
        options={"strategy": "article", "article": {"grounding": "semantic"}},
    )
    src = evidence(passages(["Alpha and Beta"]))
    c = WordCounter()
    c.context_tokens = 8192
    res = article.extract(
        None,
        src,
        req,
        Router(_SeqOpenAIChat(), _SeqOpenAIChat()),
        counter={"fields": c, "reasoning": c},
        should_stop=lambda: stop_flag,
    )
    assert any(i["code"] == "deadline_partial" for i in res["issues"])
    assert any(ev["path"] == ["records", 0, "a"] for ev in res["evidence"])
