"""Private paired Article/Pi diagnostics on one immutable source, with gold read only after inference."""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
from threading import Lock
from time import monotonic

ARMS = ('article', 'pi', 'pi-explicit-value', 'pi-single-item')


def configure_pi(arm):
    """These ablations exist only in the comparison worker, never in an admitted product method."""
    from kei_exp.kie.extract import pi_bridge
    if arm not in ('pi-explicit-value', 'pi-single-item'):
        return
    original = pi_bridge.ArticlePiTools
    single = arm == 'pi-single-item'
    instruction = ('Use one item per propose call.' if single else
                   'Supply the typed value explicitly for each literal proposal, including when you use an anchor.')
    pi_bridge.INSTRUCTIONS += ' For this experiment the following instruction takes precedence: ' + instruction

    class Ablation(original):
        definitions = []
        for tool in original.definitions:
            if tool['name'] == 'propose':
                spec = tool['parameters']
                if single:
                    spec = {**spec, 'properties': {k: v for k, v in spec['properties'].items() if k != 'items'}}
                tool = {**tool, 'parameters': spec, 'description': instruction}
            definitions.append(tool)

        def execute(self, name, arguments, **options):
            if name == 'propose':
                if single and 'items' in arguments:
                    raise ValueError(instruction)
                for item in arguments.get('items') or [arguments]:
                    if (not single and isinstance(item, dict) and item.get('anchor')
                            and item.get('value') is None and not (item.get('operands') or item.get('premises'))):
                        raise ValueError(instruction)
            return super().execute(name, arguments, **options)

    pi_bridge.ArticlePiTools = Ablation


def observe_requests(output, endpoint, model, maximum):
    """Measure physical inference intervals, including streamed bodies. Enforce the same request cap."""
    import requests
    from kei_exp.kie.extract.llm import THINKING_OFF

    send = requests.Session.send
    lock = Lock()
    count = 0

    def observed(session, request, **options):
        nonlocal count
        if request.method != 'POST' or request.url != endpoint:
            return send(session, request, **options)
        body = json.loads(request.body)
        if (body.get('model') != model or body.get('temperature') != 0
                or body.get('chat_template_kwargs', THINKING_OFF) != THINKING_OFF
                or not 1 <= body.get('max_tokens', 0) <= 32768):
            raise ValueError('inference request differs from the paired model configuration')
        with lock:
            if count >= maximum:
                raise ValueError('comparison inference budget exhausted')
            count += 1
            path = output / f'request-{count:05}.json'
        row = {'start': monotonic(), 'toolFeedbackBytes': sum(len(m['content'].encode()) for m in body['messages']
                                                              if m['role'] == 'tool')}
        path.write_text(json.dumps(row))
        def finish():
            row['end'] = monotonic()
            path.write_text(json.dumps(row))
        try:
            response = send(session, request, **options)
            if options.get('stream') and response.headers.get('content-type', '').startswith('text/event-stream'):
                lines = response.iter_lines
                def observed_lines(*args, **kwargs):
                    try:
                        for line in lines(*args, **kwargs):
                            if line.startswith(b'data:') and line[5:].strip() != b'[DONE]':
                                part = json.loads(line[5:])
                                if part.get('usage'):
                                    row['usage'] = part['usage']
                            yield line
                    finally:
                        finish()
                response.iter_lines = observed_lines
            else:
                if response.ok:
                    row['usage'] = response.json().get('usage')
                finish()
            return response
        except BaseException:
            finish()
            raise
    requests.Session.send = observed


def check_template_default():
    """Pi relies on the serving default. Article sends the same thinking switch explicitly."""
    import os
    import subprocess
    probe = """import json,subprocess,sys
argv=json.loads(subprocess.check_output(['docker','inspect','--format','{{json .Config.Cmd}}',sys.argv[1]]))
switch='--default-chat-template-kwargs'
print(json.dumps(json.loads(argv[argv.index(switch)+1]) if switch in argv else None))
"""
    remote = subprocess.run(['ssh', '-T', '-o', 'BatchMode=yes', os.environ['FREE_PI_VLLM_SSH_HOST'],
                             'python3', '-', os.environ['FREE_PI_VLLM_CONTAINER']],
                            input=probe, text=True, capture_output=True, timeout=30, check=True)
    if json.loads(remote.stdout) != {'enable_thinking': False}:
        raise ValueError('paired comparison requires an attested thinking-disabled deployment default')


def telemetry(rows, started, ended):
    """Wall time outside the union of provider HTTP intervals includes orchestration and tokenization."""
    def total(key):
        values = [(r.get('usage') or {}).get(key) for r in rows]
        return sum(values) if all(type(v) is int for v in values) else None

    reasoning = [(r.get('usage') or {}).get('completion_tokens_details') or {} for r in rows]
    reasoning = [r.get('reasoning_tokens') for r in reasoning]
    duration = ended - started
    inference = 0.0
    right = started
    for row in sorted(rows, key=lambda r: r['start']):
        if 'end' not in row:
            inference = None
            break
        inference += max(0, min(ended, row['end']) - max(right, row['start']))
        right = max(right, row['end'])
    return {'physicalRequests': len(rows), 'inputTokens': total('prompt_tokens'), 'outputTokens': total('completion_tokens'),
            'reasoningTokens': sum(reasoning) if all(type(v) is int for v in reasoning) else None,
            'toolFeedbackBytesAcrossRequests': sum(r['toolFeedbackBytes'] for r in rows), 'wallSeconds': duration,
            'inferenceHttpSeconds': inference, 'outsideInferenceHttpSeconds': None if inference is None else duration - inference}


def save_cell(conn, extraction, arm, pin, state, run, schema, output, started, ended, model):
    from kei_exp.kie.extract.durable import digest

    rows = [json.loads(p.read_bytes()) for p in sorted(output.glob('request-*.json'))]
    summary = telemetry(rows, started, ended)
    periods = conn.execute('''SELECT coalesce(i.request->>'purpose','ordinary'),c.descriptor ? 'derivedFrom',
        count(*) FROM extraction_runtime.capture c JOIN extraction_runtime.input i USING (id)
        WHERE c."extractionId"=%s AND (c.invoked OR EXISTS (SELECT 1 FROM extraction_runtime.checkpoint o WHERE o.id=c.id)
        OR EXISTS (SELECT 1 FROM extraction_runtime."callFailure" f WHERE f."captureId"=c.id)) GROUP BY 1,2''', (extraction,)).fetchall()
    summary.update(compactionCalls=sum(n for purpose, _, n in periods if purpose == 'compaction'),
                   recoveryCalls=sum(n for purpose, retry, n in periods if retry or purpose == 'repair'))
    proposals = conn.execute('''SELECT manifest->'receipt' FROM extraction_runtime.plan
        WHERE "extractionId"=%s AND manifest#>>'{receipt,name}'='propose'
        ORDER BY (manifest->>'seq')::integer''', (extraction,)).fetchall()
    receipts = [row for row, in proposals]
    summary['rejectedProposalCalls'] = sum(not r['result']['ok'] for r in receipts)
    artifact = output / 'private-artifact.json'
    if state == 'COMPLETED' and not artifact.is_file():
        raise ValueError('completed extraction lacks its captured final artifact')
    pins = {'generation': run.generation, 'digest': run.digest, 'run_id': run.run_id, 'schema': digest(schema),
            'model': model, 'configuration': pin, 'temperature': 0, 'thinking': False}
    snapshot_log = output / 'private-snapshots.jsonl'
    snapshots = [json.loads(row) for row in snapshot_log.read_text().splitlines()] if snapshot_log.exists() else []
    cell = {'arm': arm, 'snapshots': snapshots, 'pins': pins, 'state': state, 'telemetry': summary, 'started': started,
            'artifact': json.loads(artifact.read_bytes()) if state == 'COMPLETED' else None, 'proposals': receipts}
    (output / 'private-cell.json').write_text(json.dumps(cell))


def compare(run, gold, cells):
    """Use FREE's field scorer and occurrence-aware claim keys. Leave semantic judgments to blinded reviewers."""
    from experiments.article_candidates import scoring
    from experiments.extraction import iterative_eval

    if len(cells) < 2 or len({c['arm'] for c in cells}) != len(cells):
        raise ValueError('supply at least two distinct comparison conditions')
    pins = cells[0]['pins']
    if (any(c['pins'] != pins for c in cells) or
            any(pins[k] != getattr(run, k) for k in ('generation', 'digest', 'run_id'))):
        raise ValueError('source, schema, deployment or budgets differ between cells')
    records, fields, exhaustive = scoring._reference(gold)
    expected, _ = iterative_eval.artifact_fields({'records': records})
    doc = run.run_id
    sheet = {'path': doc, 'sha256': pins['schema'], 'fields': fields,
             'documents': {doc: [{f: expected.get(f, []) for f in fields}]}}
    wanted = scoring._claims(records[0], gold.get('array_identities', {}), reference=True)
    wanted_counts = Counter(scoring._claim_key(c) for c in wanted.values())
    packet, results = {}, {}
    for cell in cells:
        artifact = cell['artifact'] or {'records': []}
        claims = scoring._claims(next(iter(artifact['records']), {}), gold.get('array_identities', {}))
        counts = Counter(scoring._claim_key(c) for c in claims.values())
        citation_rows, invalid = scoring._citations(doc, gold, run, artifact, 'baseline')
        packet.update({r['id']: r for _, r in citation_rows})
        score = iterative_eval.score(sheet, {doc: artifact}, phase='paired', eval_id='article-pi',
                                     options={'exhaustive': exhaustive, 'casefold': True, 'numeric': True})
        results[cell['arm']] = {**cell['telemetry'], 'state': cell['state'], 'fields': score['per_field'],
                                'fieldMicro': score['micro'], 'invalidCitations': invalid,
                                'citations': [(list(path), row['id']) for path, row in citation_rows],
                                'matchedClaims': (counts & wanted_counts).total(), 'expectedClaims': wanted_counts.total()}
        first_match = None
        for snapshot in cell.get('snapshots', []):
            root = {v['node']['name']: v['modelValue'] for v in snapshot['values'] if v['processing'] == 'saved'}
            snapshot_claims = scoring._claims(root, gold.get('array_identities', {}))
            if any(scoring._claim_key(c) in wanted_counts for c in snapshot_claims.values()):
                first_match = snapshot['at'] - cell['started']
                break
        results[cell['arm']]['firstGoldMatchedSnapshotSeconds'] = first_match
        list_wanted = Counter(scoring._claim_key(c) for path,c in wanted.items() if any(type(p) is int for p in path[2:]))
        list_found = Counter(scoring._claim_key(c) for path,c in claims.items() if any(type(p) is int for p in path[2:]))
        results[cell['arm']]['listLeafRecall'] = ((list_wanted & list_found).total() / list_wanted.total()
                                                 if list_wanted else None)
        results[cell['arm']]['excessRepeatedGoldListClaims'] = (sum(max(0, n-list_wanted[k])
                for k,n in list_found.items() if k in list_wanted) if exhaustive else None)
    return {'conditions': results, 'blindedSupportPacket': sorted(packet.values(), key=lambda r: r['id'])}


if __name__ == '__main__':
    from kei_exp.kie.passages import load
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('gold', type=Path)
    parser.add_argument('output', type=Path, help='fresh private report, including blind citation rows')
    parser.add_argument('cells', nargs='+', type=Path)
    args = parser.parse_args()
    report = compare(load(args.run), json.loads(args.gold.read_bytes()), [json.loads(p.read_bytes()) for p in args.cells])
    with args.output.open('x') as out:
        json.dump(report, out)
