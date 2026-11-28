#!/usr/bin/env -S node
import { readFileSync } from 'node:fs';
import type { Contract as End } from './end-contract';
import endContract from './end-contract.json' with { type: 'json' };
import type { Contract as Start } from '../20261116T0847_unified_catalog/end-contract';
import startContract from '../20261116T0847_unified_catalog/end-contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, fn, lit, primaryKey } from '@prisma-next/postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'extraction_runtime',
        table: 'reviewAssessment',
        columns: [
          col('createdAt', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz@1', typeParams: { precision: 6 } },
          }),
          col('digest', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('id', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('snapshotId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('version', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'extraction_runtime',
        table: 'reviewJob',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('available', 'timestamptz(6)', {
            notNull: true,
            default: fn('now()'),
            codecRef: { codecId: 'pg/timestamptz@1', typeParams: { precision: 6 } },
          }),
          col('leaseId', '"uuid"', { codecRef: { codecId: 'pg/uuid@1', typeParams: {} } }),
          col('snapshotId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('state', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['snapshotId'])],
      }),
      this.createTable({
        schema: 'extraction_runtime',
        table: 'reviewJudgment',
        columns: [
          col('assessmentId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('judgment', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('ordinal', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('valueId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
        ],
        constraints: [primaryKey(['assessmentId', 'valueId', 'ordinal'])],
      }),
      this.createTable({
        schema: 'extraction_runtime',
        table: 'reviewLease',
        columns: [
          col('id', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('snapshotId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'extraction_runtime',
        table: 'reviewTokenStage',
        columns: [
          col('attemptId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
          col('signals', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('snapshotId', '"uuid"', {
            notNull: true,
            codecRef: { codecId: 'pg/uuid@1', typeParams: {} },
          }),
        ],
        constraints: [primaryKey(['attemptId', 'snapshotId'])],
      }),
      this.addUnique({
        schema: 'extraction_runtime',
        table: 'reviewAssessment',
        constraint: 'reviewAssessment_snapshotId_version_key',
        columns: ['snapshotId', 'version'],
      }),
      this.createIndex({
        schema: 'extraction_runtime',
        table: 'reviewAssessment',
        index: 'reviewAssessment_snapshotId_idx',
        columns: ['snapshotId'],
      }),
      this.createIndex({
        schema: 'extraction_runtime',
        table: 'reviewJob',
        index: 'reviewJob_state_available_idx',
        columns: ['state', 'available'],
      }),
      this.createIndex({
        schema: 'extraction_runtime',
        table: 'reviewJudgment',
        index: 'reviewJudgment_assessmentId_idx',
        columns: ['assessmentId'],
      }),
      this.createIndex({
        schema: 'extraction_runtime',
        table: 'reviewLease',
        index: 'reviewLease_snapshotId_idx',
        columns: ['snapshotId'],
      }),
      this.createIndex({
        schema: 'extraction_runtime',
        table: 'reviewTokenStage',
        index: 'reviewTokenStage_attemptId_idx',
        columns: ['attemptId'],
      }),
      this.addForeignKey({
        schema: 'extraction_runtime',
        table: 'reviewAssessment',
        foreignKey: {
          name: 'reviewAssessment_snapshotId_fkey',
          columns: ['snapshotId'],
          references: { schema: 'extraction_runtime', table: 'snapshot', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'extraction_runtime',
        table: 'reviewJob',
        foreignKey: {
          name: 'reviewJob_snapshotId_fkey',
          columns: ['snapshotId'],
          references: { schema: 'extraction_runtime', table: 'snapshot', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'extraction_runtime',
        table: 'reviewJudgment',
        foreignKey: {
          name: 'reviewJudgment_assessmentId_fkey',
          columns: ['assessmentId'],
          references: { schema: 'extraction_runtime', table: 'reviewAssessment', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'extraction_runtime',
        table: 'reviewLease',
        foreignKey: {
          name: 'reviewLease_snapshotId_fkey',
          columns: ['snapshotId'],
          references: { schema: 'extraction_runtime', table: 'reviewJob', columns: ['snapshotId'] },
          onDelete: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'extraction_runtime',
        table: 'reviewTokenStage',
        foreignKey: {
          name: 'reviewTokenStage_attemptId_fkey',
          columns: ['attemptId'],
          references: { schema: 'extraction_runtime', table: 'attempt', columns: ['id'] },
          onDelete: 'cascade',
        },
      }),
      {
        id: 'extraction-runtime.review-assessment',
        label: 'Fence Review assessment leases and enqueue completed Catalog snapshots',
        operationClass: 'data' as const,
        target: { id: 'postgres' as const, details: { schema: 'extraction_runtime', objectType: 'table' as const, name: 'reviewJob' } },
        precheck: [],
        execute: [
          { description: 'install the assessment outbox and leased publication protocol', sql: readFileSync(new URL('./review.sql', import.meta.url), 'utf8') },
          { description: 'admit token probabilities only for a pinned producing request', sql: readFileSync(new URL('./capture.sql', import.meta.url), 'utf8') },
        ],
        postcheck: [{ description: 'the snapshot outbox trigger is enabled', sql: "SELECT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='extraction_runtime.snapshot'::regclass AND tgname='enqueue_review' AND tgenabled='O') AS ok" }],
      },
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
