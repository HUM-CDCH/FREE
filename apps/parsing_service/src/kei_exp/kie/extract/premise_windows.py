"""Gather premises during ordinary bounded Article reads, then verify each top-level derived scalar."""
from __future__ import annotations

from kei_exp.kie.extract import derived
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.grounding import _Candidate, _location
from kei_exp.kie.extract.schema import json_schema, notes
from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_instruction, render_block
from kei_exp.kie.extract.stages import Issue
from kei_exp.kie.extract.token_lineage import CapturedAnswer, Reading


SELECT = """Read this source window and return the requested JSON object. For the derived fields, collect premises in this window.
Return a collection report for EVERY derived field. Use state "selected" and the integer block IDs of the relevant
passages, including partial facts, qualifications, contradictions and explicitly stated totals. A passage may help
even if the question cannot yet be answered. Use state "none" and an empty sources array when this window contains
no relevant passage. Use state "uncertain" and an empty sources array only when this window cannot be judged or more
than eight blocks are necessary. Never count the selected mentions or treat silence as evidence of absence.
Do not answer these fields or return a null report."""
REDUCE = """Answer the field from the selected source blocks. Identify the source IDs first. Use only the supplied
passages. Use scope local only when the cited passages establish a positive claim or explicitly state the requested
answer. A count of mentions, a negative inferred from silence, or any result requiring the omitted material is
out of scope. Return null for those questions and when the evidence is incomplete or contradictory."""


class PremiseWindows(ArchiveWindows):
    def __init__(self, evidence, schema, archive, fields, *, value_only_prompt=False, allow_long_literal=False):
        super().__init__(evidence, schema, archive, value_only_prompt=value_only_prompt,
                         allow_long_literal=allow_long_literal)
        self.derived = fields
        self.schema = schema
        self.premises = {}
        # The selection occupies the field in the transport. Leave it out of scalar validation and live values.
        self.nodes = [n for n in self.nodes if (n.name,) not in fields]
        self.system = "\n".join((SELECT, "Document: " + schema.record_description, "Derived fields:",
                                 *notes(list(fields.values()), include_undescribed=True)))
        if self.nodes:
            self.system += "\nOrdinary fields: read these values from this window and return null when absent.\n"
            self.system += "\n".join(notes(self.nodes, include_undescribed=True))
        if archive:
            self.system += "\n" + archive_instruction(
                self.spec,
                archive,
                cells=value_only_prompt and any(p.table for p in evidence.passages),
                value_only_prompt=value_only_prompt,
            )
        for node in fields.values():
            self.spec["properties"][node.name] = {"type": "object", "additionalProperties": False,
                "required": ["state", "sources"], "properties": {"state": {"type": "string", "enum": ["selected", "none", "uncertain"]},
                "sources": {"type": "array", "items": {"type": "integer"}, "maxItems": 8}}}

    def materialize(self, answer, group):
        root, issues = super().materialize(answer, group)
        offered = {self.tools.positions[p.id] + 1 for p in group.passages
                   if p.status == "ok" and p.text.strip() and p.id not in self.tools.furniture}
        accepted = {}
        for path, node in self.derived.items():
            reply = answer.get(node.name)
            root[node.name] = None
            state = reply.get("state") if isinstance(reply, dict) else None
            ids = reply.get("sources") if isinstance(reply, dict) else None
            if (state in ("selected", "none", "uncertain") and isinstance(ids, list) and len(ids) <= 8
                    and bool(ids) == (state == "selected") and all(type(i) is int and i in offered for i in ids)):
                accepted[path] = (state, list(dict.fromkeys(ids)))
            else:
                accepted[path] = ("invalid", [])
                issues.append(Issue("invalid_premise_selection", "invalid collection report or ID outside the source window",
                                    0, ("records", 0, *path)))
        self.premises[tuple(p.id for p in group.passages)] = accepted
        return root, issues

    def reports(self, path, groups):
        return [self.premises.get(tuple(p.id for p in group.passages), {}).get(path, ("failed", [])) for group in groups]

    def audit(self, groups):
        return {"version": 2, "mode": "windows", "trigger": "full_request_exceeds_budget", "fields": [
            {"path": ["records", 0, *path], "windows": [
                {"index": i, "state": state, "segments": [self.tools.passages[n-1].id for n in ids]}
                for i, (state, ids) in enumerate(self.reports(path, groups))]} for path in self.derived]}

    def finish(self, root, groups, chat, counters, calls, issues):
        links, waiting = [], False
        for path, node in self.derived.items():
            reports = self.reports(path, groups)
            if any(state not in ("selected", "none") for state, _ in reports):
                issues.append(Issue("derived_unavailable", "a source window failed or abstained from collecting premises",
                                    0, ("records", 0, *path)))
                continue
            ids = sorted({i for _, selected in reports for i in selected})
            if not ids:
                issues.append(Issue("derived_without_premises", "no source window identified supporting passages",
                                    0, ("records", 0, *path)))
                continue
            try:
                links.extend(self._answer(root, node, ids, chat, counters, calls, issues))
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return links

    def _answer(self, root, node, ids, chat, counters, calls, issues):
        path = (node.name,)
        issue_path = ("records", 0, *path)
        selected = {i: self.tools.passages[i-1] for i in ids}
        source = "\n".join(render_block(i, p) for i, p in selected.items())
        instruction = f"{REDUCE}\nRecord: {self.schema.record_description}\nField: {node.name}. {node.instruction_description or ''}"
        spec = json_schema([node])
        derived.with_premises(spec, {path: node})
        leaf = spec["properties"][node.name]
        properties = leaf["properties"]
        leaf["properties"] = {"sources": properties.pop("sources"), "scope": {"type": "string", "enum": ["local"]}, **properties}
        leaf["required"] = list(leaf["properties"])
        if node.calculation:
            instruction += f"\nDeclared calculation: {node.calculation}.\n" + derived.calculation.INSTRUCTION
        counter = counters["fields"]
        available = counter.context_tokens - counter.request_tokens(instruction, source, spec)
        if available < 512:
            issues.append(Issue("derived_premises_exceed_budget", "the collected passages exceed the synthesis budget", 0, issue_path))
            return []
        answer, attempts = complete(chat, stage="record", record=0, unit="premises:" + node.id,
                                    system=instruction, user=source, schema=spec, counter=counter,
                                    max_tokens=min(2048, available), minimum_reply_tokens=512, require_object=True, source_only=True)
        calls.extend(attempts)
        reply = answer.get(node.name) if attempts[-1].ok and isinstance(answer, dict) else None
        cited = reply.get("sources") if isinstance(reply, dict) else None
        if (not isinstance(cited, list) or not cited or any(type(i) is not int or i not in selected for i in cited)
                or reply.get("scope") != "local"):
            issues.append(Issue("derived_unsupported", "no locally supported answer using the collected passages", 0, issue_path))
            return []
        value = reply.get("value")
        if not node.calculation and type(value) in (bool, int, float):
            # A local excerpt cannot establish a global count or absence by enumerating the selected passages.
            printed = str(value).lower() if type(value) is bool else value
            if not any(_location(_Candidate(selected[i]), printed) for i in cited):
                issues.append(Issue("derived_unsupported", "the selected material does not explicitly print this scalar", 0, issue_path))
                return []
        # The independent check must see all collected premises, including contrary material the proposer did not cite.
        field_schema = self.schema.model_copy(update={"nodes": [node]})
        checked, links, _ = derived.checked_values({node.name: reply}, {path: node}, field_schema,
            self.tools, chat, counters["reasoning"], calls, issues, {}, collected=ids)
        if links:
            value = checked[node.name]
            if isinstance(value, str) and node.type in ("string", "verbatim-string") and node.allowed_values is None and value.startswith("@@"):
                value = value[1:]
            root[node.name] = value
            if isinstance(root, Reading) and isinstance(answer, CapturedAnswer) and not node.calculation:
                root.sources[path] = [answer.source((*path, "value"), value)]
        return links
