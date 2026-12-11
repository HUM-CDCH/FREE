"""Protocol checks with constructed forms. These fixtures are excluded from the measured cohort."""
import pytest

from experiments.extraction.routing_scans import fetch, parse_tsv, query_for
from experiments.extraction.routing_scan_retrieval import contains_center, retrieve, review


def entity(index, label, text, links=()):
    return {"id": index, "label": label, "text": text, "linking": list(links), "words": [{"text": text}]}


def test_only_explicit_single_answer_links_and_unique_field_names_are_eligible():
    doc = {"id": "test", "document": [entity(1, "question", "Town"), entity(2, "answer", "Lyon"),
           entity(3, "question", "Zip", [[3, 4]]), entity(4, "answer", "123", [[4, 3]])]}
    assert [e["id"] for e in query_for(doc)] == [3, 4]
    doc["document"].append(entity(5, "question", "ZIP:"))
    assert query_for(doc) is None
    doc["document"].pop()
    doc["document"].append(entity(6, "answer", "222", [[3, 6]]))
    assert query_for(doc) is None


def sample_page():
    raw = ("level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
           "1\t1\t0\t0\t0\t0\t0\t0\t800\t1200\t-1\t\n"
           "5\t1\t1\t1\t1\t1\t20\t50\t30\t10\t99\tCode\n"
           "5\t1\t1\t1\t1\t2\t60\t51\t60\t10\t98\t123\n"
           "5\t1\t2\t1\t1\t1\t40\t75\t80\t10\t97\tOther\n")
    (width, height), lines = parse_tsv(raw)
    return {"doc_id": "paper", "image_width": width, "image_height": height, "lines": lines, "elapsed_seconds": 1.0}


def test_lines_keep_word_boxes_and_reading_order_separate_from_reference_geometry():
    page = sample_page()
    assert [line["id"] for line in page["lines"]] == ["L0001", "L0002"]
    assert page["lines"][0]["box"] == [20, 50, 120, 61]
    anchor, selected = retrieve("Code", page)
    assert anchor == (20, 50, 50, 60) and [w["text"] for w in selected[0]] == ["123"]
    case = {"question_id": "Q", "doc_id": "paper", "field_label": "Code", "split": "dev"}
    gold = {"question_id": "Q", "doc_id": "paper", "value": "123", "question_box": [20, 50, 50, 60],
            "answer_box": [60, 51, 120, 61], "answer_words": [{"text": "123", "box": [60, 51, 120, 61]}]}
    measured = review(case, page, gold)
    assert measured["retrieval_top1_value_exact"] and measured["verbatim_value_in_box"]
    assert measured["exact_reference_answer_words"] == 1
    gold["answer_box"] = [20, 50, 50, 60]  # same OCR line contains both key and value
    assert not review(case, page, gold)["retrieval_top1_box_hit"]
    assert not contains_center([0, 0, 10, 10], [9, 2, 11, 6])


def test_fetch_rejects_modified_local_inputs_before_any_download(tmp_path):
    (tmp_path / "it.val.json").write_text("wrong")
    with pytest.raises(ValueError, match="upstream pin"):
        fetch(tmp_path)
