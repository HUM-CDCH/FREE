"""Use an actual Pi worker and PostgreSQL to recover the exact tokenizer's compaction decision."""
import json
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest

from kei_exp.kie.extract import pi_bridge, pi_capture
from kei_exp.kie.extract.pi_session import PiSession
from kei_exp.workflows.coordination import CoordinationPool, Lease
from kei_exp.workflows.durable_extract import save_capture_output
from tests.test_durable_entry_reuse_postgres import seed
from tests.test_pi_capture_postgres import RESOURCES
from tests.test_pi_compaction import split_history

pytestmark = [pytest.mark.postgres, pytest.mark.slow]


def test_exact_vllm_pressure_preserves_the_summary_ordinal_and_offline_retry(database, coordination_database, monkeypatch):
    context = 8192
    model = 'nvidia/Qwen3.8-27B-NVFP4'
    pin = {'version': 1, 'sdk': '1.7.0', 'tokenizer': pi_capture.VLLM_POLICY, 'contextTokens': context,
           'maxTokens': context * 4, 'maxAttempts': 4,
           'resources': {**RESOURCES, 'modelRevision': 'b'*40, 'serverImage': 'sha256:'+'c'*64, 'templateDigest':'d'*64}}
    ids = seed(database, 'pressure', strategy='ARTICLE', method={'pi': pin}, options={'strategy': 'article'})
    provider = {'key':'instruct','adapter':'instruct','adapterVersion':1,'model':model,'maxTokens':256,
                'timeout':3,'url':'http://127.0.0.1:1/v1/chat/completions'}
    start, entries = split_history(model, ids['selection'])
    start['model']['contextWindow'] = context
    # Keep one completed tool batch after the previous summary. The transcript byte heuristic
    # cannot infer the exact template overhead and does not request another summary here.
    previous = {'type':'compaction', 'id':'previous-summary', 'parentId':entries[-3]['id'],
                'timestamp':entries[-3]['timestamp'], 'summary':'Previous summary', 'tokensBefore':4096,
                'firstKeptEntryId':entries[-4]['id']}
    # Pi refreshes the active system message after compacting away its original entry.
    system = next(entry for entry in entries if entry.get('message',{}).get('role') == 'system')
    restored_system = {**system,'id':'restored-system','parentId':previous['id']}
    entries[-2]['parentId'] = restored_system['id']
    entries[-2:-2] = [previous,restored_system]
    assert not pi_bridge.needs_compaction(entries,context)

    fresh_summary = 'Summarized the latest canonical read.'
    tokenized, generated = [], []
    def post(session, url, *, data, **options):
        request = json.loads(data)
        messages = request['messages']
        if url.endswith('/tokenize'):
            tokenized.append(messages)
            # Enough for a tiny call, too little for the configured 256-token reply.
            count = context - 100 if request.get('tools') and fresh_summary not in json.dumps(messages) else 128
            reply = {'count':count,'tokens':[1]*count,'max_model_len':context}
        else:
            assert url == provider['url']
            generated.append(request)
            reply = {'model':model, 'created':2, 'choices':[{'finish_reason':'stop',
                     'message':{'role':'assistant','content':fresh_summary}}],
                     'usage':{'prompt_tokens':128,'completion_tokens':11,'total_tokens':139}}
        return SimpleNamespace(status_code=200,json=lambda:reply)

    monkeypatch.setattr('requests.Session.post',post)
    monkeypatch.setattr(pi_capture,'verify_model',lambda *_:None)
    monkeypatch.setattr(pi_capture,'verify_served_context',lambda *_:None)
    extraction, first_attempt = ids['extraction'], ids['attempt']
    pool = CoordinationPool(coordination_database)
    try:
        with psycopg.connect(database, autocommit=True) as db:
            def graph():
                return db.execute('SELECT stage FROM extraction_runtime.plan WHERE "extractionId"=%s AND '
                                  "(stage LIKE 'pi-turn:%%' OR stage LIKE 'pi-admission:%%') ORDER BY stage",
                                  (extraction,)).fetchall()

            def plan(lease):
                journal = PiSession(lease)
                pending = pi_bridge.drive_session(lease, None, journal, dict(start), journal.load(), byte_budgeted=False)
                capture, = pending['pending']
                return capture

            def execute_summary(lease, capture):
                saved = lease.call('read_call',capture)
                assert saved['input']['request']['purpose']=='compaction'
                assert pi_capture.invoke_turn(lease,capture,saved,save_capture_output)['ok']
                return json.loads(saved['input']['request']['wire'])

            with Lease(pool,extraction,first_attempt) as lease:
                lease.call('resolve_selection',{'models':{'fields':provider,'reasoning':provider},'planner':1,
                          'options':{'strategy':'article'},'protocols':{'calls':1,'source':'document'}})
                with pytest.raises(ValueError,match='no saved tool boundary'):
                    pi_bridge.drive_session(lease,None,SimpleNamespace(checkpoint=lambda *_:None),dict(start),
                                            {'entries':[],'turn':0},byte_budgeted=False)
                assert graph() == [] and generated == []
                PiSession(lease).checkpoint(entries,0)
                first = plan(lease)
                assert graph() == [('pi-turn:0',)] and generated == []
                assert execute_summary(lease,first) == generated[0]
                before_retry = list(tokenized)
                assert len(before_retry) == 3  # initial refusal, ordinary turn pressure, first real SDK summary

            retry = str(uuid4())
            db.execute('INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") '
                       'VALUES (%s,%s,%s,2,%s)', (retry,extraction,ids['selection'],'kei-extract:'+retry))
            db.execute('UPDATE extraction_runtime.head SET intent=\'RUN\',"attemptId"=%s,fence=2,"leaseUntil"=NULL WHERE id=%s',
                       (retry,extraction))
            with Lease(pool,extraction,retry) as lease:
                while True:
                    capture = plan(lease)
                    request = lease.call('read_call',capture)['input']['request']
                    assert all(messages not in before_retry for messages in tokenized[len(before_retry):])
                    if request['purpose'] == 'turn':
                        break
                    assert execute_summary(lease,capture) == generated[-1]
                    assert len(generated) <= 2
                assert fresh_summary in request['wire'] and request['budget']['reserve'] == 256
                before_offline = list(tokenized)
                with monkeypatch.context() as offline:
                    offline.setattr(pi_capture,'verify_model',lambda *_:pytest.fail('offline replay contacted provider'))
                    offline.setattr('requests.Session.post',lambda *_a,**_k:pytest.fail('offline replay sent HTTP'))
                    assert plan(lease) == capture
                assert tokenized == before_offline
                stages = [row[0] for row in graph()]
                assert sorted(s for s in stages if s.startswith('pi-turn:')) == [f'pi-turn:{i}' for i in range(len(generated)+1)]
                assert sum(s.startswith('pi-admission:') for s in stages) == len(generated)
    finally:
        pool.close()
