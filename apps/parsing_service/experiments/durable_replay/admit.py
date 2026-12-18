"""Prepare one synthetic source in evaluation Studio, admit it, or wait for its extraction.

Run prepare while the evaluation worker is serving conversions. Admission is a separate
command so the capture operator can hold the worker and save the pre-publication rows.
The state file is scratch data. Login cookies live only in the invoking process.
"""

import argparse
import hashlib
import http.cookiejar
import ipaddress
import json
import re
import socket
import ssl
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import (
    HTTPCookieProcessor, HTTPRedirectHandler, HTTPSHandler, Request, build_opener,
)


def loopback(host):
    return all(ipaddress.ip_address(address[4][0]).is_loopback for address in socket.getaddrinfo(host, None))


class MockLoginRedirects(HTTPRedirectHandler):
    def __init__(self, base):
        self.base = base
        self.visited_mock = False

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        studio_host = urlsplit(self.base).hostname
        if (target.path == "/dev/authorize" and target.hostname
                and (target.hostname == studio_host or (loopback(target.hostname) and loopback(studio_host)))):
            self.visited_mock = True
        elif not newurl.startswith(self.base + "/"):
            raise ValueError("Login left the evaluation Studio and its mock OIDC flow")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class Studio:
    def __init__(self, base, insecure_loopback):
        self.base = base.rstrip("/")
        location = urlsplit(self.base)
        if location.scheme != "https" or not location.netloc:
            raise ValueError("--base must be an evaluation Studio HTTPS URL including its base path")
        self.origin = f"{location.scheme}://{location.netloc}"
        context = ssl.create_default_context()
        if insecure_loopback:
            if not loopback(location.hostname):
                raise ValueError("--insecure-loopback requires a loopback Studio URL")
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        redirects = MockLoginRedirects(self.base)
        self.client = build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()), redirects,
                                   HTTPSHandler(context=context))
        with self.client.open(self.base + "/auth/login?fragmentCaptured=1&returnTo=%2F", timeout=60):
            pass
        if not redirects.visited_mock:
            raise ValueError("Login did not use the evaluation mock OIDC provider")
        session = self.api("/auth/session")
        if not session.get("authenticated"):
            raise ValueError("Mock login did not establish an authenticated Studio session")
        self.owner = str(uuid.UUID(session["account"]["id"]))

    def api(self, path, body=None, content_type="application/json"):
        headers = {}
        if body is not None:
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
            headers = {"Origin": self.origin, "Content-Type": content_type}
        request = Request(self.base + "/api" + path, data=body, headers=headers)
        try:
            with self.client.open(request, timeout=90) as response:
                return json.load(response)
        except HTTPError as error:
            try:
                reason = json.load(error).get("error", {}).get("code")
            except (AttributeError, ValueError):
                reason = None
            raise ValueError(f"{request.get_method()} {path.split('?')[0]} returned HTTP {error.code} "
                             f"({reason or 'no code'})") from None


def save(path, state):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def poll(description, read, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = read()
        if result is not None:
            return result
        time.sleep(2)
    raise ValueError(f"Timed out waiting for {description}")


def prepare(studio, args):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", args.case):
        raise ValueError("--case must be a short lowercase fixture identifier")
    pdf = args.pdf.read_bytes()
    digest = hashlib.sha256(pdf).hexdigest()
    definition = json.loads(args.schema.read_text())
    if "schemas" in definition:
        definition = definition["schemas"][args.strategy.lower()]
    if definition.get("recordScope") != {"ARTICLE": "document", "CATALOG": "records"}[args.strategy]:
        raise ValueError("Schema scope does not match strategy")
    if args.method:
        method = json.loads(args.method.read_text())
    else:
        config = studio.api("/model_config")["config"]
        preferences = config["extractionSettings"]
        if args.strategy == "ARTICLE":
            article = dict(preferences.get("article") or {"grounding_overflow": "windows"})
            article["document_overflow"] = "batches"
            if (article.get("context", "full") == "full" and article.get("grounding", "semantic") == "semantic"
                    and not any(article.get(key) for key in ("rendering", "grouping", "evidence_policy"))):
                article["reading"] = "source_spans"
                article["batches_version"] = 2
                article["row_blocks"] = "auto"
            else:
                article.pop("reading", None)
                article.pop("batches_version", None)
                article.pop("row_blocks", None)
            settings = {"article": article}
        else:
            settings = {"unified": {"defaults": 12, **preferences.get("catalog", {}).get("unified", {}), "entry_version": 13}}
        models = {key: value for key, value in config["extractionModels"].items() if value}
        method = {"models": models or None, "settings": settings}
    state = json.loads(args.state.read_text()) if args.state.exists() else None
    extraction = args.id or (uuid.UUID(state["extraction"]) if state is not None else uuid.uuid4())
    pins = {"case": args.case, "source_hash": digest, "owner": studio.owner,
            "schema_hash": hashlib.sha256(json.dumps(definition, sort_keys=True).encode()).hexdigest(),
            "strategy": args.strategy, "method": method, "extraction": str(extraction),
            "require_ocr": args.require_ocr}
    if state is None:
        state = pins
        save(args.state, state)
    elif any(state.get(key) != value for key, value in pins.items()):
        raise ValueError("The saved preparation belongs to different inputs or a different mock account")
    if "project" not in state:
        created = studio.api("/project-contexts", {"name": "M0 " + args.case})
        state["project"] = created["projectContext"]["projectContextId"]
        save(args.state, state)
    project = f"/project-contexts/{state['project']}"
    if "schema" not in state:
        revision = studio.api("/schema-revisions", {**definition, "projectContextId": state["project"]})
        state["schema"] = revision["revision"]["schemaRevisionId"]
        save(args.state, state)
    if "workflow" not in state and "document" not in state:
        boundary = uuid.uuid4().hex
        header = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{args.case}.pdf"\r\n'
                  'Content-Type: application/pdf\r\n\r\n').encode()
        upload = studio.api(project + "/source-documents", header + pdf + f"\r\n--{boundary}--\r\n".encode(),
                            f"multipart/form-data; boundary={boundary}")
        if "workflowId" in upload:
            state["workflow"] = upload["workflowId"]
        else:
            state["document"] = upload["sourceDocumentId"]
        save(args.state, state)
    if "document" not in state:
        def ingestion():
            results = studio.api(project + "/source-ingestions?workflowId=" + quote(state["workflow"], safe=""))
            for row in results["ingestions"]:
                if row["workflowId"] == state["workflow"]:
                    if row["status"] == "succeeded":
                        return row["sourceDocumentId"]
                    if row["status"] in {"failed", "cancelled"}:
                        raise ValueError(f"Fixture ingestion {row['status']}")
            return None
        state["document"] = poll("synthetic PDF ingestion", ingestion, args.timeout)
        save(args.state, state)
    reopened = studio.api(f"{project}/source-documents/{state['document']}/reopen")
    representation = reopened["sourceRepresentation"]
    parsed_url = representation["resources"]["parsedDocumentUrl"]
    if not parsed_url.startswith(f"/api{project}/source-representations/"):
        raise ValueError("Unexpected resource path for the prepared synthetic project")
    parsed = studio.api(parsed_url.removeprefix("/api"))
    if parsed["document"]["content_sha256"] != digest:
        raise ValueError("Published source hash differs from the input PDF")
    text_layer = parsed["document"]["input_profile"]["has_text_layer"]
    if text_layer is None or text_layer == args.require_ocr:
        raise ValueError("Published representation used a different transcription path")
    state["revision"] = representation["sourceRepresentationId"]
    state["preprocess"] = parsed["preprocessing"]["preprocess_id"]
    save(args.state, state)
    return "prepared"


def extraction_command(studio, args):
    state = json.loads(args.state.read_text())
    if studio.owner != state["owner"]:
        raise ValueError("Signed-in mock account differs from the preparation")
    id_ = state["extraction"]
    if args.command == "admit":
        admitted = studio.api("/extractions", {
            "id": id_, "sourceRepresentationRevisionId": state["revision"],
            "schemaRevisionId": state["schema"], "strategy": state["strategy"], "method": state["method"],
        })
        if admitted["extractionId"] != id_:
            raise ValueError("Studio returned a different extraction identity")
        return "admitted"

    def status():
        result = studio.api(f"/extractions/{id_}")["extraction"]["executionStatus"]
        if result in {"PAUSED", "FAILED", "STOPPED"}:
            raise ValueError(f"Fixture extraction {id_} ended in {result}")
        return result if result == "COMPLETED" else None
    return poll("durable extraction", status, args.timeout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--insecure-loopback", action="store_true", help="Accept the evaluation development certificate")
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("prepare")
    setup.add_argument("--case", required=True)
    setup.add_argument("--pdf", type=Path, required=True)
    setup.add_argument("--schema", type=Path, required=True, help="Scoped Studio schema or synthetic generator truth.json")
    setup.add_argument("--strategy", choices=("ARTICLE", "CATALOG"), required=True)
    setup.add_argument("--require-ocr", action="store_true", help="Require the raster-only conversion path")
    setup.add_argument("--method", type=Path, help="Explicit Studio method intent for the fixture account")
    setup.add_argument("--id", type=uuid.UUID, help="Fixed extraction UUID override")
    for command in (setup, commands.add_parser("admit"), commands.add_parser("wait")):
        command.add_argument("--state", type=Path, required=True, help="Scratch state for this case")
        command.add_argument("--timeout", type=int, default=3600, help="Maximum seconds to wait for processing")
    args = parser.parse_args()
    studio = Studio(args.base, args.insecure_loopback)
    print(prepare(studio, args) if args.command == "prepare" else extraction_command(studio, args))


if __name__ == "__main__":
    main()
