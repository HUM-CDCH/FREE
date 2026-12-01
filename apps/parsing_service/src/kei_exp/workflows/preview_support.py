"""Check closed preview scalars against the pinned source while the fields call streams."""
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import logging
from math import isfinite

from kei_exp import runs
from kei_exp.kie.extract.contexts import Context
from kei_exp.kie.extract.routing import rank_units
from kei_exp.kie.extract.stages import leaves
from kei_exp.kie.passages import load
from kei_exp.review_signals.support import MODEL_IDENTITY, THRESHOLD, _claim, _scores

logger = logging.getLogger(__name__)
# Share the CPU model across captures. Each stream has at most one outstanding batch.
_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="preview-support")


@lru_cache(maxsize=2)
def source_contexts(run, generation):
    directory = runs.directory_of(run)
    evidence = load(directory) if directory is not None else None
    if evidence is None or evidence.generation != generation:
        raise ValueError("pinned preview source is unavailable")
    return tuple(Context((p,)) for p in evidence.passages if p.text.strip())


def check_batch(source, items, *, score=_scores):
    contexts = source_contexts(*source)
    results, candidates, pairs = [], [], []
    for path, value in items:
        result = {"path": list(path), "value": value, "status": "no_candidate"}
        results.append(result)
        claim = _claim(path, value)
        ranking = rank_units(contexts, (), {"sources": []}, value, claim)
        order = ranking["order"]
        if not order:
            continue
        def weight(i):
            return (i in ranking["value_match_units"], ranking["lexical_scores"][i])
        best = order[0]
        if weight(best) == (False, 0) or (len(order) > 1 and weight(best) == weight(order[1])):
            continue
        passage = contexts[best].primary[0]
        pairs.append((passage.text, claim))
        candidates.append((result, passage.id))
    if pairs:
        for (result, segment), probability in zip(candidates, score(pairs), strict=True):
            if probability is None or not isfinite(probability) or not 0 <= probability <= 1:
                result["status"] = "unavailable"
            else:
                result.update(status="supported" if probability >= THRESHOLD else "unsupported", anchor="a_" + segment)
    return results


class PreviewSupport:
    def __init__(self, source):
        self.source = (source["runId"], source["generation"])
        self.future = None
        self.results = {}
        self.unavailable = False

    def update(self, view):
        opened = {tuple(path) for path in view["open"]}
        closed = {path: value for path, value in leaves(view["values"]) if path not in opened}
        if self.future is not None and self.future.done():
            try:
                for result in self.future.result():
                    self.results[tuple(result["path"])] = result
            except Exception as error:
                logger.warning("Preview support unavailable (%s)", type(error).__name__)
                self.unavailable = True
            self.future = None
        self.results = {path: result for path, result in self.results.items()
                        if path in closed and result["value"] == closed[path]}
        if self.future is None and not self.unavailable:
            # Small batches let another capture use the shared model while a long list is growing.
            pending = [(path, value) for path, value in closed.items() if path not in self.results][:16]
            if pending:
                self.future = _pool.submit(check_batch, self.source, pending)
        return {"checks": list(self.results.values()), "checkUnavailable": self.unavailable,
                "checkModel": MODEL_IDENTITY["model"]}

    def close(self):
        if self.future is not None:
            self.future.cancel()
