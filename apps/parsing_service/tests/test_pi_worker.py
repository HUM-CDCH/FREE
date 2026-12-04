"""Native workers have one journal writer, bounded local pipes and redacted protocol faults."""
import subprocess
import sys

import pytest

from kei_exp.kie.extract.pi_runtime import exchange, worker


@pytest.mark.parametrize("body,outgoing", [
    ("sys.stdout.write('{');sys.stdout.flush();time.sleep(10)", "start"),
    ("time.sleep(10)", "z" * 200_000),
], ids=["partial-stdout", "unread-stdin"])
def test_worker_deadline_kills_and_unblocks_both_protocol_pipes(body, outgoing):
    with subprocess.Popen([sys.executable, "-c", "import sys,time;" + body], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        with pytest.raises(TimeoutError, match="complete protocol frame"):
            exchange(process, {"value": outgoing}, timeout=0.25)
        assert process.wait(timeout=2) != 0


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


def test_same_session_has_one_writer_and_pause_does_not_wait_for_it(tmp_path):
    session = tmp_path / "selection.jsonl"
    with worker(session, lambda: True) as first:
        with pytest.raises(TimeoutError, match="held by another worker"):
            with worker(session, lambda: True, lock_timeout=0.1):
                pytest.fail("a concurrent native session started")
        with worker(session, lambda: False) as paused:
            assert paused is None
        assert first.poll() is None
    with worker(session, lambda: True, lock_timeout=0.1) as recovered:
        assert recovered.poll() is None
