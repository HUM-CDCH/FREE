import { readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { DBOS } from '@dbos-inc/dbos-sdk'
import { createResearcherProjectStore } from 'db'
import { keiConvertWorkflowId } from 'extraction/kei-handoff'
import { createSourceDocumentIngestion } from '../../../api/source_documents.js'
import type { GarbageSummary } from '../../../api/_garbage_workflow.js'
import { COLLECT_GARBAGE_SCHEDULE, databaseClockMs, launchStudioDbos, shutdownStudioDbos, studioDbos } from '../../../server/dbos.js'
import { awaitWorkflowOutcome } from '../../../server/workflowOutcome.js'
import { applyStudioSchedules, registerStudioWorkflows } from '../../../server/workflows.js'
import { orphanPayloadRows } from '../garbage.js'
import { uploadRequest } from '../ingestion.js'
import { requiredScenarioValue, scenarioDbosOptions } from '../scenarioEnvironment.js'

type Observations={ingestId:string;convertId:string;repaired?:GarbageSummary;currentIngestStatus?:string|null;cancelledAt?:number}

/** Crash after domain deletion, repair the missed cancellations, then prove the next boot can collect history. */
export async function run({firstRun,env}:{firstRun:boolean;env:NodeJS.ProcessEnv}):Promise<void> {
  const required = requiredScenarioValue(env, 'missed-ingestion-cancel')
  const url = required('DATABASE_URL')
  const schema = required('FREE_TEST_DBOS_SCHEMA')
  const project = required('FREE_TEST_PROJECT')
  const observations = required('GC_OBSERVATIONS')
  const before = firstRun ? undefined : JSON.parse(readFileSync(observations, 'utf8')) as Observations
  if (before?.repaired) {
    // Cancelled rows become collectible only after a strictly later database boot timestamp.
    // The test host's wall clock can step back between the two child processes.
    if (before.cancelledAt === undefined) throw new Error('Missing cancellation timestamp.')
    const deadline = performance.now() + 10_000
    while (await databaseClockMs(url) <= before.cancelledAt) {
      if (performance.now() > deadline) throw new Error('Database clock did not advance past the cancellation.')
      await delay(50)
    }
  }
  await launchStudioDbos({
    ...scenarioDbosOptions(required),
    register: registerStudioWorkflows,
    schedule: async () => {
      await applyStudioSchedules()
      // Only the explicit sweeps below should compete for this test's deleted history.
      await DBOS.pauseSchedule(COLLECT_GARBAGE_SCHEDULE)
    },
  })
  if(!before) {
    const store=createResearcherProjectStore(required('FREE_TEST_ACCOUNT'))
    const pdf=new Uint8Array(await readFile(required('FREE_TEST_PDF')))
    const response=await createSourceDocumentIngestion(store)(uploadRequest(project,pdf))
    if(response.status!==202)throw new Error(`Expected an admitted ingestion, got ${response.status}.`)
    const {workflowId:ingestId}=await response.json() as {workflowId:string}
    const convertId=keiConvertWorkflowId(ingestId),deadline=Date.now()+60_000
    for(;;) {
      if((await studioDbos().kei.getWorkflow(convertId))?.status==='PENDING')break
      if(Date.now()>deadline)throw new Error('The held conversion never became pending.')
      await delay(50)
    }
    if(!await store.deleteProjectContext(project))throw new Error('The test Project was not deleted.')
    writeFileSync(observations,JSON.stringify({ingestId,convertId}))
    // Deliberately omit the HTTP handler's following cancelScopeWork call.
    process.kill(process.pid,'SIGKILL')
    return
  }
  if (before.cancelledAt !== undefined && studioDbos().bootTimestampMs <= before.cancelledAt) {
    throw new Error('Database clock stepped back during startup. Cancelled history must be retained for this boot.')
  }
  const summary=await (await DBOS.triggerSchedule(COLLECT_GARBAGE_SCHEDULE)).getResult() as GarbageSummary
  const current=await studioDbos().admission.getWorkflow(before.ingestId)
  const currentIngestStatus=current?.status??null
  if(!before.repaired) {
    writeFileSync(observations,JSON.stringify({...before,repaired:summary,currentIngestStatus,cancelledAt:current?.updatedAt}))
    process.kill(process.pid,'SIGKILL')
    return
  }
  if(summary.keiRequest) {
    const outcome=await awaitWorkflowOutcome(studioDbos().kei,summary.keiRequest.workflowId,{timeoutMs:20_000})
    if(outcome.state!=='finished')throw new Error('The requested kei cleanup did not finish.')
  }
  writeFileSync(observations,JSON.stringify({...before,next:summary,nextIngestStatus:currentIngestStatus,
    orphanPayloads:await orphanPayloadRows(url,schema)}))
  await shutdownStudioDbos()
}
