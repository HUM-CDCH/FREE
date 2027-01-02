"""Seal inputs, collect one paired Article experiment, then adjudicate and score offline."""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import time
from dataclasses import dataclass
from pathlib import Path

from jsonschema import validate

from experiments.extraction.manifest import digest, read, write_new
from experiments.extraction.study import Capture
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.schema import json_schema
from kei_exp.kie.extract.stages import leaves
from kei_exp.kie.extract.tokens import counters_for
from kei_exp.kie.passages import Evidence, Passage, load

from . import reader, scoring

HERE = Path(__file__).resolve().parent
ARMS = scoring.ARMS
FROZEN = {
    "REGISTRATION.md": "8b69d2d9dd4e32435d5777b7d39161ea46adc333b0f016cddd0736e578a96fd0",
    "holdout-schema.json": "b2f0f051004b3dd009582b344096982c584c83b9760d64b4e0e5fbb93a136723",
    "pilot-config.json": "6731ee819f8fc254db78cd931b897b59d9917fe2a94a3d9ce91615c060783fe1",
    "plos-frame.txt": "003e1f4064f6a7b77250a63174b565a087f3734de32e480b07f781a3cb811211",
    "AMENDMENT-01.md": "18eb180cd46918d34e289508d1e79260b382518b2a0ee43dc6e44d788e09c4ff",
    "AMENDMENT-02.md": "8cfc2c7eece1e700b25f16d6194c0b62db80e9b058de06aa804b89e4d6e1a582",
    "AMENDMENT-03.md": "0275db92f778cfbb9ea6fb22de2010803efe63b7a3d1cb393559fb40c2eb28aa",
    "AMENDMENT-04.md": "8e6220f11c7cb1d7d77625a8c31c97fdf36f4342688ccd664a3d84d33eccfeea",
    "AMENDMENT-05.md": "69b08b5d0157ab2a780ac6ffba5dc6de1c87d36f6960b040cab4ba7548dc57de",
}
# AMENDMENT-03 section 2 and AMENDMENT-05: the selected papers whose tables need OCR use production's hybrid route.
HYBRID = {"pone-0218326", "pone-0236961", "pone-0248803", "pone-0254360", "pone-0263823"}
# AMENDMENT-01 section 3: one Danish document, any Creative Commons licence (AMENDMENT-02), never in the M9 gate.
LICENCES = {
    "holdout": r"https?://creativecommons[.]org/(licenses/by|publicdomain/zero)/[0-9.]+/?",
    "danish": r"https?://creativecommons[.]org/(licenses/by(-nc)?(-sa|-nd)?|publicdomain/zero)/[0-9.]+/?",
}


def check_cohort(population, ids, families, rows, specs, frame):
    if (population not in {"pilot", "holdout", "danish"} or len(families) != len(rows) or len(ids) != len(rows)
            or not all(isinstance(f, str) and f.strip() for f in families)
            or (population == "pilot" and ids != set(specs))
            or (population == "holdout" and (len(rows) != 12 or not ids <= frame))
            or (population == "danish" and (len(rows) != 1 or not all(i.startswith("da-") for i in ids)))):
        raise ValueError("cohort IDs or family membership differ from registration")


def gate(population, passes):
    if population == "holdout":
        return "passed" if passes else "retain current method"
    return "outside the M9 gate (AMENDMENT-01 section 3)" if population == "danish" else "pilot or fixture only"
ROLES = {
    "fields": ("numind/NuExtract3-FP8", "d88964bad5ba47333cb721b351e19045ee6a6fc0"),
    "reasoning": ("nvidia/Qwen3.8-27B-NVFP4", "482ca0f3832238542f8f5295dde86b5f22711d80"),
}


@dataclass
class Document:
    id: str
    run: Path | None
    evidence: Evidence
    schema: dict
    gold: dict


def real_gold(gold, request, evidence):
    """Check each scored leaf has a pre-prediction source annotation, including explicit transcription losses."""
    fields = [node.name for node in request.schema_.record_nodes]
    if (gold.get("exhaustive") is not True or gold["fields"] != fields or len(gold["records"]) != 1
            or gold["array_identities"] != {}):
        raise ValueError("real gold requires one exhaustive Article root and the registered schema fields")
    record = gold["records"][0]
    validate(record, json_schema(request.schema_.record_nodes))
    wanted = {path for path, _ in leaves(record)}
    annotated = set()
    for entry in gold["support"]:
        path = tuple(entry["path"])
        quote = entry["quote"]
        if not isinstance(quote, str) or not quote.strip():
            raise ValueError(f"missing gold quote for {path}")
        if entry.get("unavailable") is True:
            if type(entry.get("page")) is not int or not 1 <= entry["page"] <= evidence.page_count:
                raise ValueError(f"missing printed page for unavailable gold origin {path}")
        else:
            passage = evidence.by_id(entry["segment"])
            if entry.get("page", passage.page) != passage.page:
                raise ValueError(f"gold page differs from its canonical origin for {path}")
            text = passage.text
            if "cell_id" in entry:
                cells = passage.table.cells if passage.table else []
                text = next((c.text for c in cells if c.cell_id == entry["cell_id"]), "")
            if quote not in text:
                raise ValueError(f"gold quote is absent from its canonical origin for {path}")
        annotated.add(path)
    if not wanted or wanted != annotated:
        raise ValueError("gold source paths must cover exactly the populated gold leaves")


def schedule(ids):
    rng = random.Random(20261129)
    ids = sorted(ids)
    rng.shuffle(ids)
    cells = []
    for doc_id in ids:
        arms = list(ARMS)
        rng.shuffle(arms)
        cells.extend((doc_id, arm) for arm in arms)
    return cells


def verify_draw(ledger, ids, ordered_dois):
    """The sealed screening log covers exactly the DOI prefix ending at the twelfth eligible family."""
    decisions = ledger["decisions"]
    ordered_ids = ["pone-" + doi.split(".")[-1] for doi in ordered_dois]
    if (not decisions or [row["id"] for row in decisions] != ordered_ids[:len(decisions)]
            or any(type(row["eligible"]) is not bool or not row["reason"].strip() for row in decisions)
            or not decisions[-1]["eligible"] or {row["id"] for row in decisions if row["eligible"]} != ids):
        raise ValueError("selection ledger differs from registered DOI order or selected families")


def inputs(draft, base):
    """Read and verify the full cohort before any client is built, including all canonical page hashes."""
    from experiments.synthetic_pdf.run import code_files

    for name, expected in FROZEN.items():
        if digest((HERE / name).read_bytes()) != expected:
            raise ValueError(f"registered file changed: {name}")
    population = draft["population"]
    receipt_path = base / draft["deployment_receipt"]
    receipt = read(receipt_path)
    for role, (model, revision) in ROLES.items():
        if any(receipt[role].get(k) != v for k, v in
               (("model", model), ("model_revision", revision), ("tokenizer_revision", revision))):
            raise ValueError(f"deployment receipt differs from registered {role} weights or tokenizer")
        if (not re.fullmatch(r"sha256:[a-f0-9]{64}", receipt[role].get("image_digest", ""))
                or not re.fullmatch(r"[a-f0-9]{64}", receipt[role].get("chat_template_sha256", ""))
                or type(receipt[role].get("server_seed")) is not int or receipt[role]["server_seed"] != 0):
            raise ValueError(f"missing {role} serving image, chat template or registered server seed")
    specs = {s["id"]: s for s in read(HERE / "pilot-config.json")["documents"]}
    dois = (HERE / "plos-frame.txt").read_text().splitlines()
    frame = {"pone-" + doi.split(".")[-1] for doi in dois}
    rows = draft["documents"]
    ids = {s["id"] for s in rows}
    families = {s["family"] for s in rows}
    check_cohort(population, ids, families, rows, specs, frame)
    pins = {"code": code_files(), "deployment_receipt": digest(receipt_path.read_bytes()), "documents": {}}
    accepted = {}
    if population in LICENCES:
        ledger = base / draft["selection_ledger"]
        decisions = read(ledger)
        if population == "holdout":
            verify_draw(decisions, ids, sorted(dois, key=lambda doi: (digest(("20261129/" + doi).encode()), doi)))
        accepted = {row["id"]: row for row in decisions["decisions"] if row["eligible"]}
        pins["selection_ledger"] = digest(ledger.read_bytes())
    for path in [*HERE.glob("*.py"), *(HERE / name for name in FROZEN)]:
        pins["code"][str(path.relative_to(HERE.parents[1]))] = digest(path.read_bytes())
    documents = {}
    pdfs = set()
    for row in rows:
        doc_id = row["id"]
        run_dir, gold_path = base / row["run"], base / row["gold"]
        gold = read(gold_path)
        pdf_hash = digest((run_dir / "input.pdf").read_bytes())
        manifest_path = run_dir / "result/result.json"
        parse = read(manifest_path)
        if (parse["recipe"]["transcriber"] != ("hybrid" if doc_id in HYBRID else "native")
                or {int(n) for n in parse["pages"]} != set(range(1, parse["page_count"] + 1))):
            raise ValueError(f"{doc_id}: registration requires all physical pages of a native generation")
        if pdf_hash in pdfs or parse["recipe"]["source_sha256"] != pdf_hash:
            raise ValueError(f"{doc_id}: duplicate PDF or canonical generation from another source")
        pdfs.add(pdf_hash)
        evidence = load(run_dir)
        if population == "pilot":
            if gold["pdf_sha256"] != pdf_hash or gold["spec"] != specs[doc_id]:
                raise ValueError(f"{doc_id}: PDF or synthetic family differs from the registered draw")
            from experiments.synthetic_pdf.generate import schemas, validate_truth
            if gold["schemas"] != schemas():
                raise ValueError(f"{doc_id}: schema differs from the generator")
            validate_truth(gold, run_dir / "input.pdf")
            schema = gold["schemas"]["article"]
            gold = {"synthetic": gold}
        else:
            selected = accepted[doc_id]
            if (pdf_hash != selected.get("pdf_sha256") or row["family"] != selected.get("family")
                    or not re.fullmatch(LICENCES[population], selected.get("license_url", ""))):
                raise ValueError(f"{doc_id}: permitted PDF, licence or family differs from the screening ledger")
            schema = read(HERE / "holdout-schema.json")
            real_gold(gold, extraction_request(schema), evidence)
        documents[doc_id] = Document(doc_id, run_dir, evidence, schema, gold)
        pins["documents"][doc_id] = {
            "pdf": pdf_hash, "manifest": digest(manifest_path.read_bytes()), "generation": evidence.generation,
            "digest": evidence.digest, "gold": digest(gold_path.read_bytes()),
        }
    return pins, documents


def extraction_request(schema):
    # Clients are injected explicitly, independently of the process's model registry defaults.
    return run.ExtractRequest.model_validate({"schema": schema, "options": run.historical_options("article")})


def extract_cell(doc, arm, chat, counters):
    request = extraction_request(doc.schema)
    if arm == "baseline":
        return run.dispatch(doc.run, doc.evidence, request, chat, counter=counters)
    from kei_exp.kie.extract.value_mark import place_links
    artifact = reader.extract(doc.evidence, request, chat, counter=counters)
    place_links(artifact["evidence"], doc.evidence.passages, doc.run / "input.pdf" if doc.run is not None else None)
    return artifact


def verify_manifest(path):
    manifest = read(path)
    pins, documents = inputs(manifest["draft"], path.parent)
    if manifest["pins"] != pins:
        raise ValueError("input bundle or implementation changed since this cohort was sealed")
    return manifest["draft"]["population"], documents


def seal(draft_path, manifest):
    if draft_path.resolve().parent != manifest.resolve().parent:
        raise ValueError("keep the draft and manifest in the same directory for relative inputs")
    draft = read(draft_path)
    pins, _ = inputs(draft, draft_path.parent)
    write_new(manifest, {"draft": draft, "pins": pins})


def collect(manifest, output):
    started = manifest.with_suffix(manifest.suffix + ".started.json")
    if started.exists() or output.exists():
        raise FileExistsError("this manifest has already started or its output directory exists")
    _, documents = verify_manifest(manifest)
    # Both URLs must be supplied by the evaluation operator. Offline commands never construct this router.
    clients = Router(
        NuExtractChat(model=ROLES["fields"][0], url=os.environ["KEI_NUEXTRACT_URL"], timeout=300),
        OpenAIChat(model=ROLES["reasoning"][0], url=os.environ["KEI_EXTRACT_URL"], timeout=300),
    )
    counters = counters_for(clients)
    if any(c.context_tokens != 32768 for c in counters.values()):
        raise ValueError("served tokenizer contexts differ from registered 32768")
    output.mkdir(parents=True, exist_ok=False)
    manifest_hash = digest(manifest.read_bytes())
    cells = schedule(documents)
    plan = {"manifest_sha256": manifest_hash, "cells": cells}
    write_new(started, plan)
    write_new(output / "started.json", plan)
    hashes = {}
    for doc_id, arm in cells:
        directory = output / doc_id / arm
        captures = Router(**{role: Capture(client, directory / "calls", role)
                             for role, client in clients.chats().items()})
        write_new(directory / "started.json", {"document": doc_id, "arm": arm})
        clock = time.monotonic()
        try:
            artifact = extract_cell(documents[doc_id], arm, captures, counters)
            result = {"artifact": artifact, "error": None}
        except Exception as exc:  # Every started cell has one terminal result; failed cells score as empty.
            result = {"artifact": None, "error": {"type": type(exc).__name__, "message": str(exc)}}
        result["seconds"] = time.monotonic() - clock
        # Preserve cost even if the Article raises after several calls and has no reportable root.
        reply_files = list((directory / "calls").glob("*.reply.json"))
        replies = [read(path) for path in reply_files]
        result["capture"] = {
            "requests": len(list((directory / "calls").glob("*.request.json"))),
            "replies": len(replies),
            "input_tokens_reported": sum(reply["input_tokens"] or 0 for reply in replies),
            "output_tokens_reported": sum(reply["output_tokens"] or 0 for reply in replies),
        }
        path = directory / "result.json"
        write_new(path, result)
        hashes[str(path.relative_to(output))] = digest(path.read_bytes())
    write_new(output / "completed.json", {"manifest_sha256": manifest_hash, "results": hashes})


def read_pairs(manifest, output):
    population, documents = verify_manifest(manifest)
    completion = read(output / "completed.json")
    if completion["manifest_sha256"] != digest(manifest.read_bytes()):
        raise ValueError("collected cells belong to another cohort manifest")
    data = []
    for doc in documents.values():
        artifacts, execution = {}, {}
        for arm in ARMS:
            key = f"{doc.id}/{arm}/result.json"
            path = output / key
            if digest(path.read_bytes()) != completion["results"][key]:
                raise ValueError(f"changed cell result {key}")
            result = read(path)
            artifacts[arm] = result["artifact"]
            execution[arm] = {key: result[key] for key in ("error", "seconds", "capture")}
        data.append((doc, artifacts, execution))
    return population, data


def packet_for(data):
    packet = [row for doc, artifacts, _ in data
              for row in scoring.review_packet(doc.id, doc.gold, doc.evidence, artifacts)]
    return sorted(packet, key=lambda row: row["id"])


def report(population, data, judgments):
    packet = packet_for(data)
    if set(judgments) != {row["id"] for row in packet} or any(type(v) is not bool for v in judgments.values()):
        raise ValueError("supply exactly one boolean adjudication for every blinded packet ID")
    pairs = []
    for doc, artifacts, execution in data:
        rows = scoring.review_packet(doc.id, doc.gold, doc.evidence, artifacts)
        subset = {row["id"]: judgments[row["id"]] for row in rows}
        pair = scoring.score_pair(doc.id, doc.gold, doc.evidence, artifacts, subset)
        pair["execution"] = execution
        pairs.append(pair)
    result = scoring.summarize(pairs)
    result["population"] = population
    result["m9_gate"] = gate(population, result["passes_thresholds"])
    return result


def dry_run():
    """Hand-written toy calls only. Any extra, missing or unexpected role call fails the dry run."""
    from tests.helpers.extraction import CountingChat, WordCounter

    schema = {"recordScope": "document", "recordDescription": "One study site.",
              "schemaNodes": [{"id": "study.site", "name": "site", "type": "string"}]}
    data = []
    judgments = {}
    for fixture in read(HERE / "scripted-replies.json"):
        doc_id = fixture["id"]
        evidence = Evidence(doc_id, "toy-v1", digest(fixture["text"].encode()), doc_id + ".pdf", 1, (
            Passage("p1_s0", 1, 0, fixture["text"], "Text", (0, 0, 100, 20), "block"),))
        gold = {"exhaustive": True, "fields": ["site"], "records": [{"site": fixture["gold"]}], "array_identities": {}}
        doc = Document(doc_id, None, evidence, schema, gold)
        artifacts = {}
        for arm in ARMS:
            replies = {role: list(values) for role, values in fixture[arm].items()}
            router = Router(**{role: CountingChat(lambda *args, values=values: values.pop(0))
                               for role, values in replies.items()})
            artifacts[arm] = extract_cell(doc, arm, router, {role: WordCounter() for role in ROLES})
            if any(replies.values()) or not all(call["ok"] for call in artifacts[arm]["calls"]):
                raise ValueError(f"{doc_id}/{arm}: not all scripted calls completed")
        data.append((doc, artifacts, {}))
        for row in scoring.review_packet(doc_id, gold, evidence, artifacts):
            judgments[row["id"]] = [row["value"], row["quote"]] in fixture["supported"]
    return report("recorded toy replies", data, judgments)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("dry-run", help="exercise both arms and the paired analysis using scripted replies")
    p = commands.add_parser("seal", help="check and seal the curator's draft before prediction, offline")
    p.add_argument("draft", type=Path)
    p.add_argument("manifest", type=Path)
    for name in ("collect", "review", "score"):
        p = commands.add_parser(name, help={
            "collect": "run the sealed cohort once on the configured evaluation endpoints",
            "review": "export the arm-blind citation packet for independent human adjudication",
            "score": "score both arms from their captured artifacts and final judgments",
        }[name])
        p.add_argument("manifest", type=Path)
        p.add_argument("output", type=Path, help="collection directory")
        if name == "review":
            p.add_argument("packet", type=Path)
        if name == "score":
            p.add_argument("judgments", type=Path, nargs="?")
    args = parser.parse_args(argv)
    if args.command == "dry-run":
        print(json.dumps(dry_run(), indent=2, ensure_ascii=False))
    elif args.command == "seal":
        seal(args.draft, args.manifest)
    elif args.command == "collect":
        collect(args.manifest, args.output)
    else:
        population, data = read_pairs(args.manifest, args.output)
        if args.command == "review":
            write_new(args.packet, packet_for(data))
        else:
            judgments = read(args.judgments) if args.judgments is not None else {}
            print(json.dumps(report(population, data, judgments), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
