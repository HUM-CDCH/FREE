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
      id: 'extraction-runtime.review-support-check',
      invariantId: 'extraction-runtime.review-support-check',
      label: 'Publish optional Support Checks alongside Review Assessments',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'finish_review_assessment' } },
      precheck: [],
      execute: [{ description: 'Expose the pinned source and accept support judgments under the assessment lease', sql: readFileSync(new URL('./support.sql', import.meta.url), 'utf8') }],
      postcheck: [{ description: 'Review assessment accepts support judgments', sql: "SELECT strpos(pg_get_functiondef('extraction_runtime.finish_review_assessment(uuid,integer,uuid,jsonb)'::regprocedure),'support_eligible')>0 AS ok" }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
