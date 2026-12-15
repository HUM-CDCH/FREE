"""Model transport, crop OCR, UUIDs and clocks for a single serial durable extraction."""
from __future__ import annotations

from collections import OrderedDict
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
import gzip
import hashlib
import json
from pathlib import Path
import re
import socket
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import UUID, uuid4, uuid5
from zlib import error as CompressionError

import requests


def alias_url(role: str) -> str:
    if not re.fullmatch("[a-z][a-z0-9-]*", role):
        raise ValueError("invalid synthetic model alias")
    return f"http://{role}.invalid/v1/chat/completions"


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class TapeMismatch(AssertionError):
    pass


class Tape:
    """Record once with explicit upstream routes. Replay accepts only the next taped request.

    The caller drives one worker thread and owns the admission, database and planning
    order. All process-local patches are removed on exit. Model I/O uses requests.
    """

    def __init__(self, directory: Path, mode: str, routes: dict[str, str] | None = None):
        if mode not in ("record", "replay") or (mode == "replay" and routes):
            raise ValueError("upstream routes may be passed only in record mode")
        self.record = mode == "record"
        self.index = Path(directory) / "transport.json"
        self.blobs = self.index.with_suffix("")
        self.bases = {}
        self.upstream_hosts = set()
        for role, endpoint in (routes or {}).items():
            alias_url(role)
            parts = urlsplit(endpoint)
            if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.port == 0
                    or parts.username is not None or parts.password is not None or parts.query or parts.fragment):
                raise ValueError("invalid upstream route")
            # Prepare the actual relay URL and apply urllib3's pre-DNS host check.
            # requests alone accepts an ASCII host containing an empty label.
            prepared = requests.Request("POST", endpoint).prepare().url
            try:
                host = urlsplit(prepared).hostname.encode("idna")
            except UnicodeError:
                raise ValueError("invalid upstream route hostname") from None
            self.bases[role] = prepared.rstrip("/").removesuffix("/v1/chat/completions")
            self.upstream_hosts.update((parts.hostname.encode().lower(), host.lower()))
        self.cursor = self.ticks = self.ids = 0
        self.errors = []
        self.measurements = []
        self.stack = ExitStack()

    def _fail(self, message):
        self.errors.append(message)
        raise TapeMismatch(message)

    def _put(self, data: bytes) -> str:
        if any(host in data.lower() for host in self.upstream_hosts):
            self._fail("upstream route appeared in payload; regenerate using public aliases")
        name = _digest(data)
        path = self.blobs / (name + ".gz")
        if not path.exists():
            with path.open("xb") as file:
                file.write(gzip.compress(data, mtime=0))
        return name

    def _get(self, name, what):
        if not isinstance(name, str) or not re.fullmatch("[0-9a-f]{64}", name):
            self._fail(f"invalid {what} digest at exchange {self.cursor}")
        try:
            data = gzip.decompress((self.blobs / (name + ".gz")).read_bytes())
        except (OSError, EOFError, ValueError, CompressionError) as error:
            self._fail(f"missing or damaged {what} at exchange {self.cursor}: {name} ({type(error).__name__})")
        if _digest(data) != name:
            self._fail(f"changed {what} at exchange {self.cursor}: expected SHA-256 {name}")
        return data

    def _event(self, request):
        if self.record:
            event = {"request": request}
            self.data["events"].append(event)
        else:
            if self.cursor >= len(self.data["events"]):
                self._fail(f"missing captured exchange {self.cursor + 1} for {request['path']}")
            event = self.data["events"][self.cursor]
            if event["request"] != request:
                self._fail(f"request changed at exchange {self.cursor + 1} for {request['path']}: "
                           f"expected {event['request']}, got {request}")
        self.cursor += 1
        return event

    def _send(self, session, request, **kwargs):
        url = urlsplit(request.url)
        role = (url.hostname or "").removesuffix(".invalid")
        if (not re.fullmatch("[a-z][a-z0-9-]*", role) or url.netloc != role + ".invalid"
                or url.scheme != "http" or url.query or url.fragment
                or (request.method, url.path) not in {
                    ("POST", "/tokenize"), ("POST", "/v1/chat/completions"), ("GET", "/info"), ("POST", "/structure"),
                }):
            self._fail("unexpected network request outside the fixture model aliases")
        body = request.body or b""
        if isinstance(body, str):
            body = body.encode()
        # These public clients use the requests defaults and a JSON entity. An
        # added routing, authorization, or generation header changes the request.
        headers = requests.utils.default_headers()
        if body:
            headers.update({"Content-Type": "application/json", "Content-Length": str(len(body))})
        if request.headers != headers:
            self._fail(f"request headers changed at exchange {self.cursor + 1} for {url.path}")
        stream = bool(kwargs.get("stream"))
        event = self._event({"role": role, "path": url.path, "method": request.method,
                             "body": _digest(body), "stream": stream})
        if not self.record:
            if self._get(event["request"]["body"], "request body") != body:
                self._fail(f"request body changed at exchange {self.cursor}")
            if "exception" in event:
                raise getattr(requests.exceptions, event["exception"])("fixture model transport error")
            reply = requests.Response()
            reply.status_code = event["status"]
            reply.reason = event["reason"]
            reply.headers["Content-Type"] = event["media"]
            reply.url, reply.request = request.url, request
            reply._content = self._get(event["reply"], "model/tokenizer reply")
            reply._content_consumed = True
            reply.encoding = event["encoding"]
            return reply

        if role not in self.bases:
            self._fail(f"no evaluation route for {role}")
        self._put(body)
        forwarded = request.copy()
        forwarded.url = self.bases[role] + url.path
        start = perf_counter()
        try:
            # One explicitly selected evaluation relay. Never follow an upstream redirect.
            reply = self.original_send(session, forwarded, **{**kwargs, "allow_redirects": False, "proxies": {}})
        except requests.RequestException as error:
            event["exception"] = type(error).__name__
            raise type(error)("fixture model transport error") from None
        if reply.is_redirect:
            reply.close()
            self._fail(f"unexpected redirect from {role}")
        reply.url, reply.request = request.url, request
        event.update(status=reply.status_code, reason=reply.reason, media=reply.headers.get("Content-Type", ""),
                     encoding=reply.encoding)

        def save(raw):
            if "reply" not in event:
                elapsed = perf_counter() - start
                event["reply"] = self._put(raw)
                self.measurements.append({"role": role, "path": url.path, "seconds": elapsed})

        if not stream:
            save(reply.content)
        else:
            # Let the repetition guard cancel a live stream. Save only Entity bytes
            # actually pulled by the client, including their original SSE framing.
            contents, iterate, close = bytearray(), reply.iter_content, reply.close

            def iter_content(*args, **options):
                for chunk in iterate(*args, **options):
                    contents.extend(chunk)
                    yield chunk

            def finish():
                try:
                    close()
                finally:
                    save(bytes(contents))

            reply.iter_content, reply.close = iter_content, finish
        return reply

    def __enter__(self):
        from kei_exp.kie.extract import (article, assembly, calls, captured_provider, durable, llm,
                                         scan_mark, tokens, unified, value_mark)
        from kei_exp.workflows import durable_extract

        if self.record:
            if self.index.exists(follow_symlinks=False):
                raise FileExistsError(self.index)
            self.blobs.mkdir()
            self.data = {"version": 1, "namespace": str(uuid4()), "cropOcr": scan_mark.available(), "events": []}
        else:
            self.data = json.loads(self.index.read_bytes())
            if self.data["version"] != 1:
                raise ValueError("unsupported transport tape version")
        namespace = UUID(self.data["namespace"])

        def identifier():
            self.ids += 1
            return uuid5(namespace, str(self.ids))

        def monotonic():
            self.ticks += 1
            return self.ticks / 1024

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                instant = datetime(2000, 1, 1, tzinfo=UTC) + timedelta(seconds=monotonic())
                return instant.astimezone(tz) if tz is not None else instant.replace(tzinfo=None)

        read_crop = scan_mark.read

        def crop(pixels):
            event = self._event({"path": "crop-ocr", "shape": list(pixels.shape), "pixels": _digest(pixels.tobytes())})
            if self.record:
                words = read_crop(pixels)
                event["reply"] = self._put(json.dumps(words, ensure_ascii=False).encode())
                return words
            words = json.loads(self._get(event["reply"], "crop OCR reply"))
            return None if words is None else [scan_mark.Word(w, tuple(box), tuple(line)) for w, box, line in words]

        self.original_send = requests.Session.send
        def mock(module, name, value):
            self.stack.enter_context(patch.object(module, name, value))

        try:
            mock(requests.Session, "send", lambda session, req, **kwargs: self._send(session, req, **kwargs))
            if not self.record:
                # libpq owns the guarded test database connection. Model transports and any
                # unexpected Python client must be unable to open a network connection.
                def offline(*_args, **_kwargs):
                    self._fail("network access attempted during offline extraction")

                mock(socket, "getaddrinfo", offline)
                mock(socket.socket, "connect", offline)
                mock(socket.socket, "connect_ex", offline)
            for module in (article, assembly, calls, captured_provider, llm, scan_mark, unified, value_mark):
                mock(module, "time", SimpleNamespace(monotonic=monotonic))
            for module in (article, unified):
                mock(module, "datetime", Clock)
            mock(durable_extract, "monotonic", monotonic)
            mock(durable, "uuid4", identifier)
            mock(tokens, "_attempts", OrderedDict())
            mock(tokens, "_compiled", OrderedDict())
            mock(tokens, "_kept", 0)
            mock(scan_mark, "_READINGS", OrderedDict())
            mock(scan_mark, "available", lambda: self.data["cropOcr"])
            mock(scan_mark, "read", crop)
        except BaseException:
            self.stack.close()
            raise
        return self

    def __exit__(self, kind, value, traceback):
        self.stack.close()
        if self.errors:
            raise TapeMismatch(self.errors[0])
        if kind is not None:
            return
        if self.cursor != len(self.data["events"]):
            self._fail(f"unconsumed captured exchange {self.cursor + 1}: {self.data['events'][self.cursor]['request']}")
        state = {"uuidCount": self.ids, "clockTicks": self.ticks}
        if self.record:
            if any("reply" not in event and "exception" not in event for event in self.data["events"]):
                self._fail("a recorded reply was never closed")
            self.data["determinism"] = state
            with self.index.open("x", encoding="utf-8") as file:
                json.dump(self.data, file, indent=2)
                file.write("\n")
        elif self.data["determinism"] != state:
            self._fail(f"clock or UUID sequence changed: expected {self.data['determinism']}, got {state}")
