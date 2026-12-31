"""kei's boot boundary, captured after taking the slot and before launching DBOS.

The flock proves that the previous worker has exited. A cancelled step in this process may still write, and a
database clock correction can put its cancellation before our boot time. Keep the stopped rows we actually saw
before launch as well (spec, *kei boot boundary*).
"""
from __future__ import annotations

from dataclasses import dataclass

import psycopg

BOOT_CLOCK_SQL = "select (extract(epoch from clock_timestamp()) * 1000)::bigint"
STOPPED = ("CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED")


@dataclass(frozen=True)
class Boundary:
    timestamp_ms: int
    stopped: frozenset[tuple[str, str, int]] = frozenset()


_boundary: Boundary | None = None


def read_boundary(database_url: str) -> Boundary:
    with psycopg.connect(database_url, autocommit=True, connect_timeout=10) as connection:
        timestamp_ms = int(connection.execute(BOOT_CLOCK_SQL).fetchone()[0])
        # DBOS creates the table on first launch. Only that absence means an empty set. A failed read aborts boot.
        if connection.execute("select to_regclass('kei_dbos.workflow_status')").fetchone()[0] is None:
            return Boundary(timestamp_ms)
        stopped = connection.execute(
            "select workflow_uuid, status, updated_at from kei_dbos.workflow_status "
            "where status = any(%s) and updated_at is not null", (list(STOPPED),))
        return Boundary(timestamp_ms, frozenset(stopped))


def set_boundary(value: Boundary) -> None:
    global _boundary
    _boundary = value


def boundary() -> Boundary:
    if _boundary is None:
        raise RuntimeError("the kei boot boundary is read by kei-worker before DBOS launches")
    return _boundary
