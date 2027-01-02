"""kei's Extraction workflows: one durable attempt (`extractDurableV1`) per admitted attempt, on the kei-extract lane.

A planning step yields immutable captures. One child workflow and step per
provider request preserves outputs across the coordination/DBOS ack gap.
"""
from __future__ import annotations

from dataclasses import asdict
from time import monotonic

from dbos import DBOS, SetWorkflowID, WorkflowSerializationFormat

from kei_exp.kie.extract.discovery import StreamedPlaces

from kei_exp import runs
from kei_exp.kie.extract import calls
from kei_exp.kie.extract import tokens
from kei_exp.kie.extract.durable import Boundary, CapturePlanner, NeedsCall
from kei_exp.kie.extract.llm import CompatibleChat, NuExtractChat, OpenAIChat, composed_order
from kei_exp.kie.extract.gliformer import GLiFormerFields
from kei_exp.kie.extract.captured_provider import CapturedChat, FormatRefused, hydrate_vision_http_request
from kei_exp.kie.extract.llm import RateLimitError
from kei_exp.kie.extract.method import ArticleOptions, UnifiedOptions
from kei_exp.kie.extract.models import Router, admitted_article, admitted_routes
from kei_exp.kie.extract.run import PDF_READER, ExtractRequest, Options, dispatch, pinned_pdf
from kei_exp.kie.extract.scheduler import SHARED_BACKPRESSURE, estimate_inflight_tokens
from kei_exp.kie.passages import load
from kei_exp.workflows import config
from kei_exp.workflows.coordination import CoordinationPool, Lease

_pool: CoordinationPool | None = None


def configure(url: str):
    global _pool
    pool = CoordinationPool(url)
    try:
        pool.ready()
    except BaseException:
        pool.close()
        raise
    _pool = pool


def close_coordination():
    global _pool
    if _pool is not None:
        _pool.close()
        _pool = None


def coordinator() -> CoordinationPool:
    if _pool is None:
        raise RuntimeError("Extraction coordination has not been initialized")
    return _pool


def show(key, value):
    """Progress Studio shows while the run reads, as this workflow's DBOS event. Display only: it is never read back
    by the run, and failing to write it never fails a call."""
    try:
        DBOS.set_event(key, value, serialization_type=WorkflowSerializationFormat.PORTABLE)
    except Exception:
        pass


class FieldPreview:
    def __init__(self, record, catalog_nodes, project=None):
        from .streamed_fields import StreamedFields
        self.started = monotonic()
        self.record = record
        self.catalog_nodes = catalog_nodes
        self.project = project
        self.fields = StreamedFields()
        self.at = 0.0

    def feed(self, delta):
        self.fields.feed(delta)
        now = monotonic()
        interval = 0.25 if now - self.started < 5 else 1.0
        if now - self.at >= interval:
            self.done()
            self.at = now

    def done(self):
        from .streamed_fields import catalog_values
        preview = self.fields.preview()
        if self.catalog_nodes is not None:
            preview = catalog_values(preview, self.catalog_nodes)
        if self.project is not None:
            preview = self.project(preview)
        show("fields", {**preview, "record": self.record})


class Shown:
    """A discovery reply's places as they are generated, shown at most every half second and once complete."""

    def __init__(self):
        self.places, self.at = StreamedPlaces(), 0.0

    def feed(self, delta):
        from time import monotonic
        if self.places.feed(delta) and monotonic() - self.at >= 0.5:
            self.at = monotonic()
            show("places", self.places.places)

    def done(self):
        show("places", self.places.places)


def discovery_event(discovery):
    """Studio's discovery progress (`discoveryProgress`): the record starts found so far, and each discovery capture
    this round yielded with the lines its window labels from L1."""
    return {"found": discovery["found"], "windows": [{"capture": capture, "lines": lines}
                                                     for capture, lines in sorted(discovery["windows"].items())]}


def failed_output(output):
    return not output.get("formatRefused") and any(not call.get("ok") and not call.get("recovered") for call in output.get("calls",[]))


def chat_for(provider):
    if provider["adapterVersion"] != 1:
        raise ValueError("unsupported captured provider adapter")
    if provider["adapter"]=="gliformer":
        return GLiFormerFields(url=provider["url"],model=provider["model"],timeout=provider["timeout"],
                              pinned_info=provider["nativeInfo"])
    if provider["adapter"] == "codex-cli":
        from kei_exp.kie.extract.codex import CodexChat
        return CodexChat(model=provider["model"], url=provider["url"], timeout=provider["timeout"],
                         max_tokens=provider["maxTokens"])
    if provider["adapter"] == "claude-code":
        from kei_exp.kie.extract.claude_code import ClaudeCodeChat
        return ClaudeCodeChat(model=provider["model"], url=provider["url"], timeout=provider["timeout"],
                              max_tokens=provider["maxTokens"])
    if provider["adapter"] == "openai-compatible":
        return CompatibleChat(url=provider["url"], model=provider["model"], timeout=provider["timeout"],
                              max_tokens=provider["maxTokens"], context_tokens=provider["contextTokens"])
    kind = {"instruct": OpenAIChat, "nuextract": NuExtractChat}.get(provider["adapter"])
    if kind is None:
        raise ValueError("unsupported durable fields adapter")
    return kind(url=provider["url"], model=provider["model"], timeout=provider["timeout"],
                max_tokens=provider["maxTokens"])


def effective(lease):
    selected = lease.state["selection"]
    existing = lease.call("resolve_selection", None)
    if existing is not None:
        pinned = existing["configuration"]
        lease.state["effective"] = pinned
        # The pinned routes/defaults are authoritative on recovery. Pydantic's
        # deployment model availability validator is relevant only at admission.
        from kei_exp.kie.extract.schema import Schema
        if pinned["options"].get("reader") not in (None, PDF_READER) or pinned["options"].get("vision"):
            raise ValueError("unsupported pinned reader version")
        options = Options.model_construct(**pinned["options"])
        for name, kind in (("article", ArticleOptions), ("unified", UnifiedOptions)):
            if getattr(options,name) is not None:
                setattr(options,name,kind.model_validate(getattr(options,name)))
        request = ExtractRequest.model_construct(schema_=Schema.model_validate(selected["schemaTree"]),options=options)
        return request, Router(**{role: chat_for(provider) for role,provider in pinned["models"].items()})
    options = selected["resolved"]["options"]
    if "reader" not in options and not {"article", "unified"}.intersection(options):
        # Only unresolved selections from before the cutover can omit the method entirely.
        if options.get("strategy") == "article":
            options = {**options, "article": {"grounding_overflow": "windows"}}
        else:
            from kei_exp.kie.extract.run import historical_options
            options = {**historical_options("catalog"), **options}
    request = ExtractRequest.model_validate({"schema": selected["schemaTree"], "options": options})
    models = {}
    for role, model in admitted_routes(request.options).items():
        key = model.key
        client = model.chat()
        if not request.options.reader:
            request.options.article = admitted_article(request.options.article, request.schema_.record_nodes, client)
        # Deployment endpoints only; no researcher keys/headers reach storage.
        from urllib.parse import urlsplit
        url = urlsplit(model.url)
        if url.username or url.password or url.query:
            raise ValueError("model endpoint credentials cannot enter capture history")
        models[role] = {"key": key, "model": model.repo, "adapter": model.adapter, "adapterVersion": 1,
                        "url": model.url, "timeout": client.timeout, "maxTokens": getattr(client,"max_tokens",0)}
        if model.adapter == "openai-compatible":
            models[role]["contextTokens"] = client.context_tokens
        if model.adapter=="gliformer":
            info=client.info()
            models[role]["nativeInfo"]={name:info[name] for name in ("protocol","model","identity","max_input_tokens")}
    # Nested method serializers own optional fields; exclude_none would remove
    # their keys before Article's serializer can apply its canonical contract.
    frozen_options = {
        name: value
        for name, value in request.options.model_dump().items()
        if value is not None
    }
    from kei_exp.kie.extract.token_lineage import capability
    protocols = {"calls": 1, "source": request.record_scope}
    token = None if request.options.reader else capability(models["fields"])
    if token:
        protocols["reviewToken"] = token
    pinned = lease.call("resolve_selection", {"models": models, "options": frozen_options, "planner": 1,
                                             "protocols": protocols})
    lease.state["effective"] = pinned["configuration"]
    return request, Router(**{role: chat_for(provider) for role, provider in pinned["configuration"]["models"].items()})


class PinnedCounter:
    def __init__(self, budget, *, upper_bound=False):
        self.context_tokens = budget["context"]
        self.counted = budget["counted"]
        self.upper_bound = upper_bound

    def request_tokens(self, *_):
        return self.counted


def drop_stale_counts(extraction: str, attempt: str, attempts: list[calls.Call], *, upper_bound: bool = False) -> bool:
    """A call the server counted otherwise than its planning did: the attempt's kept /tokenize counts may be stale (a
    redeploy or another replica the probe did not show), so later planning rounds count again. True when dropped.
    A computed upper bound cannot be stale and differs from usage by design."""
    if not upper_bound and any(call.counted_input_tokens is not None and call.input_tokens is not None
           and call.input_tokens != call.counted_input_tokens for call in attempts):
        tokens.forget(f"{extraction}/{attempt}")
        return True
    return False


@DBOS.step(name="invokeExtractionCaptureV1")
def invoke_capture(extraction: str, attempt: str, capture: str, priority: int = 0) -> dict:
    with Lease(coordinator(), extraction, attempt) as lease:
        saved = lease.call("read_call", capture)
        if saved["checkpoint"] is not None:
            checkpoint = saved["checkpoint"]
            return {"ok": not failed_output(checkpoint["output"]) or checkpoint.get("recoverable", False), "capture": capture}
        if saved["intent"] != "RUN":
            return {"ok": True, "boundary": True}
        finalized = saved["input"]
        if finalized is None:
            raise ValueError("capture input was not finalized")
        request = finalized["request"]
        composer = request["composer"]
        if composer not in (1, 2):
            raise ValueError("unsupported captured composer")
        client = chat_for(request["provider"])
        body = composed_order(request["body"])
        native = body.pop("kind", None) == "native"
        http_request = body.pop("httpRequest", None)
        image_refs = body.pop("imageRefs", None)
        # Priority belongs only on the wire, for configured vLLM chat endpoints.
        # Apply it before hydrating PDF images. Never change the captured template.
        if (not native and http_request is not None
                and request["provider"].get("adapter") not in ("openai-compatible", "codex-cli", "claude-code")
                and request["provider"].get("url") in config.PRIORITY_URLS):
            http_request = {**http_request, "priority": priority}
        if composer == 2:
            if http_request is None:
                raise ValueError("vision capture lacks the text-only HTTP template")
            source_dir = runs.directory_of(lease.state["source"]["runId"])
            if source_dir is None:
                raise ValueError("pinned source is unavailable for vision hydration")
            http_request = hydrate_vision_http_request(
                {"httpRequest": http_request, "imageRefs": image_refs or ()},
                source_dir / "input.pdf", adapter=request["provider"]["adapter"],
            )
            shown = None
            client = CapturedChat(request["provider"], http_request, stage=body["stage"])
        elif not native:
            body.pop("max_whitespace",None)
            if http_request is None:
                raise ValueError("capture lacks the exact HTTP request")
            # Discovery streams progress. NuExtract entries stream for the transport guard.
            shown=Shown() if body["stage"]=="discovery" else None
            if body["stage"] in ("record", "document", "entry") and lease.state["selection"]["resolved"].get("fieldPreviewVersion") == 1:
                selected = lease.state["selection"]
                catalog = selected["resolved"]["options"].get("strategy") != "article"
                project = None
                if body["stage"] == "record" and (reading := selected["resolved"]["options"].get("article", {}).get("reading")) in ("source_batch", "source_spans"):
                    from kei_exp.kie.extract.schema import Schema
                    from kei_exp.kie.extract.source_batch import BODY_PROMPT, BODY_PROMPT_V2, archive_fields, source_preview
                    nodes = Schema.model_validate(selected["schemaTree"]).record_nodes
                    archive = archive_fields(nodes) if reading == "source_spans" else {}
                    if body["system"].startswith((BODY_PROMPT + "\n", BODY_PROMPT_V2 + "\n")):
                        v2_batch = body["system"].startswith(BODY_PROMPT_V2 + "\n")
                        project = source_preview(nodes, lambda: planned_source(lease, CapturePlanner(lease))[1],
                                                 archive=archive, allow_long_literal=v2_batch)
                    else:
                        from kei_exp.kie.extract.derived import derived_fields, without_derived
                        if generated := derived_fields(nodes) | archive:
                            project = lambda preview: {**preview, "values": without_derived(preview["values"], generated, keep_positions=True)}
                shown = FieldPreview(body.get("record"), selected["schemaTree"]["schemaNodes"] if catalog else None, project)
            client=CapturedChat(request["provider"],http_request,on_text=shown.feed if shown else None,
                                stage=body["stage"])
        if not lease.call("begin_call", capture):
            return {"ok": True, "boundary": True}
        started = monotonic()
        endpoint_url = request["provider"].get("url") or ""
        endpoint_cap = (
            0
            if not endpoint_url
            else (config.MAX_ENDPOINT_INFLIGHT or max(1, config.CATALOG_CHUNKS))
        )
        est_tokens = estimate_inflight_tokens(
            request["budget"].get("counted"),
            body.get("max_tokens"),
            system=body.get("system", ""),
            user=body.get("user", ""),
        )
        try:
            with SHARED_BACKPRESSURE.slot(
                endpoint_url,
                est_tokens,
                max_inflight=endpoint_cap,
                max_tokens=config.MAX_INFLIGHT_TOKENS,
            ):
                if native:
                    parsed,call=calls.structure(client,**body)
                    attempts=[call]
                elif composer == 2:
                    budget = request["budget"]
                    text, call, _ = calls.execute_pdf(
                        client, stage=body["stage"], page_count=len(image_refs), schema=body["schema"],
                        policy=body.get("replyPolicy"), counted=budget["counted"], context=budget["context"],
                        reserve=body["max_tokens"], request={"user": body["user"]},
                        images=http_request.get("images", ()),
                        parts=http_request["messages"][-1]["content"] if "images" not in http_request else (),
                    )
                    output = {"rawText": text, "parsed": None, "calls": [asdict(call)]}
                    attempts = [call]
                else:
                    counter = PinnedCounter(request["budget"],
                        upper_bound=request.get("tokenizer", {}).get("input_counting") == "upper_bound")
                    require_object = (body["stage"] in ("document", "record")
                                      and lease.state["selection"]["resolved"]["options"].get("strategy") == "article")
                    parsed, attempts = calls.complete(client, **body, counter=counter, require_object=require_object)
                    drop_stale_counts(extraction, attempt, attempts, upper_bound=counter.upper_bound)
                    if shown:
                        shown.done()
            if composer != 2:
                output = {"parsed": parsed, "calls": [asdict(call) for call in attempts]}
                if not native and attempts[-1].ok and client.token_scores is not None:
                    output["tokenLogprobs"] = client.token_scores
        except FormatRefused:
            output={"formatRefused":True,"parsed":None,"calls":[asdict(calls.Call(body["stage"],body.get("record"),None,None,
              0.0,None,False,"structured output format refused",recovered=True))]}
        except Exception as error:
            if composer == 2 and isinstance(error, RateLimitError):
                budget = request["budget"]
                output = {
                    "rawText": "",
                    "httpStatus": 429,
                    "parsed": None,
                    "calls": [asdict(calls.Call(body["stage"], None, None, None, monotonic() - started, None, False,
                                                "HTTP 429", budget["counted"], budget["context"], body["max_tokens"]))],
                }
            elif (not native and body.get("stage") == "arbitration"
                    and lease.state["selection"]["resolved"]["options"].get("strategy") == "article"):
                # Optional resolution keeps assembly after transport failures too. Commit only the
                # exception type; the fenced routine owns recovery and persistence failures still halt.
                budget = request["budget"]
                output = {"parsed": None, "calls": [asdict(calls.Call(body["stage"], body["record"], None, None,
                    monotonic() - started, None, False, f"provider call raised {type(error).__name__}",
                    budget["counted"], budget["context"], body["max_tokens"]))]}
            else:
                lease.call("fail_call", capture)
                return {"ok": False, "reason": type(error).__name__}
        # A transient commit failure retains the returned output in this native
        # step and retries persistence. It must never present it as already saved.
        from time import sleep
        for retry in range(3):
            try:
                committed = lease.call("commit_output", capture, finalized["digest"], output)
                break
            except Exception:
                if retry == 2:
                    lease.call("fail_call", capture)
                    raise RuntimeError("returned output could not be saved") from None
                sleep(0.1 * (retry + 1))
        # The fenced commit owns failure policy. Recoverable replies let the
        # existing bounded planner split its window on the next replay.
        return {"ok": not failed_output(output) or bool(committed and committed.get("recoverable")), "capture": capture}


@DBOS.workflow(name="extractionCallV1", max_recovery_attempts=config.MAX_RECOVERY_ATTEMPTS,
               serialization_type=WorkflowSerializationFormat.PORTABLE)
def call_workflow(extraction: str, attempt: str, capture: str, priority: int) -> dict:
    # `priority` is its place in the model server's queue, never its identity: a recovered workflow's recorded child
    # start is matched by name alone.
    return invoke_capture(extraction, attempt, capture, priority)


def planned_source(lease, planner):
    source = lease.state["source"]
    directory = runs.directory_of(source["runId"])
    if directory is None:
        raise ValueError("pinned source is unavailable")
    options = lease.state.get("effective", {}).get("options", {})
    if options.get("reader") == PDF_READER:
        return directory, pinned_pdf(directory, source["generation"], source.get("sourceSha256"))
    evidence = load(directory)
    if evidence.generation != source["generation"]:
        raise ValueError("pinned source generation is unavailable")
    return directory, planner.filter_evidence(evidence)


@DBOS.step(name="planExtractionCallsV1")
def plan_next(extraction: str, attempt: str) -> dict:
    with Lease(coordinator(), extraction, attempt) as lease:
        if lease.state["intent"] != "RUN" and lease.call("resolve_selection",None) is None:
            return {"boundary": True}
        request, router = effective(lease)
        planner = CapturePlanner(lease)
        router = Router(router.fields, router.reasoning, planner)
        if isinstance(router.fields,GLiFormerFields):
            router.fields.runtime=planner
        directory, evidence = planned_source(lease, planner)
        if not evidence.passages and not request.options.reader:
            from kei_exp.kie.extract.retained import document_inputs, has_outstanding_filename_nodes
            outstanding_doc, _ = document_inputs(router, request.schema_)
            if not outstanding_doc.document_nodes and not has_outstanding_filename_nodes(router, request.schema_, evidence.source_name):
                return {"historicalOnly": True}
        try:
            with tokens.counting(f"{extraction}/{attempt}"):  # each round replays the earlier rounds' counts
                result = dispatch(directory, evidence, request, router, chunks=config.CATALOG_CHUNKS)
        except NeedsCall:
            if planner.discovery is not None:
                show("discovery", discovery_event(planner.discovery))
            # Planning visits work in source priority; preserve it when admitting calls.
            return {"pending": list(planner.pending), "roles": planner.roles, "priorities": planner.priorities}
        except Boundary:
            return {"boundary": True}
        return {"result": result, "scopes": result.get("record_scopes") or planner.scopes}


@DBOS.step(name="acknowledgeExtractionV1")
def acknowledge(extraction: str, attempt: str, complete: bool, failure: dict | None):
    tokens.forget(f"{extraction}/{attempt}")
    saved = coordinator().call("read_attempt_outcome", extraction, attempt)
    if saved is not None:
        return saved
    with Lease(coordinator(), extraction, attempt) as lease:
        return lease.call("acknowledge", complete, failure)


@DBOS.step(name="settledExtractionCallsV1")
def settled(workflow_ids: list[str]) -> dict:
    """The listed call workflows that have ended, each with whether planning may go on after it: not after a call that
    failed (it paused the attempt) or a call workflow that did not return."""
    return {status.workflow_id: status.status == "SUCCESS" and bool((status.output or {}).get("ok"))
            for status in DBOS.list_workflows(workflow_ids=workflow_ids, load_input=False)
            if status.status not in ("PENDING", "ENQUEUED", "DELAYED")}


@DBOS.workflow(name="extractDurableV1", max_recovery_attempts=config.MAX_RECOVERY_ATTEMPTS,
               serialization_type=WorkflowSerializationFormat.PORTABLE)
def extract_workflow(request: dict) -> dict:
    if set(request) != {"protocol", "extraction_id", "attempt_id"} or request["protocol"] != 1:
        return {"ok": False, "reason": "invalid durable attempt"}
    extraction, attempt = request["extraction_id"], request["attempt_id"]
    # Each call runs as soon as it is planned, up to CATALOG_CHUNKS per role at once, and the attempt is planned again
    # as soon as one ends: a slow call holds up no other. Nothing is acknowledged while a call it started still runs,
    # so a Pause or a failure keeps every output already admitted.
    running: dict = {}  # capture -> (role, handle), in start order
    ended: set[str] = set()

    def wait() -> bool:
        """Until a running call ends; whether every call that ended meanwhile lets planning go on."""
        DBOS.wait_first([handle for _, handle in running.values()], polling_interval_sec=0.2)
        outcomes = settled([handle.workflow_id for _, handle in running.values()])
        ok = True
        for capture, (_, handle) in list(running.items()):
            if handle.workflow_id in outcomes:
                ok = ok and outcomes[handle.workflow_id]
                ended.add(capture)
                del running[capture]
        return ok

    def stop(complete: bool, failure: dict | None, compile_saved: bool = True) -> dict:
        while running:
            wait()
        if compile_saved:  # the drained calls' outputs, compiled while admission is halted
            try:
                plan_next(extraction, attempt)
            except Exception:
                pass
        return {"status": acknowledge(extraction, attempt, complete, failure)}
    while True:
        try:
            work = plan_next(extraction, attempt)
        except Exception as error:
            return stop(False, {"code": type(error).__name__}, compile_saved=False)
        if work.get("boundary"):
            return stop(False, None, compile_saved=bool(running))
        if work.get("historicalOnly"):
            publish_result(extraction, attempt, {"records": [], "completeness": {"processing": True}}, {})
            return {"status": acknowledge(extraction,attempt,True,None)}
        if "result" in work:
            while running:
                wait()
            publish_result(extraction, attempt, work["result"], work["scopes"])
            from kei_exp.kie.extract.retained import processing_complete
            processing = processing_complete(work["result"])
            return {"status": acknowledge(extraction, attempt,processing,None if processing else {"code":"incomplete_processing"})}
        for capture in work["pending"]:
            role = work["roles"][capture]
            if capture in running:
                continue
            if capture in ended:  # its call ended without saving an output: planning it again would never end
                return stop(False, {"code": "capture_replanned"})
            if sum(each == role for each, _ in running.values()) < max(1, config.CATALOG_CHUNKS):
                # Previously saved plans omitted the priority for native fields calls.
                priority = work["priorities"].get(capture, 0)
                with SetWorkflowID(f"kei-call:{attempt}:{capture}"):
                    running[capture] = (role, DBOS.start_workflow(call_workflow, extraction, attempt, capture,
                                                                  priority))
        if not running:  # a method that yields must have planned a call
            return stop(False, {"code": "nothing_planned"}, compile_saved=False)
        if not wait():
            return stop(False, {"code": "capture_failed"})


@DBOS.step(name="publishExtractionResultV1")
def publish_result(extraction: str, attempt: str, result: dict, scopes: dict):
    # Filled by the retained-result compiler, never by the best-effort progress reader.
    from kei_exp.kie.extract.retained import publish_final
    with Lease(coordinator(), extraction, attempt) as lease:
        lease.state["recordScopes"] = scopes
        publish_final(lease, result)


def delete_quiescent_history(graph, boundary, list_statuses, delete_history):
    from kei_exp.workflows.gc import eligible
    identities = [attempt["workflowId"] for attempt in graph["attempts"]]
    identities += [f"kei-call:{attempt['id']}:{capture['id']}" for attempt in graph["attempts"] for capture in graph["captures"]]
    identities += graph.get("reviewWorkflows", [])
    statuses = {}
    for index in range(0, len(identities), 100):
        statuses.update({status.workflow_id: status for status in list_statuses(identities[index:index + 100])})
    # Cancellation alone cannot rule out a native writer. Check each stop against the pre-launch snapshot.
    if not all(eligible(statuses.get(identity), boundary) for identity in identities):
        return False
    for index in range(0, len(identities), 100):
        delete_history(identities[index:index + 100])
    return True


@DBOS.step(name="collectDeletedDurableHistoryV1")
def collect_deleted_history(extraction: str, fence: int) -> dict:
    from kei_exp.workflows import boot
    graph = coordinator().call("read_deleted_graph", extraction, fence)
    if graph is None:
        return {"removed": False}
    return {"removed": delete_quiescent_history(graph, boot.boundary(),
        lambda ids: DBOS.list_workflows(workflow_ids=ids, load_input=False, load_output=False), DBOS.delete_workflows)}


@DBOS.workflow(name="deleteDurableHistoryV1", max_recovery_attempts=config.MAX_RECOVERY_ATTEMPTS,
               serialization_type=WorkflowSerializationFormat.PORTABLE)
def delete_history_workflow(request: dict) -> dict:
    from uuid import UUID
    if set(request) != {"protocol", "extraction_id", "fence"} or request["protocol"] != 1:
        return {"removed": False}
    try:
        UUID(request["extraction_id"])
        if type(request["fence"]) is not int or request["fence"] < 1:
            return {"removed": False}
    except (ValueError, TypeError):
        return {"removed": False}
    return collect_deleted_history(request["extraction_id"],request["fence"])
