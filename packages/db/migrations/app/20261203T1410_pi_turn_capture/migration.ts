#!/usr/bin/env -S node
import { readFileSync } from 'node:fs';
import type { Contract as End } from '../20261128T1807_review_assessment/end-contract';
import endContract from '../20261128T1807_review_assessment/end-contract.json' with { type: 'json' };
import type { Contract as Start } from '../20261128T1807_review_assessment/end-contract';
import startContract from '../20261128T1807_review_assessment/end-contract.json' with { type: 'json' };
import { Migration, MigrationCLI } from '@prisma-next/postgres/migration';

// All fragments below are static SQL from this migration. Each failed postcheck
// identifies the specific legacy routine whose expected body changed.
function hasHook(signature: string, fragment: string) {
  return `SELECT cardinality(string_to_array(pg_get_functiondef('extraction_runtime.${signature}'::regprocedure), $hook$${fragment}$hook$)) = 2 AS ok`;
}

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
        description: 'Finalizing a composer-2 input checks the selected Pi provider and wire',
        sql: hasHook('finalize_input(uuid,uuid,integer,uuid,jsonb)', 'PERFORM extraction_runtime.validate_pi_turn(h,c,request);'),
      }, {
        description: 'A Pi selection cannot finalize an earlier composer',
        sql: hasHook('finalize_input(uuid,uuid,integer,uuid,jsonb)', "RAISE EXCEPTION 'Pi uses only composer 2'"),
      }, {
        description: 'Starting a Pi provider attempt reserves its global budget',
        sql: hasHook('begin_call(uuid,uuid,integer,uuid)', 'PERFORM extraction_runtime.reserve_pi_turn(h,c,i.request,p_attempt,epoch)'),
      }, {
        description: 'Committing a Pi output validates its attempt, usage and terminal state',
        sql: hasHook('commit_output(uuid,uuid,integer,uuid,text,jsonb)', "RAISE EXCEPTION 'invalid Pi checkpoint'"),
      }, {
        description: 'Ordinary planner publications cannot forge a budget reservation',
        sql: hasHook('publish_plan(uuid,uuid,integer,uuid,text,jsonb)', "IF starts_with(stage,'pi-admission:') THEN"),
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
        description: 'Ordinary planner publications cannot forge session entries or tool receipts',
        sql: hasHook('publish_plan(uuid,uuid,integer,uuid,text,jsonb)', "IF starts_with(stage, 'pi-session:') OR"),
      }, {
        description: 'Session writes run as the restricted Extraction role with no public entry point',
        sql: `SELECT EXISTS (SELECT FROM pg_proc p
          WHERE p.oid = to_regprocedure('extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb)')
            AND p.proowner = 'free_extraction_runtime'::regrole AND p.prosecdef
            AND p.proconfig = ARRAY['search_path=pg_catalog']
            AND NOT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                            WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) AS ok`,
      }],
    }];
  }
}

MigrationCLI.run(import.meta.url, M);
