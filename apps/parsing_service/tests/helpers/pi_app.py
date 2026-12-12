"""Application-side PostgreSQL/Studio fixture helpers for Pi Article integration tests."""
from __future__ import annotations

from decimal import Decimal
import hashlib
import json
from pathlib import Path
import subprocess
from uuid import NAMESPACE_URL, uuid5

from psycopg.types.json import Jsonb

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import digest
from kei_exp.kie.extract.grounding import parse_number_readings, parse_supported_date
from kei_exp.kie.extract.locate import forms
from kei_exp.pagefile import read_manifest
from tests.helpers import postgres

_TS_FIXTURE = r"""
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client, Pool } from 'pg'

const repo = (p) => pathToFileURL(resolve(process.argv[1], p)).href
const { createDisposableRuntime } = await import(repo('packages/db/src/postgres-test-helpers.ts'))
const { validateDisposableTestDatabaseTarget } = await import(repo('packages/db/src/database-url.ts'))
const { seedResearchPins } = await import(repo('packages/db/src/postgres-fixture.ts'))
const { durableJsonResults } = await import(repo('packages/extraction-result-export/src/json.ts'))
const { createDurableRepository } = await import(repo('packages/extraction/src/durable-repository.ts'))
const { historicalSettings } = await import(repo('packages/extraction/src/extraction-method.ts'))
const { attemptSnapshot, deriveAttempts, readAttemptRows } = await import(repo('packages/extraction/src/postgres-attempts.ts'))

let body = ''
for await (const chunk of process.stdin) body += chunk
if (!body.trim()) process.exit(0)
const input = JSON.parse(body)
validateDisposableTestDatabaseTarget(input.databaseUrl)

async function exerciseApp() {
  if (input.action === 'package') {
    const { readFile } = await import('node:fs/promises')
    const { basename, join } = await import('node:path')
    const { createCanonicalPackageStore } = await import(repo('packages/db/src/artifact-store.ts'))
    const { packageConversion } = await import(repo('apps/studio/api/_kei_conversion.ts'))
    const runId = basename(input.runDirectory)
    const prefix = `/api/runs/${runId}/`
    const fetcher = async (target) => {
      const path = new URL(String(target)).pathname
      if (!path.startsWith(prefix)) throw new Error('Unexpected pilot conversion request')
      const part = path.slice(prefix.length)
      const match = /^pages\/([1-9]\d*)$/.exec(part)
      const file = part === 'result' ? 'result.json' : match ? `pages/${match[1]}.json` : null
      if (!file) throw new Error('Unexpected pilot conversion artifact')
      return new Response(new Uint8Array(await readFile(join(input.runDirectory, 'result', file))))
    }
    return await packageConversion({
      readBase: 'http://localhost', runId, generation: input.generation,
      pdf: await readFile(join(input.runDirectory, 'input.pdf')), originalName: 'input.pdf', fetcher,
      packageStore: createCanonicalPackageStore(input.packageDirectory),
    })
  }
  if (input.action === 'prepare') {
    const client = new Client({ connectionString: input.databaseUrl })
    await client.connect()
    try {
      const fixture = await seedResearchPins(client)
      const document = fixture.documents.d1
      const revision = randomUUID()
      const extraction = randomUUID()
      await client.query(
        `INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
         SELECT $1,"extractionSchemaId",2,'RESEARCHER_EDIT',$2,'document' FROM public."schemaRevision" WHERE id=$3`,
        [revision, input.tree, fixture.revisions.article],
      )
      await client.query(
        `INSERT INTO public.extraction
         (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,"requestedSettings","requestedModels")
         VALUES ($1,$2,$3,$4,'ARTICLE',$5,$6)`,
        [extraction, document.sourceDocumentId, document.sourceRepresentationRevisionId, revision,
         historicalSettings({ pi: input.pin }, 'ARTICLE'), input.models],
      )
      await client.query('UPDATE public."sourceRepresentationRevision" SET "preprocessId"=$1 WHERE id=$2',
        [input.preprocessId, document.sourceRepresentationRevisionId])
      return {
        owner: fixture.accountId,
        ids: {
          extraction, project: fixture.projectContextId, source: document.sourceRepresentationRevisionId,
          revision, attempt: randomUUID(), selection: randomUUID(),
        },
      }
    } finally {
      await client.end()
    }
  }
  const pool = new Pool({ connectionString: input.databaseUrl })
  try {
    const repository = createDurableRepository(input.owner, pool)
    if (input.action === 'edit') {
      return await repository.saveCorrection(input.extraction, input.valueId, input.decision, async () => {})
    }
    if (input.action === 'page') {
      const page = await repository.page(input.extraction)
      const history = await repository.history(input.extraction)
      const { orm } = createDisposableRuntime(pool)
      const rows = await readAttemptRows(orm, [input.extraction])
      const attempt = (await deriveAttempts(orm, rows)).get(input.extraction)
      if (!attempt) throw new Error('Public Extraction history lost the attempt')
      const snapshot = await attemptSnapshot(orm, attempt)
      return {
        ...page, exported: durableJsonResults(page.values), selections: history.selections.map(s => s.method),
        models: snapshot.requestedModels, settings: snapshot.requestedSettings,
      }
    }
    const head = await repository.read(input.extraction)
    await repository.command(input.extraction, { id: randomUUID(), expectedVersion: head.controlVersion, action: input.action })
    const after = await repository.read(input.extraction)
    return { status: after.status, attempt: after.attempt }
  } finally {
    await pool.end()
  }
}
process.stdout.write(JSON.stringify(await exerciseApp()))
"""


def app_fixture(database, action, **data):
    request = {"action": action, "databaseUrl": postgres.url(database), **data}
    root = Path(__file__).resolve().parents[4]
    child = subprocess.run(
        ["pnpm", "--filter", "extraction", "exec", "node", "--import", "tsx", "--input-type=module", "-e", _TS_FIXTURE, str(root)],
        cwd=root, input=json.dumps(request), text=True, capture_output=True, timeout=60,
    )
    if child.returncode:
        from kei_exp.workflows.cli import redacted
        detail = redacted(child.stderr, request["databaseUrl"])
        raise RuntimeError(f"pilot application {action} failed: {detail[-1500:]}")
    return json.loads(child.stdout)


def _register_source(conn, ids, schema, settings, models, source, package):
    provenance = package["provenance"]
    if provenance["preprocessId"] != f"kei-exp:{source['runId']}:{source['generation']}":
        raise ValueError("canonical package belongs to another parse")
    conn.execute('''INSERT INTO public."researcherAccount" (id,"tenantId","objectId","displayName","updatedAt")
        VALUES (%s,gen_random_uuid(),gen_random_uuid(),'Pilot',clock_timestamp())''', (ids["account"],))
    conn.execute('''INSERT INTO public."projectContext" (id,"researcherAccountId",name) VALUES (%s,%s,'Pi Article pilot')''',
                 (ids["project"], ids["account"]))
    conn.execute('''INSERT INTO public."sourceDocument" (id,"projectContextId","contentSha256","mediaType","originalName")
        VALUES (%s,%s,%s,'application/pdf','input.pdf')''', (ids["document"], ids["project"], source["sourceSha256"]))
    conn.execute('''INSERT INTO public."sourceRepresentationRevision" (id,"sourceDocumentId","revisionNumber","artifactReference",
        "artifactSha256","contractVersion","preprocessId","parserName","parserVersion") VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)''',
                 (ids["source"], ids["document"], source["artifactReference"], source["artifactSha256"],
                  provenance["contractVersion"], provenance["preprocessId"], provenance["parserName"], provenance["parserVersion"]))
    conn.execute('''INSERT INTO public."extractionSchema" (id,"projectContextId",name) VALUES (%s,%s,'Pilot Article')''',
                 (ids["schema"], ids["project"]))
    conn.execute('''INSERT INTO public."schemaRevision" (id,"extractionSchemaId","revisionNumber",origin,"schemaTree","recordScope")
        VALUES (%s,%s,1,'RESEARCHER_EDIT',%s,'document')''', (ids["revision"], ids["schema"], Jsonb(schema)))
    conn.execute('''INSERT INTO public.extraction (id,"sourceDocumentId","sourceRepresentationRevisionId","schemaRevisionId",strategy,
        "requestedSettings","requestedModels") VALUES (%s,%s,%s,%s,'ARTICLE',%s,%s)''',
                 (ids["extraction"], ids["document"], ids["source"], ids["revision"], Jsonb(settings), Jsonb(models)))


def admit(conn, run_dir, schema, pin, package=None):
    manifest = read_manifest(run_dir / "result")
    with (run_dir / "input.pdf").open("rb") as pdf:
        pdf_sha = hashlib.file_digest(pdf, "sha256").hexdigest()
    if pdf_sha != manifest.recipe["source_sha256"]:
        raise ValueError("input.pdf differs from the admitted parse recipe")
    admission = digest([manifest.generation, manifest.digest, run_dir.name, schema, pin])
    ids = {key: str(uuid5(NAMESPACE_URL, f"free-pi-pilot/{admission}/{key}"))
           for key in ("extraction", "project", "source", "selection", "attempt", "revision", "account", "document", "schema")}
    source = {"runId": run_dir.name, "generation": manifest.generation, "sourceRevisionId": ids["source"],
              "contentDigest": manifest.digest, "sourceSha256": pdf_sha}
    if package:
        source.update(package["descriptor"])
    models = {"fields": "instruct", "reasoning": "instruct"}
    method = {"models": models, "settings": {}, "pi": pin}
    resolved = {"options": {"strategy": "article", "models": models}}
    settings = {"pi": pin}
    selection_digest = digest([schema, method, resolved, source])
    with conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", (ids["extraction"],))
        previous = conn.execute('''SELECT s.digest FROM extraction_runtime.selection s
            JOIN extraction_runtime.attempt a ON a."selectionId"=s.id WHERE s.id=%s AND a.id=%s''',
                                (ids["selection"], ids["attempt"])).fetchone()
        if previous == (selection_digest,):
            return ids
        if package:
            _register_source(conn, ids, schema, settings, models, source, package)
        conn.execute('''INSERT INTO extraction_runtime.head (id,"projectId","sourceRevisionId","sourcePin",strategy,
            "selectionId",intent,"attemptId",fence,acknowledgement,"controlVersion","pendingResume","leaseEpoch",
            generation,"snapshotVersion",deleted) VALUES (%s,%s,%s,%s,'ARTICLE',%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)''',
                     (ids["extraction"], ids["project"], ids["source"], Jsonb(source), ids["selection"], ids["attempt"]))
        if package:
            conn.execute('''INSERT INTO extraction_runtime."artifactReference" (id,"extractionId",reference,digest,generation,kind)
                VALUES (gen_random_uuid(),%s,%s,%s,%s,'source')''',
                         (ids["extraction"], source["artifactReference"], source["artifactSha256"], source["generation"]))
        conn.execute('''INSERT INTO extraction_runtime.selection (id,"extractionId",ordinal,"schemaRevisionId","schemaHash",
            "schemaTree",method,resolved,digest) VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)''',
                     (ids["selection"], ids["extraction"], ids["revision"], digest(schema), Jsonb(schema), Jsonb(method),
                      Jsonb(resolved), selection_digest))
        conn.execute('''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
            VALUES (%s,%s,%s,1,%s)''', (ids["attempt"], ids["extraction"], ids["selection"], "kei-extract:" + ids["attempt"]))
        conn.execute('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0)', (ids["project"],))
        coverage = {"plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": manifest.generation,
                    "units": [], "coverage": {"snapshotId": None, "reprocessValueIds": []}}
        conn.execute('''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
            VALUES (gen_random_uuid(),%s,1,'historical-coverage',extraction_runtime.content_hash(%s),%s)''',
                     (ids["extraction"], Jsonb(coverage), Jsonb(coverage)))
    return ids


def _canonical_reading(spans, passages):
    if not spans:
        return None
    fragments, previous = [], -1
    for span in spans:
        if span["segment"] not in passages:
            return None
        position, passage = passages[span["segment"]]
        start, end = span["start"], span["end"]
        if position <= previous or type(start) is not int or type(end) is not int or not 0 <= start < end <= len(passage.text):
            return None
        fragments.append(passage.text[start:end])
        previous = position
    return "\n".join(fragments)


def _same_producer_spans(producer, spans, reading):
    if producer.get("precision") == "input":
        return ("location" not in producer and producer.get("context") == spans
                and any(span["segment"] == producer["segment"] for span in spans))
    return producer.get("precision") in ("segment", "cell") and producer.get("location") == {"raw": reading, "spans": spans}


def grounded_readings(run, proposals, retained):
    matches = {}
    passages = {p.id: (position, p) for position, p in enumerate(run.passages)}
    for candidate in proposals:
        ref, evidence = candidate.get("sourceRef"), candidate.get("evidence")
        if (not ref or not evidence or ref["generation"] != run.generation
                or ref["sourceDigest"] != run.digest or ref["offsetUnit"] != "unicode-code-point"):
            continue
        quote = _canonical_reading(ref["spans"], passages)
        if quote is None:
            continue
        value_ok = quote in forms(candidate["value"]) or parse_supported_date(quote) == candidate["value"]
        if not value_ok and not isinstance(candidate["value"], bool) and isinstance(candidate["value"], (int, float)):
            readings, unambiguous = parse_number_readings(quote)
            value_ok = unambiguous and Decimal(repr(candidate["value"])) in readings
        if not value_ok or not _same_producer_spans(evidence, ref["spans"], quote):
            continue
        for value in retained:
            if (value["fieldId"] == candidate.get("path", [candidate.get("fieldId")])[0]
                    and scalar_key(value["modelValue"]) == scalar_key(candidate["value"])
                    and value["processing"] == "saved" and value["grounding"] == "grounded"
                    and any(e["producer"] == evidence for e in value["evidence"])):
                matches.setdefault((value["id"], quote), {
                    "valueId": value["id"], "fieldId": value["fieldId"], "reading": quote, "value": candidate["value"],
                    "spans": ref["spans"], "precision": evidence["precision"], "primarySegment": evidence["segment"]})
    return list(matches.values())


def review_export_counts(database, ids, validated, pin, expected, field_id=None):
    page = app_fixture(database, "page", owner=ids["account"], extraction=ids["extraction"])
    models = {"fields": "instruct", "reasoning": "instruct"}
    if page["settings"] != {"pi": pin} or page["models"] != models or not any(
            selected.get("pi") == pin and selected.get("models") == models for selected in page["selections"]):
        raise ValueError("the application history differs from the producing selection")
    review_count = export_count = 0
    for candidate in validated:
        reading = candidate["reading"]
        if (expected is not None and reading != expected) or (field_id is not None and candidate["fieldId"] != field_id):
            continue
        for value in page["values"]:
            typed_value = scalar_key(candidate["value"])
            if (value["id"] != candidate["valueId"] or value["fieldId"] != candidate["fieldId"]
                    or scalar_key(value["modelValue"]) != typed_value or value["grounding"] != "grounded"
                    or not any(e["producer"].get("precision") == candidate["precision"]
                               and e["producer"].get("segment") == candidate["primarySegment"]
                               and _same_producer_spans(e["producer"], candidate["spans"], reading) for e in value["evidence"])):
                continue
            review_count += 1
            if any(scalar_key(record.get(value["node"]["name"])) == typed_value for record in page["exported"]["records"]):
                export_count += 1
    return {"appReviewExpectedGroundedValues": review_count, "appExportExpectedGroundedValues": export_count}
