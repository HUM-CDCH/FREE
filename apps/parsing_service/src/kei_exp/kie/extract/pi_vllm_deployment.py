"""Read-only deployment probe sent to the operator's SSH host via standard input."""
import hashlib
import json
import re
import subprocess
import sys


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


def deployment_metadata(container, model):
    # Resolve the name once, so a replacement between inspections cannot mix two deployments.
    instance = inspect(container, "Id")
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
