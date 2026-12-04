"""Public application Review and JSON export for the live pilot, using a sealed PDF and a deterministic reading."""
import hashlib
import shutil
from pathlib import Path

import psycopg
import pytest

from experiments.pi_article.pilot import admit, app_fixture, grounded_readings, review_export_counts
from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.passages import load
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.test_pi_session_postgres import PIN, TREE

pytestmark = pytest.mark.postgres


def test_pilot_registers_the_actual_pdf_and_exports_the_grounded_field(database, coordination_database, tmp_path):
    sealed = Path(__file__).parent / 'fixtures/durable-replay/article-small'
    run_dir = tmp_path / 'run-pilot'
    shutil.copytree(sealed / 'parsing', run_dir)
    shutil.copyfile(sealed / 'source.pdf', run_dir / 'input.pdf')
    run = load(run_dir)
    package_directory = tmp_path / 'packages'
    package = app_fixture(database, 'package', runDirectory=str(run_dir), generation=run.generation,
                          packageDirectory=str(package_directory))
    archive, = package_directory.rglob('*.zip')
    package_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    pdf_sha = hashlib.sha256((run_dir / 'input.pdf').read_bytes()).hexdigest()
    with psycopg.connect(database, autocommit=True) as db:
        ids = admit(db, run_dir, TREE, PIN, package)
        assert admit(db, run_dir, TREE, PIN, package) == ids
        assert db.execute('''SELECT d."contentSha256",r."artifactSha256",r."artifactReference",r."preprocessId",
            a.digest,a.generation FROM public.extraction e JOIN public."sourceDocument" d ON d.id=e."sourceDocumentId"
            JOIN public."sourceRepresentationRevision" r ON r.id=e."sourceRepresentationRevisionId"
            JOIN extraction_runtime."artifactReference" a ON a."extractionId"=e.id WHERE e.id=%s''',
                          (ids['extraction'],)).fetchall() == [
                              (pdf_sha, package_sha, package_sha, f'kei-exp:{run_dir.name}:{run.generation}', package_sha, run.generation)]
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids['extraction'], ids['attempt'])
        tools = ArticlePiTools(run, Schema.model_validate(TREE), run_dir=run_dir)
        passage = next(p for p in run.passages if p.text.strip())
        tools.execute('read', {'segment': passage.id})
        reading = passage.text[:12]
        anchor = tools.execute('select_span', {'first': passage.id, 'start': 0, 'end': len(reading)})['anchor']
        candidate = tools.execute('propose', {'field': 't', 'value': reading, 'anchor': anchor}, capture_id='fixture')['candidate']
        while cursor := tools.execute('status', {})['nextUnread']:
            tools.execute('read', cursor)
        tools.execute('finish', {})
        publish_final(lease, tools.artifact())
        value, = lease.call('read_latest_snapshot')['values']
        validated = grounded_readings(run, {'fixture'}, [candidate], [value])
        assert len(validated) == 1
        page = app_fixture(database, 'page', owner=ids['account'], extraction=ids['extraction'])
        reviewed, = page['values']
        assert reviewed['modelValue'] == reading
        assert reviewed['grounding'] == 'grounded'
        assert reviewed['evidence'][0]['producer']['location'] == {'raw': reading, 'spans': candidate['sourceRef']['spans']}
        assert page['exported']['records'] == [{'title': reading}]
        assert review_export_counts(database, ids, validated, PIN, reading, 't') == {
            'appReviewExpectedGroundedValues': 1, 'appExportExpectedGroundedValues': 1}
        assert review_export_counts(database, ids, validated, PIN, reading, 'another-field') == {
            'appReviewExpectedGroundedValues': 0, 'appExportExpectedGroundedValues': 0}
    finally:
        pool.close()


def test_coarse_typed_values_survive_review_and_export(database, coordination_database):
    from dataclasses import replace
    from tests.helpers import catalogue
    from tests.test_durable_entry_reuse_postgres import seed
    from tests.test_extract_stages import evidence, passages

    tree = {'recordScope': 'document', 'recordDescription': 'One observation', 'schemaNodes': [
        {'id': 'flag', 'name': 'flag', 'type': 'boolean'}, {'id': 'count', 'name': 'count', 'type': 'integer'}]}
    models = {'fields': 'instruct', 'reasoning': 'instruct'}
    passage, = passages(['observed: true; count: 7'])
    source = replace(evidence([replace(passage, extent='input')]), generation=catalogue.GENERATION)
    fixture = app_fixture(database, 'prepare', tree=tree, pin=PIN, models=models,
                          preprocessId=f'kei-exp:{source.run_id}:{source.generation}')
    ids = seed(database, source.run_id, ids=fixture['ids'], schema=tree, content_digest=source.digest,
               strategy='ARTICLE', method={'pi': PIN, 'models': models}, options={'strategy': 'article', 'models': models})
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids['extraction'], ids['attempt'])
        tools = ArticlePiTools(source, Schema.model_validate(tree))
        tools.execute('read', {'segment': passage.id})
        for key, literal, typed in [('flag', 'true', True), ('count', '7', 7)]:
            anchor = tools.execute('select_span', {'first': passage.id, 'text': literal})['anchor']
            tools.execute('propose', {'field': key, 'value': typed, 'anchor': anchor}, capture_id='fixture')
        tools.execute('finish', {})
        publish_final(lease, tools.artifact())
        retained = lease.call('read_latest_snapshot')['values']
        verified = grounded_readings(source, {'fixture'}, tools.candidates.values(), retained)
        assert len(verified) == 2
        owner = {**ids, 'account': fixture['owner']}
        page = app_fixture(database, 'page', owner=fixture['owner'], extraction=ids['extraction'])
        record, = page['exported']['records']
        assert record['flag'] is True and type(record['count']) is int and record['count'] == 7
        for candidate in verified:
            saved, = [v for v in page['values'] if v['id'] == candidate['valueId']]
            producer, = (e['producer'] for e in saved['evidence'])
            assert producer['precision'] == 'input' and 'location' not in producer and producer['context'] == candidate['spans']
            assert review_export_counts(database, owner, verified, PIN, candidate['reading'], candidate['fieldId']) == {
                'appReviewExpectedGroundedValues': 1, 'appExportExpectedGroundedValues': 1}
    finally:
        pool.close()


def test_full_article_schema_flows_through_postgres_review_and_json_export(database, coordination_database):
    from dataclasses import replace
    import json
    from tests.helpers import catalogue
    from tests.test_durable_entry_reuse_postgres import seed
    from tests.test_extract_stages import evidence, passages
    from kei_exp.kie.extract.pi_bridge import flush_pi_proposals
    from kei_exp.kie.extract.pi_capture import prepare_turn
    from kei_exp.kie.extract.pi_session import PiSession
    from tests.test_pi_session_postgres import BODY, ENTRIES, commit

    tree = {
        'recordScope': 'document',
        'recordDescription': 'Complete archaeological report',
        'schemaNodes': [
            {'id': 'summary', 'name': 'summary_text', 'type': 'verbatim-string'},
            {'id': 'kind', 'name': 'kind', 'type': 'string', 'allowedValues': ['amphora', 'bowl']},
            {'id': 'dated', 'name': 'dated', 'type': 'date'},
            {'id': 'count', 'name': 'count', 'type': 'integer'},
            {'id': 'weight', 'name': 'weight', 'type': 'number'},
            {'id': 'intact', 'name': 'intact', 'type': 'boolean'},
            {
                'id': 'meta',
                'name': 'meta',
                'type': 'object',
                'children': [
                    {'id': 'site', 'name': 'site', 'type': 'string'},
                    {'id': 'inspector', 'name': 'inspector', 'type': 'string'},
                ],
            },
            {'id': 'tags', 'name': 'tags', 'type': 'array', 'itemType': 'string'},
            {
                'id': 'finds',
                'name': 'finds',
                'type': 'array',
                'children': [
                    {'id': 'label', 'name': 'label', 'type': 'string'},
                    {'id': 'subtags', 'name': 'subtags', 'type': 'array', 'itemType': 'string'},
                ],
            },
            {'id': 'delta', 'name': 'delta', 'type': 'integer', 'evidencePolicy': 'derived', 'calculation': 'difference'},
            {'id': 'synthesis', 'name': 'synthesis', 'type': 'string', 'evidencePolicy': 'derived'},
            {'id': 'curator_note', 'name': 'curator_note', 'type': 'string', 'evidencePolicy': 'unverified'},
            {'id': 'doc_label', 'name': 'doc_label', 'type': 'string', 'valueSource': 'document'},
            {'id': 'source_file', 'name': 'source_file', 'type': 'string', 'valueSource': 'source-filename'},
        ],
    }
    models = {'fields': 'instruct', 'reasoning': 'instruct'}
    p1, p2 = passages([
        'Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. '
        'Count 12 or 14. Opening 20 closing 25. Site Ostia, Inspector A. Tag clay.',
        'Second line continuation. Vessel is completely preserved. Inspector B. Find Jar-1 subtag rim.',
    ])
    source = replace(evidence([p1, p2]), generation=catalogue.GENERATION, source_name='ostia-excavation.pdf')
    fixture = app_fixture(
        database, 'prepare', tree=tree, pin=PIN, models=models,
        preprocessId=f'kei-exp:{source.run_id}:{source.generation}',
    )
    ids = seed(
        database, source.run_id, ids=fixture['ids'], schema=tree, content_digest=source.digest,
        strategy='ARTICLE', method={'pi': PIN, 'models': models}, options={'strategy': 'article', 'models': models},
    )
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids['extraction'], ids['attempt'])
        lease.call('resolve_selection', {
            'models': {'fields': {'key': 'instruct', 'adapter': 'instruct', 'adapterVersion': 1, 'model': 'qwen2.5:7b',
                                  'maxTokens': 64, 'timeout': 1, 'url': 'http://127.0.0.1:1/v1/chat/completions'},
                       'reasoning': {'key': 'instruct', 'adapter': 'instruct', 'adapterVersion': 1, 'model': 'qwen2.5:7b',
                                     'maxTokens': 64, 'timeout': 1, 'url': 'http://127.0.0.1:1/v1/chat/completions'}},
            'planner': 1, 'options': {'strategy': 'article', 'models': models}, 'protocols': {'calls': 1, 'source': 'document'},
        })
        tools = ArticlePiTools(source, Schema.model_validate(tree))
        tools.execute('read', {'segment': p1.id})
        tools.execute('read', {'segment': p2.id})

        a_summary = tools.execute('select_span', {'first': p1.id, 'last': p2.id, 'prefix': 'Long description', 'suffix': 'continuation.'})['anchor']
        a_kind = tools.execute('select_span', {'first': p1.id, 'text': 'Amphora'})['anchor']
        a_date = tools.execute('select_span', {'first': p1.id, 'text': '8 marzo 2024'})['anchor']
        a_12 = tools.execute('select_span', {'first': p1.id, 'text': '12'})['anchor']
        a_14 = tools.execute('select_span', {'first': p1.id, 'text': '14'})['anchor']
        a_weight = tools.execute('select_span', {'first': p1.id, 'text': '1,25'})['anchor']
        a_intact = tools.execute('select_span', {'first': p2.id, 'text': 'completely preserved'})['anchor']
        a_site = tools.execute('select_span', {'first': p1.id, 'text': 'Ostia'})['anchor']
        a_insp_a = tools.execute('select_span', {'first': p1.id, 'text': 'Inspector A'})['anchor']
        a_insp_b = tools.execute('select_span', {'first': p2.id, 'text': 'Inspector B'})['anchor']
        a_tag = tools.execute('select_span', {'first': p1.id, 'text': 'clay'})['anchor']
        a_jar = tools.execute('select_span', {'first': p2.id, 'text': 'Jar-1'})['anchor']
        a_rim = tools.execute('select_span', {'first': p2.id, 'text': 'rim'})['anchor']
        a_20 = tools.execute('select_span', {'first': p1.id, 'text': '20', 'start': p1.text.index('Opening 20') + len('Opening ')})['anchor']
        a_25 = tools.execute('select_span', {'first': p1.id, 'text': '25', 'start': p1.text.index('closing 25') + len('closing ')})['anchor']

        batch_args = {
            'items': [
                {'field': 'summary', 'anchor': a_summary},
                {'field': 'kind', 'anchor': a_kind},
                {'field': 'dated', 'anchor': a_date},
                {'field': 'count', 'anchor': a_12},
                {'field': 'count', 'anchor': a_14},
                {'field': 'weight', 'anchor': a_weight},
                {'field': 'intact', 'value': True, 'anchor': a_intact},
                {'path': ['meta', 'site'], 'anchor': a_site},
                {'path': ['meta', 'inspector'], 'anchor': a_insp_a},
                {'path': ['meta', 'inspector'], 'anchor': a_insp_b},
                {'field': 'tags', 'occurrence': 0, 'anchor': a_tag},
                {'field': 'tags', 'occurrence': 0, 'anchor': a_rim},
                {'field': 'tags', 'occurrence': 1, 'anchor': a_jar},
                {'path': ['finds', 'f1', 'label'], 'anchor': a_jar},
                {'path': ['finds', 'f1', 'label'], 'anchor': a_site},
                {'path': ['finds', 'f1', 'subtags', 0], 'anchor': a_rim},
                {'field': 'delta', 'operands': [a_25, a_20]},
                {'field': 'synthesis', 'value': 'Delta is +5 units.', 'premises': [a_20, a_25]},
                {'field': 'curator_note', 'value': 'Unverified field note.'},
                {'field': 'doc_label', 'value': 'Doc Heading A'},
                {'field': 'doc_label', 'value': 'Doc Heading B'},
            ],
        }
        session = PiSession(lease)
        session.checkpoint(ENTRIES, 0)
        tool_defs = [{'type': 'function', 'function': {'name': 'propose', 'parameters': {'type': 'object'}}}]
        capture = prepare_turn(lease, 0, {**BODY, 'tools': tool_defs})['capture']
        commit(lease, capture, {'tool_calls': [{'id': 'batch-1', 'type': 'function',
                                                'function': {'name': 'propose', 'arguments': json.dumps(batch_args)}}]})
        session.apply_tool(
            capture, 'propose', 'batch-1', batch_args,
            lambda: {'ok': True, 'value': tools.execute('propose', batch_args, capture_id=capture)},
        )
        # Simulate the cut immediately after the receipt, before any inline publication.
        flush_pi_proposals(lease)
        before_finish = lease.call('read_latest_snapshot')['values']
        assert any(v['fieldId'] == 'source_file' and v['modelValue'] == source.source_name for v in before_finish)

        tools.execute('finish', {'completeLists': [['tags'], ['finds'], ['finds', 'f1', 'subtags']]})
        publish_final(lease, tools.artifact())

        page = app_fixture(database, 'page', owner=fixture['owner'], extraction=ids['extraction'])
        assert page['exported']['document'] == {'doc_label': None, 'source_file': 'ostia-excavation.pdf'}
        assert page['exported']['records'] == [{
            'summary_text': 'Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. '
                            'Count 12 or 14. Opening 20 closing 25. Site Ostia, Inspector A. Tag clay.\n'
                            'Second line continuation.',
            'kind': 'amphora',
            'dated': '2024-03-08',
            'count': None,
            'weight': 1.25,
            'intact': True,
            'meta': {'site': 'Ostia', 'inspector': None},
            'tags': [None, 'Jar-1'],
            'finds': [{'label': None, 'subtags': ['rim']}],
            'delta': 5,
            'synthesis': 'Delta is +5 units.',
            'curator_note': 'Unverified field note.',
        }]
        disagreements = {(d['record'], d['field'], d['part']) for d in page['exported']['disagreements']}
        assert disagreements == {(None, 'doc_label', ''), (0, 'count', ''), (0, 'meta', 'inspector'),
                                 (0, 'tags', '0'), (0, 'finds', '0.label')}

        # Both integers print in the same segment. Each alternative retains its own code-point interval.
        count = next(d for d in page['exported']['disagreements'] if d['field'] == 'count')
        for alt in count['alternatives']:
            reading = str(alt['value'])
            origin, = alt['evidence']
            start = p1.text.index('Count 12 or 14.') + 'Count 12 or 14.'.index(reading)
            assert origin == {'anchorId': 'a_' + p1.id, 'kind': 'location', 'raw': reading,
                              'spans': [{'segment': p1.id, 'start': start, 'end': start + len(reading)}]}
        disputed = next(v for v in page['values'] if v['fieldId'] == 'tags')
        assert [e['producer']['path'] for e in disputed['evidence']].count(['records', 0, 'tags', 0]) == 2
        app_fixture(
            database, 'edit', owner=fixture['owner'], extraction=ids['extraction'],
            valueId=disputed['id'], decision={'expectedRevision': 0, 'snapshotVersion': page['snapshotVersion'],
            'action': 'APPROVED', 'choices': [{'path': ['0'], 'value': 'rim'}], 'evidence': [], 'included': True},
        )
        chosen = app_fixture(database, 'page', owner=fixture['owner'], extraction=ids['extraction'])
        assert chosen['exported']['records'][0]['tags'] == ['rim', 'Jar-1']
        tag = next(d for d in chosen['exported']['disagreements'] if d['field'] == 'tags')
        assert [(a['value'], a['evidence'][0]['raw']) for a in tag['alternatives']] == [('clay', 'clay'), ('rim', 'rim')]
        # Manual Review edit updates the deterministic JSON export without any LLM call.
        curator_val = next(v for v in page['values'] if v['fieldId'] == 'curator_note')
        app_fixture(
            database, 'edit', owner=fixture['owner'], extraction=ids['extraction'],
            valueId=curator_val['id'],
            decision={'expectedRevision': 0, 'snapshotVersion': page['snapshotVersion'],
                      'action': 'EDITED', 'value': 'Reviewed curator note.', 'evidence': [], 'included': True},
        )
        after_edit = app_fixture(database, 'page', owner=fixture['owner'], extraction=ids['extraction'])
        assert after_edit['exported']['records'][0]['curator_note'] == 'Reviewed curator note.'
    finally:
        pool.close()
