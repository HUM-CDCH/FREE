"""The extraction model's token probabilities, attributed to final scalars by lineage, never by text similarity.

An offline replay of a captured cell runs production's extraction again with every model call answered from its
capture (`synthetic_pdf.run.capture_calls`, offline). Experiment-only wrappers observe where each final scalar came
from: the captured reply, the path of its value in that reply's JSON, and the byte span of that value. The doubt of a
scalar is the mean negative log-probability of the emitted tokens over those bytes (design_draft.md:821). A scalar
whose origin cannot be shown abstains with a reason.
"""
from __future__ import annotations

import json
import math
import re
import time
from dataclasses import dataclass
from contextlib import ExitStack, contextmanager
from pathlib import Path
from unittest.mock import patch

from experiments.extraction.manifest import read
from experiments.extraction.replay_reference import Captured
from experiments.synthetic_pdf.run import Probes, capture_calls
from kei_exp.kie.extract import article, stages, unified
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.run import ExtractRequest, extract

_THINK = re.compile(r"\A\s*<think>.*?</think>\s*", re.DOTALL)  # as llm.parse_json
_FENCE = re.compile(r"```(?:json)?\s*")  # matched at a position: `\A` would only match at the string's start
_LITERAL = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null")


def json_spans(text: str) -> tuple[dict, set] | None:
    """The UTF-8 byte span of every scalar payload in a reply, by JSON path: a string's characters inside its quotes,
    a number's or literal's spelling; null has none. Also the paths a duplicate key makes ambiguous. None when the reply
    is not one JSON value inside the wrappers `llm.parse_json` removes."""
    offsets = [0]
    for character in text:
        offsets.append(offsets[-1] + len(character.encode()))
    spans, duplicates = {}, set()
    at = _THINK.match(text)
    i = at.end() if at else 0
    i = len(text) - len(text[i:].lstrip())
    fence = _FENCE.match(text, i)
    i = fence.end() if fence else i

    def blank(i):
        while i < len(text) and text[i] in " \t\r\n":
            i += 1
        return i

    def string(i):  # i at the opening quote; returns the index after the closing quote
        i += 1
        while text[i] != '"':
            i += 2 if text[i] == "\\" else 1
        return i + 1

    def value(i, path):
        i = blank(i)
        if text[i] == "{":
            i, keys = blank(i + 1), set()
            if text[i] == "}":
                return i + 1
            while True:
                end = string(i)
                key = json.loads(text[i:end])
                i = blank(end)
                if text[i] != ":":
                    raise ValueError("expected a colon")
                child = (*path, key)
                if key in keys:
                    duplicates.add(child)
                keys.add(key)
                i = blank(value(i + 1, child))
                if text[i] == "}":
                    return i + 1
                if text[i] != ",":
                    raise ValueError("expected a comma")
                i = blank(i + 1)
        if text[i] == "[":
            i, index = blank(i + 1), 0
            if text[i] == "]":
                return i + 1
            while True:
                i = blank(value(i, (*path, index)))
                index += 1
                if text[i] == "]":
                    return i + 1
                if text[i] != ",":
                    raise ValueError("expected a comma")
                i += 1
        if text[i] == '"':
            end = string(i)
            spans[path] = (offsets[i + 1], offsets[end - 1])
            return end
        literal = _LITERAL.match(text, i)
        if not literal:
            raise ValueError("not a JSON value")
        if literal.group() != "null":
            spans[path] = (offsets[i], offsets[literal.end()])
        return literal.end()

    try:
        end = blank(value(i, ()))
    except (IndexError, ValueError, json.JSONDecodeError):
        return None
    rest = text[end:].strip()
    return (spans, duplicates) if rest in ("", "```") else None


@dataclass(frozen=True)
class TokenScores:
    mean: float | None = None
    maximum: float | None = None
    margin: float | None = None
    reason: str | None = None


def token_scores(sidecar: dict, span: tuple[int, int]) -> TokenScores:
    """Chosen-token NLL and the largest top-two probability-margin doubt over overlapping tokens."""
    start, end = span
    position, total, weight = 0, 0.0, 0.0
    worst, margins = None, []
    for token in sidecar["tokens"][:sidecar["text_tokens"]]:
        size = len(token["bytes"])
        inside = max(0, min(position + size, end) - max(position, start))
        position += size
        if not inside:
            continue
        if token["logprob"] is None:
            return TokenScores(reason="null_logprob")
        nll = -token["logprob"]
        weight += inside / size
        total += inside / size * nll
        worst = nll if worst is None else max(worst, nll)
        alternatives = [a.get("logprob") for a in token.get("top") or []]
        if len(alternatives) < 2 or not all(isinstance(v, (float, int)) and math.isfinite(v) and v <= 0
                                            for v in alternatives):
            margins.append(None)
        else:
            first, second = sorted(alternatives, reverse=True)[:2]
            margins.append(1 - (math.exp(first) - math.exp(second)))
    if not weight:
        return TokenScores(reason="no_span")
    return TokenScores(total / weight, worst, max(margins) if None not in margins else None)


def token_doubts_pair(sidecar: dict, span: tuple[int, int]) -> tuple[float | None, float | None]:
    scores = token_scores(sidecar, span)
    return scores.mean, scores.maximum


def token_doubt(sidecar: dict, span: tuple[int, int]) -> float | None:
    """Mean negative log-probability of the emitted tokens over `span`, each token weighted by the share of its bytes
    inside it. shortcut: a token straddling two scalars counts for both; abstain on it if compact replies appear."""
    return token_doubts_pair(sidecar, span)[0]


def token_max_doubt(sidecar: dict, span: tuple[int, int]) -> float | None:
    """Maximum negative log-probability among emitted tokens overlapping `span`."""
    return token_doubts_pair(sidecar, span)[1]


def raw_path(raw, candidate, path) -> tuple | None:
    """The path in a reply's parsed JSON of the value at `path` in its conformed reading: `conform` drops null and
    blank members of primitive lists and non-objects of object lists, so list positions are mapped back; None when the
    reading changed the value (a coercion has no emitted tokens of its own)."""
    found = []
    for step in path:
        if isinstance(step, str):
            if not isinstance(raw, dict) or not isinstance(candidate, dict) or step not in raw:
                return None
            raw, candidate = raw[step], candidate[step]
            found.append(step)
        else:
            if not isinstance(raw, list) or not isinstance(candidate, list) or step >= len(candidate):
                return None
            objects = isinstance(candidate[step], dict)
            kept = [n for n, item in enumerate(raw) if (isinstance(item, dict) if objects else
                    item is not None and not (isinstance(item, str) and not item.strip()))]
            if len(kept) != len(candidate):
                return None
            raw, candidate = raw[kept[step]], candidate[step]
            found.append(kept[step])
    same = raw == candidate and type(raw) is type(candidate)
    return tuple(found) if same else None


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
                self.pending = {"answer": answer, "call": self.last if attempts and attempts[-1].ok else None}
            return answer, attempts

        def reading(answer, nodes):
            fields, issues = typed(answer, nodes)
            self.readings[id(fields)] = (fields, self.pending)  # the reading keeps its object alive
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
                result[(number, path)] = combine([self.found_doubt(each) for each in sources if each.value == value])
        for path, value in scalar_leaves(document):
            if any(isinstance(step, int) for step in path) and self.document.windows > 1:
                result[(None, path)] = combine([TokenScores(reason="several_windows")])  # window-local list positions
                continue
            # Only a window's candidates are assembled (`unified.document`); they are proposals by then.
            result[(None, path)] = combine([self.found_doubt(each) for each in self.document.found
                                            if each.kind == "proposed" and each.path == path and each.value == value])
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
        fields, pending = unit_reading
        if pending is None or pending["call"] is None:
            return TokenScores(reason="no_capture")
        raw = raw_path(pending["answer"], fields, candidate_path)
        if raw is None:
            return TokenScores(reason="coerced")
        return self.reply_doubt(pending["call"], raw)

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


def scalar_leaves(value, path=()):
    """Every populated scalar, booleans and zero included (`stages.leaves` skips booleans), null and '' excluded."""
    if isinstance(value, dict):
        for name, child in value.items():
            yield from scalar_leaves(child, (*path, name))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from scalar_leaves(child, (*path, index))
    elif value is not None and value != "":
        yield path, value


def replay(dataset: Path, cell: Path, tracer: Tracer, scope) -> dict:
    """Production's extraction of `cell`, every call answered from its capture, inside `scope` (a tracer context)."""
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
