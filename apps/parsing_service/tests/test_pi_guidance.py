import json
from copy import deepcopy

from kei_exp.kie.extract.durable import field_meaning
from kei_exp.kie.extract.pi_guidance import compose_guidance


def test_pi_composes_compatible_edits_on_its_wire_with_reply_space_reserved():
    old = {"id": "record", "name": "item", "type": "object", "children": [
        {"id": "city", "name": "town", "type": "string", "descriptionSource": "suggested", "description": "Hidden note"}]}
    node = {**old, "children": [{**old["children"][0], "name": "place"}]}
    tree = {"schemaNodes": [node]}
    accepted = {"id": "c1", "fieldId": "record", "node": old, "meaning": field_meaning(old),
                "value": {"town": "Paris"}, "sourceContext": {"sourceRevisionId": "previous-source"}}
    oversized = {**accepted, "id": "c2", "value": {"town": "Large optional example " * 50}}
    outdated = {**accepted, "id": "c3", "meaning": "previous type"}
    revisions = [{"id": item["id"], "candidate": item} for item in (accepted, outdated, oversized)]
    wire = {"messages": [{"role": "system", "content": "Extract the requested field."},
                         {"role": "user", "content": "Admitted document."}],
            "tools": [{"type": "function", "function": {"name": "read"}}], "max_tokens": 64}
    before = deepcopy(wire)
    trials = []
    def count(body):
        trials.append(body)
        return 64 if "Large optional example" in body["messages"][0]["content"] else 36

    actual, examples, omissions = compose_guidance(tree, revisions, wire, count=count, ctx=100, reserve=64)
    assert wire == before and actual == trials[0] and len(trials) == 2
    assert actual["tools"] == before["tools"] and actual["messages"][1:] == before["messages"][1:]
    assert examples == [accepted]
    assert omissions == [{"id": "c3", "reason": "incompatible"}, {"id": "c2", "reason": "budget"}]
    text = actual["messages"][0]["content"]
    assert text.startswith(before["messages"][0]["content"])
    assert "Hidden note" not in text and "patterns only" in text
    projected, = json.loads(text.rsplit("\n", 1)[1])
    assert projected["value"] == {"place": "Paris"} and projected["sourceContext"] == accepted["sourceContext"]


def test_pi_can_prepend_guidance_to_a_wire_without_system_and_skips_empty_cuts():
    node = {"id": "year", "name": "year", "type": "integer"}
    tree = {"schemaNodes": [node]}
    wire = {"messages": [{"role": "user", "content": "Extract year"}], "max_tokens": 12}
    def forbid(_):
        raise AssertionError("an empty correction cut must not invoke a tokenizer")
    assert compose_guidance(tree, [], wire, count=forbid, ctx=100, reserve=12) == (wire, [], [])
    candidate = {"fieldId": "year", "node": node, "meaning": field_meaning(node), "value": 1816}
    revised, _, _ = compose_guidance(tree, [{"id": "c", "candidate": candidate}], wire,
                                     count=lambda _: 10, ctx=22, reserve=12)
    assert revised["messages"][0]["role"] == "system" and revised["messages"][1:] == wire["messages"]
