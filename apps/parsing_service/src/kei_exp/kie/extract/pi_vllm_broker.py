"""One pilot-owned Unix socket for checking a single vLLM model on a fixed endpoint."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
from socketserver import BaseRequestHandler, UnixStreamServer
from tempfile import TemporaryDirectory
from threading import Thread

import requests

from . import pi_vllm
from .pi_resources import _local_base, _metadata

SOCKET_ENV = "FREE_PI_VLLM_ATTESTATION_SOCKET"
_PIN_KEYS = {"modelRevision", "serverImage", "modelDigest", "templateDigest", "serverVersion"}
_MAX_REPLY = 4096


def request_pins(endpoint, model, path=None):
    """The worker reads only a fresh attestation for the operator's endpoint/model."""
    path = path or os.environ.get(SOCKET_ENV)
    if not path:
        raise ValueError("the vLLM pilot requires an operator attestation socket")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        # Two HTTP metadata GETs (10 s each) and a single SSH probe (30 s).
        peer.settimeout(55)
        peer.connect(path)
        with peer.makefile("rb") as stream:
            raw = stream.readline(_MAX_REPLY + 1)
    if not raw or len(raw) > _MAX_REPLY or raw == b"\n" or not raw.endswith(b"\n"):
        raise ValueError("the operator could not attest the vLLM deployment")
    attestation = json.loads(raw)
    if attestation["endpoint"] != endpoint or attestation["model"] != model:
        raise ValueError("the operator attestation belongs to a different endpoint or model")
    pins = attestation["pins"]
    if set(pins) != _PIN_KEYS or not all(isinstance(value, str) for value in pins.values()):
        raise ValueError("invalid vLLM deployment pins")
    return pins


@contextmanager
def operator_attestation(endpoint, model):
    """Recheck on every connection. A client cannot supply a command or select a target."""
    host = os.environ.get("FREE_PI_VLLM_SSH_HOST", "")
    container = os.environ.get("FREE_PI_VLLM_CONTAINER", "")

    class Attest(BaseRequestHandler):
        def handle(self):
            try:
                base = _local_base(endpoint)
                with requests.Session() as session:
                    session.trust_env = False
                    pins = pi_vllm.vllm_resources(base, model, host, container,
                                                  lambda base, path: _metadata(session, base, path))
                result = json.dumps({"endpoint": endpoint, "model": model, "pins": pins}).encode() + b"\n"
            except Exception:
                # Remote logs and operator details must never enter the PDF worker.
                result = b"\n"
            try:
                self.request.settimeout(1)
                self.request.sendall(result if len(result) <= _MAX_REPLY else b"\n")
            except OSError:
                pass  # The worker can be killed and replayed.

    with TemporaryDirectory(prefix="free-pi-attest-") as directory:
        path = str(Path(directory) / "verify.sock")
        with UnixStreamServer(path, Attest) as server:
            os.chmod(path, 0o600)
            thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            thread.start()
            try:
                yield path
            finally:
                server.shutdown()
                thread.join()
