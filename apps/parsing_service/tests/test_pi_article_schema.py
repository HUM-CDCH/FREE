"""Full Article schema coverage for Pi v3: pure per-leaf compile_record across all field types and TS contract."""
from dataclasses import replace
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from kei_exp.kie.extract.pi_values import compile_record
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages
from tests.test_pi_compiler import schema


def test_verbatim_multi_segment_skips_furniture_and_stays_compact():
    p1, = passages(["Amphora neck and shoulder " + "x" * 1100])
    header, p2 = passages(["RUNNING HEADER", "y" * 1100 + " stamped handle."], page=2)
    header = replace(header, label="PageHeader")
    s = schema({"id": "desc", "name": "description", "type": "verbatim-string"})
    out = compile_record({"description": "@1..3|Amphora neck|stamped handle."}, s, evidence([p1, header, p2]))
    expected = p1.text + "\n" + p2.text
    assert not out.leaf_errors
    assert out.fields == {"description": expected}
    link, = out.links
    assert link["verbatim"] is True
    assert link["location"] == {
        "raw": expected,
        "spans": [
            {"segment": "p1_s0", "start": 0, "end": len(p1.text)},
            {"segment": "p2_s1", "start": 0, "end": len(p2.text)},
        ],
    }

    # verbatim-string rejects differing explicit value
    bad = compile_record(
        {"description": {"value": "A painted bowl.", "sources": ["@1..3|Amphora neck|stamped handle."]}},
        s,
        evidence([p1, header, p2]),
    )
    assert bad.fields["description"] is None and len(bad.leaf_errors) == 1


def test_table_cell_and_noncell_table_fragment_compile_cleanly():
    from tests.test_extraction_rendering import table_passage

    table = table_passage()
    s = schema(
        {"id": "cell_full", "name": "cell_full", "type": "verbatim-string"},
        {"id": "cell_part", "name": "cell_part", "type": "verbatim-string"},
        {"id": "caption", "name": "caption", "type": "string"},
    )
    out = compile_record(
        {
            "cell_full": "@1/r2_c0",
            "cell_part": "@1/r0_c0|Gro|α",
            "caption": "@1|in water",
        },
        s,
        evidence([table]),
    )
    assert not out.leaf_errors
    assert out.fields == {"cell_full": "37", "cell_part": "Group α", "caption": "in water"}
    assert out.links[0]["precision"] == "segment" and out.links[0]["location"]["raw"] == "37"
    assert out.links[1]["precision"] == "segment" and out.links[1]["location"]["raw"] == "Group α"
    assert out.links[2].get("cell") is None and out.links[2]["precision"] == "segment"

    bad = compile_record({"cell_full": "@1/invented|37", "caption": "@1|37"}, s, evidence([table]))
    assert bad.fields == {"cell_full": None, "cell_part": None, "caption": None}
    assert len(bad.leaf_errors) == 2


def test_number_normalization_disambiguation_units_and_calculations():
    p, = passages([
        "ratio 1,25; signed −42; fixed 18.00; grouped 2,350.5; ambig 1,000; "
        "date 12.3.1937; frag 18.5; Depth 17m; Initial 1,350.5 m, final 800.0 m; "
        "pct 12%; paren (12); sci 12e3"
    ])
    s = schema(
        {"id": "ratio", "name": "ratio", "type": "number"},
        {"id": "signed", "name": "signed", "type": "integer"},
        {"id": "fixed", "name": "fixed", "type": "number"},
        {"id": "grouped", "name": "grouped", "type": "number"},
        {"id": "ambig", "name": "ambig", "type": "integer"},
        {"id": "depth", "name": "depth", "type": "integer"},
        {"id": "delta_ptr", "name": "delta_ptr", "type": "number", "evidencePolicy": "derived", "calculation": "difference"},
        {"id": "delta_obj", "name": "delta_obj", "type": "number", "evidencePolicy": "derived", "calculation": "difference"},
        {"id": "bad_int", "name": "bad_int", "type": "integer"},
    )
    out = compile_record(
        {
            "ratio": "@1|1,25",
            "signed": "@1|−42",
            "fixed": "@1|18.00",
            "grouped": "@1|2,350.5",
            "ambig": {"value": 1000, "sources": ["@1|1,000;"]},
            "depth": "@1|17",
            "delta_ptr": {"left": "@1|1,350.5", "right": "@1|800.0"},
            "delta_obj": {
                "left": {"source": 1, "quote": "Initial 1,350.5", "number": "1,350.5"},
                "right": {"source": 1, "quote": "final 800.0", "number": "800.0"},
            },
        },
        s,
        evidence([p]),
    )
    assert not out.leaf_errors
    assert out.fields["ratio"] == 1.25
    assert out.fields["signed"] == -42
    assert out.fields["fixed"] == 18
    assert out.fields["grouped"] == 2350.5
    assert out.fields["ambig"] == 1000
    assert out.fields["depth"] == 17
    assert out.fields["delta_ptr"] == 550.5
    assert out.fields["delta_obj"] == 550.5

    # Reject ambiguous bare number, fragment, non-safe integer, scientific mantissa, duplicate operand, raw calc literal
    for bad in [
        {"ambig": "@1|1,000;"},
        {"bad_int": "@1|1,25"},
        {"bad_int": "@1|18.5"},
        {"bad_int": "@1|12e"},
        {"delta_ptr": 550.5},
        {"delta_ptr": {"left": "@1|800.0", "right": "@1|800.0"}},
    ]:
        err = compile_record(bad, s, evidence([p]))
        assert err.leaf_errors


def test_dates_booleans_enums_and_multispan_derived():
    p1, p2 = passages(["Status: Open to 8 marzo 2024 03/08/2024.", "all visitors. Flag: true."])
    s = schema(
        {"id": "status", "name": "status", "type": "string", "allowedValues": ["open", "closed"]},
        {"id": "d_it", "name": "d_it", "type": "date"},
        {"id": "d_slash", "name": "d_slash", "type": "date"},
        {"id": "visitable", "name": "visitable", "type": "boolean"},
        {"id": "flag", "name": "flag", "type": "boolean"},
        {"id": "summary", "name": "summary", "type": "string", "evidencePolicy": "derived"},
    )
    out = compile_record(
        {
            "status": "@1|Open",
            "d_it": "@1|8 marzo 2024",
            "d_slash": {"value": "2024-03-08", "sources": ["@1|03/08/2024"]},
            "visitable": {"value": True, "sources": ["@1..2|Open to|visitors."]},
            "flag": "@2|true",
            "summary": {"value": "Open to all visitors.", "sources": ["@1|Open", "@2|all visitors."]},
        },
        s,
        evidence([p1, p2]),
    )
    assert not out.leaf_errors
    assert out.fields == {
        "status": "open",
        "d_it": "2024-03-08",
        "d_slash": "2024-03-08",
        "visitable": True,
        "flag": True,
        "summary": "Open to all visitors.",
    }
    by_path = {tuple(link["path"]): link for link in out.links}
    assert by_path[("records", 0, "d_it")]["location"]["raw"] == "8 marzo 2024"
    assert len(by_path[("records", 0, "visitable")]["context"]) == 2
    assert len(by_path[("records", 0, "summary")]["context"]) == 2


def test_source_filename_and_derived_document_unverified_fields():
    p, = passages(["Opening 20, closing 25. Title: Bronze Age."])
    s = Schema.model_validate({
        "recordDescription": "Document with derived and metadata fields",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "diff", "name": "diff", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
            {"id": "summary", "name": "summary", "type": "string", "evidencePolicy": "derived"},
            {"id": "notes", "name": "notes", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_title", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "fname", "name": "fname", "type": "string", "valueSource": "source-filename"},
        ],
    })
    src = replace(evidence([p]), source_name="site-report.pdf")
    out = compile_record(
        {
            "diff": {"left": "@1|25", "right": "@1|20"},
            "summary": {"value": "Inventory increased by 5.", "sources": ["@1|20", "@1|25"]},
            "notes": "Observed during audit.",
            "doc_title": {"value": "Bronze Age Report", "sources": ["@1|Bronze Age"]},
        },
        s,
        src,
        source_name=src.source_name,
    )
    assert not out.leaf_errors
    assert out.fields == {
        "diff": 5,
        "summary": "Inventory increased by 5.",
        "notes": "Observed during audit.",
        "doc_title": "Bronze Age Report",
        "fname": "site-report.pdf",
    }

    bad = compile_record({"fname": "override.pdf"}, s, src, source_name=src.source_name)
    assert bad.fields["fname"] == "site-report.pdf"
    assert bad.leaf_errors == [(("fname",), "source-filename is populated automatically")]


def test_full_article_schema_compiles_for_typescript_contract_and_json_export(tmp_path):
    p1, = passages([
        "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
        "Count 12. Opening 30 closing 45. Verified TRUE. Ceramic site Ostia. Inspector A. Tag clay.",
    ])
    header, p2 = passages([
        "PAGE HEADER",
        "Second line continuation. Vessel is completely preserved. Find Jar-1 subtag rim.",
    ], page=2)
    header = replace(header, label="PageHeader")

    raw_schema = {
        "recordDescription": "Full Article schema verification",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "summary_text", "name": "summary_text", "type": "verbatim-string"},
            {"id": "found_on", "name": "found_on", "type": "date"},
            {"id": "weight", "name": "weight", "type": "number"},
            {"id": "count", "name": "count", "type": "integer"},
            {"id": "verified", "name": "verified", "type": "boolean"},
            {"id": "material", "name": "material", "type": "string", "allowedValues": ["ceramic", "bronze"]},
            {
                "id": "meta",
                "name": "meta",
                "type": "object",
                "children": [
                    {"id": "site", "name": "site", "type": "string"},
                    {"id": "inspector", "name": "inspector", "type": "string"},
                    {"id": "optional_note", "name": "optional_note", "type": "string"},
                ],
            },
            {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
            {
                "id": "finds",
                "name": "finds",
                "type": "array",
                "children": [
                    {"id": "find_name", "name": "find_name", "type": "string"},
                    {"id": "subtags", "name": "subtags", "type": "array", "itemType": "string"},
                ],
            },
            {"id": "span", "name": "span", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
            {"id": "synthesis", "name": "synthesis", "type": "string", "evidencePolicy": "derived"},
            {"id": "notes", "name": "notes", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_title", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "fname", "name": "fname", "type": "string", "valueSource": "source-filename"},
        ],
    }
    schema_obj = Schema.model_validate(raw_schema)
    src = replace(evidence([p1, header, p2]), source_name="ostia-report.pdf")
    compiled = compile_record(
        {
            "summary_text": "@1..3|Long description|continuation.",
            "found_on": "@1|8 marzo 2024",
            "weight": "@1|1,25",
            "count": "@1|12",
            "verified": "@1|TRUE",
            "material": {"value": "ceramic", "sources": ["@1|Ceramic"]},
            "meta": {"site": "@1|Ostia", "inspector": "@1|Inspector A", "optional_note": None},
            "tags": [None, "@1|clay"],
            "finds": [{"find_name": "@3|Jar-1", "subtags": ["@3|rim"]}],
            "span": {"left": "@1|45", "right": "@1|30"},
            "synthesis": {"value": "Completely preserved ceramic vessel.", "sources": ["@3|Vessel is completely preserved."]},
            "notes": "Check storage box 4.",
            "doc_title": "@3|Vessel is completely preserved.",
        },
        schema_obj,
        src,
        source_name=src.source_name,
    )
    assert not compiled.leaf_errors
    result = {
        "strategy": "article",
        "records": [compiled.fields],
        "evidence": compiled.links,
        "disagreements": [],
        "unverified": [n.name for n in schema_obj.document_nodes],
        "completeness": {"processing": True},
        "articleItemSegments": [[list(p), sorted(segs)] for p, segs in compiled.item_segments.items()],
    }
    captured: list[dict] = []

    class _MockLease:
        attempt = "11111111-1111-4111-8111-111111111111"
        state = {
            "generation": 1,
            "source": {"sourceRevisionId": "22222222-2222-4222-8222-222222222222", "generation": 1},
            "selection": {
                "id": "33333333-3333-4333-8333-333333333333",
                "schemaRevisionId": "44444444-4444-4444-8444-444444444444",
                "schemaTree": raw_schema,
            },
        }

        def call(self, routine, *args):
            if routine == "historical_coverage":
                return {"snapshot": None, "manifest": {"coverage": {"reprocessValueIds": []}}}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                captured.extend(args[2])
                return {}
            raise AssertionError(f"unexpected routine {routine}")

    publish_final(_MockLease(), result)

    payload_file = tmp_path / "published.json"
    payload_file.write_text(json.dumps({
        "values": captured,
        "schemaNodes": raw_schema["schemaNodes"],
        "schemaRevisionId": "44444444-4444-4444-8444-444444444444",
    }))
    repo_root = Path(__file__).resolve().parents[3]
    ts_script = """
import { readFileSync } from "node:fs";
import { durableValueSchema } from "extraction/durable-contract";
import { durableJsonResults } from "./src/json.js";

const payload = JSON.parse(readFileSync(process.argv[1], "utf8"));
const parsed = payload.values.map((v) => durableValueSchema.parse(v));
const nodeById = new Map(payload.schemaNodes.map((n) => [n.id, n]));
const exportValues = parsed.map((v) => ({
  ...v,
  node: nodeById.get(v.fieldId),
  schemaRevisionId: payload.schemaRevisionId,
  correction: null,
}));
const initialJson = durableJsonResults(exportValues);
const afterEditValues = exportValues.map((v) =>
  v.fieldId === "notes"
    ? { ...v, correction: { decision: { action: "EDITED", value: "Manual researcher note" } } }
    : v
);
const editedJson = durableJsonResults(afterEditValues);
console.log(JSON.stringify({ initialJson, editedJson }));
"""
    proc = subprocess.run(
        [shutil.which("node") or "node", "--import", "tsx", "--input-type=module", "-e", ts_script, str(payload_file)],
        text=True,
        capture_output=True,
        cwd=repo_root / "packages" / "extraction-result-export",
        check=False,
    )
    assert proc.returncode == 0, f"tsx failed ({proc.returncode}):\n{proc.stderr}\n{proc.stdout}"
    exported = json.loads(proc.stdout)
    initial_json = exported["initialJson"]
    assert initial_json["document"] == {
        "doc_title": "Vessel is completely preserved.",
        "fname": "ostia-report.pdf",
    }
    assert initial_json["records"] == [{
        "summary_text": (
            "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
            "Count 12. Opening 30 closing 45. Verified TRUE. Ceramic site Ostia. Inspector A. Tag clay.\n"
            "Second line continuation."
        ),
        "found_on": "2024-03-08",
        "weight": 1.25,
        "count": 12,
        "verified": True,
        "material": "ceramic",
        "meta": {"site": "Ostia", "inspector": "Inspector A", "optional_note": None},
        "tags": ["clay"],
        "finds": [{"find_name": "Jar-1", "subtags": ["rim"]}],
        "span": 15,
        "synthesis": "Completely preserved ceramic vessel.",
        "notes": "Check storage box 4.",
    }]
    assert "disagreements" not in initial_json
    assert exported["editedJson"]["records"][0]["notes"] == "Manual researcher note"
