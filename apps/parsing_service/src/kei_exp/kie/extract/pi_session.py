"""Append-only Pi transcript deltas and tool results for the current input selection."""
import json

from .durable import Boundary
from .pi_strings import require_storable


def _serialize(entries):
    require_storable(entries)
    return json.dumps(entries, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


class PiSession:
    def __init__(self, lease):
        self.lease = lease
        self._state = None

    def load(self) -> dict:
        state = self.lease.call("pi_session", "load", {})
        # JSON strings preserve SDK property order across PostgreSQL JSONB storage.
        state["entries"] = [entry for chunk in state.pop("chunks") for entry in json.loads(chunk)]
        self._state = state
        return {key: state[key] for key in ("turn", "entries", "tools")}

    def checkpoint(self, entries: list, turn: int):
        if self._state is None:
            self.load()
        saved = self._state
        prefix = saved["entries"]
        if _serialize(entries[:len(prefix)]) != _serialize(prefix):
            raise ValueError("Pi restored a different session transcript")
        if saved["digest"] is not None and saved["turn"] == turn and len(entries) == len(prefix):
            return
        digest = self.lease.call("pi_session", "checkpoint", {
            "turn": turn, "entriesJson": _serialize(entries[len(prefix):]), "previous": saved["digest"],
        })
        if digest is None:
            raise Boundary()
        self._state = {**saved, "turn": turn, "entries": entries, "digest": digest}

    def apply_tool(self, capture_id, name, tool_call_id, args, produce) -> dict:
        invocation = {"capture": capture_id, "name": name, "callId": tool_call_id, "args": args}
        existing = self.lease.call("pi_session", "lookup", invocation)
        if existing is not None:
            return existing
        result = self.lease.call("pi_session", "tool", {**invocation, "result": produce()})
        if result is None:
            raise Boundary()
        return result
