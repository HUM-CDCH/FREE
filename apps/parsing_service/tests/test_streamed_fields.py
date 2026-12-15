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

def test_source_selections_are_previewed_only_when_closed_on_the_pinned_text():
    from kei_exp.kie.extract.source_batch import source_preview
    from tests.test_article_source_batch import SCHEMA
    from tests.test_extract_stages import evidence, passages

    fields = StreamedFields()
    loads = []
    def source():
        loads.append(True)
        return evidence(passages(["Printed title", "Other title"]))
    project = source_preview(SCHEMA.record_nodes, source)
    fields.feed('{"title":"@1')
    assert project(fields.preview())["values"] == {"title": None}
    assert not loads
    fields.feed('","entries":"@r')
    assert project(fields.preview())["values"] == {"title": "Printed title", "entries": None}
    fields.feed('ows"}')
    assert project(fields.preview())["values"] == {"title": "Printed title", "entries": None}
    assert len(loads) == 1

    # A null entry in the wire array must not shift the path of a still-streaming source selector.
    from kei_exp.kie.extract.schema import Node
    inferred = Node(id="i", name="inferred", type="integer", evidencePolicy="derived")
    project = source_preview([*SCHEMA.record_nodes, inferred], source)
    fields = StreamedFields()
    fields.feed('{"entries":[null,{"description":"@1')
    assert project(fields.preview())["values"] == {"entries": [None, {"description": None}]}
    fields.feed('"}]}')
    assert project(fields.preview())["values"] == {"entries": [None, {"description": "Printed title"}]}
