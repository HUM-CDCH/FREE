"""Article gate expectations are recorded before its first provider interaction."""
import json
from types import SimpleNamespace

import pytest

from experiments.pi_article import pilot
from kei_exp.kie.extract import pi_resources
from tests.test_extract_stages import evidence, passages


@pytest.mark.parametrize('gate,value,fields,field_id,outcome', [
    ('article', None, ['title'], None, '--expect reading'),
    ('article', '  ', ['title'], 'title', '--expect reading'),
    ('article', 'one', ['title', 'other'], None, '--expect-field'),
    ('article', 'one', ['title'], 'missing', '--expect-field'),
    ('article', 'one', ['invalid'], 'invalid', 'quoted record scalar'),
    ('article', ' one ', ['title'], None, {'gate': 'article', 'expectedField': 'title', 'expectedValue': ' one '}),
    ('article', 'one', ['title', 'other'], 'other', {'gate': 'article', 'expectedField': 'other', 'expectedValue': 'one'}),
    ('turn', None, ['title', 'other'], None, None),
    ('diagnostic', None, ['title', 'other'], None, None),
])
def test_preregister_article_gate_before_requesting_resources(tmp_path, monkeypatch, gate, value, fields, field_id, outcome):
    schema = tmp_path / 'schema.json'
    schema.write_text(json.dumps({'recordScope': 'document', 'recordDescription': 'An Article',
                                 'schemaNodes': [{'id': field, 'name': field, 'type': 'string',
                                                  **({'valueSource': 'source-filename'} if field == 'invalid' else {})}
                                                 for field in fields]}))
    output = tmp_path / 'private'
    args = SimpleNamespace(schema=schema, run=tmp_path, gate=gate, expect=value, expect_field=field_id,
                           output=output, model='fixture', endpoint='fixture', backend='vllm')
    monkeypatch.setattr(pilot, 'load', lambda _: evidence(passages(['A printed passage.'])))

    class ResourcesRequested(Exception):
        pass

    def before_provider(*args, **kwargs):
        assert not isinstance(outcome, str)
        report = output / 'report.json'
        assert (json.loads(report.read_text()) if report.exists() else None) == outcome
        raise ResourcesRequested

    monkeypatch.setattr(pi_resources, 'resource_pins', before_provider)
    if isinstance(outcome, str):
        with pytest.raises(ValueError, match=outcome):
            pilot.execute(args)
        assert not output.exists()
    else:
        with pytest.raises(ResourcesRequested):
            pilot.execute(args)


def test_turn_gate_accepts_a_larger_served_context_without_loosening_replay():
    report = {'killed': True, 'replayed': True, 'canonicalTextInCompletedTurn': True, 'attemptsForKilledCapture': 1}
    for size in (32768, 65536):
        assert pilot.passed_turn_gate({**report, 'servedContext': size}, 32768)
    assert not pilot.passed_turn_gate({**report, 'servedContext': 65536, 'replayed': False}, 32768)
    assert not pilot.passed_turn_gate({**report, 'servedContext': None}, 32768)
    with pytest.raises(RuntimeError, match='smaller'):
        pilot.passed_turn_gate({**report, 'servedContext': 8192}, 32768)


def test_printed_readings_keep_the_json_type_and_coarse_context_order(monkeypatch):
    from dataclasses import replace
    from kei_exp.kie.extract.pi_tools import ArticlePiTools
    from tests.test_pi_tools import schema

    first, second = passages(['true 7 1,5', 'river bank'])
    source = evidence([replace(first, extent='input'), second])
    nodes = [{'id': key, 'name': key, 'type': kind} for key, kind in
             [('flag', 'boolean'), ('count', 'integer'), ('ratio', 'number'), ('label', 'string')]]
    domain = ArticlePiTools(source, schema(*nodes))
    domain.execute('read', {'segment': first.id})
    values, candidates, exported = [], [], {}
    for key, literal, value in [('flag', 'true', True), ('count', '7', 7), ('ratio', '1,5', 1.5),
                                ('label', 'true 7 1,5\nriver bank', 'true 7 1,5\nriver bank')]:
        args = {'first': first.id, 'last': second.id} if key == 'label' else {'first': first.id, 'text': literal}
        anchor = domain.execute('select_span', args)['anchor']
        candidate = domain.execute('propose', {'field': key, 'anchor': anchor, 'value': value}, capture_id='capture')['candidate']
        assert 'location' not in candidate['evidence'] and candidate['evidence']['precision'] == 'input'
        candidates.append(candidate)
        values.append({'id': key, 'fieldId': key, 'modelValue': value, 'node': {'name': key}, 'processing': 'saved',
                       'grounding': 'grounded', 'evidence': [{'producer': candidate['evidence']}]})
        exported[key] = value

    verified = pilot.grounded_readings(source, {'capture'}, candidates, values)
    pin, models = {}, {'fields': 'instruct', 'reasoning': 'instruct'}
    page = {'values': values, 'exported': {'records': [exported]}, 'settings': {'pi': pin}, 'models': models,
            'selections': [{'pi': pin, 'models': models}]}
    monkeypatch.setattr(pilot, 'app_fixture', lambda *args, **kwargs: page)

    def counts(expected, field):
        report = pilot.review_export_counts(None, {'account': 'fixture', 'extraction': 'trial'}, verified, pin, expected, field)
        return report['appReviewExpectedGroundedValues'], report['appExportExpectedGroundedValues']

    assert len(verified) == 4
    for candidate in verified:
        assert counts(candidate['reading'], candidate['fieldId']) == (1, 1)
    assert counts('true', 'count') == (0, 0)
    exported['flag'] = 1
    assert counts('true', 'flag') == (1, 0)
    values[0]['modelValue'] = 1
    assert counts('true', 'flag') == (0, 0)
    label = candidates[-1]
    spans = list(reversed(label['sourceRef']['spans']))
    # The producer's order and the physical reading order must both agree with the receipt.
    values[-1]['evidence'] = [{'producer': {**label['evidence'], 'context': spans}}]
    assert counts(verified[-1]['reading'], 'label') == (0, 0)
    reversed_receipt = {**label, 'sourceRef': {**label['sourceRef'], 'spans': spans}}
    assert not pilot.grounded_readings(source, {'capture'}, [reversed_receipt], values)
