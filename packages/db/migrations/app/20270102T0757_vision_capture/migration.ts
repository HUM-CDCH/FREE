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
      id: 'extraction-runtime.vision-capture',
      invariantId: 'extraction-runtime.vision-capture',
      label: 'Admit lightweight vision composer=2 captures with imageRefs only (zero base64)',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'finalize_input' } },
      precheck: [],
      execute: [{ description: 'Validate composer=2 vision imageRefs and forbid data:image/ blobs while preserving composer=1', sql: readFileSync(new URL('./vision.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n') }],
      postcheck: [{
        description: 'Vision composer=2 restricts valid_image_ref ownership/PUBLIC EXECUTE and validates captures',
        sql: `SELECT EXISTS (
          SELECT 1 FROM pg_proc p
          JOIN pg_namespace n ON n.oid=p.pronamespace
          JOIN pg_roles r ON r.oid=p.proowner
          WHERE n.nspname='extraction_runtime' AND p.proname='finalize_input'
            AND p.prosecdef AND r.rolname='free_extraction_runtime'
            AND strpos(pg_get_functiondef(p.oid), 'invalid vision composer=2 capture request')>0
        ) AND EXISTS (
          SELECT 1 FROM pg_proc v
          JOIN pg_namespace vn ON vn.oid=v.pronamespace
          JOIN pg_roles vr ON vr.oid=v.proowner
          WHERE vn.nspname='extraction_runtime' AND v.proname='valid_image_ref'
            AND vr.rolname='free_extraction_runtime'
            AND NOT has_function_privilege('public', v.oid, 'EXECUTE')
        ) AND EXISTS (
          SELECT 1 FROM pg_proc w JOIN pg_roles wr ON wr.oid=w.proowner
          WHERE w.oid=to_regprocedure('extraction_runtime.read_vision_windows(uuid,uuid,integer)')
            AND w.prosecdef AND wr.rolname='free_extraction_runtime'
            AND NOT has_function_privilege('public', w.oid, 'EXECUTE')
        ) AS ok`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
