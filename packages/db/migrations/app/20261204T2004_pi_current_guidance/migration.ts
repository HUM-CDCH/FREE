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
      id: 'extraction-runtime.pi-current-guidance',
      invariantId: 'extraction-runtime.pi-current-guidance',
      label: 'Read active researcher examples without capturing a model request',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'read_guidance' } },
      precheck: [],
      execute: [{ description: 'Read corrections through the current Extraction authorization',
        sql: readFileSync(new URL('./guidance.sql', import.meta.url), 'utf8') }],
      postcheck: [{ description: 'The reader has the restricted owner and no public entry point',
        sql: `SELECT EXISTS (SELECT FROM pg_proc p
          WHERE p.oid = to_regprocedure('extraction_runtime.read_guidance(uuid,uuid,integer)')
            AND p.proowner = 'free_extraction_runtime'::regrole AND p.prosecdef
            AND p.proconfig = ARRAY['search_path=pg_catalog']
            AND NOT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                            WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) AS ok` }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
