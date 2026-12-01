"""The extraction model's token probabilities, attributed to final scalars by lineage, never by text similarity.

An offline replay of a captured cell runs production's extraction again with every model call answered from its
capture (`synthetic_pdf.run.capture_calls`, offline). Experiment-only wrappers observe where each final scalar came
from: the captured reply, the path of its value in that reply's JSON, and the byte span of that value. The doubt of a
scalar is the mean negative log-probability of the emitted tokens over those bytes (design_draft.md:821). A scalar
whose origin cannot be shown abstains with a reason.
"""
from __future__ import annotations

import json
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from unittest.mock import patch

from experiments.extraction.manifest import read
from experiments.extraction.replay_reference import Captured
from kei_exp.kie.extract import article, stages, unified
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.run import ExtractRequest, extract

from kei_exp.kie.extract.token_lineage import (
    Reading, TokenScores, contributor_binding, json_spans, raw_path, scalar_leaves, token_doubt, token_doubts_pair,
    token_max_doubt, token_scores,
)


class Tracer:
    """Observes one replayed extraction: which capture answered each value context and where each final scalar of the
    published record came from."""

    def __init__(self, calls: Path):
        self.calls, self.last, self.pending, self.readings, self.origins = calls, None, None, {}, []
        self.answers, self.found, self.entries, self.document = {}, {}, None, None
        self.seconds = 0.0  # spent scoring tokens, the replay excluded: the technique's own latency

    def traced(self, role: str, captured: Captured) -> Captured:
        original = captured.complete

        def complete(**request):
            reply = original(**request)
            self.last = f"{role}-{captured.index:04}"
            return reply
        captured.complete = complete
        return captured

    @contextmanager
    def article(self):
        complete, typed, origins = stages.complete, article._typed_reading, article.value_origins

        def answered(*args, **kwargs):
            answer, attempts = complete(*args, **kwargs)
            if kwargs.get("stage") == "record":
                self.pending = self.last if attempts and attempts[-1].ok else None
            return answer, attempts

        def reading(answer, nodes):
            # Let production's validation carry each raw index through compaction and flag coerced leaves.
            raw = Reading(answer, {path: [{"path": path}] for path, _ in scalar_leaves(answer)})
            mapped, issues = typed(raw, nodes)
            fields = dict(mapped)  # replay scores the sidecar offline, outside the durable token pipeline
            self.readings[id(fields)] = (fields, self.pending, mapped.sources)
            self.pending = None
            return fields, issues

        def located(candidates, merged, **options):
            result = origins(candidates, merged, **options)
            self.origins.append((list(candidates), merged, result))
            return result

        with ExitStack() as stack:
            stack.enter_context(patch.object(stages, "complete", answered))
            stack.enter_context(patch.object(article, "_typed_reading", reading))
            stack.enter_context(patch.object(article, "value_origins", located))
            yield

    @contextmanager
    def catalog(self):
        """The unified Catalog: a reply's candidate `{value, quote}` at `path` is its raw value at `(*path, "value")`
        when `_Checker.reply` reads it; the `_Found` keeps its identity through merging, arbitration and renumbering,
        and `_record_evidence`'s one replacement is bridged to the candidate it replaced."""
        ask, reply, evidenced, assembled = (unified._Budget.ask, unified._Checker.reply, unified._Run._record_evidence,
                                            unified._artifact)

        def asked(budget, *args, **kwargs):
            answer = ask(budget, *args, **kwargs)
            if answer is not None:
                self.answers[id(answer)] = (answer, self.last)
            return answer

        def replied(checker, answer):
            found = reply(checker, answer)
            source = self.answers.get(id(answer))
            for each in found:
                self.found[id(each)] = (each, None if source is None else
                                        {"answer": source[0], "call": source[1], "raw": (*each.path, "value")})
            return found

        def bridged(run, units, admitted, parent, replies, out, view):
            before = list(out.found)
            result = evidenced(run, units, admitted, parent, replies, out, view)
            for old, new in zip(before, out.found, strict=True):
                if new is not old and id(old) in self.found:
                    self.found[id(new)] = (new, self.found[id(old)][1])
            return result

        def artifact(*args):
            self.entries, self.document = args[7], args[8]
            return assembled(*args)

        with ExitStack() as stack:
            stack.enter_context(patch.object(unified._Budget, "ask", asked))
            stack.enter_context(patch.object(unified._Checker, "reply", replied))
            stack.enter_context(patch.object(unified._Run, "_record_evidence", bridged))
            stack.enter_context(patch.object(unified, "_artifact", artifact))
            yield

    def found_doubt(self, found) -> TokenScores:
        _, origin = self.found.get(id(found), (None, None))
        if origin is None or origin["call"] is None:
            return TokenScores(reason="no_capture")
        raw = origin["answer"]
        for step in origin["raw"]:
            raw = raw[step] if isinstance(raw, dict | list) and (step in raw if isinstance(raw, dict)
                                                                 else step < len(raw)) else None
        if not (raw == found.value and type(raw) is type(found.value)):
            return TokenScores(reason="coerced")
        return self.reply_doubt(origin["call"], origin["raw"])

    def catalog_doubts(self, artifact: dict) -> dict:
        """Doubt per (record, path) of the published records, document fields under record None. A final scalar's
        sources are the kept candidates at its renumbered path, else the uncited proposals `_reviewable_scalars`
        promoted; document fields' are the window candidates at that path."""
        def combined(sources, value):
            scores = []
            for each in sources:
                reason = contributor_binding(each.value, value)
                if reason != "no_origin":
                    scores.append(TokenScores(reason=reason) if reason else self.found_doubt(each))
            return combine(scores)

        result, document = {}, self.document.values if self.document else {}
        for number, entry in enumerate(self.entries):
            kept = unified._kept_in_items(entry.found)
            for path, value in scalar_leaves(artifact["records"][number]):
                if path[0] in document:
                    continue
                if entry.windows > 1:
                    # `_merged` joins equal observations of several windows into one candidate: the others' replies
                    # contributed too, unrecorded. shortcut: abstain; trace `_merged` if long entries matter.
                    result[(number, path)] = combine([TokenScores(reason="several_windows")])
                    continue
                sources = ([each for each in entry.found if kept(each) and each.path == path] or
                           [each for each in entry.found if each.kind == "proposed" and each.item is None
                            and each.path == path])
                result[(number, path)] = combined(sources, value)
        for path, value in scalar_leaves(document):
            if any(isinstance(step, int) for step in path) and self.document.windows > 1:
                result[(None, path)] = combine([TokenScores(reason="several_windows")])  # window-local list positions
                continue
            # Only a window's candidates are assembled (`unified.document`); they are proposals by then.
            sources = (each for each in self.document.found if each.kind == "proposed" and each.path == path)
            result[(None, path)] = combined(sources, value)
        return result

    def reply_doubt(self, call: str, raw: tuple) -> TokenScores:
        clock = time.monotonic()
        try:
            return self._reply_doubt(call, raw)
        finally:
            self.seconds += time.monotonic() - clock

    def _reply_doubt(self, call: str, raw: tuple) -> TokenScores:
        if not (self.calls / f"{call}.logprobs.json").exists():
            return TokenScores(reason="no_logprobs")  # a provider registered without them
        sidecar = read(self.calls / f"{call}.logprobs.json")
        if sidecar["tokens"] is None:
            return TokenScores(reason="no_logprobs")
        if sidecar["text_tokens"] is None:
            return TokenScores(reason="unspelled")
        parsed = json_spans(read(self.calls / f"{call}.reply.json")["text"])
        if parsed is None:
            return TokenScores(reason="unparsed")
        spans, duplicates = parsed
        if any(raw[:len(d)] == d for d in duplicates):
            return TokenScores(reason="duplicate_key")
        if raw not in spans:
            return TokenScores(reason="no_span")
        return token_scores(sidecar, spans[raw])

    def source_doubt(self, unit_reading, candidate_path) -> TokenScores:
        _, call, paths = unit_reading
        if call is None:
            return TokenScores(reason="no_capture")
        source, = paths[tuple(candidate_path)]
        if source.get("reason"):
            return TokenScores(reason=source["reason"])
        return self.reply_doubt(call, source["path"])

    def article_doubts(self) -> dict:
        """Doubt per root leaf path of the document record, from every context that returned it (`combined`)."""
        if len(self.origins) != 1:
            raise ValueError(f"expected one root origin map, saw {len(self.origins)}")
        candidates, merged, origins = self.origins[0]

        def at(value, path):
            for step in path:
                value = value[step] if isinstance(value, dict | list) else None
            return value

        def contributed(entry, source):
            final, read = at(merged, entry["path"]), at(candidates[source["unit"]], source["path"])
            if not (read == final and type(read) is type(final)):  # 1 and True join as equal; their tokens differ
                return TokenScores(reason="typed_differently")
            return self.source_doubt(self.readings[id(candidates[source["unit"]])], source["path"])
        return {tuple(entry["path"]): combine([contributed(entry, source) for source in entry["sources"]])
                for entry in origins}


def combine(seen: list[TokenScores]) -> dict:
    """Every contributing reading must support the score. Retain historical NLL on captures without alternatives."""
    reason = min((s.reason for s in seen if s.reason), default=None) if seen else "no_origin"
    return {"doubt": max(s.mean for s in seen) if not reason else None,
            "max_doubt": max(s.maximum for s in seen) if not reason else None,
            "margin": max(s.margin for s in seen) if seen and all(s.margin is not None for s in seen) else None,
            "reason": reason, "sources": len(seen)}


def replay(dataset: Path, cell: Path, tracer: Tracer, scope) -> dict:
    """Production's extraction of `cell`, every call answered from its capture, inside `scope` (a tracer context)."""
    from experiments.synthetic_pdf.run import Probes, capture_calls

    receipt = read(cell / "started.json")
    provider, chats, counters, captures = receipt["provider"], {}, {}, {}
    for role in ("fields", "reasoning"):
        saved = read(cell / f"{role}-counter.json")
        captures[role] = tracer.traced(role, Captured(cell / "calls", role, provider["model"], saved["context"]))
        chats[role] = OpenAIChat(url=provider["base_url"] + "/v1/chat/completions", model=provider["model"],
                                timeout=provider.get("timeout", 300), max_tokens=provider.get("max_tokens", 4096))
        counters[role] = Probes(cell / "tokens" / role, identity=saved["identity"], context=saved["context"])
    document = receipt["cell"]["document"]
    with capture_calls(chats, captures, cell / "calls", offline=True, logprobs=provider.get("logprobs", False),
                       top_logprobs=provider.get("top_logprobs")), scope:
        artifact = extract(dataset / "documents" / document / "parse", ExtractRequest.model_validate(receipt["request"]),
                           Router(**chats), counter=counters, generation=receipt["generation"])
    if any(capture.index != len(capture.calls) for capture in captures.values()):
        raise ValueError("unconsumed captured replies")
    return json.loads(json.dumps(artifact))
