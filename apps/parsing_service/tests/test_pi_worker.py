"""Native workers have lossless local pipes, PI_OFFLINE=1, and redacted protocol faults."""
import subprocess
import sys

import pytest

from kei_exp.kie.extract import pi_runtime
from kei_exp.kie.extract.pi_runtime import exchange, worker


@pytest.mark.parametrize("body,outgoing", [
    ("sys.stdout.write('{');sys.stdout.flush()", "start"),
    ("sys.exit(0)", "z" * 200_000),
], ids=["closed-partial-stdout", "closed-stdin"])
def test_closed_protocol_pipes_fail_the_attempt(body, outgoing):
    with subprocess.Popen([sys.executable, "-c", "import sys;" + body], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        with pytest.raises(RuntimeError, match="complete protocol frame"):
            exchange(process, {"value": outgoing})
        process.wait(timeout=2)


@pytest.mark.parametrize("frame,fault", [
    ("not JSON: PRIVATE CONTENT", "invalid protocol JSON"),
    ('{"type":"error","error":"PRIVATE CONTENT"}', "SDK reported a session failure"),
    ('{"type":"error","error":"Nothing to compact (session too small)"}', "session failure$"),
    ('{"type":"error","error":"Summarization attempted to call a tool"}', "session failure$"),
    ('{"type":"error","error":"Already compacted: PRIVATE CONTENT"}', "session failure$"),
    ('{"type":"error","error":{"document":"PRIVATE CONTENT"}}', "session failure$"),
    ("[]", "invalid protocol envelope"),
])
def test_worker_protocol_failures_are_distinct_and_redacted(frame, fault):
    with subprocess.Popen([sys.executable, "-c", "import sys;input();print(sys.argv[1])", frame], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        with pytest.raises(RuntimeError, match=fault) as failed:
            exchange(process, {"type": "start"})
    assert "PRIVATE CONTENT" not in str(failed.value)


def test_worker_sets_pi_offline_and_creates_no_lock_file(monkeypatch, tmp_path):
    captured_env = {}
    session_file = tmp_path / "session.ts"
    session_file.write_text("", encoding="utf-8")
    monkeypatch.setattr(pi_runtime, "SESSION", session_file)
    monkeypatch.setattr(pi_runtime.shutil, "which", lambda name: sys.executable if name == "node" else None)

    real_popen = subprocess.Popen

    def fake_popen(cmd, *, cwd, env, **_kwargs):
        captured_env.update(env)
        return real_popen([sys.executable, "-c", "import sys; sys.exit(0)"],
                          cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    monkeypatch.setattr(pi_runtime.subprocess, "Popen", fake_popen)
    home = tmp_path / "agent"
    home.mkdir()
    with worker(tmp_path, home_dir=home):
        pass
    assert captured_env["PI_OFFLINE"] == "1"
    assert captured_env["HOME"] == str(home)
    assert not list(tmp_path.glob("*.lock"))
