import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { migrationDirectories } from './migration-snapshots.js'
const root=resolve(import.meta.dirname,'../migrations/app')
const dir=resolve(root,'20261004T1159_durable_extraction')
const read=(file:string)=>JSON.parse(readFileSync(resolve(dir,file),'utf8'))
test('the durable expansion preserves the complete public contract and advances the migration reference',()=> {
  const start=read('start-contract.json'),end=read('end-contract.json')
  assert.deepEqual(end.storage.namespaces.public,start.storage.namespaces.public)
  const migration=read('migration.json'),ref=JSON.parse(readFileSync(resolve(root,'refs/db.json'),'utf8'))
  assert.equal(migration.from,start.storage.storageHash)
  assert.equal(migration.to,end.storage.storageHash)
  const retry=JSON.parse(readFileSync(resolve(root,'20261004T1351_durable_retry_history/migration.json'),'utf8'))
  assert.equal(retry.from,migration.to)
  const pilotBridge=JSON.parse(readFileSync(resolve(root,'20261005T0831_pilot_after_durable/migration.json'),'utf8'))
  const durableBridge=JSON.parse(readFileSync(resolve(root,'20261005T0832_durable_after_pilot/migration.json'),'utf8'))
  const pilot=JSON.parse(readFileSync(resolve(root,'20261004T1635_project_spreadsheet_and_schema_issue_flags/migration.json'),'utf8'))
  assert.equal(pilotBridge.from,retry.to)
  assert.equal(durableBridge.from,pilot.to)
  assert.equal(pilotBridge.to,durableBridge.to)
  const removePurpose=JSON.parse(readFileSync(resolve(root,'20261005T2213_remove_batch_schema_suggestion_purpose/migration.json'),'utf8'))
  assert.equal(removePurpose.from,durableBridge.to)
  const recovery=JSON.parse(readFileSync(resolve(root,'20261006T0813_bounded_discovery_recovery/migration.json'),'utf8'))
  assert.equal(recovery.from,removePurpose.to)
  const goldRows=JSON.parse(readFileSync(resolve(root,'20261006T0829_project_spreadsheet_gold_rows/migration.json'),'utf8'))
  assert.equal(goldRows.from,recovery.to)
  const evaluationRounds=JSON.parse(readFileSync(resolve(root,'20261006T0837_iterative_evaluation_rounds/migration.json'),'utf8'))
  assert.equal(evaluationRounds.from,goldRows.to)
  const whitespaceRecovery=JSON.parse(readFileSync(resolve(root,'20261010T0842_durable_whitespace_recovery/migration.json'),'utf8'))
  assert.equal(whitespaceRecovery.from,evaluationRounds.to)
  const disagreement=JSON.parse(readFileSync(resolve(root,'20261011T1000_value_disagreement/migration.json'),'utf8'))
  assert.equal(disagreement.from,whitespaceRecovery.to)
  assert.equal(disagreement.to,whitespaceRecovery.to)
  const catalogRecovery=JSON.parse(readFileSync(resolve(root,'20261013T0902_catalog_whitespace_recovery/migration.json'),'utf8'))
  assert.equal(catalogRecovery.from,disagreement.to)
  assert.equal(catalogRecovery.to,disagreement.to)
  const articleRecovery=JSON.parse(readFileSync(resolve(root,'20261013T2014_article_resolution_recovery/migration.json'),'utf8'))
  assert.equal(articleRecovery.from,catalogRecovery.to)
  assert.equal(articleRecovery.to,catalogRecovery.to)
  const codex=JSON.parse(readFileSync(resolve(root,'20261020T1712_codex_extraction/migration.json'),'utf8'))
  assert.equal(codex.from,articleRecovery.to)
  assert.equal(codex.to,articleRecovery.to)
  const revokedSessions=JSON.parse(readFileSync(resolve(root,'20261025T2055_revoked_sessions/migration.json'),'utf8'))
  assert.equal(revokedSessions.from,codex.to)
  const claude=JSON.parse(readFileSync(resolve(root,'20261101T1702_claude_code_extraction/migration.json'),'utf8'))
  assert.equal(claude.from,revokedSessions.to)
  assert.equal(claude.to,revokedSessions.to)
  const projectChat=JSON.parse(readFileSync(resolve(root,'20261103T1256_project_chat/migration.json'),'utf8'))
  assert.equal(projectChat.from,claude.to)
  const retirement=JSON.parse(readFileSync(resolve(root,'20261116T0040_retire_legacy_contracts/migration.json'),'utf8'))
  assert.equal(retirement.from,projectChat.to)
  const unified=JSON.parse(readFileSync(resolve(root,'20261116T0847_unified_catalog/migration.json'),'utf8'))
  assert.equal(unified.from,retirement.to)
  const defaults=JSON.parse(readFileSync(resolve(root,'20261121T1855_unified_defaults_12/migration.json'),'utf8'))
  assert.equal(defaults.from,unified.to)
  assert.equal(defaults.to,unified.to)
  const retainedArticle=JSON.parse(readFileSync(resolve(root,'20261123T1500_retained_article_options/migration.json'),'utf8'))
  assert.equal(retainedArticle.from,defaults.to)
  assert.equal(retainedArticle.to,defaults.to)
  const assessment=JSON.parse(readFileSync(resolve(root,'20261128T1807_review_assessment/migration.json'),'utf8'))
  assert.equal(assessment.from,retainedArticle.to)
  const attemptBound=JSON.parse(readFileSync(resolve(root,'20261128T1822_review_attempt_bound/migration.json'),'utf8'))
  assert.equal(attemptBound.from,assessment.to)
  assert.equal(attemptBound.to,assessment.to)
  const articleReview=JSON.parse(readFileSync(resolve(root,'20261128T2041_article_review_signals/migration.json'),'utf8'))
  assert.equal(articleReview.from,attemptBound.to)
  assert.equal(articleReview.to,attemptBound.to)
  // These data migrations share a storage hash. Check their actual order and
  // invariants so a skipped predecessor cannot pass a hash-only comparison.
  const steps = migrationDirectories(root)
  const reviewIndex = steps.indexOf('20261128T2041_article_review_signals')
  const next = (offset: number, name: string, previous: string, invariant?: string) => {
    assert.equal(steps[reviewIndex + offset], name)
    const step = JSON.parse(readFileSync(resolve(root, name, 'migration.json'), 'utf8'))
    assert.equal(step.from, previous)
    if (invariant) {
      assert.equal(step.to, step.from)
      assert.deepEqual(step.providedInvariants, [`extraction-runtime.${invariant}`])
    }
    return step.to as string
  }
  const support = next(1, '20261128T2121_review_support_check', articleReview.to, 'review-support-check')
  const context = next(2, '20261202T0900_article_context_recovery', support, 'article-context-recovery')
  const compatible = next(3, '20261220T1015_compatible_extraction', context, 'compatible-extraction')
  const templateRecovery = next(4, '20261231T1442_template_recovery', compatible)
  const ordering = next(5, '20261231T1605_admission_order', templateRecovery)
  const vision = next(6, '20270102T0757_vision_capture', ordering, 'vision-capture')
  const limits = next(7, '20270102T1454_vision_line_limits', vision, 'vision-line-limits')
  assert.equal(ref.hash, limits)
  const columns=JSON.parse(readFileSync(resolve(root,'20261231T1605_admission_order/ops.json'),'utf8'))
  assert.deepEqual(columns.map(({id}: {id:string})=>id),[
    'column.extraction_runtime.finalization.finalizationOrder',
    'column.public.batchExtraction.admissionOrder',
    'column.public.batchExtraction.trial',
    'column.public.extraction.admissionOrder',
    'column.public.extractionSchema.creationOrder',
  ])
  for (const {id,execute} of columns) {
    if (id.endsWith('.trial')) continue
    assert.match(execute[0].sql,/BIGINT NOT NULL DEFAULT 0$/)
    assert.match(execute[1].sql,/CREATE SEQUENCE .* OWNED BY /)
    assert.match(execute[2].sql,/SET DEFAULT nextval/)
  }
  const changes=JSON.parse(readFileSync(resolve(root,'20261231T1442_template_recovery/ops.json'),'utf8'))
  assert.deepEqual(changes.map(({id}: {id:string})=>id),['column.public.projectContext.templateRecoveryId'])
  const required=[...new Set(readdirSync(root).filter(dir=>existsSync(resolve(root,dir,'migration.json')))
    .flatMap(dir=>JSON.parse(readFileSync(resolve(root,dir,'migration.json'),'utf8')).providedInvariants??[]))].sort()
  assert.deepEqual(ref.invariants.toSorted(),required,`Preserve required invariants in refs/db.json: ${required.join(', ')}`)
})
