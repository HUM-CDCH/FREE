"""Local multilingual E5 doubt for scalar occurrences in a single saved extraction snapshot."""

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from threading import Lock
from typing import Literal

import numpy as np

from kei_exp.canonical import canonical_json
from kei_exp.review_signals import MODEL_LOADING

MODEL = "intfloat/multilingual-e5-base"
REVISION = "d128750597153bb5987e10b1c3493a34e5a4502a"
VERSION = f"{MODEL}@{REVISION}/query-fp32-mean-l2-round6-k3-mad-min10-field-ids-v2"
THRESHOLD = 2.985074423911078
MINIMUM_POPULATION = 10
NEIGHBOURS = 3
TOKEN_LIMIT = 512
BATCH_SIZE = 32
_model_lock = Lock()

type Scalar = str | bool | int | float
type Reason = Literal["population", "input_limit", "neighbours", "model_unavailable", "retry_budget_exhausted", "unknown_field"]


@dataclass(frozen=True)
class EmbeddingResult:
    score: float | None
    reason: Reason | None
    input_digest: str


class _UnavailableModel(Exception):
    pass


@lru_cache(maxsize=1)
def _load():
    with MODEL_LOADING:
        return _load_files()


def _load_files(snapshot: Path | None = None):
    if snapshot is None:
        from huggingface_hub.constants import HF_HUB_CACHE

        snapshot = Path(HF_HUB_CACHE, "models--intfloat--multilingual-e5-base", "snapshots", REVISION)
    if not all((snapshot / name).is_file() for name in ("model.safetensors", "config.json", "tokenizer.json")):
        raise _UnavailableModel

    from safetensors import SafetensorError
    from transformers import AutoModel, AutoTokenizer

    options = {"local_files_only": True, "trust_remote_code": False}
    try:
        tokenizer = AutoTokenizer.from_pretrained(snapshot, **options)
        model = AutoModel.from_pretrained(snapshot, use_safetensors=True, dtype="float32", **options)
    except (OSError, ValueError, SafetensorError) as exc:
        # An incomplete local installation should still allow the independent token assessment.
        raise _UnavailableModel from exc
    return tokenizer, model.eval().to("cpu")


def _encode(texts: list[str], *, directory: Path | None = None) -> dict[str, np.ndarray | None]:
    """Bound activations to one CPU batch and retain no document text in the model cache."""
    import torch

    if directory is None:
        tokenizer, model = _load()
    else:
        with MODEL_LOADING:
            tokenizer, model = _load_files(directory)
    encoded = dict.fromkeys(texts)
    for start in range(0, len(texts), BATCH_SIZE):
        chunk = texts[start:start + BATCH_SIZE]
        # One extra token suffices to identify inputs that the 512-token model cannot score.
        ids = tokenizer(chunk, truncation=True, max_length=TOKEN_LIMIT + 1, return_attention_mask=False)["input_ids"]
        fitting = [(text, tokens) for text, tokens in zip(chunk, ids, strict=True) if len(tokens) <= TOKEN_LIMIT]
        if not fitting:
            continue
        batch = tokenizer.pad([{"input_ids": tokens} for _, tokens in fitting], padding=True, return_tensors="pt")
        with torch.inference_mode():
            hidden = model(**batch).last_hidden_state.float()
            mask = batch["attention_mask"].unsqueeze(-1).float()
            mean = (hidden * mask).sum(dim=1) / mask.sum(dim=1)
            pooled = torch.nn.functional.normalize(mean, dim=-1)
        # The pilot persisted each component with six decimals before computing distances.
        for (text, _), vector in zip(fitting, pooled.double().numpy().round(6), strict=True):
            encoded[text] = vector
    return encoded


def _field_scores(vectors: list[np.ndarray | None]) -> list[tuple[float | None, Reason | None]]:
    fitting = [index for index, vector in enumerate(vectors) if vector is not None]
    result: list[tuple[float | None, Reason | None]] = [
        (None, "input_limit" if vector is None else "neighbours") for vector in vectors
    ]
    if len(fitting) <= NEIGHBOURS:
        return result

    matrix = np.stack([vectors[i] for i in fitting]).astype(np.float64, copy=False)
    raw = np.empty(len(matrix))
    for start in range(0, len(matrix), BATCH_SIZE):
        block = matrix[start:start + BATCH_SIZE]
        distances = 1 - block @ matrix.T
        row = np.arange(len(block))
        distances[row, start + row] = np.inf  # Only this occurrence is excluded. Equal values remain neighbours.
        distances.partition(NEIGHBOURS - 1, axis=1)
        raw[start:start + len(block)] = distances[:, :NEIGHBOURS].mean(axis=1)
    median = np.median(raw)
    scale = max(np.median(np.abs(raw - median)), 1e-6)
    for index, score in zip(fitting, (raw - median) / scale, strict=True):
        result[index] = (float(score), None)
    return result


def score_snapshot(items: Sequence[tuple[tuple[str, ...] | None, Scalar]], *, retry_exhausted: bool = False,
                   encode=None) -> list[EmbeddingResult]:
    """Score in caller order. A Field path contains stable schema node IDs and each saved occurrence contributes once."""
    fields: dict[tuple[str, ...] | None, list[int]] = defaultdict(list)
    texts: list[str] = []
    value_hashes = []
    for index, (field, value) in enumerate(items):
        fields[field].append(index)
        spelling = ("true" if value else "false") if isinstance(value, bool) else str(value)
        texts.append("query: " + spelling)
        value_hashes.append(sha256(canonical_json([value])).hexdigest())
    eligible = [texts[i] for field, indices in fields.items()
                if field is not None and len(indices) >= MINIMUM_POPULATION for i in indices]
    encoded = {}
    if eligible and not retry_exhausted:
        with _model_lock:
            try:
                encoded = (encode or _encode)(list(dict.fromkeys(eligible)))
            except _UnavailableModel:
                pass

    results: dict[int, EmbeddingResult] = {}
    for field, indices in fields.items():
        # A same-Field change can alter every score. Multiplicity matters, document order does not.
        cohort = sha256(canonical_json([VERSION, field, sorted(value_hashes[i] for i in indices)])).hexdigest()
        if field is None:
            scores = [(None, "unknown_field")] * len(indices)
        elif len(indices) < MINIMUM_POPULATION:
            scores = [(None, "population")] * len(indices)
        elif retry_exhausted:
            scores = [(None, "retry_budget_exhausted")] * len(indices)
        elif not encoded:
            scores = [(None, "model_unavailable")] * len(indices)
        else:
            scores = _field_scores([encoded[texts[i]] for i in indices])
        for index, (score, reason) in zip(indices, scores, strict=True):
            digest = sha256(canonical_json([cohort, value_hashes[index]])).hexdigest()
            results[index] = EmbeddingResult(score, reason, digest)
    return [results[index] for index in range(len(items))]
