"""Compaction policy for the version-one Pi Article method."""
from kei_exp.kie.extract.durable import canonical


def needs_compaction(entries: list, context_limit: int) -> bool:
    """Summarize at a tool boundary once new conversation data uses half the byte budget.

    The registry still admits and charges every summary and enforces the full
    context bound. Count only additions since the previous compaction and keep
    a completed tool batch on each side of a possible Pi cut point.
    """
    if not entries or entries[-1].get("message", {}).get("role") != "toolResult":
        return False
    byte_count = 0
    assistant_turns = 0
    for entry in reversed(entries):
        if entry["type"] == "compaction":
            break
        message = entry.get("message", {})
        if message.get("role") in ("user", "toolResult", "assistant"):
            byte_count += len(canonical(message).encode())
            assistant_turns += message["role"] == "assistant"
        if assistant_turns >= 2 and byte_count >= context_limit // 2:
            return True
    return False
