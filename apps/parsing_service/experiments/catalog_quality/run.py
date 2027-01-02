"""Execute the vision reader with scripted replies or a single explicitly selected local endpoint."""

import json
import os
from collections import Counter
from dataclasses import dataclass
from http.client import HTTPConnection

from kei_exp.kie import local_ocr
from kei_exp.kie.vision import CallSpec, DocumentIndex, ModelReply, VisionOptions, index_pdf, run_vision
from kei_exp.kie.vision.reply import checkpoint_text, echoes_image

from . import cases
from .score import report, score


@dataclass(frozen=True)
class LocalServer:
    port: int
    model: str
    prompt_only: bool = False
    single_page: bool = False

    def __post_init__(self):
        if type(self.port) is not int or not 1 <= self.port <= 65535 or not self.model or not self.model.strip():
            raise ValueError("provide a loopback port and model together")

    def complete(self, doc: DocumentIndex, spec: CallSpec):
        from kei_exp.kie.extract.llm import CompatibleChat

        images = doc.verified_images(spec.image_refs)
        chat = CompatibleChat(model=self.model, context_tokens=VisionOptions().context_tokens)
        body = chat.request_body(system=spec.system, user=spec.user, schema=spec.response_schema,
                                 max_tokens=spec.max_tokens, images=images)
        if self.prompt_only:
            body.pop("response_format", None)
        # No URL input, environment proxies, redirects, automatic retries or ambient credentials.
        conn = HTTPConnection("127.0.0.1", self.port, timeout=1200)
        try:
            conn.request("POST", "/v1/chat/completions", json.dumps(body), {"Content-Type": "application/json"})
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError("loopback request failed")
            reply = json.loads(response.read(4 << 20))
        finally:
            conn.close()
        choice = reply["choices"][0]
        text, finish = choice["message"]["content"], choice["finish_reason"]
        # Never score a partial row from a response the worker would reject as a whole.
        if isinstance(text, str) and not echoes_image(text, images):
            accepted = checkpoint_text(text, finish, spec.stage, spec.response_schema, len(spec.pages), spec.reply_policy)
            if accepted is not None:
                return ModelReply(accepted, finish)
        return ModelReply("", error="invalid vision reply")


def extract(case, server=None, *, ocr: bool = False):
    doc = index_pdf(case.pdf, ocr_words=ocr)
    if ocr and doc.ocr_failed:
        raise ValueError("local OCR failed")
    if ocr and any(page.mode == "scanned_or_broken" and not page.words for page in doc.pages):
        raise ValueError("the scan fixture has no OCR words")
    if doc.error or doc.num_pages != case.pages:
        raise ValueError("unreadable synthetic fixture")
    script = iter(case.replies)

    def complete(spec):
        if server:
            return server.complete(doc, spec)
        pages, stage, reply = next(script)
        if (spec.pages, spec.stage) != (pages, stage):
            raise ValueError("unexpected replay window")
        return reply

    options = VisionOptions() if server else VisionOptions(max_pages_per_window=case.window_size)
    if server and server.single_page:
        options = VisionOptions(max_pages_per_window=1)
    done = run_vision(doc, case.schema, complete, options)
    if not server and next(script, None) is not None:
        raise ValueError("replay calls left over")
    return done


def benchmark(suite="all", server=None, *, ocr: bool = False):
    if type(ocr) is not bool:
        raise ValueError("ocr must be a boolean")
    output = {"mode": "loopback_model" if server else "scripted_replay"}
    if server:
        output["max_pages_per_window"] = 1 if server.single_page else VisionOptions().max_pages_per_window
        output["prompt_only"] = server.prompt_only
    if ocr:
        if os.getenv("FREE_DESKTOP") == "1" or not local_ocr.available():
            raise ValueError("requested local OCR is unavailable")
        output["ocr"] = "rapidocr"
    groups = {"core": cases.core, "fragments": cases.fragments, "dense": cases.dense, "numeric": cases.numeric}
    if not server and suite == "all":
        groups["partial"] = cases.partial
    if suite in ("all", "reference"):
        fixtures = list(cases.reference())
        historical = Counter()
        for case, records, document in fixtures:
            historical.update(score(case, records, document))
        output["legacy_export"] = report(historical)
        groups["reference"] = lambda: (case for case, _, _ in fixtures)
    for name, generate in groups.items():
        if suite in ("all", name):
            total = Counter()
            for case in generate():
                done = extract(case, server, ocr=ocr)
                total.update(score(case, done.records, done.document_values, done))
            output[name] = report(total)
    return output
