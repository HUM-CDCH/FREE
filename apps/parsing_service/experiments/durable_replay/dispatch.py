"""Run the worker's dispatch loop with deterministic, in-process DBOS children."""
from functools import partial
from inspect import unwrap
from types import SimpleNamespace
from unittest.mock import patch


def dispatch(worker, ids, plan, event, expected_roles):
    publish, acknowledge = map(unwrap, (worker.publish_result, worker.acknowledge))
    outcomes = {}
    observed_roles = set()
    plan_error = None

    def traced_plan(*args):
        nonlocal plan_error
        try:
            work = plan(*args)
            pending = work.get("pending", [])
            event("plan", pending=pending)
            if expected_roles is not None:
                observed_roles.update((key, role) for key, role in work.get("roles", {}).items() if key in pending)
            return work
        except Exception as error:
            # The production loop catches planning errors and asks for a failure acknowledgement.
            plan_error = error
            raise

    def start(workflow, extraction, attempt, capture, priority):
        event("invoke", capture=capture, priority=priority)
        return SimpleNamespace(workflow_id=f"kei-call:{attempt}:{capture}",
                               run=partial(unwrap(workflow), extraction, attempt, capture, priority))

    def wait_first(handles, *, polling_interval_sec):
        # Production decides which children to start together. The tape answers one per wait, in start order.
        handle = handles[0]
        outcomes[handle.workflow_id] = handle.run().get("ok", False)
        return handle

    def settled(workflow_ids):
        return {key: outcomes[key] for key in workflow_ids if key in outcomes}

    def traced_publish(*args):
        publish(*args)
        event("publish")

    def traced_acknowledge(extraction, attempt, complete, failure):
        if plan_error is not None:
            raise plan_error
        if not complete:
            raise ValueError(f"worker stopped before completion: {failure}")
        status = acknowledge(extraction, attempt, complete, failure)
        event("acknowledge", status=status)
        return status

    # These sealed production histories precede the native Pi workflow branch.
    with patch.multiple(worker, DBOS=SimpleNamespace(patch=lambda _: False, start_workflow=start, wait_first=wait_first),
                        plan_next=traced_plan, invoke_capture=unwrap(worker.invoke_capture),
                        settled=settled, publish_result=traced_publish, acknowledge=traced_acknowledge):
        result = unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": ids[0], "attempt_id": ids[1]})
    if result.get("status") != "COMPLETED":
        raise ValueError(f"unexpected workflow result: {result}")
    # A role change can preserve the start order when only one capture is pending.
    for capture, role in observed_roles:
        if role != expected_roles[capture]:
            raise ValueError(f"dispatch role changed for capture {capture}")
