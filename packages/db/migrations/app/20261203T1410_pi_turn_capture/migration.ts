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
      id: 'extraction-runtime.pi-turn-capture',
      invariantId: 'extraction-runtime.pi-turn-capture',
      label: 'Capture Pi Article turns and reserve each provider attempt',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'finalize_input' } },
      precheck: [],
      execute: [{ description: 'Validate and charge versioned Pi turns in the FREE registry', sql: readFileSync(new URL('./capture.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n') }],
      postcheck: [{
        description: 'Pi admission uses the fenced call reservation',
        sql: "SELECT strpos(pg_get_functiondef('extraction_runtime.begin_call(uuid,uuid,integer,uuid)'::regprocedure),'reserve_pi_turn')>0 AS ok",
      }],
    }, {
      id: 'extraction-runtime.pi-session',
      invariantId: 'extraction-runtime.pi-session',
      label: 'Save Pi transcript deltas and tool receipts under the active Extraction lease',
      operationClass: 'data' as const,
      target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'function' as const, name: 'pi_session' } },
      precheck: [],
      execute: [{ description: 'Install the fenced Pi session journal', sql: readFileSync(new URL('./session.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n') }],
      postcheck: [{
        description: 'The current worker can address a Pi session through its restricted routine',
        sql: "SELECT to_regprocedure('extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb)') IS NOT NULL AS ok",
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
