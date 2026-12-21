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
      id: 'extraction-runtime.compatible-extraction',
      invariantId: 'extraction-runtime.compatible-extraction',
      label: 'Pin the conservative budget of a compatible HTTP extraction endpoint',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'finalize_input' } },
      precheck: [],
      execute: [{ description: 'Validate compatible HTTP captures and preserve exact vLLM counting', sql: readFileSync(new URL('./compatible.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n') }],
      postcheck: [{
        description: 'Compatible HTTP has its own budget policy at the restricted capture boundary',
        sql: `SELECT p.prosecdef AND r.rolname='free_extraction_runtime'
          AND strpos(pg_get_functiondef(p.oid), 'openai-compatible:utf8-budget-v1')>0 AS ok
          FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
          WHERE p.oid='extraction_runtime.finalize_input(uuid,uuid,integer,uuid,jsonb)'::regprocedure`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
