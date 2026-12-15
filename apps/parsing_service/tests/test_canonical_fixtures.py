import json
from datetime import datetime
from hashlib import sha256
from pathlib import Path

import pytest
from pydantic import RootModel

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract.durable import digest, field_meaning
from kei_exp.kie.extract.schema import Node


FIXTURE = Path(__file__).resolve().parents[3] / "packages/contracts-fixtures/canonical.json"
cases = json.loads(FIXTURE.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", cases["canonical"].values(), ids=cases["canonical"])
def test_canonical_bytes_and_digest(case):
    actual = canonical_json(case["input"])
    assert actual == case["canonical"].encode("utf-8")
    assert sha256(actual).hexdigest() == case["sha256"]
    assert digest(case["input"]) == case["sha256"]


def test_pydantic_model_uses_json_mode():
    case = cases["canonical"]["timestamp"]
    model = RootModel[dict[str, datetime]].model_validate(case["input"])
    assert canonical_json(model) == case["canonical"].encode("utf-8")


# These Python values have no JSON literal to put in the shared file.
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_nonfinite_numbers_have_no_canonical_bytes(value):
    with pytest.raises(ValueError):
        canonical_json([value])


@pytest.mark.parametrize("value", cases["rejectsUtf8"].values(), ids=cases["rejectsUtf8"])
def test_lone_surrogates_have_no_canonical_bytes(value):
    with pytest.raises(UnicodeEncodeError):
        canonical_json(value)


@pytest.mark.parametrize("case", cases["fieldMeaning"].values(), ids=cases["fieldMeaning"])
def test_field_meaning(case):
    for node in case["nodes"]:
        Node.model_validate(node)
        assert field_meaning(node) == case["sha256"]
