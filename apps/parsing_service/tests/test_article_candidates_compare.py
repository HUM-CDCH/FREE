"""Exercise the recorded comparison without permitting a tokenizer probe or completion request."""
import pytest
import requests

from experiments.article_candidates.compare import dry_run, verify_draw


def test_scripted_arms_to_document_bootstrap(monkeypatch):
    def no_network(*args, **kwargs):
        pytest.fail("the recorded dry run attempted an HTTP request")

    monkeypatch.setattr(requests.Session, "request", no_network)
    result = dry_run()
    assert result["m9_gate"] == "pilot or fixture only"
    accuracy = result["paired_intervals"]["f1"]
    support = result["paired_intervals"]["supported_value_yield"]
    assert accuracy["documents"] == support["documents"] == 2
    assert accuracy["mean"] == .5 and accuracy["percentile_95"] == [0., 1.]
    # On the second document the candidate gives the correct site with an exact but irrelevant quote.
    assert support["mean"] == 0 and support["percentile_95"] == [-1., 1.]


def test_screening_must_follow_frozen_order_through_last_eligible():
    decisions = [{"id": "pone-001", "eligible": False, "reason": "same specimens"},
                 {"id": "pone-002", "eligible": True, "reason": "original study"}]
    dois = ["10.1371/journal.pone.001", "10.1371/journal.pone.002"]
    verify_draw({"decisions": decisions}, {"pone-002"}, dois)
    with pytest.raises(ValueError, match="selection ledger"):
        verify_draw({"decisions": decisions[1:]}, {"pone-002"}, dois)


def test_danish_document_is_one_da_id_with_any_cc_licence_and_never_gates():
    import re

    from experiments.article_candidates.compare import LICENCES, check_cohort, gate

    check_cohort("danish", {"da-1"}, {"f"}, [{}], {}, set())
    for ids in ({"pone-0245222"}, {"da-1", "da-2"}):
        with pytest.raises(ValueError, match="cohort"):
            check_cohort("danish", ids, {f"f{i}" for i in range(len(ids))}, [{}] * len(ids), {}, set())
    assert re.fullmatch(LICENCES["danish"], "https://creativecommons.org/licenses/by-nc-sa/4.0/")
    assert not re.fullmatch(LICENCES["holdout"], "https://creativecommons.org/licenses/by-nc-sa/4.0/")
    assert not re.fullmatch(LICENCES["danish"], "https://example.org/licenses/by/4.0/")
    assert gate("danish", True) == gate("danish", False) != "passed"
    assert gate("holdout", True) == "passed" and gate("holdout", False) == "retain current method"


def test_offline_collection_lifecycle_retains_failed_cell(tmp_path, monkeypatch, capsys):
    import json
    import shutil

    pytest.importorskip("reportlab", reason="synthetic generation uses the optional benchmark dependency group")
    from experiments.article_candidates import compare
    from experiments.extraction.manifest import digest, read, write_new
    from experiments.synthetic_pdf.generate import generate
    from tests.helpers.catalogue import write as canonical_run
    from tests.helpers.extraction import CountingChat, WordCounter

    # Register an unrelated toy family in a temporary protocol, never either registered pilot seed.
    protocol = tmp_path / "experiment" / "protocol"
    protocol.mkdir(parents=True)
    spec = {"id": "toy-lifecycle", "template": "article", "seed": 108, "records": 1}
    for name in compare.FROZEN:
        if name == "pilot-config.json":
            write_new(protocol / name, {"documents": [spec]})
        else:
            shutil.copy(compare.HERE / name, protocol / name)
    monkeypatch.setattr(compare, "HERE", protocol)
    monkeypatch.setattr(compare, "FROZEN", {name: digest((protocol / name).read_bytes()) for name in compare.FROZEN})
    source = tmp_path / "toy"
    truth = generate(spec, source)
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(str(source / "source.pdf")) as pdf:
        pages = [{"page": i + 1, "units": [{"index": 0, "segments": ["Fixture passage."]}]} for i in range(len(pdf))]
    run_dir = canonical_run({"transcriber": "native", "pages": pages}, source / "parse")
    shutil.copy(source / "source.pdf", run_dir / "input.pdf")
    manifest_path = run_dir / "result/result.json"
    manifest = read(manifest_path)
    manifest["recipe"]["source_sha256"] = truth["pdf_sha256"]
    manifest_path.write_text(json.dumps(manifest))

    write_new(tmp_path / "receipt.json", {role: {"model": model, "model_revision": rev, "tokenizer_revision": rev,
              "server_seed": 0, "chat_template_sha256": "1" * 64, "image_digest": "sha256:" + "2" * 64}
              for role, (model, rev) in compare.ROLES.items()})
    draft = tmp_path / "draft.json"
    write_new(draft, {"population": "pilot", "documents": [
        {"id": spec["id"], "family": spec["id"], "run": "toy/parse", "gold": "toy/truth.json"}],
        "deployment_receipt": "receipt.json"})
    sealed, output, packet = (tmp_path / name for name in ("sealed.json", "cells", "packet.json"))
    compare.main(["seal", str(draft), str(sealed)])
    monkeypatch.setattr(requests.Session, "request", lambda *a, **kw: pytest.fail("network access"))
    monkeypatch.setenv("KEI_EXTRACT_URL", "fixture")
    monkeypatch.setenv("KEI_NUEXTRACT_URL", "fixture")

    def replies(system, user, schema):
        if "alternatives" in system:
            return {}
        raise TimeoutError("scripted baseline timeout")

    def fake_chat(**kwargs):
        return CountingChat(replies)

    counter = WordCounter()
    counter.context_tokens = 32768
    monkeypatch.setattr(compare, "NuExtractChat", fake_chat)
    monkeypatch.setattr(compare, "OpenAIChat", fake_chat)
    monkeypatch.setattr(compare, "counters_for", lambda router: dict.fromkeys(compare.ROLES, counter))
    compare.main(["collect", str(sealed), str(output)])
    compare.main(["review", str(sealed), str(output), str(packet)])
    assert read(packet) == []
    compare.main(["score", str(sealed), str(output)])
    report = json.loads(capsys.readouterr().out)
    doc = report["documents"][0]
    assert doc["baseline"]["failed"] and not doc["candidate"]["failed"]
    assert doc["execution"]["baseline"]["error"]["type"] == "TimeoutError"
    assert report["m9_gate"] == "pilot or fixture only"
    with pytest.raises(FileExistsError):
        compare.main(["collect", str(sealed), str(tmp_path / "retry")])
    with (source / "truth.json").open("a") as target:
        target.write("\n")
    with pytest.raises(ValueError, match="changed since"):
        compare.main(["score", str(sealed), str(output)])
