"""Private paired Article/Pi diagnostics on one immutable source, with gold read only after inference."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
from threading import Lock
from time import monotonic

ARMS = ('article', 'pi', 'pi-explicit-value', 'pi-single-item')

# Only these pre-attestation registration bytes identify the archived development cells.
LEGACY_REGISTRATION_SHA256 = 'c9a875fb96bce767203e915d27a15111e0cf66d20247fb65dac0045a94c0757a'
EXECUTION_INPUTS = ('apps/parsing_service', 'apps/studio', 'packages', 'scripts', 'package.json',
                    'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.gitmodules')


def checkout_pin(checkout):
    """Observe Git when available. Run cleanliness is required only by registered scoring."""
    import subprocess
    try:
        revision = subprocess.run(['git', 'rev-parse', '--show-toplevel', 'HEAD'], cwd=checkout, capture_output=True, check=True)
        root, commit = revision.stdout.decode().splitlines()
        if Path(root).resolve() != Path(checkout).resolve():
            return None
        status = subprocess.run(['git', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', *EXECUTION_INPUTS],
                                cwd=checkout, capture_output=True, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    return {'commit': commit, 'clean': not status.stdout}


def configure_pi(arm):
    """These ablations exist only in the comparison worker, never in an admitted product method."""
    from kei_exp.kie.extract import pi_bridge
    current = pi_bridge.ArticlePiTools
    original, product_instructions = getattr(current, 'comparison_baseline', (current, pi_bridge.INSTRUCTIONS))
    pi_bridge.ArticlePiTools, pi_bridge.INSTRUCTIONS = original, product_instructions
    if arm not in ('pi-explicit-value', 'pi-single-item'):
        return
    single = arm == 'pi-single-item'
    instruction = ('Use flat, single-item arguments for each propose call.' if single else
                   'Supply the typed value explicitly for each literal proposal, including when you use an anchor.')
    instructions = product_instructions.replace('in propose.items', 'with individual propose calls') if single else product_instructions
    pi_bridge.INSTRUCTIONS = f'{instructions} {instruction}'

    class Ablation(original):
        comparison_baseline = original, product_instructions
        definitions = []
        for tool in original.definitions:
            if tool['name'] == 'propose':
                spec, description = tool['parameters'], tool['description']
                if single:
                    spec = spec['properties']['items']['items']
                    description = description.replace('Save items together.', 'Save one item per call.')
                else:
                    description = description.replace('omit value', 'supply its typed value')
                tool = {**tool, 'parameters': spec, 'description': description}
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
    def interval_union(include_open):
        seconds, right = 0.0, started
        for row in sorted(rows, key=lambda r: r['start']):
            left = max(started, row['start'])
            end = min(ended, row.get('end', ended if include_open else left))
            seconds += max(0, end - max(right, left))
            right = max(right, end)
        return seconds

    low, high = interval_union(False), interval_union(True)
    complete = all('end' in row for row in rows)
    known = [row['usage'] for row in rows if isinstance(row.get('usage'), dict)]
    return {'physicalRequests': len(rows), 'responsesWithUsage': len(known), 'inputTokens': total('prompt_tokens'),
            'outputTokens': total('completion_tokens'), 'inputTokensKnown': sum(u.get('prompt_tokens') or 0 for u in known),
            'outputTokensKnown': sum(u.get('completion_tokens') or 0 for u in known),
            'reasoningTokens': sum(reasoning) if all(type(v) is int for v in reasoning) else None,
            'toolFeedbackBytesAcrossRequests': sum(r['toolFeedbackBytes'] for r in rows), 'wallSeconds': duration,
            'inferenceHttpSeconds': low if complete else None, 'outsideInferenceHttpSeconds': duration - low if complete else None,
            'inferenceHttpSecondsLower': low, 'inferenceHttpSecondsUpper': high,
            'outsideInferenceHttpSecondsLower': max(0, duration - high), 'outsideInferenceHttpSecondsUpper': max(0, duration - low)}



def save_cell(conn, extraction, arm, pin, state, run, schema, output, started, ended, model, deadline, code_at_start):
    from kei_exp.kie.extract.durable import digest

    rows = [json.loads(p.read_bytes()) for p in sorted(output.glob('request-*.json'))]
    summary = telemetry(rows, started, ended)
    periods = conn.execute('''SELECT coalesce(i.request->>'purpose','ordinary'),c.descriptor ? 'derivedFrom',
        count(*) FROM extraction_runtime.capture c JOIN extraction_runtime.input i USING (id)
        WHERE c."extractionId"=%s AND (c.invoked OR EXISTS (SELECT 1 FROM extraction_runtime.checkpoint o WHERE o.id=c.id)
        OR EXISTS (SELECT 1 FROM extraction_runtime."callFailure" f WHERE f."captureId"=c.id)) GROUP BY 1,2''', (extraction,)).fetchall()
    summary.update(compactionCalls=sum(n for purpose, _, n in periods if purpose == 'compaction'),
                   recoveryCalls=sum(n for purpose, retry, n in periods if retry or purpose == 'repair'))
    results = conn.execute('''SELECT manifest->'receipt' FROM extraction_runtime.plan
        WHERE "extractionId"=%s AND manifest#>>'{receipt,name}' IN ('select_span','propose')
        ORDER BY (manifest->>'seq')::integer''', (extraction,)).fetchall()
    tool_history = [row for row, in results]
    (output / 'private-tool-history.json').write_text(json.dumps(tool_history))
    receipts = [r for r in tool_history if r['name'] == 'propose']
    summary['rejectedProposalCalls'] = sum(not r['result']['ok'] for r in receipts)
    artifact = output / 'private-artifact.json'
    if state == 'COMPLETED' and not artifact.is_file():
        raise ValueError('completed extraction lacks its captured final artifact')
    pins = {'generation': run.generation, 'digest': run.digest, 'run_id': run.run_id, 'schema': digest(schema),
            'model': model, 'configuration': pin, 'temperature': 0, 'thinking': False, 'deadlineSeconds': deadline}
    code_at_finish = checkout_pin(Path(__file__).resolve().parents[4])
    if code_at_start:
        pins['commit'] = code_at_start['commit']
        pins['cleanExecutionInputs'] = code_at_start['clean'] and code_at_finish == code_at_start
    snapshot_log = output / 'private-snapshots.jsonl'
    snapshots = [json.loads(row) for row in snapshot_log.read_text().splitlines()] if snapshot_log.exists() else []
    last = conn.execute('''SELECT values FROM extraction_runtime.snapshot WHERE "extractionId"=%s
        ORDER BY version DESC LIMIT 1''', (extraction,)).fetchone()
    captures = conn.execute('''SELECT c.id::text, i.request->>'purpose', o.output FROM extraction_runtime.capture c
        JOIN extraction_runtime.input i USING (id) JOIN extraction_runtime.checkpoint o USING (id)
        WHERE c."extractionId"=%s''', (extraction,)).fetchall()
    (output / 'private-completed-captures.json').write_text(json.dumps(captures))
    result = json.loads(artifact.read_bytes()) if artifact.is_file() and state in ('COMPLETED', 'FAILED') else None
    if state == 'FAILED' and result and (result.get('completeness') or {}).get('outcome') not in ('partial', 'failed'):
        result = None
    cell = {'arm': arm, 'retainedValues': last[0] if last else None, 'captureMetrics': capture_metrics(captures),
            'snapshots': snapshots, 'pins': pins, 'state': state, 'telemetry': summary, 'started': started,
            'artifact': result, 'proposals': receipts}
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



def _rates(tp, fp, fn):
    return {'tp': tp, 'fp': fp, 'fn': fn, 'precision': tp / (tp + fp) if tp + fp else None,
            'recall': tp / (tp + fn) if tp + fn else None, 'f1': 2 * tp / (2 * tp + fp + fn) if 2 * tp + fp + fn else None}


def _leaf_paths(value, path=()):
    if isinstance(value, dict):
        for name, child in value.items():
            yield from _leaf_paths(child, (*path, name))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _leaf_paths(child, (*path, index))
    elif value is not None:
        yield path, value


def _span_addresses(source, link):
    """Expand only the producer's linked range, whole cell or whole segment. Never search for the predicted text."""
    try:
        segment = link['segment']
        passage = source.by_id(segment)
        cells = {c.cell_id: c for c in passage.table.cells} if passage.table else {}
        cell = cells[link['cell']] if link.get('cell') is not None else None
        spans = (link.get('location') or {}).get('spans') or link.get('context')
        if not spans:
            spans = [{'segment': segment, 'start': cell.start if cell else 0, 'end': cell.end if cell else len(passage.text)}]
        if spans[0]['segment'] != segment:
            return []
        addresses = []
        for index, span in enumerate(spans):
            p = source.by_id(span['segment'])
            a, b = span['start'], span['end']
            if type(a) is not int or type(b) is not int or not 0 <= a < b <= len(p.text):
                return []
            cid = None
            if cell and index == 0:
                if not cell.start <= a < b <= cell.end:
                    return []
                cid = cell.cell_id
            elif p.table:
                matching = [c.cell_id for c in p.table.cells if c.start <= a < b <= c.end]
                cid = matching[0] if len(matching) == 1 else None
            addresses.append((p.id, a, b, cid))
        return addresses
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return []


def _at(record, path):
    for step in path:
        if not isinstance(record, dict):
            return None
        record = record.get(step)
    return record


def _occurrence_score(gold, rubric, record, links):
    from kei_exp.kie.extract.contexts import scalar_key

    row_path, identity = tuple(rubric['rowPath']), rubric['rowIdentity']
    reference = _at(gold['record'], row_path)
    predicted = _at(record, row_path) or []
    ids = {scalar_key(row[identity]): index for index, row in enumerate(reference)}
    if len(ids) != len(reference) or not isinstance(predicted, list):
        raise ValueError('invalid gold identities or predicted row array')
    paired, seen, duplicates, unknown = {}, set(), 0, 0
    for index, row in enumerate(predicted):
        key = row.get(identity) if isinstance(row, dict) else None
        owner = scalar_key(key)
        if type(key) in (str, int, float):
            duplicates += int(owner in seen)
            seen.add(owner)
        if owner in ids:
            paired.setdefault(ids[owner], index)
        else:
            unknown += 1
    leaves = dict(_leaf_paths(record))
    readings = gold['readings']
    reference_leaves = dict(_leaf_paths(gold['record']))
    paths = {tuple(reading['path']) for reading in readings}
    if len(paths) != len(readings) or paths != set(reference_leaves):
        raise ValueError('gold readings must cover every scalar exactly once')
    tp = attributed = exact = extra = exact_links = 0
    expected_rows, correct_rows, categories = Counter(), Counter(), {}
    operands_located = operands_ordered = derived_count = 0
    groups = {tuple(path): name for name, paths in rubric.get('groups', {}).items() for path in paths}
    if not groups.keys() <= paths:
        raise ValueError('unknown group path')
    for reading in readings:
        path = target = tuple(reading['path'])
        group = categories.setdefault(groups[path], {'correct': 0, 'expected': 0, 'correctAndAttributed': 0}) if path in groups else None
        if group is not None:
            group['expected'] += 1
        in_array = path[:len(row_path)] == row_path
        if in_array:
            owner = path[len(row_path)]
            expected_rows[owner] += 1
            if owner not in paired:
                continue
            target = (*row_path, paired[owner], *path[len(row_path) + 1:])
        if scalar_key(reference_leaves[path]) != scalar_key(reading['value']):
            raise ValueError('gold value and reading disagree')
        hit = target in leaves and scalar_key(leaves[target]) == scalar_key(reading['value'])
        refs = [(a['segment'], a['start'], a['end'], a.get('cell')) for a in reading['anchors']]
        if not refs:
            raise ValueError('expected canonical addresses')
        claims = links.get(target, [])
        valid = sum((c[:len(refs)] == refs if len(refs) > 1 else c == refs) for c in claims)
        if len(refs) > 1:
            derived_count += 1
            operands_located += int(set(refs) <= {span for claim in claims for span in claim})
            operands_ordered += int(bool(valid))
        tp += hit
        exact_links += valid
        exact += int(target in leaves and bool(valid))
        attributed += int(hit and bool(valid))
        extra += int(hit and 0 < valid < len(claims))
        if in_array:
            correct_rows[owner] += hit
        if group is not None:
            group['correct'] += hit
            group['correctAndAttributed'] += int(hit and bool(valid))
    return {**_rates(tp, len(leaves) - tp, len(readings) - tp), 'expected_leaf_instances': len(readings),
            'returned_leaf_instances': len(leaves), 'matched_row_ids': len(paired), 'expected_rows': len(reference),
            'predicted_rows': len(predicted), 'duplicate_row_ids': duplicates, 'unknown_rows': unknown,
            'complete_correct_rows': sum(correct_rows[k] == n for k, n in expected_rows.items()),
            'row_order_exact': list(paired) == list(range(len(reference))) and not (duplicates or unknown),
            'attributed_populated_paths': exact, 'correct_and_attributed_paths': attributed,
            'correct_values_with_extra_misattributed_link': extra, 'attribution_expected_denominator': len(readings),
            'attribution_correct_readings_denominator': tp, 'exact_matching_links': exact_links,
            'all_links': sum(map(len, links.values())), 'derived_readings': derived_count,
            'derived_all_operands_located': operands_located, 'derived_ordered_operands_located': operands_ordered,
            'categories': categories}


def _class_score(gold, rubric, record, links, source):
    import unicodedata

    dashes = str.maketrans(dict.fromkeys('‐‑‒–—―−', '-'))
    def norm(text):
        return ' '.join(unicodedata.normalize('NFKC', str(text)).translate(dashes).casefold().split()).strip(' .,;:')

    result = {}
    for field in rubric['fields']:
        wanted = {row['id']: row['text'] for row in gold['classes'] if row['field'] == field}
        readings = {norm(row['text']): (row['verdict'], row.get('class')) for row in gold['candidates'] if row['field'] == field}
        for owner, value in wanted.items():
            if owner.startswith('m:'):
                readings.setdefault(norm(value), ('IN', owner))
        seen, attributed = set(), set()
        out = duplicates = unjudged = unsure = 0
        values = record.get(field) or []
        if not isinstance(values, list):
            raise ValueError('expected a scalar list for equivalence-class scoring')
        for index, value in enumerate(values):
            if not isinstance(value, str) or not value.strip():
                continue
            key = norm(value)
            if key not in readings:
                unjudged += 1
                continue
            verdict, owner = readings[key]
            if verdict == 'UNSURE':
                unsure += 1
            elif owner is None:
                out += 1
            elif owner in wanted:
                duplicates += int(owner in seen)
                seen.add(owner)
                for claim in links.get((field, index), []):
                    literal = '\n'.join(source.by_id(segment).text[a:b] for segment, a, b, _ in claim)
                    if verdict in ('IN', 'REPEAT') and claim and norm(literal) == key:
                        attributed.add(owner)
            else:
                raise ValueError('unknown reference class')
        result[field] = {**_rates(len(seen), out + duplicates + unjudged, len(wanted) - len(seen)), 'gold': len(wanted),
                         'fp_out': out, 'fp_dup': duplicates, 'fp_unjudged': unjudged, 'unsure': unsure,
                         'correct_classes_with_linked_literal': len(attributed), 'expert_occurrence_attribution': None}
    return {'fields': result}


def _registered_scores(source, gold, rubric, cell):
    kind = rubric['kind']
    if kind not in ('occurrences', 'classes') or not rubric.get('provenance'):
        raise ValueError('a supported rubric and its gold provenance are required')
    def score(record, evidence):
        links = defaultdict(list)
        for link in evidence:
            path = tuple(link['path'])
            path = path[2:] if path[:2] == ('records', 0) else path
            links[path].append(_span_addresses(source, link))
        result = _occurrence_score(gold, rubric, record, links) if kind == 'occurrences' else _class_score(gold, rubric, record, links, source)
        return {'source_pins_match': True, **result}

    def saved(values):
        record = {row['node']['name']: row['modelValue'] for row in values}
        links = [e['producer'] for row in values for e in row['evidence'] if isinstance(e.get('producer'), dict)]
        return score(record, links)

    retained, first, last = {}, None, None
    for snapshot in cell.get('snapshots', []):
        retained.update({row['id']: row for row in snapshot['values']})
        latest = [retained[k] for k in sorted(retained)]
        last = saved(latest)
        hits = last['tp'] if kind == 'occurrences' else sum(f['tp'] for f in last['fields'].values())
        if first is None and hits:
            first = snapshot['at'] - cell['started']
    if cell.get('retainedValues') is not None:
        last = saved(cell['retainedValues'])
    artifact = cell.get('artifact')
    final = score(artifact['records'][0], artifact['evidence']) if artifact and artifact.get('records') else None
    return {'state': cell['state'], 'quality': {'final': final, 'retained': last}, 'firstGoldMatchSeconds': first,
            'artifactOutcome': (artifact.get('completeness') or {}).get('outcome') if artifact else None,
            'proposalCalls': _proposal_metrics(cell.get('proposals', [])), 'captureMetrics': cell.get('captureMetrics'),
            **cell['telemetry']}


def registered_compare(source, gold, rubric, cells, registration, case, *, gold_sha, schema_sha, schema,
                       class_reference=None, class_reference_sha=None, registration_sha=None):
    from kei_exp.kie.extract.durable import digest

    if len(cells) < 2 or len({c['arm'] for c in cells}) != len(cells):
        raise ValueError('supply at least two distinct conditions')
    scheduled = {arm for name, arm in registration['schedule'] if name == case}
    pins = cells[0]['pins']
    registered = registration['inputs'][case]
    legacy = (registration_sha == LEGACY_REGISTRATION_SHA256 and registration['commit'] == '633e1a98b6e725f56d52e277a00cb1f6d0e47f02' and
              not any(k in pins for k in ('commit', 'deadlineSeconds', 'trackedCodeChanges', 'cleanExecutionInputs')))
    if not legacy and (not pins.get('commit') or pins['commit'] != registration['commit'] or pins.get('cleanExecutionInputs') is not True):
        raise ValueError('registered comparison requires an attested commit and clean execution inputs')
    if (any(c['arm'] not in scheduled or c['pins'] != pins for c in cells)
            or (source.generation, source.digest, source.run_id) != (pins['generation'], pins['digest'], pins['run_id'])
            or (source.digest, gold_sha, schema_sha) != (registered['source'], registered['gold'], registered['schema'])
            or digest(schema) != pins['schema'] or (not legacy and pins.get('deadlineSeconds') != registration['timeoutSeconds'])
            or (pins['configuration']['maxAttempts'], pins['configuration']['contextTokens'], pins['temperature'], pins['thinking'])
            != (registration['maxAttempts'], registration['context'], registration['temperature'], registration['thinking'])):
        raise ValueError('reference, source, schema, deadline or model budgets differ from the preregistration')
    if 'originalReferenceDigest' in gold and rubric['kind'] == 'classes':
        if class_reference is None or class_reference_sha != gold['originalReferenceDigest']:
            raise ValueError('the registered gold projection requires its original pinned class reference')
        gold = class_reference
    elif class_reference is not None:
        raise ValueError('the registered gold does not delegate to another class reference')
    if rubric['kind'] == 'occurrences' and (source.generation, source.digest) != (gold['sourceGeneration'], gold['sourceDigest']):
        raise ValueError('occurrence gold refers to another source')
    return {'case': case, 'commit': registration['commit'], 'provenance': rubric['provenance'],
            'codeAttestation': 'legacy-registration-only' if legacy else 'clean-execution-inputs-at-start-and-finish',
            'deadlineSeconds': registration['timeoutSeconds'], 'conditions': {c['arm']: _registered_scores(source, gold, rubric, c) for c in cells}}


def capture_metrics(captures):
    """Count only retained successful provider responses. A cell can also include unclosed HTTP requests."""
    import hashlib
    from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT

    phases, tools, argument_sets, caps, stops = {}, Counter(), defaultdict(set), Counter(), Counter()
    invalid_selectors, bad_calls, bad_tokens = set(), 0, 0
    for _, purpose, body in captures:
        phase = purpose if purpose in ('repair', 'compaction') else 'ordinary'
        ledger = phases.setdefault(phase, {'capturedCalls': 0, 'callsWithUsage': 0, 'inputTokensKnown': 0, 'outputTokensKnown': 0})
        ledger['capturedCalls'] += 1
        response = body.get('response') if isinstance(body.get('response'), dict) else {}
        usage = response.get('usage') or {}
        if usage:
            ledger['callsWithUsage'] += 1
            ledger['inputTokensKnown'] += usage.get('prompt_tokens') or 0
            ledger['outputTokensKnown'] += usage.get('completion_tokens') or 0
        for call in body.get('calls') or []:
            if type(call.get('max_output_tokens')) is int:
                caps[str(call['max_output_tokens'])] += 1
        for choice in response.get('choices') or []:
            if choice.get('finish_reason') in ('stop', 'length', 'tool_calls', 'content_filter'):
                stops[choice['finish_reason']] += 1
            calls = choice['message'].get('tool_calls') or []
            for item in calls:
                fn = item['function']
                name = fn['name'] if fn['name'] in ('outline', 'read', 'search', 'select_span', 'propose', 'status', 'finish') else 'other'
                args = fn.get('arguments')
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except ValueError:
                        pass
                key = hashlib.sha256(json.dumps(args, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                tools[name] += 1
                argument_sets[name].add(key)
                if name == 'select_span' and isinstance(args, dict) and any(
                        isinstance(args.get(k), str) and len(args[k]) > ANCHOR_LIMIT for k in ('prefix', 'suffix')):
                    invalid_selectors.add(key)
                    bad_calls += 1
                    if len(calls) == 1:
                        bad_tokens += usage.get('completion_tokens') or 0
    return {'observedUsageByPurpose': phases, 'observedInternalCompletionCaps': dict(caps), 'observedFinishReasons': dict(stops),
            'observedRequestedTools': dict(tools), 'distinctArgumentSetsByTool': {k: len(v) for k, v in argument_sets.items()},
            'observedOverlengthSelectors': {'limit': ANCHOR_LIMIT, 'calls': bad_calls, 'uniqueArgumentSets': len(invalid_selectors),
                                            'generationTokensInSingleCallReplies': bad_tokens}}


def _proposal_metrics(receipts):
    args = [p['args'] for p in receipts if p['result']['ok']]
    items = [item for a in args for item in (a.get('items') or [a])]
    return {'calls': len(receipts), 'batchCalls': sum('items' in p['args'] for p in receipts),
            'acceptedItems': len(items), 'anchorWithoutValue': sum(bool(i.get('anchor')) and 'value' not in i for i in items)}


def _review_loss(judgments):
    """Each blinded row describes a rejected reading and its independently matched final/Review outcomes."""
    metrics = Counter()
    if type(judgments.get('traceComplete')) is not bool or not isinstance(judgments.get('rows'), list):
        raise ValueError('validation observations require traceComplete and an array of judged readings')
    for row in judgments['rows']:
        for key in ('useful', 'inPrimary', 'inReview'):
            if key not in row or not (row[key] is None or type(row[key]) is bool):
                raise ValueError('each validation judgment requires nullable boolean outcomes')
        metrics['rejectedReadings'] += 1
        if row['useful'] is None:
            metrics['unjudged'] += 1
        elif row['useful']:
            metrics['usefulRejected'] += 1
            if row['inPrimary'] is True:
                metrics['presentInPrimary'] += 1
            elif row['inReview'] is True:
                metrics['availableInReview'] += 1
            elif row['inPrimary'] is False and row['inReview'] is False:
                metrics['lost'] += 1
            else:
                metrics['retentionUnknown'] += 1
    counts = {k: metrics[k] for k in ('rejectedReadings', 'unjudged', 'usefulRejected', 'presentInPrimary',
                                      'availableInReview', 'lost', 'retentionUnknown')}
    return {**counts, 'traceComplete': judgments['traceComplete'],
            'totalUsefulLost': counts['lost'] if judgments['traceComplete'] and not (counts['unjudged'] or counts['retentionUnknown']) else None}



def exclusive_server_usage(cell, samples, offset, until):
    """Infer an opening cumulative counter from matching idle samples and already-closed client responses."""
    requests = cell.get('_requests', [])
    if not requests or not samples or until is None:
        return None
    start = cell['started'] + offset
    end = start + cell['telemetry']['wallSeconds']
    idle = [r for r in samples if start <= r['at'] < until - 1
            and r['num_requests_running'] == r['num_requests_waiting'] == 0]
    opening, closing = defaultdict(list), defaultdict(list)
    for r in idle:
        at = r['at'] - offset
        counters = (r['prompt_tokens_total'], r['generation_tokens_total'])
        if r['at'] >= end:
            closing[counters].append(r['at'])
            continue
        if any(q['start'] - 1 <= at <= q.get('end', float('inf')) + 1 for q in requests):
            continue
        replies = [q.get('usage') for q in requests if q.get('end', float('inf')) < at]
        if all(isinstance(u, dict) and 'prompt_tokens' in u and 'completion_tokens' in u for u in replies):
            baseline = (counters[0] - sum(u['prompt_tokens'] for u in replies),
                        counters[1] - sum(u['completion_tokens'] for u in replies))
            opening[baseline].append(at)
    def stable(readings):
        return [(counter, len(times)) for counter, times in readings.items() if max(times) - min(times) >= 2]
    starts, ends = stable(opening), stable(closing)
    if len(starts) != 1 or len(ends) != 1:
        return None
    (a, observed_at_start), (b, observed_at_end) = starts[0], ends[0]
    counts = [int(y - x) for x, y in zip(a, b)]
    summary = cell['telemetry']
    for value, name in zip(counts, ('inputTokens', 'outputTokens')):
        if value < summary[name + 'Known'] or summary[name] is not None and value != summary[name]:
            raise ValueError('server counters disagree with the observed response usage')
    return {'engineInputTokens': counts[0], 'engineGeneratedTokens': counts[1], 'openingIdleObservations': observed_at_start,
            'closingIdleObservations': observed_at_end}



def _cell_from_file(path):
    cell = json.loads(path.read_bytes())
    # Earlier cells kept optional complete provider records in a separate private diagnostic.
    captures = path.with_name('private-completed-captures.json')
    if 'captureMetrics' not in cell and captures.exists():
        cell['captureMetrics'] = capture_metrics(json.loads(captures.read_bytes()))
    requests = [json.loads(p.read_bytes()) for p in sorted(path.parent.glob('request-*.json'))]
    if 'captureMetrics' not in cell and (cell.get('artifact') or {}).get('calls'):
        calls = cell['artifact']['calls']
        cell['captureMetrics'] = {'observedInternalCompletionCaps': dict(Counter(str(c['max_output_tokens']) for c in calls
                                                                                if type(c.get('max_output_tokens')) is int))}
    if requests and len(requests) == cell['telemetry']['physicalRequests']:
        cell['_requests'] = requests
        start = cell['started']
        cell['telemetry'].update(telemetry(requests, start, start + cell['telemetry']['wallSeconds']))
    return cell


if __name__ == '__main__':
    from kei_exp.kie.passages import load
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('gold', type=Path)
    parser.add_argument('output', type=Path, help='fresh private report, including blind citation rows')
    parser.add_argument('cells', nargs='+', type=Path)
    parser.add_argument('--rubric', type=Path, help='Registered occurrence or equivalence-class scoring options')
    parser.add_argument('--registration', type=Path, help='Pre-inference matrix, input hashes and budgets')
    parser.add_argument('--schema', type=Path, help='Exact schema bytes used in the registered extraction')
    parser.add_argument('--class-reference', type=Path, help='Original private adjudication named by the registered gold projection')
    parser.add_argument('--engine-ledger', type=Path, help='Private exclusive-replica counter samples with case and UTC bounds')
    parser.add_argument('--case', help='Case key in the registration')
    parser.add_argument('--validation-judgments', type=Path, help='Optional independent judgments of rejected readings by arm')
    args = parser.parse_args()
    import hashlib
    source, gold = load(args.run), json.loads(args.gold.read_bytes())
    cells = [_cell_from_file(path) for path in args.cells]
    if any((args.rubric, args.registration, args.schema, args.case, args.class_reference, args.validation_judgments, args.engine_ledger)):
        if not all((args.rubric, args.registration, args.schema, args.case)):
            parser.error('registered scoring requires --rubric, --registration, --schema and --case')
        registration = json.loads(args.registration.read_bytes())
        rubric = json.loads(args.rubric.read_bytes())
        report = registered_compare(source, gold, rubric, cells, registration, args.case,
                                    gold_sha=hashlib.sha256(args.gold.read_bytes()).hexdigest(),
                                    schema_sha=hashlib.sha256(args.schema.read_bytes()).hexdigest(),
                                    schema=json.loads(args.schema.read_bytes()),
                                    class_reference=json.loads(args.class_reference.read_bytes()) if args.class_reference else None,
                                    class_reference_sha=hashlib.sha256(args.class_reference.read_bytes()).hexdigest() if args.class_reference else None,
                                    registration_sha=hashlib.sha256(args.registration.read_bytes()).hexdigest())
        report['registrationSha256'] = hashlib.sha256(args.registration.read_bytes()).hexdigest()
        report['rubricSha256'] = hashlib.sha256(args.rubric.read_bytes()).hexdigest()
        judgments = json.loads(args.validation_judgments.read_bytes()) if args.validation_judgments else {}
        engine = json.loads(args.engine_ledger.read_bytes()) if args.engine_ledger else {}
        if engine and engine.get('case') != args.case:
            parser.error('server observation ledger refers to another case')
        for cell in cells:
            arm = cell['arm']
            result = report['conditions'][arm]
            result['serverCounterUsage'] = (exclusive_server_usage(cell, engine['samples'], engine['clockOffsetSeconds'],
                                                                   engine['observationEndsUtc'].get(arm)) if engine else None)
            result['validationLoss'] = _review_loss(judgments[arm]) if arm in judgments else None
    else:
        report = compare(source, gold, cells)
    with args.output.open('x') as out:
        json.dump(report, out)
