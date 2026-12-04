"""A hung worker releases its planner, and protocol faults never include private content."""
import subprocess
import sys

import pytest

from kei_exp.kie.extract.pi_bridge import exchange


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
    ('{"type":"error","error":"Nothing to compact (session too small)"}', "session failure: Nothing to compact"),
    ('{"type":"error","error":"Summarization attempted to call a tool"}', "session failure: Summarization attempted"),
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
