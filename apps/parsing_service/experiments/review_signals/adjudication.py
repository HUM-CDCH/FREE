"""Blind review of disputed scalars before threshold selection and simulated Studio decisions."""
import hashlib
import json
import os
from html import escape
from pathlib import Path
from urllib.parse import quote


def fingerprint(value):
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(canonical.encode()).hexdigest()


def populations(work):
    ledger = json.loads((work / "cells.json").read_bytes())
    result = {}
    for cell in ledger:
        if cell["status"] != "prepared":
            continue
        name = cell["cell"]
        raw = (work / "populations" / f"{name}.json").read_bytes()
        if cell.get("population_sha256") and hashlib.sha256(raw).hexdigest() != cell["population_sha256"]:
            raise ValueError(f"{name}: prepared population changed")
        result[name] = json.loads(raw)
    return result


def cases(dataset, built, *, registered=False):
    """Stable case identity binds the scalar, cited context, predicted record and original source."""
    documents, result = {}, []
    for name, cell in sorted(built.items()):
        disputed = [r for r in cell["scalars"] if r["ambiguous"] or r.get("ownership_disputed")
                    or registered and (r["class"] == "record" or cell["spec"].get("raster_dpi") and r["wrong"])]
        if not disputed:
            continue
        document = cell["document"]
        if document not in documents:
            root = dataset / "documents" / document
            truth = (root / "truth.json").read_bytes()
            pdf_hash = hashlib.sha256((root / "source.pdf").read_bytes()).hexdigest()
            if json.loads(truth)["pdf_sha256"] != pdf_hash:
                raise ValueError(f"{document}: PDF does not match ground truth")
            documents[document] = hashlib.sha256(truth).hexdigest()
        values = {v["id"]: v for v in cell["values"]}
        for row in disputed:
            owner = values[row["value"]]
            path = row["full_path"]
            record = {v["node"]["name"]: v["modelValue"] for v in values.values()
                      if v["path"][1] == row["record"] and v["processing"] == "saved"}
            if row["name"] == "items" and row["path"] and isinstance(row["path"][0], int):
                record = owner["modelValue"][row["path"][0]]
            evidence = [e["producer"] for e in owner["evidence"] if e["producer"]["path"] == path]
            item = {"cell": name, "key": row["key"], "document": document, "path": path, "value": row["scalar"],
                    "record": record, "evidence": evidence, "passages": row["premises"], "truth": documents[document]}
            result.append({**item, "id": fingerprint(item)})
    return result


def apply(cases_, built, decisions, *, provisional=False):
    """Validate every verdict and its binding before changing any label in memory."""
    ids = [c["id"] for c in cases_]
    seal = fingerprint(ids)
    status = {"case_set_sha256": seal, "cases": len(ids), "resolved": 0, "status": "automatic"}
    if decisions is None:
        if ids and not provisional:
            raise ValueError(f"{len(ids)} blind verdicts required before tuning; use review-sheet and --decisions")
        if ids:
            status["status"] = "provisional"
        return status
    if not isinstance(decisions, dict) or decisions.get("version") != 1 or decisions.get("case_set_sha256") != seal:
        raise ValueError("verdicts belong to a different case set")
    verdicts = decisions.get("verdicts")
    if not isinstance(verdicts, dict) or set(verdicts) != set(ids):
        raise ValueError("verdicts must cover exactly the disputed scalars")
    rows = {(cell, row["key"]): row for cell, pop in built.items() for row in pop["scalars"]}
    updates = []
    for c in cases_:
        verdict = verdicts[c["id"]]
        if (not isinstance(verdict, list) or not all(isinstance(x, str) for x in verdict)
                or len(set(verdict)) != len(verdict) or set(verdict) - {"content", "ocr", "record", "evidence"}
                or {"content", "ocr"}.issubset(verdict)):
            raise ValueError(f"invalid or unfinished verdict for {c['id']}")
        causes = sorted({"content" if x == "ocr" else x for x in verdict})
        category = next((x for x in ("ocr", "record", "content", "evidence") if x in verdict), None)
        updates.append((rows[c["cell"], c["key"]], dict(error=bool(causes), wrong=bool(set(causes) - {"evidence"}),
                                                       causes=causes, **{"class": category})))
    for row, changes in updates:
        row.update(changes)
    return {**status, "status": "adjudicated", "resolved": len(ids), "verdicts_sha256": fingerprint(decisions)}


def sheet(dataset: Path, work: Path, output: Path, *, registered=False):
    built = populations(work)
    pending = cases(dataset, built, registered=registered)
    parts = []
    for i, case in enumerate(pending, 1):
        root = dataset / "documents" / case["document"]
        def url(filename):
            return escape(quote(os.path.relpath(root / filename, output.parent)), quote=True)
        pages = sorted({e["page"] for e in case["evidence"]})
        pdf = url("source.pdf")
        links = [f'<a href="{pdf}#page={p}" target="_blank">PDF p. {p}</a>' for p in pages]
        if not links:
            links.append(f'<a href="{pdf}" target="_blank">PDF</a>')
        links.append(f'<a href="{url("truth.json")}" target="_blank">Gold originale</a>')
        links.append(f'<a href="#cell-{escape(case["cell"], quote=True)}" target="_blank">Tutti i record e gold</a>')
        def pretty(value):
            return escape(json.dumps(value, ensure_ascii=False, indent=1))
        parts.append(f'<section data-id="{case["id"]}"><h2>{i}. {escape(case["document"])}</h2>'
                     f'<p>{escape(str(case["path"]))}</p><p>Valore estratto <b>{pretty(case["value"])}</b></p>'
                     + " · ".join(links) + '<pre>' + escape("\n\n".join(case["passages"]) or "Evidence assente") + '</pre>'
                     + f'<details><summary>Record estratto e citazioni</summary><pre>{pretty(case["record"])}\n'
                     + pretty(case["evidence"]) + '</pre></details>'
                     + '<label>Esito <select><option value="">Da giudicare</option><option value="ok">Corretto</option>'
                     + '<option value="error">Errore</option></select></label> '
                     + ' '.join(f'<label><input type="checkbox" value="{k}">{v}</label>' for k, v in (
                         ("content", "Contenuto"), ("ocr", "Contenuto errato copiato dall’OCR"),
                         ("record", "Record errato"), ("evidence", "Evidence insufficiente"))) + '</section>')
    for name in sorted({c["cell"] for c in pending}):
        cell = built[name]
        records = {}
        for v in cell["values"]:
            if v["processing"] == "saved":
                records.setdefault(v["path"][1], {})[v["node"]["name"]] = v["modelValue"]
        gold = json.loads((dataset / "documents" / cell["document"] / "truth.json").read_bytes())
        parts.append(f'<article id="cell-{escape(name, quote=True)}"><h2>{escape(name)}</h2>'
                     + '<details><summary>Tutti i record estratti per posizione</summary><pre>'
                     + escape(json.dumps(records, ensure_ascii=False, indent=1)) + '</pre></details>'
                     + '<details><summary>Record originali del PDF</summary><pre>'
                     + escape(json.dumps(gold["items"], ensure_ascii=False, indent=1)) + '</pre></details></article>')
    template = Path(__file__).with_name("adjudication.html").read_text()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x", encoding="utf-8") as file:
        file.write(template.replace("CASE_SET_HASH", fingerprint([c["id"] for c in pending]))
                   .replace("<!--CASES-->", "\n".join(parts)))
    return len(pending)
