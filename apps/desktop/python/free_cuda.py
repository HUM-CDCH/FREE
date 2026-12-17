"""Install or use one signed CUDA site. The CPU bridge supplies the authenticated descriptor."""
import hashlib
import json
import ntpath
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import sysconfig
import tempfile
import threading
import time
import zipfile


def target():
    platform = sysconfig.get_platform()
    if platform not in ("win-amd64", "linux-x86_64") or sys.implementation.cache_tag != "cpython-313":
        raise ValueError("unsupported target")
    return f"{platform}-{sys.implementation.cache_tag}"


def _component(name):
    if (not isinstance(name, str) or name in ("", ".", "..") or any(c in name for c in "/\\:\0") or ntpath.isreserved(name)):
        raise ValueError("invalid package name")
    return name


def _check(path):
    info = path.lstat()
    if not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        if stat.S_ISDIR(info.st_mode):
            return info
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            return info
    raise ValueError("linked or unsafe path")


_cancelled = threading.Event()


def _watch():
    # The bridge sends no data. Its end of the pipe closes on cancel or exit.
    try:
        os.read(0, 1)
    except OSError:
        pass
    _cancelled.set()


def _copy(source, write):
    while not _cancelled.is_set():
        block = source.read(1024 * 1024)
        if not block:
            return
        write(block)
    raise InterruptedError


def _digest(source):
    value = hashlib.sha256()
    _copy(source, value.update)
    return value


def _files(root):
    pending = [root]
    while pending:
        path = pending.pop()
        info = _check(path)
        if path != root:
            _component(path.name)
        if stat.S_ISDIR(info.st_mode):
            pending.extend(sorted(path.iterdir(), reverse=True))
            continue
        if path == root:
            raise ValueError("expected site directory")
        yield path, info


def _inventory(root, archive=None):
    """Use native path ordering and include every file, including import hooks."""
    digest = hashlib.sha256()
    size = 0
    for path, info in _files(root):
        name = path.relative_to(root).as_posix()
        digest.update(name.encode() + b"\0")
        with path.open("rb") as source:
            digest.update(_digest(source).digest())
            if archive is not None:
                item = zipfile.ZipInfo(name)
                item.compress_type = zipfile.ZIP_DEFLATED
                item.compress_level = 1
                source.seek(0)
                with archive.open(item, "w", force_zip64=True) as out:
                    _copy(source, out.write)
        size += info.st_size
    return digest.hexdigest(), size


def pack(site, lock, output):
    platform = target()
    with zipfile.ZipFile(output, "x", allowZip64=True) as archive:
        tree, expanded = _inventory(site, archive)
    with output.open("rb") as source:
        sha = hashlib.file_digest(source, "sha256").hexdigest()
    return dict(format="free-cuda-1", target=platform, lock=hashlib.sha256(lock.read_bytes()).hexdigest(),
                tree=tree, expanded=expanded, sha256=sha, size=output.stat().st_size)


def _paths(root, spec):
    if (spec["format"] != "free-cuda-1" or spec["target"] != target()
            or not all(re.fullmatch("[0-9a-f]{64}", spec[k]) for k in ("sha256", "lock", "tree"))
            or not all(type(spec[k]) is int and spec[k] > 0 for k in ("size", "expanded"))):
        raise ValueError("invalid descriptor")
    if not stat.S_ISDIR(_check(root).st_mode) or root.resolve(strict=True) != root.absolute():
        raise ValueError("invalid root")
    return root / spec["tree"], root / _component(spec.get("name", spec["sha256"] + ".zip"))


def verify(root, spec):
    site, _ = _paths(root, spec)
    if _inventory(site) != (spec["tree"], spec["expanded"]):
        raise ValueError("damaged site")
    return site


def _extract(package, stage, spec):
    info = _check(package)
    if not stat.S_ISREG(info.st_mode) or info.st_size != spec["size"]:
        raise ValueError("incomplete package")
    with package.open("rb") as source:
        if _digest(source).hexdigest() != spec["sha256"]:
            raise ValueError("wrong package")
        with zipfile.ZipFile(source) as archive:
            if sum(item.file_size for item in archive.infolist()) != spec["expanded"]:
                raise ValueError("unexpected expanded size")
            # Check every existing path for links before following any parent directory.
            stage.mkdir(exist_ok=True)
            remaining = dict(_files(stage))
            if remaining and remaining.keys() - {stage / name for name in archive.namelist()}:
                raise ValueError("unexpected staged file")
            unsafe = stat.FILE_ATTRIBUTE_DIRECTORY | stat.FILE_ATTRIBUTE_REPARSE_POINT
            for item in archive.infolist():
                if stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG) or item.external_attr & unsafe:
                    raise ValueError("expected regular file")
                path = stage.joinpath(*map(_component, item.orig_filename.split("/")))
                path.parent.mkdir(parents=True, exist_ok=True)
                prior = remaining.pop(path, None)
                if prior and prior.st_size == item.file_size:
                    continue  # The complete tree is hashed before loading any code.
                with archive.open(item) as src, path.open("r+b" if prior else "xb") as dst:
                    if prior:
                        def match(block):
                            if src.read(len(block)) != block:
                                raise ValueError("invalid partial file")

                        _copy(dst, match)
                    _copy(src, dst.write)


def prepare(root, spec, probe):
    site, package = _paths(root, spec)
    expected = spec["tree"], spec["expanded"]
    try:
        prior = _check(site)
    except FileNotFoundError:
        prior = None
    if prior and _inventory(site) == expected:
        probe(site)
        return site
    work = root / (".cuda-" + spec["sha256"])
    stage = work / "site"
    marker = work / spec["tree"]
    try:
        work.mkdir(mode=0o700)
    except FileExistsError:
        _check(work)
        tag = _check(marker)
        if not stat.S_ISREG(tag.st_mode) or tag.st_size or set(work.iterdir()) - {stage, marker}:
            raise ValueError("not a private staging directory")
        owned = False
    else:
        marker.touch(exist_ok=False)
        owned = True
    identity = _check(work)
    try:
        _extract(package, stage, spec)
        if _inventory(stage) != expected:
            raise ValueError("invalid site")
        owned = True
        probe(stage)
        if not os.path.samestat(identity, _check(work)) or _inventory(stage) != expected:
            raise ValueError("site changed during probe")
        if _cancelled.is_set():
            raise InterruptedError
        # Never quarantine a different release or an installation that appeared during the probe.
        if prior:
            if not os.path.samestat(prior, _check(site)):
                raise ValueError("site changed during repair")
            site.rename(Path(tempfile.mkdtemp(dir=root, suffix=".damaged")) / "site")
        stage.rename(site)
    finally:
        if owned and os.path.samestat(identity, _check(work)):
            if stage.exists() and stat.S_ISDIR(_check(stage).st_mode):
                shutil.rmtree(stage)
            marker.unlink()
            work.rmdir()
    return site


def _kernel(site):
    sys.path[:0] = [str(Path(__file__).parent), str(site)]
    import accelerator_device
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable")
    import torchvision

    device = accelerator_device.select_cuda_device(torch)
    if not device or not device.startswith("cuda") or torch.ones(1, device=device).sum().item() != 1:
        raise RuntimeError("unsupported device")
    torchvision.ops.nms(torch.zeros((1, 4), device=device), torch.ones(1, device=device), 0.5)


def _probe(site):
    # Terminate the native loader before renaming its DLLs on Windows.
    args = [sys._base_executable, "-B", "-u", "-S", "-I", "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); import free_cuda; free_cuda._kernel(sys.argv[2])",
            str(Path(__file__).parent), str(site.absolute())]
    with subprocess.Popen(args, cwd=Path(__file__).parent, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as child:
        deadline = time.monotonic() + 120
        while child.poll() is None:
            if _cancelled.wait(0.05) or time.monotonic() >= deadline:
                child.kill()
                raise InterruptedError
        if child.returncode:
            raise RuntimeError("incompatible device")


if __name__ == "__main__":
    try:
        spec = json.loads(os.environ.pop("FREE_CUDA"))
        action, root = sys.argv[1:]
        if action == "install":
            if os.environ.pop("FREE_CUDA_WATCH", None) == "1":
                threading.Thread(target=_watch, daemon=True).start()
            prepare(Path(root), spec, _probe)
        elif action == "verify":
            if os.environ.pop("FREE_CUDA_WATCH", None) == "1":
                threading.Thread(target=_watch, daemon=True).start()
            verify(Path(root), spec)
        elif action == "run":
            _kernel(verify(Path(root), spec))
            from pdf import main
        else:
            raise ValueError("unknown action")
    except (Exception, SystemExit):
        sys.exit(72)
    if action == "run":
        # The host can still retry on a clean CPU interpreter up to this point.
        print("READY", flush=True)
        main()
