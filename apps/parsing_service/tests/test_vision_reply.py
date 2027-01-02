"""Synthetic checks of the vision JSON boundary."""

from decimal import Decimal, InvalidOperation, localcontext

from kei_exp.kie.vision.reply import format_field_path, parse_field_path, parse_model_reply, parse_refs


def test_citation_paths_normalize_syntax_without_changing_field_names():
    for field in ('a.b', 'a', 'a\n', 'Ω', '1', '[]', 'a\\b"c'):
        steps = ["records", 0, field]
        path = format_field_path(steps)
        assert parse_field_path(path) == steps
        assert list(parse_refs([[path, 1]], 1)) == [path]
    refs = parse_refs([['records[00]["a.b"]', 1], ['records[0].a.b', 2]], 2)
    assert refs['records[0]["a.b"]'].page == 1
    assert refs["records[0].a.b"].page == 2


def test_continues_prev_is_optional_and_strictly_boolean() -> None:
    nested = parse_model_reply('{"data":{"continues_prev":true}}')
    assert nested.ok and not nested.continues_prev
    for literal, expected in (("true", True), ("false", False)):
        raw = '{"data":{},"refs":[],"more":false,"cursor":null,"continues_prev":' + literal + "}"
        env = parse_model_reply(raw)
        assert env.ok and env.continues_prev is expected

    for invalid in ("null", "0", "1", '"true"', "[]", "{}", r'true,"continues_\u0070rev":false'):
        prefix = '{"data":{"a":1},"continues_prev":' + invalid
        assert not parse_model_reply(prefix + "}").ok
        assert not parse_model_reply(prefix, finish="length").ok


def test_salvaged_envelope_never_requests_a_join() -> None:
    for raw in (
        '{"data":{"a":1},"continues_prev":tr',
        '{"data":{"a":1},"continues_prev":true',
        '{"continues_prev":true,"data":{"a":1,"b":',
    ):
        env = parse_model_reply(raw, finish="length")
        assert env.ok and env.salvaged and env.more
        assert env.data == {"a": 1} and not env.continues_prev
        assert not parse_model_reply(raw, finish="stop").ok


def test_unfinished_array_item_never_contributes_fields_or_paths() -> None:
    prefix = '{"data":{"outer.name":{"rows":[{"n":1.2345678901234567890},'
    item = r'{"nested":[-3.45e-6,true,null,{"s":"\ud83d\ude00\\\""}]}'
    for end in range(len(item)):
        env = parse_model_reply(prefix + item[:end], finish="length")
        assert env.ok and env.salvaged
        assert env.data == {"outer.name": {"rows": [{"n": Decimal("1.2345678901234567890")}]}}
        assert env.truncated_path == ("outer.name", "rows")
        assert env.unclosed_objects == ((), ("outer.name",))
    assert parse_model_reply(prefix + item + "]}}}").ok


def test_array_root_retains_only_committed_items() -> None:
    prefix = '{"data":[1,{"n":2},3'
    env = parse_model_reply(prefix, expected_root="array", finish="length")
    assert env.ok and env.salvaged and env.data == [1, {"n": 2}]
    assert env.truncated_path is None and not env.unclosed_objects
    assert not parse_model_reply(prefix + "e- ", expected_root="array", finish="length").ok
    assert not parse_model_reply(prefix, expected_root="object", finish="length").ok


def test_decimal_overflow_cannot_become_nan_with_traps_disabled() -> None:
    raw = '{"data":{"a":1,"n":1e99999999999999999999'
    with localcontext() as context:
        context.traps[InvalidOperation] = False
        assert not parse_model_reply(raw + "}}").ok
        assert not parse_model_reply(raw, finish="length").ok
