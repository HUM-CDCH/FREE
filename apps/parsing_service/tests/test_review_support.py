from dataclasses import replace

import pytest

from kei_exp.kie import passages
from kei_exp.pagefile import PageTable, TableCell
from kei_exp.review_signals import assessment, support
from kei_exp.workflows import review


def source():
    segments = tuple(
        passages.Passage(f"p1_s{i}", 1, i, text, "paragraph", (0, 0, 100, 20), "block")
        for i, text in enumerate(("The printing is dated 1880.", "The catalogue mentions 1877.", "Record A"))
    )
    return passages.Evidence("run-id", "generation", "digest", "source.pdf", 1, segments)


def value(name, reading, *links, children=()):
    path = ["records", 0, name]
    return {"id": name, "processing": "saved", "path": path, "modelValue": reading,
            "node": {"id": name, "children": children},
            "evidence": [{"producer": {**link, "path": [*path, *link["path"]]}} for link in links]}


def test_support_uses_only_links_for_the_original_scalar():
    linked = value("print_history", {"year": [1880, 1881, None], "present": False, "note": ""},
                   {"segment": "p1_s1", "path": ["year", 0],
                    "spans": [{"segment": "p1_s1", "start": 23, "end": 27}]},
                   {"segment": "p1_s0", "path": ["year", 0],
                    "context": [{"segment": "p1_s2", "start": 0, "end": 8}]},
                   {"segment": "p1_s1", "path": ["present"]},
                   children=[{"id": "year", "name": "year"}, {"id": "present", "name": "present"}])

    def score(pairs):
        assert pairs == [
            ("The catalogue mentions 1877.", "The print history year includes 1880."),
            ("Record A\nThe printing is dated 1880.", "The print history year includes 1880."),
            ("The catalogue mentions 1877.", "The print history present is false."),
        ]
        return [0.1, 0.9, 0.2]

    check = support.assess_support([linked], source(), score=score)["print_history"]
    assert check["protocol"] == 1 and check["model"]["revision"] == support.REVISION
    first, second, third = check["judgments"]
    assert first["path"] == [*linked["path"], "year", 0]
    assert (first["status"], first["label"], len(first["input"])) == ("ok", 1, 64)
    assert second == {"path": [*linked["path"], "year", 1], "status": "no_evidence", "label": None}
    assert (third["status"], third["label"], len(third["input"])) == ("ok", 0, 64)
    assert support.assess_support([linked], source(), score=score)["print_history"] == check


def test_cited_table_cell_has_its_headers_and_row():
    raw = "Record Year\nA 1880\nB 1990"
    cells = [TableCell(cell_id=f"r{row}_c{column}", row=row, column=column, rowspan=1, colspan=1,
                       role="column_header" if row == 0 else None, text=token,
                       start=raw.index(token), end=raw.index(token) + len(token), bbox_pt=None)
             for row, line in enumerate(raw.splitlines()) for column, token in enumerate(line.split())]
    canonical = source()
    table = PageTable(rows=3, columns=2, cells=cells, producer="synthetic")
    passage = replace(canonical.passages[0], table=table, text=raw)
    linked = value("year", 1880, {"segment": passage.id, "cell": "r1_c1", "path": []})

    def score(pairs):
        assert pairs == [("Record\tYear\nA\t1880\n1880", "The year is 1880.")]
        return [0.9]

    check = support.assess_support([linked], replace(canonical, passages=(passage,)), score=score)
    assert check["year"]["judgments"][0]["label"] == 1


def test_limit_missing_location_and_inference_abstentions():
    linked = value("year", 1880, {"segment": "p1_s0", "path": []})

    def missing(_):
        raise support.ModelUnavailable

    unavailable = support.assess_support([linked], source(), score=missing)["year"]["judgments"][0]
    limited = support.assess_support([linked], source(), score=lambda _: [None])["year"]["judgments"][0]
    assert unavailable["status"] == "unavailable"
    assert limited["status"] == "input_limit"
    assert unavailable["label"] is None and limited["label"] is None
    assert unavailable["input"] == limited["input"]

    def unexpected(_):
        raise AssertionError("Missing canonical evidence must not reach the model")

    no_source = replace(source(), passages=source().passages[1:])
    assert support.assess_support([linked], no_source, score=unexpected)["year"]["judgments"] == [
        {"path": linked["path"], "status": "unavailable", "label": None}
    ]
    filename = {**linked, "node": {**linked["node"], "valueSource": "source-filename"}}
    assert support.assess_support([filename], source(), score=unexpected) == {}


def test_scorer_probes_token_limit_and_pads_only_fitting_pairs(monkeypatch):
    from types import SimpleNamespace

    import torch

    class Tokenizer:
        def __call__(self, premises, claims, **options):
            assert premises == ["yes", "over", "no"]
            assert claims == ["claim"] * 3
            assert options == {"truncation": True, "max_length": 513, "return_attention_mask": False}
            return {"input_ids": [[1] * 512, [2] * 513, [3]]}

        def pad(self, tokens, *, padding, return_tensors):
            # Shortest first; the over-limit pair never reaches the model.
            assert [len(each["input_ids"]) for each in tokens] == [1, 512]
            assert padding and return_tensors == "pt"
            mask = torch.arange(512)[None, :] < torch.tensor([1, 512])[:, None]
            return {"input_ids": torch.zeros((2, 512)), "attention_mask": mask}

    def model(*, input_ids, attention_mask):
        assert input_ids.shape == (2, 512)
        assert attention_mask.sum(dim=1).tolist() == [1, 512]
        return SimpleNamespace(logits=torch.tensor([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]]))

    monkeypatch.setattr(support, "_load", lambda: (Tokenizer(), model, 1))
    yes, over, no = support._scores([("yes", "claim"), ("over", "claim"), ("no", "claim")])
    assert yes > support.THRESHOLD and over is None and no < support.THRESHOLD


def test_scorer_splits_batches_by_token_budget_and_keeps_input_order(monkeypatch):
    from types import SimpleNamespace

    import torch

    monkeypatch.setattr(support, "TOKEN_BUDGET", 100)
    lengths = {"long": 50, "mid": 25, "short": 3}
    batches = []

    class Tokenizer:
        def __call__(self, premises, claims, **_):
            return {"input_ids": [[0] * lengths[p] for p in premises]}

        def pad(self, tokens, **_):
            sizes = [len(each["input_ids"]) for each in tokens]
            batches.append(sizes)
            return {"input_ids": torch.tensor(sizes)}

    def model(*, input_ids):
        # Entailment logit encodes the length so each score can be traced back to its pair.
        return SimpleNamespace(logits=torch.stack([torch.zeros(len(input_ids)), input_ids.float().log()], 1))

    monkeypatch.setattr(support, "_load", lambda: (Tokenizer(), model, 1))
    pairs = [("long", "c"), ("short", "c"), ("mid", "c"), ("long", "c")]
    scores = support._scores(pairs)
    expected = [n / (1 + n) for n in (lengths["long"], lengths["short"], lengths["mid"], lengths["long"])]
    assert scores == pytest.approx(expected)
    assert all(len(sizes) * max(sizes) <= support.TOKEN_BUDGET for sizes in batches)
    assert batches == [[3, lengths["mid"]], [lengths["long"], lengths["long"]]]


def test_worker_publishes_support_with_the_existing_assessment_and_checks_the_source_pin(monkeypatch, tmp_path, caplog):
    from kei_exp import runs

    linked = value("year", 1880, {"segment": "p1_s0", "path": []})
    job = {"strategy": "CATALOG", "source": {"runId": "run-id", "generation": "generation"}, "values": [linked]}

    class Pool:
        def call(self, routine, *_args):
            if routine == "read_review_assessment":
                return job
            if routine == "fail_review_assessment":
                self.failed = _args
                return True
            assert routine == "finish_review_assessment"
            self.rows = _args[-1]

    monkeypatch.setattr(runs, "RUNS", tmp_path)
    directory = tmp_path / "run-id"
    directory.mkdir()
    (directory / "params.json").write_text("{}")
    monkeypatch.setattr(passages, "load", lambda path: source() if path == directory else None)
    real_assess = support.assess_support
    monkeypatch.setattr(support, "assess_support", lambda values, evidence: real_assess(
        values, evidence, score=lambda _: [0.7]))
    monkeypatch.setattr(assessment, "assess", lambda _: [{"technique": "token"}])
    monkeypatch.setattr(review, "warm", lambda: None)  # Loading order has its own test; keep this one offline.

    pool = Pool()
    review.process_assessment(pool, "extraction", 3, "lease")
    assert [row["technique"] for row in pool.rows] == ["token", "support"]
    assert pool.rows[1]["label"] == 1

    def broken_inference(_):
        raise RuntimeError("private document text")

    monkeypatch.setattr(support, "assess_support", lambda values, evidence: real_assess(
        values, evidence, score=broken_inference))
    review.process_assessment(pool, "extraction", 3, "lease")
    assert pool.rows[0] == {"technique": "token"}
    assert pool.rows[1]["status"] == "unavailable"
    assert "Support check unavailable (RuntimeError)" in caplog.text
    assert "private document text" not in caplog.text

    monkeypatch.setattr(support, "assess_support", lambda values, evidence: real_assess(
        values, evidence, score=lambda _: [0.7]))
    caplog.clear()
    job["source"]["generation"] = "different"
    review.process_assessment(pool, "extraction", 3, "lease")
    assert pool.rows[1]["status"] == "unavailable"
    assert "Support check source generation unavailable" in caplog.text

    job["source"]["generation"] = "generation"
    job["lastAttempt"] = True

    reads = []

    def record_read(path):
        reads.append(path)
        return source()

    monkeypatch.setattr(passages, "load", record_read)
    review.process_assessment(pool, "extraction", 3, "lease")
    assert reads == []
    assert pool.rows[0] == {"technique": "token"}
    assert pool.rows[1]["status"] == "unavailable"

    job["lastAttempt"] = False
    job["strategy"] = "ARTICLE"
    review.process_assessment(pool, "extraction", 3, "lease")
    assert pool.rows == [{"technique": "token"}]

    job["strategy"] = "CATALOG"
    saved_source = job.pop("source")
    review.process_assessment(pool, "extraction", 3, "lease")
    assert pool.rows == [{"technique": "token"}]
    assert "Support check migration has not been applied" in caplog.text

    def broken_assessment(_):
        raise RuntimeError("encoder crash")

    job["source"] = saved_source
    monkeypatch.setattr(assessment, "assess", broken_assessment)
    pool.rows = None
    review.process_assessment(pool, "extraction", 3, "lease")
    assert pool.rows is None  # The concurrent support check never publishes without the assessment.
    assert pool.failed == ("extraction", 3, "lease", True)


def test_catalog_assessment_loads_both_review_models_in_turn_before_overlapping_them(monkeypatch, caplog):
    from kei_exp.review_signals import embedding

    calls = []

    def missing():
        calls.append("support")
        raise support.ModelUnavailable

    class Pool:
        def call(self, routine, *args):
            calls.append(routine)
            return {"strategy": "CATALOG", "values": []} if routine == "read_review_assessment" else True

    monkeypatch.setattr(embedding, "_load", lambda: calls.append("embedding"))
    monkeypatch.setattr(support, "_load", missing)
    monkeypatch.setattr(assessment, "assess", lambda _: calls.append("assess") or [])
    monkeypatch.setattr(review, "_support_judgments", lambda _: calls.append("support check") or [])
    review.process_assessment(Pool(), "extraction", 3, "lease")
    assert calls[:3] == ["read_review_assessment", "embedding", "support"]
    assert set(calls[3:5]) == {"assess", "support check"} and calls[5] == "finish_review_assessment"
    assert "Review model unavailable (ModelUnavailable)" in caplog.text
