"""Immutable local runtime and model identity for the experimental Article method."""
from hashlib import sha256
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

import requests


def local_resources():
    root = Path(__file__).resolve().parents[6]
    package = root / "packages/pi-extraction"
    parsing = root / "apps/parsing_service"
    production = [p for p in (package / "src").glob("*.ts") if not p.name.endswith(".test.ts")]
    paths = [root / "pnpm-lock.yaml", package / "package.json", parsing / "uv.lock",
             *(parsing / "src/kei_exp").rglob("*.py"), *production]
    digest = sha256()
    for path in sorted(paths):
        digest.update(path.relative_to(root).as_posix().encode() + b"\0" + sha256(path.read_bytes()).digest())
    version = subprocess.check_output(["node", "--version"], text=True, timeout=10).strip()
    if not re.fullmatch(r"v\d+\.\d+\.\d+", version):
        raise ValueError("could not identify the Pi Node runtime")
    return {"nodeVersion": version, "runnerDigest": digest.hexdigest()}


def _ollama_url(endpoint):
    url = urlsplit(endpoint)
    if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1", "localhost")
            or url.username or url.password or url.query or url.fragment or url.path != "/v1/chat/completions"):
        raise ValueError("Pi model metadata requires the pinned local Ollama deployment")
    return f"{url.scheme}://{url.netloc}"


def _metadata(session, base, path):
    response = session.get(base + path, allow_redirects=False, timeout=10)
    if response.status_code != 200:
        raise ValueError("Ollama model metadata unavailable")
    return response.json()


def model_resources(endpoint: str, model: str):
    base = _ollama_url(endpoint)
    with requests.Session() as session:
        session.trust_env = False
        matches = [item["digest"] for item in _metadata(session, base, "/api/tags")["models"] if item["name"] == model]
        version = _metadata(session, base, "/api/version")["version"]
    if len(matches) != 1 or not re.fullmatch(r"[a-f0-9]{64}", matches[0]):
        raise ValueError("cannot identify the selected local model")
    return {"modelDigest": matches[0], "serverVersion": version}


def resource_pins(endpoint: str, model: str):
    return {**local_resources(), **model_resources(endpoint, model)}


def verify_model(provider, resources):
    if resource_pins(provider["url"], provider["model"]) != resources:
        raise ValueError("Pi deployment differs from the admitted resources")


def verify_served_context(provider, resources, context_tokens):
    """Ollama can load the same weights with a shorter context than the model card advertises."""
    base = _ollama_url(provider["url"])
    with requests.Session() as session:
        session.trust_env = False
        resident = [model for model in _metadata(session, base, "/api/ps")["models"]
                    if model["name"] == provider["model"] and model["digest"] == resources["modelDigest"]]
    if (len(resident) != 1 or type(resident[0].get("context_length")) is not int
            or resident[0]["context_length"] < context_tokens):
        raise ValueError("served Ollama context or model differs from the admitted resources")
