import json

from kei_exp.workflows.streamed_fields import StreamedFields


def test_nested_strings_grow_and_close_at_the_quote():
    fields = StreamedFields()
    fields.feed('{"list":[{"a/b~":"A')
    assert fields.preview() == {"values": {"list": [{"a/b~": "A"}]},
                                "open": [["list"], ["list", 0], ["list", 0, "a/b~"]]}
    fields.feed('B"')
    assert fields.preview() == {"values": {"list": [{"a/b~": "AB"}]}, "open": [["list"], ["list", 0]]}
    fields.feed('}],"num":1')
    assert "num" not in fields.preview()["values"]
    fields.feed('2,"other":null}')
    assert fields.preview() == {"values": {"list": [{"a/b~": "AB"}], "num": 12, "other": None}, "open": []}


def test_json_escapes_split_at_every_character():
    value = {"": ['🎉\t"\\\n', [], {}, True, False, None, 1.2e-8], "value": {"quote": "ok"}}
    fields = StreamedFields()
    for char in "<think>{ignore}</think>\n```json\n" + json.dumps(value) + "\n```":
        fields.feed(char)
        json.dumps(fields.preview(), ensure_ascii=False).encode()
    assert fields.preview() == {"values": value, "open": []}


def test_catalog_uses_template_structure_to_unwrap_candidates():
    from kei_exp.workflows.streamed_fields import catalog_values

    fields = StreamedFields()
    fields.feed('{"list":[{"value":{"value":"ab')
    nodes = [{"name": "list", "type": "array", "children": [{"name": "value", "type": "string"}]}]
    view = catalog_values(fields.preview(), nodes)
    assert view["values"] == {"list": [{"value": "ab"}]}
    assert ["list", 0, "value"] in view["open"]
    fields.feed('","quote":"copied')
    assert ["list", 0, "value"] not in catalog_values(fields.preview(), nodes)["open"]


def test_literal_newline_and_invalid_delimiter():
    fields = StreamedFields()
    fields.feed('{"a":"one\ntwo"')
    assert fields.preview() == {"values": {"a": "one\ntwo"}, "open": []}
    fields.feed('"b":0}')
    assert fields.preview() == {"values": {}, "open": []}


def test_model_checks_a_closed_field_while_the_stream_continues(monkeypatch):
    from threading import Event
    from types import SimpleNamespace
    from kei_exp.workflows import preview_support as support
    from kei_exp.kie.extract.contexts import Context
    from kei_exp.workflows.durable_extract import FieldPreview

    source = {"runId": "pinned", "generation": "generation"}
    passage = SimpleNamespace(id="p1_s1", text="The title is Blue skies.")
    monkeypatch.setattr(support, "source_contexts", lambda *pin: (Context((passage,)),) if pin == tuple(source.values()) else ())
    entered, finish = Event(), Event()
    def score(pairs):
        assert len(pairs) == 1 and pairs[0][0] == passage.text
        entered.set()
        assert finish.wait(3)
        return [0.98]
    check = support.check_batch
    monkeypatch.setattr(support, "check_batch", lambda pin, items: check(pin, items, score=score))
    sent = []
    monkeypatch.setattr("kei_exp.workflows.durable_extract.show", lambda key, view: sent.append(view))
    checks = support.PreviewSupport(source)
    stream = FieldPreview(0, None, support=checks)
    try:
        stream.feed('{"title":"Blue skies","nested":[{"text":"gro')
        assert entered.wait(3)
        stream.feed('wing')
        stream.done()
        assert sent[-1]["values"]["nested"][0]["text"] == "growing"
        assert not sent[-1]["checks"]
        finish.set()
        checks.future.result(timeout=3)
        stream.done()
        assert sent[-1]["checks"] == [{"path": ["title"], "value": "Blue skies", "status": "supported", "anchor": "a_p1_s1"}]
        assert ["nested", 0, "text"] in sent[-1]["open"]
    finally:
        finish.set()
        checks.close()


def test_first_field_streams_even_after_slow_prefill(monkeypatch):
    from kei_exp.workflows import durable_extract as workflow

    clock = [1.]
    titles = []
    monkeypatch.setattr(workflow, "monotonic", lambda: clock[0])
    monkeypatch.setattr(workflow, "show", lambda key, view: titles.append(view["values"].get("heading")))
    stream = workflow.FieldPreview(0, None)
    clock[0] += 12
    stream.feed('{"heading":')
    for delta in ['"A', ' book', ' title"']:
        clock[0] += .11
        stream.feed(delta)
    assert titles == [None, "A", "A book", "A book title"]
