"""Read-only deployment probe sent to the operator's SSH host via standard input."""
import hashlib
import json
import os
import re
import selectors
import subprocess
import sys
from time import monotonic


# The Hub cache is inside the container. Resolve the deployed revision offline
# so checking a pin never installs, updates or invokes a model.
_TOKENIZER_FILES = """
import hashlib, json, sys
from pathlib import Path
from huggingface_hub import hf_hub_download

model, revision = sys.argv[1:]
files = {}
for name in ("chat_template.jinja", "tokenizer.json", "tokenizer_config.json"):
    path = Path(hf_hub_download(model, name, revision=revision, local_files_only=True))
    with path.open("rb") as stream:
        files[name] = hashlib.file_digest(stream, "sha256").hexdigest()
print(json.dumps(files))
"""


def inspect(container, field):
    return json.loads(subprocess.check_output(
        ["docker", "inspect", "--format", "{{json ." + field + "}}", container], text=True))


def require_access_witness(instance, nonce):
    """Match only this fresh GET in this container's own bounded access-log slice.

    Log bytes stay on the SSH host. Follow handles a buffered access line without
    sleeping and rereading potentially unrelated requests.
    """
    if not re.fullmatch(r"[a-f0-9]{32}", nonce):
        raise ValueError("invalid Pi attestation challenge")
    expected = re.compile(b'"GET /v1/models\\?free_pi_attest=' + nonce.encode("ascii") +
                          br' HTTP/1\.[01]" 200(?: OK)?\r?\n')
    end = monotonic() + 3
    remaining_bytes = 2 * 1024 * 1024
    command = ["docker", "logs", "--since", "2m", "--tail", "512", "--follow", instance]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as reader:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(reader.stdout, selectors.EVENT_READ)
                tail = b""
                while remaining_bytes > 0 and (left := end - monotonic()) > 0 and selector.select(left):
                    block = os.read(reader.stdout.fileno(), min(65536, remaining_bytes))
                    if not block:
                        break
                    data = tail + block
                    if expected.search(data):
                        return
                    remaining_bytes -= len(block)
                    tail = data[-128:]  # a match may straddle two pipe reads
        finally:
            reader.kill()
    raise ValueError("the selected vLLM container did not witness the forwarded request")


def deployment_metadata(container, model, nonce):
    # Resolve the name once, so a replacement between inspections cannot mix two deployments.
    instance = inspect(container, "Id")
    require_access_witness(instance, nonce)
    cmd = inspect(instance, "Config.Cmd")
    args = []
    for arg in cmd:
        args.extend(arg.split("=", 1) if arg.startswith("--") and "=" in arg else [arg])

    def flag(name, default=None):
        if args.count(name) > 1:
            raise ValueError("ambiguous vLLM launch option")
        return args[args.index(name) + 1] if name in args else default

    if model not in args or any(key in args for key in ("--chat-template", "--tokenizer", "--tokenizer-revision")):
        raise ValueError("unsupported deployed tokenizer or model alias")
    revision = flag("--revision")
    if not re.fullmatch(r"[a-f0-9]{40}", revision or ""):
        raise ValueError("vLLM deployment lacks an immutable model revision")
    files = json.loads(subprocess.check_output(["docker", "exec", instance, "python3", "-c",
                                               _TOKENIZER_FILES, model, revision]))
    files["templateArguments"] = json.loads(flag("--default-chat-template-kwargs", "{}"))
    # Pin every launch argument, including parsers and engine options, without exporting them.
    launch_digest = hashlib.sha256(json.dumps(cmd, separators=(",", ":")).encode()).hexdigest()
    return {"modelRevision": revision, "serverImage": inspect(instance, "Image"),
            "files": files, "launchDigest": launch_digest}


if __name__ == "__main__":
    print(json.dumps(deployment_metadata(*sys.argv[1:])))
