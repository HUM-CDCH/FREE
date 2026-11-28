"""Consume completed extraction snapshots on the worker slot. DBOS records only identities."""
from __future__ import annotations

import logging
import os
import threading
from contextlib import contextmanager
from uuid import uuid4

from dbos import DBOS, SetWorkflowID, WorkflowSerializationFormat

from kei_exp.workflows import config
from kei_exp.workflows.durable_extract import coordinator

logger = logging.getLogger(__name__)


def _support_judgments(job):
    from kei_exp import runs
    from kei_exp.kie.passages import EvidenceUnavailable, load
    from kei_exp.review_signals.support import assess_support

    source = job.get("source") or {}
    evidence = None
    # The last lease can still record abstentions after repeated native model failures.
    directory = runs.directory_of(source["runId"]) if source.get("runId") and not job.get("lastAttempt") else None
    if directory is not None:
        try:
            loaded = load(directory)
            if loaded.generation == source.get("generation"):
                evidence = loaded
        except EvidenceUnavailable:
            pass
    values = [value for value in job["values"] if (value.get("check") or {}).get("protocol") != 1]
    checks = assess_support(values, evidence)
    return [{**judgment, "valueId": value_id, "technique": "support", "model": check["model"]}
            for value_id, check in checks.items() for judgment in check["judgments"]]


def process_assessment(pool, extraction, snapshot, lease):
    from kei_exp.review_signals.assessment import assess

    job = pool.call("read_review_assessment", extraction, snapshot, lease)
    if job is None:
        return  # Superseded, deleted, or already committed before a crash.
    done = threading.Event()
    lost = threading.Event()

    def renew():
        while not done.wait(55):
            try:
                if pool.call("renew_review_assessment", extraction, snapshot, lease):
                    continue
            except Exception:
                pass
            lost.set()
            return

    heartbeat = threading.Thread(target=renew, name="review-assessment-lease", daemon=True)
    heartbeat.start()
    try:
        judgments = assess(job)
        if job["strategy"] == "CATALOG" and os.environ.get("KEI_REVIEW_SUPPORT") == "1":
            judgments.extend(_support_judgments(job))
        if not lost.is_set():
            pool.call("finish_review_assessment", extraction, snapshot, lease, judgments)
    except Exception as error:
        # Model and driver exceptions can contain document text. Only the error class belongs in operational logs.
        logger.warning("Review assessment %s/%d failed (%s)", extraction, snapshot, type(error).__name__)
        pool.call("fail_review_assessment", extraction, snapshot, lease, True)
    finally:
        done.set()
        heartbeat.join()


@DBOS.step(name="scoreReviewSnapshotV1")
def score_review_snapshot(extraction: str, snapshot: int, lease: str):
    try:
        process_assessment(coordinator(), extraction, snapshot, lease)
    except Exception:
        # If PostgreSQL becomes unavailable the durable lease expires. DBOS must not store driver diagnostics.
        raise RuntimeError("Review assessment coordination unavailable") from None


@DBOS.workflow(name="reviewSnapshotV1", max_recovery_attempts=config.MAX_RECOVERY_ATTEMPTS,
               serialization_type=WorkflowSerializationFormat.PORTABLE)
def review_snapshot(extraction: str, snapshot: int, lease: str):
    score_review_snapshot(extraction, snapshot, lease)


def dispatch(stop):
    while not stop.is_set():
        try:
            lease = str(uuid4())
            job = coordinator().call("claim_review_assessment", lease)
            if job is not None:
                with SetWorkflowID(f"kei-review:{lease}"):
                    review_snapshot(job["extractionId"], job["snapshotVersion"], lease)
                continue
        except Exception as error:
            logger.warning("Review dispatcher unavailable (%s)", type(error).__name__)
        stop.wait(5)


@contextmanager
def consuming():
    """One synchronous consumer shares the existing exclusive worker slot."""
    if os.environ.get("KEI_REVIEW_SIGNALS") != "1":
        yield
        return
    stop = threading.Event()
    thread = threading.Thread(target=dispatch, args=(stop,), name="review-assessments", daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()
