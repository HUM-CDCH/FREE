"""A killed DBOS capture may repeat inference, but both admissions are charged and only one answer commits."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import signal
import subprocess
import sys
import threading

from dbos import DBOSClient, WorkflowSerializationFormat
import psycopg
import pytest

from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.pi_capture import POLICY, prepare_turn
from kei_exp.kie.extract.pi_resources import resource_pins
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, until

pytestmark = pytest.mark.postgres


def test_killed_provider_recovers_with_two_charged_attempts_and_one_checkpoint(database, coordination_database, tmp_path):
    model, model_digest = 'qwen2.5:test', 'a' * 64
    received, release = threading.Event(), threading.Event()
    bodies = []
    response = {'model':model, 'created':1, 'choices':[{'finish_reason':'stop','message':{'role':'assistant','content':'done'}}],
                'usage':{'prompt_tokens':14,'completion_tokens':1,'total_tokens':15}}

    class Backend(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, body):
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            deployment = {'name':model,'digest':model_digest,'context_length':8192}
            if self.path in ('/api/tags','/api/ps'):
                self.reply({'models':[deployment]})
            elif self.path == '/api/version':
                self.reply({'version':'0.1.0'})
            else:
                self.send_error(404)

        def do_POST(self):
            assert self.path == '/v1/chat/completions'
            bodies.append(self.rfile.read(int(self.headers['Content-Length'])))
            if len(bodies) == 1:
                received.set()
                release.wait(90)  # The worker is killed after sending, before any response.
                return
            self.reply(response)

    server = ThreadingHTTPServer(('127.0.0.1',0),Backend)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    workers = []
    client = None
    pool = CoordinationPool(coordination_database)
    try:
        url = f'http://127.0.0.1:{server.server_port}/v1/chat/completions'
        provider = {'key':'instruct','adapter':'instruct','adapterVersion':1,'model':model,'maxTokens':32,'timeout':60,'url':url}
        pin = {'version':1,'sdk':'1.7.0','resources':resource_pins(url,model),'tokenizer':POLICY,
               'contextTokens':8192,'maxAttempts':2,'maxTokens':4096}
        ids = seed(database,'fixture',strategy='ARTICLE',method={'pi':pin},options={'strategy':'article'})
        extraction, attempt = ids['extraction'], ids['attempt']
        wire = {'model':model,'messages':[{'role':'user','content':'Read the sample.'}],'max_tokens':32}
        with Lease(pool, extraction, attempt) as lease:
            lease.call('resolve_selection',{'models':{'fields':provider,'reasoning':provider},'planner':1,
                'options':{'strategy':'article'},'protocols':{'calls':1,'source':'document'}})
            capture = prepare_turn(lease,0,wire)['capture']
        # The planner was the test process. Release only this initial lease so the real worker can start immediately.
        with psycopg.connect(database, autocommit=True) as db:
            db.execute('UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp() WHERE id=%s',(extraction,))

        def start():
            env = {**os.environ,'KEI_SYSTEM_DATABASE_URL':coordination_database,'KEI_RUNS':str(tmp_path),'PYTHONUNBUFFERED':'1'}
            proc = subprocess.Popen([sys.executable,'-m','kei_exp.workflows.cli','worker','--slot','pi-transport-test'],
                                    env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
            worker = WorkerProcess(proc)
            workers.append(worker)
            worker.wait_serving()
            return worker

        first = start()
        client = DBOSClient(system_database_url=coordination_database,dbos_system_schema='kei_dbos',application_name='kei')
        workflow = f'kei-call:{attempt}:{capture}'
        handle = client.enqueue({'workflow_name':'extractionCallV1','workflow_id':workflow,'queue_name':'kei-extract',
                                 'application_name':'kei','serialization_type':WorkflowSerializationFormat.PORTABLE},
                                extraction,attempt,capture,0)
        assert received.wait(60), 'provider did not receive the frozen request'
        first.kill()
        assert first.process.returncode == -signal.SIGKILL
        release.set()
        with psycopg.connect(database) as db:
            assert db.execute('SELECT "inFlight" FROM extraction_runtime.capture WHERE id=%s',(capture,)).fetchone() == (True,)
            assert db.execute('SELECT count(*) FROM extraction_runtime.checkpoint WHERE id=%s',(capture,)).fetchone() == (0,)
        start()  # Fresh DBOS process; recovers the pending step after the dead process lease expires naturally.
        until(lambda: handle.get_status().status in ('SUCCESS','ERROR'), timeout=100)
        assert handle.get_status().status == 'SUCCESS' and handle.get_result() == {'ok':True,'capture':capture}
        assert bodies == [canonical(wire).encode()] * 2
        with psycopg.connect(database) as db:
            assert db.execute('SELECT output FROM extraction_runtime.checkpoint WHERE id=%s',(capture,)).fetchone()[0]['response'] == response
            assert db.execute('SELECT count(*) FROM extraction_runtime.plan WHERE "extractionId"=%s AND stage LIKE \'pi-admission:%%\'',
                              (extraction,)).fetchone() == (2,)
    finally:
        release.set()
        for worker in workers:
            worker.shutdown()
        if client:
            client.destroy()
        pool.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
