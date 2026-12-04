"""Exercise the experimental Pi Article admission in an isolated migrated PostgreSQL database."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import subprocess
import sys
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import requests

import psycopg
from dbos import DBOSClient
from dbos._serialization import WorkflowSerializationFormat
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.durable import digest
from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.locate import forms
from kei_exp.kie.passages import load
from kei_exp.pagefile import read_manifest
from tests.helpers import postgres
from tests.helpers.kei_worker import WorkerProcess

MODULE = 'experiments.pi_article.pilot'
POLICIES = {'ollama': 'ollama:qwen2.5:utf8-v1', 'vllm': 'vllm:chat-template-v1'}


def app_fixture(database, action, **data):
    request = {'action': action, 'databaseUrl': postgres.url(database), **data}
    child = subprocess.run(['pnpm', '--filter', 'extraction', 'exec', 'tsx', 'experiments/pi-article/fixture.ts'],
                           cwd=Path(__file__).resolve().parents[4], input=json.dumps(request), text=True,
                           capture_output=True, timeout=60)
    if child.returncode:
        from kei_exp.workflows.cli import redacted
        detail = redacted(child.stderr, request['databaseUrl'])
        raise RuntimeError(f'pilot application {action} failed: {detail[-1500:]}')
    return json.loads(child.stdout)


def register_source(conn, ids, schema, settings, models, source, package):
    provenance = package['provenance']
    if provenance['preprocessId'] != f"kei-exp:{source['runId']}:{source['generation']}":
        raise ValueError('canonical package belongs to another parse')
    conn.execute('''INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt")
        VALUES (%s,gen_random_uuid(),gen_random_uuid(),'Pilot',clock_timestamp())''', (ids['account'],))
    conn.execute('''INSERT INTO public."projectContext" (id,"researcherAccountId",name) VALUES (%s,%s,'Pi Article pilot')''',
                 (ids['project'], ids['account']))
    conn.execute('''INSERT INTO public."sourceDocument" (id,"projectContextId","contentSha256","mediaType","originalName")
        VALUES (%s,%s,%s,'application/pdf','input.pdf')''', (ids['document'], ids['project'], source['sourceSha256']))
    conn.execute('''INSERT INTO public."sourceRepresentationRevision" (id,"sourceDocumentId","revisionNumber","artifactReference",
        "artifactSha256","contractVersion","preprocessId","parserName","parserVersion") VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)''',
                 (ids['source'], ids['document'], source['artifactReference'], source['artifactSha256'],
                  provenance['contractVersion'], provenance['preprocessId'], provenance['parserName'], provenance['parserVersion']))
    conn.execute('''INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES (%s,%s,'Pilot Article')''',
                 (ids['schema'], ids['project']))
    conn.execute('''INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
        VALUES (%s,%s,1,'RESEARCHER_EDIT',%s,'document')''', (ids['revision'], ids['schema'], Jsonb(schema)))
    conn.execute('''INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,
        "requestedSettings","requestedModels") VALUES (%s,%s,%s,%s,'ARTICLE',%s,%s)''',
                 (ids['extraction'], ids['document'], ids['source'], ids['revision'], Jsonb(settings), Jsonb(models)))


def admit(conn, run_dir, schema, pin, package=None, *, reference=False):
    """The pilot owns a fresh database. One transaction creates the entire initial selection."""
    manifest = read_manifest(run_dir / 'result')
    with (run_dir / 'input.pdf').open('rb') as pdf:
        pdf_sha = hashlib.file_digest(pdf, 'sha256').hexdigest()
    if pdf_sha != manifest.recipe['source_sha256']:
        raise ValueError('input.pdf differs from the admitted parse recipe')
    admission = digest([manifest.generation, manifest.digest, run_dir.name, schema, pin])
    ids = {key: str(uuid5(NAMESPACE_URL, f'free-pi-pilot/{admission}/{key}'))
           for key in ('extraction', 'project', 'source', 'selection', 'attempt', 'revision', 'account', 'document', 'schema')}
    source = {'runId': run_dir.name, 'generation': manifest.generation, 'sourceRevisionId': ids['source'],
              'contentDigest': manifest.digest, 'sourceSha256': pdf_sha}
    if package:
        source.update(package['descriptor'])
    models = {'fields': 'instruct', 'reasoning': 'instruct'}
    method = {'models': models, 'settings': {}, 'pi': pin}
    resolved = {'options': {'strategy': 'article', 'models': models}}
    if reference:
        from kei_exp.kie.extract.method import REFERENCE
        settings = {'article': REFERENCE.model_dump()}
        method = {'models': models, 'settings': settings}
        resolved['options'].update(settings)
    else:
        settings = {'pi': pin}
    selection_digest = digest([schema, method, resolved, source])
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (ids['extraction'],))
        previous = conn.execute('''SELECT s.digest FROM extraction_runtime.selection s
            JOIN extraction_runtime.attempt a ON a."selectionId"=s.id WHERE s.id=%s AND a.id=%s''',
                                (ids['selection'], ids['attempt'])).fetchone()
        if previous == (selection_digest,):
            return ids
        if package:
            register_source(conn, ids, schema, settings, models, source, package)
        conn.execute('''INSERT INTO extraction_runtime.head (id,"projectId","sourceRevisionId","sourcePin",strategy,
            "selectionId",intent,"attemptId",fence,acknowledgement,"controlVersion","pendingResume","leaseEpoch",
            generation,"snapshotVersion",deleted) VALUES (%s,%s,%s,%s,'ARTICLE',%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)''',
                     (ids['extraction'], ids['project'], ids['source'], Jsonb(source), ids['selection'], ids['attempt']))
        if package:
            conn.execute('''INSERT INTO extraction_runtime."artifactReference" (id,"extractionId",reference,digest,generation,kind)
                VALUES (gen_random_uuid(),%s,%s,%s,%s,'source')''',
                         (ids['extraction'], source['artifactReference'], source['artifactSha256'], source['generation']))
        conn.execute('''INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash",
            "schemaTree",method,resolved,digest) VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)''',
                     (ids['selection'], ids['extraction'], ids['revision'], digest(schema), Jsonb(schema), Jsonb(method),
                      Jsonb(resolved), selection_digest))
        conn.execute('''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
            VALUES (%s,%s,%s,1,%s)''', (ids['attempt'], ids['extraction'], ids['selection'], 'kei-extract:' + ids['attempt']))
        conn.execute('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0)', (ids['project'],))
        coverage = {'plannerVersion': 1, 'selectionId': ids['selection'], 'sourceGeneration': manifest.generation,
                    'units': [], 'coverage': {'snapshotId': None, 'reprocessValueIds': []}}
        conn.execute('''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
            VALUES (gen_random_uuid(),%s,1,'historical-coverage',extraction_runtime.content_hash(%s),%s)''',
                     (ids['extraction'], Jsonb(coverage), Jsonb(coverage)))
    return ids


def run_worker():
    """Inject a single SIGKILL strictly after PostgreSQL commits its model response."""
    from kei_exp.workflows import cli, durable_extract
    import traceback

    # Keep provider refusals private. This observes the worker's existing HTTP request.
    original_send = requests.Session.send

    def observed_send(session, request, **options):
        reply = original_send(session, request, **options)
        if (request.method == 'POST' and request.url == os.environ['KEI_EXTRACT_URL']
                and reply.status_code >= 400):
            try:
                error = reply.json().get('error')
            except (ValueError, AttributeError):
                error = None
            record = {'status': reply.status_code, 'error': error}
            refusal = Path(os.environ['PI_PILOT_OUTPUT']) / 'private-provider-errors.jsonl'
            with refusal.open('a') as handle:
                handle.write(json.dumps(record) + '\n')
        return reply

    requests.Session.send = observed_send

    arm = os.environ.get('PI_COMPARISON_ARM')
    output = Path(os.environ['PI_PILOT_OUTPUT'])
    if arm:
        from .comparison import configure_pi, observe_requests
        configure_pi(arm)
        observe_requests(output, os.environ['KEI_EXTRACT_URL'], os.environ['KEI_EXTRACT_MODEL'],
                         int(os.environ['PI_COMPARISON_ATTEMPTS']))
    original_plan = durable_extract.plan_next

    def diagnosed(*args):
        try:
            planned = original_plan(*args)
            if arm and 'result' in planned:
                (output / 'private-artifact.json').write_text(json.dumps(planned['result']))
            return planned
        except Exception:
            print(cli.redacted(traceback.format_exc(), os.environ['KEI_SYSTEM_DATABASE_URL']), flush=True)
            raise

    durable_extract.plan_next = diagnosed
    from kei_exp.workflows.coordination import CoordinationPool

    marker = Path(os.environ['PI_PILOT_OUTPUT']) / 'committed.json'
    original = CoordinationPool.call

    def observe(pool, routine, *args):
        result = original(pool, routine, *args)
        if arm and routine == 'publish_snapshot' and result is not None:
            with (output / 'private-snapshots.jsonl').open('a') as handle:
                handle.write(json.dumps({'at': time.monotonic(), 'values': args[-2]}) + '\n')
        if routine == 'commit_output' and os.environ.get('PI_PILOT_DIAGNOSTIC') != '1' and not marker.exists() and result is not None and args[-1]['calls'][0]['ok']:
            record = {'capture': str(args[-3]), 'response': digest(args[-1]['response'])}
            marker.write_text(json.dumps(record))
            os.kill(os.getpid(), signal.SIGKILL)
        if routine == 'capture_unit' and marker.is_file() and result and result.get('checkpoint'):
            record = json.loads(marker.read_text())
            if str(result['id']) == record['capture'] and digest(result['checkpoint']['output']['response']) == record['response']:
                marker.with_name('replayed').touch()
        return result

    CoordinationPool.call = observe
    cli.main(['worker', '--slot', 'pi-pilot'])


def read_wire(conn, extraction):
    return conn.execute('''SELECT c.id::text, i.request->>'wire',o.output FROM extraction_runtime.capture c
        JOIN extraction_runtime.input i USING (id) LEFT JOIN extraction_runtime.checkpoint o USING (id)
        WHERE c."extractionId"=%s ORDER BY (c.descriptor->>'ordinal')::integer''', (extraction,)).fetchall()


def canonical_tool_text(rows, passages):
    """Compare a completed turn's actual HTTP tool message against its immutable code-point interval."""
    for _, wire, output in rows:
        if not output or not output['calls'][0]['ok']:
            continue
        for message in json.loads(wire)['messages']:
            if message['role'] != 'tool':
                continue
            response = json.loads(message['content'])
            if isinstance(response, dict) and response.get('offsetUnit') == 'unicode-code-point':
                for part in response.get('parts', []):
                    raw = passages.get(part['segment'])
                    if raw and part['text'] and part['text'] == raw[part['start']:part['end']]:
                        return True
    return False


def turn_summary(row):
    capture_id, wire, output = row
    summary = {'capture': capture_id, 'wireDigest': hashlib.sha256(wire.encode()).hexdigest()}
    if output:
        summary['calls'] = output['calls']
        response = output.get('response') or {}
        summary['responseDigest'] = digest(response)
        summary['toolNames'] = [tool['function']['name'] for choice in response.get('choices', [])
                                for tool in choice['message'].get('tool_calls') or []]
    return summary


def served_context(endpoint, model, backend):
    path, rows, key, counter = (('/v1/models', 'data', 'id', 'max_model_len') if backend == 'vllm'
                                else ('/api/ps', 'models', 'name', 'context_length'))
    with requests.Session() as session:
        session.trust_env = False
        response = session.get(endpoint.rsplit('/v1/', 1)[0] + path, timeout=5, allow_redirects=False)
        response.raise_for_status()
    contexts = [item.get(counter) for item in response.json()[rows] if item[key] == model]
    if len(contexts) != 1 or type(contexts[0]) is not int:
        raise ValueError('serving model context unavailable')
    return contexts[0]


def passed_turn_gate(report, admitted_context):
    served = report['servedContext']
    if served is None:
        return False
    if served < admitted_context:
        raise RuntimeError('served context is smaller than the pinned context; see report.json')
    return (report['killed'] and report['replayed'] and report['canonicalTextInCompletedTurn']
            and report['attemptsForKilledCapture'] == 1)


def canonical_reading(spans, passages):
    if not spans:
        return None
    fragments = []
    previous = -1
    for span in spans:
        if span['segment'] not in passages:
            return None
        position, passage = passages[span['segment']]
        start, end = span['start'], span['end']
        if (position <= previous or type(start) is not int or type(end) is not int or
                not 0 <= start < end <= len(passage.text)):
            return None
        fragments.append(passage.text[start:end])
        previous = position
    return '\n'.join(fragments)


def same_producer_spans(producer, spans, reading):
    if producer.get('precision') == 'input':
        # The producer's broad PDF box has exact text context but no fine-grained location.
        return ('location' not in producer and producer.get('context') == spans and
                any(span['segment'] == producer['segment'] for span in spans))
    return producer.get('precision') in ('segment', 'cell') and producer.get('location') == {'raw': reading, 'spans': spans}


def grounded_values(conn, extraction, run, successes):
    saved = conn.execute('''SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=%s
        ORDER BY version DESC LIMIT 1''', (extraction,)).fetchone()
    if not saved:
        return []
    proposals = conn.execute('''SELECT manifest#>'{receipt,result,value}' FROM extraction_runtime.plan
        WHERE "extractionId"=%s AND manifest#>>'{receipt,name}'='propose'
        AND manifest#>'{receipt,result,ok}'='true'::jsonb ORDER BY (manifest->>'seq')::integer''', (extraction,)).fetchall()
    candidates = (
        candidate
        for value, in proposals
        for candidate in (value['candidates'] if 'candidates' in value else [value['candidate']])
    )
    return grounded_readings(run, {row[0] for row in successes}, candidates, saved[0])


def grounded_readings(run, completed, proposals, retained):
    from decimal import Decimal
    from kei_exp.kie.extract.pi_values import parse_number_readings, parse_supported_date

    matches = {}
    passages = {p.id: (position, p) for position, p in enumerate(run.passages)}
    for candidate in proposals:
        ref = candidate.get('sourceRef')
        evidence = candidate.get('evidence')
        if (not ref or not evidence or candidate['producingCapture'] not in completed or ref['generation'] != run.generation
                or ref['sourceDigest'] != run.digest or ref['offsetUnit'] != 'unicode-code-point'):
            continue
        quote = canonical_reading(ref['spans'], passages)
        if quote is None:
            continue
        value_ok = quote in forms(candidate['value']) or parse_supported_date(quote) == candidate['value']
        if not value_ok and not isinstance(candidate['value'], bool) and isinstance(candidate['value'], (int, float)):
            readings, unambiguous = parse_number_readings(quote)
            value_ok = unambiguous and Decimal(repr(candidate['value'])) in readings
        if not value_ok or not same_producer_spans(evidence, ref['spans'], quote):
            continue
        for value in retained:
            if (value['fieldId'] == candidate['fieldId'] and scalar_key(value['modelValue']) == scalar_key(candidate['value'])
                    and value['processing'] == 'saved' and value['grounding'] == 'grounded'
                    and any(e['producer'] == evidence for e in value['evidence'])):
                matches.setdefault((value['id'], quote), {
                    'valueId': value['id'], 'fieldId': value['fieldId'], 'reading': quote, 'value': candidate['value'],
                    'capture': candidate['producingCapture'], 'spans': ref['spans'],
                    'precision': evidence['precision'], 'primarySegment': evidence['segment']})
    return list(matches.values())


def review_export_counts(database, ids, validated, pin, expected, field_id=None):
    page = app_fixture(database, 'page', owner=ids['account'], extraction=ids['extraction'])
    models = {'fields': 'instruct', 'reasoning': 'instruct'}
    if page['settings'] != {'pi': pin} or page['models'] != models or not any(
            selected.get('pi') == pin and selected.get('models') == models for selected in page['selections']):
        raise ValueError('the application history differs from the producing selection')
    review_count = export_count = 0
    for candidate in validated:
        reading = candidate['reading']
        if (expected is not None and reading != expected) or (field_id is not None and candidate['fieldId'] != field_id):
            continue
        for value in page['values']:
            typed_value = scalar_key(candidate['value'])
            if (value['id'] != candidate['valueId'] or value['fieldId'] != candidate['fieldId']
                    or scalar_key(value['modelValue']) != typed_value or value['grounding'] != 'grounded'
                    or not any(e['producer'].get('precision') == candidate['precision']
                               and e['producer'].get('segment') == candidate['primarySegment']
                               and same_producer_spans(e['producer'], candidate['spans'], reading) for e in value['evidence'])):
                continue
            review_count += 1
            if any(scalar_key(record.get(value['node']['name'])) == typed_value for record in page['exported']['records']):
                export_count += 1
    return {'appReviewExpectedGroundedValues': review_count, 'appExportExpectedGroundedValues': export_count}


def execute(args):
    from kei_exp.kie.extract.pi_vllm_broker import operator_attestation
    broker = operator_attestation(args.endpoint, args.model) if args.backend == 'vllm' else nullcontext()
    with broker as socket_path:
        return execute_gate(args, socket_path)


def worker_environment(args, worker_url, run_dir, output, socket_path):
    from kei_exp.kie.extract.pi_vllm_broker import SOCKET_ENV
    home = output / 'worker-home'
    home.mkdir(mode=0o700, exist_ok=True)
    package = Path(__file__).resolve().parents[2]
    allowed = ('PATH', 'LANG', 'LC_ALL', 'KEI_EXTRACT_TIMEOUT', 'KEI_LOG_LEVEL')
    environment = {key: os.environ[key] for key in allowed if key in os.environ}
    environment.update(HOME=str(home), PYTHONPATH=os.pathsep.join(map(str, (package / 'src', package))),
                       KEI_SYSTEM_DATABASE_URL=worker_url, KEI_RUNS=str(run_dir.parent), KEI_EXTRACT_PROVIDER='vllm',
                       KEI_EXTRACT_URL=args.endpoint, KEI_EXTRACT_MODEL=args.model, PI_PILOT_OUTPUT=str(output),
                       PI_PILOT_DIAGNOSTIC=str(int(args.gate == 'diagnostic')), PYTHONUNBUFFERED='1')
    if getattr(args, 'comparison', None):
        if 'PI_COMPARISON_WORKER_PATH' in os.environ:
            environment['PATH'] = os.environ['PI_COMPARISON_WORKER_PATH']
        environment.update(PI_COMPARISON_ARM=args.comparison, PI_COMPARISON_ATTEMPTS=str(args.max_attempts),
                           KEI_CATALOG_CHUNKS='1')
    if socket_path:
        environment[SOCKET_ENV] = socket_path
    return environment


def execute_gate(args, socket_path):
    run_dir, output = args.run.resolve(), args.output.resolve()
    run = load(run_dir)
    passages = {p.id: p.text for p in run.passages}
    schema = json.loads(args.schema.read_bytes())
    field_id = args.expect_field
    preregistration = {'gate': args.gate}
    if args.gate == 'article':
        from kei_exp.kie.extract.schema import Schema
        if not (args.expect and args.expect.strip()):
            raise ValueError('--gate article requires a nonempty --expect reading')
        fields = {node.id: node for node in Schema.model_validate(schema).nodes}
    else:
        fields = [node['id'] for node in schema['schemaNodes']]
    if field_id is None and len(fields) == 1:
        field_id, = fields
    if (args.expect is not None and not field_id) or (field_id is not None and field_id not in fields):
        raise ValueError('select a schema field with --expect-field for the expected reading')
    if args.gate == 'article':
        node = fields[field_id]
        if (node.type not in {'verbatim-string', 'string', 'date', 'integer', 'number', 'boolean'}
                or node.evidence_policy not in (None, 'quoted') or node.value_source is not None):
            raise ValueError('article gate expects a quoted record scalar field')
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    if args.gate == 'article':
        preregistration.update(expectedField=field_id, expectedValue=args.expect)
        (output / 'report.json').write_text(json.dumps(preregistration, indent=2) + '\n')
    from kei_exp.kie.extract.pi_resources import resource_pins
    policy = POLICIES[args.backend]
    pin = {'resources': resource_pins(args.endpoint, args.model, policy=policy, attestation_socket=socket_path),
           'version': 1, 'sdk': '1.7.0', 'tokenizer': policy,
           'contextTokens': 32768, 'maxAttempts': args.max_attempts, 'maxTokens': args.max_attempts * 32768}
    if getattr(args, 'comparison', None):
        if args.gate != 'diagnostic' or args.backend != 'vllm':
            raise ValueError('comparison conditions use the vLLM diagnostic gate without injected crashes')
        from .comparison import check_template_default, checkout_pin
        code_at_start = checkout_pin(Path(__file__).resolve().parents[4])
        check_template_default()
        if served_context(args.endpoint, args.model, args.backend) != pin['contextTokens']:
            raise ValueError('both methods must run with a 32768-token serving context')
    fresh, coordinated = contextmanager(postgres.fresh), contextmanager(postgres.coordinated)
    owner = os.environ.get('PARSING_TEST_DATABASE_URL', '')
    postgres.checked_conninfo(owner)
    with fresh(owner) as database, coordinated(database) as worker_url, psycopg.connect(database, autocommit=True) as conn:
        package = app_fixture(database, 'package', runDirectory=str(run_dir), generation=run.generation,
                              packageDirectory=str(output / 'canonical-packages'))
        reference = getattr(args, 'comparison', None) == 'article'
        ids = admit(conn, run_dir, schema, pin, package, reference=reference)
        if admit(conn, run_dir, schema, pin, package, reference=reference) != ids:
            raise AssertionError('duplicate pilot admission')
        workflow = 'kei-extract:' + ids['attempt']
        env = worker_environment(args, worker_url, run_dir, output, socket_path)
        workers = []
        client = None
        def start():
            proc = subprocess.Popen([sys.executable, '-m', MODULE, '--worker'], env=env,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            worker = WorkerProcess(proc)
            workers.append(worker)
            worker.wait_serving()
            return worker
        try:
            first = start()
            client = DBOSClient(system_database_url=worker_url, dbos_system_schema='kei_dbos', application_name='kei')
            started = time.monotonic()
            client.enqueue({'workflow_name': 'extractDurableV1', 'queue_name': 'kei-extract', 'workflow_id': workflow,
                            'application_name': 'kei', 'serialization_type': WorkflowSerializationFormat.PORTABLE},
                           {'protocol': 1, 'extraction_id': ids['extraction'], 'attempt_id': ids['attempt']})
            deadline = time.monotonic() + args.timeout
            model_context, measured = None, 0
            while time.monotonic() < deadline:
                interrupted = first.process.poll() == -signal.SIGKILL and (output / 'committed.json').is_file()
                if interrupted and len(workers) == 1:
                    start()
                if workers[-1].process.poll() is not None:
                    raise RuntimeError('worker exited outside the selected fault boundary')
                head = conn.execute('SELECT acknowledgement,"snapshotVersion" FROM extraction_runtime.head WHERE id=%s',
                                    (ids['extraction'],)).fetchone()
                if getattr(args, 'comparison', None):
                    if head[0] in ('FAILED', 'COMPLETED', 'STOPPED', 'PAUSED'):
                        from .comparison import save_cell
                        save_cell(conn, ids['extraction'], args.comparison, pin, head[0], run, schema, output,
                                  started, time.monotonic(), args.model, args.timeout, code_at_start)
                        return
                    time.sleep(0.25)
                    continue
                captures = read_wire(conn, ids['extraction'])
                successes = [row for row in captures if row[2] and row[2]['calls'][0]['ok']]
                reservations = conn.execute('''SELECT manifest#>>'{coverage,capture}',count(*) FROM extraction_runtime.plan
                    WHERE "extractionId"=%s AND starts_with(stage,'pi-admission:') GROUP BY 1''',(ids['extraction'],)).fetchall()
                if len(successes) > measured:
                    model_context = served_context(args.endpoint, args.model, args.backend)
                    measured = len(successes)
                marker = output / 'committed.json'
                killed_capture = json.loads(marker.read_text())['capture'] if marker.is_file() else None
                values = grounded_values(conn, ids['extraction'], run, successes)
                expected = sum((args.expect is None or value['reading'] == args.expect) and
                               (field_id is None or value['fieldId'] == field_id) for value in values)
                report = {'source': run.generation, 'sourceDigest': run.digest, 'model': args.model, 'backend': args.backend,
                          'resources': pin['resources'], 'servedContext': model_context,
                          'attemptsForKilledCapture': dict(reservations).get(killed_capture,0),
                          'physicalAttempts': sum(n for _, n in reservations),
                          'turns': [turn_summary(row) for row in captures], 'extraction': ids['extraction'], 'selection': ids['selection'],
                          'head': head[0], 'snapshots': head[1], 'captures': len(captures),
                          'committed': sum(bool(row[2] and row[2]['calls'][0]['ok']) for row in captures),
                          'killed': interrupted, 'replayed': (output / 'replayed').is_file(),
                          'canonicalTextInCompletedTurn': canonical_tool_text(captures, passages),
                          'reviewableGroundedValues': len({v['valueId'] for v in values}), 'expectedGroundedValues': expected}
                failures = conn.execute('''SELECT f."captureId"::text,f."attemptId"::text,f.output
                    FROM extraction_runtime."callFailure" f JOIN extraction_runtime.capture c ON c.id=f."captureId"
                    WHERE c."extractionId"=%s ORDER BY f."captureId", f."attemptId"''',(ids['extraction'],)).fetchall()
                report['callFailures'] = [{'capture': cid, 'attempt': aid,
                                           'calls': failure.get('calls', [])} for cid, aid, failure in failures]
                report.update(preregistration)
                if head[0] == 'COMPLETED':
                    report.update(review_export_counts(database, ids, values, pin, args.expect, field_id))
                (output / 'private-grounded-values.json').write_text(json.dumps(values, indent=2) + '\n')
                if captures:
                    (output / 'private-responses.json').write_text(json.dumps(
                        [row[2].get('response') for row in captures if row[2]], indent=2) + '\n')
                (output / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
                p0 = passed_turn_gate(report, pin['contextTokens'])
                if p0 and not (output / 'turn-gate.json').exists():
                    (output / 'turn-gate.json').write_text(json.dumps(report, indent=2) + '\n')
                if p0 and (args.gate == 'turn' or head[0] == 'COMPLETED' and expected > 0 and
                           report['appReviewExpectedGroundedValues'] == report['appExportExpectedGroundedValues'] == expected):
                    print(json.dumps(report, indent=2))
                    return
                if head[0] in ('FAILED', 'COMPLETED', 'STOPPED'):
                    if args.gate == 'diagnostic':
                        print(json.dumps(report, indent=2))
                        return
                    raise RuntimeError(f'{head[0]} before {args.gate} acceptance; see report.json')
                time.sleep(0.25)
            if getattr(args, 'comparison', None):
                from .comparison import save_cell
                ended = time.monotonic()
                workers[-1].shutdown()
                save_cell(conn, ids['extraction'], args.comparison, pin, 'TIMEOUT', run, schema, output, started, ended, args.model, args.timeout, code_at_start)
                return
            raise TimeoutError('pilot deadline exceeded; see report.json')
        finally:
            for i, worker in enumerate(workers):
                worker.shutdown()
                (output / f'worker-{i}.log').write_text(''.join(worker.log))
            if client:
                client.destroy()


if __name__ == '__main__':
    if sys.argv[1:] == ['--worker']:
        run_worker()
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        from .comparison import ARMS
        parser.add_argument('--comparison', choices=ARMS, help='collect one private paired diagnostic condition')
        parser.add_argument('--run', type=Path, required=True, help='Sealed FREE parse run directory containing input.pdf and result/')
        parser.add_argument('--backend', required=True, choices=tuple(POLICIES))
        parser.add_argument('--endpoint', required=True, help='Explicit chat/completions URL of the approved model server through its SSH tunnel')
        parser.add_argument('--model', required=True, help='Exact ID of the served model with a 32768-token context')
        parser.add_argument('--expect-field', help='Expected field ID (automatic for a single-field schema)')
        parser.add_argument('--expect', help='Required for the Article gate: exact expected printed reading')
        parser.add_argument('--schema', type=Path, required=True)
        parser.add_argument('--output', type=Path, required=True, help='Fresh private evidence directory')
        parser.add_argument('--gate', choices=('turn', 'article', 'diagnostic'), required=True)
        parser.add_argument('--max-attempts', type=int, default=128)
        parser.add_argument('--timeout', type=float, default=600)
        execute(parser.parse_args())
