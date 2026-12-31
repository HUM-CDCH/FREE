"""Offline release helper. Run in apps/desktop against a separate native CUDA build."""
import hashlib
from importlib.metadata import distributions
import json
import ntpath
from pathlib import Path
import re
import sys
import tomllib

MACHINES = {"linux": "x86_64", "win32": "AMD64"}
INDEX = "https://download.pytorch.org/whl/cu130"


def project(platform):
    source = Path("python/pyproject.toml").read_text(encoding="utf-8")
    base, section, _ = source.partition("[tool.uv]")
    allowed = {"package", "environments", "required-environments", "sources", "index"}
    # The CPU reader never masks tokens on a GPU. The CUDA overlay needs torch's full dependency set.
    uv = tomllib.loads(source).get("tool", {}).get("uv", {})
    if not section or uv.pop("exclude-dependencies", None) != ["triton"] or set(uv) - allowed:
        raise ValueError("unexpected base project")
    marker = f"sys_platform == '{platform}' and platform_machine == '{MACHINES[platform]}'"
    result = base + f'''[tool.uv]
package = false
environments = ["{marker}"]
required-environments = ["{marker}"]
'''
    if platform == "win32":
        result += f'''
[tool.uv.sources]
torch = {{index = "pytorch-cuda"}}
torchvision = {{index = "pytorch-cuda"}}

[[tool.uv.index]]
name = "pytorch-cuda"
url = "{INDEX}"
explicit = true
'''
    return result


def frozen(folder, platform):
    template = project(platform)
    if (folder / "pyproject.toml").read_text(encoding="utf-8") != template:
        raise ValueError("wrong or outdated CUDA project")
    base = tomllib.loads(template)["project"]
    lock = folder / "uv.lock"
    versions = {}
    root = False
    for p in tomllib.loads(lock.read_text(encoding="utf-8"))["package"]:
        name, version = p["name"], p["version"]
        if name == base["name"] and p["source"] == {"virtual": "."} and version == base["version"]:
            root = True
            continue
        pytorch = platform == "win32" and name in {"torch", "torchvision"}
        registry = INDEX if pytorch else "https://pypi.org/simple"
        origins = ((INDEX + "/", "https://download-r2.pytorch.org/whl/cu130/")
                   if pytorch else ("https://files.pythonhosted.org/packages/",))
        assets = p.get("wheels", []) + ([p["sdist"]] if "sdist" in p else [])
        if (p["source"] != {"registry": registry} or not version or name in versions or not p.get("wheels")
                or any(not w["url"].startswith(origins) or not re.fullmatch("sha256:[a-f0-9]{64}", w["hash"])
                       for w in assets)):
            raise ValueError("unapproved or unpinned CUDA package")
        versions[name] = version
    if not root:
        raise ValueError("missing desktop package")
    pins = dict(dep.split("==") for dep in base["dependencies"] if "==" in dep)
    for name in ("torch", "torchvision"):
        if versions.get(name) != pins[name] + ("+cu130" if platform == "win32" else ""):
            raise ValueError("wrong PyTorch build")
    if platform == "linux" and not versions.get("nvidia-cuda-runtime", "").startswith("13.0."):
        raise ValueError("CUDA runtime is missing")
    return lock, versions


def package(desktop, output):
    from free_cuda import pack, target

    target()
    lock, versions = frozen(desktop / "python", sys.platform)
    runtime = desktop / "runtime"
    site = runtime / "python" / ("Lib" if sys.platform == "win32" else "lib/python3.13") / "site-packages"
    if (not re.fullmatch(r"\w[\w.-]{0,235}\.zip", output.name, re.ASCII) or ".." in output.name
            or ntpath.isreserved(output.name) or output.resolve().is_relative_to(runtime.resolve())
            or output.with_suffix(".stage.json").exists()):
        raise ValueError("choose a new zip outside the runtime")
    if ((runtime / ".free-runtime").read_bytes() != b"FREE Desktop runtime v1\n"
            or (site / "desktop-dev.pth").exists()
            or json.loads((runtime / "versions.json").read_bytes())["packages"] != versions):
        raise ValueError("stage the frozen CUDA project with node build.mjs --bundle")
    installed = list(distributions(path=[str(site)]))
    found = sorted((re.sub("[-_.]+", "-", d.name).lower(), d.version) for d in installed)
    if found != sorted(versions.items()):
        raise ValueError("staged wheels do not match the lock")
    files = {site / Path(f) for d in installed for f in d.files or []}
    if files != {p for p in site.rglob("*") if p.is_file()}:
        raise ValueError("unexpected or incomplete wheel contents")
    torch = (site / "torch/version.py").read_text(encoding="utf-8")
    if not re.search(r'''(?m)^cuda(?:\s*:[^=]+)?\s*=\s*['"]13\.0['"]''', torch):
        raise ValueError("expected CUDA 13.0")
    return dict(pack(site, lock, output), name=output.name)


def describe(output, repo, revision):
    parts = repo.split("/")
    if (len(parts) != 2 or not re.fullmatch("[a-f0-9]{40}", revision)
            or any(not re.fullmatch(r"\w(?:[\w.-]{0,94}\w)?", p, re.ASCII)
                   or ntpath.isreserved(p) or ".." in p or "--" in p for p in parts)):
        raise ValueError("invalid repository or revision")
    spec = json.loads(output.with_suffix(".stage.json").read_bytes())
    if (spec.get("format") != "free-cuda-1" or spec.get("name") != output.name
            or set(spec) != {"format", "target", "lock", "tree", "expanded", "sha256", "size", "name"}):
        raise ValueError("invalid staging descriptor")
    with output.open("rb") as source:
        if output.stat().st_size != spec["size"] or hashlib.file_digest(source, "sha256").hexdigest() != spec["sha256"]:
            raise ValueError("staged ZIP changed")
    return dict(spec, repo=repo, revision=revision)


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["project", platform] if platform in MACHINES:
            sys.stdout.buffer.write(project(platform).encode())
        case ["check", platform, folder] if platform in MACHINES:
            frozen(Path(folder), platform)
        case ["pack", desktop, file]:
            output = Path(file)
            data = package(Path(desktop), output)
            with output.with_suffix(".stage.json").open("xb") as f:
                f.write(json.dumps(data, sort_keys=True).encode())
        case ["describe", file, repo, revision]:
            output = Path(file)
            data = describe(output, repo, revision)
            with output.with_suffix(".json").open("xb") as f:
                f.write(json.dumps(data, sort_keys=True, separators=(",", ":")).encode())
        case _:
            sys.exit("project OS | check OS PROFILE | pack DESKTOP ZIP | describe ZIP REPO REVISION")
