"""One error label per original scalar of the snapshot, from the benchmark's own evaluator.

An error (design_draft.md, «piano statistico») is wrong content, a wrong record, or no linked Evidence that supports
the value; a wrong scalar counts once and keeps every cause. The evaluator aligns whole same-ID copies, so a surplus
copy and an extra record are errors even where their text is printed elsewhere. Links the evaluator finds ambiguous
go to the author's adjudication list instead of being decided here.
"""
from __future__ import annotations

from experiments.synthetic_pdf.evaluate import METADATA, canonical, claim_verdicts, similarity

MATCHING = 0.5  # a loose record is a gold record's when it matches at least this share of what that record matches of itself


def _fields(record) -> dict:
    return {k: v for k, v in record.items() if k not in METADATA} if isinstance(record, dict) else {}


def _align(truth: dict, artifact: dict) -> tuple[dict, dict, set[int]]:
    """Align loose or colliding records to unclaimed gold records by content, returning `(aligned, original, disputed)`."""
    gold = {item["record_id"]: {k: v for k, v in item.items() if k not in METADATA and k != "record_id"}
            for item in truth["items"]}
    article = artifact["strategy"] == "article"
    records = [dict(each) for each in (artifact["records"][0].get("items") or [] if article else artifact["records"])]
    identities = truth["array_identities"]
    itself = {rid: similarity(wanted, wanted, identities) for rid, wanted in gold.items()}
    claimants: dict[str, list[int]] = {}
    own_score: dict[int, int] = {}
    loose: list[int] = []
    for n, each in enumerate(records):
        rid = each.get("record_id")
        if rid in gold:
            claimants.setdefault(rid, []).append(n)
            own_score[n] = similarity(_fields(each), gold[rid], identities)
        else:
            loose.append(n)
    anchored: set[int] = set()
    for rid, indices in claimants.items():
        best_own = max(own_score[n] for n in indices)
        if best_own >= MATCHING * itself[rid]:
            for n in indices:
                if own_score[n] == best_own:
                    anchored.add(n)
                else:
                    loose.append(n)
        else:
            loose.extend(indices)
    claimed = {records[n]["record_id"] for n in anchored}
    disputed: set[int] = set()
    best: dict[int, tuple[int, str]] = {}
    for n in loose:
        each = records[n]
        scores = sorted(((similarity(_fields(each), wanted, identities), rid) for rid, wanted in gold.items()),
                        reverse=True)
        top, rid = scores[0] if scores else (0, None)
        if rid is None or top < MATCHING * itself[rid]:
            continue
        tied = len(scores) > 1 and scores[1][0] == top
        own_rid = each.get("record_id")
        if own_rid in gold and top <= own_score[n]:
            continue
        if rid in claimed or tied:
            if own_rid != rid:
                disputed.add(n)
            continue
        best[n] = (top, rid)
    original: dict[int, str | None] = {}
    for n, (top, rid) in best.items():
        rivals = [score for m, (score, other) in best.items() if other == rid and m != n]
        if all(score < top for score in rivals):
            original[n] = records[n].get("record_id")
            records[n]["record_id"] = rid
        else:
            disputed.add(n)
    for n in loose:
        if n not in original and records[n].get("record_id") in gold:
            top = max((similarity(_fields(records[n]), wanted, identities) for wanted in gold.values()), default=0)
            if top > 0:
                disputed.add(n)
    if article:
        root = {**artifact["records"][0], "items": records}
        return {**artifact, "records": [root, *artifact["records"][1:]]}, original, disputed
    return {**artifact, "records": records}, original, disputed


def realigned(truth: dict, artifact: dict) -> tuple[dict, dict]:
    """The artifact with each record whose ID is missing, names no gold record, or collides with a better-matching
    claimant given the ID of the unclaimed gold record its other values match best, and the original IDs by position.
    Ties and weak matches stay unaligned."""
    aligned, original, _ = _align(truth, artifact)
    return aligned, original


def overlaid(artifact: dict, values: list[dict]) -> dict:
    """The artifact with its records replaced by the published values, at their original positions: Catalog
    proposals promoted to saved scalars are then predictions too. Document fields go on every Catalog record, as the
    artifact repeats them."""
    count = len(artifact.get("records", []))
    records, document = [{} for _ in range(count)], {}
    for value in values:
        if value["processing"] != "saved":
            continue
        if value["node"].get("valueSource") is not None:
            document[value["node"]["name"]] = value["modelValue"]
        else:
            records[value["path"][1]][value["node"]["name"]] = value["modelValue"]
    if artifact["strategy"] == "catalog":
        records = [{**record, **document} for record in records]
    return {**artifact, "records": records}


def omissions(truth: dict, artifact: dict, evidence, values: list[dict]) -> dict:
    """Gold scalars and records omitted from the overlaid snapshot, reported outside ranking recall."""
    aligned, _, _ = _align(truth, overlaid(artifact, values))
    claims = claim_verdicts(truth, aligned, evidence)
    gold_keys = set(claims["gold_claims"])
    actual_keys = set(claims["actual"]["fields"]) | set(claims["actual"]["metadata"])
    gold_missing = gold_keys - actual_keys
    wrong_value_gold = gold_keys - claims["matching_claims"] - gold_missing
    return {
        "gold_scalars": len(gold_keys),
        "missing_gold_scalars": len(gold_missing),
        "wrong_value_gold_scalars": len(wrong_value_gold),
        "gold_records": len(claims["gold"]["ids"]),
        "missing_gold_records": len(set(claims["gold"]["ids"]) - set(claims["actual"]["ids"])),
    }


def labelled(truth: dict, artifact: dict, evidence, values: list[dict], population: list[dict]) -> list[dict]:
    """`population` (snapshot.scalars) with `error`, its `causes`, `wrong` (content or record), `ambiguous`, and
    `ownership_disputed`."""
    aligned, original, disputed = _align(truth, overlaid(artifact, values))
    claims = claim_verdicts(truth, aligned, evidence)
    paths, gold = claims["actual"]["paths"], claims["gold"]
    article = artifact["strategy"] == "article"
    result = []
    for scalar in population:
        causes, ambiguous, rid = [], False, None
        position = (scalar["path"][0] if article and scalar["name"] == "items" and scalar["path"] else
                    None if article or scalar["document_field"] else scalar["record"])  # a document value has no record
        if scalar["document_field"] and artifact["strategy"] == "catalog":
            # One document value however many records repeat it; its publication carries no Evidence links.
            if canonical(scalar["scalar"]) != canonical(truth["metadata"].get(scalar["name"])):
                causes.append("content")
            causes.append("evidence")
        else:
            key = paths.get(("records", scalar["record"], scalar["name"], *scalar["path"]))
            if key is None:
                raise ValueError(f"scalar has no evaluator path: {scalar}")
            rid = key[1] if key[0] == "item" else None
            if key not in claims["matching_claims"]:
                owned = key[0] == "item" and (key[1] not in gold["ids"] or key[2] != 0)
                causes.append("record" if owned else "content")
            if key not in claims["supported"]:
                causes.append("evidence")
            ambiguous = key in claims["ambiguous_keys"]
            field = scalar["path"][1:] if article else [scalar["name"], *scalar["path"]]
            if position in original and field == ["record_id"] and "content" not in causes:
                causes.insert(0, "content")  # the ID itself, misread or another's, is the one wrong value
        result.append({**scalar, "error": bool(causes), "causes": causes, "rid": rid,
                       "wrong": bool({"content", "record"} & set(causes)), "ambiguous": ambiguous,
                       "realigned": position in original if position is not None else False,
                       "ownership_disputed": position in disputed if position is not None else False})
    return result
