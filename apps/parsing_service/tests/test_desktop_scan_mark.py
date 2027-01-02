"""Historical Desktop placement shares RapidOCR with the service and has its own round budget."""
from collections import OrderedDict
import time
from types import SimpleNamespace

import numpy as np
import pytest

from kei_exp.kie import local_ocr
from kei_exp.kie.extract import scan_mark
from kei_exp.kie.extract.value_mark import place_links
from tests.test_scan_mark import scan_run
from tests.test_value_mark import PARAGRAPH, assert_at, located


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    monkeypatch.setenv("FREE_RAPIDOCR_DIR", str(tmp_path / "missing"))
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())


def test_missing_download_and_expired_round_use_only_the_original_anchor(desktop, monkeypatch, tmp_path):
    monkeypatch.setattr(local_ocr, "read_words", lambda *args, **kwargs: pytest.fail("unexpected crop read"))
    pdf, passage, _ = scan_run(tmp_path, PARAGRAPH)
    link = located(passage, "1962")
    assert not scan_mark.available()
    assert place_links([link], [passage], pdf, desktop_deadline=time.monotonic() + 100)["placed"] == 0
    monkeypatch.setattr(local_ocr, "available", lambda *, desktop: desktop)
    result = place_links([link], [passage], pdf, desktop_deadline=time.monotonic() + scan_mark.SHORTEST - 1)
    assert result["scan: out of time"] == 1
    assert link == located(passage, "1962")
    assert not scan_mark._READINGS


def test_desktop_checks_availability_before_reusing_a_crop_and_keeps_service_readings_separate(
        desktop, monkeypatch, tmp_path):
    pdf, passage, words = scan_run(tmp_path, PARAGRAPH)
    reads = []

    def read_words(image, *, seconds, desktop):
        reads.append((desktop, seconds))
        return [local_ocr.Word(text, tuple(n + scan_mark.PAD_PX for n in box), line)
                for text, box, line in words]

    monkeypatch.setattr(local_ocr, "read_words", read_words)
    with monkeypatch.context() as service:
        service.delenv("FREE_DESKTOP")
        assert place_links([located(passage, "1962")], [passage], pdf)["scan"] == 1

    with monkeypatch.context() as installed:
        installed.setattr(local_ocr, "available", lambda *, desktop: desktop)
        for _ in range(2):
            link = located(passage, "1962")
            deadline = time.monotonic() + scan_mark.ROUND_SECONDS
            assert place_links([link], [passage], pdf, desktop_deadline=deadline)["scan"] == 1
            box, = link["value_boxes_pt"]
            assert_at(box, 72, 142, 5, 9)

    # A new round without the verified download cannot reuse either cached reading.
    link = located(passage, "1962")
    deadline = time.monotonic() + scan_mark.ROUND_SECONDS
    assert place_links([link], [passage], pdf, desktop_deadline=deadline)["placed"] == 0
    assert link == located(passage, "1962")
    assert reads == [(False, 30), (True, 30)]


def test_a_desktop_round_limits_each_reading_to_the_time_left(desktop, monkeypatch):
    limits = []
    image = np.full((90, 300), 255, dtype=np.uint8)
    anchor = (10.0, 10.0, 60.0, 20.0)

    def read_words(image, *, desktop, seconds):
        assert desktop
        limits.append(seconds)
        return []

    monkeypatch.setattr(local_ocr, "read_words", read_words)
    monkeypatch.setattr(scan_mark, "time", SimpleNamespace(monotonic=lambda: 100.0))
    assert scan_mark.ROUND_SECONDS == 45
    for left, result in [(45, "nothing read"), (10, "nothing read"), (5, "nothing read"), (4.99, "out of time")]:
        scan_mark._READINGS.clear()
        page = scan_mark.Page(image, 100.0 + left, desktop=True)
        assert page.place("amber", [(0, 5)], anchor) == result
    assert limits == [30, 10, 5]


def test_a_desktop_reading_cut_short_by_its_round_is_not_kept(desktop, monkeypatch):
    calls = []
    image = np.full((90, 300), 255, dtype=np.uint8)
    anchor = (10.0, 10.0, 60.0, 20.0)
    now = 0.0

    def read_words(image, *, desktop, seconds):
        nonlocal now
        calls.append(seconds)
        now += seconds
        return None

    monkeypatch.setattr(local_ocr, "read_words", read_words)
    monkeypatch.setattr(scan_mark, "time", SimpleNamespace(monotonic=lambda: now))
    assert scan_mark.Page(image, now + 8, desktop=True).place("amber", [(0, 5)], anchor) == "out of time"
    assert not scan_mark._READINGS
    # A later round retries once. A failure with the entire allowance stays cached.
    for _ in range(2):
        page = scan_mark.Page(image, now + scan_mark.ROUND_SECONDS, desktop=True)
        assert page.place("amber", [(0, 5)], anchor) == "not read"
    assert calls == [8, 30]
