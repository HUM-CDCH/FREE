"""The document export can be sliced back to the original page files, including withheld blocks."""
from experiments.source_tools.document_ir import document_ir
from kei_exp.pagefile import load_result, segment_id
from tests.test_extract_evidence import hand_built_complete


def test_export_preserves_original_segments_and_offsets(digital_pdf, tmp_path):
    run = hand_built_complete(digital_pdf, tmp_path)
    canonical = load_result(run / "result")
    ir = document_ir(run)
    assert (ir["digest"], ir["generation"]) == (canonical.manifest.digest, canonical.manifest.generation)
    blocks = ir["blocks"]
    linear = "\n".join(b["raw_text"] for b in blocks.values())
    assert any(b["status"] != "ok" for b in blocks.values())
    for number, page in canonical.pages.items():
        for i, segment in enumerate(page.segments):
            key = segment_id(number, i)
            block = blocks[key]
            assert linear[slice(*block["char_interval"])] == block["raw_text"] == segment.text
            assert block["type"] == segment.label and block["bbox_pt"] == segment.bbox_pt
            if segment.table:
                assert ir["tables"][key]["cells"] == segment.table.model_dump(mode="json")["cells"]
    for section in ir["tree"]["children"]:
        assert section["id"] in blocks and section["end"] in blocks


def test_cross_page_hyphen_is_only_a_hint_and_cannot_bridge_missing_source():
    from dataclasses import replace
    from experiments.source_tools.document_ir import continuation_hints
    from kei_exp.kie.extract.source_tools import SourceTools
    from tests.test_extract_stages import evidence, passages

    first, = passages(["Conser-"])
    footer, last = passages(["12", "vation"])
    last = replace(last, id="p2_s0", page=2, index=0)
    footer = replace(footer, id="p1_s1", index=1, label="PageFooter")
    source = evidence([first, footer, last])
    blocks = {p.id: {"raw_text": p.text} for p in source.passages}
    continuation_hints(SourceTools(source), blocks)
    assert blocks[last.id] == {"raw_text": "vation", "possible_continuation_of": first.id}
    blocks[last.id].pop("possible_continuation_of")
    gap = replace(footer, id="p1_s2", index=2, status="error")
    continuation_hints(SourceTools(replace(source, withheld=(gap,))), blocks)
    assert blocks[last.id] == {"raw_text": "vation"}


def test_pre_tags_have_exact_local_offsets_and_skip_impossible_dates():
    from experiments.source_tools.document_ir import pre_tags
    text = "Ref 2025-02-30, paid EUR 9,50 on 2024-02-29 for a 2 \u00d7 3 cm print, id 4kgX."
    assert [(tag["type"], text[tag["start"]:tag["end"]]) for tag in pre_tags(text)] == [
        ("price", "EUR 9,50"), ("date", "2024-02-29"), ("measurement", "2 \u00d7 3 cm")]
