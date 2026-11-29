from collections import Counter
from math import cos, sin
from statistics import median
from types import SimpleNamespace

import numpy as np
import pytest

from kei_exp.review_signals import embedding


def test_review_embedding_matches_scalar_oracle_and_uses_duplicate_neighbours(monkeypatch):
    values = [1, "1", True, False, 7, 7, 7, 7, "café", 42, 99]
    spellings = ["1", "1", "true", "false", "7", "7", "7", "7", "café", "42", "99"]
    angles = dict.fromkeys(spellings)
    vectors = {text: [round(cos(i / 10), 6), round(sin(i / 10), 6)] for i, text in enumerate(angles)}

    def encode(texts):
        assert Counter(texts) == Counter("query: " + text for text in angles)
        return {text: np.array(vectors[text.removeprefix("query: ")]) for text in texts}

    monkeypatch.setattr(embedding, "_encode", encode)
    items = [(("items", "field"), v) for v in values] + [(("field",), 7)]
    scores = embedding.score_snapshot(items)
    raw = []
    for i, text in enumerate(spellings):
        distances = sorted(1 - sum(a * b for a, b in zip(vectors[text], vectors[other], strict=True))
                           for j, other in enumerate(spellings) if i != j)
        raw.append(sum(distances[:3]) / 3)
    center = median(raw)
    scale = max(median(abs(v - center) for v in raw), 1e-6)
    assert [row.score for row in scores[:-1]] == pytest.approx([(v - center) / scale for v in raw], abs=1e-9)
    assert all(row.reason is None for row in scores[:-1])
    assert (scores[-1].score, scores[-1].reason) == (None, "population")
    assert scores[0].input_digest != scores[1].input_digest  # Numeric and text "1" have the same E5 spelling.
    assert embedding.score_snapshot(list(reversed(items))) == list(reversed(scores))
    assert embedding.score_snapshot(items[:-1]) == scores[:-1]
    assert embedding.score_snapshot(items + [items[0]])[0].input_digest != scores[0].input_digest


def test_population_model_unavailable_and_length_abstentions(monkeypatch):
    def missing(texts):
        raise embedding._UnavailableModel

    monkeypatch.setattr(embedding, "_encode", missing)
    items = [(("title",), str(i)) for i in range(10)]
    assert {r.reason for r in embedding.score_snapshot(items[:-1])} == {"population"}
    assert {r.reason for r in embedding.score_snapshot(items)} == {"model_unavailable"}
    monkeypatch.setattr(embedding, "_encode", lambda texts: {
        text: np.array([1., 0.]) if i < 3 else None for i, text in enumerate(texts)
    })
    assert [r.reason for r in embedding.score_snapshot(items)] == ["neighbours"] * 3 + ["input_limit"] * 7


def test_encoder_pools_only_nonpadding_tokens_and_abstains_at_limit(monkeypatch):
    import torch

    class Tokenizer:
        def __call__(self, texts, *, truncation, max_length, return_attention_mask):
            assert truncation and max_length == 513
            return {"input_ids": [list(range(min(int(t), max_length))) for t in texts]}

        def pad(self, inputs, *, padding, return_tensors):
            ids = [entry["input_ids"] for entry in inputs]
            return {"attention_mask": torch.tensor([[1] * len(seq) + [0] * (max(map(len, ids)) - len(seq))
                                                    for seq in ids])}

    class Model:
        def __call__(self, attention_mask):
            row, column = attention_mask.shape
            states = torch.tensor([[i, 1.] for i in range(column)]).expand(row, column, 2)
            return SimpleNamespace(last_hidden_state=states)

    monkeypatch.setattr(embedding, "_load", lambda: (Tokenizer(), Model()))
    result = embedding._encode(["2", "512", "513"])
    assert result["2"] == pytest.approx([0.447214, 0.894427])
    assert result["512"] == pytest.approx([0.999992, 0.003914], abs=1e-6)
    assert result["513"] is None
