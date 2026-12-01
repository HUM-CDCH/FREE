"""Article: the document-scope extraction, one document-level object that may contain arrays.

`extract` is the Article implementation: the document's one root read in each of its value contexts (the complete
source by default, bounded parts with `options.article.context` or when the whole source does not fit one call),
assembled by `contexts.assemble_document` and resolved by `resolution.resolve`. Article checks evidence in the
relevant source contexts and publishes an artifact through `assembly.py`. Bounded contexts fit the document-value
request. Model calls go through `calls.complete`. Value prompts live in `stages.py` and grounding in `grounding.py`.
"""
from __future__ import annotations

import json
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from kei_exp.kie.extract.assembly import (ARTICLE_VERSION, artifact, document_values, ground_records,
                                          grounding_accounting, link_json)
from kei_exp.kie.extract.calls import Call
from kei_exp.kie.extract.contexts import (GROUPING_VERSION, Context, assemble_document, partition,
                                          sharing, value_disagreements)
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.llm import Chat
from kei_exp.kie.extract.method import REFERENCE, ArticleOptions, LimitedCounter
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.rendering import RENDERING_VERSION, structured_source
from kei_exp.kie.extract.resolution import resolve
from kei_exp.kie.extract.routing import OVERFLOW_VERSION, value_origins
from kei_exp.kie.extract.spans import VERSION as SPAN_GROUNDING_VERSION
from kei_exp.kie.extract.schema import Schema, conform
from kei_exp.kie.extract.stages import (REPLY_TOKENS, Issue, extract_record,
                                        record_request, leaves, validated_reading)
from kei_exp.kie.extract.tokens import BudgetUnavailable, TokenCounter, counters_for
from kei_exp.kie.passages import Evidence, Passage, text_of

# The one document identity's label, shown where a record's identity would be (grounding); no identity attribute.
DOCUMENT_LABEL = "the whole document"


class RootUnanswered(ValueError):
    """No value context returned a usable JSON object. Publishing an all-null root would read as a document that
    states nothing. The message starts `article_root_unanswered:`. A partial root can be published when at least
    one context answered, with a `call_failed` issue for each failed context."""


@dataclass
class Records:
    identities: list[dict]
    slices: list[tuple[list[Passage], dict]]
    calls: list[Call]
    issues: list[Issue]
    conflicts: list[dict]
    value_contexts: list[list[Context]]
    origins: list[list[dict]]
    disagreements: list[dict] = field(default_factory=list)
    item_segments: dict[tuple, set[str]] = field(default_factory=dict)


def _item_segments(root, groups, item_sources):
    """Primary passages of the readings that contributed each assembled list occurrence."""
    segments = {}
    primary = [{p.id for p in group.primary} for group in groups]

    def visit(value, path, inherited):
        if isinstance(value, dict):
            for name, child in value.items():
                visit(child, (*path, name), inherited)
        elif isinstance(value, list):
            for index, item in enumerate(value):
                place = (*path, index)
                # Nested lists stay inside their assembled item. A single reading owns all its items.
                origin = inherited
                if origin is None:
                    origin = {segment for source in item_sources[place] for segment in primary[source["unit"]]}
                segments[("records", 0, *place)] = origin
                visit(item, place, origin)

    visit(root, (), primary[0] if len(groups) == 1 else None)
    return segments


def _read_in(found, groups):
    """Each alternative's value and the segments of every context that read it, in source order."""
    return [{**entry, "alternatives": [{"value": alternative["value"], "segments": list(dict.fromkeys(
        p.id for index in alternative["readings"] for p in (*groups[index].overlap, *groups[index].primary)))}
        for alternative in entry["alternatives"]]} for entry in found]


def _typed_reading(answer: dict, nodes) -> tuple[dict, list[Issue]]:
    """Validate a context's reading of the document root before assembly."""
    return validated_reading(answer, nodes, record=0)


def extract(run_dir: Path | None, evidence: Evidence, request, chat: Router, *, counter: dict | None = None,
            chunks: int = 1) -> dict:
    """The Article artifact for `request` (the validated `run.ExtractRequest`) over `evidence`.

    The result is exactly one record, the document's root (`run.dispatch` holds it to that); when no value context
    answered the root, `RootUnanswered` is raised before grounding instead. Both roles need a served context size:
    `counter` is one counter per role, by default the counter of each role's endpoint. `chunks` is not used: Article
    runs unsplit and publishes nothing itself; each answered value context is handed to the durable retained-result
    producer (`retained.saved_record`), its links with value marks placed from `run_dir`'s PDF (ADR 0031).
    `options.start_page` orders bounded value contexts, nearest first."""
    started = datetime.now(UTC).isoformat()
    clock = time.monotonic()
    schema = request.schema_
    options = request.options
    method = options.article
    contexts = [Context(evidence.passages)]
    if counter is None:
        counter = counters_for(chat)
    for role in ("fields", "reasoning"):
        if type(counter[role].context_tokens) is not int or counter[role].context_tokens <= 0:
            raise BudgetUnavailable(f"Article requires the {role} endpoint's context size")
    fallback = None
    if method.context == "full":
        source = (structured_source(evidence.passages) if method.rendering == "structured"
                  else text_of(evidence.passages))
        counted = counter["fields"].request_tokens(*record_request(source, schema))
        served = counter["fields"].context_tokens
        if counted + REPLY_TOKENS > served:
            # A document too long for one root call is read in bounded parts of the served context instead of failing.
            method = method.model_copy(update={"context": "bounded", "grouping": None,
                                               "context_tokens": min(served, counter["reasoning"].context_tokens)})
            fallback = Issue("context_fallback", f"the whole document's root request counts {counted} tokens, more "
                             f"than its {served}-token context leaves beside a {REPLY_TOKENS}-token reply; it is read "
                             f"in bounded parts of {method.context_tokens} tokens")
    if method.context == "bounded":
        counter = {role: LimitedCounter(each, method.context_tokens) for role, each in counter.items()}
        contexts = source_contexts(evidence.passages, schema, method, counter["fields"])
    from kei_exp.kie.extract.retained import plan_records
    plan_records(chat, "article-contexts", [context.dumped() for context in contexts])
    document, document_conflicts, calls, issues = document_values(evidence, contexts, schema, chat,
        counter=counter["fields"], structured=method.rendering == "structured")
    if fallback is not None:
        issues.append(fallback)
    def retained_context(*args):
        index, total, answered, failed, group, fields, root, disagreements, ok, context_calls, item_segments = args
        if ok:
            from kei_exp.kie.extract.retained import saved_record
            saved_record(chat, root, "document", primary=[{"segment": p.id, "start": 0, "end": len(p.text)}
                                                         for p in group.primary], disagreements=disagreements,
                         item_segments=item_segments)
    extracted = document_root(evidence.passages, schema, chat, counters=counter,
                              method=method, contexts=contexts,
                              start_page=options.start_page,
                              on_context=retained_context if getattr(chat, "runtime", None) is not None else None)
    if extracted.calls and not any(call.ok for call in extracted.calls) and not all(call.recovered for call in extracted.calls):
        raise RootUnanswered(f"article_root_unanswered: none of the {len(extracted.value_contexts[0])} value "
                             f"context(s) answered the document's root; the last call failed: "
                             f"{extracted.calls[-1].error}")
    calls += extracted.calls
    issues += extracted.issues
    if len(extracted.value_contexts[0]) > 1:
        from kei_exp.kie.extract.retained import saved_record
        saved_record(chat, extracted.slices[0][1], "document", disagreements=extracted.disagreements,
                     item_segments=extracted.item_segments)
    grounded: list = []  # every grounding batch's links this planning round has read, in batch order
    def retain_links():
        # The round's links are retained once it has read every saved reply, so the source shows them while the run
        # goes on and no snapshot shows fewer than the one before it: batches are captured together, so a later
        # batch's reply may be read in a round before an earlier batch's. A round a pause or stop ends (`Boundary`)
        # retains nothing; the last snapshot stands.
        if grounded:
            from kei_exp.kie.extract.retained import saved_record
            from kei_exp.kie.extract.value_mark import place_links
            links = [link_json(link) for link in grounded]
            place_links(links, evidence.passages, None if run_dir is None else run_dir / "input.pdf")  # as `dispatch`
            saved_record(chat, extracted.slices[0][1], "document", links=links, disagreements=extracted.disagreements,
                         item_segments=extracted.item_segments)
    try:
        support = ground_records(extracted.slices, schema, chat,
            counter=counter["reasoning"], method=method, identities=extracted.identities, contexts=contexts,
            value_contexts=extracted.value_contexts, origins=extracted.origins, withheld=evidence.withheld,
            on_batch=grounded.extend)
    except NeedsCall:
        retain_links()
        raise
    retain_links()
    links = support.links
    calls += support.calls
    issues += support.issues
    result = artifact(evidence, request, chat, started=started, clock=clock,
                      fields=[fields for _, fields in extracted.slices], document=document, links=links,
                      calls=calls, issues=issues)
    from kei_exp.kie.extract.token_lineage import reading_rows
    token_rows = reading_rows(extracted.slices[0][1], 0) + reading_rows(document, 0)
    if token_rows:
        result["reviewTokenSignals"] = token_rows
    if extracted.item_segments and getattr(chat, "runtime", None) is not None:
        # The durable planning step returns portable JSON to the final publisher.
        result["articleItemSegments"] = [[list(path), sorted(segments)] for path, segments in extracted.item_segments.items()]
    if extracted.disagreements:
        result["disagreements"] = extracted.disagreements
    result["article_version"] = ARTICLE_VERSION
    # Every claim once, apart from the issues each routed check raised (a claim refused in five contexts is one claim).
    all_paths = {("records", number, *path) for number, (_, fields) in enumerate(extracted.slices) for path, _ in leaves(fields)}
    disagreeing = {("records", 0, *entry["names"]) for entry in extracted.disagreements}
    result["grounding"] = grounding_accounting(
        all_paths,
        {link.path for link in links}, support.issues, excluded={tuple(item["path"]): item["policy"] for item in support.skipped},
        disabled=method.grounding == "off", disagreeing=disagreeing)
    result["method_version"] = 1
    result["contexts"] = [context.dumped() for context in contexts]
    result["value_contexts"] = [[context.dumped() for context in group] for group in extracted.value_contexts]
    result["quoted_support"] = support.proofs
    if method.grounding == "spans":
        result["span_grounding_version"] = SPAN_GROUNDING_VERSION
    if method.rendering is not None:
        result["rendering_version"] = RENDERING_VERSION
    if method.grouping is not None:
        result["grouping_version"] = GROUPING_VERSION
    if method.grounding_overflow is not None:
        result["grounding_overflow_version"] = OVERFLOW_VERSION
    result["conflicts"] = {"document": document_conflicts, "records": extracted.conflicts}
    result["completion"] = {
        "processing": all(call.ok or call.recovered for call in calls),
        "source_coverage": "attempted" if all(call.ok or call.recovered for call in calls if call.stage == "record")
        and not any(issue["code"] == "source_unread" for issue in result["issues"]) else "partial",
        "grounding": "disabled" if method.grounding == "off" else (
            "complete" if not result["ungrounded"] and not disagreeing else "partial"),
        "record_recall": "unmeasured", "document_fields": "unverified" if schema.document_nodes else "not_applicable"}
    if method.evidence_policy == "schema":
        eligible = all_paths - {tuple(item["path"]) for item in support.skipped}
        result["grounding_eligibility"] = {"all_record_leaves": len(all_paths),
            "eligible_record_leaves": len(eligible), "skipped": support.skipped}
        result["completion"]["eligible_grounding"] = (
            "partial" if disagreeing else "not_applicable" if not eligible else "complete" if eligible <= {link.path for link in links} else "partial")
    # Successful calls and linked returned fields cannot establish that every array item was found.
    result["complete"] = False
    return result


def _answered(attempts: Sequence[Call]) -> bool:
    """A value context answered when its final attempt did, as `calls.complete` judges a reply: a structured request the
    server refused before the attempt that answered stays in the context's calls, never makes it a failed context. A
    context that made no attempt answered nothing."""
    return bool(attempts) and (attempts[-1].ok or all(call.recovered for call in attempts))


def context_order(groups: Sequence[Context], start_page: int | None) -> list[int]:
    """Value contexts in the order they are called (service README, start_page): nearest `start_page` first (a
    context's distance is its nearest page's), a context without a page last, ties in source order; without a start
    page, source order. Answers are assembled in source order whatever this returns."""
    def distance(index: int) -> tuple[float, int]:
        pages = [passage.page for passage in groups[index].passages]
        return (0.0 if start_page is None else min((abs(page - start_page) for page in pages), default=float("inf")),
                index)
    return sorted(range(len(groups)), key=distance)


def document_root(passages: Sequence[Passage], schema: Schema, chat: Chat, *, counters: dict,
                  method: ArticleOptions = REFERENCE,
                  contexts: list[Context] | None = None, start_page: int | None = None,
                  on_context: Callable[..., None] | None = None) -> Records:
    """The document's one root, from each of its value contexts, assembled; grounding belongs to the shared path.

    The whole document is the object: no identity is inventoried or bound, and every record field is asked of every
    value context under `stages.DOCUMENT`. With bounded contexts the source is partitioned (with its overlap) to fit
    that request. Invalid fields become null and invalid array members are dropped
    from the context's answer (`_typed_reading`). Several contexts' answers are
    assembled by `contexts.assemble_document`: every array item kept in context order, an equal item that contexts
    sharing an overlap passage both returned joined once (an `overlap_items_joined` issue), equal items from other
    contexts kept and named by a `possible_repeated_items` issue, a disagreeing scalar null with its conflict.
    A split source is then resolved over those assembled occurrences. With
    `on_context`, after each value context's call, the root assembled by `assemble_document` and conformed over the
    contexts answered so far is reported with its scalar conflicts and the number of those contexts whose call failed:
    the partial view's reading of the document before the last context answers."""
    structured = method.rendering == "structured"
    item = {"identity": {}, "label": DOCUMENT_LABEL, "passages": [p.id for p in passages]}
    issues: list[Issue] = []
    calls = []
    groups = contexts if contexts is not None else (
        source_contexts(passages, schema, method, counters["fields"]) if method.context == "bounded"
        else [Context(tuple(passages))])
    candidates: list[dict] = [{} for _ in groups]
    answered: list[tuple[list[Call], list[Issue]] | None] = [None] * len(groups)
    for index in context_order(groups, start_page):
        group = groups[index]
        # The context's page nearest the start page, as `context_order` measures it, sets its call's priority.
        page = None if start_page is None else min((passage.page for passage in group.passages),
                                                   key=lambda page: abs(page - start_page), default=None)
        fields, attempts, problems = extract_record(group.passages, schema, chat, record=0,
            counter=counters["fields"], structured=structured,
            bounded_document=method.context == "bounded", page=page, read_fields=_typed_reading)
        candidates[index], answered[index] = fields, (attempts, problems)
        if on_context is not None:
            done = [number for number, each in enumerate(answered) if each is not None]  # source order
            done_groups = [groups[number] for number in done]
            done_sources = {}
            so_far, conflicts, _, _ = (assemble_document([candidates[number] for number in done],
                                                         sharing(done_groups), item_sources=done_sources)
                                       if len(done) != 1 else (candidates[done[0]], [], [], []))
            so_far = conform(so_far, schema.record_nodes)
            failed = sum(not _answered(answered[number][0]) for number in done)  # cumulative
            on_context(index, len(groups), len(done), failed, group, fields, so_far,
                       _read_in(value_disagreements(candidates, conflicts, schema.record_nodes), groups),
                       _answered(attempts), attempts, _item_segments(so_far, done_groups, done_sources))
    for each in answered:  # calls and issues in source order: the artifact is the same whatever the order of work
        if each is not None:
            calls += each[0]
            issues += each[1]
    item_sources: dict[tuple, list[dict]] = {}
    root, contested, repeats, joined = (assemble_document(candidates, sharing(groups), item_sources=item_sources)
                                        if len(candidates) != 1
                                        else (candidates[0], [], [], []))
    if len(groups) > 1 and any(each is not None and _answered(each[0]) for each in answered):
        root, contested, repeats, joined, resolved, settled = resolve(
            candidates, groups, root, contested, repeats, joined, schema, chat, counters["reasoning"],
            item_sources=item_sources)
        calls += resolved
        issues += settled
    root = conform(root, schema.record_nodes)
    # A coerced value has no origin and is routed by value match and relevance.
    origins = [value_origins(candidates, root, strict=False,
                             item_sources=item_sources if len(candidates) != 1 else None)]
    from kei_exp.kie.extract.token_lineage import Reading, merged_reading, scalar_leaves
    if any(isinstance(candidate, Reading) for candidate in candidates):
        token_origins = value_origins(candidates, root, strict=False, item_sources=item_sources if len(candidates) > 1 else None,
                                      leaves_of=scalar_leaves)
        root = merged_reading(candidates, root, token_origins)
    issues += [Issue("conflicting_values", json.dumps(conflict, ensure_ascii=False), 0) for conflict in contested]
    issues += [Issue("possible_repeated_items", json.dumps(repeat, ensure_ascii=False), 0,
                     ("records", 0, *repeat["path"])) for repeat in repeats]
    issues += [Issue("overlap_items_joined", json.dumps(join, ensure_ascii=False), 0, ("records", 0, *join["path"]))
               for join in joined]
    return Records([item], [(list(passages), root)], calls, issues,
                   [{"record": 0, **conflict} for conflict in contested], [groups], origins,
                   _read_in(value_disagreements(candidates, contested, schema.record_nodes), groups),
                   _item_segments(root, groups, item_sources))




def source_contexts(passages: Sequence[Passage], schema: Schema, method: ArticleOptions,
                    counter: TokenCounter) -> list[Context]:
    def fits(group):
        source = structured_source(group) if method.rendering == "structured" else text_of(group)
        counted = counter.request_tokens(*record_request(source, schema))
        return counted + max(REPLY_TOKENS, counted) <= counter.context_tokens
    return partition(passages, fits, overlap=method.overlap_passages,
                     structural=method.grouping == "structural") or [Context(())]
