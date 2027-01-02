#!/usr/bin/env -S node
import { readFileSync } from 'node:fs';
import type { Contract as End } from '../20261231T1605_admission_order/end-contract';
import endContract from '../20261231T1605_admission_order/end-contract.json' with { type: 'json' };
import type { Contract as Start } from '../20261231T1605_admission_order/end-contract';
import startContract from '../20261231T1605_admission_order/end-contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma-next/postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [{
      id: 'extraction-runtime.vision-line-limits',
      invariantId: 'extraction-runtime.vision-line-limits',
      label: 'Require offered line counts for PDF continuations and their independent checks',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'finalize_input' } },
      precheck: [{
        description: 'The vision capture migration is present',
        sql: `SELECT to_regprocedure('extraction_runtime.read_vision_windows(uuid,uuid,integer)') IS NOT NULL AS ok`,
      }],
      execute: [{
        description: 'Reject omitted continuation line limits before saving immutable input',
        sql: readFileSync(new URL('./line-limits.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
      }],
      postcheck: [{
        description: 'The restricted runtime validates required line limits',
        sql: `SELECT p.prosecdef AND r.rolname='free_extraction_runtime'
          AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
          AND strpos(pg_get_functiondef(p.oid), 'jsonb_typeof(limits) IS DISTINCT FROM')>0 AS ok
          FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
          WHERE p.oid='extraction_runtime.finalize_input(uuid,uuid,integer,uuid,jsonb)'::regprocedure`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
