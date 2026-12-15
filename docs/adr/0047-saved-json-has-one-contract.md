# 0047: Saved JSON has one contract

Date: 2026-11-29. Status: accepted, not yet implemented ([#428](https://github.com/HUM-CDCH/FREE/issues/428), M2).

## Context

TypeScript, Python and SQL describe shared JSON independently. Their validation boundaries serve different
purposes. An editable Schema Revision can have zero fields. Execution requires at least one field and unique
sibling names. In Studio, `durableValueSchema` checks saved values and their producer Evidence, while
`schemaNodesToZod` checks whether a correction fits its Field. The Parsing Service writes through SQL routines.
Studio also reads raw SQL rows: Change inputs uses a prior selection's `resolved` to construct the next selection.
See the [validation boundaries in the product contract](../product-contract.md#pipeline-reference).

Equal JSON can already have different digests. Studio's `stableJson` sorts keys by locale, so an object with
keys `a` and `Z` can hash differently from Python's `canonical_json`. PostgreSQL's `content_hash` hashes the
UTF-8 bytes of `jsonb::text`, spaces included. Re-encoding can detach a saved approval or make an unchanged
captured request fail its retry with `immutable input conflict`.

## Decision

- **One specification, with a contract for each use.** Describe shared shapes in JSON Schema and generate
  Pydantic and Zod schemas. Distinguish editable Schema Revisions, batch suggestions (unique sibling names),
  executable inputs, saved results with Evidence, and correction compatibility. A historical revision reopens
  under its saved contract even when it cannot run. Other shared shapes include the Extraction Method,
  display package, workflow inputs, Span and Issue. The generated saved-value decoder must also check that
  each Evidence producer path starts with the enclosing value's path, including its record index, and that
  the anchor ID matches the producer. Evidence from a different record fails even when its shape is valid.
- **A digest keeps its encoding.** Python identities keep the bytes they hash today. Studio keeps `stableJson`
  for review bindings, finalization, schemas and the Producing Input Selection digest. The equal-selection
  batch UUID keeps `JSON.stringify` over its identity inputs with the options in method order. SQL plans,
  checkpoints, snapshots, resolved configurations and captured requests keep `content_hash` wherever it
  produced their digest. Reads, comparisons and retries use the original encoding.
  For new shared identities, use Python's `canonical_json` bytes and
  require both languages to reproduce them from lossless inputs. Today's encoder writes floats and rejects
  `Decimal`, so it cannot hash a preserved numeric token. The new identity version first hashes each number as
  its normalized exact decimal string, matching `jsonb` equality: `1` and `1.0` hash alike, while
  `0.1000000000000000001` and `0.1000000000000000002` differ. Fixtures in both languages prove both cases. Changing an existing identity requires a
  versioned migration of its writers, readers and references, including replay of captures made under the old version.
- **SQL keeps validating writes.** Keep the PL/pgSQL validators hand-written. Run them and the generated
  validators against the fixtures for the boundary each enforces.
- **Decode on every Studio read.** Use the same contract decoder for a column and its stored version in a
  Prisma Next codec and where a repository reads it through a direct SQL client. Decode before using any
  member to construct a new selection. Where exact numbers matter, the decoder needs access to the stored
  digits before a driver or JavaScript JSON parser can round them.

## Consequences

- One more build step and a code generator dependency. A shape change updates the specification, the
  affected SQL validators and their fixtures. Compatibility fixtures must cover saved rows and digest bytes.
- Rejected: `pg_jsonschema` (a custom Postgres image throughout deployment and testing), generated PL/pgSQL
  (a generator and migration for every change), and relying on Prisma alone (it sees neither the Python write
  path nor Studio's direct SQL reads).
