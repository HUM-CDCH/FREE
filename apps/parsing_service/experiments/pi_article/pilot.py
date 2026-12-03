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
from contextlib import contextmanager
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import requests

import psycopg
from dbos import DBOSClient
from dbos._serialization import WorkflowSerializationFormat
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.durable import digest
from kei_exp.kie.passages import load
from kei_exp.pagefile import read_manifest
from tests.helpers import postgres
from tests.helpers.kei_worker import WorkerProcess

URL = 'http://127.0.0.1:11434/v1/chat/completions'
MODULE = 'experiments.pi_article.pilot'


def admit(conn, run_dir, schema, pin):
    """The pilot owns a fresh database. One transaction creates the entire initial selection."""
    manifest = read_manifest(run_dir / 'result')
    with (run_dir / 'input.pdf').open('rb') as pdf:
        pdf_sha = hashlib.file_digest(pdf, 'sha256').hexdigest()
    if pdf_sha != manifest.recipe['source_sha256']:
        raise ValueError('input.pdf differs from the admitted parse recipe')
    admission = digest([manifest.generation, manifest.digest, run_dir.name, schema, pin])
    ids = {key: str(uuid5(NAMESPACE_URL, f'free-pi-pilot/{admission}/{key}'))
           for key in ('extraction', 'project', 'source', 'selection', 'attempt', 'revision')}
    source = {'runId': run_dir.name, 'generation': manifest.generation, 'sourceRevisionId': ids['source'],
              'contentDigest': manifest.digest, 'sourceSha256': pdf_sha}
    models = {'fields': 'instruct', 'reasoning': 'instruct'}
    method = {'models': models, 'settings': {}, 'pi': pin}
    resolved = {'options': {'strategy': 'article', 'models': models}}
    selection_digest = digest([schema, method, resolved, source])
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (ids['extraction'],))
        previous = conn.execute('''SELECT s.digest FROM extraction_runtime.selection s
            JOIN extraction_runtime.attempt a ON a."selectionId"=s.id WHERE s.id=%s AND a.id=%s''',
                                (ids['selection'], ids['attempt'])).fetchone()
        if previous == (selection_digest,):
            return ids
        conn.execute('''INSERT INTO extraction_runtime.head (id,"projectId","sourceRevisionId","sourcePin",strategy,
            "selectionId",intent,"attemptId",fence,acknowledgement,"controlVersion","pendingResume","leaseEpoch",
            generation,"snapshotVersion",deleted) VALUES (%s,%s,%s,%s,'ARTICLE',%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)''',
                     (ids['extraction'], ids['project'], ids['source'], Jsonb(source), ids['selection'], ids['attempt']))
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

    original_plan = durable_extract.plan_next

    def diagnosed(*args):
        try:
            return original_plan(*args)
        except Exception:
            print(cli.redacted(traceback.format_exc(), os.environ['KEI_SYSTEM_DATABASE_URL']), flush=True)
            raise

    durable_extract.plan_next = diagnosed
    from kei_exp.workflows.coordination import CoordinationPool

    marker = Path(os.environ['PI_PILOT_OUTPUT']) / 'committed.json'
    original = CoordinationPool.call

    def observe(pool, routine, *args):
        result = original(pool, routine, *args)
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


def served_context(model):
    with requests.Session() as session:
        session.trust_env = False
        response = session.get(URL.split('/v1/', 1)[0] + '/api/ps', timeout=5, allow_redirects=False)
        response.raise_for_status()
    return next((entry['context_length'] for entry in response.json()['models'] if entry['name'] == model), None)


def grounded_count(conn, extraction, run, successes, expected):
    saved = conn.execute('''SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=%s
        ORDER BY version DESC LIMIT 1''', (extraction,)).fetchone()
    if not saved:
        return 0
    proposals = conn.execute('''SELECT manifest#>'{receipt,result,value,candidate}' FROM extraction_runtime.plan
        WHERE "extractionId"=%s AND manifest#>>'{receipt,name}'='propose'
        AND manifest#>'{receipt,result,ok}'='true'::jsonb''', (extraction,)).fetchall()
    completed = {row[0] for row in successes}
    matches = set()
    for (candidate,) in proposals:
        ref = candidate.get('sourceRef')
        if (not ref or candidate['producingCapture'] not in completed or ref['generation'] != run.generation
                or ref['sourceDigest'] != run.digest or ref['offsetUnit'] != 'unicode-code-point'):
            continue
        quote = '\n'.join(run.by_id(s['segment']).text[s['start']:s['end']] for s in ref['spans'])
        if quote != str(candidate['value']) or expected is not None and expected != quote:
            continue
        for value in saved[0]:
            if (value['fieldId'] == candidate['fieldId'] and value['modelValue'] == candidate['value']
                    and value['processing'] == 'saved' and value['grounding'] == 'grounded'
                    and any(e['producer'] == candidate['evidence'] for e in value['evidence'])):
                matches.add(value['id'])
    return len(matches)


def execute(args):
    run_dir, output = args.run.resolve(), args.output.resolve()
    run = load(run_dir)
    passages = {p.id: p.text for p in run.passages}
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    schema = json.loads(args.schema.read_bytes())
    from kei_exp.kie.extract.pi_resources import resource_pins
    pin = {'resources': resource_pins(URL, args.model), 'version': 1, 'sdk': '1.7.0', 'tokenizer': 'ollama:qwen2.5:utf8-v1',
           'contextTokens': 32768, 'maxAttempts': args.max_attempts, 'maxTokens': args.max_attempts * 32768}
    fresh, coordinated = contextmanager(postgres.fresh), contextmanager(postgres.coordinated)
    owner = os.environ.get('PARSING_TEST_DATABASE_URL', '')
    postgres.checked_conninfo(owner)
    with fresh(owner) as database, coordinated(database) as worker_url, psycopg.connect(database, autocommit=True) as conn:
        ids = admit(conn, run_dir, schema, pin)
        if admit(conn, run_dir, schema, pin) != ids:
            raise AssertionError('duplicate pilot admission')
        workflow = 'kei-extract:' + ids['attempt']
        env = {**os.environ, 'KEI_SYSTEM_DATABASE_URL': worker_url, 'KEI_RUNS': str(run_dir.parent),
               'KEI_EXTRACT_PROVIDER': 'vllm', 'KEI_EXTRACT_URL': URL, 'KEI_EXTRACT_MODEL': args.model,
               'PI_PILOT_OUTPUT': str(output), 'PI_PILOT_DIAGNOSTIC': str(int(args.gate == 'diagnostic')),
               'PYTHONUNBUFFERED': '1'}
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
            client.enqueue({'workflow_name': 'extractDurableV1', 'queue_name': 'kei-extract', 'workflow_id': workflow,
                            'application_name': 'kei', 'serialization_type': WorkflowSerializationFormat.PORTABLE},
                           {'protocol': 1, 'extraction_id': ids['extraction'], 'attempt_id': ids['attempt']})
            deadline = time.monotonic() + args.timeout
            while time.monotonic() < deadline:
                interrupted = first.process.poll() == -signal.SIGKILL and (output / 'committed.json').is_file()
                if interrupted and len(workers) == 1:
                    start()
                if workers[-1].process.poll() is not None:
                    raise RuntimeError('worker exited outside the selected fault boundary')
                captures = read_wire(conn, ids['extraction'])
                head = conn.execute('SELECT acknowledgement,"snapshotVersion" FROM extraction_runtime.head WHERE id=%s',
                                    (ids['extraction'],)).fetchone()
                successes = [row for row in captures if row[2] and row[2]['calls'][0]['ok']]
                reservations = conn.execute('''SELECT manifest#>>'{coverage,capture}',count(*) FROM extraction_runtime.plan
                    WHERE "extractionId"=%s AND starts_with(stage,'pi-admission:') GROUP BY 1''',(ids['extraction'],)).fetchall()
                model_context = served_context(args.model) if successes else None
                marker = output / 'committed.json'
                killed_capture = json.loads(marker.read_text())['capture'] if marker.is_file() else None
                report = {'source': run.generation, 'sourceDigest': run.digest, 'model': args.model,
                          'resources': pin['resources'], 'servedContext': model_context,
                          'attemptsForKilledCapture': dict(reservations).get(killed_capture,0),
                          'physicalAttempts': sum(n for _, n in reservations),
                          'turns': [turn_summary(row) for row in captures], 'extraction': ids['extraction'], 'selection': ids['selection'],
                          'head': head[0], 'snapshots': head[1], 'captures': len(captures),
                          'committed': sum(bool(row[2] and row[2]['calls'][0]['ok']) for row in captures),
                          'killed': interrupted, 'replayed': (output / 'replayed').is_file(),
                          'canonicalTextInCompletedTurn': canonical_tool_text(captures, passages),
                          'reviewableGroundedValues': grounded_count(conn, ids['extraction'], run, successes, args.expect)}
                report['gate'] = args.gate
                if captures:
                    (output / 'private-responses.json').write_text(json.dumps(
                        [row[2].get('response') for row in captures if row[2]], indent=2) + '\n')
                (output / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
                spike = all(report[key] for key in ('killed', 'replayed', 'canonicalTextInCompletedTurn'))
                if model_context is not None and model_context < pin['contextTokens']:
                    raise RuntimeError('served context is smaller than the pinned context; see report.json')
                p0 = spike and report['attemptsForKilledCapture'] == 1 and model_context == pin['contextTokens']
                if p0 and not (output / 'turn-gate.json').exists():
                    (output / 'turn-gate.json').write_text(json.dumps(report, indent=2) + '\n')
                if p0 and (args.gate == 'turn' or head[0] == 'COMPLETED' and report['reviewableGroundedValues'] > 0):
                    print(json.dumps(report, indent=2))
                    return
                if head[0] in ('FAILED', 'COMPLETED', 'STOPPED'):
                    if args.gate == 'diagnostic':
                        print(json.dumps(report, indent=2))
                        return
                    raise RuntimeError(f'{head[0]} before {args.gate} acceptance; see report.json')
                time.sleep(0.25)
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
        parser.add_argument('--run', type=Path, required=True, help='Sealed FREE parse run directory containing input.pdf and result/')
        parser.add_argument('--model', required=True, help='Local Qwen 2.5 tag configured for a 32768-token context')
        parser.add_argument('--expect', help='Require this exact scalar in the final Article snapshot')
        parser.add_argument('--schema', type=Path, required=True)
        parser.add_argument('--output', type=Path, required=True, help='Fresh private evidence directory')
        parser.add_argument('--gate', choices=('turn', 'article', 'diagnostic'), required=True)
        parser.add_argument('--max-attempts', type=int, default=128)
        parser.add_argument('--timeout', type=float, default=600)
        execute(parser.parse_args())
