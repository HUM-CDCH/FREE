"""Fixed confirmation corpus and paired comparisons, specified before generating documents."""
from collections import Counter
from pathlib import Path

from experiments.extraction.manifest import read, write_new
from experiments.synthetic_pdf.run import cells, validate_config

CHALLENGERS = ("embedding_zscore", "nli_ratio", "token_margin")
LOCALES = ("en", "da", "de", "sv", "nb", "fr")
COHORTS = ("native", "injected", "scan")
REVISIONS = {"nli": "b5113eb38ab63efdd7f280f8c144ea8b13f978ce",
             "embedding": "d128750597153bb5987e10b1c3493a34e5a4502a"}


def cohort(spec):
    if spec.get("raster_dpi"):
        return "scan"
    return "injected" if spec.get("ocr_substitutions") else "native"


def design():
    documents, tuning = [], []
    for i in range(36):
        template = "article" if i % 2 == 0 else "catalog"
        for locale in LOCALES:
            for variant in COHORTS:
                name = f"v1-{i:02}-{template}-{locale}-{variant}"
                spec = {"id": name, "template": template, "seed": 270001 + i, "locale": locale,
                        "records": 1 + i % 3 if template == "article" else 20 + i % 11,
                        "similar_neighbors": i % 3 != 0, "distractors": True, "observations": 1 + i % 3,
                        "rare_values": 1, "split_rows": i % 4 == 3, "repeat_entries": int(i % 5 == 4)}
                if variant == "injected":
                    spec["ocr_substitutions"] = 15
                elif variant == "scan":
                    spec.update(raster_dpi=90, blur_radius=0.6)
                documents.append(spec)
                if i < 6:
                    tuning.append(name)
    config = {"seed": 270001, "documents": documents, "repeats": 1,
              "parsing": {"model": "surya", "url_env": "FREE_BENCH_OCR_URL"},
              "providers": [{"id": "qwen27b", "model": "nvidia/Qwen3.8-27B-NVFP4", "base_url_env": "FREE_BENCH_BASE_URL",
                             "context_tokens": 32768, "max_tokens": 4096, "timeout": 300, "logprobs": True,
                             "top_logprobs": 5}],
              "methods": [{"id": "article-full", "options": {"strategy": "article", "article": {"context": "full",
                                                                                             "grounding": "semantic"}}},
                          {"id": "catalog", "options": {"strategy": "catalog"}}]}
    return config, tuning


def register(directory: Path):
    config, tuning = design()
    validate_config(config)
    directory.mkdir(parents=True, exist_ok=False)
    write_new(directory / "config.json", config)
    write_new(directory / "tuning.json", tuning)


def verify(dataset, tuning, built, statuses):
    config, expected_tuning = design()
    if read(dataset / "config.json") != config or set(expected_tuning) != tuning:
        raise ValueError("registered corpus or tuning split differs from v1")
    expected = {c["id"]: c for c in cells(config)}
    if Counter(s["cell"] for s in statuses) != Counter(expected.keys()):
        raise ValueError("registered cell missing from status ledger or duplicated")
    if any(s["status"] == "prepared" and not s.get("population_sha256") for s in statuses):
        raise ValueError("registered populations require prepared SHA-256 receipts")
    if set(built) != {s["cell"] for s in statuses if s["status"] == "prepared"}:
        raise ValueError("prepared populations differ from the registered ledger")
    specs = {d["id"]: d for d in config["documents"]}
    for document in {c["document"] for c in expected.values() if c["id"] in built}:
        spec = specs[document]
        actual = read(dataset / "documents" / document / "parse" / "parsing.json")["transcriber"]
        required = "surya" if cohort(spec) == "scan" else "native"
        if actual != required:
            raise ValueError(f"{document}: expected {required} transcriber, received {actual}")
    for name, pop in built.items():
        cell = expected[name]
        if (cell["document"] != pop["document"] or cell["method"] != pop["method"] or cell["provider"] != pop["provider"]
                or pop["spec"] != specs[cell["document"]]):
            raise ValueError(f"{name}: population differs from the registered cell")


def comparisons(documents):
    """One primary inference family across all scopes. Resample paired template/seed clusters in each scope."""
    import numpy as np

    draws = 100_000
    level = 0.05 / (len(LOCALES) * 2 * len(CHALLENGERS) * 2 * 2)
    result = {}
    for locale in LOCALES:
        for method in ("article-full", "catalog"):
            scope = [d for d in documents if d["split"] == "holdout" and d["method"] == method and
                     d["locale"] == locale and d["cohort"] in ("native", "scan")]
            families = sorted({d["family"] for d in scope})
            counts = Counter()
            for d in scope:
                counts.update(d["classes"])
            errors = np.array([sum(d["errors"] for d in scope if d["family"] == f) for f in families])
            complete_pairs = sum({d["cohort"] for d in scope if d["family"] == f} == {"native", "scan"}
                                 for f in families)
            entry = {"families": len(families), "paired_source_families": complete_pairs,
                     "error_families": int(np.count_nonzero(errors)), "classes": dict(counts),
                     "sufficient_supply": bool(len(families) >= 30 and np.count_nonzero(errors) >= 15 and
                                               errors.sum() >= 100 and counts["ocr"] >= 10 and counts["record"] >= 10),
                     "bounds": {}, "signals": {}}
            result[f"{locale}/{method}"] = entry
            for technique in CHALLENGERS:
                eligible = sum(d["coverage"][technique]["eligible"] for d in scope)
                judged = sum(d["coverage"][technique]["judged_eligible"] for d in scope)
                entry["signals"][technique] = {"eligible": eligible, "judged_eligible": judged,
                                               "coverage": judged / eligible if eligible else None,
                                               "ordering_met": None}
            if not errors.sum():
                continue
            samples = np.random.default_rng(7).multinomial(len(families), np.full(len(families), 1 / len(families)),
                                                          size=draws)
            totals = samples @ errors
            for technique in CHALLENGERS:
                passed = True
                for base in ("studio", "random"):
                    for budget in (0.1, 0.2):
                        key = f"error@{budget}"
                        deltas = np.array([sum(d["arms"][f"studio+{technique}"][key] - d["arms"][base][key]
                                               for d in scope if d["family"] == f) for f in families])
                        diffs = (samples @ deltas)[totals > 0] / totals[totals > 0]
                        entry["bounds"][f"{technique} vs {base} @{budget}"] = {
                            "difference": float(deltas.sum() / errors.sum()),
                            "lower": float(np.quantile(diffs, level, method="inverted_cdf")), "level": level}
                        bound = entry["bounds"][f"{technique} vs {base} @{budget}"]
                        if budget == 0.2:
                            passed &= bound["difference"] >= (.05 if base == "studio" else .10) and bound["lower"] > 0
                        else:
                            passed &= bound["difference"] >= 0
                entry["signals"][technique]["ordering_met"] = passed
    return result
