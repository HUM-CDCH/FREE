# 0047: Saved JSON has one contract

Date: 2026-11-29. Status: accepted, not yet implemented ([#428](https://github.com/HUM-CDCH/FREE/issues/428), M2).

## Context

TypeScript, Python and SQL read and write the same JSON columns, and each describes them on its own. Every saved
value is validated three times: in PL/pgSQL
([`protocol.sql`](../../packages/db/migrations/app/20261005T0832_durable_after_pilot/protocol.sql)), by
`schemaNodesToZod` in [`schema.ts`](../../packages/extraction/src/schema.ts) and in
[`schema.py`](../../apps/parsing_service/src/kei_exp/kie/extract/schema.py), and the three disagree on a missing child
key and on empty `allowedValues`. Studio reads several columns with casts or as raw rows. Prisma Next types every
`Json` column as any JSON, in 0.16 and in the Prisma 8 release candidate checked (rc.25) alike, and it is
TypeScript only: the
Parsing Service writes through SQL routines Prisma never sees.

## Decision

- **One neutral specification.** The shared shapes (executable schema, Extraction Method, result, display package,
  workflow inputs, Evidence, Span, Issue) are written once as JSON Schema; pydantic models and zod schemas are
  generated from it.
- **One canonical encoding.** It is the current bytes of `canonical_json`, specified and implemented again in
  TypeScript. Not JCS: other bytes would change the identities already saved.
- **SQL keeps validating writes, by hand.** The PL/pgSQL validators at the trust boundary stay hand-written and run
  against the same fixtures as the generated validators, so a drift fails a test. No `pg_jsonschema`, no generated
  PL/pgSQL.
- **Studio reads JSON through the contract.** A Prisma Next codec decodes each contracted column with its generated
  zod schema, so reads are typed and checked in one place.

## Consequences

- One more build step and a code generator dependency.
- A shape change touches the specification, the SQL validator and the fixtures; a test shows where they part.
- Rejected: `pg_jsonschema` (a custom Postgres image in compose, CI, end-to-end tests and production), PL/pgSQL
  generated from the specification (a generator to maintain and a generated migration for every change), checking
  only integrity in SQL (a malformed write from the worker found only when read), and upgrading Prisma for it (no
  typed `jsonb` and not on the Python write path).
