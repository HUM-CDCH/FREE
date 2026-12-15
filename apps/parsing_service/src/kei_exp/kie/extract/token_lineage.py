"""Token probabilities for the exact emitted bytes of scalar payloads in captured extraction replies."""
from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import sys
import zlib
from bisect import bisect_right
from dataclasses import asdict, dataclass

_THINK = re.compile(r"\A\s*<think>.*?</think>\s*", re.DOTALL)  # also scan older captures' envelope whitespace
_FENCE = re.compile(r"```(?:json)?\s*")  # matched at a position: `\A` would only match at the string's start
_LITERAL = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null")


def json_spans(text: str) -> tuple[dict, set] | None:
    """The UTF-8 byte span of every scalar payload in a reply, by JSON path: a string's characters inside its quotes,
    a number's or literal's spelling; null has none. Also the paths a duplicate key makes ambiguous. None when the
    scanner cannot locate the spans. `llm.parse_json` decides whether extraction accepts the captured reply."""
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
                key = json.loads(text[i:end], strict=False)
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


def _valid_logprob(value):
    try:
        return type(value) in (float, int) and math.isfinite(value) and value <= 0
    except OverflowError:
        return False


def token_scores(sidecar: dict, span: tuple[int, int]) -> TokenScores:
    """Chosen-token NLL and the largest top-two probability-margin doubt over overlapping tokens."""
    start, end = span
    position, total, weight = 0, 0.0, 0.0
    tokens = sidecar["tokens"][:sidecar["text_tokens"]]
    count = len(tokens)
    scale, safe_nll = 1.0, sys.float_info.max / (count + 1)
    worst, margins = None, []
    for token in tokens:
        size = len(token["bytes"])
        inside = max(0, min(position + size, end) - max(position, start))
        position += size
        if not inside:
            continue
        if not _valid_logprob(token["logprob"]):
            return TokenScores(reason="null_logprob")
        nll = -token["logprob"]
        if scale == 1.0 and nll > safe_nll:
            # Only an extreme NLL needs rescaling. Use a power of two larger than the token count.
            scale = 1 << count.bit_length()
            total /= scale
        share = inside / size
        weight += share
        total += share * (nll / scale)
        worst = nll if worst is None else max(worst, nll)
        alternatives = [a.get("logprob") for a in token.get("top") or []]
        if len(alternatives) < 2 or not all(_valid_logprob(v) for v in alternatives):
            margins.append(None)
        else:
            first, second = sorted(alternatives, reverse=True)[:2]
            margins.append(1 - (math.exp(first) - math.exp(second)))
    if not weight:
        return TokenScores(reason="no_span")
    mean = min(total / weight, worst / scale) * scale
    if not math.isfinite(mean) or not math.isfinite(worst):
        return TokenScores(reason="null_logprob")
    return TokenScores(mean, worst, max(margins) if None not in margins else None)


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
    return _raw_path(raw, candidate, path, {})


def _raw_path(raw, candidate, path, list_indices) -> tuple | None:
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
            key = (id(raw), objects)
            if key not in list_indices:
                if objects:
                    list_indices[key] = [n for n, item in enumerate(raw) if isinstance(item, dict)]
                else:
                    list_indices[key] = [n for n, item in enumerate(raw)
                                         if item is not None and not (isinstance(item, str) and not item.strip())]
            kept = list_indices[key]
            if len(kept) != len(candidate):
                return None
            raw, candidate = raw[kept[step]], candidate[step]
            found.append(kept[step])
    same = raw == candidate and type(raw) is type(candidate)
    return tuple(found) if same else None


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


# Only this model checkpoint has a registered review threshold, so only its captures request top alternatives.
MODEL = "nvidia/Qwen3.8-27B-NVFP4"
STAGES = ("document", "record", "entry")


def capability(provider):
    if provider["adapter"] == "instruct" and provider["model"] == MODEL:
        return {"version": 1, "model": MODEL, "topLogprobs": 5}
    return None


def capture_scores(text, content):
    """Compact per-payload scores from one response. Bytes must spell its content up to a token boundary.
    Index token ends once; measuring all payloads costs linear time in their overlapping tokens."""
    encoded = text.encode("utf-8")
    if not isinstance(content, list):
        return {"version": 1, "reason": "no_logprobs"}
    tokens, ends, position = [], [], 0
    for token in content:
        if position == len(encoded):
            break  # stop tokens omitted from message.content
        data = token.get("bytes") if isinstance(token, dict) else None
        if not isinstance(data, list) or not data or any(type(v) is not int or not 0 <= v <= 255 for v in data):
            return {"version": 1, "reason": "unspelled"}
        if not encoded.startswith(bytes(data), position):
            return {"version": 1, "reason": "unspelled"}
        position += len(data)
        probability = token.get("logprob")
        alternatives = token.get("top_logprobs")
        top = [a for a in alternatives if isinstance(a, dict)] if isinstance(alternatives, list) else []
        tokens.append({"bytes": data, "logprob": probability if _valid_logprob(probability) else None, "top": top})
        ends.append(position)
    if position != len(encoded):
        return {"version": 1, "reason": "unspelled"}
    parsed = json_spans(text)
    if parsed is None:
        return {"version": 1, "reason": "unparsed"}
    spans, duplicates = parsed
    rows = []
    for path, (start, end) in spans.items():
        if any(path[:len(duplicate)] == duplicate for duplicate in duplicates):
            score = TokenScores(reason="duplicate_key")
        else:
            first = bisect_right(ends, start)
            offset = ends[first - 1] if first else 0
            covered = tokens[first:bisect_right(ends, end - 1) + 1]
            score = token_scores({"tokens": covered, "text_tokens": len(covered)}, (start - offset, end - offset))
        # The coordinator replaces NUL and surrogate code points in stored strings, including object keys.
        # Bind the raw path and typed scalar before storage, so a transformed value can only abstain.
        literal = encoded[start:end]
        if encoded[start-1:start] == b'"':
            literal = b'"' + literal + b'"'
        try:
            binding = source_digest([list(path), json.loads(literal, strict=False)])
        except (ValueError, UnicodeDecodeError):
            binding = None
        rows.append({"path": list(path), "binding": binding, **asdict(score)})
    return {"version": 1, "rows": rows}


class CapturedAnswer(dict):
    """An ordinary parsed JSON object plus its checkpoint's immutable scalar lineage (never part of the JSON)."""

    def __init__(self, answer, capture_id, scores, input_digest=None):
        super().__init__(answer)
        self.capture_id = capture_id
        self.input_digest = input_digest
        self.response_digest = scores.get("responseDigest")
        self.reason = scores.get("reason")
        self.bindings = {tuple(row["path"]): row["binding"] for row in scores.get("rows", ())}
        self.scores = {tuple(row["path"]): TokenScores(**{k: row[k] for k in ("mean", "maximum", "margin", "reason")})
                       for row in scores.get("rows", ())}

    def source(self, path, value):
        result = None
        if path is not None:
            raw = self
            for step in path:
                if ((isinstance(raw, dict) and step in raw) or
                        (isinstance(raw, list) and type(step) is int and 0 <= step < len(raw))):
                    raw = raw[step]
                else:
                    break
            else:
                if type(raw) is type(value) and raw == value:
                    result = self.scores.get(tuple(path), TokenScores(reason=self.reason or "no_span"))
                    if tuple(path) in self.scores and self.bindings[tuple(path)] != source_digest([list(path), raw]):
                        result = TokenScores(reason="coerced")
        return {"captureId": self.capture_id, "inputDigest": self.input_digest, "responseDigest": self.response_digest, "path": list(path) if path is not None else None,
                **asdict(result or TokenScores(reason="coerced"))}


def checkpoint_answer(capture):
    output = capture["checkpoint"]["output"]
    parsed, scores = output["parsed"], output.get("tokenLogprobs")
    if isinstance(parsed, dict) and scores and scores.get("version") == 1:
        return CapturedAnswer(parsed, capture["id"], scores, capture["checkpoint"].get("inputDigest"))
    return parsed


class Reading(dict):
    """Conformed (or merged) field reading, with sources indexed by its own paths."""

    def __init__(self, fields, sources):
        super().__init__(fields)
        self.sources = sources


def conformed_reading(answer, fields):
    if not isinstance(answer, CapturedAnswer):
        return fields
    list_indices = {}
    return Reading(fields, {path: [answer.source(_raw_path(answer, fields, path, list_indices), value)]
                            for path, value in scalar_leaves(fields)})


def contributor_binding(raw, value) -> str | None:
    """An exact scalar binding scores. A different numeric representation contributes an abstention."""
    from kei_exp.kie.extract.contexts import scalar_key
    if scalar_key(raw) != scalar_key(value):
        return "no_origin"
    return None if type(raw) is type(value) else "coerced"


def contributor_sources(raw, value, sources):
    reason = contributor_binding(raw, value)
    if reason == "no_origin":
        return []
    if reason:
        return [{**source, "reason": reason} for source in sources or [{}]]
    return sources or [{"reason": "no_origin"}]


def merged_reading(candidates, fields, origins):
    if not any(isinstance(candidate, Reading) for candidate in candidates):
        return fields
    final = dict(scalar_leaves(fields))
    sources = {}
    for origin in origins:
        path = tuple(origin["path"])
        value = final.get(path)
        readings = []
        for source in origin["sources"]:
            reading, local = candidates[source["unit"]], tuple(source["path"])
            raw = reading
            for step in local:
                raw = raw[step]
            found = reading.sources.get(local) if isinstance(reading, Reading) else None
            readings.extend(contributor_sources(raw, value, found) or [{"reason": "no_origin"}])
        if readings:
            sources[path] = readings
    return Reading(fields, sources)


def canonical(value):
    # ASCII escaping also gives lone surrogates in a provider reply a deterministic representation.
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode()


def source_digest(sources):
    return hashlib.sha256(canonical(sources)).hexdigest()


def capture_evidence(text, logprobs):
    """Keep the source bytes and all returned alternatives for offline replay in the immutable capture checkpoint."""
    content = logprobs.get("content") if isinstance(logprobs, dict) else None
    evidence = canonical([text, content])
    try:
        scores = capture_scores(text, content)
    except (UnicodeError, OverflowError, RecursionError):
        # Captures also retain raw replies that the extractor rejects.
        scores = {"version": 1, "reason": "unparsed"}
    return {**scores, "responseDigest": hashlib.sha256(evidence).hexdigest(),
            "zlibBase64": base64.b64encode(zlib.compress(evidence)).decode("ascii")}


def signal_row(path, value, sources):
    reason = min((s["reason"] for s in sources if s.get("reason")), default=None) if sources else "no_origin"
    origins = [{k: s[k] for k in ("captureId", "inputDigest", "responseDigest", "path")}
               for s in sources if s.get("captureId")]
    return {"path": list(path), "modelValue": value, "inputDigest": source_digest(origins),
            "score": max(s["mean"] for s in sources) if not reason else None,
            "maxNll": max(s["maximum"] for s in sources) if not reason else None,
            "margin": (max(s["margin"] for s in sources)
                       if not reason and all(s.get("margin") is not None for s in sources) else None),
            "reason": reason,
            "sources": origins}


def reading_rows(fields, record):
    if not isinstance(fields, Reading):
        return []
    return [signal_row(("records", record, *path), value, fields.sources.get(path, ()))
            for path, value in scalar_leaves(fields)]
