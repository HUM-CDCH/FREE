"""Immutable local runtime and model identity for the experimental Article method."""
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

import requests


@lru_cache(maxsize=2048)
def _file_digest(path, stamp):
    return sha256(path.read_bytes()).digest()


def local_resources():
    root = Path(__file__).resolve().parents[6]
    package = root / "packages/pi-extraction"
    parsing = root / "apps/parsing_service"
    production = [p for p in (package / "src").rglob("*.ts") if not p.name.endswith(".test.ts")]
    paths = [root / "pnpm-lock.yaml", package / "package.json", parsing / "uv.lock",
             *(parsing / "src/kei_exp").rglob("*.py"), *production]
    digest = sha256()
    for path in sorted(paths):
        stat = path.stat()
        stamp = stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
        digest.update(path.relative_to(root).as_posix().encode() + b"\0" + _file_digest(path, stamp))
    version = subprocess.check_output(["node", "--version"], text=True, timeout=10).strip()
    if not re.fullmatch(r"v\d+\.\d+\.\d+", version):
        raise ValueError("could not identify the Pi Node runtime")
    return {"nodeVersion": version, "runnerDigest": digest.hexdigest()}


def _local_base(endpoint):
    url = urlsplit(endpoint)
    if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1", "localhost")
            or url.username or url.password or url.query or url.fragment or url.path != "/v1/chat/completions"):
        raise ValueError("Pi model metadata requires the pinned loopback endpoint")
    return f"{url.scheme}://{url.netloc}"


def _metadata(session, base, path):
    response = session.get(base + path, allow_redirects=False, timeout=10)
    if response.status_code != 200:
        raise ValueError("model server metadata unavailable")
    return response.json()


def model_resources(endpoint: str, model: str):
    base = _local_base(endpoint)
    with requests.Session() as session:
        session.trust_env = False
        matches = [item["digest"] for item in _metadata(session, base, "/api/tags")["models"] if item["name"] == model]
        version = _metadata(session, base, "/api/version")["version"]
    if len(matches) != 1 or not re.fullmatch(r"[a-f0-9]{64}", matches[0]):
        raise ValueError("cannot identify the selected local model")
    return {"modelDigest": matches[0], "serverVersion": version}


def resource_pins(endpoint: str, model: str, policy="ollama:qwen2.5:utf8-v1"):
    from . import pi_vllm
    if policy == pi_vllm.POLICY:
        with requests.Session() as session:
            session.trust_env = False
            remote = pi_vllm.vllm_resources(_local_base(endpoint), model,
                                            lambda base, path: _metadata(session, base, path))
    elif policy == "ollama:qwen2.5:utf8-v1":
        remote = model_resources(endpoint, model)
    else:
        raise ValueError("unknown Pi model deployment policy")
    return {**local_resources(), **remote}


def verify_model(provider, resources):
    from .pi_vllm import POLICY
    policy = POLICY if "modelRevision" in resources else "ollama:qwen2.5:utf8-v1"
    if resource_pins(provider["url"], provider["model"], policy) != resources:
        raise ValueError("Pi deployment differs from the admitted resources")


def verify_served_context(provider, resources, context_tokens):
    """Ollama can load the same weights with a shorter context than the model card advertises."""
    base = _local_base(provider["url"])
    with requests.Session() as session:
        session.trust_env = False
        if "modelRevision" in resources:
            models = [m for m in _metadata(session, base, "/v1/models")["data"] if m["id"] == provider["model"]]
            if len(models) != 1 or models[0].get("max_model_len", 0) < context_tokens:
                raise ValueError("served vLLM context differs from admission")
            return
        resident = [model for model in _metadata(session, base, "/api/ps")["models"]
                    if model["name"] == provider["model"] and model["digest"] == resources["modelDigest"]]
    if (len(resident) != 1 or type(resident[0].get("context_length")) is not int
            or resident[0]["context_length"] < context_tokens):
        raise ValueError("served Ollama context or model differs from the admitted resources")
