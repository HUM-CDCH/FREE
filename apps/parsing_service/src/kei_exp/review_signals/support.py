"""Treat linked Evidence as a premise and the saved scalar as a claim for review."""
from __future__ import annotations

import logging
from collections import defaultdict
from functools import lru_cache
from hashlib import sha256
from json import dumps
from math import isfinite

from kei_exp.canonical import canonical_json
from kei_exp.kie.passages import Evidence
from kei_exp.review_signals.assessment import occurrences

logger = logging.getLogger(__name__)

MODEL = "MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7"
REVISION = "b5113eb38ab63efdd7f280f8c144ea8b13f978ce"
THRESHOLD = 0.5
MODEL_IDENTITY = {"model": MODEL, "revision": REVISION, "policy": "cited-entailment-v1", "threshold": str(THRESHOLD)}
TOKEN_LIMIT = 512
BATCH_SIZE = 16


class ModelUnavailable(Exception):
    pass


@lru_cache(maxsize=1)
def _load():
    from safetensors import SafetensorError
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    options = {"revision": REVISION, "local_files_only": True, "trust_remote_code": False}
    try:
        tokenizer = AutoTokenizer.from_pretrained(MODEL, **options)
        model = AutoModelForSequenceClassification.from_pretrained(MODEL, use_safetensors=True, **options).eval()
        label = next(index for index, name in model.config.id2label.items() if name.casefold() == "entailment")
    except (OSError, ValueError, RuntimeError, SafetensorError, StopIteration) as exc:
        raise ModelUnavailable from exc
    return tokenizer, model, label


def _scores(pairs):
    """Yield entailment probabilities in order; None means the pair exceeds the token limit."""
    import torch

    tokenizer, model, entailment = _load()
    for start in range(0, len(pairs), BATCH_SIZE):
        chunk = pairs[start:start + BATCH_SIZE]
        encoded = tokenizer([premise for premise, _ in chunk], [claim for _, claim in chunk],
                            truncation=True, max_length=TOKEN_LIMIT + 1, return_attention_mask=False)
        fitting = [i for i, ids in enumerate(encoded["input_ids"]) if len(ids) <= TOKEN_LIMIT]
        scores = [None] * len(chunk)
        if fitting:
            batch = tokenizer.pad([{key: items[i] for key, items in encoded.items()} for i in fitting],
                                  padding=True, return_tensors="pt")
            with torch.inference_mode():
                probabilities = model(**batch).logits.float().softmax(-1)[:, entailment].tolist()
            for i, probability in zip(fitting, probabilities, strict=True):
                scores[i] = probability
        yield from scores


def _text(span, passages):
    passage = passages.get(span["segment"])
    if passage is None or not 0 <= span["start"] < span["end"] <= len(passage.text):
        return None
    return passage.text[span["start"]:span["end"]]


def _premise(link, passages):
    passage = passages.get(link["segment"])
    if passage is None:
        return None
    cited = link.get("spans") or (link.get("location") or {}).get("spans")
    cell_id = link.get("cell")
    table = passage.table
    cell = None
    if cell_id:
        cell = next((cell for cell in table.cells if cell.cell_id == cell_id), None) if table else None
        if cell is None:
            return None
        # Keep the header and row that give the cited cell its meaning.
        cells = sorted(table.cells, key=lambda each: (each.row, each.column))
        rows = defaultdict(list)
        for each in cells:
            if each.role == "column_header" or each.row <= cell.row < each.row + each.rowspan:
                rows[each.row].append(each.text)
        table_text = ["\t".join(row) for row in rows.values()]
    else:
        table_text = []
    if not cited:
        cited = [{"segment": passage.id, "start": cell.start if cell else 0,
                  "end": cell.end if cell else len(passage.text)}]
    if any(_text(span, passages) is None for span in cited):
        return None
    context = link.get("context") or []
    if not context and not cell:
        # A precise value mark can be only a number. Its canonical passage carries the claim it belongs to.
        return "\n".join(dict.fromkeys(passages[span["segment"]].text for span in cited)) or None
    spans = [*context, *(span for span in cited if not any(
        each["segment"] == span["segment"] and each["start"] <= span["start"] and span["end"] <= each["end"]
        for each in context))]
    texts = [_text(span, passages) for span in spans]
    if None in texts:
        return None
    return "\n".join(dict.fromkeys(text for text in [*table_text, *texts] if text.strip())) or None


def _claim(path, value):
    names = [part.replace("_", " ") for part in path if isinstance(part, str)]
    field = " ".join(names[-2:])
    reading = value if isinstance(value, str) else dumps(value, allow_nan=False)
    verb = "includes" if isinstance(path[-1], int) else "is"
    return f"The {field} {verb} {reading}."


def assess_support(values, evidence: Evidence | None, *, score=_scores):
    """Return protocol 1 checks keyed by saved value ID, with one judgment per populated scalar."""
    by_id = {value["id"]: value for value in values if value["processing"] == "saved"
             and value["node"].get("valueSource") != "source-filename"}
    passages = {passage.id: passage for passage in evidence.passages} if evidence else {}
    links = defaultdict(list)
    for value in by_id.values():
        for entry in value["evidence"]:
            link = entry["producer"]
            links[value["id"], tuple(link["path"])].append(link)

    checks = {}
    pending = []
    pairs = {}
    for scalar in occurrences(by_id.values()):
        value = by_id[scalar.value_id]
        check = checks.setdefault(scalar.value_id, {"protocol": 1, "model": dict(MODEL_IDENTITY), "judgments": []})
        judgment = {"path": list(scalar.path), "status": "no_evidence", "label": None}
        check["judgments"].append(judgment)
        linked = links[scalar.value_id, scalar.path]
        if not linked:
            continue
        judgment["status"] = "unavailable"
        if not passages:
            continue
        premises = list(dict.fromkeys(_premise(link, passages) for link in linked))
        if None in premises:
            continue
        claim = _claim(scalar.path[len(value["path"]) - 1:], scalar.value)
        inputs = [(premise, claim) for premise in premises]
        judgment["input"] = sha256(canonical_json([MODEL_IDENTITY, inputs])).hexdigest()
        pending.append((judgment, inputs))
        pairs.update(dict.fromkeys(inputs))

    if not pairs:
        return checks
    try:
        scores = dict(zip(pairs, score(list(pairs)), strict=True))
    except ModelUnavailable as error:
        logger.warning("Support check model unavailable (%s)", type(error.__cause__ or error).__name__)
        return checks
    for judgment, inputs in pending:
        probabilities = [scores[pair] for pair in inputs]
        if any(p is not None and (not isfinite(p) or not 0 <= p <= 1) for p in probabilities):
            continue
        if None in probabilities:
            judgment["status"] = "input_limit"
            continue
        judgment.update(status="ok", label=int(max(probabilities) >= THRESHOLD))
    return checks
