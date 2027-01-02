"""Read an Article or Catalog from its PDF. Legacy method pins retain their original execution path.

New requests select the same versioned reader, regardless of record scope. Old stored Article and
Unified settings remain replayable without rewriting a capture, its evidence or its fingerprint.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kei_exp.kie.extract import models as extraction_models
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.method import (
    DEFAULT_ENTRY_VERSION, DEFAULTS_VERSION, ITEM, REFERENCE, ArticleOptions, UnifiedOptions, cooperative_stop, stop_requested,
)
from kei_exp.kie.extract.models import Router, as_router, chats_for
from kei_exp.kie.extract.schema import RecordScope, Schema
from kei_exp.kie.passages import Evidence, load

logger = logging.getLogger(__name__)

# The task scope each service strategy serves (`tests/fixtures/contracts/record-scope.json`, `service_strategies`):
# Article is one document-level object, Catalog a collection of records.
PDF_READER = "vision-v1"
SERVICE_STRATEGIES: dict[str, RecordScope] = {"article": "document", "catalog": "records"}


def historical_options(strategy: str) -> dict:
    """Explicit, pre-cutover reference pins for the text-reader regression and research suites."""
    if strategy == "article":
        return {"strategy": strategy, "article": REFERENCE.model_dump()}
    if strategy == "catalog":
        return {"strategy": strategy, "unified": UnifiedOptions(
            defaults=DEFAULTS_VERSION, entry_version=DEFAULT_ENTRY_VERSION, document_links="lexical").dumped()}
    raise ValueError("unknown historical strategy")


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid")
    strategy: Literal["catalog", "article"] = "catalog"
    models: dict[str, str] | None = None  # role (fields, reasoning) -> extraction model key; deployment defaults
    article: ArticleOptions | None = None
    unified: UnifiedOptions | None = None  # the unified Catalog method: result version 3
    # Prioritize the nearest window without changing coverage, merge order or the artifact fingerprint.
    start_page: int | None = Field(default=None, ge=1, strict=True)
    reader: Literal["vision-v1"] | None = None

    @model_validator(mode="before")
    @classmethod
    def _reader_pin(cls, raw):
        if isinstance(raw, dict) and not {"reader", "article", "unified"}.intersection(raw):
            return {**raw, "reader": PDF_READER}
        return raw

    @model_validator(mode="after")
    def _models_are_served(self) -> Options:
        extraction_models.check(self.models or {})  # an unservable route is refused before any model call
        return self

    @model_validator(mode="after")
    def _strategy_settings(self) -> Options:
        if self.reader is not None:
            if "article" in self.model_fields_set or "unified" in self.model_fields_set:
                raise ValueError("the PDF reader does not take text-reader settings")
            if any(key in {"nuextract", "gliformer"} for key in (self.models or {}).values()):
                raise ValueError("the PDF reader requires an image-capable model")
            return self
        if self.unified is not None and self.strategy != "catalog":
            raise ValueError("options.unified applies to the catalog strategy only")
        if self.article is not None and self.strategy != "article":
            raise ValueError("options.article applies to the article strategy only")
        if self.article is None and self.unified is None:
            raise ValueError("a historical reader requires explicit settings")
        return self

    def dumped(self) -> dict:
        """Pinned settings, without unset strategy members or the display-only start page."""
        excluded = {name for name in ("article", "unified") if getattr(self, name) is None} | {"start_page"}
        if self.reader is None:
            excluded.add("reader")
        result = self.model_dump(exclude=excluded)
        if self.unified is not None:
            result["unified"] = self.unified.dumped()
        return result


class ExtractRequest(BaseModel):
    """The validated schema and options of a durable attempt's pinned selection, and the CLI's.

    A schema that declares `recordScope` fixes the strategy: "document" is Article's, "records" a Catalog's, and any
    other pairing is refused before a model call. One that declares none (the CLI, the research harness) takes its
    scope from the task selection, `options.strategy`: never from its fields or a model's output."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    schema_: Schema = Field(alias="schema")
    options: Options = Field(default_factory=Options)

    @property
    def record_scope(self) -> RecordScope:
        """The effective task scope: the schema's declaration, or the one its strategy serves."""
        return self.schema_.record_scope or SERVICE_STRATEGIES[self.options.strategy]

    @model_validator(mode="after")
    def _strategy_serves_the_scope(self):
        if any(n.calculation for top in self.schema_.nodes for n in _nodes(top)) and (
                self.options.strategy != "article"
                or (not self.options.reader and not extraction_models.supports_source_batch(self.options.article))
                or (self.options.article is not None and self.options.article.form_layout is not None)):
            raise ValueError("declared calculations require full-source Article with plain rendering and semantic verification")
        declared = self.schema_.record_scope
        if declared is not None and SERVICE_STRATEGIES[self.options.strategy] != declared:
            raise ValueError(f"record_scope_mismatch: the schema's recordScope is {declared!r}, which the "
                             f"{self.options.strategy!r} strategy does not serve (it serves "
                             f"{SERVICE_STRATEGIES[self.options.strategy]!r})")
        return self

    @model_validator(mode="after")
    def _item_name_is_free(self):
        if self.options.unified is not None:
            lists = [node for top in self.schema_.nodes for node in _nodes(top) if node.type == "array"]
            if any(child.name == ITEM for node in lists for child in node.children or []):
                raise ValueError(f"the unified Catalog reserves the list field name {ITEM!r}")
        return self


    @model_validator(mode="after")
    def _native_fields_are_supported(self):
        if extraction_models.routes(self.options)["fields"] == "gliformer":
            from kei_exp.kie.extract.gliformer import native_schema
            settings = self.options.unified
            if settings is None:
                raise ValueError("GLiFormer fields require unified Catalog extraction")
            if settings.headings is True:
                raise ValueError("GLiFormer pure extraction does not use heading context; leave it Auto or off")
            native_schema(self.schema_)
        return self


def _nodes(node):
    yield node
    for child in node.children or []:
        yield from _nodes(child)


class RecordScopeViolation(ValueError):
    """An implementation returned a record count its task scope forbids: a document-scope (Article) result is
    exactly one record. Never retained; its message starts `record_scope_violation:`."""



def extract(run_dir: Path, request: ExtractRequest, chat: Chat | Router, *, generation: str | None = None,
            counter=None, chunks: int = 1) -> dict:
    """Read a PDF directly, or replay a historical extraction on its exact canonical generation."""
    if request.options.reader:
        path = run_dir if run_dir.is_file() else run_dir / "input.pdf"
        if generation is not None:
            evidence = pinned_pdf(run_dir, generation)
        else:
            evidence = Evidence(run_dir.name, "", "", path.name, 0, ())
        return dispatch(run_dir, evidence, request, chat, pdf_path=path, counter=counter, chunks=chunks)
    evidence = load(run_dir)
    if generation is not None and evidence.generation != generation:
        raise ValueError(f"the run's result is generation {evidence.generation!r}, not {generation!r}")
    return dispatch(run_dir, evidence, request, chat, counter=counter, chunks=chunks)


def pinned_pdf(directory: Path, generation: str, expected_digest: str | None = None) -> Evidence:
    """Load just the immutable source metadata. No layout or passage text enters the PDF reader."""
    from kei_exp.pagefile import read_manifest

    manifest = read_manifest(directory / "result")
    digest = manifest.recipe.get("source_sha256")
    if manifest.generation != generation or not digest or (expected_digest and digest != expected_digest):
        raise ValueError("pinned PDF generation or digest is unavailable")
    return Evidence(directory.name, generation, manifest.digest, manifest.source_name, manifest.page_count, (),
                    pdf_sha256=digest)


def dispatch(run_dir: Path | None, evidence: Evidence, request: ExtractRequest, chat: Chat | Router, *, counter=None,
             chunks: int = 1, should_stop: Callable[[], bool] | None = None, pdf_path: Path | None = None) -> dict:
    """Dispatch an immutable method pin. Only stored text methods use canonical passages."""
    chat = as_router(chat)
    scope = request.record_scope
    if request.options.reader == PDF_READER:
        return _dispatch_vision(run_dir, evidence, request, chat, chunks=chunks, counter=counter,
                                should_stop=should_stop, pdf_path=pdf_path)
    if request.options.reader is not None:
        raise ValueError("unsupported PDF reader version")
    from kei_exp.kie.extract import article, unified
    scheduler = None
    if scope == "document" and chat.runtime is None and (chunks > 1 or chat.scheduler is not None):
        if chat.scheduler is not None:
            scheduler = chat.scheduler
        else:
            from kei_exp.kie.extract.scheduler import LocalCallScheduler
            scheduler = LocalCallScheduler(
                chunks=chunks,
                start_page=request.options.start_page,
                counters=counter if isinstance(counter, dict) else None,
                should_stop=should_stop,
            )
    effective_stop = scheduler.wrap_should_stop(should_stop) if scheduler is not None else should_stop
    kwargs = {"should_stop": effective_stop} if effective_stop is not None else {}
    with cooperative_stop(effective_stop):
        if scope == "document":
            if scheduler is not None:
                result = scheduler.run(
                    lambda: article.extract(run_dir, evidence, request, chat, counter=counter, chunks=chunks, **kwargs)
                )
            else:
                result = article.extract(run_dir, evidence, request, chat, counter=counter, chunks=chunks, **kwargs)
        else:
            result = unified.extract(run_dir, evidence, request, chat, counter=counter, chunks=chunks, **kwargs)
    if scope == "document" and len(result["records"]) != 1:
        raise RecordScopeViolation(f"record_scope_violation: a document-scope extraction is exactly one record, "
                                   f"and the {request.options.strategy!r} strategy returned {len(result['records'])}")
    deadline_hit = stop_requested(should_stop) or any(
        isinstance(i, dict) and i.get("code") == "deadline_partial" for i in result.get("issues", [])
    )
    if deadline_hit:
        if not any(isinstance(i, dict) and i.get("code") == "deadline_partial" for i in result.get("issues", [])):
            result.setdefault("issues", []).append(
                {"code": "deadline_partial", "detail": "Stopped before value mark placement due to cooperative deadline."}
            )
        if isinstance(result.get("completion"), dict):
            result["completion"]["processing"] = False
        if isinstance(result.get("completeness"), dict):
            result["completeness"]["processing"] = False
            result["completeness"]["complete"] = False
        if scope != "document":
            result["complete"] = False
        logger.info("value marks: skipped due to cooperative stop")
        return result
    # pdfium's lock is Docling's: imported when linking, never by a module the worker loads before its slot
    from kei_exp.kie.extract.value_mark import place_links
    links = result.get("evidence", [])
    canonical = evidence.canonical_passages if any(link.get("path", [])[:1] == ["document_values"] for link in links) else ()
    placement = canonical or evidence.passages
    if request.options.unified is not None:
        placement = unified.mark_passages(placement, request.options.unified)
    counts = place_links(links, placement, None if run_dir is None else run_dir / "input.pdf")
    refused = {reason: count for reason, count in sorted(counts.items()) if reason not in ("spans", "placed", "scan")}
    logger.info("value marks: %d links with spans, %d placed (%d from the page image), refused %s", counts["spans"],
                counts["placed"], counts["scan"], refused)
    return result



def _dispatch_vision(
    run_dir: Path | None,
    evidence: Evidence,
    request: ExtractRequest,
    chat: Router,
    *,
    should_stop: Callable[[], bool] | None = None,
    pdf_path: Path | None = None,
    chunks: int = 1,
    counter=None,
) -> dict:
    """Run the vision-first engine (direct chat or durable `composer=2` planner)."""
    from dataclasses import asdict
    from functools import partial

    from kei_exp.kie.extract.durable import Boundary, CapturePlanner, counter_for, digest, validate_call_budget, vision_image_reserve
    from kei_exp.kie.extract.calls import TRUNCATED_REPLY, execute_pdf
    from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat, RateLimitError
    from kei_exp.kie.vision import ModelReply, VisionOptions, index_pdf, run_vision, verify
    from kei_exp.kie.vision.page_index import durable_index

    if pdf_path is None and run_dir is not None:
        pdf_path = run_dir / "input.pdf"
    if pdf_path is None or not pdf_path.is_file():
        raise ValueError("vision extraction requires run_dir/input.pdf")
    if evidence.masked_ranges:
        raise ValueError("masked text coverage cannot be adopted by a PDF reader")
    runtime = chat.runtime
    schema = request.schema_.model_copy(update={"record_scope": request.record_scope})
    fields = chat.for_stage("document" if request.record_scope == "document" else "entry")
    checks = verify.fields(schema, request.record_scope == "records")
    verifier = chat.for_stage("verification") if checks else fields
    if isinstance(fields, NuExtractChat) or isinstance(verifier, NuExtractChat):
        raise ValueError("the PDF reader cannot use NuExtractChat")
    doc = index_pdf(pdf_path) if runtime is None else durable_index(
        pdf_path, ocr_words=True, check=getattr(runtime, "check_index", None),
    )
    if doc.error is not None:
        raise ValueError(f"vision PDF indexing failed: {doc.error}")
    if evidence.pdf_sha256 and (doc.source_sha256 != evidence.pdf_sha256 or doc.num_pages != evidence.page_count):
        raise ValueError("pinned PDF does not match the admitted source")
    served = [getattr(client, "context_tokens", None) for client in (fields, verifier)]
    context = min((n for n in served if type(n) is int and n > 0), default=VisionOptions.context_tokens)
    # Durable partitions are replayed from immutable plans. Only the actual preflight may split them.
    opts = VisionOptions() if isinstance(runtime, CapturePlanner) else VisionOptions(context_tokens=context)
    counters = dict(counter) if isinstance(counter, dict) else {"fields": counter, "reasoning": counter}
    reservations = {}

    def route(spec):
        return verifier if spec.stage == "verification" else fields

    def params(spec):
        return dict(system=spec.system, user=spec.user, schema=spec.response_schema, max_tokens=spec.max_tokens)

    def fits(spec):
        client = route(spec)
        if hasattr(runtime, "vision_fits_budget"):
            return runtime.vision_fits_budget(client, stage=spec.stage, window_id=spec.window_id,
                                              image_refs=spec.image_refs, reply_policy=spec.reply_policy, **params(spec))
        role = "reasoning" if spec.stage == "verification" else "fields"
        if counters.get(role) is None:
            if not isinstance(client, OpenAIChat) and not hasattr(client, "counter"):
                return True  # Offline fixture with no provider endpoint.
            try:
                counters[role] = counter_for(client)
            except Exception:
                raise ValueError("PDF provider token counter unavailable") from None
        try:
            count, limit, reserve = validate_call_budget(
                counters[role], spec.system, spec.user, spec.response_schema, spec.max_tokens, None, client,
            )
        except ValueError:
            return False
        except Exception:
            raise ValueError("PDF provider token count failed") from None
        reservations[role] = count + vision_image_reserve(spec.image_refs)
        return reservations[role] + reserve <= limit

    def refusal_history(attempts):
        # Keep the diagnostic category and call count, never provider-supplied prose.
        return tuple("json_schema unsupported" if "unsupported" in str(message).lower()
                     else "structured output not supported" for message in attempts)

    def complete(spec):
        if stop_requested(should_stop):
            return ModelReply("", stopped=True)
        client = route(spec)
        if hasattr(runtime, "complete_vision"):
            output = runtime.complete_vision(
                client, stage=spec.stage, window_id=spec.window_id, pages=spec.pages,
                image_refs=spec.image_refs, reply_policy=spec.reply_policy, **params(spec),
            )
            calls = output.get("calls") or [{}]
            last = calls[-1]
            error = last.get("error")
            # Early composer=2 checkpoints recorded a diagnostic for recoverable length cuts.
            if last.get("ok") is True and last.get("finish") == "length" and error == TRUNCATED_REPLY:
                error = None
            return ModelReply(
                str(output.get("rawText") or ""), finish=last.get("finish"), input_tokens=last.get("input_tokens"),
                output_tokens=last.get("output_tokens"), seconds=float(last.get("seconds") or 0.0),
                http_status=output.get("httpStatus"), error=error,
                attempts=tuple("structured output refused" for _ in calls[:-1]),
            )

        images = doc.verified_images(spec.image_refs)
        try:
            text, call, attempts = execute_pdf(
                client, stage=spec.stage, page_count=len(images), schema=spec.response_schema, policy=spec.reply_policy,
                counted=reservations.get("reasoning" if spec.stage == "verification" else "fields"),
                context=opts.context_tokens, reserve=spec.max_tokens, request={**params(spec), "images": images},
                images=images,
            )
        except Exception as exc:
            # Refusals and transport diagnostics can quote the document.
            limited = isinstance(exc, RateLimitError)
            return ModelReply("", http_status=429 if limited else None,
                              error="HTTP 429" if limited else type(exc).__name__,
                              attempts=refusal_history(getattr(exc, "attempts", ())))
        return ModelReply(text, call.finish, call.input_tokens, call.output_tokens,
                          call.seconds, error=call.error, attempts=refusal_history(attempts))

    provenance = {
        "reader": PDF_READER,
        "pdf": doc.source_sha256,
        "generation": evidence.generation,
        "schema": digest(schema.model_dump(by_alias=True, exclude_none=True)),
        "model": getattr(fields, "model", None),
        "verificationModel": getattr(verifier, "model", None) if checks else None,
        "rendering": asdict(opts),
        "pageIndex": doc.index_digest,
        "options": request.options.dumped(),
    }
    if schema.filename_nodes:
        provenance["filenameDigest"] = digest(evidence.source_name)

    def result(step):
        return {
            "method": provenance, "fingerprint": digest(provenance),
            "strategy": "article" if request.record_scope == "document" else "catalog",
            "records": step.records, "record_scopes": step.record_scopes,
            "document_values": step.document_values, "evidence": step.links,
            "disagreements": step.disagreements, "document_disagreements": step.document_disagreements,
            "incomplete_pages": step.incomplete_pages, "completeness": step.completeness,
            "calls": step.calls, "issues": step.issues,
        }

    durable = isinstance(runtime, CapturePlanner)
    if durable:
        # A different default partition could otherwise bypass every paid window key.
        runtime.pin_vision_index(digest([doc.index_digest, provenance["rendering"]]))

    def plan(step, interim):
        if request.record_scope == "records" and hasattr(runtime, "plan_records"):
            from kei_exp.kie.extract.retained import catalog_display_units, reconcile_pdf_scopes
            scopes = list(step.record_scopes.values())
            partial_read = not step.completeness["processing"]
            historical = getattr(runtime, "historical", None) or {}
            history = historical.get("snapshot")
            units = None
            if history:
                revision = runtime.lease.state["source"]["sourceRevisionId"]
                reprocess = historical.get("manifest", {}).get("coverage", {}).get("reprocessValueIds", [])
                scopes = reconcile_pdf_scopes(revision, step.records, scopes, history, schema.identity_node,
                                              reprocess=set(reprocess), interim=partial_read)
                if scopes is None:
                    if interim:
                        return False
                    # The final drain can also be partial. Keep the pinned cut until Retry
                    # can determine identities, without attaching links to an unstable row.
                    step.records.clear()
                    step.record_scopes.clear()
                    step.disagreements.clear()
                    step.links[:] = [link for link in step.links if link["path"][0] == "document_values"]
                    scopes = []
                step.record_scopes.update(enumerate(scopes))
                units = catalog_display_units(revision, scopes, history)
            runtime.plan_records("unified-prefix" if partial_read else "unified-records", scopes,
                                 partial=partial_read, display_units=units)
        elif runtime is not None and hasattr(runtime, "scopes"):
            runtime.scopes.clear()
            runtime.scopes.update(step.record_scopes)
        return True

    def publish(step, *, interim=False):
        halted = durable and runtime.lease.state.get("intent", "RUN") != "RUN"
        if halted:
            step.completeness["processing"] = False
        try:
            if not plan(step, interim):
                return
        except Boundary:
            # A pause can bar a new plan but still permits publication of paid answers.
            if not durable:
                raise
            halted = True
            step.completeness["processing"] = False
        if interim or halted:
            from kei_exp.kie.extract.retained import publish_final

            runtime.lease.state["recordScopes"] = step.record_scopes
            publish_final(runtime.lease, result(step), interim=True)
        if halted:
            raise Boundary()

    step = run_vision(doc, schema, complete, opts, source_name=evidence.source_name, budget_check=fits,
                      chunks=chunks, start_page=request.options.start_page,
                      on_prefix=partial(publish, interim=True) if durable else None)
    if runtime is None and doc.ocr_failed:
        # Direct reads can still use the image. A durable attempt fails earlier,
        # before pinning an index that a successful retry could change.
        step.issues.append({"code": "ocr_failed", "pages": [page.page for page in doc.pages if page.ocr_failed]})
    publish(step)
    return result(step)


def _warn_pdf_issues(issues):
    messages = {
        "continuation_limit": "Continuation limit reached. Some items may be missing.",
        "possible_repeated_prefix": "A list may repeat earlier items. Check the original occurrences.",
        "missing_fields": "The reader left fields unanswered.",
        "derived_unverified": "The independent check could not confirm a derived value.",
        "ocr_failed": "Local OCR failed. The reader used only the page image.",
    }
    shown = set()
    for issue in issues:
        code = issue.get("code")
        pages = tuple(issue.get("pages", ()))
        if code in messages and (code, pages) not in shown:
            shown.add((code, pages))
            unit = "page" if len(pages) == 1 else "pages"
            where = f" ({unit} {', '.join(map(str, pages))})" if pages else ""
            print(f"Warning{where} - {messages[code]}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    """Read a local PDF or a run's input.pdf through the configured multimodal provider."""
    parser = argparse.ArgumentParser(description="Extract an Article or Catalog from a PDF")
    parser.add_argument("run_dir", type=Path, help="a PDF file or a directory containing input.pdf")
    parser.add_argument("schema", type=Path, help="a FREE schema definition (recordDescription, schemaNodes)")
    parser.add_argument("--strategy", choices=["catalog", "article"])
    for role in ("fields", "reasoning"):
        parser.add_argument(f"--{role}", default=None, metavar="KEY",
                            help=f"extraction model for the {role} role (default: the deployment's)")
    args = parser.parse_args(argv)
    chosen = {role: key for role in ("fields", "reasoning") if (key := getattr(args, role))}
    schema = Schema.model_validate_json(args.schema.read_text(encoding="utf-8"))
    strategy = args.strategy or ("article" if schema.record_scope == "document" else "catalog")
    request = ExtractRequest(schema=schema, options=Options(strategy=strategy, models=chosen or None))
    chat = chats_for(request.options)
    result = extract(args.run_dir, request, chat)
    _warn_pdf_issues(result.get("issues", ()))
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
