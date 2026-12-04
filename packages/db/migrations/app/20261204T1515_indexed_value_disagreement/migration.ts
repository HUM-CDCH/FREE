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
      id: 'extraction-runtime.indexed-value-disagreement',
      invariantId: 'extraction-runtime.indexed-value-disagreement',
      label: 'Validate alternative readings inside a list occurrence',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'valid_disagreement' } },
      precheck: [],
      execute: [{ description: 'Resolve child IDs and list indices in the retained value',
        sql: readFileSync(new URL('./disagreement.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n') }],
      postcheck: [{ description: 'Accept a dispute at an existing list index only',
        sql: `SELECT extraction_runtime.valid_disagreement('{"type":"array","itemType":"string"}', '[null]',
          '[{"path":["0"],"alternatives":[{"value":"A","segments":["s"]},{"value":"B","segments":["t"]}]}]')
          AND NOT extraction_runtime.valid_disagreement('{"type":"array","itemType":"string"}', '[]',
          '[{"path":["0"],"alternatives":[{"value":"A","segments":["s"]},{"value":"B","segments":["t"]}]}]') AS ok` }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
