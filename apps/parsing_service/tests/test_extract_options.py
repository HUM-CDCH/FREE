"""Catalog has one method; retired knobs fail at the request boundary."""
import pytest
from pydantic import ValidationError
from kei_exp.kie.extract.run import Options
from kei_exp.kie.extract.method import REFERENCE


def test_catalog_defaults_to_pdf_and_decodes_unified_pins():
    assert Options().dumped() == {"strategy": "catalog", "models": None, "reader": "vision-v1"}
    with pytest.raises(ValidationError):
        Options(reader="vision-v1", unified={"defaults": 12})
    with pytest.raises(ValidationError):
        Options(reader="vision-v2")
    old = Options(unified={"defaults": 12})
    assert old.dumped()["unified"] == {"defaults": 12}
    assert "entry_version" not in old.model_dump()["unified"]  # existing durable configuration bytes
    for version in (10, 11, 12, 13):
        pinned = {"defaults": 12, "entry_version": version}
        assert Options(unified=pinned).dumped()["unified"] == pinned


def test_dumped_article_options_are_exactly_the_recorded_ones():
    assert REFERENCE.row_blocks == "auto"
    assert REFERENCE.object_batches == "split"
    assert Options(strategy="article").dumped() == {
        "strategy": "article", "models": None,
        "reader": "vision-v1"}
    # Historical Article selections without row_blocks parse and dump without injecting row_blocks.
    historical_v2 = {
        "grounding_overflow": "windows",
        "reading": "source_spans",
        "document_overflow": "batches",
        "batches_version": 2,
    }
    historical_v1 = {
        "grounding_overflow": "windows",
        "reading": "source_spans",
        "document_overflow": "batches",
    }
    for old_article in (historical_v2, historical_v1):
        dumped = Options(strategy="article", article=old_article).dumped()["article"]
        assert "row_blocks" not in dumped
        assert "object_batches" not in dumped


@pytest.mark.parametrize("retired", [{"discovery_chars": 1000}, {"record_chars": 1000},
                                     {"catalog": {"recipe": "numbered-catalogue-de@1"}}, {"pages": [1]}])
def test_retired_options_are_refused(retired):
    with pytest.raises(ValidationError):
        Options(**retired)


def test_strategy_settings_cannot_leak():
    with pytest.raises(ValidationError):
        Options(strategy="article", unified={"defaults": 12})
    with pytest.raises(ValidationError):
        Options(strategy="catalog", article={})


def test_experimental_m3_article_options_serialize_only_when_set():
    from kei_exp.kie.extract.method import ArticleOptions

    default_dump = ArticleOptions().model_dump()
    for key in ("form_layout", "field_localization", "allow_partial_localization", "reply_budget", "row_blocks"):
        assert key not in default_dump
    for key in ("form_layout", "field_localization", "allow_partial_localization", "reply_budget"):
        assert key not in REFERENCE.model_dump()
    assert REFERENCE.model_dump()["row_blocks"] == "auto"
    pinned = ArticleOptions(
        grounding_overflow="windows",
        reading="source_spans",
        document_overflow="batches",
        batches_version=2,
        form_layout="spatial",
        field_localization="sections",
        reply_budget="context",
    )
    dumped = pinned.model_dump()
    assert dumped["form_layout"] == "spatial"
    assert dumped["field_localization"] == "sections"
    assert dumped["reply_budget"] == "context"
    with pytest.raises(ValidationError):
        ArticleOptions(form_layout="unknown")
    with pytest.raises(ValidationError):
        ArticleOptions(field_localization="unknown")
    with pytest.raises(ValidationError):
        ArticleOptions(reply_budget="unknown")
