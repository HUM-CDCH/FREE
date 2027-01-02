"""Strict vision reply parsing and printed-value checks for direct box Evidence."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from kei_exp.kie.extract.locate import date_printings
from kei_exp.kie.vision.protocol import ParsedRef

_JSON_WS = " \t\r\n"
_OPEN_FENCE = re.compile(r"^```(?:json)?[ \t]*(\r?\n)?", re.IGNORECASE)
_SOFT_HYPHEN_RE = re.compile(r"\u00ad")
_WS_RE = re.compile(r"\s+")
_PLAIN_NUMBER_RE = re.compile(r"^[+-]?(?:\d+[.,]?\d*|[.,]\d+)(?:e[+-]?\d+)?$", re.IGNORECASE | re.ASCII)
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")

_SIMPLE_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_\-]*$")
_PATH_TOKEN_RE = re.compile(
    r"""
    (?:\[(\d+)\])                              # [0]
    | (?:\["((?:\\.|[^"\\])*)"\])              # ["a.b"]
    | (?:\.?([A-Za-z0-9_\-]+))                 # .foo or foo
    """,
    re.VERBOSE,
)


@dataclass
class ParsedEnvelope:
    ok: bool
    data: Any
    refs: list[Any]
    more: bool = False
    cursor: str | None = None
    salvaged: bool = False
    error: str | None = None
    truncated_path: tuple[str, ...] | None = None
    unclosed_objects: tuple[tuple[str, ...], ...] = ()
    continues_prev: bool = False


def _strip_fences(raw: str, *, allow_unclosed: bool = False) -> tuple[str, bool]:
    text = (raw or "").lstrip(_JSON_WS)
    opening = _OPEN_FENCE.match(text)
    if opening:
        body = text[opening.end() :]
        trimmed = body.rstrip(_JSON_WS)
        if trimmed.endswith("```"):
            return trimmed[:-3].strip(_JSON_WS), True
        if allow_unclosed and opening[1]:
            return body, False
    return text, False


# The first token identifies the type even when a reply ends mid-value.
_METADATA_STARTS = {"refs": "[n", "more": "tfn", "cursor": '"n', "continues_prev": "tf"}
_ENVELOPE_KEYS = _METADATA_STARTS.keys() | {"data"}
_BASE_KEYS = _ENVELOPE_KEYS - {"continues_prev"}
_DATA_TYPES = {"object": dict, "array": list, "any": (dict, list)}
_JSON_SPACE = re.compile(r"[ \t\r\n]*")
_PARTIAL_NUMBER = re.compile(r"-|-?(?:0|[1-9][0-9]*)(?:\.|(?:\.[0-9]+)?[eE][+-]?)")
_PARTIAL_ESCAPE = re.compile(r"\\(?:u[0-9a-fA-F]{0,3})?\Z")


def _reject_constant(token: str) -> None:
    raise ValueError(f"Non-finite JSON constant forbidden: {token}")


_DECODER = json.JSONDecoder(parse_float=Decimal, parse_constant=_reject_constant)


def _check_open_string(raw: str, keys: set[str] | None) -> None:
    """Check that the string can still end legally. Never return a guessed value."""
    escape = ""
    try:
        prefix = json.loads(raw + '"')
    except json.JSONDecodeError:
        # Only the last escape may be incomplete. Decode all earlier text strictly.
        tail = _PARTIAL_ESCAPE.search(raw)
        if not tail:
            raise
        prefix = json.loads(raw[: tail.start()] + '"')
        escape = tail[0].lower()

    if keys is not None:
        # Envelope keys are ASCII. A pending escape must encode the exact next letter.
        for key in keys:
            if key.startswith(prefix):
                rest = key[len(prefix) :]
                if not escape or (rest and rf"\u{ord(rest[0]):04x}".startswith(escape)):
                    return
        raise ValueError("Invalid envelope key prefix")

    if prefix and "\ud800" <= prefix[-1] <= "\udbff":
        # A high surrogate can only continue with a low surrogate escape.
        n = len(escape)
        if not r"\udc00"[:n] <= escape <= r"\udfff"[:n]:
            raise ValueError("Invalid surrogate pair prefix")
        prefix = prefix[:-1]
    elif re.match(r"\\ud[c-f]", escape):
        raise ValueError("Unexpected low surrogate prefix")
    if _SURROGATE_RE.search(prefix) or _SURROGATE_RE.search(raw):
        raise ValueError("Unpaired surrogate in JSON string")


@dataclass
class _Truncated(Exception):
    """Only a legal end-of-input prefix can carry completed values up the stack."""

    partial: dict[str, Any] | list[Any] | None = None
    path: tuple[str, ...] = ()
    open_objects: int = 0


class _Reader:
    """Read each container once. Syntax errors always abort the entire reply."""

    def __init__(self, text: str):
        self.text = text
        self.pos = 0

    def peek(self) -> str:
        self.pos = _JSON_SPACE.match(self.text, self.pos).end()
        if self.pos == len(self.text):
            raise _Truncated
        return self.text[self.pos]

    def take(self, token: str) -> bool:
        if self.peek() != token:
            return False
        self.pos += 1
        return True

    def expect(self, token: str) -> None:
        if not self.take(token):
            raise ValueError(f"Expected {token!r} at position {self.pos}")

    def scalar(self, keys: set[str] | None = None) -> Any:
        start = self.pos
        if _PARTIAL_NUMBER.fullmatch(self.text, start):
            raise _Truncated
        try:
            value, self.pos = _DECODER.raw_decode(self.text, start)
        except json.JSONDecodeError:
            tail = self.text[start:]
            if tail.startswith('"'):
                _check_open_string(tail, keys)
            elif not any(literal.startswith(tail) for literal in ("true", "false", "null")):
                raise
            raise _Truncated from None
        # Decimal can return NaN on exponent overflow when its context disables traps.
        if isinstance(value, Decimal) and not value.is_finite():
            raise ValueError("Non-finite decimal")
        if isinstance(value, str) and _SURROGATE_RE.search(value):
            raise ValueError("Unpaired surrogate in JSON string")
        return value

    def value(self, *, metadata: bool = False) -> Any:
        if self.take("{"):
            return self.object()
        if self.take("["):
            return self.array()
        value = self.scalar()
        if not metadata:
            # Even a syntactically complete scalar at EOF may be a cut number.
            # Only a delimiter commits a scalar in data or an array.
            self.peek()
        return value

    def array(self) -> list[Any]:
        items = []
        try:
            if self.take("]"):
                return items
            while True:
                items.append(self.value())
                if self.take("]"):
                    return items
                self.expect(",")
        except _Truncated:
            # Discard the whole unfinished item, including its continuation path.
            raise _Truncated(items) from None

    def key(self, fields: dict[str, Any], *, envelope: bool) -> str:
        if self.peek() != '"':
            raise ValueError("Expected a JSON object key")
        remaining = _ENVELOPE_KEYS - fields.keys() if envelope else None
        key = self.scalar(remaining)
        if key in fields:
            raise ValueError(f"Duplicate JSON object key: {key!r}")
        if envelope and key not in _ENVELOPE_KEYS:
            raise ValueError(f"Unexpected envelope key: {key!r}")
        return key

    def object(self, *, envelope: bool = False) -> dict[str, Any]:
        fields = {}
        key = None
        try:
            if self.take("}"):
                return fields
            while True:
                key = self.key(fields, envelope=envelope)
                self.expect(":")
                if envelope and key != "data" and self.peek() not in _METADATA_STARTS[key]:
                    raise ValueError(f"Invalid envelope {key!r} type")
                fields[key] = self.value(metadata=envelope)
                key = None
                if self.take("}"):
                    return fields
                self.expect(",")
                # Optional join metadata alone cannot justify a dangling comma.
                if envelope and _BASE_KEYS <= fields.keys() and _JSON_SPACE.fullmatch(self.text, self.pos):
                    raise ValueError("Dangling comma after envelope")
        except _Truncated as cut:
            if key is not None:
                if cut.partial:
                    fields[key] = cut.partial
                cut.path = (key, *cut.path)
            cut.partial = fields
            cut.open_objects += 1
            raise


def parse_model_reply(
    raw: str,
    *,
    expected_root: str = "object",
    finish: str | None = None,
) -> ParsedEnvelope:
    """Parse strict JSON with exact decimals. Recover closed values only on a length cut."""
    if finish not in (None, "stop", "length"):
        return ParsedEnvelope(ok=False, data=None, refs=[], error="Unsupported completion status")
    text, closed_fence = _strip_fences(raw, allow_unclosed=finish == "length")
    if not text.strip(_JSON_WS):
        return ParsedEnvelope(ok=False, data=None, refs=[], error="Empty model reply")

    data_type = _DATA_TYPES.get(expected_root, ())
    reader = _Reader(text)
    salvaged = False
    truncated_path = None
    unclosed_objects = ()
    try:
        reader.expect("{")
        fields = reader.object(envelope=True)
        if text[reader.pos :].strip(_JSON_WS):
            raise ValueError("Trailing text after envelope")
    except _Truncated as cut:
        fields = cut.partial
        if finish != "length" or closed_fence or not isinstance(fields, dict):
            return ParsedEnvelope(ok=False, data=None, refs=[], error="Incomplete model reply")
        if not fields.get("data") or not isinstance(fields["data"], data_type):
            return ParsedEnvelope(ok=False, data=None, refs=[], error="No completed data in truncated reply")
        salvaged = True
        if cut.path[:1] == ("data",):
            if expected_root == "any":
                return ParsedEnvelope(ok=False, data=None, refs=[], error="Incomplete data without a declared root")
            path = cut.path[1:]
            truncated_path = path or None
            # Exclude the outer envelope. Object paths stop at the first open array.
            unclosed_objects = tuple(path[:i] for i in range(cut.open_objects - 1))
    except (ValueError, InvalidOperation, RecursionError) as exc:
        # A duplicate or unexpected key can itself contain a document excerpt.
        return ParsedEnvelope(ok=False, data=None, refs=[], error=f"Invalid JSON ({type(exc).__name__})")

    if "data" not in fields:
        return ParsedEnvelope(ok=False, data=None, refs=[], error="Envelope missing required 'data' key")
    data = fields["data"]
    cursor = fields.get("cursor")
    if cursor and salvaged:
        cursor = cursor.strip()
    valid = isinstance(data, data_type)
    return ParsedEnvelope(
        ok=valid,
        data=data if valid else None,
        refs=fields.get("refs") or [],
        more=salvaged or bool(fields.get("more")),
        cursor=cursor if cursor and cursor.strip() else None,
        salvaged=salvaged,
        error=None if valid else f"Envelope 'data' expected {expected_root}, got {type(data).__name__}",
        truncated_path=truncated_path,
        unclosed_objects=unclosed_objects,
        continues_prev=valid and not salvaged and fields.get("continues_prev", False),
    )


def echoes_image(text: str, images=(), parts=()) -> bool:
    """Check even unfinished JSON strings before saving or returning a provider response."""
    # Decode escaped URI characters without depending on the envelope being valid.
    if "\\" in text:
        text = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1], 16)), text).replace(r"\/", "/")
    # A provider may wrap the encoded bytes with literal or JSON-escaped whitespace.
    text = re.sub(r"\s+|\\[rntf]", "", text)
    if re.search(r"data:image/[\w.+-]+;base64,", text, re.I):
        return True
    prefixes = [base64.b64encode(raw[:48]).decode("ascii") for _, raw in images]
    for part in parts:
        if part.get("type") == "image_url":
            prefixes.append(part["image_url"]["url"].partition(",")[2][:64])
    return any(prefix and prefix in text for prefix in prefixes)


def usage_error(used, sent, counted, reserve):
    if type(used) is not int or not 0 < used <= counted:
        return "input usage outside the reserved upper bound"
    if type(sent) is not int or not 0 <= sent <= reserve:
        return "output usage outside the reserved reply budget"
    return None


def _valid_data(value, spec, *, partial=False, item=False):
    """Check just the types emitted by target_data_schema, including premise wrappers."""
    types = spec["type"]
    if value is None:
        return not item and "null" in types
    kind = types if isinstance(types, str) else types[0]
    if kind == "object":
        fields = spec["properties"]
        return (isinstance(value, dict) and value.keys() <= fields.keys()
                and (partial or value.keys() >= fields.keys())
                and all(_valid_data(v, fields[k], partial=partial) for k, v in value.items()))
    if kind == "array":
        # A continuation can finish a field but never the inside of a returned item.
        return (isinstance(value, list) and len(value) <= spec.get("maxItems", len(value))
                and all(_valid_data(v, spec["items"], item=True) for v in value))
    if kind == "boolean":
        return type(value) is bool
    if kind == "string":
        return (isinstance(value, str) and "\0" not in value and (not item or bool(value.strip()))
                and ("enum" not in spec or value in spec["enum"]))
    if kind not in ("integer", "number") or type(value) not in (int, Decimal):
        return False
    if type(value) is int or value == value.to_integral_value():
        return -(2**53 - 1) <= value <= 2**53 - 1
    return kind == "number" and Decimal(str(float(value))) == value


def join_field_path(parent: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{parent}[{key}]"
    if _SIMPLE_KEY_RE.fullmatch(key):
        return f"{parent}.{key}" if parent else key
    escaped = key.replace("\\", "\\\\").replace('"', '\\"')
    return f'{parent}["{escaped}"]'


def format_field_path(path) -> str:
    out = ""
    for step in path:
        out = join_field_path(out, step)
    return out or "data"


def parse_field_path(field_path: str) -> list[str | int] | None:
    if not field_path:
        return []
    tokens: list[str | int] = []
    pos = 0
    n = len(field_path)
    while pos < n:
        match = _PATH_TOKEN_RE.match(field_path, pos)
        if not match:
            return None
        if match.group(1) is not None:
            raw_idx = match.group(1)
            if len(raw_idx) > 9:
                return None
            tokens.append(int(raw_idx))
        elif match.group(2) is not None:
            tokens.append(match.group(2).replace('\\"', '"').replace("\\\\", "\\"))
        elif match.group(3) is not None:
            tokens.append(match.group(3))
        pos = match.end()
    return tokens


def parse_refs(raw_refs: Any, num_pages: int | None, *, window=None) -> dict[str, ParsedRef]:
    """Normalize raw envelope `refs` into path -> ParsedRef.

    Accepts [path, page], [path, page, line], [path, page, l_start, l_end] (and dict equivalents).
    Model-drawn 0..1000 boxes are explicitly dropped to page-only references.
    """
    if not isinstance(raw_refs, list):
        return {}
    # A model may repeat the path for a continuation or a running header. Prefer
    # a precise line anchor, then the earliest printing, regardless of reply order.
    def rank(ref):
        lines = ref.line_span
        return (lines is None, lines[1] - lines[0] if lines else 0, ref.page, lines[0] if lines else 0)

    out: dict[str, ParsedRef] = {}
    for entry in raw_refs:
        parsed = _parse_single_ref(entry, num_pages)
        if parsed is None or (window is not None and parsed.page not in window):
            continue
        if parsed.line_span and (parsed.line_span[0] < 1 or
                                 (window is not None and parsed.line_span[1] > window[parsed.page])):
            parsed = ParsedRef(path=parsed.path, page=parsed.page, line_span=None)
        if parsed.path not in out or rank(parsed) < rank(out[parsed.path]):
            out[parsed.path] = parsed
    return out


def _parse_single_ref(entry: Any, num_pages: int | None) -> ParsedRef | None:
    path: str | None = None
    page: int | None = None
    line_span: tuple[int, int] | None = None

    if isinstance(entry, (list, tuple)) and len(entry) >= 2:
        if not isinstance(entry[0], str) or not isinstance(entry[1], int) or isinstance(entry[1], bool):
            return None
        path = entry[0].strip()
        page = entry[1]
        if len(entry) == 3 and isinstance(entry[2], int) and not isinstance(entry[2], bool):
            line_span = (entry[2], entry[2])
        elif len(entry) == 4 and all(isinstance(x, int) and not isinstance(x, bool) for x in entry[2:4]):
            a, b = int(entry[2]), int(entry[3])
            line_span = (min(a, b), max(a, b))
        # Length-6 VLM 0..1000 box entries intentionally downgrade to page-only (line_span=None).
    elif isinstance(entry, dict):
        p_raw = entry.get("path") or entry.get("field_path")
        pg_raw = entry.get("p") if "p" in entry else entry.get("page")
        if not isinstance(p_raw, str) or not isinstance(pg_raw, int) or isinstance(pg_raw, bool):
            return None
        path = p_raw.strip()
        page = pg_raw
        l_raw = entry.get("l") or entry.get("lines")
        if isinstance(l_raw, int) and not isinstance(l_raw, bool):
            line_span = (l_raw, l_raw)
        elif isinstance(l_raw, (list, tuple)) and len(l_raw) == 2:
            if all(isinstance(x, int) and not isinstance(x, bool) for x in l_raw):
                line_span = (min(l_raw[0], l_raw[1]), max(l_raw[0], l_raw[1]))

    if not path or page is None or page < 1 or (num_pages is not None and page > num_pages):
        return None
    steps = parse_field_path(path)
    if not steps:
        return None
    return ParsedRef(path=format_field_path(steps), page=page, line_span=line_span)


def effective_ref(refs, key, inherited):
    """A page-only restatement cannot erase the inherited line on that page."""
    ref = refs.get(key)
    if not ref or (inherited and ref.page == inherited.page and not ref.line_span):
        return inherited
    return ref


def reference_positions(data, refs, path=""):
    """Only citations inherited or given to actual values can distinguish occurrences."""
    positions = {}

    def visit(value, key, inherited):
        ref = effective_ref(refs, key, inherited)
        if isinstance(value, (dict, list)):
            for step, child in (value.items() if isinstance(value, dict) else enumerate(value)):
                visit(child, join_field_path(key, step), ref)
        elif value is not None and ref:
            positions[key] = (ref.page, ref.line_span)

    # A row scope or prefix check can start below a cited list or object.
    parent, key = None, ""
    for step in (parse_field_path(path) or [])[:-1]:
        key = join_field_path(key, step)
        parent = effective_ref(refs, key, parent)
    visit(data, path, parent)
    return positions


def continuation_digest(env: ParsedEnvelope, window, *, catalog: bool) -> str:
    """A repeated batch of Catalog rows cannot advance by changing document metadata."""
    data = {"records": env.data["records"]} if catalog and env.data.get("records") else env.data
    refs = parse_refs(env.refs, None, window=window)
    positions = reference_positions(data, refs)
    if window and len(window) == 1:  # A page-only citation is implicit on a single page.
        positions = {key: pos for key, pos in positions.items() if pos[1] is not None}
    payload = json.dumps([to_json_number(data), positions], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


def has_value(value) -> bool:
    if isinstance(value, dict):
        return any(has_value(v) for v in value.values())
    if isinstance(value, list):
        return any(has_value(v) for v in value)
    return value is not None and (not isinstance(value, str) or bool(value.strip()))


def checkpoint_text(text, finish, stage, schema, page_count, policy=None):
    """Return a replayable reply, an empty split marker, or None for a retryable failure."""
    policy = policy or {}
    independent = stage == "verification" or policy.get("synthesis")
    # A blind check inherits the continuation's policy. It must still give
    # whole items and answer unread fields, but need not repeat old metadata.
    if policy.get("prior") and not policy.get("lineLimits"):
        return None
    continuation = stage == "continue" or (stage == "verification" and bool(policy.get("prior")))
    if finish == "length" and page_count > 1 and stage == "extract" and not independent:
        return ""  # Both halves will be read afresh. Never persist discarded text.
    env = parse_model_reply(text, expected_root="object", finish=finish)
    if not env.ok or (independent and (finish == "length" or env.more)):
        return None
    catalog = "continues_prev" in schema["properties"]
    data = env.data
    if catalog:
        if "records" not in data or (env.more and not has_value(data)):
            return None
    elif not data and (stage != "continue" or env.more):
        return None
    target = schema["properties"]["data"]
    if not _valid_data(data, target, partial=env.more or continuation):
        return None
    if catalog and not all(has_value(row) for row in data["records"]):
        return None

    def answered(path):
        parent = data
        for key in path:
            if parent is None:
                return True  # An explicit null parent answers the whole subtree.
            if not isinstance(parent, dict) or key not in parent:
                return False
            parent = parent[key]
        return tuple(path) not in env.unclosed_objects

    missing = policy.get("missing", ())
    if not env.more:
        return text if all(map(answered, missing)) else None
    if policy.get("prior"):
        window = {int(p): count for p, count in policy["lineLimits"].items()}
        if continuation_digest(env, window, catalog=catalog) in policy["prior"]:
            return None

    def advances(value, spec, path=()):
        if isinstance(value, dict):
            return any(advances(v, spec["properties"][k], (*path, k)) for k, v in value.items())
        # Records and nullable field arrays count occurrences. Internal source IDs do not.
        if isinstance(value, list) and value and (path == ("records",) or "null" in spec["type"]):
            return True
        return stage != "continue" and path not in env.unclosed_objects and path != env.truncated_path

    # A new cursor or repeated metadata alone cannot move the reader forward.
    return text if any(map(answered, missing)) or advances(data, target) else None


def _strip_line_hyphens(text: str) -> str:
    return re.sub(
        r"-\s*\n\s*(\w)",
        lambda m: m.group(1) if m.group(1).islower() else m.group(0),
        text,
        flags=re.UNICODE,
    )


def _clean_text(s: str) -> str:
    norm = unicodedata.normalize("NFKC", s)
    norm = _SOFT_HYPHEN_RE.sub("", norm)
    norm = _strip_line_hyphens(norm)
    return _WS_RE.sub(" ", norm).strip().lower()


def printed_matches(value: Any, raw_text: str, *, field_type: str | None = None) -> bool:
    """Mirror `apps/desktop/src/citations.ts:printed()` verbatim.

    Used to decide `support='literal'` vs `'supporting'` on grounded `BoxLink`s so Desktop
    `verifyBox` accepts every emitted link without rejecting normalized currency/thousands/short dates.
    """
    if value is None or not isinstance(raw_text, str) or not raw_text.strip():
        return False
    if field_type == "date" and isinstance(value, str) and (pattern := date_printings(value, flags=re.ASCII)):
        return bool(pattern.fullmatch(raw_text))
    if isinstance(value, bool):
        return _clean_text("true" if value else "false") == _clean_text(raw_text)
    if isinstance(value, (int, float, Decimal)):
        number = _clean_text(raw_text).replace("\u2212", "-")
        number = re.sub(r"[\s'’]", "", number)
        if not _PLAIN_NUMBER_RE.match(number):
            return False
        try:
            parsed = Decimal(number.replace(",", "."))
            target = value if isinstance(value, Decimal) else Decimal(str(value))
            return parsed == target
        except InvalidOperation:
            return False
    return _clean_text(str(value)) == _clean_text(raw_text)


def to_json_number(value: Any) -> Any:
    """Recursively convert Decimal values back to clean JSON int/float without altering other types."""
    if isinstance(value, Decimal):
        if value.is_finite() and value.adjusted() <= 308 and value == value.to_integral_value():
            return int(value)
        return float(value)
    if isinstance(value, dict):
        return {k: to_json_number(v) for k, v in value.items()}
    if isinstance(value, list):
        return [to_json_number(v) for v in value]
    return value
