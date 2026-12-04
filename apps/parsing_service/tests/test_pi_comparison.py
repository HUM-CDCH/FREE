from types import SimpleNamespace
import pytest

from experiments.pi_article.comparison import compare, telemetry


def test_overlapping_inference_and_missing_usage():
    rows = [{'start': 2, 'end': 6, 'usage': {'prompt_tokens': 10, 'completion_tokens': 3}, 'toolFeedbackBytes': 4},
            {'start': 4, 'end': 7, 'usage': {}, 'toolFeedbackBytes': 7}]
    got = telemetry(rows, 1, 10)
    assert got['wallSeconds'] == 9
    assert got['inferenceHttpSeconds'] == 5
    assert got['outsideInferenceHttpSeconds'] == 4
    assert got['toolFeedbackBytesAcrossRequests'] == 11
    assert got['inputTokens'] is got['outputTokens'] is got['reasoningTokens'] is None


def test_pair_uses_gold_multiplicity_and_requires_identical_pins():
    pins = {'generation': 'g', 'digest': 'd', 'run_id': 'r', 'schema': 's'}
    run = SimpleNamespace(**pins)
    gold = {'fields': ['site'], 'records': [{'site': ['A','A','B']}], 'exhaustive': True}
    cells = [{'arm': arm, 'pins': pins.copy(), 'state': 'COMPLETED', 'telemetry': {}, 'started': 2,
              'artifact': {'records':[{'site': found}], 'evidence': []},
              'snapshots': [{'at': 3, 'values':[{'node':{'name':'site'}, 'modelValue':['A'], 'processing':'saved'}]}]}
             for arm, found in [('pi', ['A','A','A']), ('article', ['B'])]]
    result = compare(run, gold, cells)['conditions']
    assert result['pi']['excessRepeatedGoldListClaims'] == 1
    assert result['pi']['listLeafRecall'] == 2/3
    assert result['pi']['fieldMicro']['fp'] == 1
    assert result['article']['firstGoldMatchedSnapshotSeconds'] == 1
    cells[0]['pins']['schema'] = 'another-schema'
    with pytest.raises(ValueError, match='differ'):
        compare(run, gold, cells)
