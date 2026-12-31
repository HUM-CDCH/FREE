"""Verify the optional CUDA installation without importing a driver or using the network."""
from contextlib import chdir
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import sysconfig
import tempfile
import tomllib
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import free_cuda
from cuda_release import describe, project


class ReleaseProject(unittest.TestCase):
    def test_cpu_grammar_exclusion_does_not_remove_gpu_kernels_from_the_cuda_overlay(self):
        with chdir(Path(__file__).resolve().parents[1]):
            base = tomllib.loads(Path("python/pyproject.toml").read_text(encoding="utf-8"))
            self.assertEqual(base["tool"]["uv"]["exclude-dependencies"], ["triton"])
            for platform in ("linux", "win32"):
                overlay = tomllib.loads(project(platform))
                self.assertNotIn("exclude-dependencies", overlay["tool"]["uv"])
                self.assertEqual(overlay["project"]["dependencies"], base["project"]["dependencies"])


@unittest.skipUnless(sysconfig.get_platform() in ("win-amd64", "linux-x86_64"), "no CUDA package")
class Installation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.seed = self.root / "source"
        self.seed.mkdir()
        (self.seed / "file.py").write_bytes(b"pass")
        self.lock = self.root / "uv.lock"
        self.lock.write_bytes(b"lock")
        self.archive = self.root / "gpu.zip"
        self.spec = dict(free_cuda.pack(self.seed, self.lock, self.archive), name=self.archive.name)
        self.site = self.root / self.spec["tree"]

    def test_release_is_reproducible_and_bound_to_the_actual_file(self):
        copy = free_cuda.pack(self.seed, self.lock, self.root / "copy.zip")
        self.assertEqual(copy, {k: v for k, v in self.spec.items() if k != "name"})
        self.archive.with_suffix(".stage.json").write_text(json.dumps(self.spec))
        release = describe(self.archive, "example/component", "d" * 40)
        self.assertEqual(release, dict(self.spec, repo="example/component", revision="d" * 40))
        self.archive.write_bytes(b"X" + self.archive.read_bytes()[1:])
        with self.assertRaises(ValueError):
            describe(self.archive, "example/component", "d" * 40)
        with self.assertRaises(ValueError):
            free_cuda.prepare(self.root, self.spec, lambda _: self.fail("loaded altered data"))

    def test_publish_only_after_success_and_repair_without_overwriting_damage(self):
        def fail(_):
            raise RuntimeError()

        with self.assertRaises(RuntimeError):
            free_cuda.prepare(self.root, self.spec, fail)
        self.assertFalse(self.site.exists())
        with self.assertRaises(ValueError):
            free_cuda.prepare(self.root, self.spec, lambda site: (site / "extra.pth").touch())
        self.assertFalse(self.site.exists())
        calls = []
        free_cuda.prepare(self.root, self.spec, calls.append)
        self.assertEqual(free_cuda.verify(self.root, self.spec), self.site)
        free_cuda.prepare(self.root, self.spec, calls.append)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[-1], self.site)
        (self.site / "file.py").write_bytes(b"oops")
        with self.assertRaises(ValueError):
            free_cuda.verify(self.root, self.spec)
        with self.assertRaises(RuntimeError):
            free_cuda.prepare(self.root, self.spec, fail)
        self.assertEqual((self.site / "file.py").read_bytes(), b"oops")
        free_cuda.prepare(self.root, self.spec, calls.append)
        self.assertEqual((self.site / "file.py").read_bytes(), b"pass")
        self.assertEqual([p.read_bytes() for p in self.root.glob("*.damaged/site/file.py")], [b"oops"])

    def test_recover_partial_file_after_forced_exit_and_leave_foreign_data_alone(self):
        stop = """
import json, os, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import free_cuda
free_cuda.prepare(Path(sys.argv[2]),json.loads(sys.argv[3]),lambda site:os._exit(38))
"""
        command = [sys.executable, "-BES", "-c", stop, Path(free_cuda.__file__).parent,
                   self.root, json.dumps(self.spec)]
        for attempt in range(2):
            self.assertEqual(subprocess.run(command, timeout=15).returncode, 38)
            self.assertFalse(self.site.exists())
            staged, = self.root.glob(".cuda-*/site/file.py")
            self.assertEqual(staged.read_bytes(), b"pass")
            if attempt == 0:
                identity = staged.stat()
                staged.write_bytes(b"pa")
            else:
                self.assertTrue(os.path.samestat(identity, staged.stat()))
        extra = staged.with_name("unrelated")
        extra.write_bytes(b"preserve")
        with self.assertRaises(ValueError):
            free_cuda.prepare(self.root, self.spec, self.fail)
        self.assertEqual(extra.read_bytes(), b"preserve")
        extra.unlink()
        free_cuda.prepare(self.root, self.spec, lambda site: None)
        self.assertTrue(os.path.samestat(identity, (self.site / "file.py").stat()))
        self.assertEqual(free_cuda.verify(self.root, self.spec), self.site)

    def test_manifest_and_archive_cannot_escape_the_cache(self):
        for key, value in (("expanded", 0), ("size", True), ("tree", "../"), ("name", "CON"),
                           ("name", "../gpu.zip"), ("target", "other")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                free_cuda.prepare(self.root, {**self.spec, key: value}, self.fail)
        for name in ("../escape", "a\\b", "a:c", "d//e", "link"):
            with zipfile.ZipFile(self.archive, "w") as archive:
                item = zipfile.ZipInfo(name)
                if name == "link":
                    item.external_attr = stat.S_IFLNK << 16
                archive.writestr(item, b"pass")
            spec = dict(self.spec, sha256=hashlib.sha256(self.archive.read_bytes()).hexdigest(),
                        size=self.archive.stat().st_size)
            with self.subTest(name=name), self.assertRaises(ValueError):
                free_cuda.prepare(self.root, spec, self.fail)
        self.assertFalse(self.site.exists())
        self.assertFalse((self.root / "escape").exists())

    def test_unavailable_kernel_exits_before_ready(self):
        for action in ("install", "run"):
            result = subprocess.run(
                [sys.executable, "-BIS", free_cuda.__file__, action, self.root],
                capture_output=True, input=b"", timeout=15, env={**os.environ, "FREE_CUDA": json.dumps(self.spec)})
            self.assertEqual((result.returncode, result.stdout), (72, b""))
            self.assertFalse(self.site.exists())

    def test_verify_cli_validates_tree_without_gpu_or_importing_site(self):
        # Put a trap module inside the site that would crash if imported.
        (self.seed / "torch.py").write_bytes(b"raise SystemExit('site was imported!')\n")
        archive = self.root / "verify.zip"
        spec = dict(free_cuda.pack(self.seed, self.lock, archive), name=archive.name)
        site = self.root / spec["tree"]
        free_cuda.prepare(self.root, spec, lambda _: None)
        self.assertTrue(site.is_dir())

        env = {**os.environ, "FREE_CUDA": json.dumps(spec)}
        ok = subprocess.run(
            [sys.executable, "-BIS", free_cuda.__file__, "verify", self.root],
            capture_output=True, input=b"", timeout=15, env=env,
        )
        self.assertEqual((ok.returncode, ok.stdout), (0, b""))

        # Same-size byte modification must fail SHA-256 verification.
        target = site / "file.py"
        self.assertEqual(target.read_bytes(), b"pass")
        target.write_bytes(b"fail")
        bad = subprocess.run(
            [sys.executable, "-BIS", free_cuda.__file__, "verify", self.root],
            capture_output=True, input=b"", timeout=15, env=env,
        )
        self.assertEqual((bad.returncode, bad.stdout), (72, b""))

        # Missing site directory also fails closed.
        target.unlink()
        (site / "torch.py").unlink()
        site.rmdir()
        missing = subprocess.run(
            [sys.executable, "-BIS", free_cuda.__file__, "verify", self.root],
            capture_output=True, input=b"", timeout=15, env=env,
        )
        self.assertEqual((missing.returncode, missing.stdout), (72, b""))


if __name__ == "__main__":
    unittest.main()
