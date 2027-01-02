"""Independent PDF readings of derived leaves. Only FREE computes declared arithmetic."""
from __future__ import annotations

from dataclasses import dataclass, replace
from functools import cache

from kei_exp.kie.extract import calculation, derived
from kei_exp.kie.extract.schema import Schema, identity_key, reading_key
from kei_exp.kie.vision.ground import line_prints_number
from kei_exp.kie.vision.protocol import BoxLink, PageIndex, VisualLine


@dataclass(frozen=True)
class Premise:
    id: int
    page: PageIndex
    line: VisualLine

    @property
    def text(self):
        return self.line.text

    def link(self, path):
        return BoxLink(path, self.page.page, (self.page.norm_to_pt(self.line.bbox),), self.text,
                       self.page.word_source, "supporting", (self.line.line_id, self.line.line_id))


def fields(schema: Schema, catalog: bool):
    if not catalog:
        return derived.derived_fields([*schema.record_nodes, *schema.document_nodes])
    return {
        **{("records", 0, *k): v for k, v in derived.derived_fields(schema.record_nodes).items()},
        **{("document", *k): v for k, v in derived.derived_fields(schema.document_nodes).items()},
    }


def numbered_lines(doc, pages):
    """Use exactly the indexed lines printed in this request, in displayed page order."""
    lines = []
    for number in pages:
        page = doc.get_page(number)
        for line in page.indexed_lines():
            lines.append(Premise(len(lines) + 1, page, line))
    return lines


@dataclass(frozen=True)
class Synthesis:
    schema: Schema
    lines: tuple[Premise, ...]

    @property
    def pages(self):
        return tuple(dict.fromkeys(item.page.page for item in self.lines))


def collect(selected, data, names, lines, *, continuation):
    """Replace collection reports with nulls. A missing, foreign or uncertain report vetoes that field."""
    for name in names:
        reply = data.get(name)
        if continuation and reply is None:
            continue
        data[name] = None
        state, ids = derived.selection(reply, range(1, len(lines) + 1))
        if state in ("uncertain", "invalid"):
            selected[name] = None
        found = selected.setdefault(name, {})
        if found is not None:
            for i in ids:
                item = lines[i - 1]
                found[item.page.page, item.line.line_id] = item


def syntheses(schema, selected, issues):
    """Ask about fields with the same premises together. Never discard contrary material to make a call fit."""
    groups = {}
    for node in schema.nodes:
        if node.name not in selected:
            continue
        found = selected[node.name]
        if not found or len({p for p, _ in found}) > 4:
            code = ("derived_unavailable" if found is None else
                    "derived_premises_exceed_budget" if found else "derived_without_premises")
            issues.append({"code": code, "path": [node.name]})
            continue
        group = tuple(sorted(found))
        nodes, lines = groups.setdefault(group, ([], found))
        nodes.append(node)
    for group, (nodes, found) in groups.items():
        lines = tuple(replace(found[key], id=i) for i, key in enumerate(group, 1))
        yield Synthesis(schema.model_copy(update={"nodes": nodes}), lines)


def value_at(value, path):
    for key in path:
        if isinstance(value, dict) and isinstance(key, str):
            value = value.get(key)
        elif isinstance(value, list) and isinstance(key, int) and key < len(value):
            value = value[key]
        else:
            return None
    return value


def _read(node, answer, lines, local):
    if not isinstance(answer, dict):
        raise ValueError("missing derived answer")
    ids = answer.get("sources")
    if not isinstance(ids, list) or not ids or not all(type(i) is int and 1 <= i <= len(lines) for i in ids):
        raise ValueError("missing or foreign premises")
    ids = sorted(set(ids))
    if local and answer.get("scope") != "local":
        raise ValueError("the selection cannot establish global claims")
    if node.calculation:
        operands = calculation.select_from_passages(answer, ids, lines)
        if set(ids) != {answer["left"]["source"], answer["right"]["source"]}:
            raise ValueError("unrelated operand citation")
        return calculation.evaluate(node.calculation, operands, node.type), operands, ids
    value = answer.get("value")
    if local and node.type in ("integer", "number"):
        # Counting selected mentions cannot establish a total. A printing may span words.
        if not any(line_prints_number(value, lines[i - 1].page, lines[i - 1].line) for i in ids):
            raise ValueError("unprinted value")
    return value, None, ids


def candidates(raw, checked_fields):
    """Return concrete paths, including array ordinals. Do not spend a verification on all-null replies."""
    proposals = {}

    def collect(path, _dest, node, value):
        if value is not None:
            proposals[path] = (node, value)

    derived.project(raw, checked_fields, collect, keep_positions=True)
    return proposals


def settle(raw, second, checked_fields, lines, *, schema: Schema, local=False):
    """Repeat the question blind. A verifier never supplies new data or ordinary literal Evidence."""
    links, refused = [], []
    original = derived.without_derived(raw, checked_fields, keep_positions=True)
    independent = derived.without_derived(second, checked_fields, keep_positions=True)
    root = {"children": [node.model_dump(by_alias=True, exclude_none=True) for node in schema.nodes]}
    catalog = schema.record_scope == "records"
    identity = schema.identity_node if catalog else None

    @cache
    def same_item(path):
        # Compare the outermost item once, including the order of its nested
        # lists and the other fields that distinguish repeated record IDs.
        first, other = value_at(original, path), value_at(independent, path)
        if identity and path[0] == "records":
            if not isinstance(first, dict) or identity_key(first.get(identity.name)) is None:
                return False
        spec = root
        for name in path[int(catalog):-1]:
            spec = next(child for child in spec["children"] if child["name"] == name)
        return reading_key(first, spec) == reading_key(other, spec)

    def verify(path, _dest, node, answer):
        if answer is None:
            return None
        try:
            for index, key in enumerate(path):
                if type(key) is int:
                    if not same_item(path[:index + 1]):
                        raise ValueError("different item")
                    break
            value, operands, ids = _read(node, answer, lines, local)
            other, selected, citations = _read(node, value_at(second, path), lines, local)
            if value is None or not (set(ids) <= set(citations) or set(citations) <= set(ids)):
                raise ValueError("unrelated readings")
            # One reader may include an extra heading. Retain the common, independently sufficient set.
            if len(citations) < len(ids):
                ids = citations
            if operands != selected and not (node.calculation in ("sum", "product") and operands == selected[::-1]):
                raise ValueError("different operand selections")
            if reading_key(value, node) != reading_key(other, node):
                raise ValueError("different answers")
        except (ValueError, ArithmeticError):
            refused.append(path)
            return None
        links.extend(lines[i - 1].link(path) for i in ids)
        return value

    values = derived.project(raw, checked_fields, verify, keep_positions=True)
    if raw.get("records") == []:
        values["records"] = []
    return values, links, refused
