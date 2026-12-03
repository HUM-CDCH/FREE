"""Exercise the composer-v2 wire and global reservation under FREE's restricted coordination role."""
import inspect

import psycopg
import pytest

from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.pi_capture import POLICY, prepare_turn
from kei_exp.workflows import durable_extract as worker
from kei_exp.workflows.coordination import Lease
from tests.test_durable_entry_reuse_postgres import seed

pytestmark = pytest.mark.postgres

RESOURCES = {'modelDigest': 'a' * 64, 'runnerDigest': 'b' * 64, 'serverVersion': '0.1.0', 'nodeVersion': 'v24.17.0'}


@pytest.fixture(autouse=True)
def pinned_test_model(monkeypatch):
    monkeypatch.setattr('kei_exp.kie.extract.pi_capture.verify_model', lambda provider, resources: None)
    monkeypatch.setattr('kei_exp.kie.extract.pi_capture.verify_served_context', lambda provider, resources, context: None)



def test_pi_capture_replays_exact_wire_and_charges_unknown_attempts(database, coordination_database, monkeypatch):
    model = 'qwen2.5:7b'
    pin = {'version': 1, 'sdk': '1.7.0', 'resources': RESOURCES, 'tokenizer': POLICY, 'contextTokens': 8192, 'maxAttempts': 2, 'maxTokens': 12000}
    ids = seed(database, 'fixture', strategy='ARTICLE', method={'pi': pin}, options={'strategy': 'article'})
    extract, attempt = ids['extraction'], ids['attempt']
    provider = {'key': 'instruct', 'adapter': 'instruct', 'adapterVersion': 1, 'model': model, 'maxTokens': 64,
                'timeout': 1, 'url': 'http://127.0.0.1:1/v1/chat/completions'}
    frozen = {'models': {'fields': provider, 'reasoning': provider}, 'planner': 1, 'options': {'strategy': 'article'},
              'protocols': {'calls': 1, 'source': 'document'}}
    body = {'model': model, 'stream': False, 'max_tokens': 32, 'temperature': 0,
            'messages': [{'role': 'user', 'content': '🔬 e\u0301'}],
            'tools': [{'type': 'function', 'function': {'name': 'read', 'parameters': {'type': 'object'}}}]}
    output = {'created': 1, 'model': model, 'choices': [{'finish_reason': 'tool_calls', 'message': {'role': 'assistant', 'content': '',
              'tool_calls': [{'id': 'first', 'type': 'function', 'function': {'name': 'read', 'arguments': '{}'}}]}}],
              'usage': {'prompt_tokens': 12, 'completion_tokens': 5, 'total_tokens': 17}}
    posted = []
    class Reply:
        status_code = 200
        def json(self):
            return output
    def post(session, url, *, data, headers, allow_redirects, timeout):
        assert not allow_redirects and not session.trust_env
        posted.append(data)
        return Reply()
    monkeypatch.setattr('requests.Session.post', post)
    worker.configure(coordination_database)
    pool = worker.coordinator()
    commit_replies = []
    real_call = pool.call
    def lose_first_commit_acknowledgement(routine, *args):
        reply = real_call(routine, *args)
        if routine == 'commit_output':
            commit_replies.append(reply)
            if len(commit_replies) == 1:
                raise ConnectionError('test connection lost after commit')
        return reply
    monkeypatch.setattr(pool, 'call', lose_first_commit_acknowledgement)
    invoke = inspect.unwrap(worker.invoke_capture)
    try:
        with Lease(pool, extract, attempt) as lease:
            lease.call('resolve_selection', frozen)
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                prepare_turn(lease, 99, {**body, 'headers': {}})
            turn = prepare_turn(lease, 0, body)
            assert turn['response'] is None
            with pytest.raises(psycopg.errors.UniqueViolation):
                prepare_turn(lease, 0, {**body, 'temperature': 1})
            assert lease.call('begin_call', turn['capture'])  # Worker disappeared in the network gap.
        with psycopg.connect(database, autocommit=True) as db:
            db.execute('UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp() WHERE id=%s', (extract,))
        assert invoke(extract, attempt, turn['capture'])['ok']
        with Lease(pool, extract, attempt) as lease:
            assert prepare_turn(lease, 0, body)['response'] == output
            with pytest.raises(psycopg.errors.UniqueViolation):
                prepare_turn(lease, 0, body, purpose='compaction')
            second = prepare_turn(lease, 1, body, purpose='compaction')
        assert invoke(extract, attempt, turn['capture'])['ok']
        with pytest.raises(psycopg.errors.ProgramLimitExceeded):
            invoke(extract, attempt, second['capture'])
        assert posted == [canonical(body).encode()]
        assert len(commit_replies) == 2 and commit_replies[0] == commit_replies[1]
        with psycopg.connect(database) as db:
            count, = db.execute("SELECT count(*) FROM extraction_runtime.plan WHERE stage LIKE 'pi-admission:%'").fetchone()
            assert count == 2
    finally:
        worker.close_coordination()


@pytest.mark.parametrize('bad', ['created', 'finish', 'usage', 'model', 'text', 'zero_usage', 'prose_repair', 'rounded_tool_int', 'tool_decode_depth', 'reply_decode_depth', 'tool_decimal_error'])
def test_pi_retry_obeys_budget_after_failed_response(database, coordination_database, monkeypatch, bad):
    from copy import deepcopy
    from uuid import uuid4
    model = 'qwen2.5:7b'
    request = {'model': model, 'messages': [{'role': 'user', 'content': 'sample'}], 'max_tokens': 16}
    bound = len(canonical(request).encode()) + 512 + 64 + 16
    pin = {'version': 1, 'sdk': '1.7.0', 'resources': RESOURCES, 'tokenizer': POLICY, 'contextTokens': 8192, 'maxAttempts': 10,
           'maxTokens': bound + 13}
    ids = seed(database, 'fixture', strategy='ARTICLE', method={'pi': pin}, options={'strategy': 'article'})
    extract, first = ids['extraction'], ids['attempt']
    provider = {'key': 'instruct', 'adapter': 'instruct', 'adapterVersion': 1, 'model': model, 'maxTokens': 16,
                'timeout': 1, 'url': 'http://127.0.0.1:1/v1/chat/completions'}
    frozen = {'models': {'fields': provider, 'reasoning': provider}, 'planner': 1, 'options': {'strategy': 'article'},
              'protocols': {'calls': 1, 'source': 'document'}}
    replies = [{'model': model, 'choices': [{'finish_reason': 'stop', 'message': {'role':'assistant','content':'done'}}],
                'usage': {'prompt_tokens': 9, 'completion_tokens': 4, 'total_tokens': 13}}]
    replies[0]['created'] = 1
    replies.append(deepcopy(replies[0]))
    purpose = 'repair' if bad == 'prose_repair' else 'turn'
    tool_reply = {'finish_reason': 'tool_calls', 'message': {'role':'assistant','tool_calls': [
        {'type':'function','id':'retained','function':{'name':'read','arguments':'{}'}}]}}
    if bad == 'prose_repair':
        replies[1]['choices'] = [tool_reply]
    if bad == 'rounded_tool_int':
        replies[0]['choices'] = [tool_reply]
        tool_reply['message']['tool_calls'][0]['function']['arguments'] = '{"offset":9007199254740993}'
    if bad in ('tool_decode_depth', 'tool_decimal_error'):
        from decimal import InvalidOperation
        # Exercise failures inside the decoder with a small, well-formed response.
        replies[0]['choices'] = [tool_reply]
        tool_reply['message']['tool_calls'][0]['function']['arguments'] = '{"offset":1.0}'
        def fail_inner_decoder(_):
            if bad == 'tool_decimal_error':
                raise InvalidOperation()
            raise RecursionError('decoder nesting limit')
        monkeypatch.setattr('kei_exp.kie.extract.pi_capture._safe_float', fail_inner_decoder)
    if bad == 'zero_usage':
        replies[0]['usage'] = dict.fromkeys(('prompt_tokens','completion_tokens','total_tokens'),0)
    if bad == 'created':
        del replies[0]['created']
    elif bad == 'finish':
        replies[0]['choices'][0]['message']['tool_calls'] = [{'id':'unaccepted'}]
    elif bad == 'usage':
        replies[0]['usage']['total_tokens'] += 1
    elif bad == 'model':
        replies[0]['model'] = 'another-model'
    elif bad == 'text':
        replies[0]['choices'][0]['message']['content'] = ['not assistant text']
    class Reply:
        status_code = 200
        def json(self):
            if bad == 'reply_decode_depth' and len(replies) == 2:
                replies.pop(0)
                raise RecursionError('decoder nesting limit')
            return replies.pop(0)
    monkeypatch.setattr('requests.Session.post', lambda *args, **kwargs: Reply())
    worker.configure(coordination_database)
    pool = worker.coordinator()
    invoke = inspect.unwrap(worker.invoke_capture)
    try:
        with Lease(pool, extract, first) as lease:
            lease.call('resolve_selection', frozen)
            turn = prepare_turn(lease, 0, request, purpose=purpose)
            saved = lease.call('read_call', turn['capture'])
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                lease.call('commit_output', turn['capture'], saved['input']['digest'], {})
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                lease.call('publish_plan', str(uuid4()), 'pi-admission:42', {'plannerVersion':1,'units':[],
                    'coverage':{},'selectionId':ids['selection'],'sourceGeneration':lease.state['source']['generation']})
        assert not invoke(extract, first, turn['capture'])['ok']  # malformed output goes to attempt-local failures
        with Lease(pool, extract, first) as lease:
            with pytest.raises(ValueError, match='failed in this attempt'):
                prepare_turn(lease, 0, request, purpose=purpose)
        retry = str(uuid4())
        with psycopg.connect(database, autocommit=True) as db:
            assert db.execute('SELECT "inFlight" FROM extraction_runtime.capture WHERE id=%s', (turn['capture'],)).fetchone() == (False,)
            assert db.execute('SELECT intent FROM extraction_runtime.head WHERE id=%s',(extract,)).fetchone() == ('PAUSE',)
            db.execute('INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") VALUES (%s,%s,%s,2,%s)',
                       (retry,extract,ids['selection'],'kei-extract:'+retry))
            db.execute('UPDATE extraction_runtime.head SET intent=\'RUN\',"attemptId"=%s,fence=2,"leaseUntil"=NULL WHERE id=%s', (retry,extract))
        with Lease(pool, extract, retry) as lease:
            assert prepare_turn(lease, 0, request, purpose=purpose) == turn
        if bad in ('usage', 'zero_usage', 'model', 'reply_decode_depth'):
            with pytest.raises(psycopg.errors.ProgramLimitExceeded):
                invoke(extract, retry, turn['capture'])  # untrusted usage retains the entire first reservation
            assert len(replies) == 1
            return
        assert invoke(extract, retry, turn['capture'])['ok']  # validated usage from the failed attempt reconciled
        with Lease(pool, extract, retry) as lease:
            assert prepare_turn(lease, 0, request, purpose=purpose)['response']['created'] == 1
            third = prepare_turn(lease, 1, request)
        with pytest.raises(psycopg.errors.ProgramLimitExceeded):
            invoke(extract, retry, third['capture'])  # token budget, despite eight attempt slots remaining
        assert not replies
    finally:
        worker.close_coordination()


@pytest.mark.parametrize('bad_url', ['https://example.invalid/v1/chat/completions','http://127.0.0.1:1/other'])
def test_pi_rejects_non_local_or_wrong_route(database, coordination_database, bad_url):
    pin = {'version': 1, 'sdk': '1.7.0', 'resources': RESOURCES, 'tokenizer': POLICY, 'contextTokens': 8192, 'maxAttempts': 2, 'maxTokens': 8192}
    ids = seed(database,'fixture',strategy='ARTICLE',method={'pi':pin},options={'strategy':'article'})
    model = 'qwen2.5:7b'
    provider = {'key':'instruct','adapter':'instruct','adapterVersion':1,'model':model,'maxTokens':64,'timeout':1,'url':bad_url}
    from kei_exp.workflows.coordination import CoordinationPool
    pool = CoordinationPool(coordination_database)
    try:
        with Lease(pool,ids['extraction'],ids['attempt']) as lease:
            lease.call('resolve_selection',{'models':{'fields':provider,'reasoning':provider},'planner':1,
                'options':{'strategy':'article'},'protocols':{'calls':1,'source':'document'}})
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                prepare_turn(lease,0,{'model':model,'messages':[{'role':'user','content':'test'}],'max_tokens':32})
    finally:
        pool.close()


@pytest.mark.parametrize('observed', [10, 50])
def test_vllm_tool_schema_count_is_exact_and_replay_is_offline(database, coordination_database, monkeypatch, observed):
    import json
    from types import SimpleNamespace
    from kei_exp.kie.extract import pi_capture
    model = 'nvidia/Qwen3.8-27B-NVFP4'
    pin = {'version': 1, 'sdk': '1.7.0', 'tokenizer': pi_capture.VLLM_POLICY, 'contextTokens': 32768,
           'maxTokens': 66, 'maxAttempts': 4, 'resources': {**RESOURCES, 'modelRevision': 'b'*40,
            'serverImage': 'sha256:' + 'c'*64, 'templateDigest':'d'*64}}
    ids = seed(database, 'fixture', strategy='ARTICLE', method={'pi': pin}, options={'strategy': 'article'})
    extraction, attempt = ids['extraction'], ids['attempt']
    provider = {'key':'instruct','adapter':'instruct','adapterVersion':1,'model':model,'maxTokens':16,
                'timeout':1,'url':'http://127.0.0.1:1/v1/chat/completions'}
    request = {'model':model,'messages':[{'role':'user','content':'読んで' }], 'max_tokens':16, 'temperature':0,
               'tools':[{'type':'function','function':{'name':'read','parameters':{'type':'object'}}}], 'tool_choice':'required'}
    requests = []
    def post(session, url, *, data, headers, allow_redirects, timeout):
        assert not session.trust_env and not allow_redirects
        body = json.loads(data)
        requests.append((url, body))
        if url.endswith('/tokenize'):
            assert body == {key:request[key] for key in ('model','messages','tools')} | {'add_generation_prompt':True}
            answer = {'count':11, 'tokens':[1]*11, 'max_model_len':32768}
        else:
            assert url == provider['url'] and body == request
            prompt_tokens = 11 if len(requests) == 2 else observed  # wrong prefill on second generation
            answer = {'model':model,'created':1,'choices':[{'message':{'role':'assistant','content':'reply'},'finish_reason':'stop'}],
                      'usage':{'prompt_tokens':prompt_tokens,'completion_tokens':1,'total_tokens':prompt_tokens+1}}
        return SimpleNamespace(status_code=200,json=lambda:answer)
    monkeypatch.setattr('requests.Session.post',post)
    worker.configure(coordination_database)
    pool = worker.coordinator()
    invoke = inspect.unwrap(worker.invoke_capture)
    try:
        with Lease(pool,extraction,attempt) as lease:
            lease.call('resolve_selection',{'models':{'fields':provider,'reasoning':provider},'planner':1,
                'options':{'strategy':'article'},'protocols':{'calls':1,'source':'document'}})
            first = prepare_turn(lease,0,request)['capture']
            assert lease.call('read_call',first)['input']['request']['budget']['counted'] == 11
        assert invoke(extraction,attempt,first)['ok']
        with Lease(pool,extraction,attempt) as lease:
            assert prepare_turn(lease,0,request)['response']['usage']['prompt_tokens'] == 11
            assert len(requests)==2
            second = prepare_turn(lease,1,request)['capture']
        assert not invoke(extraction,attempt,second)['ok']
        assert [url.rsplit('/',1)[1] for url,_ in requests] == ['tokenize','completions','tokenize','completions']
        # First use 12 tokens, second reservation 27. Below the reservation, unknown cost
        # retains all 27. Above it, the larger reported spend must also count on Retry.
        from uuid import uuid4
        retry = str(uuid4())
        with psycopg.connect(database, autocommit=True) as db:
            db.execute('INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId") VALUES (%s,%s,%s,2,%s)',
                       (retry,extraction,ids['selection'],'kei-extract:'+retry))
            db.execute("""UPDATE extraction_runtime.head SET intent='RUN',"attemptId"=%s,fence=2,"leaseUntil"=NULL WHERE id=%s""", (retry,extraction))
        with Lease(pool,extraction,retry) as lease:
            assert prepare_turn(lease,1,request)['capture'] == second
            if observed > 27:
                with pytest.raises(psycopg.errors.ProgramLimitExceeded):
                    lease.call('begin_call',second)
            else:
                assert lease.call('begin_call',second)  # 12 + full 27 retained + next 27 == 66
    finally:
        worker.close_coordination()
