"""Text crossing the Pi bridge must round-trip through PostgreSQL jsonb and UTF-8."""
import re


_UNSTORABLE = re.compile(r"[\x00\ud800-\udfff]")


def require_storable(value) -> None:
    """Reject unrepresentable text before changing canonical content or marking a passage read."""
    if isinstance(value, str):
        if _UNSTORABLE.search(value):
            raise ValueError("Pi text contains NUL or a lone surrogate")
    elif isinstance(value, dict):
        for key, item in value.items():
            require_storable(key)
            require_storable(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            require_storable(item)
