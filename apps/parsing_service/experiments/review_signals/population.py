"""One benchmark cell's scalar population with everything the ordering arms read: error label and class, Studio's
two review hints, the token doubt from lineage, and the inputs of the entailment and embedding models."""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

from experiments.extraction.manifest import read
from experiments.review_signals.labels import labelled, omissions
from experiments.review_signals.lineage import Tracer, replay
from experiments.review_signals.snapshot import excluded, scalars, snapshot
from experiments.synthetic_pdf.evaluate import canonical
from kei_exp.kie.passages import load


def key_of(value: dict, scalar: dict) -> str:
    """Studio's queue key of a scalar: the value's ID for a scalar value, else its part key (durableRailModel.partKey)."""
    if not scalar["path"]:
        return value["id"]
    return f"{value['id']}#{json.dumps([*value['path'], *scalar['path']], separators=(',', ':'), ensure_ascii=False)}"


def is_cell(scalar: dict) -> bool:
    """A table cell Studio approves on its own (extraction/table-cell-review): a scalar column of a list's object."""
    path = scalar["path"]
    return len(path) >= 2 and isinstance(path[-2], int) and isinstance(path[-1], str)


def links(value: dict, scalar: dict) -> list[dict]:
    full = [*value["path"], *scalar["path"]]
    return [each["producer"] for each in value["evidence"] if each["producer"]["path"] == full]


def hints(value: dict, scalar: dict) -> dict:
    """Studio's reasons on one scalar: no linked Evidence, and a link that is not verbatim (a printed boolean excepted,
    reviewVocabulary.evidenceCheck). A Value Disagreement is reviewed whole and is neither."""
    if value.get("disagreement"):
        return {"no_source": False, "not_exact": False}
    found = links(value, scalar) if scalar["path"] else [e["producer"] for e in value["evidence"]][:1]
    if not found:
        return {"no_source": True, "not_exact": False}
    link = found[0]
    if link.get("verbatim") is not False:
        return {"no_source": False, "not_exact": False}
    if isinstance(scalar["scalar"], bool):
        raw = (link.get("location") or {}).get("raw") or link.get("raw") or ""
        printed = re.sub(r"-[^\S\n]*\n\s*(?=[^\W\d_])", "", unicodedata.normalize("NFKC", raw.replace("\u00ad", "")))
        if ("true" if scalar["scalar"] else "false") in re.findall(r"\w+", printed.lower()):
            return {"no_source": False, "not_exact": False}
    return {"no_source": False, "not_exact": True}


def _passage_text(passage) -> str:
    return passage.text if hasattr(passage, "text") else passage


def _table_headers(passage, spans: list[dict]) -> str | None:
    """Column-header rows of `passage.table` when any header cell is omitted from `spans`."""
    table = getattr(passage, "table", None)
    if table is None:
        return None
    headers = [cell for cell in table.cells if cell.role == "column_header"]
    if not headers:
        return None
    seg_id = passage.id
    if all(any(s["segment"] == seg_id and s["start"] <= cell.start and cell.end <= s["end"] for s in spans)
           for cell in headers):
        return None
    by_row: dict[int, list] = {}
    for cell in headers:
        by_row.setdefault(cell.row, []).append(cell)
    return "\n".join("\t".join(cell.text for cell in sorted(cells, key=lambda c: c.column))
                     for _, cells in sorted(by_row.items()))


def premises(value: dict, scalar: dict, passages: dict, record_heading: str | None = None) -> list[str]:
    """The text of each linked Evidence: context spans, column headers for table cells, the cited segment whenever
    context spans do not already cover the cited spans, and the record heading for table/list-item scalars."""
    found = []
    for link in links(value, scalar) if scalar["path"] else [e["producer"] for e in value["evidence"]]:
        spans = link.get("context") or []
        seg_id = link["segment"]
        cited = link.get("spans") or (link.get("location") or {}).get("spans") or []
        if not cited and link.get("cell") and seg_id in passages:
            table = getattr(passages[seg_id], "table", None)
            if table is not None:
                cell = next((c for c in table.cells if c.cell_id == link["cell"]), None)
                if cell is not None:
                    cited = [{"segment": seg_id, "start": cell.start, "end": cell.end}]
        if cited:
            covered = all(any(s["segment"] == c["segment"] and s["start"] <= c["start"] and c["end"] <= s["end"]
                              for s in spans) for c in cited)
        else:
            seg_text = _passage_text(passages[seg_id]) if seg_id in passages else ""
            covered = any(s["segment"] == seg_id and s["start"] == 0 and s["end"] >= len(seg_text) for s in spans)
        parts: list[str] = []
        headers_added: set[str] = set()
        for s in spans:
            sid = s["segment"]
            if sid not in passages:
                continue
            passage = passages[sid]
            if sid not in headers_added:
                hdr = _table_headers(passage, spans)
                if hdr:
                    parts.append(hdr)
                headers_added.add(sid)
            parts.append(_passage_text(passage)[s["start"]:s["end"]])
        if not covered and seg_id in passages:
            parts.append(_passage_text(passages[seg_id]))
        is_item_or_cell = link.get("item") is not None or link.get("cell") is not None or is_cell(scalar)
        if is_item_or_cell and record_heading and record_heading.strip():
            heading = record_heading.strip()
            if not any(heading in part for part in parts):
                parts.insert(0, heading)
        text = "\n".join(dict.fromkeys(part for part in parts if part.strip()))
        if text.strip():
            found.append(text)
    return list(dict.fromkeys(found))


def spelled(value) -> str:
    return ("true" if value else "false") if isinstance(value, bool) else str(value)


def row_identity(value: dict, scalar: dict) -> tuple[str, str] | None:
    """Identifying sibling field (e.g. `sample_id`) of the innermost nested list-item dict enclosing `scalar`."""
    cur = value.get("modelValue")
    path = scalar["path"]
    found = None
    for depth, step in enumerate(path):
        if isinstance(step, str):
            cur = cur.get(step) if isinstance(cur, dict) else None
        elif isinstance(step, int):
            cur = cur[step] if isinstance(cur, list) and 0 <= step < len(cur) else None
            if isinstance(cur, dict) and not (scalar["name"] == "items" and depth == 0):
                col = path[depth + 1] if depth + 1 < len(path) and isinstance(path[depth + 1], str) else None
                for key, val in cur.items():
                    if (key != col and (key == "id" or key.endswith("_id"))
                            and not isinstance(val, dict | list) and val not in (None, "")):
                        found = (key.replace("_", " "), spelled(val))
                        break
        else:
            cur = None
    return found


def hypothesis(scalar: dict, record: str | None, row_id: tuple[str, str] | None = None) -> str:
    """One English template for every language, with the record's and nested row's printed identity when available:
    the model is cross-lingual (XNLI), and production does not know a document's language.
    shortcut: per-language templates (PROTOCOL.md §4) are a tuning alternative, not built."""
    names = [step for step in [scalar["name"], *scalar["path"]] if isinstance(step, str)]
    label = " ".join(names[-2:]).replace("_", " ")
    verb = "include" if scalar["path"] and isinstance(scalar["path"][-1], int) else "is"
    whose = f" of {record}" if record is not None and names[-1] != "record_id" else ""
    row_qual = f" ({row_id[0]} {row_id[1]})" if row_id is not None else ""
    return f"The {label}{whose}{row_qual} {verb} {spelled(scalar['scalar'])}."


def record_headings(values: list[dict], passages: dict) -> dict[tuple[int, int | None], str]:
    """Text of the `record_id` segment for each Catalog record or Article item."""
    headings: dict[tuple[int, int | None], str] = {}
    for value in values:
        if value["node"]["name"] == "record_id" and value["evidence"]:
            seg = value["evidence"][0]["producer"].get("segment")
            if seg in passages:
                headings[(value["path"][1], None)] = _passage_text(passages[seg])
        elif value["node"]["name"] == "items":
            for each in value["evidence"]:
                producer = each["producer"]
                path = producer.get("path") or []
                if len(path) == 5 and path[2] == "items" and path[4] == "record_id":
                    seg = producer.get("segment")
                    if seg in passages:
                        headings.setdefault((path[1], path[3]), _passage_text(passages[seg]))
    return headings


def identities(rows: list[dict]) -> dict:
    """The printed record ID of each record, and of each Article item, by (record, item position)."""
    found = {}
    for row in rows:
        if row["name"] == "record_id" and not row["path"]:
            found[(row["record"], None)] = spelled(row["scalar"])
        elif row["name"] == "items" and len(row["path"]) == 2 and row["path"][1] == "record_id":
            found[(row["record"], row["path"][0])] = spelled(row["scalar"])
    return found


def record_of(row: dict, ids: dict) -> str | None:
    if row["document_field"]:
        return None
    item = row["path"][0] if row["name"] == "items" and row["path"] else None
    return ids.get((row["record"], item))


def error_class(scalar: dict, truth: dict, misreadings: list[dict]) -> str | None:
    """`ocr`: the value is a misreading injected into the parse, copied; `record`: a wrong record, or another gold
    record's value of the same field; `content`; `evidence` alone. None for a correct scalar."""
    if not scalar["error"]:
        return None
    if not scalar["wrong"]:
        return "evidence"
    printed = canonical(spelled(scalar["scalar"]))
    field = tuple(step for step in scalar["field"].split("/"))
    own = json.loads(scalar["rid"]) if isinstance(scalar["rid"], str) and scalar["rid"].startswith('"') else None
    for each in misreadings:
        names = tuple(step for step in each["path"] if isinstance(step, str))
        if (each["misread"] and field[-len(names):] == names and canonical(each["misread"]) == printed
                and each["record_id"] == (None if scalar["document_field"] else own)):
            return "ocr"
    if "record" in scalar["causes"]:
        return "record"
    for item in truth["items"]:
        if own is None or item["record_id"] == own:  # an owner's own values elsewhere are a content error
            continue
        found = [item]
        for step in field[1:] if field[0] == "items" else field:
            found = [x for each in found for x in (each.get(step) if isinstance(each, dict) else None,)
                     for x in (x if isinstance(x, list) else [x]) if x is not None]
        if any(canonical(spelled(x)) == printed for x in found if not isinstance(x, dict | list)):
            return "record"
    return "content"


def token_doubts(dataset: Path, cell: Path, strategy: str) -> tuple[dict, bool]:
    """Doubt by (record, root path), Catalog document fields under record None; and whether the replay rebuilt the
    artifact exactly."""
    from experiments.extraction.replay_reference import stable

    tracer = Tracer(cell / "calls")
    artifact = replay(dataset, cell, tracer, tracer.article() if strategy == "article" else tracer.catalog())
    same = stable(artifact) == stable(read(cell / "artifact.json"))
    doubts = {(0, path): doubt for path, doubt in tracer.article_doubts().items()} if strategy == "article" \
        else tracer.catalog_doubts(artifact)
    return doubts, same, tracer.seconds


def population(dataset: Path, cell: Path) -> dict:
    started, artifact = read(cell / "started.json"), read(cell / "artifact.json")
    document = dataset / "documents" / started["cell"]["document"]
    truth, evidence = read(document / "truth.json"), load(document / "parse")
    passages = {p.id: p for p in evidence.passages}
    misreadings = read(document / "parse" / "misreadings.json") if (document / "parse/misreadings.json").exists() else []
    values = snapshot(cell)
    by_id = {value["id"]: value for value in values}
    strategy = artifact["strategy"]
    try:
        doubts, replayed, token_seconds = token_doubts(dataset, cell, strategy)
        failure = None if replayed else "replay_diverged"  # a different rebuild says nothing of the saved scalars
    except Exception as error:  # noqa: BLE001 -- a cell whose replay fails keeps its other signals
        doubts, replayed, token_seconds, failure = {}, False, None, f"replay_failed: {type(error).__name__}"
    order = {name: n for n, name in enumerate(node["name"] for node in started["request"]["schema"]["schemaNodes"])}
    population_ = sorted(labelled(truth, artifact, evidence, values, scalars(values)), key=lambda s: (
        not s["document_field"], s["record"], order.get(s["name"], len(order)),
        # list indices in numeric order; shortcut: nested keys sort by name, not schema order
        tuple((0, step, "") if isinstance(step, int) else (1, 0, step) for step in s["path"])))
    ids = identities(population_)
    headings = record_headings(values, passages)
    rows = []
    for scalar in population_:
        value = by_id[scalar["value"]]
        record = None if scalar["document_field"] and strategy == "catalog" else scalar["record"]
        token = {"doubt": None, "max_doubt": None, "reason": failure} if failure else \
            doubts.get((record, (scalar["name"], *scalar["path"])),
                       {"doubt": None, "max_doubt": None, "reason": "no_lineage"})
        item = scalar["path"][0] if scalar["name"] == "items" and scalar["path"] else None
        heading = None if scalar["document_field"] else headings.get((scalar["record"], item))
        row_premises = premises(value, scalar, passages, heading)
        rows.append({**scalar, "key": key_of(value, scalar), "full_path": [*value["path"], *scalar["path"]],
                     "cell": is_cell(scalar) and not value.get("disagreement"), **hints(value, scalar),
                     "class": error_class(scalar, truth, misreadings), "token": token["doubt"],
                     "token_margin": token.get("margin"), "token_max": token.get("max_doubt"), "token_reason": token["reason"], "premises": row_premises,
                     "hypothesis": hypothesis(scalar, record_of(scalar, ids), row_identity(value, scalar)),
                     "embedding_text": "query: " + spelled(scalar["scalar"]),
                     "embedding_evidence_text": ("query: " + row_premises[0]) if row_premises else None})
    return {"cell": cell.name, "document": started["cell"]["document"], "method": started["cell"]["method"],
            "strategy": strategy, "provider": started["cell"]["provider"], "spec": truth["spec"], "values": values, "excluded": excluded(values),
            "omissions": omissions(truth, artifact, evidence, values), "replayed_exactly": replayed,
            "token_seconds": token_seconds,
            "fieldOrder": [node["name"] for node in started["request"]["schema"]["schemaNodes"]], "scalars": rows}
