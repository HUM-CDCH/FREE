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
      id: 'extraction-runtime.article-review-signals',
      invariantId: 'extraction-runtime.article-review-signals',
      label: 'Admit completed Article publications to the Review assessment alongside Catalog',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'enqueue_review_assessment' } },
      precheck: [],
      execute: [{ description: 'admit both extraction strategies to staging and final publication', sql: readFileSync(new URL('./publish.sql', import.meta.url), 'utf8') }],
      postcheck: [{ description: 'both assessment routines support Article and the snapshot trigger remains enabled', sql: `SELECT
        strpos(pg_get_functiondef('extraction_runtime.stage_review_tokens(uuid,uuid,integer,uuid,jsonb)'::regprocedure),'ARTICLE')>0
        AND strpos(pg_get_functiondef('extraction_runtime.enqueue_review_assessment()'::regprocedure),'ARTICLE')>0
        AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='extraction_runtime.snapshot'::regclass AND tgname='enqueue_review' AND tgenabled='O') AS ok` }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
