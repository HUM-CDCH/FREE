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
      id: 'extraction-runtime.article-length-recovery',
      invariantId: 'extraction-runtime.article-length-recovery',
      label: 'Recover truncated Article value contexts',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'commit_output' } },
      precheck: [],
      execute: [{ description: 'Keep recoverable Article prefixes for deterministic subdivision', sql: readFileSync(new URL('./recovery.sql', import.meta.url), 'utf8') }],
      postcheck: [{
        description: 'Article length recovery is recognized on commit and replay',
        sql: `SELECT strpos(pg_get_functiondef('extraction_runtime.commit_output(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure),'article-length')>0
          AND strpos(pg_get_functiondef('extraction_runtime.capture_unit(uuid,uuid,integer,uuid,text,jsonb)'::regprocedure),'article-length')>0 AS ok`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
