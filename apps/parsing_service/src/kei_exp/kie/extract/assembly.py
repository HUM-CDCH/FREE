"""The Article version 1 artifact.

Each strategy finds its records and reads their values its own way; what they share after that lives here: the
document-level values read in each context and reconciled across them, each record's values grounded through the
technique `grounding.technique` names, the records merged with the document and filename values, and the artifact's
common fields with its fingerprint. Document-level fields (`valueSource: document`) are extracted but not verified in
this slice, since grounding them would need the whole source's labels: the artifact names them under `unverified`,
and `complete` speaks for record values only. A failed call marked `recovered` does not keep it from being complete;
its recovery call's values, issues and grounding do.

`request` below is the validated `run.ExtractRequest`; this module reads its schema and options and does not import
`run`.
"""
from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, field, replace
from functools import partial

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract import grounding
from kei_exp.kie.extract.calls import Call
from kei_exp.kie.extract.contexts import GROUPING_VERSION, Context, assemble_document, partition, sharing
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.routing import OVERFLOW_VERSION, verify_routed
from kei_exp.kie.extract.spans import VERSION as SPAN_GROUNDING_VERSION
from kei_exp.kie.extract.rendering import RENDERING_VERSION, structured_source
from kei_exp.kie.extract.schema import Schema, evidence_policy
from kei_exp.kie.extract.stages import DOCUMENT_REPLY_TOKENS, Issue, Link, document_request, extract_document, leaves, merge
from kei_exp.kie.extract.tokens import TokenCounter
from kei_exp.kie.passages import Evidence, Passage, text_of

EXTRACTION_VERSION = 1
# 13: a unique text hit is verified like any claim; no lexical-only links.
# 14: Catalog discovery examples are domain-neutral structure, not from the development corpus.
# 15: every grounding batch shows the record's fields, so a claim split from its record's name keeps its record.
# 16: grounding offers precise cells first, then restores hidden evidence for unresolved claims.
# 17: instruction-model messages show the full reply schema, included in token counts.
# 18: grounding constrains its reply without showing its schema (its instruction states the shape).
PROMPT_VERSION = 18
# Article's own version, pinned in its fingerprint and artifact beside the shared PROMPT_VERSION (which the version 1
# Catalog's frozen artifact also carries). 2: document scope, one root and no identity inventory; its prompt is
# `stages.DOCUMENT`; arrays are assembled across value contexts without deduplication. 3: document-level fields are
# assembled as the root is (`contexts.assemble_document`), and an equal item that contexts sharing an overlap passage
# both returned is joined once. 4: grounding shows each claim with the scalar fields of the objects enclosing it, not
# the whole root, budgets its reply, and checks every claim in the source context its value was read from first
# (`routing.verify_routed`, exhaustive fallback, stopping at support); `grounding` accounts for every claim. An equal
# item two contexts returned is joined only when their shared source prints it as exactly one occurrence. 5: a list
# item's claim is offered the table cells of its own row (printing its item's most distinctive other value) when
# its value is printed in many rows. 6: a claim's contexts are ranked with its enclosing object's other values too
# (`routing.VERSION` 2), so without an origin the context printing its own item is checked first. 7: the root's reply
# may use the served context its input leaves (a bounded context keeps as many reply tokens as its request counts),
# and an Article no value context answered fails rather than publishing an all-null root (`article.RootUnanswered`).
# 8: a list item's claim prints its own row in the table context when no offered cell lies in the item's own row
# and the item is located to one row, so section headers can be placed.
# 9: a disagreeing scalar is kept as a Value Disagreement and counted as an unverified claim; a reading not of its
# field's type is null with an `invalid_value` issue.
# 10: a document too long for one root call under the full default is read in bounded parts of the served context
# (`context_fallback`) instead of failing.
# 11: retained list occurrences keep their exact reply origins, including nested positions and overlap joins;
# equal items from another reading no longer route their grounding to that reading's source first.
# 12: split-source readings are resolved by the reasoning model; assembled list occurrences and their reply origins
# survive kept-item filtering, and a failed resolution retains the assembled values without pausing the attempt.
# 13: a list too long for one resolution request is resolved in parts that each fit (it was kept unresolved), and a
# repeat beside an equal item labelled another's leaves with it.
# 14: a list item's answer names the work its source gives it to before its label; another's item leaves only where
# its part prints that work, and an item kept unsettled (UNSURE, or another's without it) is named for review.
# 15: a list item whose values its source gives to a group (an average, range or total over several items) is
# another's, given to that group, and leaves where its part prints the group.
# 16: an `of` that reached its length limit is printed up to its last word, which may be cut; a string item printed
# again shortened or differently cased after exactly one earlier item (a running header's initials) may be its repeat;
# `of` is asked as the shortest excerpt naming the work.
# 17: resolution constrains its reply without showing its schema (RESOLUTION states the shape).
# 22 (18 to 21 were numbered on unmerged branches): bounded contexts use the document-value request, and the retired
# selection, identity and routing settings and the inventory output are gone; grounding reserves its complete
# structured reply and shares one request among the claims that fit the input and reply budgets, each answered by
# its label alone; the context attributing a list item or object is asked once for its claims and kept beside the
# primary evidence; the model's evidence stays primary: a word a hyphen splits across passages is cited with its
# other half as context, whichever half was chosen, and a page end without a hyphen joins nothing.
# 23: verify the first reading's settled scalar values during later reads and split truncated multi-passage roots.
ARTICLE_VERSION = 23


def fingerprint(result: dict, request, model: dict) -> str:
    """Over the parse generation and digest, the schema, the options, the model per role and the prompt version."""
    return hashlib.sha256(canonical_json({
        "generation": result["generation"], "digest": result["digest"],
        "schema": request.schema_.model_dump(by_alias=True, exclude_none=True),
        "options": request.options.dumped(), "model": model, "prompt_version": PROMPT_VERSION,
        **({"article_version": ARTICLE_VERSION} if request.options.strategy == "article" else {}),
        **({"method_version": 1} if request.options.article is not None else {}),
        **({"rendering_version": RENDERING_VERSION} if request.options.article is not None
           and request.options.article.rendering is not None else {}),
        **({"grouping_version": GROUPING_VERSION} if request.options.article is not None
           and request.options.article.grouping is not None else {}),
        **({"span_grounding_version": SPAN_GROUNDING_VERSION}
           if request.options.article is not None and request.options.article.grounding == "spans" else {}),
        **({"grounding_overflow_version": OVERFLOW_VERSION}
           if request.options.article is not None and request.options.article.grounding_overflow is not None else {}),
    })).hexdigest()


def field_batches(schema, nodes, fits):
    """Split only between top-level fields. The caller handles an indivisible oversized field."""
    if fits(schema):
        yield schema, True
    elif len(nodes) > 1:
        middle = len(nodes) // 2
        for fields in (nodes[:middle], nodes[middle:]):
            yield from field_batches(schema.model_copy(update={"nodes": fields}), fields, fits)
    else:
        yield schema, False


def _document_batches(evidence, contexts, schema, counter, method):
    """Plan document-field work and report indivisible source windows that no field batch can read."""
    def count(passages, group):
        source = structured_source(passages) if method.rendering == "structured" else text_of(passages)
        return counter.request_tokens(*document_request(source, group))

    def fits(passages, group):
        return count(passages, group) + DOCUMENT_REPLY_TOKENS <= counter.context_tokens

    def windows(group):
        return partition(evidence.passages, lambda passages: fits(passages, group), overlap=method.overlap_passages,
                         structural=method.grouping == "structural") or contexts

    def refusals(unread, group):
        failures = []
        for context in unread:
            counted = count(context.passages, group)
            segments = ", ".join(p.id for p in context.primary)
            error = (f"Document fields at [{segments}]: {counted} input + {DOCUMENT_REPLY_TOKENS} output tokens "
                     f"exceed the served context {counter.context_tokens}; complete source was not sent")
            failures.append(Call("document", None, None, None, 0, None, False, error, counted,
                                 counter.context_tokens, DOCUMENT_REPLY_TOKENS))
        return failures

    oversized = [context for context in contexts if not fits(context.passages, schema)]
    if not oversized:
        return [(schema, contexts, [])], []
    empty = schema.model_copy(update={"nodes": []})
    unread = []
    readable = contexts
    if any(not fits(context.passages, empty) for context in oversized):
        readable = []
        for context in windows(schema):
            if fits(context.passages, empty):
                readable.append(context)
            else:
                unread.append(context)
    excluded = {passage.id for context in unread for passage in context.primary}

    def batches():
        def all_fit(group):
            return all(fits(context.passages, group) for context in readable)

        for group, ready in field_batches(schema, schema.document_nodes, all_fit):
            if ready:
                yield group, readable, []
                continue
            # The entire schema of this field stays together, even when only some of its windows fit.
            admitted, rejected = [], []
            for context in windows(group):
                if not any(p.id in excluded for p in context.primary):
                    (admitted if fits(context.passages, group) else rejected).append(context)
            yield group, admitted, refusals(rejected, group)

    return batches(), refusals(unread, schema)


def document_values(evidence: Evidence, contexts: Sequence[Context], schema: Schema, chat: Router, *,
                    counter: TokenCounter, structured: bool = False, method: ArticleOptions | None = None,
                    preflight_refused: Sequence[Call] = (),
                    completed_fields: set[str] | None = None
                    ) -> tuple[dict, list[dict], list[Call], list[Issue]]:
    from kei_exp.kie.extract.durable import NeedsCall
    from kei_exp.kie.extract.retained import document_inputs, saved_document
    from kei_exp.kie.extract.token_lineage import Reading
    orig_document_nodes = schema.document_nodes
    schema, carried = document_inputs(chat, schema)
    if completed_fields is not None:
        completed_fields.update(node.id for node in orig_document_nodes if node.name in carried)
    saved_document(chat, {node.name: evidence.source_name for node in schema.filename_nodes}, complete=True)
    if not schema.document_nodes:
        return carried, [], [], []
    if method and method.document_overflow:
        batches, unread = _document_batches(evidence, contexts, schema, counter, method)
        if preflight_refused:
            unread = [*preflight_refused, *unread]
    else:
        batches, unread = ([(schema, contexts, list(preflight_refused))], [])
    values, sources = dict(carried), {}
    conflicts, calls, issues = [], list(unread), [Issue("call_failed", call.error) for call in unread]
    waiting = False
    count, window_count = 0, 0
    withheld_nonblank = any(passage.text.strip() for passage in evidence.withheld)
    for group, windows, refused in batches:
        count += 1
        window_count += len(windows)
        calls.extend(refused)
        issues.extend(Issue("call_failed", call.error) for call in refused)
        if not windows:
            values.update(dict.fromkeys(node.name for node in group.document_nodes))
            continue
        try:
            fields, disputes, attempts, problems = _read_document_fields(evidence, windows, group, chat, counter,
                structured=structured if method is None else method.rendering == "structured", partial=bool(unread or refused))
        except NeedsCall:
            waiting = True
            continue
        if (completed_fields is not None and not unread and not refused and not withheld_nonblank
                and attempts and all(call.ok or call.recovered for call in attempts)):
            completed_fields.update(node.id for node in group.document_nodes)
        values.update(fields)
        if isinstance(fields, Reading):
            sources.update(fields.sources)
        conflicts.extend(disputes)
        calls.extend(attempts)
        issues.extend(problems)
    if waiting:
        raise NeedsCall()
    if count > 1 or window_count != len(contexts):
        issues.append(Issue("document_fields_partitioned",
                            f"Read document fields in {count} schema batches over {window_count} source windows."))
    return Reading(values, sources) if sources else values, conflicts, calls, issues


def _read_document_fields(evidence, contexts, schema, chat, counter, *, structured, partial):
    """The document-level fields read in each context and reconciled across them, the conflicts, calls and issues.

    Several contexts' answers are assembled by `contexts.assemble_document`, as Article's root is: every list
    occurrence kept, an equal item that contexts sharing an overlap passage both returned joined once
    (`overlap_items_joined`), equal items from other contexts named (`possible_repeated_items`). A scalar the contexts
    disagree on is null, with its conflict and a `conflicting_document_values` issue."""
    from kei_exp.kie.extract.retained import saved_document
    source_read = not partial and not any(passage.text.strip() for passage in evidence.withheld)
    documents: list[dict] = []
    calls: list[Call] = []
    issues: list[Issue] = []
    for index, context in enumerate(contexts, start=1):
        document, document_calls, document_issues = extract_document(replace(evidence, passages=context.passages),
            schema, chat, counter=counter, structured=structured)
        documents.append(document)
        calls += document_calls
        issues += document_issues
        if document_calls and document_calls[-1].ok:
            if index > 1:
                interim, interim_conflicts, _, _ = assemble_document(documents, sharing(contexts[:index]))
            else:
                interim, interim_conflicts = document, []
            complete = index == len(contexts) and source_read and all(call.ok or call.recovered for call in calls)
            if interim_conflicts:
                saved_document(chat, interim, complete=complete, conflicts=interim_conflicts)
            else:
                saved_document(chat, interim, complete=complete)
    item_sources = {}
    document, conflicts, repeats, joined = (assemble_document(documents, sharing(contexts), item_sources=item_sources) if len(documents) > 1
                                            else (documents[0], [], [], []))
    issues += [Issue("conflicting_document_values", json.dumps(conflict, ensure_ascii=False))
               for conflict in conflicts]
    issues += [Issue("possible_repeated_items", json.dumps(repeat, ensure_ascii=False), None, tuple(repeat["path"]))
               for repeat in repeats]
    issues += [Issue("overlap_items_joined", json.dumps(join, ensure_ascii=False), None, tuple(join["path"]))
               for join in joined]
    from kei_exp.kie.extract.token_lineage import Reading, merged_reading, scalar_leaves
    result = document
    if any(isinstance(reading, Reading) for reading in documents):
        from kei_exp.kie.extract.routing import value_origins
        origins = value_origins(documents, document, strict=False,
                                item_sources=item_sources if len(documents) > 1 else None, leaves_of=scalar_leaves)
        result = merged_reading(documents, result, origins)
    return result, conflicts, calls, issues


@dataclass
class GroundingResult:
    links: list[Link] = field(default_factory=list)
    calls: list[Call] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    proofs: list[dict] = field(default_factory=list)
    skipped: list[dict] = field(default_factory=list)
    routes: list[dict] = field(default_factory=list)


def ground_records(slices: Sequence[tuple[Sequence[Passage], dict]], schema: Schema, chat, *,
                   counter,
                   method: ArticleOptions, identities: Sequence[dict],
                   contexts: Sequence[Context] = (), value_contexts: Sequence[Sequence[Context]] = (),
                   origins: Sequence[Sequence[dict]] = (), resume: frozenset = frozenset(),
                   checked_first: frozenset = frozenset(), withheld: Sequence[Passage] = (),
                   on_batch: Callable[[Sequence[Link]], None] | None = None) -> GroundingResult:
    """Keep input values fixed while evaluating support; hints never create evidence.

    Article supplies identities and complete source contexts; each claim is routed to the context its value was read
    from first (`routing.verify_routed`: exhaustive fallback, stopping at support) and shown with its enclosing items'
    fields rather than the whole root (`grounding.verify`), each link with its value's unique printing through the selected passage when there is one.
    This stage never extracts or reconciles values. `resume` names paths an earlier grounding of the same values
    already supported: they are not checked again. `on_batch` runs after each grounding batch with the links it made.
    """
    result = GroundingResult()
    verifier = grounding.technique(method.grounding)
    if method.reading == "source_spans" and method.grounding == "semantic":
        dates = frozenset(grounding.date_field_paths(schema.record_nodes))
        if dates:
            verifier = partial(verifier, date_fields=dates)
    for number, (passages, fields) in enumerate(slices):
        source = sorted((*passages, *withheld), key=lambda p: (p.page, p.index)) if withheld else passages
        refine = partial(grounding.locate_continued_links,
            values={("records", number, *path): value for path, value in leaves(fields)},
            passages=source, positions={p.id: index for index, p in enumerate(source)},
            footer_copies=grounding.running_footer_copies(source),
            proofs=result.proofs if method.grounding in ("quoted", "spans") else None)

        def publish(links: Sequence[Link], refine=refine):
            if on_batch is not None:
                on_batch(refine(links))

        skipped_paths = set()
        if method.evidence_policy == "schema":
            for path, _ in leaves(fields):
                policy = evidence_policy(schema.record_nodes, path)
                if policy != "quoted":
                    full_path = ("records", number, *path)
                    skipped_paths.add(full_path)
                    result.skipped.append({"path": list(full_path), "policy": policy})
                    result.issues.append(Issue("evidence_policy_skipped", f"{policy}: source verification not requested",
                                               number, full_path))
        verification = dict(record=number, counter=counter,
            record_context=(identities[number]["label"] + "\n" + json.dumps(identities[number]["identity"],
                ensure_ascii=False)),
            proofs=result.proofs, on_batch=publish if on_batch is not None else None)
        links, calls, issues, routes = verify_routed(contexts, fields, schema, chat,
            origins=origins[number], value_contexts=value_contexts[number],
            skip_paths=frozenset(skipped_paths | resume), checked_first=checked_first, verifier=verifier,
            windows=method.grounding_overflow == "windows", **verification)
        result.links += refine(links)
        result.calls += calls
        result.issues += issues
        result.routes += routes
    return result


# A claim not supported, whose check did not complete in some context it was routed to.
_UNFINISHED = {"grounding_exceeds_budget", "call_failed", "missing_claim", "unknown_label", "no_evidence"}


def grounding_accounting(claims: set[tuple], linked: set[tuple], issues: Sequence[Issue], *,
                         excluded: dict[tuple, str] | None = None, disabled: bool = False, disagreeing: frozenset | set = frozenset()) -> dict:
    """Every claim (populated leaf) once: excluded by an evidence policy (counted apart, by policy), or eligible and
    then supported (linked), not completed (some routed check never finished: its distinct reasons, one count per
    claim) or unsupported (every check finished and none supported it). A disabled grounding completes nothing."""
    claims = claims | disagreeing
    # shortcut: disagreeing places under derived/unverified policies are eligible, upgrade when skipped policies
    # cover unpopulated leaves too; today's support.skipped describes only populated leaves.
    excluded = excluded or {}
    eligible = claims - excluded.keys()
    supported = linked & eligible
    reasons: dict[tuple, set[str]] = {path: {"conflicting_values"} for path in disagreeing & eligible}
    for issue in issues:
        if issue.path in eligible - supported and issue.code in _UNFINISHED:
            reasons.setdefault(issue.path, set()).add(issue.code)
    if disabled:
        reasons = {path: {"grounding_disabled"} for path in eligible}
    counted: dict[str, int] = {}
    for codes in reasons.values():
        for code in codes:
            counted[code] = counted.get(code, 0) + 1
    policies: dict[str, int] = {}
    for policy in excluded.values():
        policies[policy] = policies.get(policy, 0) + 1
    return {"claims": len(claims), "excluded": len(excluded), "eligible": len(eligible), "supported": len(supported),
            "unsupported": len(eligible) - len(supported) - len(reasons), "not_completed": len(reasons),
            "reasons": dict(sorted(counted.items())), "excluded_policies": dict(sorted(policies.items()))}


def artifact(evidence: Evidence, request, chat: Router, *, started: str, clock: float, fields: Sequence[dict],
             document: dict, links: Sequence[Link], calls: Sequence[Call], issues: Sequence[Issue]) -> dict:
    """The artifact's common fields and its fingerprint.

    `fields` is each record's values: merged with the document and filename values in schema order, they are the
    records; a populated value without a link is ungrounded. `started` and `clock` were taken when the extraction
    began."""
    schema = request.schema_
    options = request.options
    records = [merge(values, document, evidence.source_name, schema) for values in fields]
    grounded = {link.path for link in links}
    ungrounded = [["records", number, *path] for number, values in enumerate(fields)
                  for path, _ in leaves(values) if ("records", number, *path) not in grounded]
    # Nonblank text the engine never read was extracted from by no context, so the run is as incomplete as a failed
    # call: without this, a source whose middle pages failed to parse reads as a complete extraction.
    unread = [passage.id for passage in evidence.withheld if passage.text.strip()]
    if unread:
        issues = [*issues, Issue("source_unread", f"{len(unread)} segment(s) the engine did not read: "
                                                  f"{', '.join(unread[:10])}{', …' if len(unread) > 10 else ''}")]
    result = {
        "extraction_version": EXTRACTION_VERSION, "run_id": evidence.run_id, "generation": evidence.generation,
        "digest": evidence.digest, "strategy": options.strategy, "model": chat.model, "models": chat.models,
        "prompt_version": PROMPT_VERSION,
        "schema": schema.model_dump(by_alias=True, exclude_none=True), "options": options.dumped(),
        "started": started, "seconds": round(time.monotonic() - clock, 3),
        "complete": all(call.ok or call.recovered for call in calls) and not ungrounded and not issues,
        "records": records,
        "evidence": [link_json(link) for link in links],
        "ungrounded": ungrounded,
        "unverified": [node.name for node in schema.document_nodes],
        "issues": [{**asdict(issue), "path": list(issue.path) if issue.path else None} for issue in issues],
        "calls": [asdict(call) for call in calls],
        "tokens": {"input": _total(call.input_tokens for call in calls),
                   "output": _total(call.output_tokens for call in calls)},
    }
    result["fingerprint"] = fingerprint(result, request, chat.models)
    return result


def link_json(link: Link) -> dict:
    """A link as the artifact (and a retained value's evidence) writes it; one without a location has no such key."""
    dumped = {**asdict(link), "path": list(link.path), "bbox_pt": list(link.bbox_pt)}
    if link.location is None:
        del dumped["location"]
    if not link.context:
        del dumped["context"]
    else:
        dumped["context"] = list(link.context)
    return dumped


def _total(values) -> int | None:
    known = [value for value in values if value is not None]
    return sum(known) if known else None
