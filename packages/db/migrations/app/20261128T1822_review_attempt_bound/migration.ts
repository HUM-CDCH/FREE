#!/usr/bin/env -S node
import { readFileSync } from 'node:fs';
import type { Contract as End } from '../20261128T1807_review_assessment/end-contract';
import endContract from '../20261128T1807_review_assessment/end-contract.json' with { type: 'json' };
import type { Contract as Start } from '../20261128T1807_review_assessment/end-contract';
import startContract from '../20261128T1807_review_assessment/end-contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma-next/postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [{
      id: 'extraction-runtime.review-attempt-bound',
      invariantId: 'extraction-runtime.review-attempt-bound',
      label: 'Bound expired Review assessment leases and identify the final attempt',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'claim_review_assessment' } },
      precheck: [],
      execute: [{ description: 'bound dispatch after a worker exits before reporting failure', sql: readFileSync(new URL('./bound.sql', import.meta.url), 'utf8') }],
      postcheck: [{ description: 'claim bounds retries and read identifies the terminal attempt', sql: "SELECT strpos(pg_get_functiondef('extraction_runtime.claim_review_assessment(uuid)'::regprocedure),'EXIT WHEN chosen.attempts<8')>0 AND strpos(pg_get_functiondef('extraction_runtime.read_review_assessment(uuid,integer,uuid)'::regprocedure),'lastAttempt')>0 AS ok" }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
