"""Attest the deployment behind the operator's SSH forward before authorizing a Pi inference."""
from hashlib import sha256
import json
from pathlib import Path
import re
import secrets
import subprocess

from kei_exp.kie.extract.durable import canonical

POLICY = "vllm:chat-template-v1"


def vllm_resources(base, model, host, container, get):
    if any(not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", s) for s in (host, container)):
        raise ValueError("configure the deployment SSH alias and vLLM container")
    if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", model):
        raise ValueError("expected a model repository name")
    # A model name and version can be identical in two containers. The selected
    # immutable container must witness this specific HTTP request on its access log.
    nonce = secrets.token_hex(16)
    deployed = get(base, f"/v1/models?free_pi_attest={nonce}")["data"]
    if sum(m["id"] == model and m.get("root") == model for m in deployed) != 1:
        raise ValueError("the forwarded endpoint does not serve the selected vLLM model")
    pins = _deployment(host, container, model, nonce)
    files = pins.pop("files")
    pins["templateDigest"] = sha256(canonical(files).encode()).hexdigest()
    launch_digest = pins.pop("launchDigest")
    pins["modelDigest"] = sha256(canonical({"model": model, "launchDigest": launch_digest, **pins}).encode()).hexdigest()
    pins["serverVersion"] = get(base, "/version")["version"]
    return pins


def _deployment(host, container, model, nonce):
    command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", host,
               "python3", "-", container, model, nonce]
    probe = Path(__file__).with_name("pi_vllm_deployment.py")
    result = subprocess.run(command, input=probe.read_text(encoding="utf-8"), text=True, capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError("could not attest the remote vLLM deployment")
    return json.loads(result.stdout)
