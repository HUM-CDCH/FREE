"""Public application Review and JSON export for the live pilot, using a sealed PDF and a deterministic reading."""
import hashlib
import shutil
from pathlib import Path

import psycopg
import pytest

from experiments.pi_article.pilot import admit, app_fixture, review_export_counts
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
        validated = [{'valueId': value['id'], 'fieldId': 't', 'reading': reading, 'spans': candidate['sourceRef']['spans']}]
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
