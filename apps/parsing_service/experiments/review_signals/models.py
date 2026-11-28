"""Cross-encoder entailment and embeddings for the review-signal benchmark, run apart from the repository.

Runs in a temporary container from the server's vLLM image, with extraction idle (PROTOCOL.md §9):
    python3 models.py inputs.json scores.json
`inputs.json` holds `models` ({name: {repo, revision}}) and `documents`, each with `pairs` (premise, hypothesis),
`texts`, and optional `evidence_texts`. A document is timed on its own, models already loaded, for the latency
criterion. Only the standard library, torch and transformers are used; weights are safetensors from a local Hugging
Face cache, offline.
"""
import hashlib
import json
import sys
import time

import torch
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

LIMIT = 512  # both models' position limit: a longer input abstains instead of being truncated
BATCH = 32


def loaded(spec, kind):
    options = {"revision": spec["revision"], "local_files_only": True}
    tokenizer = AutoTokenizer.from_pretrained(spec["repo"], **options)
    model = kind.from_pretrained(spec["repo"], use_safetensors=True, **options).eval().to(DEVICE)
    return tokenizer, model


def entailment(tokenizer, model, pairs):
    """P(entailment) and 3-class probabilities per (premise, hypothesis); None past the limit."""
    labels = {name.lower(): index for index, name in model.config.id2label.items()}
    entail = labels["entailment"]
    result, probs = [None] * len(pairs), [None] * len(pairs)
    sizes = [len(tokenizer(p["premise"], p["hypothesis"])["input_ids"]) for p in pairs]
    fitting = [n for n, size in enumerate(sizes) if size <= LIMIT]
    for start in range(0, len(fitting), BATCH):
        chunk = fitting[start:start + BATCH]
        batch = tokenizer([pairs[n]["premise"] for n in chunk], [pairs[n]["hypothesis"] for n in chunk],
                          padding=True, return_tensors="pt").to(DEVICE)
        with torch.inference_mode():
            batch_probs = model(**batch).logits.float().softmax(-1).tolist()
        for n, row in zip(chunk, batch_probs, strict=True):
            result[n] = row[entail]
            probs[n] = {name: row[index] for name, index in labels.items()}
    return result, sizes, probs


def embedded(tokenizer, model, texts):
    """E5: masked mean pooling of the last hidden state, L2-normalised; None for missing or past the limit."""
    result = [None] * len(texts)
    sizes = [None if text is None else len(tokenizer(text)["input_ids"]) for text in texts]
    fitting = [n for n, size in enumerate(sizes) if size is not None and size <= LIMIT]
    for start in range(0, len(fitting), BATCH):
        chunk = fitting[start:start + BATCH]
        batch = tokenizer([texts[n] for n in chunk], padding=True, return_tensors="pt").to(DEVICE)
        with torch.inference_mode():
            hidden = model(**batch).last_hidden_state.float()
        mask = batch["attention_mask"].unsqueeze(-1).float()
        vectors = torch.nn.functional.normalize((hidden * mask).sum(1) / mask.sum(1), dim=-1).tolist()
        for n, vector in zip(chunk, vectors, strict=True):
            result[n] = [round(x, 6) for x in vector]
    return result, sizes


def main(source, target):
    inputs = json.load(open(source, encoding="utf-8"))
    clock = time.monotonic()
    nli = loaded(inputs["models"]["nli"], AutoModelForSequenceClassification)
    e5 = loaded(inputs["models"]["embedding"], AutoModel)
    load_seconds = time.monotonic() - clock
    entailment(*nli, [{"premise": "warm up", "hypothesis": "warm up"}])
    embedded(*e5, ["query: warm up"])
    documents = {}
    def timed(call, *args):
        if DEVICE == "cuda":
            torch.cuda.synchronize()
        clock = time.monotonic()
        result = call(*args)
        if DEVICE == "cuda":
            torch.cuda.synchronize()
        return result, time.monotonic() - clock
    for name, document in inputs["documents"].items():
        (probabilities, pair_tokens, nli_probs), nli_seconds = timed(entailment, *nli, document["pairs"])
        (vectors, text_tokens), embedding_seconds = timed(embedded, *e5, document["texts"])
        entry = {"entailment": probabilities, "nli_probs": nli_probs, "pair_tokens": pair_tokens,
                 "vectors": vectors, "text_tokens": text_tokens, "nli_seconds": nli_seconds,
                 "embedding_seconds": embedding_seconds}
        if "evidence_texts" in document:
            (ev_vectors, ev_tokens), ev_seconds = timed(embedded, *e5, document["evidence_texts"])
            entry.update({"evidence_vectors": ev_vectors, "evidence_text_tokens": ev_tokens,
                          "embedding_evidence_seconds": ev_seconds})
        documents[name] = entry
    json.dump({"inputs_sha256": hashlib.sha256(open(source, "rb").read()).hexdigest(), "device": DEVICE, "gpu": torch.cuda.get_device_name() if DEVICE == "cuda" else None,
               "torch": torch.__version__, "transformers": __import__("transformers").__version__,
               "models": inputs["models"], "load_seconds": load_seconds,
               "peak_memory_bytes": torch.cuda.max_memory_allocated() if DEVICE == "cuda" else None,
               "documents": documents}, open(target, "w", encoding="utf-8"))


DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
if __name__ == "__main__":
    main(*sys.argv[1:])
