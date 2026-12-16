"""Rebuild one native reading from the source and its committed model replies."""
import json
import sys
from dataclasses import replace
from pathlib import Path

from jsonschema import Draft202012Validator

from kei_exp.kie.extract import llm, retained
from kei_exp.kie.extract.calls import TRUNCATED_REPLY, Call
from kei_exp.kie.extract.codex import CodexCounter
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall, canonical, digest
from kei_exp.kie.extract.models import Router, supports_source_batch
from kei_exp.kie.extract.run import ExtractRequest, dispatch
from kei_exp.kie.extract.tokens import TokenCounter
from kei_exp.kie.passages import project
from kei_exp.pagefile import load_result


class Offline(llm.OpenAIChat):
    def complete(self, **kwargs):
        raise RuntimeError("Only captured calls may run")


class Budget(TokenCounter):
    """Reserve one token per UTF-8 byte plus message framing, entirely offline."""
    upper_bound = True

    def request_tokens(self, system, user, schema=None):
        return 256 + len(canonical([system, user, schema]).encode())


class Publication:
    """The native retained producer writes into this round, never into the desktop archive."""

    def __init__(self, inputs):
        self.attempt = inputs["selectionId"]
        self.state = {
            "source": {"sourceRevisionId": inputs["sourceRevisionId"], "generation": inputs["generation"]},
            "selection": {"id": self.attempt, "schemaTree": inputs["schema"],
                          "schemaRevisionId": inputs["schemaRevisionId"]},
            "generation": 1,
        }
        self.values = {}
        self.coverage = {
            "sourceGeneration": inputs["generation"], "recordScope": inputs["schema"]["recordScope"],
            "completedScopes": {}, "completedDocumentFields": {}, "incompletePages": inputs["incompletePages"],
        }

    def call(self, operation, *args):
        if operation == "historical_coverage":
            return {}
        if operation == "read_latest_snapshot":
            return {"values": list(self.values.values()), "coverage": self.coverage}
        if operation == "stage_review_tokens":
            return None
        if operation == "publish_plan":
            units = args[-1]["units"]
            if units and self.coverage["recordScope"] == "records":
                self.state["recordScopes"] = {str(u["ordinal"]): u["scope"] for u in units}
            return units
        if operation != "publish_snapshot":
            raise ValueError("unexpected_publication")
        _, _, values, coverage = args
        if "finalizedAttempt" in coverage:
            self.values.clear()
        for value in values:
            self.values[value["id"]] = value
        for key in ("completedScopes", "completedDocumentFields"):
            self.coverage[key].update(coverage[key])

    def snapshot(self, result):
        complete = result is not None and retained.processing_complete(result) and not self.coverage["incompletePages"]
        if result is not None:
            retained.publish_final(self, result)
            self.coverage["diagnostics"] = {k: result[k] for k in ("strategy", "issues", "proposed") if k in result}
        self.coverage.update(processingComplete=complete, incomplete=not complete)
        values = list(self.values.values())
        scopes = self.state.get("recordScopes", {})
        if self.coverage["recordScope"] == "document" and (values or result is not None):
            scopes = {"0": "document"}
        records = [{} for _ in scopes]
        for value in values:
            _, index, name = value["path"]
            targets = records if value["node"].get("valueSource") else [records[index]]
            for record in targets:
                record[name] = value["modelValue"]
        return {"values": values, "records": records, "recordScopes": scopes, "coverage": self.coverage}


class Replay(CapturePlanner):
    def __init__(self, inputs, source_digest, answered):
        super().__init__(Publication(inputs))
        self.binding = digest([inputs, source_digest])
        self.answered = answered
        self.rejected = set()
        self.truncated = []
        self.budget = (CodexCounter(inputs["model"], inputs["contextTokens"])
                       if inputs["target"]["provider"] == "codex-cli" else
                       Budget("desktop-json-bytes-v1", inputs["model"], inputs["contextTokens"]))

    def complete(self, chat, *, stage, record, system, user, schema, max_tokens=None, counter=None,
                 minimum_reply_tokens=None, unit=None, page=None, source_only=False):
        counter = counter or self.budget
        counted = counter.request_tokens(system, user, schema)
        available = counter.context_tokens - counted
        limit = min(chat.max_tokens, max_tokens or chat.max_tokens)
        if available < min(limit, minimum_reply_tokens or limit):
            raise ValueError("context_exceeded")
        request = {"stage": stage, "system": system, "user": user, "schema": schema, "max_tokens": min(limit, available)}
        key = digest([self.binding, record if unit is None else unit, source_only, request])
        if key in self.answered:
            reply = self.answered[key]
            try:
                if not isinstance(reply, dict):
                    raise TypeError()
                used, sent = reply["inputTokens"], reply["outputTokens"]
                if (type(used) is not int or not 0 <= used <= counter.context_tokens - request["max_tokens"]
                        or type(sent) is not int or not 0 <= sent <= request["max_tokens"]):
                    raise ValueError()
                finish = reply.get("finish")
                if finish == "length":
                    if reply.get("text") != "":
                        raise ValueError()
                    sig = (stage, record, used, sent, counted, counter.context_tokens, request["max_tokens"])
                    self.truncated.append((key, sig))
                    return None, [Call(stage, record, used, sent, 0, "length", False, TRUNCATED_REPLY,
                                       counted, counter.context_tokens, request["max_tokens"])]
                if finish is not None:
                    raise ValueError()
                parsed = llm.parse_json(reply["text"])
                if not Draft202012Validator(schema).is_valid(parsed):
                    raise ValueError()
            except (KeyError, TypeError, ValueError, RecursionError):
                # Leave this call pending so the native reader can still publish its peers.
                self.rejected.add(key)
            else:
                return parsed, [Call(stage, record, used, sent, 0, "stop", True, None, counted, counter.context_tokens,
                                     request["max_tokens"])]
        self.pending[key] = {"key": key, **request}
        raise NeedsCall()


def step(inputs: dict, directory: Path, answered: dict, pdf: Path | None = None, fresh=()) -> dict:
    limit, context = inputs["maxTokens"], inputs["contextTokens"]
    if type(limit) is not int or type(context) is not int or not 0 < limit < context:
        raise ValueError("invalid_budget")
    request = ExtractRequest(schema=inputs["schema"], options=inputs["options"])
    if not request.schema_.record_scope or request.options.strategy.upper() != inputs["strategy"]:
        raise ValueError("record_scope_mismatch")
    article, catalog = request.options.article, request.options.unified
    if ((article and (not supports_source_batch(article) or article.reading != "source_spans"
                      or article.document_overflow != "batches"
                      or article.batches_version not in (None, 2)))
            or (catalog and catalog.entry_version not in (12, 13))):
        raise ValueError("unsupported_reader")
    loaded = load_result(directory / "result", source_sha256=inputs["sourceSha256"])
    manifest = loaded.manifest
    missing = sorted(page for page, data in manifest.pages.items() if not data.complete)
    if (manifest.generation != inputs["generation"] or inputs["sourceDigest"] != manifest.digest
            or missing != inputs["incompletePages"] or any(type(n) is not int for n in inputs["incompletePages"])
            or len(loaded.pages) != manifest.page_count or (manifest.status == "success") != (not missing)):
        raise ValueError("stale_source")
    replay = Replay(inputs, manifest.digest, answered)
    evidence = replace(project(directory, loaded), source_name=inputs["sourceName"])
    chat = Offline(url="", model=inputs["model"], max_tokens=limit)
    router = Router(chat, chat, runtime=replay)
    try:
        result = dispatch(None, evidence, request, router,
                          counter=dict.fromkeys(router.models, replay.budget))
    except NeedsCall:
        if not replay.pending:
            raise ValueError("missing_call") from None
        result = None
    if replay.rejected and (not replay.rejected.issubset(fresh) or len(replay.rejected) == len(fresh)):
        raise ValueError("invalid_answer")
    if result is not None and pdf is not None:
        from kei_exp.kie.extract.value_mark import place_links
        place_links(result.get("evidence", []), evidence.passages, pdf)
    unrecovered = []
    if result is not None and not retained.processing_complete(result) and replay.truncated:
        seen_counts: dict[tuple, int] = {}
        for _, sig in replay.truncated:
            seen_counts[sig] = seen_counts.get(sig, 0) + 1
        recovered_counts: dict[tuple, int] = {}
        for call in result.get("calls", ()):
            if call.get("finish") == "length" and not call.get("ok") and call.get("recovered"):
                sig = (call.get("stage"), call.get("record"), call.get("input_tokens"),
                       call.get("output_tokens"), call.get("counted_input_tokens"),
                       call.get("context_tokens"), call.get("max_output_tokens"))
                recovered_counts[sig] = recovered_counts.get(sig, 0) + 1
        for key, sig in replay.truncated:
            if recovered_counts.get(sig, 0) < seen_counts[sig] and key not in unrecovered:
                unrecovered.append(key)
    return {"pending": list(replay.pending.values()), "done": result is not None,
            "rejected": sorted(replay.rejected),
            "truncated": unrecovered,
            "snapshot": replay.lease.snapshot(result)}

if __name__ == "__main__":
    # One short-lived pipe per attempt. The caller owns all provider I/O and commits.
    try:
        job = json.loads(sys.stdin.buffer.readline())
        inputs = job["inputs"]
        settings = inputs["target"]
        inputs.update(maxTokens=settings["maxTokens"], contextTokens=settings["contextTokens"])
        answers = job["answers"]
        replies = {}
        while True:
            state = step(inputs, Path(job["directory"]), answers, Path(job["pdf"]), replies)
            print(json.dumps(state, allow_nan=False, separators=(",", ":")), flush=True)
            line = sys.stdin.buffer.readline()
            if not line or state["done"]:
                break
            replies = json.loads(line)
            if not replies or not replies.keys() <= {p["key"] for p in state["pending"]}:
                raise ValueError("unexpected_reply")
            answers.update(replies)
    except Exception as error:
        allowed = {"invalid_answer", "invalid_budget", "context_exceeded", "stale_source"}
        print(json.dumps({"error": str(error) if str(error) in allowed else "reader_failed"}), flush=True)
        sys.exit(1)
