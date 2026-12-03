"""Attest the deployment behind the operator's SSH forward before authorizing a Pi inference."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess

from kei_exp.kie.extract.durable import canonical

POLICY = "vllm:chat-template-v1"


def vllm_resources(base, model, get):
    deployed = get(base, "/v1/models")["data"]
    if sum(m["id"] == model and m.get("root") == model for m in deployed) != 1:
        raise ValueError("the forwarded endpoint does not serve the selected vLLM model")
    host = os.environ.get("FREE_PI_VLLM_SSH_HOST", "")
    container = os.environ.get("FREE_PI_VLLM_CONTAINER", "")
    if any(not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", s) for s in (host, container)):
        raise ValueError("configure the deployment SSH alias and vLLM container")
    if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", model):
        raise ValueError("expected a model repository name")
    command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", host,
               "python3", "-", container, model]
    probe = Path(__file__).with_name("pi_vllm_deployment.py")
    result = subprocess.run(command, input=probe.read_text(encoding="utf-8"), text=True, capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError("could not attest the remote vLLM deployment")
    pins = json.loads(result.stdout)
    files = pins.pop("files")
    pins["templateDigest"] = sha256(canonical(files).encode()).hexdigest()
    launch_digest = pins.pop("launchDigest")
    pins["modelDigest"] = sha256(canonical({"model": model, "launchDigest": launch_digest, **pins}).encode()).hexdigest()
    pins["serverVersion"] = get(base, "/version")["version"]
    return pins
