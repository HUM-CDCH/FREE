"""Offline mutation checks for the PG17 replay tier."""
from inspect import unwrap
import shutil
from subprocess import CalledProcessError

import psycopg
import pytest

from experiments.durable_replay import replay
from kei_exp.workflows import durable_extract as worker

pytestmark = pytest.mark.postgres


@pytest.mark.parametrize("captured", [False, True])
def test_restore_preserves_order_at_capture(database, coordination_database, captured):
    source = replay.FIXTURES / "article-small" / "admission.json"
    admission = replay.load_json(source)
    if captured:
        admission["public.extractionSchema"][0]["creationOrder"] = 37
        admission["public.extraction"][0]["admissionOrder"] = 91
    with psycopg.connect(database) as owner:
        replay.restore(owner, admission)
        row = owner.execute('SELECT s."creationOrder", e."admissionOrder" '
                            'FROM public."extractionSchema" s CROSS JOIN public.extraction e').fetchone()
        assert row == ((37, 91) if captured else (0, 0))
    if not captured:
        assert admission == replay.load_json(source)


def test_replay_propagates_first_run_routing_failure(monkeypatch):
    def broken_routes(_options):
        raise RuntimeError("first-run routing failed")

    monkeypatch.setattr(worker, "admitted_routes", broken_routes)
    with pytest.raises(RuntimeError, match="first-run routing failed"):
        replay.replay(replay.FIXTURES / "native-report")


def test_replay_consumes_the_first_resolver_return(monkeypatch):
    effective = worker.effective

    def drop_first_result(lease):
        first = lease.call("resolve_selection", None) is None
        result = effective(lease)
        return None if first else result

    monkeypatch.setattr(worker, "effective", drop_first_result)
    with pytest.raises(TypeError, match="cannot unpack non-iterable NoneType"):
        replay.replay(replay.FIXTURES / "native-report")


def test_replay_rejects_plan_without_dispatch_roles(monkeypatch):
    plan = unwrap(worker.plan_next)

    def missing_roles(*ids):
        work = plan(*ids)
        work.pop("roles", None)
        return work

    monkeypatch.setattr(worker, "plan_next", missing_roles)
    with pytest.raises(KeyError, match="^'roles'$"):
        replay.replay(replay.FIXTURES / "native-report")


def test_replay_rejects_one_changed_reference_byte(tmp_path):
    case = tmp_path / "article-small"
    shutil.copytree(replay.FIXTURES / case.name, case)
    csv = case / "reference/v1.csv"
    with csv.open("r+b") as stream:
        changed = bytes([stream.read(1)[0] ^ 1])
        stream.seek(0)
        stream.write(changed)
    with pytest.raises(CalledProcessError) as error:
        replay.replay(case)
    assert error.value.returncode == 1
    assert error.value.cmd[:2] == ["cmp", str(csv)]
