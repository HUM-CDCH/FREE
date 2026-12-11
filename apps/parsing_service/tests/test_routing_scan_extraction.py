from experiments.extraction.manifest import read
from experiments.extraction.routing_scan_extract import PROTOCOL, project_ocr
from experiments.extraction.routing_scan_score import iou, word_rectangle
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import archive_fields


def test_scan_protocol_selects_an_archival_string():
    config = read(PROTOCOL)
    schema = Schema.model_validate({"recordDescription": config["recordDescription"], "schemaNodes": [config["field"]]})
    assert set(archive_fields(schema.record_nodes)) == {("value",)}


def test_ocr_geometry_preserves_line_bounds_and_selects_only_words_intersecting_spans():
    words = [{"text": "Colore", "box": [0, 0, 12, 4]}, {"text": "blu", "box": [20, 0, 25, 4]}]
    ocr = {"doc_id": "sample", "image_width": 40, "image_height": 20, "lines": [
        {"text": "Colore blu", "box": [0, 0, 25, 4], "words": words},
        {"text": "cielo", "box": [20, 6, 30, 10], "words": [{"text": "cielo", "box": [20, 6, 30, 10]}]}]}
    evidence = project_ocr(ocr)
    assert evidence.passages[0].bbox_pt == (0, 0, 25, 4)
    assert all(p.ocr and p.precision == "segment" for p in evidence.passages)
    spans = [{"segment": "p1_s0", "start": 6, "end": 10}, {"segment": "p1_s1", "start": 0, "end": 5}]
    assert word_rectangle({"location": {"spans": spans}}, ocr["lines"]) == (20, 0, 30, 10)
    assert word_rectangle({"context": spans[:1]}, ocr["lines"]) == (20, 0, 25, 4)
    assert word_rectangle({"bbox_pt": [0, 0, 25, 4]}, ocr["lines"]) is None
    assert iou((20, 0, 30, 10), (20, 0, 30, 5)) == 0.5
