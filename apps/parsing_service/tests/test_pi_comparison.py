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


def test_registered_occurrence_scores_retained_and_ordered_evidence():
    from experiments.pi_article.comparison import _registered_scores

    source = SimpleNamespace(by_id=lambda s: SimpleNamespace(id=s, text='one two', table=None))
    gold = {'record': {'observations': [{'id': 1, 'word': 'one'}, {'id': 2, 'word': 'one'}], 'difference': 1},
            'readings': []}
    first = {'segment': 'p', 'start': 0, 'end': 3}
    second = {'segment': 'p', 'start': 4, 'end': 7}
    for i, row in enumerate(gold['record']['observations']):
        for name, value in row.items():
            gold['readings'].append({'path': ['observations', i, name], 'value': value, 'anchors': [first]})
    gold['readings'].append({'path': ['difference'], 'value': 1, 'anchors': [first, second]})
    rubric = {'kind': 'occurrences', 'provenance': 'controlled', 'rowPath': ['observations'], 'rowIdentity': 'id'}
    rows = [*reversed(gold['record']['observations']), gold['record']['observations'][0]]
    def saved(name, value, evidence):
        return {'id': name, 'node': {'name': name}, 'modelValue': value, 'evidence': [{'producer': e} for e in evidence]}
    link = {'path': ['records', 0, 'difference'], 'segment': 'p', 'location': {'spans': [second, first]}}
    snapshots = [{'at': 3, 'values': [saved('difference', 1, [link])]},
                 {'at': 4, 'values': [saved('observations', rows, [])]}]
    cell = {'state': 'TIMEOUT', 'started': 1, 'snapshots': snapshots, 'telemetry': {}}
    result = _registered_scores(source, gold, rubric, cell)
    got = result['quality']['retained']
    assert result['quality']['final'] is None
    assert (got['tp'], got['fp'], got['fn'], got['complete_correct_rows'], got['duplicate_row_ids']) == (5, 2, 0, 2, 1)
    assert got['derived_all_operands_located'] == 1 and got['derived_ordered_operands_located'] == 0
    assert got['correct_and_attributed_paths'] == 0
    assert result['firstGoldMatchSeconds'] == 2


def test_registered_development_equivalences_and_reviewable_loss():
    from experiments.pi_article.comparison import _registered_scores, _review_loss

    source = SimpleNamespace(by_id=lambda s: SimpleNamespace(id=s, text='a-b', table=None))
    raw = {'classes': [{'id': 'c1', 'text': 'A-B', 'field': 'words'}],
           'candidates': [{'field': 'words', 'text': 'a-b', 'class': 'c1', 'verdict': 'IN'},
                          {'field': 'words', 'text': 'maybe', 'verdict': 'UNSURE'}]}
    rubric = {'kind': 'classes', 'provenance': 'controlled', 'fields': ['words']}
    cell = {'state': 'COMPLETED', 'started': 0, 'telemetry': {},
            'artifact': {'records': [{'words': ['A–B', 'a-b', 'maybe', 'new']}],
                         'evidence': [{'path': ['records', 0, 'words', 0], 'segment': 'p'}]}}
    result = _registered_scores(source, raw, rubric, cell)['quality']['final']['fields']['words']
    assert (result['tp'], result['fp_dup'], result['fp_unjudged'], result['unsure'], result['correct_classes_with_linked_literal']) == (1, 1, 1, 1, 1)
    counts = _review_loss({'traceComplete': False, 'rows': [{'useful': True, 'inPrimary': False, 'inReview': True}]})
    assert counts['availableInReview'] == 1 and counts['lost'] == 0 and counts['totalUsefulLost'] is None


def test_registered_deadline_mismatch_and_old_cell_reference_digest():
    from experiments.pi_article.comparison import registered_compare
    from kei_exp.kie.extract.durable import digest

    source = SimpleNamespace(generation='g', digest='d', run_id='r')
    pins = {'generation': 'g', 'digest': 'd', 'run_id': 'r', 'schema': digest({}), 'temperature': 0, 'thinking': False,
            'commit': 'commit', 'cleanExecutionInputs': True, 'deadlineSeconds': 123,
            'configuration': {'maxAttempts': 10, 'contextTokens': 100}}
    cells = [{'arm': arm, 'pins': pins.copy(), 'state': 'TIMEOUT', 'snapshots': [], 'started': 0, 'telemetry': {}}
             for arm in ('pi', 'article')]
    reg = {'commit': 'commit', 'schedule': [['case', arm] for arm in ('pi','article')], 'timeoutSeconds': 123,
           'maxAttempts': 10, 'context': 100, 'temperature': 0, 'thinking': False,
           'inputs': {'case': {'gold': 'gold', 'schema': 'schema', 'source': 'd'}}}
    args = (source, {'originalReferenceDigest': 'reference'}, {'kind': 'classes', 'fields': ['word'], 'provenance': 'test'},
            cells, reg, 'case')
    kwargs = dict(gold_sha='gold', schema_sha='schema', schema={}, class_reference={'candidates': [], 'classes': []},
                  class_reference_sha='reference')
    assert registered_compare(*args, **kwargs)['deadlineSeconds'] == 123
    with pytest.raises(ValueError, match='original pinned'):
        registered_compare(*args, **{**kwargs, 'class_reference_sha': 'foreign'})
    for c in cells:
        c['pins'].pop('commit')
    with pytest.raises(ValueError, match='attested commit'):
        registered_compare(*args, **kwargs)
    for c in cells:
        c['pins'].update(commit='commit', cleanExecutionInputs=False)
    with pytest.raises(ValueError, match='attested commit'):
        registered_compare(*args, **kwargs)
    for c in cells:
        c['pins'].update(cleanExecutionInputs=True, deadlineSeconds=124)
    with pytest.raises(ValueError, match='deadline'):
        registered_compare(*args, **kwargs)


def test_switching_ablation_restores_product_and_advertises_only_the_active_contract(monkeypatch):
    from experiments.pi_article.comparison import configure_pi
    from kei_exp.kie.extract import pi_bridge

    runtime, instructions = pi_bridge.ArticlePiTools, pi_bridge.INSTRUCTIONS
    monkeypatch.setattr(pi_bridge, 'ArticlePiTools', runtime)
    monkeypatch.setattr(pi_bridge, 'INSTRUCTIONS', instructions)
    before = next(t for t in runtime.definitions if t['name'] == 'propose')
    configure_pi('pi-single-item')
    after = next(t for t in pi_bridge.ArticlePiTools.definitions if t['name'] == 'propose')
    assert after['parameters'] == before['parameters']['properties']['items']['items']
    assert 'omit value' in after['description']
    assert 'Save items together' not in after['description'] and 'propose.items' not in pi_bridge.INSTRUCTIONS
    configure_pi('pi-explicit-value')
    explicit = next(t for t in pi_bridge.ArticlePiTools.definitions if t['name'] == 'propose')
    assert explicit['parameters'] == before['parameters']
    assert 'omit value' not in explicit['description'] and 'supply its typed value' in explicit['description']
    assert 'flat, single-item' not in pi_bridge.INSTRUCTIONS
    configure_pi('pi-explicit-value')
    assert pi_bridge.INSTRUCTIONS.count('Supply the typed value explicitly') == 1
    configure_pi('pi')
    assert pi_bridge.ArticlePiTools is runtime and pi_bridge.INSTRUCTIONS == instructions


def test_exclusive_counter_recovery_for_request_still_open_at_deadline():
    from experiments.pi_article.comparison import exclusive_server_usage

    requests = [{'start': 2, 'end': 3, 'usage': {'prompt_tokens': 7, 'completion_tokens': 1}, 'toolFeedbackBytes': 0},
                {'start': 10, 'toolFeedbackBytes': 0}]
    cell = {'started': 0, 'telemetry': telemetry(requests, 0, 20), '_requests': requests}
    def sample(at, inp, out):
        return {'at': at, 'num_requests_running': 0, 'num_requests_waiting': 0,
                'prompt_tokens_total': inp, 'generation_tokens_total': out}
    observed = [sample(5, 107, 21), sample(8, 107, 21), sample(21, 117, 25), sample(24, 117, 25)]
    got = exclusive_server_usage(cell, observed, 0, 30)
    assert (got['engineInputTokens'], got['engineGeneratedTokens']) == (17, 5)
    assert exclusive_server_usage(cell, observed, 0, 24) is None


def test_two_operand_subranges_in_distinct_cells_of_the_same_segment():
    from experiments.pi_article.comparison import _span_addresses

    cells = [SimpleNamespace(cell_id='a', start=0, end=4), SimpleNamespace(cell_id='b', start=5, end=9)]
    passage = SimpleNamespace(id='table', text='1234 5678', table=SimpleNamespace(cells=cells))
    source = SimpleNamespace(by_id=lambda s: passage)
    link = {'segment': 'table', 'context': [{'segment': 'table', 'start': 1, 'end': 3},
                                           {'segment': 'table', 'start': 6, 'end': 8}]}
    wanted = [('table', 1, 3, 'a'), ('table', 6, 8, 'b')]
    assert _span_addresses(source, link) == _span_addresses(source, {**link, 'cell': 'a'}) == wanted
    assert _span_addresses(source, {**link, 'cell': 'b'}) == []
    cells.append(SimpleNamespace(cell_id='ambiguous', start=6, end=9))
    assert _span_addresses(source, link)[1][-1] is None


def test_code_pin_detects_untracked_execution_inputs_and_allows_unrelated_files(tmp_path):
    import subprocess
    from experiments.pi_article.comparison import checkout_pin

    def git(*args):
        return subprocess.run(['git', *args], cwd=tmp_path, check=True, capture_output=True)
    assert checkout_pin(tmp_path) is None
    git('init', '-q')
    entry = tmp_path / 'apps/parsing_service/src/module.py'
    entry.parent.mkdir(parents=True)
    entry.write_text('VALUE = 1')
    git('add', '--', 'apps')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test')
    clean = checkout_pin(tmp_path)
    assert clean['clean'] and clean['commit'] == git('rev-parse', 'HEAD').stdout.decode().strip()
    (tmp_path / 'unrelated-note.md').write_text('note')
    assert checkout_pin(tmp_path) == clean
    (entry.parent / 'untracked.py').write_text('VALUE = 2')
    assert checkout_pin(tmp_path) == {**clean, 'clean': False}
