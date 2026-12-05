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
      id: 'extraction-runtime.pi-article-runtime',
      invariantId: 'extraction-runtime.pi-article-runtime',
      label: 'Validate indexed value disagreements and read authorized project guidance',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'read_guidance' } },
      precheck: [],
      execute: [{
        description: 'Install indexed valid_disagreement and fenced read_guidance',
        sql: readFileSync(new URL('./runtime.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
      }],
      postcheck: [{
        description: 'Accept a dispute at an existing list index only',
        sql: `SELECT extraction_runtime.valid_disagreement('{"type":"array","itemType":"string"}', '[null]',
          '[{"path":["0"],"alternatives":[{"value":"A","segments":["p1_s0"]},{"value":"B","segments":["p1_s1"]}]}]')
          AND NOT extraction_runtime.valid_disagreement('{"type":"array","itemType":"string"}', '[]',
          '[{"path":["0"],"alternatives":[{"value":"A","segments":["p1_s0"]},{"value":"B","segments":["p1_s1"]}]}]') AS ok`,
      }, {
        description: 'read_guidance has the restricted owner, search_path, and no public entry point',
        sql: `SELECT EXISTS (SELECT FROM pg_proc p
          WHERE p.oid = to_regprocedure('extraction_runtime.read_guidance(uuid,uuid,integer)')
            AND p.proowner = 'free_extraction_runtime'::regrole AND p.prosecdef
            AND p.proconfig = ARRAY['search_path=pg_catalog']
            AND NOT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                            WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) AS ok`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
