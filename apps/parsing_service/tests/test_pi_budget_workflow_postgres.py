"""A budget denied by FREE reaches the DBOS root and the same ceiling applies after a researcher Retry."""
import json
import os
import subprocess
import sys

import psycopg
import pytest
from dbos import DBOSClient, WorkflowSerializationFormat

from kei_exp.kie.extract.pi_capture import POLICY
from kei_exp.kie.extract.pi_resources import local_resources
from tests.helpers import postgres
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, until, write_source
from tests.test_pi_process_recovery import MODEL, model_server

pytestmark = pytest.mark.postgres


def test_budget_exhaustion_fails_the_extraction_and_keeps_its_ceiling_on_app_retry(database, coordination_database, tmp_path):
    root, run_id = tmp_path / 'runs', 'budget'
    source = write_source(root, run_id, [['Observed field']])
    tree = {'recordScope':'document', 'recordDescription':'Trial', 'schemaNodes':[{'id':'title','name':'title','type':'string'}]}
    models = {'fields':'instruct','reasoning':'instruct'}
    pin = {'version':1, 'sdk':'1.7.0', 'tokenizer':POLICY, 'contextTokens':32768, 'maxAttempts':1,
           'maxTokens':32768, 'resources':{**local_resources(), 'modelDigest':'a'*64, 'serverVersion':'0.12.0'}}

    def app(action, **args):
        data = {'action':action, 'databaseUrl':postgres.url(database), **args}
        result = subprocess.run(['pnpm','--filter','extraction','exec','tsx','src/pi-process-fixture.ts'],
                                input=json.dumps(data),capture_output=True,check=True,text=True,timeout=30)
        return json.loads(result.stdout)

    app_state = app('prepare',tree=tree,pin=pin,models=models,preprocessId=f'kei-exp:{run_id}:{source.generation}')
    ids = seed(database,run_id,ids=app_state['ids'],schema=tree,content_digest=source.digest,strategy='ARTICLE',
               method={'pi':pin,'models':models},options={'strategy':'article','models':models})
    extraction = ids['extraction']
    with model_server(source.passages[0].id, source.passages[0].id) as (url, calls, _), psycopg.connect(database, autocommit=True) as db:
        env = {**os.environ,'KEI_SYSTEM_DATABASE_URL':coordination_database,'KEI_RUNS':str(root),
               'KEI_EXTRACT_PROVIDER':'vllm','KEI_EXTRACT_URL':url,'KEI_EXTRACT_MODEL':MODEL,'PYTHONUNBUFFERED':'1'}
        proc = subprocess.Popen([sys.executable,'-m','kei_exp.workflows.cli','worker','--slot','pi-budget-test'],
                                env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        worker = WorkerProcess(proc)
        client = None
        try:
            worker.wait_serving()
            client = DBOSClient(system_database_url=coordination_database,dbos_system_schema='kei_dbos',application_name='kei')
            def run(attempt):
                handle = client.enqueue({'workflow_name':'extractDurableV1','workflow_id':'kei-extract:'+attempt,'queue_name':'kei-extract',
                                'application_name':'kei','serialization_type':WorkflowSerializationFormat.PORTABLE},
                                {'protocol':1,'extraction_id':extraction,'attempt_id':attempt})
                until(lambda: handle.get_status().status in ('SUCCESS','ERROR'), timeout=80)
                assert handle.get_status().status == 'SUCCESS' and handle.get_result() == {'status':'FAILED'}
                failure, = db.execute('SELECT failure FROM extraction_runtime.attempt WHERE id=%s',(attempt,)).fetchone()
                assert failure == {'code':'pi_budget_exhausted'}, (
                    failure, 'stable runner digest' if pin['resources']['runnerDigest'] == local_resources()['runnerDigest']
                    else 'runtime sources changed during this test')
            run(ids['attempt'])
            app('retry', extraction=extraction,owner=app_state['owner'])
            retry = str(db.execute('SELECT "attemptId" FROM extraction_runtime.head WHERE id=%s',(extraction,)).fetchone()[0])
            assert retry != ids['attempt']
            run(retry)
            assert len(calls) == 1
            assert db.execute('SELECT count(*) FROM extraction_runtime.plan WHERE "extractionId"=%s AND stage LIKE \'pi-admission:%%\'',
                              (extraction,)).fetchone() == (1,)
        finally:
            worker.shutdown()
            if client:
                client.destroy()
