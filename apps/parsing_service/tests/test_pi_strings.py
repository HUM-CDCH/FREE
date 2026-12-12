"""Lossless Unicode at the native Pi boundary and rejection before workspace/application writes."""
from io import StringIO
import json
from types import SimpleNamespace

import pytest

from kei_exp.kie.extract import pi_runtime
from kei_exp.kie.extract.pi_values import require_storable
from tests.test_extract_stages import evidence, passages


def process():
    return SimpleNamespace(stdin=StringIO(), stdout=StringIO('{"type":"done","stopReason":"stop"}\n'),
                           kill=lambda: pytest.fail("unexpected timeout"))


def test_bridge_sends_unicode_separators_in_one_frame():
    text = "A\u2028😀\u2029e\u0301"
    child = process()
    assert pi_runtime.exchange(child, {"text": text, "literal": r"\u2028"}) == {"type": "done", "stopReason": "stop"}
    frame, = child.stdin.getvalue().splitlines()
    assert json.loads(frame) == {"text": text, "literal": r"\u2028"}


@pytest.mark.parametrize("bad", ["\0", "\ud800"])
def test_source_packing_and_protocol_reject_unrepresentable_text(tmp_path, bad):
    source = evidence(passages(["A" + bad + "B"]))
    with pytest.raises(ValueError, match="NUL or a lone surrogate"):
        pi_runtime.pack_workspace(tmp_path, source)
    assert not list(tmp_path.glob("pages-*.txt"))

    child = process()
    with pytest.raises(ValueError, match="NUL or a lone surrogate"):
        pi_runtime.exchange(child, {"content": bad})
    assert child.stdin.getvalue() == ""


@pytest.mark.parametrize("bad", [2**53, -(2**53), float("nan"), float("inf")])
def test_require_storable_rejects_unsafe_numbers(bad):
    with pytest.raises(ValueError):
        require_storable({"v": bad})
