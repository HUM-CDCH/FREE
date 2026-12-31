#!/usr/bin/env -S node
import type { Contract as End } from './end-contract';
import endContract from './end-contract.json' with { type: 'json' };
import type { Contract as Start } from '../20261231T1442_template_recovery/end-contract';
import startContract from '../20261231T1442_template_recovery/end-contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma-next/postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  // A BIGSERIAL added directly would number old rows in physical table order.
  // Leave them at zero for the historical time/ID sort, including immutable cuts.
  // Only new rows draw from the owned sequence, even if the system clock moves back.
  private async orderedColumn(schema: string, table: string, name: string) {
    const operation = await this.addColumn({
      schema,
      table,
      column: col(name, 'BIGSERIAL', { notNull: true, codecRef: { codecId: 'pg/int8@1' } }),
    });
    const relation = `"${schema}"."${table}"`;
    const sequence = `"${schema}"."${table}_${name}_seq"`;
    return {
      ...operation,
      execute: [
        {
          description: `preserve existing order in ${relation}`,
          sql: `ALTER TABLE ${relation} ADD COLUMN "${name}" BIGINT NOT NULL DEFAULT 0`,
        },
        {
          description: `create sequence for ${relation}."${name}"`,
          sql: `CREATE SEQUENCE ${sequence} AS BIGINT OWNED BY ${relation}."${name}"`,
        },
        {
          description: `order new rows in ${relation}`,
          sql: `ALTER TABLE ${relation} ALTER COLUMN "${name}" SET DEFAULT nextval('${sequence}'::regclass)`,
        },
      ],
    };
  }

  private async trialColumn() {
    const operation = await this.addColumn({
      schema: 'public',
      table: 'batchExtraction',
      column: col('trial', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
    });
    // Preserve the classification visible to the old JS reader at migration
    // time. A later approval must never reclassify an existing pilot.
    return {
      ...operation,
      execute: [...operation.execute, {
        description: 'preserve trial status of existing batches',
        sql: `UPDATE public."batchExtraction" b
          SET trial = r."stabilisedAt" IS NULL
            OR date_trunc('milliseconds', b."createdAt") < date_trunc('milliseconds', r."stabilisedAt")
          FROM public."schemaRevision" r WHERE r.id = b."schemaRevisionId" AND b.trial IS NULL`,
      }],
    };
  }

  override get operations() {
    return [
      this.orderedColumn('extraction_runtime', 'finalization', 'finalizationOrder'),
      this.orderedColumn('public', 'batchExtraction', 'admissionOrder'),
      this.trialColumn(),
      this.orderedColumn('public', 'extraction', 'admissionOrder'),
      this.orderedColumn('public', 'extractionSchema', 'creationOrder'),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
